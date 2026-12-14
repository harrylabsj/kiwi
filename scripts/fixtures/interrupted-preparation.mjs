// Isolated continuation with no allocation, credential storage or deployment
// capability. Exit while the real host holds its cross-process lease.
import assert from "node:assert/strict";
import { once } from "node:events";
import { openingFactory } from "./opening-host.mjs";

const [input] = await once(process, "message");
const create = await openingFactory();
const forbidden = () => { throw Error("unexpected operation"); };
let receiptReads = 0;
const host = create({
  ...(input.receipt ? { readCredentialReceipt: async () => {
    receiptReads++;
    return input.receipt;
  } } : {}),
  ...input.directories,
  verifiedAccountStores: async () => input.account,
  verifiedApplication: async () => input.application,
  verifiedRelease: async () => input.release,
  storeCredential: forbidden,
  publishOriginal: forbidden,
  verifiedDeployment: forbidden,
  startAdapter: forbidden,
  presentOwnerAuthorization: forbidden,
  catalogOpening: {
    ...input.settings,
    presentReview: forbidden,
    async ownerFetch(url, options) {
      assert.equal(options.method, "GET");
      assert.equal(options.redirect, "error");
      const response = once(process, "message");
      process.send({ type: "read", url });
      return Response.json((await response)[0]);
    },
  },
  async authorizePublication({ digest }) {
    assert.equal(digest, input.digest);
    assert.equal(receiptReads, input.receipt ? 1 : 0);
    // Do not release the lease or send an approval. Simulate an abrupt
    // exit in this disposable child only, before a submission can exist.
    process.exit(73);
  },
});
const result = await host.openCatalogStore(input.request);
assert.fail("did not reach platform authorization " + (result.code ?? result.status));
