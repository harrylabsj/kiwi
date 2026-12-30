/** Open only our one-use loopback page, never a remote URL supplied by chat. */
import { execFile } from "node:child_process";

export function openLocalPage(url: string, purpose: "find" | "open"): Promise<void> {
  const binary =
    process.platform === "darwin"
      ? "/usr/bin/open"
      : process.platform === "linux"
        ? "/usr/bin/xdg-open"
        : undefined;
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/(find|open)\/[a-zA-Z0-9_-]{43}$/.exec(url);
  if (!binary || !match || Number(match[1]) > 65535 || match[2] !== purpose)
    return Promise.reject(Error("LOCAL_BROWSER_REQUIRED"));
  return new Promise((resolve, reject) => {
    execFile(binary, [url], { timeout: 10000 }, (error) =>
      error ? reject(Error("LOCAL_BROWSER_REQUIRED")) : resolve(),
    );
  });
}

// Never echo callback parameters, gateway descriptions or account identifiers.
export function ownerOutcome(code: string): string {
  switch (code) {
    case "WORKBUDDY_ACCOUNT_MISMATCH":
      return "WorkBuddy 账号已切换，请切回开店时的账号。";
    case "WORKBUDDY_ACCOUNT_UNVERIFIED":
      return "暂时无法核实 WorkBuddy 账号，请返回原会话核对。";
    case "OWNER_REAUTHORIZATION_REQUIRED":
      return "原授权已失效，请用开店账号重新授权，无需重新开店。";
    case "AUTHORIZATION_DENIED":
      return "本次未授权。原店保持不变。请返回 WorkBuddy。";
    case "RECOVERY_EXPIRED":
    case "OPENING_EXPIRED":
      return "本次确认已过期。请返回 WorkBuddy 核对原申请，不要重复开店。";
    case "ORIGINAL_STORE_HISTORY":
      return "目录保留原店历史。请返回 WorkBuddy 核对原店和授权，不要重复开店。";
    case "CHOOSE_ORIGINAL_STORE":
      return "目录有多家店铺。请返回 WorkBuddy 选择要核对的原店。";
    case "CHECK_ORIGINAL_OPENING":
      return "有待核对的开店记录。请返回 WorkBuddy 查询原申请，不要重复提交。";
    case "STORE_NOT_ACTIVE":
      return "尚未核实可连接的原店。请返回 WorkBuddy 核对账号和原应用，不要重复开店。";
    case "ACCOUNT_NOT_VERIFIED":
      return "目录账号尚未核实。请使用原商家账号重新核对。";
    case "EXISTING_STORE":
      return "本机已有其他店铺记录。已保留原店，请返回 WorkBuddy 核对。";
    case "ORIGINAL_ENDPOINT_UNVERIFIED":
      return "未能核实原应用的服务身份。请返回 WorkBuddy 核对原店，不要更换地址。";
    case "PRODUCT_DATA_UNVERIFIED":
      return "未能核实原店的商品记录。请返回 WorkBuddy 继续核对，不要重复上架。";
    default:
      return "未能核实本次授权。请返回 WorkBuddy 核对进度。";
  }
}

export function explicitDenial(params: URLSearchParams): boolean {
  const errors = params.getAll("error");
  return errors.length === 1 && errors[0] === "access_denied" && !params.has("code");
}

// A completed browser decision is not a receipt for the Catalog opening or
// for publication. Render only local, fixed copy on the adapter's callback.
export function openingDecisionPage(
  outcome: "declined" | "pending" | "connected" | "canceled" | "unverified",
  workbook: boolean,
): string {
  const [heading, detail, next] = {
    declined: [
      "本次未授权连接店铺",
      workbook ? "桌面端不会通过这次请求上传首批商品。" : "桌面端未获得本次店铺访问权限。",
      "拒绝连接不会撤回开店申请。请回到 WorkBuddy 查询原申请，无需重新开店。",
    ],
    pending: [
      "已授权，正在等待新店就绪",
      workbook ? "店铺就绪后将处理首批商品，无需再次提交表格。" : "店铺已连接，公开名片的进度仍待核实。",
      workbook ? "请回到 WorkBuddy 查看首批商品的逐行结果。" : "请回到 WorkBuddy 查看开店进度。",
    ],
    connected: [
      "店铺已连接",
      workbook ? "已收到商品表。上架结果请以逐行回执为准。" : "本次仅连接店铺，没有提交商品。",
      "请回到 WorkBuddy 查看进度，无需重新开店。",
    ],
    canceled: [
      "开店许可已撤销",
      "本次未公开名片。",
      "请回到 WorkBuddy 核对原申请。",
    ],
    unverified: [
      "店铺已连接，开店进度待核实",
      "暂时无法确认名片是否已公开。",
      "请回到 WorkBuddy 查询原申请，无需重复提交。",
    ],
  }[outcome];
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${heading} · Kiwi 店铺授权</title>
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:20px;background:#f5f7f5;color:#20362a;font:16px/1.65 system-ui,sans-serif}
main{width:min(100%,32rem)}
header{display:flex;align-items:center;gap:14px;margin:0 0 16px;font-size:14px;font-weight:600}
header b{font:bold 28px/1 system-ui;letter-spacing:-1px;color:#195d41}
header span{border-left:1px solid #d1dfd5;padding-left:14px}
section{background:white;border:1px solid #d6e3da;border-radius:12px;padding:clamp(18px,5vw,32px)}
h1{font-size:clamp(20px,5vw,24px);line-height:1.45;margin:0 0 12px;text-wrap:balance}
p{margin:0;color:#44584e}
footer{margin-top:20px;border-top:1px solid #e4ebe6;padding-top:16px;color:#195d41;font-size:15px}
</style></head><body><main><header><b>kiwi</b><span>店铺授权</span></header>
<section><h1>${heading}</h1><p>${detail}</p><footer>${next}</footer></section></main></body></html>`;
}
