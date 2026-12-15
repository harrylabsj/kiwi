import { checkBuyerDialogs } from "./dialog-review.js";
import { devicePin } from "./device-continuity.js";
import { createHash, createPublicKey } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { auditedCollectionSwitch } from "../merchant-core/collection/alipay-store.js";
import { DatabaseSync } from "node:sqlite";
import { A2A_SIGNING_KEY_FILE, loadA2aSigningIdentityFromFile } from "../a2a/signing-key.js";
import { readAdminCredentials } from "../auth/merchant-sessions.js";
import { merchantIdentityPath } from "./merchant-identity.js";
import type { CloudRuntimeConfig } from "./config.js";
import type { VerifiedBinding } from "./connect-service.js";
import type { CloudRequestListener } from "./http-router.js";
import {storeBindingReference} from "./store-binding-reference.js";
import {desktopGrants} from "./desktop-readback.js";
import { isWorkbuddyAppOrigin } from "./access/workbuddy-share-link.js";

function existing(file: string) {
  const stat = lstatSync(file);
  if (!stat.isFile() || !stat.size) throw Error("Invalid store state");
}

/** The pilot targets one persisted store. Never initialize a fresh empty store
 * on top of a deployment that was supposed to be an upgrade. */
export function pilotTargetsStore(dataDir: string, configuredOwner: string, requested: string) {
  const file = merchantIdentityPath(dataDir);
  const actual = existsSync(file)
    ? JSON.parse(readFileSync(file, "utf8")).owner_id
    : configuredOwner;
  return actual === requested;
}

export function checkPilotState(config: CloudRuntimeConfig, owner: string) {
  const { dataDir, productsFile } = config;
  if (!productsFile) throw Error("Missing product table");
  for (const file of [
    productsFile,
    merchantIdentityPath(dataDir),
    join(dataDir, A2A_SIGNING_KEY_FILE),
    join(dataDir, "admin-credentials.json"),
    join(dataDir, "state.sqlite"),
    join(dataDir, "oauth.sqlite"),
  ])
    existing(file);
  const identity = JSON.parse(readFileSync(merchantIdentityPath(dataDir), "utf8"));
  const admin = readAdminCredentials(dataDir);
  if (
    !admin ||
    !identity.agent_id ||
    identity.owner_id !== owner ||
    admin.merchant_id !== owner ||
    admin.principal_id !== identity.agent_id ||
    !admin.password_hash
  )
    throw Error("Original store unavailable");
  const signer = loadA2aSigningIdentityFromFile(join(dataDir, A2A_SIGNING_KEY_FILE));
  if (!createPublicKey(signer.privateKeyPem).equals(createPublicKey(signer.publicKeyPem)))
    throw Error("Store identity mismatch");
  const product = JSON.parse(readFileSync(productsFile, "utf8"));
  if (
    (product.runtime_owner_id ?? product.merchant_id) !== owner ||
    !Array.isArray(product.products)
  )
    throw Error("Product store mismatch");
  for (const name of ["state.sqlite", "oauth.sqlite"]) {
    const db = new DatabaseSync(join(dataDir, name), { readOnly: true });
    try {
      if (db.prepare("pragma quick_check(1)").get()?.quick_check !== "ok")
        throw Error("Store integrity check failed");
    } finally {
      db.close();
    }
  }
  return identity.agent_id as string;
}

// A deployment operator must select one existing configuration by its
// opaque revision. A flag, a client name or a reported enabled state alone
// never waives channel retention. The version must belong to the same owner.
export function pilotCollectionRevision(db:DatabaseSync,owner:string,principal:string,pin:string){
  const proof=auditedCollectionSwitch(db,owner,principal);
  return proof?.state==="enabled" && proof.version===pin ? pin : undefined;
}

// Preserve the legacy entry if a store lost its signing authority. A store
// that never enrolled a credential may still open without an extra device step.
function approvalDeviceHold(db:DatabaseSync,merchant:string,actor:string,origin:string,now:number) {
  const keys=db.prepare(
    "SELECT credential_id,rp_id,origin,public_key_pem,sign_count,revoked_at FROM workbench_webauthn_credentials WHERE merchant_id=? AND actor_id=?"
  ).all(merchant,actor);
  const active=keys.filter(k=>k.revoked_at===null);
  if (!active.length && (keys.length || db.prepare(
    "SELECT 1 FROM workbench_webauthn_registrations WHERE merchant_id=? AND actor_id=? AND used_at IS NOT NULL LIMIT 1"
  ).get(merchant,actor) || db.prepare(
    "SELECT 1 FROM workbench_approval_decisions WHERE merchant_id=? AND actor_id=? LIMIT 1"
  ).get(merchant,actor))) return "approval_recovery_required";
  for(const key of active){
    if(key.origin!==origin || key.rp_id!==new URL(origin).hostname ||
       typeof key.credential_id!=="string" || !key.credential_id ||
       typeof key.sign_count!=="number" || !Number.isSafeInteger(key.sign_count) || key.sign_count<0 ||
       typeof key.public_key_pem!=="string") return "approval_recovery_required";
    try{
      const publicKey=createPublicKey(key.public_key_pem);
      if(publicKey.asymmetricKeyType!=="ec" || publicKey.asymmetricKeyDetails?.namedCurve!=="prime256v1")
        return "approval_recovery_required";
    }catch{return "approval_recovery_required";}
  }
  // An older, unsigned page is obsolete once that exact generation has a
  // decision. Never block forever on expired or superseded pages.
  const open=db.prepare(`SELECT expires_at FROM workbench_webauthn_registrations
    WHERE merchant_id=? AND actor_id=? AND used_at IS NULL
    UNION ALL SELECT expires_at FROM workbench_device_operations
    WHERE merchant_id=? AND actor_id=? AND completed_at IS NULL
    UNION ALL SELECT r.expires_at FROM workbench_confirmation_requests r
    WHERE r.merchant_id=? AND r.consumed_at IS NULL AND NOT EXISTS (
      SELECT 1 FROM workbench_approval_decisions d WHERE d.merchant_id=r.merchant_id
        AND d.candidate_id=r.candidate_id AND d.approval_generation=r.approval_generation)`).all(merchant,actor,merchant,actor,merchant);
  for(const row of open){
    const until=Date.parse(String(row.expires_at));
    if(!Number.isFinite(until))return "check_unavailable";
    if(until>now)return "approval_in_progress";
  }
}

type Options = {
  config: CloudRuntimeConfig;
  owner: string;
  principal: string;
  requested?: string;
  enabled: boolean;
  db?: DatabaseSync;
  pending: () => number;
  deviceProof?: () => string | null | undefined;
  state: string;
  binding: () => Promise<VerifiedBinding | null | undefined>;
  approvedCard: () => Promise<VerifiedBinding | null | undefined>;
  catalogMerchant: () => string | undefined;
  reviewPublications:(active:VerifiedBinding)=>Promise<Record<string,unknown>>;
  ready: () => Promise<boolean>;
  desktopReadVerified:(active:VerifiedBinding)=>boolean;
  collection?:()=>string|undefined;
  weixin?:()=>string|undefined;
  now?: () => number;
};

export async function evaluateChatPilot(input: Options) {
  if (!input.requested) return "off";
  if (input.requested !== input.owner) return "owner_mismatch";
  const { db, config, owner, principal } = input;
  if (
    !input.enabled ||
    !db ||
    config.sample ||
    !config.catalogUrl?.startsWith("https://") ||
    !isWorkbuddyAppOrigin(new URL(config.publicOrigin)) ||
    config.a2aAuth.mode !== "signature"
  )
    return "incompatible_runtime";
  try {
    if (input.state !== "OPERATING") return "service_not_operating";
    const dir = join(
      config.dataDir,
      "weixin-workbench",
      createHash("sha256").update(owner).digest("hex"),
    );
    const channelsReady=()=>{
      const parent=lstatSync(join(config.dataDir,"weixin-workbench"),{throwIfNoEntry:false});
      if(parent&&!parent.isDirectory())return false;
      const wx=lstatSync(dir,{throwIfNoEntry:false});
      if(wx&&!wx.isDirectory())return false;
      const credentials=lstatSync(join(dir,"credentials.json"),{throwIfNoEntry:false});
      if(!input.weixin&&credentials)return false;
      // Missing credentials are not proof of an intentional disconnect.
      if(!credentials&&wx){
        if(lstatSync(join(dir,"sync.json"),{throwIfNoEntry:false}))return false;
        const file=join(dir,"owner-conversation.v1.sqlite");
        const saved=lstatSync(file,{throwIfNoEntry:false});
        if(saved){
          if(!saved.isFile()||saved.nlink!==1||!saved.size)return false;
          const previous=new DatabaseSync(file,{readOnly:true});
          try {
            if(previous.prepare("SELECT 1 FROM owner_binding LIMIT 1").get()||
              previous.prepare("SELECT 1 FROM owner_turn WHERE state NOT IN ('previewed','accepted','void') LIMIT 1").get())return false;
          } finally { previous.close(); }
        }
      }
      if(input.weixin&&(!credentials?.isFile()||!input.weixin()))return false;
      const proof=auditedCollectionSwitch(db,owner,principal);
      if(!proof)return false;
      if(!input.collection)return proof.state==="disabled";
      const version=input.collection();
      return !!version && proof.state==="enabled" && version===proof.version;
    };
    const now = input.now ?? Date.now;
    // Repeat the local checks after network I/O. The desktop grant and
    // approval database can change while the original publication is checked.
    const localHold = () => {
      if (input.state !== "OPERATING") return "service_not_operating";
      if (!channelsReady()) return "protected_channel_in_use";
      const pending = input.pending();
      if (!Number.isSafeInteger(pending) || pending < 0) return "check_unavailable";
      if (
        pending > 0 ||
        db
          .prepare(
            "SELECT 1 FROM workbench_approval_outbox WHERE merchant_id=? AND status IN ('pending','leased') LIMIT 1",
          )
          .get(owner)
      )
        return "pending_approval";
      if (
        // readPending() excludes approved commands. A restart can leave
        // one between the decision and execution, even without an outbox.
        db.prepare("SELECT 1 FROM action_candidates WHERE principal_id=? AND status='approved' LIMIT 1")
          .get(principal) ||
        db
          .prepare(
            "SELECT 1 FROM merchant_management_operations WHERE merchant_id=? AND status IN ('accepted','running','unknown') LIMIT 1",
          )
          .get(owner) ||
        db
          .prepare(
            "SELECT 1 FROM workbench_approval_operations WHERE merchant_id=? AND status IN ('accepted','running','unknown') LIMIT 1",
          )
          .get(owner) ||
        db
          .prepare(
            "SELECT 1 FROM workbench_reconciliation_jobs WHERE merchant_id=? AND status<>'completed' LIMIT 1",
          )
          .get(owner)
      )
        return "pending_reconciliation";
      const dialogs = checkBuyerDialogs(config.dataDir);
      if (dialogs === "pending") return "pending_reconciliation";
      if (dialogs !== "clear") return "check_unavailable";
      const pinned = devicePin(db,config.publicOrigin);
      if (pinned === null || input.deviceProof?.() !== pinned) return "device_authority_unverified";
      const deviceHold = approvalDeviceHold(db,owner,principal,config.publicOrigin,now());
      if(deviceHold) return deviceHold;
      if (!desktopGrants({dir:config.dataDir,owner,principal,now},!!input.collection||!!input.weixin).size)
        return "desktop_authorization_required";
    };
    const initial=localHold();
    if(initial)return initial;
    const active = await input.binding();
    if (
      !active?.cardRevision ||
      active.cardRevision < 1 ||
      !active.bindingId ||
      !active.merchantId ||
      active.merchantId !== input.catalogMerchant() ||
      active.runtimeOrigin !== config.publicOrigin ||
      !(Date.parse(active.expiresAt) > now())
    )
      return "binding_not_verified";
    if (!(await input.ready())) return "store_not_ready";
    const review=await input.reviewPublications(active);
    if(review.status==="pending")return "pending_publication";
    if(review.status!=="clear"||review.pending_batches!==0||review.open_previews!==0||
      review.uncertain_items!==0||review.unsent_items!==0)return "publication_check_unavailable";
    // A binding revision alone does not establish the contents a buyer
    // receives. Recheck the same original publication after listing I/O.
    const card = await input.approvedCard().catch(()=>undefined);
    if (!card || !card.approvedCardDigest || !/^sha256:[0-9a-f]{64}$/.test(card.approvedCardDigest) ||
        !(Date.parse(card.expiresAt)>now()) || card.cardRevision!==active.cardRevision ||
        storeBindingReference(card)!==storeBindingReference(active)) return "public_card_unverified";
    if (Date.parse(active.expiresAt) <= now() || active.merchantId!==input.catalogMerchant()) return "binding_not_verified";
    const changed=localHold();
    if(changed)return changed;
    if(!input.desktopReadVerified(card))return "desktop_read_required";
    return "enabled";
  } catch {
    return "check_unavailable";
  }
}

/** Never echo the request, share code, store name or operational state. */
const message = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Kiwi · 商家会话</title>
<style>body{font:16px/1.7 system-ui,sans-serif;background:#f4f7f5;color:#172e22;margin:0;padding:12vh 8vw}main{max-width:32rem;margin:auto}strong{color:#205c43;font-size:1.5rem}h1{font-size:1.4rem}p{margin:1rem 0}</style></head>
<body><main><strong>kiwi</strong><h1>请回到 WorkBuddy 会话</h1><p>查看店铺、上架商品和处理询价，都可以在会话里说。</p><p>例如“把我指定的 Excel 里的商品上架”。</p><p>换了设备？请在会话中说“帮我找回原店”。</p></main></body></html>`;

export const chatPilotPage: CloudRequestListener = (req, res) => {
  const read = req.method === "GET" || req.method === "HEAD";
  res.writeHead(read ? 200 : 405, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "content-security-policy":
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    ...(!read ? { allow: "GET, HEAD" } : {}),
  });
  res.end(req.method === "GET" ? message : undefined);
};
