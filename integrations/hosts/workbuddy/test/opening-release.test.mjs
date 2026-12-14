import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createOpeningHost } from "../kiwi-merchant-instance-stdio/opening-host.mjs";

test("a missing official release session never falls through to owner review or allocation", async () => {
  let mutations = 0;
  const forbidden = () => { mutations++; throw Error("unexpected operation"); };
  const accountScope = "sha256:" + "f".repeat(64);
  const merchantId = "mkt_test";
  const host = createOpeningHost({
    cloudSession:{},
    verifiedAccountStores: async () => ({accountScope,storeInventory:{scope:"account",accountScope,
      complete:true,existingStores:0,catalog:{accountScope,account:{merchant_id:merchantId,email_verified:true},
        catalog_store_state:"no_catalog_record"}}}),
    catalogOpening:{origin:"https://catalog.example",requestId:"test-original-request",merchantId,accountScope,
      ownerFetch:forbidden,presentReview:forbidden},
    reserveOriginalApplication:forbidden,storeCredential:forbidden,publishOriginal:forbidden,
  });
  assert.deepEqual(await host.openCatalogStore({storeName:"无制品测试店"}),{status:"blocked",code:"RELEASE_NOT_VERIFIED"});
  assert.equal(mutations,0);
});

test("official release adapter binds staged bytes, installer result and original placeholder independently", () => {
  execFileSync(process.execPath, ["--experimental-test-module-mocks",
    fileURLToPath(new URL("./opening-release-check.mjs", import.meta.url))],
  {timeout:30000,env:{PATH:process.env.PATH,NODE_NO_WARNINGS:"1"}});
});
