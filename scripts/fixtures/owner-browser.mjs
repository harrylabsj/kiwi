// Only a test child can pass the simulated browser event on fd 4. The
// packaged command's stdout must not carry a login or callback address.
import assert from "node:assert/strict";
import { createInterface } from "node:readline";

export async function browserEntry(child, ticket) {
  assert.deepEqual(ticket, {status:"awaiting_owner",browser_opened:true});
  const lines = createInterface({input:child.stdio[4]});
  try {
    const {value,done} = await lines[Symbol.asyncIterator]().next();
    assert.equal(done,false);
    assert.match(value,/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/open\/[A-Za-z0-9_-]{43}$/);
    return value;
  } finally {
    lines.close();
  }
}
