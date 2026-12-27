#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p results/screens
exec > >(tee results/replay.log) 2>&1
run(){
  printf '+ '; printf '%q ' "$@"; echo
  local rc=0
  "$@" || rc=$?
  echo "exit $rc"
  return "$rc"
}
run date -u '+%Y-%m-%dT%H:%M:%SZ'
run node --version
run sha256sum case.json
run node scripts/build.cjs
run node scripts/check.cjs
bad=0
run node scripts/counterexample.cjs || bad=$?
if [ "$bad" != 1 ];then echo 'Deliberately wrong rule did not fail as expected'; exit 2; fi
echo 'Negative control failed as required.'
if [ "${1:-}" = '--model-only' ]; then echo 'Browser deliberately skipped'; exit 0; fi
run node scripts/browser.cjs
run date -u '+%Y-%m-%dT%H:%M:%SZ'
