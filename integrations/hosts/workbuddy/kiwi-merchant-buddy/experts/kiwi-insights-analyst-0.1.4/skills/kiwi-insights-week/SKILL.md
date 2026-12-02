---
name: kiwi-insights-week
description: 解读当前绑定商家的 UTC 本周经营报告。当用户追问同一周报、询问变化依据或明确要求刷新时使用。
---

# 本商家当周经营报告

用户询问本周报告或追问当周指标时，用宿主的终端工具执行随包读取器。

```sh
node "${CODEBUDDY_SKILL_DIR}/scripts/weekly.mjs"
```

仅当用户明确要求重新读取或实时刷新时，在同一命令尾部加 `--refresh`。读取器由宿主当前会话与已绑定商家确定范围。命令只接受这个可选参数。每次追问都先通过读取器复核当下权限，再引用私有数字。

- `ready` 或 `empty` 时展示本实例来源、`report.window` 的 UTC 含首不含尾区间、`report.generated_at` 和用户所问指标。保留真正测量到的零。比较上期时展示分子、分母和上期窗口。
- `partial` 时只解释有数值的指标，列出 `available=false` 的原因，此结果下次重新读取。`unavailable` 表示当前取数不可用，保留未知。`authorization_required` 时请商家在现有 Kiwi 适配器完成绑定或重新授权，停止引用前次数字。
- 同一会话和商家仍在同一 UTC 统计周、授权与口径一致时，即使隔了一段时间再追问，`read=reused` 仍引用原 `generated_at`。用户明确刷新、跨 UTC 周或切换范围时重新读取。`read=fetched` 或 `read=legacy_direct` 表示本次重新读取。
- `adapter_unavailable` 或宿主不能运行随包脚本时，使用宿主已连接的 `kiwi_merchant_get_operations_report`，传 `{"period":"week"}`，每次通过工具重新核验权限。若两条入口都不可用，可请商家自行提供工作台导出。目录关注量不能作为私有周报数据。
