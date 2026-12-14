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
