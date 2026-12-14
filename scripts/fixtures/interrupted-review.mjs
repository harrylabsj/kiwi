/** Disposable pre-allocation host process. Only fixture data crosses the pipe.
 * Exit before receiving the owner's decision. No cookie or signing material here. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { openingFactory } from "./opening-host.mjs";

const [input] = await once(process, "message");
const create = await openingFactory();
let reviewed = false;
const host = create({
  verifiedAccountStores: async () => input.account,
  verifiedRelease: async () => input.release,
  reserveOriginalApplication: async () => {
    process.exitCode = 1;
    throw Error("unexpected reservation");
  },
  catalogOpening: {
    ...input.settings,
    async ownerFetch(url, options) {
      assert.equal(options.method, "POST");
      const reply = once(process, "message");
      process.send({ type:"create", url, method:options.method, redirect:options.redirect, body:options.body });
      return Response.json((await reply)[0]);
    },
    async presentReview(url) {
      const lost = once(process, "message");
      process.send({ type:"review", url });
      await lost;
      reviewed = true;
      throw Error("owner decision unavailable");
    },
  },
});
const result = await host.openCatalogStore(input.request);
assert.equal(reviewed, true);
assert.deepEqual(result, {status:"blocked",code:"CHECK_ORIGINAL_OPENING"});
process.disconnect();
