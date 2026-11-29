# Contributing

1. Keep changes focused and update the relevant contract or documentation when behavior changes.
2. Run `npm ci` followed by `npm run verify` before opening a pull request.
3. Never commit credentials, private host details, local filesystem paths, generated databases, or personal contact information.
4. Do not add mutable GitHub Actions references; workflow actions must remain pinned to full commit SHAs.
5. 用完的 `git worktree` 当轮删掉：临时验证放 `/tmp`，长期改代码放 `.worktrees/<branch>`（已忽略），一个 worktree 对应一个 PR。
   每周跑一次 `npm run worktrees:report`，可清理的用 `npm run worktrees:prune`；规则与脚本行为见 [docs/worktree-lifecycle.md](docs/worktree-lifecycle.md)。
