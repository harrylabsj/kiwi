import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { sign } from "node:crypto";
import {
  DeploymentServiceError,
  createControlAttestor,
  createDeploymentIssuer,
  createDeploymentService,
  createRuntimeVerifier,
} from "../kiwi-merchant-buddy/platform/deployment-service.mjs";
import {
  createServiceFixture,
  createHarness,
  digest,
  expectServiceCode,
  keyPair,
  signWith,
  withField,
} from "./helpers/service-test-kit.mjs";

const SERVICE_LEDGER_STUB = {
  registerStore: () => {},
  createDeployment: () => {},
  activateDeployment: () => {},
  reverifyDeployment: () => {},
  getStore: () => {},
  getDeployment: () => {},
};

/** Builds the full service against an inert ledger, optionally forcing role-key reuse. */
function buildService(keys) {
  return createDeploymentService({
    ledger: SERVICE_LEDGER_STUB,
    issuer: createDeploymentIssuer(keys.issuer),
    control: createControlAttestor(keys.control),
    runtime: createRuntimeVerifier({ ...keys.runtime, verifierId: "qa_verifier" }),
  });
}

describe("场景 S1：角色密钥分离与 canonical 验签", () => {
  it("角色公钥两两重复：createDeploymentService 返回 ROLE_KEY_CONFLICT", () => {
    const keys = {
      issuer: keyPair("issuer"),
      control: keyPair("control"),
      runtime: keyPair("runtime"),
    };
    const cases = [
      ["issuer 与 control 相同", { issuer: keys.issuer, control: keys.issuer, runtime: keys.runtime }],
      ["issuer 与 runtime 相同", { issuer: keys.issuer, control: keys.control, runtime: keys.issuer }],
      ["control 与 runtime 相同", { issuer: keys.issuer, control: keys.runtime, runtime: keys.runtime }],
      ["三个角色全部相同", { issuer: keys.issuer, control: keys.issuer, runtime: keys.issuer }],
    ];
    for (const [label, forced] of cases) {
      assert.throws(
        () => buildService(forced),
        (error) =>
          error instanceof DeploymentServiceError &&
          error.code === "ROLE_KEY_CONFLICT" &&
          error.name === "DeploymentServiceError",
        `${label} 必须抛出 DeploymentServiceError(ROLE_KEY_CONFLICT)`,
      );
    }
    // 角色互不相同时构造成功，证明 ROLE_KEY_CONFLICT 只由密钥重复触发。
    assert.doesNotThrow(() => buildService(keys));
  });

  it("角色私钥与公钥不配对：构造签名角色即被拒（ROLE_KEY_INVALID）", () => {
    const keys = { issuer: keyPair("issuer"), control: keyPair("control"), runtime: keyPair("runtime") };
    for (const [label, factory] of [
      ["issuer", () => createDeploymentIssuer({ privateKey: keys.issuer.privateKey, publicKey: keys.control.publicKey })],
      ["control", () => createControlAttestor({ privateKey: keys.control.privateKey, publicKey: keys.runtime.publicKey })],
      ["runtime", () => createRuntimeVerifier({ privateKey: keys.runtime.privateKey, publicKey: keys.issuer.publicKey, verifierId: "qa_verifier" })],
    ]) {
      assert.throws(
        factory,
        (error) => error instanceof DeploymentServiceError && error.code === "ROLE_KEY_INVALID",
        `${label} 的私钥/公钥不配对必须被拒`,
      );
    }
  });

  it("用错误角色密钥签署的记录/证明在激活时分别被拒", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const { deployment, signedRecord } = f.create();
    f.publish(deployment);
    const controlProof = f.attest(deployment);
    const runtimeProof = f.measure(deployment);
    const activate = (overrides) =>
      f.service.activateDeployment({
        actorAccountScope: f.identity.accountScope,
        signedRecord,
        controlProof,
        runtimeProof,
        ...overrides,
      });

    // 部署记录用 control 角色私钥签署 → 记录签名无效
    const rogueIssuer = createDeploymentIssuer(f.keys.control);
    await expectServiceCode(
      () => activate({ signedRecord: rogueIssuer.issue(deployment) }),
      "DEPLOYMENT_RECORD_SIGNATURE_INVALID",
      { label: "记录由 control 密钥签署", name: "DeploymentServiceError" },
    );

    // 控制证明用 issuer 角色私钥签署 → 控制证明签名无效
    await expectServiceCode(
      () =>
        activate({
          controlProof: { proof: controlProof.proof, signature: signWith(f.keys.issuer.privateKey, controlProof.proof) },
        }),
      "CONTROL_PROOF_SIGNATURE_INVALID",
      { label: "控制证明由 issuer 密钥签署", name: "DeploymentServiceError" },
    );

    // 运行证明用 control 角色私钥签署 → 运行证明签名无效
    await expectServiceCode(
      () =>
        activate({
          runtimeProof: { proof: runtimeProof.proof, signature: signWith(f.keys.control.privateKey, runtimeProof.proof) },
        }),
      "RUNTIME_PROOF_SIGNATURE_INVALID",
      { label: "运行证明由 control 密钥签署", name: "DeploymentServiceError" },
    );

    assert.equal(f.ledger.getDeployment(deployment.deployment_id).status, "published", "激活未成功");
    assert.equal(f.current(), null);
  });

  it("篡改已签名部署记录的任一字段：签名失效（DEPLOYMENT_RECORD_SIGNATURE_INVALID）", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const { deployment, signedRecord } = f.create();
    f.publish(deployment);
    const controlProof = f.attest(deployment);
    const runtimeProof = f.measure(deployment);
    const activateWithRecord = (record) =>
      f.service.activateDeployment({
        actorAccountScope: f.identity.accountScope,
        signedRecord: { record, signature: signedRecord.signature },
        controlProof,
        runtimeProof,
      });

    for (const [field, value] of [
      ["deployment_id", "dep_tampered"],
      ["store_id", "store_tampered"],
      ["opening_digest", digest("opening:tampered")],
      ["app_id", "app_tampered"],
      ["origin", "https://tampered.example.com"],
      ["artifact_digest", digest("artifact:tampered")],
      ["instance_key_thumbprint", digest("instance-key:tampered")],
      ["generation", deployment.generation + 1],
      ["rollback_of", "dep_rollback_tampered"],
      ["issued_at", deployment.created_at + 1],
      ["expires_at", deployment.expires_at + 1],
    ]) {
      await expectServiceCode(
        () => activateWithRecord(withField(signedRecord.record, field, value)),
        "DEPLOYMENT_RECORD_SIGNATURE_INVALID",
        { label: `篡改 ${field}`, name: "DeploymentServiceError" },
      );
    }

    // 换成另一证明的有效签名同样失效。
    await expectServiceCode(
      () =>
        f.service.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord: { record: signedRecord.record, signature: controlProof.signature },
          controlProof,
          runtimeProof,
        }),
      "DEPLOYMENT_RECORD_SIGNATURE_INVALID",
      { label: "替换为另一角色的有效签名", name: "DeploymentServiceError" },
    );
    assert.equal(f.ledger.getDeployment(deployment.deployment_id).status, "published");
  });

  it("篡改控制证明/运行证明的任一字段：对应签名失效", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const { deployment, signedRecord } = f.create();
    f.publish(deployment);
    const controlProof = f.attest(deployment);
    const runtimeProof = f.measure(deployment);

    for (const [field, value] of [
      ["account_scope", digest("account:tampered")],
      ["store_id", "store_tampered"],
      ["opening_digest", digest("opening:tampered")],
      ["app_id", "app_tampered"],
      ["origin", "https://tampered.example.com"],
      ["deployment_id", "dep_tampered"],
      ["generation", deployment.generation + 1],
      ["observed_at", f.clock.value + 1],
    ]) {
      const tampered = { proof: withField(controlProof.proof, field, value), signature: controlProof.signature };
      await expectServiceCode(
        () =>
          f.service.activateDeployment({
            actorAccountScope: f.identity.accountScope,
            signedRecord,
            controlProof: tampered,
            runtimeProof,
          }),
        "CONTROL_PROOF_SIGNATURE_INVALID",
        { label: `控制证明篡改 ${field}`, name: "DeploymentServiceError" },
      );
    }
    for (const [field, value] of [
      ["verifier", "rogue_verifier"],
      ["deployment_id", "dep_tampered"],
      ["app_id", "app_tampered"],
      ["origin", "https://tampered.example.com"],
      ["running_digest", digest("artifact:tampered")],
      ["observed_at", f.clock.value + 1],
    ]) {
      const tampered = { proof: withField(runtimeProof.proof, field, value), signature: runtimeProof.signature };
      await expectServiceCode(
        () =>
          f.service.activateDeployment({
            actorAccountScope: f.identity.accountScope,
            signedRecord,
            controlProof,
            runtimeProof: tampered,
          }),
        "RUNTIME_PROOF_SIGNATURE_INVALID",
        { label: `运行证明篡改 ${field}`, name: "DeploymentServiceError" },
      );
    }
    assert.equal(f.ledger.getDeployment(deployment.deployment_id).status, "published");
    assert.equal(f.current(), null);
  });

  it("验签只接受 canonical 内容：键序无关、非 canonical 字节上的签名被拒、结构破坏直接判非法", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const { signedRecord } = f.create();

    // 1) 同一逻辑对象按键乱序重建：canonical 化后字节相同 → 仍可验签。
    const shuffled = Object.fromEntries(Object.entries(signedRecord.record).reverse());
    assert.notDeepStrictEqual(Object.keys(shuffled), Object.keys(signedRecord.record), "前提：键序确实不同");
    const document = f.issuer.verify({ record: shuffled, signature: signedRecord.signature });
    assert.deepStrictEqual(document, signedRecord.record, "乱序呈现不改变验签结果");

    // 2) 对非 canonical 字节（带空格的插入序 JSON）签发的签名必须被拒。
    const insertionOrderJson = `{"purpose":${JSON.stringify(signedRecord.record.purpose)}, "deployment_id":${JSON.stringify(
      signedRecord.record.deployment_id,
    )}}`;
    const bogusSignature = sign(null, Buffer.from(insertionOrderJson, "utf8"), f.keys.issuer.privateKey).toString("hex");
    await expectServiceCode(
      () => f.issuer.verify({ record: signedRecord.record, signature: bogusSignature }),
      "DEPLOYMENT_RECORD_SIGNATURE_INVALID",
      { label: "对非 canonical 字节签发的签名", name: "DeploymentServiceError" },
    );

    // 3) envelope 或 record 增删字段：直接判为结构非法，不进入验签。
    await expectServiceCode(() => f.issuer.verify({ ...signedRecord, extra: 1 }), "DEPLOYMENT_RECORD_INVALID", {
      label: "envelope 多出字段",
      name: "DeploymentServiceError",
    });
    await expectServiceCode(
      () => f.issuer.verify({ record: { ...signedRecord.record, note: "extra" }, signature: signedRecord.signature }),
      "DEPLOYMENT_RECORD_INVALID",
      { label: "record 多出字段", name: "DeploymentServiceError" },
    );

    // 4) 签名格式破坏（非 128 位十六进制）→ 签名无效。
    for (const [label, signature] of [
      ["截断", signedRecord.signature.slice(0, 64)],
      ["非十六进制", "z".repeat(128)],
      ["空串", ""],
    ]) {
      await expectServiceCode(
        () => f.issuer.verify({ record: signedRecord.record, signature }),
        "DEPLOYMENT_RECORD_SIGNATURE_INVALID",
        { label: `签名 ${label}`, name: "DeploymentServiceError" },
      );
    }
  });

  it("控制证明/运行证明的验签同样只接受 canonical 内容", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const controlProof = f.attest({ deployment_id: "dep_x", app_id: "app_default", origin: f.identity.origin, artifact_digest: digest("artifact:x"), generation: 1 });
    const runtimeProof = f.measure({ deployment_id: "dep_x", app_id: "app_default", origin: f.identity.origin, artifact_digest: digest("artifact:x") });

    // 乱序呈现仍可验签。
    assert.deepStrictEqual(
      f.control.verify({ proof: Object.fromEntries(Object.entries(controlProof.proof).reverse()), signature: controlProof.signature }),
      controlProof.proof,
    );
    assert.deepStrictEqual(
      f.runtime.verify({ proof: Object.fromEntries(Object.entries(runtimeProof.proof).reverse()), signature: runtimeProof.signature }),
      runtimeProof.proof,
    );

    // 非 canonical 字节上的签名被拒。
    const bogusControl = sign(null, Buffer.from(JSON.stringify(controlProof.proof, null, 1), "utf8"), f.keys.control.privateKey).toString("hex");
    const bogusRuntime = sign(null, Buffer.from(JSON.stringify(runtimeProof.proof, null, 1), "utf8"), f.keys.runtime.privateKey).toString("hex");
    await expectServiceCode(() => f.control.verify({ proof: controlProof.proof, signature: bogusControl }), "CONTROL_PROOF_SIGNATURE_INVALID", {
      label: "控制证明非 canonical 签名",
      name: "DeploymentServiceError",
    });
    await expectServiceCode(() => f.runtime.verify({ proof: runtimeProof.proof, signature: bogusRuntime }), "RUNTIME_PROOF_SIGNATURE_INVALID", {
      label: "运行证明非 canonical 签名",
      name: "DeploymentServiceError",
    });

    // 结构破坏：多字段直接判非法。
    await expectServiceCode(() => f.control.verify({ ...controlProof, extra: 1 }), "CONTROL_PROOF_INVALID", {
      label: "控制证明 envelope 多字段",
      name: "DeploymentServiceError",
    });
    await expectServiceCode(() => f.runtime.verify({ ...runtimeProof, extra: 1 }), "RUNTIME_PROOF_INVALID", {
      label: "运行证明 envelope 多字段",
      name: "DeploymentServiceError",
    });
  });

  it("独立测量的摘要由签名绑定：事后改写 running_digest 试图绕过漂移必须失败", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const { deployment, signedRecord } = f.create();
    f.publish(deployment);
    const runtimeProof = f.measure(deployment, { runningDigest: digest("artifact:rogue") });
    assert.equal(runtimeProof.proof.running_digest, digest("artifact:rogue"));
    const forged = {
      proof: { ...runtimeProof.proof, running_digest: deployment.artifact_digest },
      signature: runtimeProof.signature,
    };
    await expectServiceCode(
      () =>
        f.service.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord,
          controlProof: f.attest(deployment),
          runtimeProof: forged,
        }),
      "RUNTIME_PROOF_SIGNATURE_INVALID",
      { label: "改写 running_digest", name: "DeploymentServiceError" },
    );
    assert.equal(f.ledger.getDeployment(deployment.deployment_id).status, "published");
  });
});
