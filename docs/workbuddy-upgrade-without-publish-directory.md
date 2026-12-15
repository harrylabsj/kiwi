# 升级不依赖原发布目录：设计与开发计划

状态：设计评审稿（2026-12-15）
关联文档：[后台升级协议](workbuddy-device-authority.md)、[受管运行时升级操作说明](../integrations/hosts/workbuddy/kiwi-merchant-buddy/experts/kiwi-onboarding-advisor-0.2.2/skills/kiwi-cloud-deploy/references/managed-runtime-upgrades.md)、[商家退役与交接记录](workbuddy-merchant-retirement.md)

## 1. 背景与问题

当前「原发布渠道维护」流程要求升级时具备：原发布目录、平台绑定标记 `.wbapp_<appId>.genie`、本机原配置 `cloud.config.json` 与 `pilot/merchant.yaml`、本地升级账本 `.kiwi-upgrades/`。这些文件位于发布当时的会话目录内，而会话目录会被归档、移动或丢失，新会话也无法读取旧会话目录。实际故障表现为：助手在新会话中无法核对原应用 ID、当前运行版本和程序摘要，也拿不到需要本人确认的升级入口，转而翻找旧会话目录后停止。

云端受管升级（managed-upgrade）已具备"员工电脑无需原发布目录、平台绑定文件或打包工具"的能力，但它目前不是默认路径，且未接入受管协议的存量实例仍只能走依赖原目录的平台渠道。

## 2. 目标与非目标

目标：

1. 原发布目录（含 `.wbapp_<appId>.genie`、本地备份、`.kiwi-upgrades/`）丢失、归档、换机后，仍能安全升级原应用。
2. 身份元信息不从旧目录复制；仅凭账号名、appId 或空目录不得接管（既有安全底线保留）。
3. 保留全部硬规则：不伪造回执、防降级、本人确认、身份与数据保留须实证。

非目标：

- 不改变 WorkBuddy 平台自身的应用复用与绑定语义；平台绑定只能由平台创建或恢复。
- 不绕过平台原生确认、费用弹窗或店主在工作台的本人确认。
- 不处理不兼容存储迁移；涉及数据迁移的版本仍走单独维护流程。

## 3. 核心原则：权威数据存放在三处，本地目录只作临时载体

| 信息 | 权威来源 | 本地目录角色 |
|---|---|---|
| appId、origin、更新权限 | WorkBuddy 平台应用管理记录（当前账号与组织） | 无 |
| 商家身份、当前运行版本、`cloud.config.json`、`pilot/merchant.yaml` | 云端实例持久状态（`<data_dir>`） | 无 |
| 安装回执、`deployment_ref`、程序摘要交叉核对 | Catalog（签名安装回执派生，只读） | 无 |
| 目标制品、SHA-512、`tree.aggregate` | 本次 `stage`/`verify` 从官方 npm 锁定 | 每次新建，用完可弃 |
| 升级操作记录 | 云实例 `<data_dir>/managed-upgrade/` + 平台发布记录 | 本地仅存脱敏投影，丢失不影响 |

关键口径调整：配置的权威副本**在云端实例**，不在任何本地目录。现有流程"本机 `cloud.config.json` 和 `pilot/merchant.yaml` 必须是该商家的原文件"改为"从运行实例导出或核验这两份配置"。

分工边界：Catalog 负责"找到店"（名片 → origin）与只读交叉核对；云实例负责"当前运行状态 + 配置 + 受管升级"；平台负责"appId、更新权限、原生发布确认"。三者都不依赖旧会话目录。

## 4. 路径 A：云端受管升级（默认路径，零本地目录）

适用于已接入 managed-upgrade 协议的实例。**服务端能力已具备**（`src/cloud/managed-upgrade/`、`src/http/merchant-management/managed-upgrade.ts`），本设计将其提升为默认路径并补齐发现入口。

流程：

1. **发现**：任意新会话中，经 Catalog 名片找到商家 origin，或从平台应用管理进入原应用域名。不需要任何本地文件。
2. **核验**：店主在已登录工作台确认身份；服务端核对本次 WorkBuddy 账号与首次开通绑定账号一致（现有 OAuth 绑定机制）。
3. **锁定制品**：服务端从官方 registry 锁定版本、校验 SHA-512、Sigstore 签名与来源提交；以工作台读取的当前运行版本做防降级，不以 Catalog 名片快照为准。
4. **本人确认**：工作台展示原域名、当前版本 → 目标版本、程序摘要，店主本人点击确认。
5. **实例内替换**：候选在同一业务端口启动并自检，配置与数据目录原地保留；失败时用上一份可核验程序恢复。全程不存在"发布目录"。
6. **对账**：从原工作台读 Runtime、`/livez`、`/readyz`（identity/storage/products）、SKU 与账本抽查；操作记录写入实例持久状态。

## 5. 路径 B：平台渠道升级（兜底路径，目录可再生）

用于未接入受管协议的存量实例，或必须走 WorkBuddy 原生发布的场景。核心改动：**把"原发布目录"替换为"平台重新绑定的全新空目录"，配置从实例导出而非从旧目录复制**。

1. **身份与权限**：从当前账号的平台应用管理记录取 appId、origin、更新权限；用 Catalog 签名安装回执交叉核对，一致才继续，不一致停止。
2. **绑定恢复**：经平台官方恢复入口（设置 → 数据管理 → 应用），由**平台**在全新空目录重新创建 `.wbapp_<appId>.genie` 绑定。目录是新的，绑定是平台给的，旧目录是否存在完全无关。禁止手工复制或伪造绑定标记。
3. **配置恢复（新增能力，见 6.1）**：店主在工作台执行「导出部署配置」，取得经本人确认的 `cloud.config.json` 与 `pilot/merchant.yaml` 副本，放入新绑定工作区；导出动作记审计。若平台渠道仅替换程序文件且由平台保留线上配置，则用实例 `readyz` identity 与 Catalog 回执核验一致性，无需落盘。
4. **制品与执行**：`stage`/`verify` 锁定制品 → `upgrade-in-place` 在新绑定工作区 prepare → 平台原生确认（本人点击）→ 同一应用更新。回执必须出现目标 appId 且指向已存在应用，否则停止（硬规则 12 保留）。
5. **对账**：同路径 A 第 6 步，另核对平台发布记录中 appId、origin、发布修订与本次操作的对应关系。
6. **一次性接入受管协议**：借本次升级安装支持 managed-upgrade 的正式版本并完成 OAuth 账号绑定（沿用现有 provision 流程）。此后该店永久只走路径 A。

## 6. 新增能力

### 6.1 工作台「导出部署配置」

- 位置：商家工作台「服务状态」新增操作，店主本人确认后从实例持久状态导出 `cloud.config.json` 与 `pilot/merchant.yaml`。
- 导出文件只含部署配置，不含 `managed-upgrade/workbuddy-oauth.json`、一次性口令、配对码或任何凭据；导出动作写审计。
- 导出配置带独立 SHA-256 摘要，供 `recover-source` / `upgrade-in-place` 校验复制结果。

### 6.2 路径 B 脚本对"新绑定工作区"的支持

- `discover-target.mjs`：接受"平台新绑定的空目录 + 导出配置"作为合法目标来源，核验 appId、origin 与导出配置摘要；保持拒绝工作区外路径与域名不符。
- `recover-source.mjs`：恢复来源从"本机私有备份"扩展为"工作台导出配置 + 摘要"，其余原子替换、非空保护语义不变。
- `upgrade-in-place.mjs`：配置来源校验从"本机原文件"改为"导出配置 + 摘要 + 实例 identity 核对"。

### 6.3 Catalog 只读交叉核对工具化

- 在会话可用的 Catalog 状态查询中提供签名安装回执的只读投影（app_id、origin、部署编号、程序摘要、`deployment_ref`），供路径 B 第 1 步核对；该值不授予任何权限。
- 名片仅用于发现 origin；当前运行版本一律以实例为准。

### 6.4 技能与文档改造

- `kiwi-cloud-deploy` SKILL.md：「升级已有商家」默认路径 A，路径 B 标注兜底；路径 B 第 4 步改为"导出配置 + 摘要核验"；新增常见错误"在旧会话目录里找 appId/绑定/升级记录"，明确应转向平台应用管理 + Catalog + 工作台。
- 明确 `.kiwi-upgrades/` 只是本地操作投影，权威记录以云实例与平台发布记录为准。
- `references/fallback-prompt.md` 同步"换机/目录丢失"指引。

## 7. 安全边界（有意保留）

- 平台绑定已丢失且实例无受管入口时，仅凭账号名、appId 或空目录不得接管，返回平台官方恢复流程。
- 配置导出、升级确认、平台发布确认均由店主本人操作；绑定码、OAuth 回调、Cookie、客户端密钥不进对话、日志或发布目录。
- 导出配置不是授权凭证；持有导出文件不能替代平台更新权限与工作台身份核验。
- 防降级以工作台读取的当前运行版本为准。

## 8. 开发计划

### M1 技能与文档先行（无新代码，立即可做）——已完成（2026-12-15）

- 已按 6.4 修改活跃开发源 `experts/kiwi-onboarding-advisor-0.2.2/skills/kiwi-cloud-deploy/`（技能版本 0.3.9 → **0.4.0**）的 SKILL.md 与 fallback-prompt.md：受管升级为默认路径、平台渠道标注兜底、身份元信息禁止取自旧会话目录、`.kiwi-upgrades/` 标注为本机投影、常见错误新增第 14 条。
- `skills/kiwi-cloud-deploy/VERSION-LINE.md` 已登记 0.2.2 为当前活跃开发源（0.4.0）。
- 回归钉：`tests/workbuddy-managed-upgrade-default.test.ts`（7 项）；连同 `workbuddy-cloud-deploy-guide`、`workbuddy-onboarding-advisor-first-publish`、`portfolio-release-index` 共 22 项测试通过，eslint 通过。
- 剩余验收（需真实会话）：新会话、无原目录时助手直接进入路径 A 或给出路径 B 平台恢复指引；本次为文档与测试口径，未做真实助手行为验收。

### M2 工作台配置导出（6.1）——已完成（2026-12-15）

- 涉及：`src/http/merchant-management/`（新端点与页面操作、审计）、`src/cloud/config.ts`（配置读取与脱敏边界）。
- 测试：新增导出端点用例（本人确认、凭据字段不出现、摘要一致、审计落记录），沿用现有 merchant-management 测试布局。
- 验收：店主导出两份配置且摘要可复核；导出不包含 `managed-upgrade/` 下任何凭据。
- 实施：`src/http/merchant-management/config-export.ts`（`POST /merchant/api/v1/deployment-config/export`，直接管理员 + 同源 CSRF + 写保护 + 会话复核；防御性内联凭据拒绝；`sha256:` 前缀逐文件与组合摘要；审计只含摘要）。面板与客户端脚本在 `owner-controls.ts`、挂载在 `page.ts` 服务状态页，`bootstrap.ts` 接线并写审计日志。`tests/deployment-config-export.test.ts` 9 项通过，受管页面与 HTTP 回归 33 项通过。

### M3 路径 B 新绑定工作区支持（6.2）——已完成（2026-12-15）

- 涉及：技能脚本 `discover-target.mjs`、`recover-source.mjs`、`upgrade-in-place.mjs`（源码随专家包维护，注意同步 `~/.workbuddy/skills/kiwi-cloud-deploy` 为安装产物，改动应落在源仓库）。
- 测试：新绑定空目录 + 导出配置的完整升级 dry-run；摘要篡改、域名不符、非空目录分别拒绝。
- 验收：在"原发布目录已删除"的隔离演练中完成路径 B 升级，回执 appId 指向原应用。
- 实施：`recover-source.mjs restore-export`（导出格式 `kiwi-deployment-config-export/1`，逐文件与组合摘要、origin 身份、空目录与原子恢复）；`upgrade-in-place.mjs prepare --adopted-config`（无本机旧程序的接管模式，`local_program=absent`，线上版本仍来自工作台）；`resolve-upgrade-target.mjs` 指引同步。`existing-app-upgrade.test.mjs` 新增接管场景，全套 41 项通过；发布清单登记 0.4.0 候选并同步共享技能引用；SKILL.md 增补 restore-export 与接管用法。

### M4 Catalog 只读交叉核对（6.3）——已完成（2026-12-15）

- 涉及：`src/cloud/catalog-client.ts` 只读投影、Catalog 侧安装回执查询（`kiwi-catalog` 仓库）。
- 验收：路径 B 第 1 步能用工具完成 appId/origin/程序摘要交叉核对；回执缺失或与平台记录不符时停止。
- 实施：Catalog `opening_center._view` 在已发布且原绑定有效时返回 `installation` 只读投影（app_id、runtime_origin、deployment_id、generation、service_epoch、artifact_digest），任一校验失败即不出现；`catalog-client.ts` 新增 `readStoreOpeningInstallation`（cookie-only owner channel，字段严格校验，不授予权限）。kiwi-catalog 11 项 + 80 项回归通过，kiwi `cloud-catalog-client.test.ts` 31 项通过；两端文档口径已更新。

### M5 存量实例一次性接入受管协议——已完成（2026-12-15）

- 沿用现有 `provision` 与 `--managed-upgrades` 初装流程，形成"路径 B 升级 → 设置 `KIWI_CLOUD_MANAGED_UPGRADES=1` → OAuth 绑定"的接管清单。
- 演练：`scripts/verify-store-journey.mjs` 增加"原目录丢失 → 路径 B 接管 → 后续路径 A 升级"场景参数。
- 验收：接管后第二次升级全程无任何本地发布目录参与。
- 实施：`references/managed-runtime-upgrades.md` 新增「原发布目录丢失时的一次性接管（0.4.0）」七步清单；`verify-store-journey.mjs` 新增 `--lost-publish-directory`（要求 `--managed-failover`），经 `scripts/fixtures/lost-publish-directory.mjs` 完成导出配置恢复、`--adopted-config` 接管与 `claim-publish`，再把恢复目录交给 `verifyManagedStore` 完成后续受管升级并核对原店业务。
- 演练结果（2026-12-15）：`--managed-failover --lost-publish-directory` 端到端 PASS——接管 0.12.48 → 0.12.49（真实开发构建），后续受管升级 9.1.1、损坏候选回滚、原店商品与回执保留均通过，第二次升级无任何本地发布目录参与。

### 整体端到端验收

三种场景各跑一次完整升级（隔离环境、模拟平台）：原发布目录删除、目录归档不可读、换一台无源目录电脑。均要求：同一 appId 与 origin、`readyz` identity/storage 保留、SKU 与账本无损、操作记录可在工作台查回。

验收现状（2026-12-15）：
- 原发布目录删除：`existing-app-upgrade.test.mjs` 接管场景（41 项套件）+ `--lost-publish-directory` 端到端演练覆盖，通过。
- 换一台无源目录电脑：`cloud-managed-upgrade-flow.test.ts`「从隔离 B 升级同一商家」与上述演练的受管阶段覆盖，通过。
- 目录归档不可读：与删除场景同属"本地目录不可用"，由同一接管链路覆盖；真实平台绑定恢复（设置 → 数据管理 → 应用）与真实 WorkBuddy 数据源核验仍未做，沿用第 9 节待办，不在本次宣称范围内。

## 9. 风险与未决项

1. 平台"换本地目录会新建应用"的历史实测约束仍在：路径 B 必须以平台恢复绑定为前提，平台无法恢复绑定时停止，不试发布。
2. 真实 WorkBuddy 数据源（账号全量清单、实时管理权、部署编号）尚未接通，M4 的交叉核对在真实平台的有效性需单独验收（沿用 merchant-retirement 记录的待办）。
3. 配置导出涉及敏感部署信息，导出界面与文件交付方式需按"秘密只由商家本人处理"设计评审。
4. 受管升级要求宿主具备持久卷、私有 OAuth 配置渠道与出站能力；不具备时只能走路径 B，文档需如实说明条件。
