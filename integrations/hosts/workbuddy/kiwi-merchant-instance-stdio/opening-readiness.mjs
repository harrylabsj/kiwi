// Platform installation, runtime startup and sellable inventory are separate.
// This observer has no authority to allocate, deploy, grant access or publish.
const retryable = new Set([502, 503, 504]);

export function installationState(evidence) {
  if (!evidence || typeof evidence !== "object") return;
  if (Object.hasOwn(evidence, "installState")) {
    if (Object.hasOwn(evidence, "ready")) return;
    if (evidence.installState === "installed" || evidence.installState === "pending")
      return evidence.installState;
    return;
  }
  // Older private providers used ready to mean the deployment was complete.
  return evidence.ready === true ? "installed" : evidence.ready === false ? "pending" : undefined;
}

async function boundedText(response) {
  if (!response.body) throw Error("Missing probe body");
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 8192) {
        await reader.cancel();
        throw Error("Oversized probe");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function boundedJson(response) {
  if (!response.body) throw Error("Missing probe body");
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 8192) {
        await reader.cancel();
        throw Error("Oversized probe");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

// The caller has already verified the account, origin, artifact and optional
// access credential. Never request a redirected target or return a raw body.
export async function openingReadiness(origin, share, fetchImpl = globalThis.fetch) {
  if (
    typeof origin !== "string" ||
    !/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.app\.workbuddy\.host$/.test(origin)
  )
    return "invalid";
  const signal = AbortSignal.timeout(5000);
  const request = (path) =>
    fetchImpl(origin + path, {
      method: "GET",
      redirect: "manual",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      cache: "no-store",
      signal,
      headers: { accept: "application/json", ...(share ? { "x-share-code": share } : {}) },
    });
  const valid = (r, path) => !r.redirected && (!r.url || r.url === origin + path);
  const json = (r) =>
    r.headers.get("content-type")?.split(";")[0].trim().toLowerCase() === "application/json";
  const plain = (r) =>
    r.headers.get("content-type")?.split(";")[0].trim().toLowerCase() === "text/plain";
  try {
    const live = await request("/livez");
    if (!valid(live, "/livez")) return "invalid";
    if (retryable.has(live.status)) {
      await live.body?.cancel();
      return "starting";
    }
    if (live.status !== 200) {
      await live.body?.cancel();
      return "invalid";
    }
    // The first-publish placeholder serving the reserved address is a normal,
    // expected state, not a failure: its /livez answers text/plain "ok\n" and
    // its /readyz reports exactly the bootstrap reason below. Recognize only
    // that precise shape and let the caller keep the original request.
    let bootstrap = false;
    if (!json(live) && plain(live)) {
      const text = await boundedText(live);
      if (text !== "ok\n") return "invalid";
      bootstrap = true;
    } else if (!json(live)) {
      await live.body?.cancel();
      return "invalid";
    }
    if (bootstrap) {
      const placeholder = await request("/readyz");
      if (!valid(placeholder, "/readyz") || placeholder.status !== 503 || !json(placeholder)) {
        await placeholder.body?.cancel();
        return "invalid";
      }
      const report = await boundedJson(placeholder);
      if (
        !report ||
        typeof report !== "object" ||
        Array.isArray(report) ||
        Object.keys(report).sort().join() !== "ready,reason" ||
        report.ready !== false ||
        report.reason !== "first_publish_bootstrap"
      )
        return "invalid";
      return "bootstrap";
    }
    const l = await boundedJson(live);
    const version = typeof l?.node === "string" && /^v(\d+)\.(\d+)\.\d+$/.exec(l.node);
    if (l?.ok !== true || !version) return "invalid";
    if (Number(version[1]) < 22 || (Number(version[1]) === 22 && Number(version[2]) < 19))
      return "unsupported";
    const ready = await request("/readyz");
    if (!valid(ready, "/readyz")) return "invalid";
    if (ready.status !== 200 && ready.status !== 503) {
      await ready.body?.cancel();
      return retryable.has(ready.status) ? "starting" : "invalid";
    }
    if (!json(ready)) {
      await ready.body?.cancel();
      return ready.status === 503 ? "starting" : "invalid";
    }
    const report = await boundedJson(ready),
      checks = report?.checks;
    if (
      !checks ||
      Object.keys(checks).sort().join() !== "identity,policy,products,storage" ||
      typeof report.checked_at !== "string" ||
      !(Math.abs(Date.parse(report.checked_at) - Date.now()) < 300000)
    )
      return "invalid";
    if (
      !["identity", "storage", "policy"].every(
        (k) => checks[k]?.ok === true && !Object.hasOwn(checks[k], "code"),
      )
    )
      return "unhealthy";
    if (
      ready.status === 200 &&
      report.ready === true &&
      checks.products?.ok === true &&
      !Object.hasOwn(checks.products, "code")
    )
      return "ready";
    if (
      ready.status === 503 &&
      report.ready === false &&
      checks.products?.ok === false &&
      checks.products.code === "PRODUCTS_NOT_CONFIGURED"
    )
      return "empty";
    return "unhealthy";
  } catch (error) {
    return signal.aborted || error instanceof TypeError ? "starting" : "invalid";
  }
}
