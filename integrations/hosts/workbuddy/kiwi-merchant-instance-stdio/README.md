# Kiwi 商家实例 stdio 适配器（WorkBuddy 构建候选）

状态：**本地候选，未提交 WorkBuddy、未做平台实测**。只读；不经过 kiwi-hk 共享网关。

## 使用

```bash
# 1. 商家本人在受控页面绑定唯一实例并完成 OAuth PKCE
kiwi-workbuddy-adapter setup
# 打开输出的 127.0.0.1 地址，输入实例 HTTPS /mcp 与分享凭据

# 2. 查看绑定/授权状态（不显示 token/sharecode）
kiwi-workbuddy-adapter status

# 3. WorkBuddy 配置本机 stdio（见 mcp.json）
kiwi-workbuddy-adapter serve
```

`setup` 只监听本机随机端口；分享凭据仅进入本机加密 token store（0600，密钥文件 0600），用于门禁请求和续期，不进入模型/stdout/日志。OAuth discovery/register/token 都带 `X-Share-Code`；浏览器授权 URL 仅按需带 `sharecode` query。默认只申请 `merchant:read`；只有实例声明支持且商家本人勾选时才申请 `merchant:owner`。

## 边界

- 只访问 `setup` 时绑定的固定实例；工具不接受 URL/merchant_id 参数。
- 只读工具：连接状态、运营报告、磋商列表/详情、只读对话；不提供写工具。
- `serve` 未绑定/未授权时退出 2，不会回退到共享网关或任意 URL。
- token 过期用 refresh token + 已加密的分享凭据续期；`logout` 尝试撤销本次 access+refresh 并清除本地存储，不撤旧授权。状态写入有数据目录级跨进程锁：锁内读取最新绑定/token、判断过期、执行一次有界 refresh 并保存；浏览器授权等待不持锁；崩溃遗留锁 fail-closed，不按 TTL 删除。
- 需 WorkBuddy 平台确认 stdio 包分发、命令解析和工具清单刷新；当前只是构建候选。

## 运营分析师 v0.1.3 的周报入口

本机适配器候选 v0.1.1 增加 `kiwi-workbuddy-adapter insights-week [--refresh]`。
WorkBuddy 会话 shell 提供 `CODEBUDDY_SESSION_ID`；命令不接受会话、商家或令牌参数。
没有宿主会话标识时，每次重新取数。同一会话、同一绑定与有效授权代次沿用原周报直至商家明确刷新或进入下一 UTC 自然周，保留原 `generated_at`。
会话快照在现有适配器私有目录加密保存。命中时通过实际实例的作用域工具列表再次检查周报权限。每次最多清理 128 条其他会话的过期记录，本周仍有效的记录保留。
旧版命令行仍可让专家逐次获取周报。商家端继续用既有固定实例和授权。

从 Kiwi 源码执行 `node integrations/hosts/workbuddy/kiwi-merchant-instance-stdio/package-candidate.mjs --out-dir /path/to/output` 可构建离线 npm 包。
推荐将 TGZ 安装到专用工具目录，避免桌面登录 shell 重置 PATH。执行
`npm install --prefix "$HOME/.kiwi/workbuddy-tools" --offline --no-audit --no-fund /path/to/harrylabsj-kiwi-workbuddy-adapter-candidate-0.1.1.tgz`。
开发者也可将经过验证的专家插件目录用作安装前缀。随包技能先识别插件目录内独立安装的配套命令，
再识别用户的专用工具目录，最后尝试 PATH 中的常规适配器。技能只定位可执行文件。
适配器沿用自己的既有固定商家授权，运行需要 Node.js 22.19 或更新版本。
