import assert from "node:assert/strict";
import { test } from "node:test";
import { validateExpertToolReferences } from "../package-embedded-expert.mjs";
import { COLLECTION_QR_TOOL, toolNames } from "../kiwi-sourcing/runtime/tool-contract.mjs";

test("procurement packaging requires its collection QR tool and rejects unknown references", () => {
  const required = [...toolNames(), COLLECTION_QR_TOOL];
  assert.equal(validateExpertToolReferences(required.join(" ")), 14);
  assert.throws(() => validateExpertToolReferences(toolNames().join(" ")), /Missing workflow for tool: kiwi_request_collection_qr/);
  assert.throws(() => validateExpertToolReferences(`${required.join(" ")} kiwi_unrecognized`), /Unknown tool/);
});
