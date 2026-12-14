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
