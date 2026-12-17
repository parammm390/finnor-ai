#!/usr/bin/env bash
# L9. Run only on a disposable runner with no inherited credentials.
# This executes the candidate. The offline verifier is a separate command.
set -euo pipefail
umask 077
out=${1:?new external output directory}
profile=${2:?local or integrated}
control=${3:?clean original finnor-os root}
[[ "$profile" == local || "$profile" == integrated ]]
[[ $(node --version) == v22.22.3 && $(git -C "$control" rev-parse HEAD) == 6a72308aafe7aba7a08cdc62be5830dfaf23c48e ]]
[[ -z $(git status --porcelain) && -z $(git -C "$control" status --porcelain) ]]
root=$(git rev-parse --show-toplevel)
[[ "$PWD" == "$root/finnor-os" ]]
out=$(node -e 'const p=require("node:path");console.log(p.join(require("node:fs").realpathSync(p.dirname(process.argv[1])),p.basename(process.argv[1])))' "$out")
[[ "$out" != "$root" && "$out" != "$root/"* ]]
mkdir "$out"
export NODE_ENV=test AUTH_DEV_BYPASS=0 SECRETS_PROVIDER=env FINNOR_TEST_MANAGED_EXTENSIONS=omit LOG_LEVEL=silent
status=0
run() {
  local name="$1" code=0
  shift
  python3 scripts/v5/independent/meter.py "$out" "$name" "$@" || code=$?
  printf '%s %s\n' "$name" "$code" >>"$out/attempts"
  if ((code)); then status=1; fi
}
modes=(ordinary adverse adverse-100 successor successor-100)
if [[ "$profile" == integrated ]]; then
  modes+=(pre-dispatch-kill post-acceptance-kill late-ack held-contradiction unknown-destination revoked-at-write new-workbook conditional withdrawn post-acceptance-kill-100)
fi
for mode in "${modes[@]}"; do
  mount=()
  if [[ "$mode" == ordinary || "$mode" == conditional ]]; then mount=(--mounted); fi
  if [[ "$mode" == successor ]]; then
    if [[ "$profile" == integrated ]]; then mount=(--mounted-remote); else mount=(--mounted); fi
  fi
  run "$mode.log" node --import=tsx scripts/v5/run-supplier-journey.mjs "$mode" "$out/$mode" "${mount[@]}"
done
run sites.json node --import=tsx scripts/s8/run-site-qualification.mts
run canvas.json node --import=tsx scripts/audits/canvas-cut/readback.mts
run history.json node --import=tsx scripts/v5/independent/check-histories.mts
run upgrade.log env FINNOR_S8_EVIDENCE_DIR="$out/upgrade" FINNOR_S8_ORIGINAL_OS_ROOT="$control" node --import=tsx scripts/s8/run-upgrade-frontier.mts
if [[ "$profile" == integrated ]]; then
  run authority.log node --import=tsx scripts/v5/run-authority-transitions.mts "$out/authority" 100
  run watch.json node --import=tsx scripts/v5/independent/capture-watch.mjs
  export FINNOR_REQUIRE_FIELD=1
fi
run regressions.log env FINNOR_READBACK_BOOK="$out" node --test scripts/v5/independent/*.test.mjs
exit "$status"
