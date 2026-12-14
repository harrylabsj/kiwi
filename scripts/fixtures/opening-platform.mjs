// Isolated platform records. No credential, URL or application ID is accepted
// from a conversation. Real scopes and management rights require a host API.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { deploymentPlan } from "../../integrations/hosts/workbuddy/kiwi-merchant-buddy/experts/kiwi-onboarding-advisor-0.2.2/skills/kiwi-cloud-deploy/scripts/deployment-files.mjs";

export function openingPlatform({accountScope, merchantId, origin, lookupCatalog}) {
  let reservation, submission, installation, host;
  let pages = 0, scans = 0, programs = 0, direct = 0, beforeSubmission, afterInstallation;
  let management = true;
  const currentAccount = async () => host?.app.accountScope ?? accountScope;
  const readPage = async ({cursor, snapshot}) => {
    const phase = installation ? "merchant" : "reserved";
    const revision = !host ? "base" : phase;
    const rows = ["site-A","site-B"].map(appId => ({appId,kind:"other",accountScope}));
    if (host) rows.push({appId:host.app.appId,kind:phase,origin:host.app.origin,accountScope,
      canManage:management && host.app.canManage,openingRef:reservation.openingRef});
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
    // The original reservation still has its old positive claim. Only a
    // current platform read can see the loss of management access.
    setManagement(value) {
      assert.ok(installation && typeof value === "boolean");
      management = value;
    },
    async readApplication(request) {
      assert.ok(submission);
      assert.deepEqual(request,{accountScope,appId:submission.appId});
      direct++;
      return {scope:"application",accountScope,openingMatches:1,item:{
        appId:host.app.appId,accountScope,origin:host.app.origin,canManage:management && host.app.canManage,
        kind:installation ? "merchant" : "reserved", openingRef:reservation.openingRef,
      }};
    },
    originalApplication: async () => {
      if (!reservation) return null;
      assert.ok(host);
      return { ...host.app, openingRef: reservation.openingRef };
    },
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
      beforeSubmission = scans;
      assert.equal(direct,0);
      submission = Object.freeze({...reservation,submissionDigest:request.digest});
    },
    installed() {
      assert.ok(submission && !installation);
      afterInstallation = scans;
      installation = Object.freeze({deploymentId:randomUUID(), generation:1, serviceEpoch:1,
        verifiedAt:Math.floor(Date.now()/1000)});
      Object.assign(host.deployed, installation);
    },
    originalReservation: async () => submission,
    async currentDeployment() {
      const record = await host.providers.verifiedDeployment();
      return {...installation,deploymentId:record.deploymentId,generation:record.generation,
        serviceEpoch:record.serviceEpoch,appId:record.appId,origin:record.origin,accountScope:record.accountScope,
        submissionDigest:record.digest,openingRef:reservation.openingRef,artifactDigest:host.release.artifactSha256,
        canManage:management && host.app.canManage,current:record.reused,installState:record.installState};
    },
    inspectProgram(artifact) {
      const release = host.release;
      deploymentPlan(host.source,artifact,release.version,release.artifactSha256).verifyInstalled(artifact);
      programs++;
      return {appId:host.app.appId,deploymentId:installation.deploymentId,runningDigest:release.artifactSha256};
    },
    report() {
      assert.ok(scans >= 4 && pages === scans * 2 && programs === 4);
      assert.ok(direct > 0 && beforeSubmission > 0);
      // Only the independent installation attestor needs the full inventory
      // after deployment. Two deliveries, each checked before and after signing.
      assert.equal(scans - afterInstallation,4);
      return {account_scans:scans,pages,program_checks:programs,receipt_replayed:true,
        before_submission:beforeSubmission,after_installation:scans-afterInstallation,application_checks:direct};
    },
  };
}
