import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  DEFAULT_TTL_SECONDS,
  createHarness,
  createServiceFixture,
  expectServiceCode,
  readRawState,
} from "./helpers/service-test-kit.mjs";

describe("边界观察修复", () => {
  it("已过 TTL 的 published 记录重复发布返回 DEPLOYMENT_EXPIRED 并落库 expired", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const { deployment } = f.create();
    f.publish(deployment);
    f.clock.advance(DEFAULT_TTL_SECONDS + 1);

    await expectServiceCode(
      () => f.publish(deployment, true),
      "DEPLOYMENT_EXPIRED",
      { label: "过期后重复发布", name: "StoreDeploymentError" },
    );
    assert.equal(f.ledger.getDeployment(deployment.deployment_id).status, "expired");
    assert.equal(readRawState(f.dbPath).deployments[0].status, "expired");
  });
});
