// Exercise the actual packaged stdio connector with a local form-capable client.
// Only the simulated merchant's form response contains the path.
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { renameSync } from "node:fs";
import assert from "node:assert/strict";
export async function verifyWorkbookForm({ args, env, workbook, counts, direct = false }) {
  async function connect(support = true) {
    const child = spawn(process.execPath, [...args, "serve-excel"], {
      env,
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 90000,
    });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator](),
      closed = once(child, "close");
    const send = (msg) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
    let id = 0;
    const next = async () => {
      const line = await lines.next();
      assert.equal(line.done, false);
      assert.doesNotMatch(
        line.value,
        /private-local|sharecode|device_code|access_token|青山工具箱|12\.73(?!\dZ)/,
      );
      return JSON.parse(line.value);
    };
    send({
      id: ++id,
      method: "initialize",
      params: {
        protocolVersion: support ? "2025-06-18" : "2025-11-25",
        capabilities: support ? { elicitation: { form: {} } } : {},
      },
    });
    assert.equal((await next()).result.serverInfo.name, "kiwi-merchant-excel");
    send({ method: "notifications/initialized" });
    send({ id: ++id, method: "tools/list" });
    const tools = (await next()).result.tools;
    assert.equal(tools.length, 1);
    const name = tools[0].name;
    assert.equal(name, "kiwi_merchant_local_excel");
    assert.deepEqual(Object.keys(tools[0].inputSchema.properties), ["action"]);
    assert.deepEqual(
      tools[0].inputSchema.properties.action.enum,
      support ? ["check", "publish_new", "update_existing", "last_receipt"] : ["last_receipt"],
    );
    return {
      async cancelPending() {
        const active = ++id;
        const call = { name, arguments: { action: "publish_new" } };
        send({ id: active, method: "tools/call", params: call });
        const form = await next();
        assert.equal(form.method, "elicitation/create");
        const queued = ++id;
        send({ id: queued, method: "tools/call", params: call });
        for (const requestId of [queued, active])
          send({ method: "notifications/cancelled", params: { requestId } });
        // Even a delayed, syntactically valid form answer cannot reinstate the request.
        send({ id: form.id, result: { action: "accept", content: { value: workbook } } });
        send({ id: ++id, method: "tools/list" });
        const reply = await next();
        assert.equal(reply.id, id);
        assert.equal(reply.result.tools[0].name, name);
      },
      async call(input, answer) {
        send({ id: ++id, method: "tools/call", params: { name, arguments: input } });
        let reply = await next();
        if (answer) {
          assert.equal(reply.method, "elicitation/create");
          assert.equal(reply.params.requestedSchema.properties.value.type, "string");
          if (input.action === "publish_new") assert.match(reply.params.message, /仅新增/);
          send({
            id: reply.id,
            result:
              answer === "decline"
                ? { action: "decline" }
                : { action: "accept", content: { value: workbook } },
          });
          reply = await next();
        }
        assert.equal(reply.id, id);
        return JSON.parse(reply.result.content[0].text);
      },
      async close() {
        child.stdin.end();
        assert.equal((await closed)[0], 0);
      },
    };
  }
  const noForm = await connect(false);
  try {
    assert.equal((await noForm.call({ action: "publish_new" })).code, "FORM_UNAVAILABLE");
  } finally {
    await noForm.close();
  }
  let published;
  if (direct) {
    const command = async (name) => {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [...args, name, "--file", workbook],
        { env, timeout: 60000 },
      );
      assert.doesNotMatch(stdout, /private-local|青山工具箱|sharecode|access_token|12\.73(?!\dZ)/);
      return JSON.parse(stdout);
    };
    assert.equal((await command("check-excel")).status, "checked");
    assert.equal(counts().listing, 0);
    published = await command("publish-excel");
    assert.equal(published.status, "succeeded");
    assert.equal(published.buyer_search.state, "found");
    assert.equal(published.rows[0].row, 4);
    assert.equal(published.ignored_columns, 1);
    assert.equal(counts().listing, 1);
  } else {
    const form = await connect();
    try {
      assert.equal((await form.call({ action: "publish_new", file: workbook })).status, "invalid");
      assert.equal((await form.call({ action: "check" }, "accept")).status, "checked");
      assert.equal((await form.call({ action: "publish_new" }, "decline")).status, "cancelled");
      await form.cancelPending();
      assert.equal((await form.call({ action: "last_receipt" })).code, "NO_LOCAL_EXCEL_ATTEMPT");
      assert.equal(counts().listing, 0);
      published = await form.call({ action: "publish_new" }, "accept");
      assert.equal(published.status, "succeeded");
      assert.equal(published.rows[0].row, 4);
      assert.equal(published.buyer_search.state, "found");
      assert.equal(published.ignored_columns, 1);
      assert.equal(counts().listing, 1);
    } finally {
      await form.close();
    }
  }
  renameSync(workbook, workbook + ".moved");
  const restarted = await connect(false);
  try {
    const prior = await restarted.call({ action: "last_receipt" });
    assert.equal(prior.historical, true);
    assert.equal(prior.operation, published.operation);
    assert.deepEqual(prior.rows, published.rows);
    assert.ok(Number.isFinite(Date.parse(prior.attempted_at)));
    assert.equal(counts().listing, 1);
  } finally {
    await restarted.close();
  }
  return {
    ...(direct
      ? { direct_skill: true }
      : {
          form_declined_without_writes: true,
          queued_cancelled: true,
          late_answer_ignored: true,
          model_path_rejected: true,
        }),
    receipt_only_without_forms: true,
    unsupported_client_blocked: true,
    uploaded: published.published,
    row: published.rows[0].row,
    search: published.buyer_search.state,
    receipt_after_restart_without_file: true,
  };
}
