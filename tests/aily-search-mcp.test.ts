// Copyright 2026 harrylabsj
// SPDX-License-Identifier: Apache-2.0

import { createServer, type Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAilySearchServer } from "../src/mcp/aily-search.js";

const TOKEN = "local-test-only-not-a-real-token-0123456789";
const NOW = "2026-11-03T00:00:00Z";
const LISTINGS = "/v1/listings/search";
const AGENTS = "/v1/agents/search";
const PUBLICATIONS = "/v1/merchant-publications/search";
const HEADERS = {
  authorization: `Bearer ${TOKEN}`,
  accept: "application/json, text/event-stream",
  "content-type": "application/json",
};

function listingResult(suffix = "1") {
  return {
    listing: {
      listing_id: `lst_${suffix}`,
      listing_type: "product",
      owner_agent_id: `cagt_${suffix}`,
      merchant_id: `mkt_${suffix}`,
      source_product_ref: `sku-${suffix}`,
      title: "500ml 保温杯",
      category: "杯具",
      commercial_hints: { price_range_hint: "¥29/个", moq: 10 },
      listing_digest: "a".repeat(64),
      publication_state: "ACTIVE",
      listing_freshness_state: "FRESH",
      published_at: NOW,
      updated_at: NOW,
      fresh_until: NOW,
    },
    merchant: { merchant_id: `mkt_${suffix}`, display_name: "目录商家" },
    agent: {
      catalog_agent_id: `cagt_${suffix}`,
      administrative_state: "active",
      verification_level: "commerce_verified",
      freshness_state: "fresh",
    },
    listing_freshness_state: "FRESH",
    authority: "discovery_projection",
    requires_direct_confirmation: true,
  };
}

const publication = {
  publication_id: "pub_1",
  merchant_id: "mkt_m0",
  merchant_display_name: "商家公开资料",
  title: "不锈钢保温杯",
  shop_url: "https://store.example/",
  source_kind: "merchant_declared",
  status: "published",
  updated_at: NOW,
  inquiry_available: false,
};

const agent = {
  catalog_agent_id: "cagt_1",
  principal_type: "merchant",
  merchant_id: "mkt_1",
  display_name: "目录商家",
  canonical_domain: "merchant.example",
  hosting_mode: "direct",
  verification_level: "commerce_verified",
  freshness_state: "fresh",
  administrative_state: "active",
  created_at: NOW,
  updated_at: NOW,
  agent_card_url: "https://merchant.example/.well-known/agent-card.json",
};

async function listen(server: Server) {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("No listener address");
  return `http://127.0.0.1:${address.port}`;
}

function close(server: Server) {
  return new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

describe("Aily search-only MCP", () => {
  const calls: { path: string; query: string | null; category: string | null; auth?: string }[] =
    [];
  const onSearch = vi.fn();
  let catalog: Server;
  let mcp: Server;
  let endpoint: string;
  let client: Client | undefined;
  let failed: Set<string>;
  let catalogStalled: boolean;
  let listings: ReturnType<typeof listingResult>[];
  let agents: (typeof agent)[];
  let publications: (typeof publication)[];

  beforeEach(async () => {
    calls.length = 0;
    onSearch.mockClear();
    failed = new Set();
    catalogStalled = false;
    listings = [listingResult()];
    agents = [agent];
    publications = [publication];
    catalog = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      calls.push({
        path: url.pathname,
        query: url.searchParams.get("q"),
        category: url.searchParams.get("category"),
        auth: req.headers.authorization,
      });
      if (catalogStalled) return; // Exercise the real HTTP client's read timeout.
      const paths = new Map<string, unknown[]>([
        [LISTINGS, listings],
        [AGENTS, agents],
        [PUBLICATIONS, publications],
      ]);
      res.setHeader("content-type", "application/json");
      if (failed.has(url.pathname)) {
        res.statusCode = 502;
        res.end(JSON.stringify({ error: "raw upstream error" }));
      } else if (paths.has(url.pathname) && req.method === "GET") {
        res.end(JSON.stringify({ results: paths.get(url.pathname), next_cursor: null }));
      } else {
        res.statusCode = 404;
        res.end("{}");
      }
    });
    mcp = createAilySearchServer({ token: TOKEN, catalogUrl: await listen(catalog), onSearch });
    endpoint = `${await listen(mcp)}/mcp`;
  });

  afterEach(async () => {
    await client?.close();
    client = undefined;
    await Promise.all([close(mcp), close(catalog)]);
  });

  async function connect() {
    client = new Client({ name: "aily-pilot-test", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(endpoint), {
        requestInit: { headers: { authorization: HEADERS.authorization } },
      }),
    );
    return client;
  }

  it("exposes only kiwi_search and returns traceable Catalog evidence via real MCP HTTP", async () => {
    const c = await connect();
    expect((await c.listTools()).tools).toEqual([
      expect.objectContaining({
        name: "kiwi_search",
        annotations: expect.objectContaining({ readOnlyHint: true }),
      }),
    ]);
    expect(calls).toHaveLength(0);
    const { structuredContent, content } = CallToolResultSchema.parse(
      await c.callTool({
        name: "kiwi_search",
        arguments: { query: " 保温杯 ", category: "杯具" },
      }),
    );
    expect(structuredContent).toMatchObject({
      search_id: expect.any(String),
      network_search: {
        source: "kiwi_network",
        status: "completed",
        result_state: "has_candidates",
      },
      merchants: [
        {
          merchant_id: "mkt_1",
          name: "目录商家",
          products: [
            {
              listing_id: "lst_1",
              title: "500ml 保温杯",
              moq: 10,
              price: { kind: "merchant_listed_price", hint: "¥29/个" },
            },
          ],
        },
        {
          merchant_id: "mkt_m0",
          publications: [{ publication_id: "pub_1", title: "不锈钢保温杯" }],
        },
      ],
      merchants_truncated: false,
    });
    expect(content).toEqual([{ type: "text", text: JSON.stringify(structuredContent) }]);
    expect(JSON.stringify(structuredContent)).not.toMatch(
      /agent_card_url|runtime_access|catalog_agent_id|shop_url|inquiry_available/,
    );
    expect(calls.map(({ path }) => path).sort()).toEqual([LISTINGS, AGENTS, PUBLICATIONS].sort());
    expect(calls).toEqual(
      expect.arrayContaining([
        { path: LISTINGS, query: "保温杯", category: "杯具", auth: undefined },
        { path: AGENTS, query: "保温杯", category: null, auth: undefined },
        { path: PUBLICATIONS, query: "保温杯", category: "杯具", auth: undefined },
      ]),
    );
    expect(onSearch).toHaveBeenCalledWith({
      search_id: structuredContent?.search_id,
      status: "completed",
      result_state: "has_candidates",
      returned_merchants: 2,
    });
  });

  it("fails closed on missing, wrong or URL-supplied tokens and browser origins", async () => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const request = (url: string, headers: Record<string, string>) =>
      fetch(url, { method: "POST", headers, body });
    const unauthenticated = await request(endpoint, { ...HEADERS, authorization: "" });
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get("www-authenticate")).toContain("Bearer");
    expect((await request(endpoint, { ...HEADERS, authorization: "Bearer wrong" })).status).toBe(
      401,
    );
    expect((await request(`${endpoint}?token=${TOKEN}`, HEADERS)).status).toBe(404);
    expect(
      (await request(endpoint, { ...HEADERS, origin: "https://browser.example" })).status,
    ).toBe(403);
    expect((await fetch(endpoint, { headers: HEADERS })).status).toBe(405);
    expect(calls).toHaveLength(0);
    expect(onSearch).not.toHaveBeenCalled();
    expect(() => createAilySearchServer({ token: "" })).toThrow("KIWI_AILY_MCP_TOKEN");
  });

  it("does not accept write tool names, blank terms, unknown arguments or oversized input", async () => {
    const c = await connect();
    for (const [name, args] of [
      ["kiwi_request_quotes", { query: "保温杯" }],
      ["kiwi_search", { query: "   " }],
      ["kiwi_search", { query: "好".repeat(121) }],
      ["kiwi_search", { query: "保温杯", catalogUrl: "https://not-the-catalog.example" }],
    ] as const) {
      expect(await c.callTool({ name, arguments: args })).toMatchObject({ isError: true });
    }
    const response = await fetch(endpoint, {
      method: "POST",
      headers: HEADERS,
      body: "x".repeat(16_385),
    });
    expect(response.status).toBe(413);
    expect((await fetch(endpoint, { method: "POST", headers: HEADERS, body: "[]" })).status).toBe(
      400,
    );
    expect(calls).toHaveLength(0);
    expect(onSearch).not.toHaveBeenCalled();
  });

  it("distinguishes no match, partial results and Catalog failure without leaking upstream errors", async () => {
    const c = await connect();
    const search = () => c.callTool({ name: "kiwi_search", arguments: { query: "保温杯" } });
    listings = [];
    agents = [];
    publications = [];
    expect((await search()).structuredContent).toMatchObject({
      network_search: { status: "completed", result_state: "no_match" },
      merchants: [],
    });
    failed.add(AGENTS);
    publications = [publication];
    expect((await search()).structuredContent).toMatchObject({
      network_search: { status: "partial", result_state: "has_candidates" },
      merchants: [{ merchant_id: "mkt_m0" }],
    });
    failed.add(LISTINGS);
    failed.add(PUBLICATIONS);
    const result = (await search()).structuredContent;
    expect(result).toMatchObject({
      network_search: { status: "error", result_state: "undetermined" },
      merchants: [],
    });
    expect(JSON.stringify(result)).not.toMatch(/raw upstream error|http:\/\//);
  });

  it("reports a stalled Catalog as timeout, not no match", async () => {
    catalogStalled = true;
    const c = await connect();
    const result = await c.callTool({ name: "kiwi_search", arguments: { query: "保温杯" } });
    expect(result.structuredContent).toMatchObject({
      network_search: { status: "timeout", result_state: "undetermined" },
      merchants: [],
    });
  }, 10_000);

  it("limits the number of results and marks truncated merchants", async () => {
    listings = Array.from({ length: 11 }, (_, i) => listingResult(`test${i}`));
    const c = await connect();
    const { structuredContent } = CallToolResultSchema.parse(
      await c.callTool({ name: "kiwi_search", arguments: { query: "保温杯" } }),
    );
    expect(structuredContent?.merchants).toHaveLength(10);
    expect(structuredContent?.merchants_truncated).toBe(true);
  });
});
