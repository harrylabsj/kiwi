// Consume only the private adapter's stdout. Never forward logs or a
// partial line, even if the prefix appears to report a successful launch.
const unknown = { status: "unknown", code: "CHECK_ORIGINAL_RECEIPT" };
const maxBytes = 64 * 1024;

export function readAdapterReceipt(child) {
  const stream = child.stdout;
  if (!stream?.readable || stream.readableFlowing === true || stream.readableDidRead)
    throw Error("Private adapter output required");
  return new Promise((resolve) => {
    const chunks = [];
    let bytes = 0;
    let ended = false;
    let outcome;
    let done = false;
    const timer = setTimeout(() => finish(), 420000);
    timer.unref();
    function finish() {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stream.off("data", collect);
      let result;
      try {
        if (ended && (outcome === 0 || outcome === 2)) {
          const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
          const line = JSON.parse(text);
          if (
            line &&
            typeof line === "object" &&
            !Array.isArray(line) &&
            JSON.stringify(line) + "\n" === text
          ) {
            if (outcome === 0 && ["connected", "ready_for_excel"].includes(line.status))
              result = line;
            if (
              outcome === 2 &&
              line.status === "blocked" &&
              [
                "AUTHORIZATION_DENIED",
                "PRIVATE_OWNER_REQUIRED",
                "OWNER_CONTEXT_UNVERIFIED",
                "OPENING_RUNTIME_MISMATCH",
                "EXISTING_STORE",
                "SELECTION_NOT_ACTIVE",
                "CHECK_ORIGINAL_STORE",
              ].includes(line.code)
            )
              result = { status: "blocked", code: line.code };
          }
        }
      } catch {
        /* Malformed or mixed output is never a receipt. */
      }
      chunks.length = 0;
      resolve(result ?? { ...unknown });
    }
    function collect(part) {
      if (!Buffer.isBuffer(part) || (bytes += part.length) > maxBytes) {
        finish();
        return;
      }
      chunks.push(part);
    }
    child.once("error", finish);
    stream.once("error", finish);
    stream.once("end", () => {
      ended = true;
      if (outcome !== undefined) finish();
    });
    child.once("exit", (code) => {
      outcome = code;
      if (ended || (code !== 0 && code !== 2)) finish();
    });
    child.once("close", (code) => {
      outcome = code;
      finish();
    });
    stream.on("data", collect);
  });
}
