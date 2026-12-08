#!/usr/bin/env bash
# Fail when a commit in <base>..<head> of the git repo in the current folder has a Co-Authored-By: line, in any
# letter case, and name each such commit. The workflow .github/workflows/commit-trailers.yml runs it.
# Usage: scripts/check-coauthor.sh <base> [head, default HEAD]
set -euo pipefail
[ $# -ge 1 ] && [ $# -le 2 ] || { echo "usage: scripts/check-coauthor.sh <base> [head]"; exit 2; }
commits="$(git rev-list "$1..${2:-HEAD}")"
fails=0
for c in $commits; do
  if git log -1 --format=%B "$c" | grep -i '^co-authored-by:' >/dev/null; then
    echo "FAIL: commit $(git log -1 --format='%H (%s)' "$c") has a Co-Authored-By trailer"
    fails=$((fails + 1))
  fi
done
[ "$fails" = 0 ] || { echo "$fails commit(s) with a Co-Authored-By trailer: reword them without it"; exit 1; }
echo "ok: no Co-Authored-By trailer in $(wc -w <<<"$commits") commit(s)"
