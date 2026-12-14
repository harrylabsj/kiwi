/** Private operator entry point for an existing, opted-in merchant instance.
 * Receives one signed document on stdin. It never generates a code or an assertion. */
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { receiveDeviceDecision } from "./device-authority.js";

async function main(args: string[]) {
  const [option, dir] = args;
  if (
    args.length !== 2 ||
    option !== "--data-dir" ||
    !dir ||
    !isAbsolute(dir) ||
    realpathSync(dir) !== dir
  )
    throw Error();
  const input: Buffer[] = [];
  let size = 0;
  for await (const part of process.stdin) {
    size += part.length;
    if (size > 4097) throw Error();
    input.push(part);
  }
  const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
    .decode(Buffer.concat(input))
    .replace(/\n$/, "");
  const file = join(dir, "state.sqlite");
  const info = lstatSync(file);
  if (!info.isFile() || !info.size || info.nlink !== 1 || info.uid !== process.getuid?.())
    throw Error();
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout=5000");
    return receiveDeviceDecision(db, raw);
  } finally {
    db.close();
  }
}

// Node resolves the module filename but may retain a directory alias in argv.
if (import.meta.main) {
  try {
    const status = await main(process.argv.slice(2));
    console.log(JSON.stringify({ status }));
  } catch {
    console.log(JSON.stringify({ status: "unverified" }));
    process.exitCode = 1;
  }
}
