import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const relativeCli = "node_modules/@harrylabsj/kiwi-workbuddy-adapter-candidate/cli.mjs";
const explicitInstall = [
  fileURLToPath(new URL("../../../" + relativeCli, import.meta.url)),
  path.join(homedir(), ".kiwi", "workbuddy-tools", relativeCli),
].find((file) => existsSync(file));

const options = process.argv.slice(2);
if (options.length > 1 || (options.length === 1 && options[0] !== "--refresh")) {
  process.exitCode = 2;
  process.stdout.write('{"status":"invalid_options"}\n');
} else {
  process.stdout.write(JSON.stringify(readWeekly()) + "\n");
}

function invoke(args, input) {
  const options = {
    encoding: "utf8",
    timeout: 100_000,
    maxBuffer: 512 * 1024,
    input,
    windowsHide: true,
  };
  // An explicitly installed companion works even when the desktop login shell
  // resets PATH. The expert only locates the official executable.
  if (explicitInstall) return spawnSync(process.execPath, [explicitInstall, ...args], options);
  // npm creates a .cmd shim on Windows. Only the fixed command names and
  // validated refresh flag below can enter this command line.
  const win = process.platform === "win32";
  return spawnSync(
    win ? "cmd.exe" : "kiwi-workbuddy-adapter",
    win ? ["/d", "/c", "kiwi-workbuddy-adapter", ...args] : args,
    options,
  );
}

function readWeekly() {
  const command = invoke(["insights-week", ...options], "");
  if (command.error)
    return { status: command.error.code === "ENOENT" ? "adapter_unavailable" : "unavailable" };
  if (process.platform === "win32" && command.status === 1 && !command.stdout)
    return { status: "adapter_unavailable" };
  try {
    const answer = JSON.parse(command.stdout);
    if (
      command.status === 0 &&
      ["ready", "empty", "partial"].includes(answer.status) &&
      answer.report
    )
      return answer;
    return { status: answer.status === "authorization_required" ? answer.status : "unavailable" };
  } catch {
    // Older adapters print their command usage for an unknown subcommand. A
    // timeout, a rejected authorization or a failed read must never trigger a retry.
    if (
      command.status !== 2 ||
      !command.stderr.includes("kiwi-workbuddy-adapter setup|serve|status|logout")
    ) {
      return { status: "unavailable" };
    }
  }
  const statusCall = {
    method: "tools/call",
    params: { name: "kiwi_merchant_connection_status", arguments: {} },
  };
  const requests = [
    {
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "kiwi-insights-week", version: "0.1.3" },
      },
    },
    { method: "notifications/initialized" },
    { id: 2, ...statusCall },
    {
      id: 3,
      method: "tools/call",
      params: { name: "kiwi_merchant_get_operations_report", arguments: { period: "week" } },
    },
    { id: 4, ...statusCall },
  ];
  const wire = requests.map((req) => JSON.stringify({ jsonrpc: "2.0", ...req })).join("\n") + "\n";
  const direct = invoke(["serve"], wire);
  if (direct.error || direct.status !== 0) {
    return {
      status: /未授权|未绑定/.test(direct.stderr ?? "") ? "authorization_required" : "unavailable",
    };
  }
  try {
    const replies = new Map(
      direct.stdout
        .trim()
        .split(/\r?\n/)
        .map((line) => {
          const r = JSON.parse(line);
          return [r.id, r.result];
        }),
    );
    const decode = (id) => {
      const result = replies.get(id);
      if (!result || result.isError) throw new Error("Read unavailable");
      return JSON.parse(result.content[0].text);
    };
    const before = decode(2),
      after = decode(4);
    if (
      !before.bound ||
      !after.bound ||
      !before.scope?.includes("merchant:read") ||
      !after.scope?.includes("merchant:read") ||
      before.instance !== after.instance ||
      before.expires_at !== after.expires_at
    ) {
      return { status: "authorization_required" };
    }
    const { report } = decode(3);
    if (
      report?.period !== "week" ||
      report.window?.basis !== "UTC" ||
      !report.window.since ||
      !report.window.until_exclusive ||
      !report.generated_at
    )
      return { status: "unavailable" };
    const metrics = [
      "distinct_buyers",
      "contact_events",
      "negotiations",
      "agreements_reached",
      "human_escalations",
    ].map((k) => report.metrics?.[k]);
    if (
      metrics.some(
        (m) =>
          !m ||
          (m.available !== false &&
            (m.available !== true || !Number.isSafeInteger(m.value) || m.value < 0)),
      )
    ) {
      return { status: "unavailable" };
    }
    const status = metrics.some((m) => !m.available)
      ? "partial"
      : metrics.some((m) => m.value > 0)
        ? "ready"
        : "empty";
    return {
      status,
      source: { tool: "kiwi_merchant_get_operations_report", instance: before.instance },
      read: "legacy_direct",
      report,
    };
  } catch {
    return { status: "unavailable" };
  }
}
