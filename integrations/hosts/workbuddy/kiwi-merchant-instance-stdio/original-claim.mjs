// Original application commands use signed host requests. Catalog retains the owner session,
// and stay scoped to the verified target. No private provider comes from MCP.
import { randomBytes, verify, createHash, createPublicKey } from "node:crypto";
import { reviewClaim, reviewItem } from "./claim-review.mjs";

const blocked = (code) => ({ status: "blocked", code });
const pending = { status: "pending", code: "CHECK_ORIGINAL_CLAIM" };
const hash = (value) => createHash("sha256").update(value).digest("hex");
const digest = (value) => typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);
const validId = (v) => typeof v === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(v);
class Stop extends Error {}
function requireClaim(ok, code = "ORIGINAL_CONTROL_UNVERIFIED") {
  if (!ok) throw new Stop(code);
}

// Signed live read from the independent installation authority. An account
// with a shared URL, or even a delegated administrator, is not the original owner.
async function original(p, signal) {
  const nonce = randomBytes(32).toString("hex");
  const { proof, signature } = await p.attestOriginal(nonce, signal);
  const record = [
    proof.purpose,
    nonce,
    proof.accountScope,
    proof.merchantId,
    proof.appId,
    proof.origin,
    proof.deploymentId,
    proof.keyThumbprint,
    proof.cardDigest,
    proof.storeName,
    proof.description,
    proof.originalOwner,
    proof.canManage,
    proof.free,
    proof.expires,
  ];
  requireClaim(
    proof.purpose === "kiwi.original-claim.v1" &&
      proof.nonce === nonce &&
      p.authorityKey.type === "public" &&
      p.authorityKey.asymmetricKeyType === "ed25519" &&
      typeof signature === "string" &&
      /^[a-f0-9]{128}$/.test(signature) &&
      verify(
        null,
        Buffer.from(JSON.stringify(record)),
        p.authorityKey,
        Buffer.from(signature, "hex"),
      ) &&
      Number.isSafeInteger(proof.expires) &&
      proof.expires > Date.now() &&
      proof.expires <= Date.now() + 60000 &&
      proof.originalOwner === true &&
      proof.canManage === true &&
      proof.free === true &&
      digest(proof.accountScope) &&
      digest(proof.cardDigest) &&
      validId(proof.merchantId) &&
      validId(proof.appId) &&
      validId(proof.deploymentId) &&
      typeof proof.origin === "string" &&
      /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.app\.workbuddy\.host$/.test(proof.origin) &&
      typeof proof.keyThumbprint === "string" &&
      /^[A-Za-z0-9_:-]{20,128}$/.test(proof.keyThumbprint) &&
      typeof proof.storeName === "string" &&
      proof.storeName.trim() &&
      proof.storeName.length <= 80 &&
      typeof proof.description === "string" &&
      proof.description.length <= 2048 &&
      !/[\p{Cc}\p{Cf}]/u.test(proof.storeName),
  );
  const owner = await p.currentOwner(signal);
  requireClaim(
    owner.accountScope === proof.accountScope &&
      owner.merchantId === proof.merchantId &&
      owner.storeName === proof.storeName &&
      owner.pinnedOrigin === proof.origin &&
      owner.pinnedThumbprint === proof.keyThumbprint &&
      owner.appId === proof.appId,
    "ORIGINAL_OWNER_MISMATCH",
  );
  signal.throwIfAborted();
  return Object.freeze({ ...proof, fingerprint: hash(JSON.stringify(record.slice(2, -1))) });
}

// A signed host request also has to reach the independently pinned runtime.
async function proveInstance(runtime, target) {
  const nonce = randomBytes(32).toString("hex");
  const result = await runtime("instance", { nonce }).catch(() => null);
  requireClaim(
    result && typeof result.publicKeyPem === "string" && result.publicKeyPem.length < 1024,
    "CLAIM_RUNTIME_REQUIRED",
  );
  const key = createPublicKey(result.publicKeyPem);
  const { crv, kty, x } = key.export({ format: "jwk" });
  const message = [
    "kiwi.original-instance.v1",
    target.origin,
    target.keyThumbprint,
    result.version,
    nonce,
    result.expires,
  ];
  requireClaim(
    key.asymmetricKeyType === "ed25519" &&
      result.origin === target.origin &&
      result.thumbprint === target.keyThumbprint &&
      "sha256:" + hash(JSON.stringify({ crv, kty, x })) === target.keyThumbprint &&
      typeof result.version === "string" &&
      /^\d+\.\d+\.\d+$/.test(result.version) &&
      Number.isSafeInteger(result.expires) &&
      result.expires > Date.now() &&
      result.expires <= Date.now() + 90000 &&
      typeof result.signature === "string" &&
      /^[a-f0-9]{128}$/.test(result.signature) &&
      verify(null, Buffer.from(JSON.stringify(message)), key, Buffer.from(result.signature, "hex")),
    "ORIGINAL_INSTANCE_MISMATCH",
  );
}

export function createOriginalClaim(p) {
  for (const field of ["currentOwner", "attestOriginal", "runtime", "catalog", "readBinding"])
    if (typeof p?.[field] !== "function") throw Error("CLAIM_PROVIDER_REQUIRED");
  if (p.authorityKey?.asymmetricKeyType !== "ed25519" || p.authorityKey.type !== "public")
    throw Error("CLAIM_AUTHORITY_REQUIRED");
  let busy = false;
  return async (readOnly, cancellation, conversation) => {
    if (busy) return { status: "claim_in_progress" };
    busy = true;
    let submitted = false;
    const deadline = (ms) =>
      AbortSignal.any([AbortSignal.timeout(ms), ...(cancellation ? [cancellation] : [])]);
    let signal = deadline(120000);
    try {
      const target = await original(p, signal);
      const recheck = async () =>
        requireClaim(
          (await original(p, signal)).fingerprint === target.fingerprint,
          "ORIGINAL_APPLICATION_CHANGED",
        );
      const runtime = (path, body) => p.runtime(target, path, body, signal);
      const status = async () => {
        // A cold runtime reports unknown until the live binding is revalidated.
        const remote = await p.readBinding(target, signal);
        const local = await runtime("status");
        if (remote?.state === "absent" && !local.bindingId && local.published === false)
          return local.status;
        requireClaim(
          remote?.state === "active" &&
            remote.merchantId === target.merchantId &&
            remote.origin === target.origin &&
            remote.keyThumbprint === target.keyThumbprint &&
            remote.bindingId &&
            local.bindingId === remote.bindingId &&
            Date.parse(remote.expiresAt) > Date.now(),
          "BINDING_CONFLICT",
        );
        return remote.published === true && local.published === true
          ? "verified"
          : "binding_pending";
      };
      const finish = async (state) => {
        await recheck();
        return state === "verified" ? { status: "bound", card_published: true } : pending;
      };
      await proveInstance(runtime, target);
      const before = await status();
      const action = conversation?.itemAction;
      if (action) {
        const sku = p.singleItemSku;
        requireClaim(
          before === "verified" &&
            validId(sku) &&
            ["item_status", "item_publish", "item_withdraw"].includes(action),
          "ITEM_SCOPE_REQUIRED",
        );
        const unknown = { status: "unknown", code: "CHECK_ORIGINAL_LISTING" };
        const item = await runtime("item_status", { sku });
        if (
          item.status !== "verified" ||
          item.sku !== sku ||
          !digest(item.revision) ||
          !["UNLISTED", "ACTIVE", "WITHDRAWN"].includes(item.state)
        )
          return unknown;
        await recheck();
        if (action === "item_status") return { status: "verified", sku, state: item.state };
        const publish = action === "item_publish";
        requireClaim(
          item.state === (publish ? "UNLISTED" : "ACTIVE") &&
            (!publish ||
              [item.title, item.category].every((v) => typeof v === "string" && v.trim())),
          "PRODUCT_NOT_READY",
        );
        signal = deadline(300000);
        const decision = await reviewItem(target, conversation, signal, item, publish);
        if (decision !== "approved") return blocked(decision);
        signal.throwIfAborted();
        signal = deadline(120000);
        await recheck();
        await proveInstance(runtime, target);
        if ((await status()) !== "verified") return unknown;
        signal.throwIfAborted();
        const result = await runtime(action, { sku, expected_revision: item.revision }).catch(
          () => null,
        );
        return result?.status === "succeeded" &&
          result.sku === sku &&
          result.state === (publish ? "ACTIVE" : "WITHDRAWN")
          ? { status: "succeeded", sku, state: result.state }
          : unknown;
      }
      if (before === "verified" || before === "binding_pending") return await finish(before);
      if (readOnly && before === "expired")
        return { status: "expired", code: "OWNER_REVIEW_REQUIRED" };
      if (readOnly) return before === "idle" ? { status: "unbound" } : pending;
      const freshRequest = before === "idle" || before === "expired";
      requireClaim(
        ["idle", "expired", "awaiting_confirmation"].includes(before),
        "CHECK_ORIGINAL_CLAIM",
      );
      // Never stage a credential on an older runtime missing the code-free reference endpoint.
      const initial = await runtime("reference").catch(() => null);
      requireClaim(
        initial &&
          (freshRequest
            ? initial.enrollment_id === null
            : /^enr_[a-zA-Z0-9_-]{24}$/.test(initial.enrollment_id)),
        "CLAIM_RUNTIME_REQUIRED",
      );
      signal.throwIfAborted();
      // The review is not an authorization. Never reuse the pre-review
      // evidence: after a click, authenticate the owner and instance again.
      signal = deadline(300000);
      const decision = await reviewClaim(target, conversation, signal, before === "expired");
      if (cancellation?.aborted) return blocked("CLAIM_CANCELLED");
      if (signal.aborted) return blocked("CLAIM_REVIEW_EXPIRED");
      if (decision !== "approved") return blocked(decision);
      signal = deadline(120000);
      await recheck();
      await proveInstance(runtime, target);
      if ((await status()) !== before) return pending;
      if ((await runtime("reference")).enrollment_id !== initial.enrollment_id) return pending;
      if (freshRequest) {
        await recheck();
        submitted = true;
        const begun = await runtime(before === "expired" ? "renew" : "begin", {
          idempotency_key: "claim-" + target.fingerprint,
        });
        if (begun?.status !== "succeeded") return pending;
      }
      const { enrollment_id: id } = await runtime("reference");
      if (!freshRequest && initial.enrollment_id !== id) return pending;
      if (typeof id !== "string" || !/^enr_[a-zA-Z0-9_-]{24}$/.test(id)) return pending;
      const path = "/v1/accounts/enrollments/" + id;
      const view = await p.catalog(target, path, undefined, signal);
      requireClaim(
        view.enrollment_id === id &&
          view.runtime_origin === target.origin &&
          view.merchant_name === target.storeName &&
          view.public_preview?.name === target.storeName &&
          view.public_preview?.description === target.description,
        "CLAIM_PREVIEW_CHANGED",
      );
      if (view.status !== "ready_for_authorization") return pending;
      const challenge = view.owner_challenge;
      const match =
        typeof challenge === "string" &&
        /^v1\.(\d{10})\.[0-9a-f]{32}\.([0-9a-f]{64})\.[0-9a-f]{64}$/.exec(challenge);
      requireClaim(
        match && Number(match[1]) * 1000 > Date.now() && "sha256:" + match[2] === target.cardDigest,
        "TRUSTED_OWNER_PROOF_REQUIRED",
      );
      await recheck();
      const { proof } = await runtime("handoff", { enrollment_id: id, challenge });
      requireClaim(
        typeof proof === "string" && /^[0-9a-f]{64}$/.test(proof),
        "TRUSTED_OWNER_PROOF_REQUIRED",
      );
      await recheck();
      if (
        (await status()) !== "awaiting_confirmation" ||
        (await runtime("reference")).enrollment_id !== id
      )
        return pending;
      signal.throwIfAborted();
      submitted = true;
      const grant = await p.catalog(
        target,
        path + "/authorize",
        { handoff: { challenge, proof } },
        signal,
      );
      if (grant?.status !== "authorized" || grant.enrollment_id !== id) return pending;
      return await finish(await status());
    } catch (e) {
      return e instanceof Stop
        ? blocked(e.message)
        : submitted
          ? pending
          : blocked("ORIGINAL_CONTROL_UNVERIFIED");
    } finally {
      busy = false;
    }
  };
}
