import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readFileSync } from "node:fs";
import { join } from "node:path";

type DialogState = "clear" | "pending" | "unverified";

function stamp(file: string) {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return undefined;
  if ((stat.mode & 0o077n) || (process.geteuid && stat.uid !== BigInt(process.geteuid()))) {
    throw Error("Private store required");
  }
  return stat;
}

function revision(stat: NonNullable<ReturnType<typeof stamp>>) {
  return [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].join("/");
}

// The live outbox treats a broken file as an empty initial state. Migration and
// rollback must instead preserve the original program until delivery is known.
function reviewReplies(file: string): DialogState {
  const prior = stamp(file);
  if (!prior) return "clear";
  if (!prior.isFile() || prior.nlink !== 1n || !prior.size) return "unverified";
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = fstatSync(fd, { bigint: true });
    if (!current.isFile() || revision(current) !== revision(prior)) return "unverified";
    const data: unknown = JSON.parse(readFileSync(fd, "utf8"));
    const after = stamp(file);
    if (!after || revision(after) !== revision(prior) ||
        !data || typeof data !== "object" || !("version" in data) || data.version !== 1 ||
        !("records" in data) || !Array.isArray(data.records)) return "unverified";
    const ids = new Set<string>();
    for (const row of data.records) {
      if (typeof row?.response_id !== "string" || !row.response_id || ids.has(row.response_id)) return "unverified";
      ids.add(row.response_id);
      if (row.status === "unknown") return "pending";
      if (row.status !== "dispatched" && row.status !== "suppressed_unsent") return "unverified";
    }
    return "clear";
  } finally {
    closeSync(fd);
  }
}

/** No creation, lock recovery, outbound I/O or exposure of buyer identifiers.
 * Normal owner.lock belongs to the running service, not a pending message. */
export function checkBuyerDialogs(dataDir: string): DialogState {
  try {
    const root = join(dataDir, "a2a");
    const revisions = new Map<string, string>();
    for (const name of ["", "idempotency", "ledger", "context-map", "segments", "segments/.redactions"]) {
      const path = join(root, name);
      const info = stamp(path);
      if (!info) {
        if (!name) return "clear";
        continue;
      }
      if (!info.isDirectory()) return "unverified";
      revisions.set(path, revision(info));
      const entries = opendirSync(path);
      try {
        for (let entry = entries.readSync(); entry; entry = entries.readSync()) {
          const file = entry.name;
          if (!name) {
            if (file === "negotiation-approvals.json.lock" ||
                /^(?:negotiation-approvals|reception-conversations|reception-reply-outbox)\.json(?:\..*)?\.tmp$/.test(file))
              return "pending";
          } else if ((name === "idempotency" && file.startsWith("inflight-")) ||
                     file.endsWith(".lock") || file.endsWith(".tmp")) return "pending";
        }
      } finally {
        entries.closeSync();
      }
    }
    const state = reviewReplies(join(root, "reception-reply-outbox.json"));
    for (const [path, prior] of revisions) {
      const now = stamp(path);
      if (!now || revision(now) !== prior) return "unverified";
    }
    return state;
  } catch {
    return "unverified";
  }
}
