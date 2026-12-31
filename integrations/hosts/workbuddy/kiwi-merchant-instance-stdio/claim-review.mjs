// The MCP client must be the authenticated WorkBuddy owner surface. Never
// expose a confirm tool or accept text, URLs or approvals in tool arguments.

export async function reviewClaim(target, conversation, signal, renewal) {
  const message = [
    renewal
      ? "上次申请已过期。是否为原店重新申请绑定并公开名片？"
      : "是否认领原应用并公开商家名片？",
    "店铺：" + target.storeName,
    "原应用：" + new URL(target.origin).hostname,
    "确认后，Kiwi 网关将代管本店分享码以转发询价，按需向已登录且正在关注本店的采购方分发。可随时撤销。",
    "免费。保留原应用和现有商品，不上架商品。",
    "名片简介（仅供核对）：" + JSON.stringify(target.description),
  ].join("\n");
  return review(target, conversation, signal, message, "确认认领并发布名片", "暂不认领");
}

export function reviewItem(target, conversation, signal, item, publish) {
  const action = publish ? "上架" : "撤下";
  const message = [
    "是否仅" + action + "以下单件商品？免费，不授予其他经营权限。",
    "店铺：" + target.storeName,
    "原应用：" + new URL(target.origin).hostname,
    "SKU：" + JSON.stringify(item.sku),
    ...(publish
      ? ["名称：" + JSON.stringify(item.title), "分类：" + JSON.stringify(item.category)]
      : []),
    "版本：" + item.revision,
  ].join("\n");
  return review(target, conversation, signal, message, "确认" + action + "单件商品", "取消");
}

async function review(target, conversation, signal, message, accept, decline) {
  const { server, requestId, verifyOwner } = conversation ?? {};
  if (!server?.getClientCapabilities()?.elicitation?.form || typeof verifyOwner !== "function")
    return "CLAIM_CHAT_REQUIRED";
  // The transport capability alone does not establish who answers. A private
  // host must bind this call to a live owner session before and after the choice.
  const active = async () => (await verifyOwner(target, requestId, signal)) === true;
  if (!(await active())) return "OWNER_CONTEXT_UNVERIFIED";
  try {
    signal.throwIfAborted();
    const response = await server.elicitInput(
      {
        mode: "form",
        message,
        requestedSchema: {
          type: "object",
          required: ["decision"],
          properties: {
            decision: { type: "string", title: "店主确认", enum: [decline, accept] },
          },
        },
      },
      { relatedRequestId: requestId, signal, timeout: 300000 },
    );
    if (signal.aborted) return "CLAIM_REVIEW_EXPIRED";
    if (response.action === "cancel") return "CLAIM_CANCELLED";
    if (
      response.action !== "accept" ||
      response.content?.decision !== accept ||
      Object.keys(response.content).length !== 1
    )
      return "AUTHORIZATION_DENIED";
    return (await active()) ? "approved" : "OWNER_CONTEXT_UNVERIFIED";
  } catch {
    return signal.aborted ? "CLAIM_REVIEW_EXPIRED" : "CLAIM_CHAT_UNAVAILABLE";
  }
}
