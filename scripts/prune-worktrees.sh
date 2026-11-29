#!/usr/bin/env bash
# Worktree hygiene. Reports every worktree of this repository and, with
# --apply, removes the ones that are safe to drop: working tree clean (no
# staged, unstaged or untracked files) and all commits already in origin/main.
# The primary worktree and any worktree with uncommitted work are never touched.
#
#   bash scripts/prune-worktrees.sh                 # report only (default)
#   bash scripts/prune-worktrees.sh --apply         # remove safe worktrees
#   bash scripts/prune-worktrees.sh --tmp-only      # only /tmp scratch worktrees
#   bash scripts/prune-worktrees.sh --check         # exit 1 when cleanup is due
#   bash scripts/prune-worktrees.sh --repo <dir>    # target a sibling checkout
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
APPLY=0
CHECK=0
TMP_ONLY=0

usage() {
  sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'
}

while [ $# -gt 0 ]; do
  case "$1" in
    --apply) APPLY=1 ;;
    --check) CHECK=1 ;;
    --tmp-only) TMP_ONLY=1 ;;
    --repo) shift; REPO="${1:?--repo needs a directory}" ;;
    -h|--help) usage; exit 0 ;;
    *) echo "prune-worktrees: unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done

cd "$REPO"
git rev-parse --git-dir >/dev/null 2>&1 || { echo "prune-worktrees: not a git repository: $REPO" >&2; exit 2; }

git fetch --prune --quiet origin 2>/dev/null || true
BASE="origin/main"
if ! git rev-parse --verify --quiet "$BASE" >/dev/null; then
  echo "prune-worktrees: origin/main not found in $REPO" >&2
  exit 2
fi

primary="$(git worktree list --porcelain | awk '/^worktree /{print substr($0, 10); exit}')"

is_scratch() {
  case "$1" in
    /tmp/*|/private/tmp/*|/var/folders/*) return 0 ;;
    *) return 1 ;;
  esac
}

# 0 = clean; 1 = staged/unstaged/untracked files present
is_clean() {
  local path="$1"
  if ! git -C "$path" diff-index --quiet HEAD -- 2>/dev/null; then return 1; fi
  if [ -n "$(git -C "$path" ls-files --others --exclude-standard 2>/dev/null | head -1)" ]; then return 1; fi
  return 0
}

# 0 = every commit is already in origin/main
is_merged() {
  local path="$1"
  git -C "$path" merge-base --is-ancestor HEAD "$BASE" 2>/dev/null && return 0
  [ "$(git -C "$path" cherry "$BASE" HEAD 2>/dev/null | grep -c '^+')" = "0" ]
}

printf '%-10s %-7s %-7s %-8s %s\n' STATUS CLEAN MERGED SCRATCH PATH
removable=0
dirty_kept=0
unmerged_kept=0

while IFS=$'\t' read -r path head branch; do
  [ -z "$path" ] && continue
  [ "$path" = "$primary" ] && continue
  branch="${branch#refs/heads/}"
  if [ -z "$branch" ]; then
    branch="detached $(printf '%s' "$head" | cut -c1-7)"
  fi

  scratch=no
  if is_scratch "$path"; then scratch=yes; fi

  if [ ! -d "$path" ]; then
    printf '%-10s %-7s %-7s %-8s %s\n' PRUNABLE - - "$scratch" "$path"
    removable=$((removable + 1))
    continue
  fi
  if [ "$TMP_ONLY" = "1" ] && [ "$scratch" = "no" ]; then
    continue
  fi

  clean=no
  if is_clean "$path"; then clean=yes; fi
  merged=no
  if is_merged "$path"; then merged=yes; fi

  if [ "$clean" = "yes" ] && [ "$merged" = "yes" ]; then
    printf '%-10s %-7s %-7s %-8s %s\n' REMOVE "$clean" "$merged" "$scratch" "$path ($branch)"
    removable=$((removable + 1))
    if [ "$APPLY" = "1" ]; then
      if git worktree remove "$path" 2>/dev/null; then
        echo "  removed: $path"
      else
        echo "  failed (kept): $path" >&2
      fi
    fi
  elif [ "$clean" = "no" ]; then
    printf '%-10s %-7s %-7s %-8s %s\n' KEEP "$clean" "$merged" "$scratch" "$path ($branch)"
    dirty_kept=$((dirty_kept + 1))
  else
    printf '%-10s %-7s %-7s %-8s %s\n' KEEP "$clean" "$merged" "$scratch" "$path ($branch)"
    unmerged_kept=$((unmerged_kept + 1))
  fi
done < <(git worktree list --porcelain | awk 'BEGIN{RS=""; FS="\n"} {
  p=""; h=""; b="";
  for (i = 1; i <= NF; i++) {
    if ($i ~ /^worktree /) p = substr($i, 10);
    else if ($i ~ /^HEAD /) h = substr($i, 6);
    else if ($i ~ /^branch /) b = substr($i, 8);
  }
  if (p != "") print p "\t" h "\t" b;
}')

if [ "$APPLY" = "1" ]; then
  git worktree prune
fi

echo
echo "removable=$removable kept-dirty=$dirty_kept kept-unmerged=$unmerged_kept repo=$REPO"

if [ "$removable" -gt 0 ] && [ "$APPLY" = "0" ]; then
  echo "run with --apply to remove them (or --tmp-only for scratch worktrees)"
fi
if [ "$CHECK" = "1" ] && [ "$removable" -gt 0 ]; then
  exit 1
fi
exit 0
