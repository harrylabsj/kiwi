import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type {
  RegistrationResponseJSON,
  VerifiedRegistrationResponse,
} from "@simplewebauthn/server";
import { isoCBOR } from "@simplewebauthn/server/helpers";

import {
  WorkbenchConfirmationError,
  WorkbenchConfirmationStore,
  type ConfirmationRequest,
  type WebAuthnAssertionInput,
} from "../src/http/merchant-management/webauthn-confirmation.js";

const NOW = "2026-09-21T11:00:00.000Z";
const EXPIRES = "2026-09-21T11:05:00.000Z";
const MERCHANT = "merchant-wb-1";
const RP_ID = "merchant.example";
const ORIGIN = "https://merchant.example";
const DIGEST = `sha256:${"a".repeat(64)}`;

function fixture() {
  const db = new DatabaseSync(":memory:");
  const store = new WorkbenchConfirmationStore({ db, now: () => NOW });
  const actors = ["owner-a", "operator-b"].map((actorId, index) => {
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const credentialId = `cred-${index + 1}`;
    store.persistVerifiedCredential({
      registrationVerified: true,
      credentialId,
      merchantId: MERCHANT,
      actorId,
      publicKeyPem: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
      rpId: RP_ID,
      origin: ORIGIN,
    });
    return { actorId, credentialId, privateKey: pair.privateKey };
  });
  return { db, store, actors };
}

function request(
  store: WorkbenchConfirmationStore,
  actorId: string,
  input: Partial<{
    candidateId: string;
    generation: number;
    decision: "approve" | "reject";
    operationId: string;
    digest: string;
    version: number;
  }> = {},
): ConfirmationRequest {
  return store.createRequest({
    merchantId: MERCHANT,
    actorId,
    candidateId: input.candidateId ?? "candidate-1",
    approvalGeneration: input.generation ?? 1,
    decision: input.decision ?? "approve",
    operationId: input.operationId ?? `operation-${actorId}`,
    actionDigest: input.digest ?? DIGEST,
    actionSnapshot: { merchant: MERCHANT, candidate: input.candidateId ?? "candidate-1" },
    expectedVersion: input.version ?? 7,
    expiresAt: EXPIRES,
  });
}

function assertion(
  confirmation: ConfirmationRequest,
  actor: ReturnType<typeof fixture>["actors"][number],
  input: Partial<{
    challenge: string;
    origin: string;
    rpId: string;
    flags: number;
    signCount: number;
    crossOrigin: boolean;
  }> = {},
): WebAuthnAssertionInput {
  const clientData = Buffer.from(
    JSON.stringify({
      type: "webauthn.get",
      challenge: input.challenge ?? confirmation.challenge,
      origin: input.origin ?? ORIGIN,
      crossOrigin: input.crossOrigin ?? false,
    }),
    "utf8",
  );
  const authenticatorData = Buffer.alloc(37);
  createHash("sha256")
    .update(input.rpId ?? RP_ID)
    .digest()
    .copy(authenticatorData, 0);
  authenticatorData[32] = input.flags ?? 0x05; // UP + UV
  authenticatorData.writeUInt32BE(input.signCount ?? 1, 33);
  const signed = Buffer.concat([
    authenticatorData,
    createHash("sha256").update(clientData).digest(),
  ]);
  return {
    credentialId: actor.credentialId,
    clientDataJSON: clientData.toString("base64url"),
    authenticatorData: authenticatorData.toString("base64url"),
    signature: sign("sha256", signed, actor.privateKey).toString("base64url"),
  };
}

function decisionInput(
  confirmation: ConfirmationRequest,
  actor: ReturnType<typeof fixture>["actors"][number],
  overrides: Partial<{
    candidateId: string;
    generation: number;
    decision: "approve" | "reject";
    digest: string;
    version: number;
    assertion: WebAuthnAssertionInput;
  }> = {},
) {
  return {
    confirmationId: confirmation.confirmationId,
    merchantId: MERCHANT,
    actorId: actor.actorId,
    candidateId: overrides.candidateId ?? "candidate-1",
    approvalGeneration: overrides.generation ?? 1,
    decision: overrides.decision ?? "approve",
    actionDigest: overrides.digest ?? DIGEST,
    expectedVersion: overrides.version ?? 7,
    assertion: overrides.assertion ?? assertion(confirmation, actor),
  };
}

function testRegistration(pair: {
  publicKey: import("node:crypto").KeyObject;
}): VerifiedRegistrationResponse {
  const jwk = pair.publicKey.export({ format: "jwk" });
  const x = Buffer.from(jwk.x ?? "", "base64url");
  const y = Buffer.from(jwk.y ?? "", "base64url");
  const cose = isoCBOR.encode(
    new Map<number, number | Uint8Array>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, x],
      [-3, y],
    ]),
  );
  return {
    verified: true,
    registrationInfo: {
      fmt: "none",
      aaguid: "00000000-0000-0000-0000-000000000000",
      credential: { id: "registered-credential", publicKey: cose, counter: 0 },
      credentialType: "public-key",
      attestationObject: new Uint8Array(),
      userVerified: true,
      credentialDeviceType: "singleDevice",
      credentialBackedUp: false,
      origin: ORIGIN,
      rpID: RP_ID,
    },
  };
}

describe("Workbench WebAuthn trusted confirmation", () => {
  it("persists a credential only after server-side attestation + UV verification", async () => {
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const verified=testRegistration(pair);
    const registrationDb = new DatabaseSync(":memory:");
    const registrationStore = new WorkbenchConfirmationStore({
      db: registrationDb,
      now: () => NOW,
      registrationVerifier: async () => verified,
    });
    const begun = await registrationStore.beginCredentialRegistration({
      merchantId: MERCHANT,
      actorId: "owner-registration",
      rpName: "Kiwi Merchant",
      rpId: RP_ID,
      origin: ORIGIN,
      userName: "owner-registration",
      userDisplayName: "Owner",
    });
    expect(begun.options).toMatchObject({
      challenge: expect.any(String),
      rp: { id: RP_ID },
      authenticatorSelection: { userVerification: "required" },
    });
    const response: RegistrationResponseJSON = {
      id: "registered-credential",
      rawId: "registered-credential",
      response: { clientDataJSON: "dummy", attestationObject: "dummy" },
      clientExtensionResults: {},
      type: "public-key",
    };
    await expect(
      registrationStore.finishCredentialRegistration({
        registrationId: begun.registration_id,
        merchantId: MERCHANT,
        actorId: "owner-registration",
        response,
      }),
    ).resolves.toEqual({ credential_id: "registered-credential" });
    expect(registrationStore.hasUsableCredential(MERCHANT, "owner-registration")).toBe(true);
    await expect(
      registrationStore.finishCredentialRegistration({
        registrationId: begun.registration_id,
        merchantId: MERCHANT,
        actorId: "owner-registration",
        response,
      }),
    ).rejects.toThrow(/missing, used or misbound/);
    registrationDb.close();
  });

  it("validates the assertion and atomically creates decision, operation and outbox", () => {
    const { db, store, actors } = fixture();
    const actor = actors[0]!;
    const confirmation = request(store, actor.actorId);
    expect(
      store.requestProjection({
        confirmationId: confirmation.confirmationId,
        merchantId: MERCHANT,
        actorId: actor.actorId,
      }),
    ).toMatchObject({
      candidate_id: "candidate-1",
      decision: "approve",
      snapshot: { merchant: MERCHANT, candidate: "candidate-1" },
    });
    expect(
      store.assertionOptions({
        confirmationId: confirmation.confirmationId,
        merchantId: MERCHANT,
        actorId: actor.actorId,
      }),
    ).toMatchObject({
      challenge: confirmation.challenge,
      rp_id: RP_ID,
      user_verification: "required",
      allow_credentials: [{ id: actor.credentialId, type: "public-key" }],
    });
    expect(store.finalizeDecision(decisionInput(confirmation, actor))).toEqual({
      kind: "decided",
      decision: "approve",
      operationId: "operation-owner-a",
    });
    expect(
      store.verifyCommittedDecision({
        operationId: "operation-owner-a",
        candidateId: "candidate-1",
        actorId: actor.actorId,
        decision: "approve",
        actionDigest: DIGEST,
      }),
    ).toBe(true);
    expect(
      store.verifyCommittedDecision({
        operationId: "forged",
        candidateId: "candidate-1",
        actorId: actor.actorId,
        decision: "approve",
        actionDigest: DIGEST,
      }),
    ).toBe(false);
    for (const table of [
      "workbench_approval_decisions",
      "workbench_approval_operations",
      "workbench_approval_outbox",
    ]) {
      expect((db.prepare(`SELECT count(*) count FROM ${table}`).get() as { count: number }).count).toBe(1);
    }
    expect(() => store.finalizeDecision(decisionInput(confirmation, actor))).toThrowError(
      WorkbenchConfirmationError,
    );
  });

  it("rejects changed action snapshots, wrong origin/RP, missing UV and cross-actor credentials", () => {
    const { store, actors } = fixture();
    const actor = actors[0]!;
    const other = actors[1]!;

    const changed = request(store, actor.actorId, { candidateId: "changed" });
    expect(() =>
      store.finalizeDecision(decisionInput(changed, actor, { candidateId: "other" })),
    ).toThrow(/does not match/);

    const wrongOrigin = request(store, actor.actorId, {
      candidateId: "origin",
      operationId: "op-origin",
    });
    expect(() =>
      store.finalizeDecision(
        decisionInput(wrongOrigin, actor, {
          candidateId: "origin",
          assertion: assertion(wrongOrigin, actor, { origin: "https://evil.example" }),
        }),
      ),
    ).toThrow(WorkbenchConfirmationError);

    const wrongRp = request(store, actor.actorId, { candidateId: "rp", operationId: "op-rp" });
    expect(() =>
      store.finalizeDecision(
        decisionInput(wrongRp, actor, {
          candidateId: "rp",
          assertion: assertion(wrongRp, actor, { rpId: "evil.example" }),
        }),
      ),
    ).toThrow(WorkbenchConfirmationError);

    const missingUv = request(store, actor.actorId, { candidateId: "uv", operationId: "op-uv" });
    expect(() =>
      store.finalizeDecision(
        decisionInput(missingUv, actor, {
          candidateId: "uv",
          assertion: assertion(missingUv, actor, { flags: 0x01 }),
        }),
      ),
    ).toThrow(WorkbenchConfirmationError);

    const cross = request(store, actor.actorId, { candidateId: "cross", operationId: "op-cross" });
    expect(() =>
      store.finalizeDecision(
        decisionInput(cross, actor, { candidateId: "cross", assertion: assertion(cross, other) }),
      ),
    ).toThrow(/belongs to another actor/);
  });

  it("revoked credentials and replayed sign counters fail closed", () => {
    const { store, actors } = fixture();
    const actor = actors[0]!;
    const first = request(store, actor.actorId, { candidateId: "first", operationId: "op-first" });
    store.finalizeDecision(
      decisionInput(first, actor, {
        candidateId: "first",
        assertion: assertion(first, actor, { signCount: 5 }),
      }),
    );
    const replay = request(store, actor.actorId, { candidateId: "replay", operationId: "op-replay" });
    expect(() =>
      store.finalizeDecision(
        decisionInput(replay, actor, {
          candidateId: "replay",
          assertion: assertion(replay, actor, { signCount: 5 }),
        }),
      ),
    ).toThrow(/counter did not advance/);
    expect(store.revokeCredential(actor.credentialId, MERCHANT, actor.actorId)).toBe(true);
    const revoked = request(store, actor.actorId, { candidateId: "revoked", operationId: "op-revoked" });
    expect(() =>
      store.finalizeDecision(decisionInput(revoked, actor, { candidateId: "revoked" })),
    ).toThrow(/revoked/);
  });

  it("arbitrates two actors for 100 candidate generations with exactly one winner", () => {
    const { db, store, actors } = fixture();
    const first = actors[0]!;
    const second = actors[1]!;
    for (let round = 1; round <= 100; round += 1) {
      const candidateId = `race-${round}`;
      const firstRequest = request(store, first.actorId, {
        candidateId,
        generation: round,
        operationId: `op-a-${round}`,
      });
      const secondRequest = request(store, second.actorId, {
        candidateId,
        generation: round,
        decision: "reject",
        operationId: `op-b-${round}`,
      });
      const winner = round % 2 === 0 ? second : first;
      const loser = round % 2 === 0 ? first : second;
      const winnerRequest = round % 2 === 0 ? secondRequest : firstRequest;
      const loserRequest = round % 2 === 0 ? firstRequest : secondRequest;
      const winnerDecision = round % 2 === 0 ? "reject" : "approve";
      const loserDecision = round % 2 === 0 ? "approve" : "reject";
      expect(
        store.finalizeDecision(
          decisionInput(winnerRequest, winner, {
            candidateId,
            generation: round,
            decision: winnerDecision,
            assertion: assertion(winnerRequest, winner, { signCount: round }),
          }),
        ).kind,
      ).toBe("decided");
      expect(
        store.finalizeDecision(
          decisionInput(loserRequest, loser, {
            candidateId,
            generation: round,
            decision: loserDecision,
            assertion: assertion(loserRequest, loser, { signCount: round }),
          }),
        ),
      ).toMatchObject({ kind: "already_decided", decision: winnerDecision });
    }
    expect(
      (db.prepare("SELECT count(*) count FROM workbench_approval_decisions").get() as { count: number })
        .count,
    ).toBe(100);
    expect(
      (db.prepare("SELECT count(*) count FROM workbench_approval_outbox").get() as { count: number }).count,
    ).toBe(100);
  });
});

describe("adding a backup approval credential", () => {
  const context = {
    origin: ORIGIN,
    merchantId: MERCHANT,
    actorId: "owner-a",
    binding: "bound_" + "a".repeat(64),
    login: "login-a",
    current: () => true,
  };
  function prepared() {
    const { db, actors } = fixture();
    let stamp = NOW;
    const keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const store = new WorkbenchConfirmationStore({
      db,
      now: () => stamp,
      registrationVerifier: async () => testRegistration(keys),
    });
    const stage = async () => {
      const { request_id: id } = await store.beginBackup(context);
      const next = await store.stageBackup(context, id, {} as RegistrationResponseJSON);
      const descriptor = {
        confirmationId: "",
        requestRef: "",
        challenge: next.challenge,
        expiresAt: next.expires_at,
      };
      return { id, descriptor, proof: assertion(descriptor, actors[0]!) };
    };
    return {
      db,
      store,
      actors,
      stage,
      expire: () => {
        stamp = EXPIRES;
      },
    };
  }
  it.each([
    "binding",
    "login",
    "merchant",
    "origin",
    "actor",
    "revoked",
    "expired",
    "restart",
    "authority",
    "other-key",
    "other-request",
    "cancelled",
    "counter-reset",
  ])("does not confer authority on a staged credential after %s", async (scenario) => {
    const { db, store, actors, stage, expire } = prepared();
    try {
      const { id, descriptor, proof } = await stage();
      const ctx = { ...context };
      let input = proof;
      if (scenario === "binding") ctx.binding = "bound_" + "b".repeat(64);
      if (scenario === "login") ctx.login = "other";
      if (scenario === "merchant") ctx.merchantId = "other";
      if (scenario === "origin") ctx.origin = "https://other.example";
      if (scenario === "actor") ctx.actorId = "operator-b";
      if (scenario === "authority") ctx.current = () => false;
      if (scenario === "revoked")
        store.revokeCredential(actors[0]!.credentialId, MERCHANT, ctx.actorId);
      if (scenario === "expired") expire();
      if (scenario === "other-key") input = assertion(descriptor, actors[1]!);
      if (scenario === "other-request") input = (await stage()).proof;
      if (scenario === "cancelled") input = assertion(descriptor, actors[0]!, { flags: 1 });
      if (scenario === "counter-reset") {
        db.prepare("UPDATE workbench_webauthn_credentials SET sign_count=3").run();
        input = assertion(descriptor, actors[0]!, { signCount: 0 });
      }
      const active =
        scenario === "restart" ? new WorkbenchConfirmationStore({ db, now: () => NOW }) : store;
      expect(() => active.confirmBackup(ctx, id, input)).toThrow();
      expect(
        db
          .prepare(
            "SELECT 1 FROM workbench_webauthn_credentials WHERE credential_id='registered-credential'",
          )
          .get(),
      ).toBeUndefined();
      expect(db.prepare("SELECT 1 FROM workbench_approval_decisions").get()).toBeUndefined();
    } finally {
      db.close();
    }
  });
  it("rolls back counter and enrollment together and rejects replay and parallel obsolete requests", async () => {
    const { db, store, stage, actors } = prepared();
    try {
      const a = await stage(),
        b = await stage();
      expect(store.backupCount(MERCHANT, context.actorId, ORIGIN)).toBe(1);
      db.exec(
        "CREATE TRIGGER fail_add BEFORE INSERT ON workbench_webauthn_credentials BEGIN SELECT RAISE(ABORT,'disk unavailable'); END",
      );
      expect(() => store.confirmBackup(context, a.id, a.proof)).toThrow();
      expect(
        db
          .prepare("SELECT sign_count FROM workbench_webauthn_credentials WHERE credential_id=?")
          .get(actors[0]!.credentialId)?.sign_count,
      ).toBe(0);
      db.exec("DROP TRIGGER fail_add");
      expect(store.confirmBackup(context, a.id, a.proof)).toEqual({
        status: "registered",
        credential_count: 2,
      });
      expect(() => store.confirmBackup(context, a.id, a.proof)).toThrow();
      expect(() => store.confirmBackup(context, b.id, b.proof)).toThrow();
      expect(store.backupCount(MERCHANT, context.actorId, ORIGIN)).toBe(2);
      expect(db.prepare("SELECT 1 FROM workbench_confirmation_requests").get()).toBeUndefined();
      expect(db.prepare("SELECT 1 FROM workbench_approval_outbox").get()).toBeUndefined();
      await expect(stage()).rejects.toThrow();
    } finally {
      db.close();
    }
  });
  it("empty and revoked registries cannot start a backup ceremony", async () => {
    const { store, db, actors } = prepared();
    try {
      await expect(store.beginBackup({ ...context, actorId: "new" })).rejects.toThrow();
      store.revokeCredential(actors[0]!.credentialId, MERCHANT, context.actorId);
      await expect(store.beginBackup(context)).rejects.toThrow();
      expect(store.firstDeviceStatus(MERCHANT, context.actorId, ORIGIN)).toBe("recovery_required");
    } finally {
      db.close();
    }
  });
});

describe("原店设备申请逐笔回执",()=>{
  const ctx = {merchantId:MERCHANT,actorId:"owner-a",origin:ORIGIN,
    login:"session",current:()=>true,binding:"bound_"+"b".repeat(64)};
  it.each(["backup","recovery"] as const)("%s 与凭据同事务，不能误查其他绑定、其他人或失效凭据",async kind=>{
    const {db,actors}=fixture();
    try {
      const pair=generateKeyPairSync("ec",{namedCurve:"P-256"});
      const store=new WorkbenchConfirmationStore({db,now:()=>NOW,registrationVerifier:async()=>testRegistration(pair)});
      const recovering=kind==="recovery";
      const {request_id:id}=await (recovering?store.beginRecovery(ctx):store.beginBackup(ctx));
      const staging={} as RegistrationResponseJSON;
      const next=await (recovering?store.stageRecovery(ctx,id,staging):store.stageBackup(ctx,id,staging));
      const ref=next.request_ref;
      const descriptor={confirmationId:"",requestRef:"",challenge:next.challenge,expiresAt:next.expires_at};
      const signed=assertion(descriptor,recovering?
        {actorId:ctx.actorId,privateKey:pair.privateKey,credentialId:"registered-credential"}:actors[0]!);
      const grant={grantId:"d".repeat(64),issuedAt:NOW,expiresAt:EXPIRES};
      const complete=()=>recovering?store.confirmRecovery(ctx,id,1,signed,r=>r===ref?grant:undefined):
        store.confirmBackup(ctx,id,signed);
      const snapshot=()=>db.prepare("SELECT credential_id,sign_count,revoked_at FROM workbench_webauthn_credentials ORDER BY credential_id").all();
      const original=snapshot();
      expect(store.deviceReceipt(ctx,kind,ref)).toEqual({status:"unverified"});
      db.exec("CREATE TRIGGER fail_receipt BEFORE UPDATE OF completed_at ON workbench_device_operations BEGIN SELECT RAISE(ABORT,'test rollback'); END");
      expect(complete).toThrow();
      expect(snapshot()).toEqual(original);
      expect(store.deviceReceipt(ctx,kind,ref)).toEqual({status:"unverified"});
      expect(db.prepare("SELECT 1 FROM workbench_webauthn_registrations").get()).toBeUndefined();
      db.exec("DROP TRIGGER fail_receipt");
      complete();
      const history=JSON.stringify(db.prepare("SELECT * FROM workbench_device_operations").all());
      expect(history).not.toContain(ref);
      expect(history).not.toContain(id);
      expect(history).not.toContain("registered-credential");
      expect(()=>complete()).toThrow();
      const after=snapshot();
      const reloaded=new WorkbenchConfirmationStore({db,now:()=>EXPIRES});
      const receipt={status:"completed",completed_at:NOW,retired:recovering?1:0,credential_state:"registered"};
      expect(reloaded.deviceReceipt({...ctx,login:"another-owner-login"},kind,ref)).toEqual(receipt);
      for(const change of [{actorId:"operator-b"},{merchantId:"another"},
          {binding:"bound_"+"c".repeat(64)},{origin:"https://another.example"}])
        expect(reloaded.deviceReceipt({...ctx,...change},kind,ref)).toEqual({status:"unverified"});
      expect(()=>reloaded.deviceReceipt({...ctx,current:()=>false},kind,ref)).toThrow();
      expect(()=>reloaded.deviceReceipt(ctx,recovering?"backup":"recovery",ref)).toThrow();
      expect(snapshot()).toEqual(after);
      expect(db.prepare("SELECT 1 FROM workbench_approval_decisions").get()).toBeUndefined();
      reloaded.revokeCredential("registered-credential",MERCHANT,ctx.actorId);
      expect(reloaded.deviceReceipt(ctx,kind,ref)).toEqual({...receipt,credential_state:"revoked"});
      db.exec("UPDATE workbench_webauthn_credentials SET public_key_pem='changed' WHERE credential_id='registered-credential'");
      expect(reloaded.deviceReceipt(ctx,kind,ref)).toEqual({status:"unverified"});
    }finally{db.close();}
  });
});
