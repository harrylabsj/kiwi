// Isolated platform records. No credential, URL or application ID is accepted
// from a conversation. Real scopes and management rights require a host API.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { deploymentPlan } from "../../integrations/hosts/workbuddy/kiwi-merchant-buddy/experts/kiwi-onboarding-advisor-0.2.2/skills/kiwi-cloud-deploy/scripts/deployment-files.mjs";

export function openingPlatform({accountScope, merchantId, origin, lookupCatalog}) {
  let reservation, submission, installation, host;
  let pages = 0, scans = 0, programs = 0;
  const currentAccount = async () => host?.app.accountScope ?? accountScope;
  const readPage = async ({cursor, snapshot}) => {
    const phase = installation ? "merchant" : "reserved";
    const revision = !host ? "base" : phase;
    const rows = ["site-A","site-B"].map(appId => ({appId,kind:"other",accountScope}));
    if (host) rows.push({appId:host.app.appId,kind:phase,origin:host.app.origin,accountScope,
      canManage:host.app.canManage,openingRef:reservation.openingRef});
    pages++;
    if (cursor === null) {
      assert.equal(snapshot,null);
      scans++;
    } else {
      assert.equal(snapshot,revision);
      assert.equal(cursor,"page-two");
    }
    return {scope:"account",accountScope,snapshot:revision,total:rows.length,
      items:cursor === null ? rows.slice(0,1) : rows.slice(1),next:cursor === null ? "page-two" : null};
  };
  return {
    currentAccount, readPage, lookupCatalog,
    originalApplication: async () => ({...host.app,openingRef:reservation.openingRef}),
    reserve(openingRef, expiresAt, profile) {
      assert.equal(reservation,undefined);
      reservation = Object.freeze({accountScope,merchantId,origin,openingRef,expiresAt,profile:structuredClone(profile),
        confirmedAt:Math.floor(Date.now()/1000),active:true});
    },
    attach(fixture) {
      assert.ok(reservation && !host);
      host = fixture;
      host.app.canManage = true;
      reservation = Object.freeze({...reservation,appId:host.app.appId,artifactDigest:host.release.artifactSha256});
    },
    submit(request) {
      assert.equal(submission,undefined);
      assert.equal(request.appId,reservation.appId);
      assert.equal(request.origin,reservation.origin);
      assert.equal(request.accountScope,reservation.accountScope);
      submission = Object.freeze({...reservation,submissionDigest:request.digest});
    },
    installed() {
      assert.ok(submission && !installation);
      installation = Object.freeze({deploymentId:randomUUID(), generation:1, serviceEpoch:1,
        verifiedAt:Math.floor(Date.now()/1000)});
    },
    originalReservation: async () => submission,
    async currentDeployment() {
      const record = await host.providers.verifiedDeployment();
      return {...installation,appId:record.appId,origin:record.origin,accountScope:record.accountScope,
        submissionDigest:record.digest,openingRef:reservation.openingRef,artifactDigest:host.release.artifactSha256,
        canManage:host.app.canManage,current:record.reused,installState:record.installState};
    },
    inspectProgram(artifact) {
      const release = host.release;
      deploymentPlan(host.source,artifact,release.version,release.artifactSha256).verifyInstalled(artifact);
      programs++;
      return {appId:host.app.appId,deploymentId:installation.deploymentId,runningDigest:release.artifactSha256};
    },
    report() {
      assert.ok(scans >= 4 && pages === scans * 2 && programs === 4);
      return {account_scans:scans,pages,program_checks:programs,receipt_replayed:true};
    },
  };
}
