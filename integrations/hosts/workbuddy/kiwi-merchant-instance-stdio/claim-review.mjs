// This one-use URL is opened by the private desktop host, never returned to MCP.
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { once } from "node:events";

const escape = (value) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export async function reviewClaim(target, openBrowser, signal) {
  const path = "/" + randomBytes(32).toString("hex");
  const csrf = randomBytes(32).toString("hex");
  let origin,
    used = false;
  const decision = Promise.withResolvers();
  const server = createServer({ maxHeaderSize: 4096 }, async (req, res) => {
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    );
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Connection", "close");
    const fail = () => res.writeHead(403).end("请求无效，请返回 WorkBuddy。");
    if (!origin || "http://" + req.headers.host !== origin || req.url !== path || used)
      return fail();
    if (req.method === "GET") {
      res.end(`<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Kiwi · 认领原应用</title><style>body{max-width:32rem;margin:8vh auto;padding:1.5rem;font:17px/1.7 system-ui;color:#163829}small{color:#456354}h1{font-size:1.5rem}section{background:#eff7f2;padding:1rem;border-radius:12px;overflow-wrap:anywhere}button{cursor:pointer;font:inherit;border:0;border-radius:9px;padding:.6rem 1rem;margin:.4rem}button[value=yes]{background:#07583d;color:white}</style>
<small>Kiwi · WorkBuddy 原生托管</small><h1>认领原应用并发布商家名片</h1>
<section><strong>${escape(target.storeName)}</strong><br>${escape(target.origin)}<br>${escape(target.description)}</section>
<p>请核对原应用和公开资料。确认后将绑定当前商家账号并公开名片，保留现有商品，不新建应用，不上架商品，不产生费用。</p>
<p>同意 Kiwi 网关代管本店分享码，用于转发询价，并按需向已登录且正在关注本店的采购方分发，可随时撤销。</p>
<form method="post"><input type="hidden" name="csrf" value="${csrf}"><button name="decision" value="no">取消</button><button name="decision" value="yes">确认认领并发布名片</button></form></html>`);
      return;
    }
    if (
      req.method !== "POST" ||
      req.headers.origin !== origin ||
      req.headers["content-type"] !== "application/x-www-form-urlencoded" ||
      !/^[1-9]\d{0,2}$/.test(req.headers["content-length"] ?? "")
    )
      return fail();
    let body = "";
    try {
      for await (const part of req) body += part;
    } catch {
      return fail();
    }
    const yes = body === "csrf=" + csrf + "&decision=yes";
    if (used || signal.aborted || (!yes && body !== "csrf=" + csrf + "&decision=no")) return fail();
    used = true;
    res.end(yes ? "已收到确认，请返回 WorkBuddy 查看绑定结果。" : "已取消，未提交认领。");
    res.once("finish", () => decision.resolve(yes));
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening", { signal });
    origin = "http://127.0.0.1:" + server.address().port;
    const abort = () => decision.resolve(false);
    signal.addEventListener("abort", abort, { once: true });
    try {
      signal.throwIfAborted();
      return await Promise.race([
        decision.promise,
        Promise.resolve()
          .then(() => openBrowser(origin + path))
          .then(() => decision.promise),
      ]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
