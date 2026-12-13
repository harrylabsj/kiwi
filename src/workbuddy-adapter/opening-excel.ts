import { createHash, createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import {
  inspectOpeningWorkbook,
  lookupExcelReceipt,
  type BatchLookup,
  publishSelectedWorkbook,
  projectReceipt,
  type SelectedStore,
} from "./publish-excel.js";
import { withAdapterStateLock } from "./write-lock.js";

type Result = Record<string, unknown>;
type Binding = { openingId?: string; excelSelection?: string; clientId: string };
type Selected = {
  id: string;
  expires: number;
  opening?: string;
  phase: "selected";
  privateOwner?: true;
  file: string;
  worksheet?: string;
  digest: string;
};
type Sent = {
  id: string;
  expires: number;
  opening: string;
  phase: "sent" | "done";
  lookup: BatchLookup;
  receipt?: Result;
  historyDigest?: string;
};
type Entry = Selected | Sent;
type Options = {
  dir: string;
  secret: () => string;
  write: (file: string, value: unknown) => void;
  binding: () => Binding | undefined;
  hasToken: () => boolean;
  now?: () => number;
};
const blocked = (code: string) => ({ status: "blocked", code });
const unknown = { status: "unknown", code: "CHECK_ORIGINAL_RECEIPT" };

/** One pending first batch per desktop. Never persist the workbook, never let a
 * deployment choose a path, and never hold the state lock while waiting on OAuth. */
export function openingExcel(options: Options) {
  const file = join(options.dir, "first-excel.enc");
  const now = options.now ?? Date.now;
  const lock = <T>(fn: () => T) => withAdapterStateLock(options.dir, fn);
  const key = () =>
    Buffer.from(hkdfSync("sha256", options.secret(), "kiwi-workbuddy", "first-excel-v1", 32));
  function save(entry: Entry) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key(), iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(entry)), cipher.final()]);
    options.write(file, {
      v: 1,
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: data.toString("base64"),
    });
  }
  function load() {
    if (!existsSync(file)) return;
    const envelope = JSON.parse(readFileSync(file, "utf8"));
    if (envelope.v !== 1) throw Error("Invalid selection");
    const decipher = createDecipheriv("aes-256-gcm", key(), Buffer.from(envelope.iv, "base64"));
    decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
    const entry = JSON.parse(
      Buffer.concat([
        decipher.update(Buffer.from(envelope.data, "base64")),
        decipher.final(),
      ]).toString("utf8"),
    ) as Entry;
    if (!Number.isSafeInteger(entry.expires) || entry.expires <= now()) {
      unlinkSync(file);
      return;
    }
    return entry;
  }
  const active = (binding: Binding, id: string) => {
    const current = options.binding();
    return (
      !!binding.openingId &&
      binding.excelSelection === id &&
      current?.openingId === binding.openingId &&
      current.clientId === binding.clientId &&
      current.excelSelection === id &&
      options.hasToken()
    );
  };
  async function prepare(path: string, worksheet?: string, expectedDigest?: string): Promise<Result> {
    const { report, digest } = inspectOpeningWorkbook(path, worksheet);
    if (expectedDigest !== undefined && digest !== expectedDigest) return blocked("FILE_CHANGED");
    if (!digest || report.status !== "checked") return report;
    return lock(() => {
      if (options.binding() || options.hasToken()) return blocked("CHECK_ORIGINAL_STORE");
      let entry = load();
      if (entry) {
        if (
          entry.phase !== "selected" ||
          entry.file !== path ||
          entry.worksheet !== worksheet ||
          entry.digest !== digest
        )
          return blocked("OTHER_SELECTION_PENDING");
      } else {
        entry = {
          id: "xsel_" + randomBytes(24).toString("hex"),
          phase: "selected",
          expires: now() + 30 * 60000,
          file: path,
          ...(worksheet !== undefined ? { worksheet } : {}),
          digest,
        };
        save(entry);
      }
      return {
        ...report,
        status: "awaiting_opening",
        selection: entry.id,
        expires_at: new Date(entry.expires).toISOString(),
      };
    });
  }
  /** Only called from a validated private deployment pipe. The browser commit
   * must also record this exact selection with its verified installation. */
  async function attach(id: string, opening: string, privateOwner = false) {
    return lock(() => {
      const entry = load();
      if (!entry || entry.id !== id) return false;
      if (entry.opening) {
        if (entry.opening !== opening) return false;
        if (entry.phase === "selected") {
          if (entry.privateOwner && !privateOwner) return false;
          if (privateOwner && !entry.privateOwner) save({ ...entry, privateOwner: true });
        }
        return true;
      }
      if (entry.phase !== "selected" || options.binding() || options.hasToken()) return false;
      save({ ...entry, opening, ...(privateOwner ? { privateOwner: true as const } : {}) });
      return true;
    });
  }
  async function cancel(id: string): Promise<Result> {
    return lock(() => {
      const entry = load();
      if (!entry || entry.id !== id) return blocked("SELECTION_NOT_ACTIVE");
      if (entry.phase !== "selected") return blocked("ALREADY_DISPATCHED");
      unlinkSync(file);
      return { status: "cancelled", uploaded: false };
    });
  }
  // The launcher holds the original opaque reference. Never accept a file
  // path or infer the selected store from a display name. Claim and withdrawal
  // share the same lock so exactly one of them can win.
  async function originalSelection(
    id: string,
    installation: string,
    withdraw: boolean,
    beforeDeployment = false,
  ): Promise<Result> {
    return lock(() => {
      if (!/^xsel_[a-f0-9]{48}$/.test(id) || !/^install_[a-f0-9]{64}$/.test(installation))
        return blocked("CHECK_ORIGINAL_SELECTION");
      const current = options.binding();
      if (beforeDeployment && (current || options.hasToken()))
        return blocked("CHECK_ORIGINAL_STORE");
      if (
        current
          ? current.openingId !== installation ||
            !options.hasToken() ||
            (current.excelSelection !== undefined && current.excelSelection !== id)
          : options.hasToken()
      )
        return blocked("CHECK_ORIGINAL_STORE");
      const entry = load();
      if (!entry) return { status: "inactive" };
      if (
        entry.id !== id ||
        (beforeDeployment && entry.opening !== undefined) ||
        (entry.opening !== undefined && entry.opening !== installation) ||
        (current && (current.excelSelection !== id || entry.opening !== installation))
      )
        return blocked("CHECK_ORIGINAL_SELECTION");
      if (entry.phase === "sent" || entry.phase === "done") return { status: "dispatched" };
      if (entry.phase !== "selected") return blocked("CHECK_ORIGINAL_SELECTION");
      if (!withdraw) return { status: "pending" };
      unlinkSync(file);
      return { status: "cancelled", uploaded: false };
    });
  }
  async function resume(
    id: string,
    binding: Binding,
    store: SelectedStore & {
      storeSnapshot(): Promise<{ status: string; local_products: number | null; code?: string }>;
    },
    checkOwner?: () => Promise<boolean>,
  ): Promise<Result> {
    const entry = await lock(() => (active(binding, id) ? load() : undefined));
    if (!entry || entry.id !== id || entry.opening !== binding.openingId)
      return blocked("SELECTION_NOT_ACTIVE");
    if (entry.phase === "selected" && entry.privateOwner && !checkOwner)
      return blocked("PRIVATE_OWNER_REQUIRED");
    const snapshot = await store.storeSnapshot();
    if (snapshot.status !== "ready_for_excel")
      return blocked(snapshot.code ?? "CHECK_ORIGINAL_STORE");
    if (entry.phase !== "selected") {
      if (!(await lock(() => active(binding, id) && load()?.id === id)))
        return blocked("SELECTION_NOT_ACTIVE");
      if (
        !entry.receipt ||
        ["unknown", "pending", "partial", "busy"].includes(String(entry.receipt.status))
      ) {
        const checked = await lookupExcelReceipt(store, entry.lookup);
        // Revalidate after the read, even if we fall back to a cached partial
        // receipt. A replacement desktop must never receive the prior rows.
        const matched = await lock(() => {
          const latest = active(binding, id) ? load() : undefined;
          if (
            latest?.id !== id ||
            latest.opening !== entry.opening ||
            latest.phase === "selected" ||
            latest.lookup.batch !== entry.lookup.batch
          )
            return false;
          if (checked.historical === true)
            save({ ...latest, historyDigest: receiptDigest(checked) });
          return true;
        });
        if (!matched) return blocked("SELECTION_NOT_ACTIVE");
        if (checked.historical === true) return checked;
      }
      return entry.phase === "done" && entry.receipt
        ? { ...entry.receipt, local_replay: true }
        : unknown;
    }
    if (snapshot.local_products !== 0) return blocked("CHECK_EXISTING_PRODUCTS");
    let sent = false,
      ownerLost = false;
    let result = await publishSelectedWorkbook(entry, false, store, false, {
      digest: entry.digest,
      claim: async (lookup, checkFile) => {
        if (entry.privateOwner && !(await checkOwner!().catch(() => false))) {
          ownerLost = true;
          return false;
        }
        return lock(() => {
          const latest = load();
          if (
            !active(binding, id) ||
            latest?.id !== id ||
            latest.phase !== "selected" ||
            latest.privateOwner !== entry.privateOwner ||
            latest.worksheet !== entry.worksheet ||
            latest.file !== entry.file ||
            latest.digest !== entry.digest ||
            latest.opening !== binding.openingId
          )
            return false;
          checkFile();
          // Persist before dispatch. A crash can lose a reply, never cause an automatic resend.
          save({ id, opening: latest.opening!, phase: "sent", lookup, expires: latest.expires });
          sent = true;
          return true;
        });
      },
    });
    if (ownerLost) return blocked("OWNER_CONTEXT_UNVERIFIED");
    if (sent) {
      // A lost response does not mean that publication failed. Only the
      // private original opening may query this exact dispatch automatically.
      if (entry.privateOwner && result.status === "unknown") {
        const dispatched = await lock(() => {
          const latest = active(binding, id) ? load() : undefined;
          return latest?.phase === "sent" && latest.id === id && latest.opening === entry.opening
            ? latest.lookup
            : undefined;
        });
        if (!dispatched) return unknown;
        const checked = await lookupExcelReceipt(store, dispatched, true);
        if (checked.historical === true) result = checked;
      }
      try {
        await lock(() => {
          const latest = load();
          if (
            !active(binding, id) ||
            latest?.id !== id ||
            latest.phase !== "sent" ||
            latest.opening !== entry.opening
          ) {
            result = unknown;
            return;
          }
          save({ ...latest, phase: "done", receipt: result });
        });
      } catch {
        // The sent marker prevents another dispatch, but the binding could
        // not be revalidated. Do not return details to an uncertain caller.
        return unknown;
      }
    } else if (result.code === "FILE_CHANGED" || result.status === "invalid") {
      // Another process may already have committed this same selection.
      // Never present a concurrent dispatch as an unsent replacement.
      const cancelled = await cancel(id);
      if (cancelled.code === "ALREADY_DISPATCHED") return unknown;
      if (cancelled.status !== "cancelled") return blocked("SELECTION_NOT_ACTIVE");
    }
    return result;
  }
  function receiptDigest(value: Result) {
    return createHash("sha256").update(JSON.stringify(value)).digest("hex");
  }
  // The host may expose only the result for the exact encrypted selection.
  // No file, worksheet, store identifier, operation hash or retry token is needed in chat.
  async function confirmReceipt(id: string, binding: Binding, result: Result): Promise<Result> {
    return lock(() => {
      const entry = active(binding, id) ? load() : undefined;
      if (
        !entry ||
        entry.id !== id ||
        entry.opening !== binding.openingId ||
        entry.phase === "selected"
      )
        return unknown;
      const { local_replay, ...report } = result;
      if (local_replay !== undefined && local_replay !== true) return unknown;
      if (report.historical === true && receiptDigest(report) === entry.historyDigest) {
        if (local_replay !== undefined || report.replay !== true) return unknown;
      } else if (!entry.receipt || receiptDigest(report) !== receiptDigest(entry.receipt))
        return unknown;
      const verified = projectReceipt(report, { ...entry.lookup, fields: [] });
      if (!verified.operation || !verified.saved || !Array.isArray(verified.rows)) {
        if (
          report.status === "invalid" ||
          report.status === "blocked" ||
          report.status === "busy"
        ) {
          const { operation: _operation, ...safe } = verified;
          return safe;
        }
        return unknown;
      }
      const { operation: _operation, ...safe } = verified;
      return {
        ...safe,
        ...(local_replay === true ? { local_replay: true } : {}),
        ...(report.historical === true ? { historical: true } : {}),
      };
    });
  }

  // The trusted launcher revalidates local intent before publication.
  // Never attach, send or return the path, digest or workbook here.
  async function checkBeforeDeployment(id?: string): Promise<Result> {
    return lock(() => {
      if (options.binding() || options.hasToken()) return blocked("CHECK_ORIGINAL_STORE");
      const entry = load();
      if (!id) return entry ? blocked("OTHER_SELECTION_PENDING") : { status: "verified" };
      if (entry?.phase !== "selected" || entry.id !== id || entry.opening)
        return blocked("SELECTION_NOT_ACTIVE");
      const { report, digest } = inspectOpeningWorkbook(entry.file, entry.worksheet);
      if (report.status !== "checked" || !digest || digest !== entry.digest)
        return blocked("FILE_CHANGED");
      return { status: "verified" };
    });
  }
  return {
    prepare,
    attach,
    cancel,
    resume,
    checkBeforeDeployment,
    originalSelection,
    confirmReceipt,
  };
}
