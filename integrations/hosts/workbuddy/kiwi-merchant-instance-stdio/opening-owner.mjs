/** Host-private browser routing. A successful presentation grants no scope.
 * Only the store's signed-in owner can approve the actual OAuth request. */
function verify(condition) {
  if (!condition) throw Error("Owner authorization unavailable");
}
export function ownerTarget(app, opening, digest) {
  return Object.freeze({
    appId: app.app_id,
    origin: app.origin,
    accountScope: app.accountScope,
    owner: opening.runtime_owner,
    digest,
    loginPath: "/admin/login",
  });
}
export function ownerLocation(location, origin, callback, firstBatch) {
  verify(typeof location === "string" && location.length < 4096);
  const url = new URL(location),
    p = url.searchParams;
  verify(
    url.origin === origin &&
      url.protocol === "https:" &&
      url.pathname === "/oauth/authorize" &&
      !url.username &&
      !url.password &&
      !url.hash &&
      location === origin + url.pathname + url.search,
  );
  verify(
    [...p.keys()].sort().join() ===
      "client_id,code_challenge,code_challenge_method,redirect_uri,response_type,scope,state",
  );
  verify(
    p.get("response_type") === "code" &&
      p.get("redirect_uri") === callback &&
      // Scope must match this opening exactly: first-batch selections request
      // read + publish; a plain opening requests read only. Never accept extra scopes.
      p.get("scope") === (firstBatch ? "merchant:read merchant:excel-publish" : "merchant:read") &&
      p.get("code_challenge_method") === "S256" &&
      /^mcp_client_[a-zA-Z0-9_-]{43}$/.test(p.get("client_id")) &&
      /^[a-zA-Z0-9_-]{43}$/.test(p.get("code_challenge")) &&
      (firstBatch ? /^kw_first_excel_[a-zA-Z0-9_-]{43}$/ : /^[a-zA-Z0-9_-]{43}$/).test(
        p.get("state"),
      ),
  );
  return location;
}

function firstMessage(child) {
  return new Promise((resolve) => {
    const end = () => finish(null);
    const clock = setTimeout(end, 30000);
    function finish(event) {
      clearTimeout(clock);
      child.off("message", finish);
      child.off("disconnect", end);
      child.off("close", end);
      resolve(event);
    }
    child.once("message", finish);
    child.once("disconnect", end);
    child.once("close", end);
    if (!child.connected) end();
  });
}

// Recheck only the account and deployment already pinned by this host.
// The adapter cannot supply a new identity, path, credential or destination.
function monitorChecks(child, verifyCurrent, stages, ready) {
  let active = true,
    checking = false;
  const stop = () => {
    active = false;
    child.off("message", check);
    child.off("disconnect", stop);
    child.off("close", stop);
  };
  const check = async (event) => {
    if (event?.kind==="kiwi.operation") return false;
    if (!active) return false;
    const stage = stages[0];
    if (
      checking ||
      !stage ||
      !event ||
      event.kind !== "kiwi.check" ||
      Object.keys(event).sort().join() !== "kind,nonce,stage" ||
      event.stage !== stage ||
      typeof event.nonce !== "string" ||
      !/^[A-Za-z0-9_-]{43}$/.test(event.nonce)
    ) {
      stop();
      if (child.connected) child.send({ kind: "kiwi.abort" }, () => {});
      return false;
    }
    checking = true;
    let ok = false;
    try {
      if ((await ready) && active && child.connected) {
        await verifyCurrent(stage);
        ok = true;
      }
    } catch {
      /* Never send a provider's error or credentials to the adapter. */
    }
    if (!active || !child.connected) return false;
    checking = false;
    stages.shift();
    if (!ok || !stages.length) stop();
    try {
      child.send({ kind: "kiwi.checked", stage, nonce: event.nonce, ok }, (error) => {
        if (error) stop();
      });
    } catch {
      stop();
      return false;
    }
    return ok;
  };
  child.on("message", check);
  child.once("disconnect", stop);
  child.once("close", stop);
  return { check, stop };
}

// Install the waiter before writing fd3. The adapter may already have a
// verified local session, in which case it skips all browser interaction.
export function waitForOwner(child) {
  const message = firstMessage(child);
  return async ({ target, firstBatch, verifyCurrent, present }) => {
    try {
      const event = await message;
      verify(event && typeof event === "object");
      if (event.kind === "kiwi.check" && event.stage === "resume") {
        const checks = monitorChecks(
          child,
          verifyCurrent,
          firstBatch ? ["resume", "dispatch"] : ["resume"],
          true,
        );
        return checks.check(event);
      }
      verify(
        event.kind === "kiwi.authorize" &&
          Object.keys(event).length === 2 &&
          typeof event.link === "string" &&
          /^http:\/\/127\.0\.0\.1:[1-9][0-9]{3,4}\/open\/[A-Za-z0-9_-]{43}$/.test(event.link),
      );
      const local = new URL(event.link);
      verify(local.href === event.link && Number(local.port) >= 1024 && child.connected);
      await verifyCurrent();
      verify(child.connected);
      const response = await fetch(local, {
        redirect: "manual",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(30000),
      });
      verify(response.status === 303);
      const location = ownerLocation(
        response.headers.get("location"),
        target.origin,
        local.origin + "/oauth/callback",
        firstBatch,
      );
      await verifyCurrent();
      verify(child.connected);
      let release;
      const ready = new Promise((resolve) => {
        release = resolve;
      });
      const checks = monitorChecks(
        child,
        verifyCurrent,
        firstBatch ? ["bind", "dispatch"] : ["bind"],
        ready,
      );
      try {
        const shown = await present(
          Object.freeze({ target, authorizationUrl: location, publishFirstWorkbook: firstBatch }),
        );
        verify(shown === true);
        release(true);
        return true;
      } catch (error) {
        checks.stop();
        release(false);
        throw error;
      }
    } catch {
      // Closing IPC from the parent may suppress ChildProcess.close on some
      // Node releases. Ask the adapter to close its own authorization server.
      if (child.connected)
        child.send({ kind: "kiwi.abort" }, (error) => {
          if (error && child.connected) child.disconnect();
        });
      return false;
    }
  };
}
