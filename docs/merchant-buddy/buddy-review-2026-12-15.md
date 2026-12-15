# Kiwi 商家智能体 · 会话版设计与两项审核整改

2026 年 12 月 15 日　|　会话专家 0.3.95　|　商家技能 0.2.107　|　仅本机验证

## 当前预览和复审条件

应用预览更新至 1.8.4-preview.3。专家套件仍是 0.3.95，经营技能仍是 0.2.107。复用上批已测的 7 个压缩包，Buddy 目录 11 份文件只有 application.json 变化，字段限于预览版本和图标。未更换 Kiwi 或 Catalog 程序。

12 月 15 日在默认 Chrome 的 WorkBuddy 后台只读核对。Buddy 应用 V8 两处图标意见和开通顾问 0.2.4 的部署技能同源意见仍为已驳回。报价助理 0.1.8 已专用发布，独立云端接待部署技能 0.3.9 已专用发布，商家运营连接器 1.3.1 仍在审核。未看到可核实的 kiwi-store 平台资产编号。未操作原店、改动平台或重新提审。

对照 [WorkBuddy 应用设计规范](https://open.workbuddy.cn/docs/buddy-app)，4 个模式和 26 个场景明确使用 16×16 像素、1.2 像素线宽和圆角，调整轮廓断口。48 单位的内部坐标系保留，描边从 3 改为 3.6。修正后 Chrome 按 16 像素和 96 像素分别验证。内联 SVG 与显式跟随页面主题的图片在四种系统和页面组合下逐像素一致。独立图片未收到页面主题且系统与页面相反时，30 个图标都可能与黑白测试背景同色。此条件只在浏览器模拟中复现。WorkBuddy 客户端的实际加载方式仍待核实。

开通顾问和团队的生成阶段已有脚本检查，最终组合之前只复查部分内容。测试副本曾在重新计算归档摘要后接受含旧部署目录的顾问包。现已复用生成阶段的实际 ZIP 核验，逐一比对声明的技能、独立经营命令、核价脚本和两个脚本的清单。重新带入旧技能、替换核价脚本或改写其摘要均被拦截。

下一步先核实提交主体与仓库的关系材料、经营技能的平台关联方式、原应用管理权与当前部署记录，以及云端持久化和独立恢复能力。取得平台编辑授权后，才在原应用回读 30 份替换资源，并在 WorkBuddy 客户端交叉切换系统与应用明暗模式。任一图标不可见或与文字异色时暂停提审。真实托管试点、签名发行和按店切换另需授权，旧入口保留。

## 交付边界

沿用同一个 Buddy 应用及现有五位专家、一个团队。每家店拥有独立的接待服务、数据与授权。Catalog 管账号、店铺发现、开店同意和公开目录，WorkBuddy 提供交互和托管，Runtime 执行店内经营。开店权限与日常经营权限分别核验。保留独立经营入口，按[退役计划](../workbuddy-merchant-retirement.md)逐店验收和回退。

| 入口 | 会话版的处理 | 完成依据 |
| --- | --- | --- |
| 试算一件商品 | 单价、单位、数量、运费只做本机试算 | 不查店、不登录、不发报价 |
| 开店并上架 | 查原店，核对指定表格，必要时交本人授权，按同一申请续办 | 回读商品原行号、上架和买家搜索结果，未知结果不重发 |
| 继续原店 | 「我的店铺」核对接待和权限，收款与微信只打开本人设置入口 | 不在对话中索取凭据，不自动换绑 |
| 查看待办 | 「洽谈」核对审批，「经营 → 订单与计划」处理订单登记和查询 | 询价、人工申报、已核实订单分别展示。经营报告仅看统计 |

四种任务出现在输入框提示和现有场景内。未向原平台结构增加导航字段。会话版维持 4 个模式、26 个场景、105 个模板。商品表只查与发布分开，客服教练仅起草，不获得经营技能。试算、开店、查店和批准都需要各自的实际证据。

## 应用 V8 的图标

[应用管理](https://open.workbuddy.cn/buddy-app/all)的基础信息和配置给出同一意见，工作模式和场景胶囊要用黑白线性图标，夜间与文字同色。12 月 12 日留档的 30 个资源都使用固定绿色。导出转换保留原平台 URL，只改源图会继续加载旧图。

- [生成器](../../integrations/hosts/workbuddy/kiwi-merchant-buddy/platform/build-platform-pack.mjs)统一使用 currentColor、无填充。内联时继承文字颜色，独立 SVG 文档使用根节点深色媒体规则。只改 4 个模式和 26 个场景图标，保留头像和品牌。
- [图标核验](../../integrations/hosts/workbuddy/kiwi-merchant-buddy/platform/review-icons.mjs)在写入平台文件前核对 30 个位置、文件名和实物。保留 V8 原快照和 URL 供比对。普通本地预览不用平台权限，正式导出若含 V8 地址、重复、丢失、错位、未知来源或内容差异则停止。
- WorkBuddy 编辑页要求上传尺寸至少 48×48。页面显示尺寸为 16×16。运行 `node integrations/hosts/workbuddy/kiwi-merchant-buddy/platform/review-icons.mjs --write-upload-icons <新目录>` 生成 30 个 48×48 文件，沿用同一坐标、图形、描边和主题规则。原预览中的 16×16 文件仅供显示。将文件按原文件名替换到原应用并重新导出。将导出引用的 30 个公开 SVG 原样另存到同一目录，文件名保留 CDN URL 末段的 UUID.svg。转换命令新增 `--icon-dir` 指向此目录。比较时仅忽略文件首尾空白。离线校验不会自行访问 CDN，也不验证文件的下载来源。平台改变 CDN 格式或重写 SVG 时须先核对差异。
- 用 Chrome 和实际客户端分别检查两种主题。浏览器内联通过不能保证平台外链的主题传递、样式清洗或渲染。平台确认前不标为审核通过。

## 开通顾问 0.2.4 的同源问题

[专家管理](https://open.workbuddy.cn/expert/all)于 12 月 14 日 22:11 反馈，内嵌部署技能与 harrylabsj/kiwi 高度相似。历史清单的 shared_skills 在打包时复制源文件。12 月 12 日留存的顾问包、独立部署技能 0.3.9 和 [Kiwi 源码 dbda1743](https://github.com/harrylabsj/kiwi/tree/dbda1743fab8a13f3807d4994711da0869f78853/integrations/hosts/workbuddy/kiwi-merchant-buddy/experts/kiwi-onboarding-advisor-0.2.2/skills/kiwi-cloud-deploy) 三处相对路径及 37 个文件的 SHA-256 全部一致。此证据说明项目来源，不能单独证明提交主体权属或平台已收件内容。

- 旧顾问版本已在资产清单标为 HOLD，保留其来源，不再产出该驳回包。单独发布的部署技能保留。0.3.95 沿用会话版的宿主分工，顾问只带 kiwi-store 和 kiwi-quote-check，团队另带客服准备。部署由受信宿主执行，宿主不可用时停在原申请，不回退到旧脚本。
- [打包器](../../integrations/hosts/workbuddy/kiwi-merchant-buddy/platform/package-chat-experts.mjs)核对顾问和团队的实际 ZIP、技能清单和两个脚本的内容，写入脚本摘要。排除旧部署目录和额外执行脚本。保留开源项目链接及许可说明。其他同源组件仍须如实说明，不通过混淆或变换文件名规避审核。
- 复审前备齐提交主体与仓库关系材料，核实专家和团队技能的正式关联方式。当前会话候选不依赖未经验证的跨技能脚本调用。不会因专家包通过离线校验而认定平台已接受。

## 组合交付

[组合包构建与核验](../portfolio-release-management.md)使用独立的配置预览版本 1.8.4-preview.3。原配置 1.8.3 仅为转换源。组合目录含 11 个文件，配置、专家和商家技能分别记录版本，附带技能的专家和开店团队都使用与独立技能一致的命令。平台导入仍须另行核实当前原应用、图标、技能和专家关联。

## 可重复的本机验证

在 Kiwi 仓库根目录运行。构建只写本地，输出目录必须是新的。最终导入文件只在取得原应用新导出、核实的 kiwi-store 资产编号和图标回读文件后生成。历史 platform-pack.zip 仅供格式回归，不能作为会话版直接导入。

```sh
npm run build
npm run verify:workbuddy-platform
npm run verify:workbuddy-assets
node_modules/.bin/vitest run tests/workbuddy-platform-pack.test.ts tests/workbuddy-export-config.test.ts tests/workbuddy-export-diff.test.ts tests/workbuddy-cloud-deploy-preflight.test.ts
node integrations/hosts/workbuddy/kiwi-merchant-buddy/platform/package-chat-experts.mjs /private/tmp/kiwi-preview-0.3.95
```
