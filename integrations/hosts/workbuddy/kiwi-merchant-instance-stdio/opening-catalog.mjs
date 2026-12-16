/** Private owner-session bridge. The host, never the model, supplies the authenticated
 * transport, operation key, account scope and protected review surface. No confirmation
 * or cancellation endpoint is callable from this module. */
import { createHash } from "node:crypto";

const hash = value => "sha256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");
const validDigest = value => typeof value === "string" && /^sha256:[0-9a-f]{64}$/.test(value);
const fields = ["name", "organization", "description", "version"];

function profile(name) {
  return {
    name, organization: name, version: "1.0.0",
    description: "采购方 Agent 可发现并向本店发送询价；本服务仅按商家已配置规则报价。",
  };
}

function check(value) {
  if (!value) throw Error("Original opening unavailable");
}

export function catalogSession(settings) {
  const { origin, requestId, accountScope, merchantId, ownerFetch, presentReview,
    workbuddyAccountProof } = settings ?? {};
  // workbuddyAccountProof（可选，受信宿主回调）：仅在新建开店 POST 前以
  // {accountScope, merchantId, requestId: key, audience: origin} 调用一次，返回
  // {proof, signature}。已配置时任何异常、形状不匹配、过期、重复签名或缺失签发
  // 都让创建 POST 硬停，绝不发送、绝不回退为无证明请求；未配置时保持旧 v1 行为。
  // proof 用可信宿主签署的独立用途证明（KIWI_CATALOG_OPENING_HOST_PUBLIC_KEY_HEX
  // 验签），不复用 Catalog issuer 私钥；有效期不超过 300 秒。
  const hasProof = typeof workbuddyAccountProof === "function";
  // 配置了但不是函数（含 null）属于无效配置：硬停，绝不静默降级为 v1。
  check(hasProof || workbuddyAccountProof === undefined);
  const requestKey = () => {
    check(typeof origin === "string" && origin.startsWith("https://") && new URL(origin).origin === origin &&
      typeof requestId === "string" && /^[A-Za-z0-9_-]{16,96}$/.test(requestId) &&
      validDigest(accountScope) && typeof merchantId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(merchantId) &&
      typeof ownerFetch === "function" && typeof presentReview === "function");
    return hash(["kiwi.workbuddy-request.v1", accountScope, merchantId, requestId]).slice(7);
  };
  const path = "/v1/accounts/store-openings";
  const validId = value => typeof value === "string" && /^opn_[A-Za-z0-9_-]{32}$/.test(value);

  // 已核实账号摘要（新模式绑定）：每次 GET/POST 返回的 workbuddy_account_ref
  // 都必须是与本次 accountScope 一致的有效摘要。配置了 proof 或本会话已见过该
  // 字段后，缺字段一律拒绝；仅在未配置且从未出现时兼容旧 v1 原单。
  let seenAccountRef = false;
  function checkAccountRef(view) {
    if (!("workbuddy_account_ref" in view)) {
      check(!hasProof && !seenAccountRef);
      return;
    }
    const ref = view.workbuddy_account_ref;
    check(typeof ref === "string" && validDigest(ref) && ref === accountScope);
    seenAccountRef = true;
  }

  // 新建开店 POST 前调用的受信证明回调。仅在创建时执行，供确认的后续读取不调用。
  // 回调异常、返回形状不匹配、跨账号/跨请求、超 300 秒有效期、已过期或重复签名
  // 一律硬停，绝不发送无证明请求。
  let usedIdentitySignature;
  async function workbuddyIdentity(key) {
    check(hasProof);
    const returned = await workbuddyAccountProof({ accountScope, merchantId, requestId: key, audience: origin });
    check(returned !== null && typeof returned === "object" && !Array.isArray(returned));
    const signature = returned.signature;
    const proof = returned.proof;
    check(typeof signature === "string" && /^[0-9a-f]{128}$/.test(signature) &&
      proof !== null && typeof proof === "object" && !Array.isArray(proof));
    check(JSON.stringify(Object.keys(proof).sort()) === JSON.stringify(
      ["account_scope", "audience", "expires_at", "issued_at", "merchant_id", "purpose", "request_id"]));
    check(proof.purpose === "kiwi.workbuddy-account.v1" && proof.audience === origin &&
      proof.account_scope === accountScope && validDigest(proof.account_scope) &&
      proof.merchant_id === merchantId && proof.request_id === key);
    // 严格有效期窗口：0 < expires_at - issued_at <= 300，且签发不早于当下、
    // 当下严格早于到期；零宽窗口、未来签发或已过期一律硬停。
    check(Number.isSafeInteger(proof.issued_at) && Number.isSafeInteger(proof.expires_at) &&
      proof.issued_at < proof.expires_at && proof.expires_at - proof.issued_at <= 300);
    const now = Math.floor(Date.now() / 1000);
    check(proof.issued_at <= now && now < proof.expires_at);
    check(usedIdentitySignature !== signature);
    usedIdentitySignature = signature;
    return { proof, signature };
  }

  async function call(key, id, body) {
    check(id === "current" || validId(id) || (id === "" && body));
    const url = origin + path + (id ? "/" + id : "");
    const response = await ownerFetch(url, {
      method: body ? "POST" : "GET", credentials: "same-origin", cache: "no-store", redirect: "error",
      signal: AbortSignal.timeout(15000),
      ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
    check(response.status === 200 && !response.redirected && (!response.url || response.url === url));
    const view = await response.json();
    check(validId(view.opening_id) && (!id || id === "current" || id === view.opening_id) &&
      view.merchant_id === merchantId && validDigest(view.intent_digest) &&
      view.request_ref === hash(["kiwi.opening-request.v1", merchantId, key]) &&
      JSON.stringify(view.actions) === '["runtime:bind","card:publish","heartbeat"]');
    checkAccountRef(view);
    // proof 只在创建 POST 的请求体里使用一次：任何回显都不得进入状态输出。
    const clean = { ...view };
    delete clean.workbuddy_identity;
    return clean;
  }
  function matchAccount(verified) {
    const catalog = verified?.storeInventory?.catalog;
    check(verified?.accountScope === accountScope && catalog?.accountScope === accountScope &&
      catalog?.account?.merchant_id === merchantId && catalog?.account?.email_verified === true);
    return catalog;
  }
  function matches(view, draft) {
    check(fields.every(field => view.profile?.[field] === draft.profile[field]) &&
      (draft.batch ? view.batch?.digest === draft.batch.digest && view.batch.rows === draft.batch.rows &&
        view.batch.visible_sheet === draft.batch.visible_sheet : view.batch === null));
  }

  let pinned;
  return {
    // Use the very same origin captured by the owner transport, even if a
    // caller replaces its settings while a review is on screen.
    get origin() {
      requestKey();
      return origin;
    },
    async review(verified, name, batch, prepared = false) {
      const key = requestKey();
      const state = matchAccount(verified).catalog_store_state;
      check(state === "pending" || (!prepared && state === "no_catalog_record"));
      const draft = { request_id: key, profile: profile(name), ...(batch ? { batch } : {}) };
      // A lost POST response is recovered by reading the same account's request.
      // Never treat a pending or foreign request as permission to create another.
      // 已配置新入口时禁止无证明的回读续办：命中已存在的原申请（pending 回读）
      // 必须携带新绑定模式的 workbuddy_account_ref，旧单（无该字段）一律停止，
      // 不回退为无证明创建；新建开店 POST 才携带同一请求的 workbuddy_identity。
      const view = state === "pending"
        ? await call(key, "current")
        : await call(key, "", {
            ...draft,
            ...(hasProof ? { workbuddy_identity: await workbuddyIdentity(key) } : {}),
          });
      if (hasProof && state === "pending") check(seenAccountRef);
      matches(view, draft);
      if (prepared) check(view.status === "awaiting_deployment");
      if (view.status === "awaiting_consent") {
        // The callback may wait for a login/decision. Its return value conveys no authority.
        await presentReview(origin + "/portal/openings/" + view.opening_id);
      } else check(view.status === "awaiting_deployment");
      const fresh = await call(key, view.opening_id);
      matches(fresh, draft);
      check(fresh.intent_digest === view.intent_digest);
      if (fresh.status === "canceled") return "OPENING_CANCELED";
      if (fresh.status === "expired") return "OPENING_EXPIRED";
      check(fresh.status === "awaiting_deployment");
      pinned = { key, draft, id: view.opening_id, digest: view.intent_digest };
    },
    // Only the trusted reservation store may resolve the original id after a restart.
    // The "current" endpoint omits withdrawn requests and may select a different opening.
    async originalStatus(scope, openingRef) {
      check(scope === accountScope && validDigest(openingRef));
      const id = pinned?.id ?? await settings.readOriginalOpeningId?.();
      check(validId(id));
      const view = await call(requestKey(), id);
      check(hash(["kiwi.opening-resume.v1", merchantId, id, view.intent_digest]) === openingRef);
      check(["awaiting_deployment","awaiting_device","issued","authorized","verifying","bound",
        "published","needs_review","expired","canceled"].includes(view.status));
      check((!("signing_pending" in view) || (view.signing_pending === true && view.status === "awaiting_device")) &&
        (!("control_review_required" in view) || (view.control_review_required === true && view.status === "needs_review")));
      if (view.status === "published") check(validDigest(view.deployment_ref));
      else check(!("deployment_ref" in view));
      return {
        status:view.status,
        deploymentRef:view.deployment_ref,
        signing:view.signing_pending === true,
        controlReview:view.control_review_required === true,
      };
    },
    async verifyPublishedDeployment(scope, openingRef, deploymentRef) {
      check(scope === accountScope && validDigest(openingRef) && validDigest(deploymentRef));
      // An owner read is never permission to deploy, issue a grant or create a new shop.
      const view = await call(requestKey(), "current");
      check(view.status === "published" && view.deployment_ref === deploymentRef &&
        hash(["kiwi.opening-resume.v1", merchantId, view.opening_id, view.intent_digest]) === openingRef);
    },
    async verified(verified) {
      check(pinned && matchAccount(verified).catalog_store_state === "pending");
      const { key, draft, id, digest } = pinned;
      const view = await call(key, id);
      matches(view, draft);
      check(view.intent_digest === digest && view.status === "awaiting_deployment");
      return { ...verified, confirmedOpening: view };
    },
  };
}
