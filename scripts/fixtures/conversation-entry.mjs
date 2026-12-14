import assert from "node:assert/strict";

// This callback acknowledges a platform redirect. It cannot consent to an opening
// or grant desktop access. Exercise both login aliases with the same store.
export async function verifyConversationEntry(request) {
  for (const [query, status, title] of [
    ["?code=never-echo&state=private-state", 200, "已收到应用授权回调"],
    ["?error=access_denied&code=never-echo&state=private-state", 200, "授权未完成"],
    ["?state=private-state", 400, "回调参数缺失"],
  ]) {
    const response = await request("/oauth/callback" + query);
    assert.equal(response.status, status);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("set-cookie"), null);
    assert.equal(response.headers.get("location"), null);
    const html = await response.text();
    assert.ok(html.includes("<h1>" + title + "</h1>"));
    assert.doesNotMatch(html, /授权完成|工作台|never-echo|private-state|<script|href=|<form/);
  }
  for (const path of ["/merchant/login", "/admin/login"]) {
    const response = await request(path + "?next=%2Fmerchant%2F");
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.doesNotMatch(html, /工作台|href="\/merchant\/"/);
    assert.match(html, /name="next" value="\/"/);
  }
}
