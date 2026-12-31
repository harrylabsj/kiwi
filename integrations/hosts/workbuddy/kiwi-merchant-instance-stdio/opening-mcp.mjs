// One server per authenticated WorkBuddy owner session. No environment,
// model-supplied provider, local deployment-history or legacy fallback.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createWorkBuddyStoreHost } from "./opening-identity.mjs";

const open = "kiwi_open_store";
const check = "kiwi_check_store_opening";
const access = "kiwi_check_store_access";
const authorize = "kiwi_authorize_original_store";
const tools = [
  {
    name: open,
    description: "店主明确开店时提交店名，宿主核实账号、原应用、费用及本人确认。仅开店，不上传商品。结果未知时只查原单。",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["storeName"],
      properties: { storeName: { type: "string", minLength: 1, maxLength: 80 } },
    },
    annotations: { readOnlyHint: false, idempotentHint: false },
  },
  {
    name: check,
    description: "只核对本会话原开店申请，不新建、不重发、不发布商品。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  ...[access,authorize].map(name => ({
    name,
    description:name === access ? "只核实当前 WorkBuddy 账号是否为开店账号及本机授权状态，不发起授权。"
      : "仅原账号换设备或授权失效且本人明确要求重新授权时使用。需店主在本机确认，不新建、不发布。",
    inputSchema:{type:"object",properties:{},additionalProperties:false},
    annotations:{readOnlyHint:name === access,idempotentHint:name === access},
  })),
];

const states = new Set(["awaiting_deployment", "awaiting_device", "issued", "authorized", "bound",
  "published", "canceled", "expired", "needs_review"]);
const codes = new Set(["WORKBUDDY_ACCOUNT_UNVERIFIED", "WORKBUDDY_ACCOUNT_MISMATCH", "CHECK_ORIGINAL_OPENING", "CHECK_ORIGINAL_STORE", "EXISTING_STORE",
  "CHOOSE_ORIGINAL_STORE", "ORIGINAL_STORE_HISTORY", "RELEASE_NOT_VERIFIED",
  "OPENING_RELEASE_UNSUPPORTED", "OPENING_RELEASE_CHANGED", "INSTALLATION_MISMATCH",
  "DEPLOYMENT_NOT_VERIFIED", "HOST_VERIFICATION_REQUIRED", "ACCOUNT_STORES_UNVERIFIED",
  "AUTHORIZATION_DENIED", "OWNER_CONTEXT_UNVERIFIED", "IDENTITY_ENROLLMENT_INCOMPLETE",
  "RUNTIME_STARTING", "RUNTIME_NOT_READY", "UNSUPPORTED_RUNTIME", "FIRST_WORKBOOK_PENDING",
  "OPENING_CANCELED", "OPENING_EXPIRED", "INVALID_OPENING_REQUEST", "CHECK_ORIGINAL_DEPLOYMENT"]);
const unknown = { status: "unknown", code: "CHECK_ORIGINAL_OPENING" };

function receipt(result, reading) {
  if (["blocked", "unverified"].includes(result?.status))
    return { status: result.status, code: codes.has(result.code) ? result.code : unknown.code };
  if (reading) {
    if (result?.status !== "checked" || result.scope !== "catalog_opening" ||
        !states.has(result.opening_status)) return unknown;
    return { status: "checked", opening_status: result.opening_status,
      signing_pending: result.signing_pending === true,
      control_review_required: result.control_review_required === true };
  }
  if (["connected", "ready_for_excel", "opening_in_progress", "handed_off", "awaiting_deployment"].includes(result?.status))
    return { status: result.status, ...(result.code === "RUNTIME_STARTING" ? { code: result.code } : {}) };
  return unknown;
}

function reply(data) {
  return { content: [{ type: "text", text: JSON.stringify(data) }],
    isError: ["blocked", "unknown", "unverified"].includes(data.status) };
}

export function createOpeningMcpServer(options) {
  const host = createWorkBuddyStoreHost(options);
  const server = new Server({ name: "kiwi-workbuddy-opening", version: "0.2.112" },
    { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const args = params.arguments ?? {};
    const keys = Object.keys(args);
    if (params.name === access || params.name === authorize) {
      if (keys.length !== 0) return reply({status:"blocked",code:"INVALID_OPENING_REQUEST"});
      try { return reply(await host.storeAccess(params.name === authorize)); }
      catch { return reply({status:"blocked",code:"WORKBUDDY_ACCOUNT_UNVERIFIED"}); }
    }
    const reading = params.name === check;
    if (!(reading ? keys.length === 0 : params.name === open && keys.length === 1 &&
        keys[0] === "storeName" && typeof args.storeName === "string" &&
        args.storeName.length > 0 && args.storeName.length <= 80 &&
        args.storeName === args.storeName.trim() && !/\p{Cc}/u.test(args.storeName)))
      return reply({ status: "blocked", code: "INVALID_OPENING_REQUEST" });
    try {
      const result = reading ? await host.checkOriginalOpening() : await host.openStore({ storeName: args.storeName });
      return reply(receipt(result, reading));
    } catch {
      return reply(unknown);
    }
  });
  return server;
}

// Separate registration: claiming an existing application never needs the
// right to allocate a new one, nor a complete account inventory.
import { createOriginalClaim } from "./original-claim.mjs";
export { signedClaimTransport } from "./claim-transport.mjs";
export function createClaimMcpServer(provider) {
  const claim = createOriginalClaim(provider);
  const definitions = [
    ["kiwi_claim_original_store", "仅店主明确要求认领当前未绑定原应用时使用，由店主本人在 WorkBuddy 会话中选择是否认领并公开名片。"],
    ["kiwi_check_original_claim", "只核对原应用绑定和名片，结果未知时只查不重发。"],
    ...(provider.singleItemSku ? [
      ["kiwi_check_single_item","核查本店预先限定的单件商品，不修改。"],
      ["kiwi_publish_single_item","店主在会话中核对并确认后，仅上架本店预先限定的单件商品。"],
      ["kiwi_withdraw_single_item","店主在会话中核对并确认后，仅撤下该商品。"],
    ] : []),
  ].map(([name, description], i) => ({name, description,
    inputSchema:{type:"object",properties:{},additionalProperties:false},annotations:{readOnlyHint:i===1 || i===2}}));
  const server = new Server({ name:"kiwi-workbuddy-claim",version:"0.2.112" },{capabilities:{tools:{}}});
  server.setRequestHandler(ListToolsRequestSchema, () => ({tools:definitions}));
  server.setRequestHandler(CallToolRequestSchema, async ({params}, extra) => {
    const index = definitions.findIndex(tool => tool.name === params.name);
    if (index < 0 || Object.keys(params.arguments ?? {}).length)
      return reply({status:"blocked",code:"INVALID_CLAIM_REQUEST"});
    return reply(await claim(index === 1, extra.signal, {
      server, requestId:extra.requestId, verifyOwner:provider.verifyConversationOwner,
      itemAction:["item_status","item_publish","item_withdraw"][index-2],
    }));
  });
  return server;
}
