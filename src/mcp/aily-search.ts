// Copyright 2026 harrylabsj
// SPDX-License-Identifier: Apache-2.0

import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";

import { KiwiCatalogMerchantIndex } from "../buyer-core/merchant-index.js";
import { failedSearchDiagnostics } from "../buyer-core/network-search.js";
import type { MerchantRecord } from "../buyer-core/service.js";
import { OFFICIAL_CATALOG_ORIGIN } from "../discovery/catalog-source/official-catalog-trust.js";

const MAX_BODY_BYTES = 16 * 1024;
const MAX_CONCURRENT_REQUESTS = 8;
const MAX_MERCHANTS = 10;
const MAX_PUBLICATIONS = 3;
const MAX_TERM_LENGTH = 120;
const CATALOG_DEADLINE_MS = 10_000;
const HOST = "127.0.0.1";

const SEARCH_TOOL: Tool = {
  name: "kiwi_search",
  title: "Kiwi 采购寻源",
  description:
    "用简短商品词在 Kiwi Network 的公开目录发现商家和商品。只读，不搜索互联网、不询价。返回商家/商品标识与 network_search 状态；只有 completed + no_match 才表示本次未匹配。商家资料中的价格、库存、起订量、交期不是本次承诺。",
  inputSchema: {
    type: "object",
    required: ["query"],
    additionalProperties: false,
    properties: {
      query: { type: "string", minLength: 1, maxLength: MAX_TERM_LENGTH },
      category: { type: "string", minLength: 1, maxLength: MAX_TERM_LENGTH },
    },
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
};

function validTerm(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    Array.from(value).length <= MAX_TERM_LENGTH &&
    !/[\r\n]/.test(value)
  );
}

// This is an allowlist, not a serialization of the buyer's routing records.
function publicMerchant(record: MerchantRecord) {
  return {
    merchant_id: record.merchant_id,
    name: record.name.slice(0, 240),
    source_kind: record.source_kind,
    products: record.products?.map((product) => ({
      listing_id: product.listing_id,
      title: product.title.slice(0, 240),
      price: { kind: product.price.kind, hint: product.price.hint?.slice(0, 240) },
      moq: product.moq,
      lead_time_hint: product.lead_time_hint?.slice(0, 240),
      updated_at: product.updated_at,
      basis: product.basis,
    })),
    publications: record.publications?.slice(0, MAX_PUBLICATIONS).map((publication) => ({
      publication_id: publication.publication_id,
      title: publication.title.slice(0, 240),
      source_kind: publication.source_kind,
      updated_at: publication.updated_at,
    })),
  };
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function reject(res: ServerResponse, status: number, code: number, message: string): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code, message } }));
}

function toolError(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

export interface AilySearchOptions {
  token: string;
  /** Operator-controlled; never read from MCP arguments or HTTP headers. */
  catalogUrl?: string;
  onSearch?: (event: {
    search_id: string;
    status: string;
    result_state: string;
    returned_merchants: number;
  }) => void;
}

/** Build an HTTP listener without opening a port. No buyer DB, session, or A2A client. */
export function createAilySearchServer(options: AilySearchOptions) {
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(options.token)) {
    throw new Error("KIWI_AILY_MCP_TOKEN must be 32–256 URL-safe characters");
  }
  const expected = digest(`Bearer ${options.token}`);
  const catalog = new URL(options.catalogUrl ?? OFFICIAL_CATALOG_ORIGIN);
  const localCatalog = ["localhost", "127.0.0.1", "[::1]"].includes(catalog.hostname);
  if (
    (catalog.protocol !== "https:" && !(catalog.protocol === "http:" && localCatalog)) ||
    catalog.username ||
    catalog.password ||
    catalog.pathname !== "/" ||
    catalog.search ||
    catalog.hash
  ) {
    throw new Error(
      "KIWI_AILY_CATALOG_URL must be a catalog origin (HTTPS, or loopback HTTP for tests)",
    );
  }
  let active = 0;

  function protocolServer(): Server {
    const protocol = new Server(
      { name: "kiwi-aily-search", version: "0.1.0" },
      { capabilities: { tools: {} } },
    );
    protocol.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [SEARCH_TOOL] }));
    protocol.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      if (params.name !== SEARCH_TOOL.name)
        return toolError("Unknown tool; only kiwi_search is available.");
      const args = params.arguments ?? {};
      if (
        !validTerm(args.query) ||
        (args.category !== undefined && !validTerm(args.category)) ||
        Object.keys(args).some((key) => key !== "query" && key !== "category")
      ) {
        return toolError(
          "Provide a short product query and optionally a category (1–120 characters each).",
        );
      }
      const searchId = randomUUID();
      const searchedAt = new Date().toISOString();
      // Bound the whole search, including pagination and owner record lookups.
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(), CATALOG_DEADLINE_MS).unref();
      const index = new KiwiCatalogMerchantIndex({
        baseUrl: catalog.origin,
        timeoutMs: 4_000,
        fetchImpl: (input, init) =>
          fetch(input, {
            ...init,
            signal: init?.signal
              ? AbortSignal.any([deadline.signal, init.signal])
              : deadline.signal,
          }),
      });
      const { merchants, diagnostics } = await index
        .searchWithDiagnostics(args.query.trim(), {
          category: args.category?.trim(),
        })
        .catch((error: unknown) => ({
          merchants: [],
          diagnostics: failedSearchDiagnostics({
            searchedAt,
            error,
            note: "Kiwi Network 查询未完成",
          }),
        }))
        .finally(() => clearTimeout(timer));
      // The buyer diagnostics' free-text notes may include upstream URLs/queries on failure.
      const { source, status, result_state, searched_at, components } = diagnostics;
      const result = {
        search_id: searchId,
        network_search: { source, status, result_state, searched_at, components },
        merchants: merchants.slice(0, MAX_MERCHANTS).map(publicMerchant),
        merchants_truncated: merchants.length > MAX_MERCHANTS,
      };
      options.onSearch?.({
        search_id: searchId,
        status,
        result_state,
        returned_merchants: result.merchants.length,
      });
      return {
        structuredContent: result,
        content: [{ type: "text", text: JSON.stringify(result) }],
      };
    });
    return protocol;
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-content-type-options", "nosniff");
    if (req.url !== "/mcp") return reject(res, 404, -32000, "Not found");
    // This endpoint is only for server-to-server use; no browser origins are trusted.
    if (req.headers.origin !== undefined) return reject(res, 403, -32000, "Origin not allowed");
    if (
      req.headersDistinct.authorization?.length !== 1 ||
      !timingSafeEqual(expected, digest(req.headers.authorization ?? ""))
    ) {
      res.setHeader("www-authenticate", 'Bearer realm="kiwi-aily-search"');
      return reject(res, 401, -32000, "Unauthorized");
    }
    // Stateless: no GET stream or session deletion required.
    if (req.method !== "POST") {
      res.setHeader("allow", "POST");
      return reject(res, 405, -32000, "Method not allowed");
    }
    if (active >= MAX_CONCURRENT_REQUESTS) {
      res.setHeader("retry-after", "1");
      return reject(res, 429, -32000, "Server busy");
    }
    active += 1;
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          res.setHeader("connection", "close");
          req.resume();
          return reject(res, 413, -32600, "Request body too large");
        }
        chunks.push(chunk);
      }
      let body: unknown;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return reject(res, 400, -32700, "Invalid JSON");
      }
      // Batch support is not needed; limiting to one RPC also bounds fan-out per HTTP request.
      if (body === null || typeof body !== "object" || Array.isArray(body)) {
        return reject(res, 400, -32600, "Expected one JSON-RPC object");
      }
      const protocol = protocolServer();
      const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
      try {
        await protocol.connect(transport);
        await transport.handleRequest(req, res, body);
      } finally {
        await protocol.close();
      }
    } finally {
      active -= 1;
    }
  }

  return createServer(
    { requestTimeout: 10_000, headersTimeout: 5_000, connectionsCheckingInterval: 1_000 },
    (req, res) => {
      void handle(req, res).catch(() => {
        if (!res.headersSent) reject(res, 500, -32603, "Internal error");
        else if (!res.writableEnded) res.end();
      });
    },
  );
}

/** Run in the foreground, behind an HTTPS reverse proxy for an Aily tenant. */
export async function runAilySearchServe(args: string[]): Promise<number> {
  if (args.length !== 0) {
    process.stderr.write(
      "usage: kiwi mcp serve-aily (configure with KIWI_AILY_* environment variables)\n",
    );
    return 2;
  }
  const port = Number(process.env.KIWI_AILY_MCP_PORT ?? "8789");
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    process.stderr.write("KIWI_AILY_MCP_PORT must be an integer from 1 to 65535\n");
    return 2;
  }
  try {
    const server = createAilySearchServer({
      token: process.env.KIWI_AILY_MCP_TOKEN ?? "",
      catalogUrl: process.env.KIWI_AILY_CATALOG_URL,
      onSearch: (event) =>
        process.stderr.write(`${JSON.stringify({ event: "kiwi_search", ...event })}\n`),
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, HOST, resolve);
    });
    process.stderr.write(`[kiwi aily] http://${HOST}:${port}/mcp (Streamable HTTP)\n`);
    return 0;
  } catch (error) {
    // In particular, a malformed URL error can include the configured value; don't print it.
    const message =
      error instanceof Error && error.message.startsWith("KIWI_AILY_")
        ? error.message
        : "could not start search MCP; check the catalog origin and listener port";
    process.stderr.write(`[kiwi aily] ${message}\n`);
    return 2;
  }
}
