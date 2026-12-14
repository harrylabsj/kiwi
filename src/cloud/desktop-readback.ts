import { createHash, randomBytes } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { grantReference } from "../auth/merchant-authorization.js";
import { writeFileAtomic } from "../fs/atomic-write.js";
import { projectFileProduct } from "../mcp/file-product-tools.js";
import { migrationDigest } from "../mcp/migration-input.js";
import type { VerifiedBinding } from "./connect-service.js";
import { storeBindingReference } from "./store-binding-reference.js";
import type { CloudProductRecord } from "./product-source.js";

interface Context {
  dir: string;
  owner: string;
  principal: string;
  now?: () => number;
}
type Inputs = Context & {
  products: () => readonly CloudProductRecord[];
  collection?: () => string | undefined;
  weixin?: () => string | undefined;
};
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const name = "workbuddy-migration-check.json";
const ttl = 30 * 60_000;

/** DCR names are self-reported, never proof of an installed client. The
 * live grant, not a name supplied by an assistant, must match the receipt. */
export function desktopGrants(input: Context, requireChannels = false) {
  const db = new DatabaseSync(join(input.dir, "oauth.sqlite"), { readOnly: true });
  const now = (input.now ?? Date.now)();
  try {
    const rows = db
      .prepare(
        `SELECT t.access_digest,t.client_id,t.scope,t.expires_at,c.redirect_uris_json
      FROM oauth_tokens t JOIN oauth_clients c ON c.client_id=t.client_id
      WHERE t.merchant_id=? AND t.principal_id=? AND t.revoked_at IS NULL
      AND c.client_name='kiwi-workbuddy-adapter'`,
      )
      .all(input.owner, input.principal);
    const grants = new Map<string, string>();
    for (const row of rows) {
      const scopes = String(row.scope).split(/\s+/);
      if (
        !(Date.parse(String(row.expires_at)) > now) ||
        !scopes.includes("merchant:read") ||
        (requireChannels && !scopes.includes("merchant:channels-read")) ||
        !scopes.includes("merchant:excel-publish")
      )
        continue;
      let redirects;
      try {
        redirects = JSON.parse(String(row.redirect_uris_json));
      } catch {
        continue;
      }
      if (
        !Array.isArray(redirects) ||
        redirects.length !== 1 ||
        typeof redirects[0] !== "string" ||
        !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/oauth\/callback$/.test(redirects[0])
      )
        continue;
      grants.set(grantReference(String(row.access_digest)), hash(String(row.client_id)));
    }
    return grants;
  } finally {
    db.close();
  }
}

/** A scoped, local observation of a successful read. It does not change
 * routing or grant any permissions. No raw products, identifiers or tokens. */
export function desktopReadback(input: Inputs) {
  const file = join(input.dir, name);
  const now = input.now ?? Date.now;
  const tenant = hash(JSON.stringify([input.owner, input.principal]));
  const grantsForStore = () => desktopGrants(input, !!input.collection || !!input.weixin);
  const weixinMarker = () => {
    if (!input.weixin) return;
    const version = input.weixin();
    if (!version) return null;
    return hash(JSON.stringify(["weixin-v1", tenant, version]));
  };
  const cardMarker = (active: VerifiedBinding) => {
    if (!Number.isSafeInteger(active.cardRevision) || Number(active.cardRevision)<1 ||
        typeof active.approvedCardDigest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(active.approvedCardDigest))
      return;
    return hash(JSON.stringify(["public-card-v1", tenant, storeBindingReference(active),
      active.cardRevision, active.approvedCardDigest]));
  };
  const collectionMarker = () => {
    if (!input.collection) return;
    const version = input.collection();
    if (!version) return null;
    return hash(JSON.stringify(["collection-v1", tenant, version]));
  };
  const read = () => {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o077 || stat.size > 2048)
      throw Error("Invalid readback state");
    const data = JSON.parse(readFileSync(file, "utf8"));
    if (data?.version !== 1 || data.tenant !== tenant) throw Error("Foreign readback");
    return data;
  };
  const save = (value: object) => writeFileAtomic(file, JSON.stringify(value));
  const snapshot = (ref: string) => {
    const items = input.products().map((row) => projectFileProduct(input.owner, row));
    return { count: items.length, digest: migrationDigest(ref, items) };
  };
  // Only an uninterrupted, unfiltered walk under this same OAuth grant
  // produces a one-use challenge. A copied digest by itself is insufficient.
  const walks = new Map<
    string,
    {
      expires: number;
      total: number;
      offset: number;
      ticket?: string;
      channelTicket?: string;
      weixinTicket?: string;
      weixinMarker?: string;
      marker?: string;
    }
  >();
  function page(grant: string, cursor: string, count: number, total: number) {
    const time = now();
    for (const [id, walk] of walks) if (time >= walk.expires) walks.delete(id);
    if (cursor === "0") {
      if (walks.size >= 64 && !walks.has(grant)) return;
      walks.set(grant, { expires: time + 5 * 60000, total, offset: 0 });
    }
    const current = walks.get(grant);
    if (
      !current ||
      current.ticket ||
      String(current.offset) !== cursor ||
      current.total !== total ||
      !Number.isSafeInteger(total) ||
      !Number.isSafeInteger(count) ||
      count < 1 ||
      count > 20 ||
      current.offset + count > total
    ) {
      walks.delete(grant);
      return;
    }
    if (cursor === "0") {
      // A new migration walk supersedes this grant's pending check. Retire
      // it before returning any rows, even if the caller never finishes.
      // Ordinary product reads and already admitted stores are unaffected.
      let previous;
      try {
        previous = read();
      } catch (error) {
        // A full walk can replace a malformed receipt, which is never valid.
        if (!(error instanceof SyntaxError)) throw error;
      }
      if (previous?.phase === "checked" && previous.grant === grant)
        save({ version: 1, tenant, phase: "inactive" });
    }
    current.offset += count;
    if (current.offset === total) current.ticket = randomBytes(32).toString("hex");
    return current.ticket;
  }
  // Only the grant that just read the complete product list may perform
  // the protected channel check. The acknowledgement is ephemeral.
  function channel(grant: string, ticket: string, kind: "alipay" | "weixin" = "alipay") {
    const walk = walks.get(grant);
    if (
      !(kind === "weixin" ? input.weixin : input.collection) ||
      !walk?.ticket ||
      walk.ticket !== ticket ||
      walk.expires <= now() ||
      (kind === "weixin" ? walk.weixinTicket : walk.channelTicket) ||
      !grantsForStore().has(grant)
    )
      return;
    if (kind === "weixin") {
      const version = weixinMarker();
      if (!version) return;
      walk.weixinMarker = version;
      walk.weixinTicket = randomBytes(32).toString("hex");
      return walk.weixinTicket;
    }
    const marker = collectionMarker();
    if (!marker) return;
    walk.marker = marker;
    walk.channelTicket = randomBytes(32).toString("hex");
    return walk.channelTicket;
  }
  function record(args: Record<string, unknown>, grant: string, active: VerifiedBinding) {
    const ref = storeBindingReference(active);
    const card = cardMarker(active);
    const failed = { status: "unverified", code: "CHECK_ORIGINAL_STORE" };
    if (
      Object.keys(args).sort().join() !==
        (input.collection
          ? "binding_ref,collection_ticket,count,digest,ticket"
          : "binding_ref,count,digest,ticket") +
          (input.weixin ? ",weixin_ticket" : "") ||
      args.binding_ref !== ref ||
      !card ||
      !(Date.parse(active.expiresAt) > now())
    )
      return failed;
    const walk = walks.get(grant);
    if (
      !walk?.ticket ||
      args.ticket !== walk.ticket ||
      walk.total !== args.count ||
      walk.expires <= now()
    )
      return failed;
    walks.delete(grant);
    const marker = collectionMarker();
    const weixin = weixinMarker();
    if (
      weixin === null ||
      weixin !== walk.weixinMarker ||
      (input.weixin && (!walk.weixinTicket || walk.weixinTicket !== args.weixin_ticket)) ||
      marker === null ||
      marker !== walk.marker ||
      (input.collection && (!walk.channelTicket || walk.channelTicket !== args.collection_ticket))
    )
      return failed;
    const client = grantsForStore().get(grant);
    if (!client) return failed;
    const { count, digest } = snapshot(ref);
    if (count === 0 || args.count !== count || args.digest !== digest) return failed;
    save({
      version: 1,
      tenant,
      client,
      grant,
      binding: ref,
      card,
      phase: "checked",
      ...(marker ? { collection: marker } : {}),
      ...(weixin ? { weixin } : {}),
      count,
      digest,
      at: now(),
    });
    return {
      status: "verified",
      public_card_checked: true,
      entry_mode: "legacy",
      count,
      digest,
      binding_ref: ref,
      ...(marker ? { collection_checked: true } : {}),
      ...(weixin ? { weixin_checked: true } : {}),
    };
  }
  function valid(active: VerifiedBinding) {
    const data = read();
    if (
      !data ||
      !(Date.parse(active.expiresAt) > now()) ||
      !data.card || data.card !== cardMarker(active) ||
      data.binding !== storeBindingReference(active) ||
      typeof data.grant !== "string" ||
      !/^[a-f0-9]{64}$/.test(data.grant) ||
      typeof data.client !== "string" ||
      !/^[a-f0-9]{64}$/.test(data.client)
    )
      return false;
    const marker = collectionMarker();
    if (marker === null || marker !== data.collection) return false;
    const weixin = weixinMarker();
    if (weixin === null || weixin !== data.weixin) return false;
    const grants = grantsForStore();
    // Normal product edits and token refreshes on an already admitted desktop
    // must not cause an automatic fallback. Revoked clients never qualify.
    if (data.phase === "admitted") return grants.get(data.grant) === data.client;
    if (
      data.phase !== "checked" ||
      grants.get(data.grant) !== data.client ||
      !Number.isSafeInteger(data.at) ||
      now() < data.at ||
      now() - data.at >= ttl
    )
      return false;
    const current = snapshot(data.binding);
    return current.count > 0 && data.count === current.count && data.digest === current.digest;
  }
  function start(active: VerifiedBinding) {
    if (!valid(active)) throw Error("Desktop check expired");
    const data = read();
    if (data.phase === "checked")
      save({
        version: 1,
        tenant,
        grant: data.grant,
        client: data.client,
        binding: data.binding,
        card: data.card,
        phase: "admitted",
        ...(data.collection ? { collection: data.collection } : {}),
        ...(data.weixin ? { weixin: data.weixin } : {}),
      });
  }
  function rotate(previous: string, current: string) {
    const data = read();
    if (
      data?.phase === "admitted" &&
      data.grant === previous &&
      typeof data.client === "string" &&
      grantsForStore().get(current) === data.client
    )
      save({ ...data, grant: current });
  }
  function canReview(grant: string, ticket: unknown, count: unknown) {
    const walk = walks.get(grant);
    return !!walk?.ticket && walk.ticket === ticket && walk.total === count &&
      walk.expires > now() && grantsForStore().has(grant);
  }
  function discardWalk(grant: string, ticket: unknown) {
    const walk = walks.get(grant);
    if (!walk?.ticket || walk.ticket !== ticket) return;
    walks.delete(grant);
  }
  function leave(discardCheck = false) {
    const data = read();
    if (data?.phase === "admitted" || (discardCheck && data?.phase === "checked"))
      save({ version: 1, tenant, phase: "inactive" });
  }
  return { page, channel, record, valid, start, leave, rotate, canReview, discardWalk };
}
