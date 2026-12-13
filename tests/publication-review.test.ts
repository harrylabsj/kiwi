import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { checkPublicationRollback, inspectPublicationWork } from "../src/cloud/publication-review.js";
import type { FileListingPreview } from "../src/cloud/file-listing-publication.js";
import { reviewPublications } from "../src/workbuddy-adapter/publication-review.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const scope = "a".repeat(64),
  target = "sha256:" + "b".repeat(64),
  operation = "c".repeat(64);
const id = "flp_fixture_0123456789ab";
const stamp = Date.parse("2026-12-13T00:01:01Z");
const privateDir = (dir: string) => {
  mkdirSync(dir, { mode: 0o700, recursive: true });
  return dir;
};
const save = (dir: string, name: string, value: unknown) =>
  writeFileSync(join(privateDir(dir), name), JSON.stringify(value), { mode: 0o600 });
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "kiwi-pub-review-"));
  dirs.push(dir);
  const excel = join(dir, "excel-publications"),
    root = join(dir, "listing-publication"),
    receipts = join(root, "receipts"),
    drafts = join(root, "drafts"),
    visibility = join(dir, "listing-operations");
  const job = {
    operation,
    scope,
    target,
    rows: [
      { sku: "private-a", row: 2 },
      { sku: "private-b", row: 7 },
    ],
  };
  const view = {
    draft_id: id,
    scope_id: scope,
    schema_version: "0.1",
    products_digest: target,
    expires_at: new Date(stamp + 60000).toISOString(),
    items: job.rows.map(({ sku }) => ({ sku })),
    digest: target,
  } as FileListingPreview;
  const scan = (now = stamp) =>
    inspectPublicationWork({ dir, scope, now, tableDigest: target, draft: () => view });
  return { dir, excel, root, receipts, drafts, visibility, job, view, scan };
}
it("切换检查不创建目录。仅已保存的普通商品更新不会阻塞，首发准备写入或已保存未派发时保留原入口", () => {
  const f = setup();
  expect(f.scan().summary.status).toBe("clear");
  expect(existsSync(f.excel)).toBe(false);
  expect(existsSync(f.root)).toBe(false);
  save(f.excel, operation + ".json", {
    ...f.job,
    privateOnly: true,
    productRevision: target,
    rows: f.job.rows.slice(0, 1),
  });
  expect(f.scan().summary.status).toBe("clear");
  for (const job of [f.job, { ...f.job, preparing: "sha256:" + "9".repeat(64) }]) {
    save(f.excel, operation + ".json", job);
    const report = f.scan().summary;
    expect(report).toMatchObject({
      status: "pending",
      pending_batches: 1,
      unsent_items: 2,
      examples: [{ kind: "excel", unsent_rows: [2, 7] }],
    });
    expect(JSON.stringify(report)).not.toMatch(/private-|sha256:|flp_/);
  }
});
it("同一批草稿、索引和逐项回执只统计一次，明确失败不会记成发送状态未知", () => {
  const f = setup();
  save(f.drafts, id + ".json", f.view);
  save(f.receipts, "recent-" + scope + ".json.preview", id);
  expect(f.scan().summary).toMatchObject({
    status: "pending",
    open_previews: 1,
    pending_batches: 0,
  });
  expect(f.scan(stamp + 61000).summary.status).toBe("clear");
  save(f.excel, operation + ".json", { ...f.job, sent: true, draft: { id, digest: target } });
  save(f.receipts, "recent-" + scope + ".json", id);
  const record = (items: unknown) =>
    save(f.receipts, id + ".receipts.json", { schema_version: "0.1", draft_id: id, items });
  const failed = { status: "failed", attempts: 1, code: "LISTINGS_CAPACITY_EXCEEDED" };
  record({
    "private-a": failed,
    "private-b": { status: "pending", code: "PUBLISH_UNCERTAIN", attempts: 1 },
  });
  const pending = f.scan();
  expect(pending.summary).toMatchObject({
    status: "pending",
    open_previews: 0,
    pending_batches: 1,
    uncertain_items: 1,
    examples: [{ kind: "excel", uncertain_rows: [7] }],
  });
  expect(pending.outstanding.get(id)).toBe(target);
  record({
    "private-a": failed,
    "private-b": { status: "succeeded", listing_id: "lst", attempts: 1 },
  });
  expect(f.scan().summary.status).toBe("clear");
});
it("旧版缺少派发标记，不能把缺失的逐项回执当作从未发送", () => {
  const f = setup();
  delete f.view.scope_id;
  save(f.drafts, id + ".json", f.view);
  save(f.receipts, id + ".receipts.json", {
    schema_version: "0.1",
    draft_id: id,
    items: { "private-a": { status: "succeeded", attempts: 1, listing_id: "lst" } },
  });
  const result = f.scan();
  expect(result.summary).toMatchObject({ status: "pending", uncertain_items: 1, unsent_items: 0 });
  expect(result.outstanding.size).toBe(0);
});
it("0.12.48 原店索引只能按原绑定识别，回执丢失时保持待核实", () => {
  const f = setup();
  delete f.view.scope_id;
  const binding = {merchant_id:"merchant", agent_id:"agent", binding_id:"binding", key_id:"key", runtime_origin:"https://store.example"};
  f.view.binding = binding;
  const oldScope = createHash("sha256").update(JSON.stringify([
    binding.merchant_id, binding.agent_id, binding.binding_id, binding.key_id, binding.runtime_origin,
  ])).digest("hex");
  const prefix = "recent-" + oldScope + ".json";
  save(f.drafts, id + ".json", f.view);
  save(f.receipts, prefix + ".preview", id);
  expect(f.scan().summary).toMatchObject({open_previews:1,pending_batches:0});
  save(f.receipts, prefix, id);
  expect(f.scan(stamp + 61000).summary).toMatchObject({status:"pending",uncertain_items:2,unsent_items:0});
  const receipt = (status: string) => save(f.receipts, id + ".receipts.json", {
    schema_version:"0.1",draft_id:id, items:{
      "private-a":{status:"succeeded",attempts:1,listing_id:"lst_a"},
      "private-b":status === "pending" ? {status,attempts:1,code:"PUBLISH_UNCERTAIN"} : {status,attempts:1,listing_id:"lst_b"},
    },
  });
  receipt("pending");
  const pending = f.scan();
  expect(pending.summary).toMatchObject({status:"pending",pending_batches:1,uncertain_items:1,unsent_items:0});
  expect(pending.outstanding.get(id)).toBe(target);
  receipt("succeeded");
  expect(f.scan().summary.status).toBe("clear");
  for (const field of Object.keys(binding) as Array<keyof typeof binding>) {
    f.view.binding = { ...binding, [field]: "other" };
    expect(() => f.scan()).toThrow(/history unavailable/);
  }
  f.view.binding = binding;
  save(f.receipts, "recent-" + scope + ".json", id);
  expect(() => f.scan()).toThrow(/history unavailable/);
});

it("新版店主索引与草稿的范围不一致时保持待核验", () => {
  const f = setup();
  save(f.drafts, id + ".json", f.view);
  save(f.receipts, "recent-" + operation + ".json", id);
  expect(() => f.scan()).toThrow(/history unavailable/);
});

it("上下架只在完成双向回读后放行，未派发、远端未知和已核实分开", () => {
  const f = setup();
  const v = {
    scope,
    operation,
    action: "withdraw",
    listingId: "test",
    after: scope,
    newLocal: target,
  };
  save(f.visibility, operation + ".json", { ...v, sent: false });
  expect(f.scan().summary).toMatchObject({ status: "pending", unsent_items: 1 });
  save(f.visibility, operation + ".json", { ...v, sent: true });
  expect(f.scan().summary).toMatchObject({ status: "pending", uncertain_items: 1 });
  save(f.visibility, operation + ".json", { ...v, sent: true, verified: true });
  expect(f.scan().summary.status).toBe("clear");
});
it.each([
  "symlink",
  "wrong-store",
  "bad-json",
  "broken-reference",
  "open-permissions",
  "missing-draft",
  "invalid-receipt",
])("证据异常必须核实，不能略过 %s", (fault) => {
  const f = setup();
  if (fault === "symlink") symlinkSync(privateDir(f.visibility), f.excel);
  if (fault === "wrong-store") save(f.excel, operation + ".json", { ...f.job, scope: "other" });
  if (fault === "bad-json")
    writeFileSync(join(privateDir(f.excel), operation + ".json"), "{", { mode: 0o600 });
  if (fault === "broken-reference") save(f.receipts, "recent-" + scope + ".json", "../bad");
  if (fault === "open-permissions") chmodSync(privateDir(f.root), 0o755);
  if (fault === "missing-draft")
    save(f.excel, operation + ".json", { ...f.job, sent: true, draft: { id, digest: target } });
  if (fault === "invalid-receipt") {
    save(f.drafts, id + ".json", f.view);
    save(f.receipts, id + ".receipts.json", {
      schema_version: "0.1",
      draft_id: id,
      items: { "private-a": { status: "pending", attempts: 0 } },
    });
  }
  expect(() => f.scan()).toThrow();
});
it("仅原店发布授权能核对，过滤远端字段、行号冲突和虚假的完成状态", async () => {
  const name = "kiwi_merchant_publication_review";
  const row = {
    kind: "excel",
    ref: "0".repeat(12),
    uncertain: 1,
    unsent: 1,
    uncertain_rows: [2],
    unsent_rows: [3],
    raw: "private",
  };
  const good = {
    status: "pending",
    pending_batches: 1,
    uncertain_items: 1,
    unsent_items: 1,
    open_previews: 0,
    recovered_items: 0,
    examples: [row],
    secret: "private",
  };
  const callTool = vi.fn(async () => ({
    text: "private",
    isError: false,
    structuredContent: good as Record<string, unknown>,
  }));
  const scope = ["merchant:read"];
  const invoke = () =>
    reviewPublications({
      ensureToken: async () => ({ scope }),
      clientFor: async () => ({ callTool, listTools: async () => [{ name }] }),
    });
  expect(await invoke()).toMatchObject({ status: "blocked" });
  expect(callTool).not.toHaveBeenCalled();
  scope.push("merchant:excel-publish");
  const result = await invoke();
  expect(result).toMatchObject({
    status: "pending",
    examples: [{ uncertain_rows: [2], unsent_rows: [3] }],
  });
  expect(JSON.stringify(result)).not.toContain("private");
  expect(callTool).toHaveBeenCalledWith(name, {});
  for (const change of [
    { status: "clear" },
    { examples: [{ ...row, unsent_rows: [2] }] },
    { pending_batches: 0 },
    { truncated: true },
    { uncertain_items: 9 },
  ]) {
    callTool.mockResolvedValueOnce({
      text: "",
      isError: false,
      structuredContent: { ...good, ...change },
    });
    expect(await invoke()).toMatchObject({ status: "unverified" });
  }
});

it("换版只读检查覆盖所有店员，不把离线检查当作店员读取权限", () => {
  const f = setup();
  expect(checkPublicationRollback(join(f.dir,"missing"))).toBe("unverified");
  expect(checkPublicationRollback(f.dir,Number.NaN)).toBe("unverified");
  expect(checkPublicationRollback(f.dir,stamp)).toBe("clear");
  expect(existsSync(f.excel)).toBe(false);
  const other = {...f.job, scope:"d".repeat(64)};
  save(f.excel,operation+".json",other);
  expect(checkPublicationRollback(f.dir,stamp)).toBe("pending");
  expect(()=>f.scan()).toThrow();
  expect(()=>inspectPublicationWork({dir:f.dir, scope:null as unknown as string, now:stamp,
    tableDigest:target, draft:()=>f.view})).toThrow();
  save(f.excel,operation+".json",{...other, scope:""});
  expect(checkPublicationRollback(f.dir,stamp)).toBe("unverified");
});

it("换版检查遇到目录替换或未完成的本地保存时停下，不按过期预览放行", () => {
  const f=setup();
  save(f.excel,operation+".json",{...f.job, privateOnly:true, productRevision:target,
    preparing:"sha256:"+"e".repeat(64), rows:[f.job.rows[0]]});
  expect(checkPublicationRollback(f.dir,stamp+365*86400000)).toBe("pending");
  symlinkSync(f.excel,f.root,"dir");
  expect(checkPublicationRollback(f.dir,stamp)).toBe("unverified");
});
