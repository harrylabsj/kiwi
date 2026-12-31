/** Persistent buyer session ownership, scoped and safe across concurrent starts. */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { A2A_SIGNING_KEY_FILE, generateA2aSigningIdentity, loadA2aSigningIdentityFromFile } from "../a2a/signing-key.js";
import { OpenInquirySessionSigner } from "../a2a/open-inquiry-session.js";

export function loadOpenInquirySigner(dataDir: string, principal: string, buyerAgentId: string): OpenInquirySessionSigner {
  return new OpenInquirySessionSigner(loadOpenInquiryIdentity(dataDir, principal, buyerAgentId).privateKeyPem);
}

export function loadOpenInquiryIdentity(dataDir: string, principal: string, buyerAgentId: string) {
  const scope = createHash("sha256").update(JSON.stringify([principal, buyerAgentId])).digest("hex");
  const parent = path.join(dataDir, "open-inquiry-sessions");
  const dir = path.join(parent, scope);
  const file = path.join(dir, A2A_SIGNING_KEY_FILE);
  try {
    return loadA2aSigningIdentityFromFile(file);
  } catch (error) {
    if ((error as { code?: unknown }).code !== "ENOENT") throw error;
  }
  const identity = generateA2aSigningIdentity("open-inquiry-session");
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  // WorkBuddy mediates hard links separately from workspace writes. Publish a
  // complete directory instead: rename cannot replace a non-empty winner.
  const pending = mkdtempSync(path.join(parent, ".pending-"));
  let published = false;
  try {
    writeFileSync(path.join(pending, A2A_SIGNING_KEY_FILE),
      JSON.stringify({ ...identity, publicKeyRaw: identity.publicKeyRaw.toString("base64") }),
      { mode: 0o600, flag: "wx" });
    try {
      renameSync(pending, dir);
      published = true;
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code !== "EEXIST" && code !== "ENOTEMPTY") throw error;
    }
    return loadA2aSigningIdentityFromFile(file);
  } finally {
    if (!published) rmSync(pending, { recursive: true, force: true });
  }
}
