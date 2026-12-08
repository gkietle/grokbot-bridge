#!/usr/bin/env bash
# Tests of scripts/check-coauthor.sh in a scratch git repo. The workflow .github/workflows/commit-trailers.yml runs them.
set -uo pipefail
root="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/../.." && pwd)"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
fails=0
report() { if [ -n "$2" ]; then fails=$((fails + 1)); echo "FAIL $1: $2"; else echo "ok   $1"; fi; }
g() { git -C "$tmp" -c user.name=test -c user.email=test@example.invalid -c commit.gpgsign=false "$@"; }
commit() { g commit -q --allow-empty -m "$1" ${2:+-m "$2"} && g rev-parse HEAD; }
# run <base> <head> sets $out and $rc.
run() { out="$(cd "$tmp" && "$root/scripts/check-coauthor.sh" "$@" 2>&1)"; rc=$?; }

g init -q
base="$(commit base)"
clean="$(commit "clean" "A line that only mentions Co-Authored-By: inside a sentence.")"
run "$base" "$clean"
report "clean range passes" "$([ "$rc" = 0 ] || echo "exit $rc: $out")"
for key in Co-Authored-By co-authored-by CO-AUTHORED-BY; do
  g checkout -q --detach "$clean"
  bad="$(commit "with $key" "$key: Someone <someone@example.invalid>")"
  tip="$(commit "after it")"
  run "$base" "$tip"
  report "$key fails and names the commit" "$([ "$rc" = 1 ] && grep -q "FAIL: commit $bad" <<<"$out" && ! grep -q "$tip" <<<"$out" || echo "exit $rc: $out")"
done
run "$bad" "$tip"
report "a trailer on the base side is not counted" "$([ "$rc" = 0 ] || echo "exit $rc: $out")"
run no-such-ref
report "an unknown base fails" "$([ "$rc" != 0 ] || echo "exit 0: $out")"
[ "$fails" = 0 ]
