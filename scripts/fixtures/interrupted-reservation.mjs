// Disposable host. Only fixture metadata crosses IPC. The parent holds the
// simulated platform and Catalog sessions and never sends an allocation reply.
import assert from "node:assert/strict";
import { once } from "node:events";
import { openingFactory } from "./opening-host.mjs";

const [input] = await once(process, "message");
async function exchange(message) {
  const response = once(process, "message");
  process.send(message);
  return (await response)[0];
}
const create = await openingFactory();
const host = create({
  verifiedAccountStores: () => exchange({ type: "account" }),
  verifiedRelease: async () => input.release,
  catalogOpening: {
    ...input.settings,
    async ownerFetch(url, { method, redirect, body }) {
      return Response.json(await exchange({ type: "catalog", url, method, redirect, body }));
    },
    presentReview: (url) => exchange({ type: "review", url }),
  },
  async reserveOriginalApplication(request) {
    const signal = await exchange({ type: "reserve", request });
    assert.deepEqual(signal, { exitWithoutReply: true });
    process.exit(74);
  },
});
await host.openCatalogStore(input.request);
assert.fail("host process returned without the simulated interruption");
