# Worktree 生命周期

`git worktree` 让同一个仓库的多个分支在不同目录同时检出，排查和并行验证都靠它。它也很容易攒：
2026-11-29 一次盘点发现三个仓库共 51 个 worktree（kiwi 43 个、近 2GB），其中 `/private/tmp` 下
17 个是验证完没删的临时目录，另有 6 条分支带着未合并提交却没有 PR。

## 三条规则

1. **`/tmp` 下的 worktree 是一次性的。** 脚本里用 `mktemp -d` 建、`trap` 清理；手工验证完当轮
   `git worktree remove` 掉。
2. **要改代码的 worktree 放仓库内 `.worktrees/<branch>`。** 该目录已忽略；一个 worktree 只对应
   一个 PR，合并后立刻删除。这样 `git worktree list` 一眼能分清活跃工作和遗留目录。
3. **worktree 不是归档。** 要保留的内容进 PR 或 issue（记下 commit SHA），不要靠目录还在来保存。

## 检查与清理

```sh
bash scripts/prune-worktrees.sh                        # 只报告，不改任何东西
bash scripts/prune-worktrees.sh --apply                # 删除“干净且提交都已在 origin/main”的
bash scripts/prune-worktrees.sh --tmp-only             # 只处理 /tmp 下的临时 worktree
bash scripts/prune-worktrees.sh --check                # 有待清理项时退出码 1（pre-push / 每周定时）
bash scripts/prune-worktrees.sh --repo ../kiwi-catalog # 对同级仓库执行
```

输出每行一个 worktree：`STATUS CLEAN MERGED SCRATCH PATH`。

| 状态 | 含义 | 处理 |
|---|---|---|
| `REMOVE` | 工作区干净（无暂存/未暂存/未跟踪文件），且提交都已在 `origin/main` | `--apply` 删除目录 |
| `PRUNABLE` | 目录已不存在，只剩注册项 | `--apply` 顺带 `git worktree prune` |
| `KEEP`（clean=no） | 还有未提交内容 | 人工判断：整理成 PR，或确认后删目录 |
| `KEEP`（merged=no） | 还有 `origin/main` 里没有的提交 | 先开 PR；确认作废再删 |

脚本**不会**删除主工作区，也不会强删有未提交内容的目录：`git worktree remove` 遇到脏工作区会
失败，脚本把该行标成 `failed (kept)` 后继续处理下一个。

## 节奏

- 每合并一个 PR：删掉它对应的 worktree；
- 每周一次 `--tmp-only --apply`，再跑一次不带参数的 report 看看有没有非 /tmp 的遗留；
- 想在推送前拦一道：pre-push 里跑 `bash scripts/prune-worktrees.sh --tmp-only --check`。

## 与分支清理的分工

- **worktree 是本地状态**，CI 看不到，只能靠本地脚本和习惯；
- **远端分支**由仓库设置（合并即删）和 `.github/workflows/branch-hygiene.yml`（每日巡检）管理；
- 关闭 PR 时同步删分支，别让分支和 worktree 变成“未完成工作的堆放处”。

## 实现备注

- 判脏用 `git diff-index --quiet HEAD --` 加 `git ls-files --others --exclude-standard`，不用
  `git status`：大 worktree 里 `git status` 要扫描整棵树，43 个跑一遍接近十分钟。
- 判“已合并”先看 `merge-base --is-ancestor`，再看 `git cherry origin/main HEAD` 是否还有 `^+`
  提交，覆盖 rebase 合并后原提交不在 main 历史里的情况。
- 脚本开头会 `git fetch --prune`；本地手工造的合成 `refs/remotes/origin/*` 会被清掉，属预期行为。
