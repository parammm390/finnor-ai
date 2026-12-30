#!/usr/bin/env bash
# Use a new local directory and a running disposable Employee Desk fixture.
set -euo pipefail
if [ "$#" -ne 3 ]; then
  echo 'Usage: reproduce.sh archive-dir fresh-output-dir fixture-answer-key.json' >&2
  exit 2
fi
export OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 PYTHONDONTWRITEBYTECODE=1
umask 077
archive=$1
out=$2
key=$3
test -f "$key"
mkdir "$out"
here=$(cd "$(dirname "$0")" && pwd)
freeze() { python3 "$here/freeze.py" "$1" "$archive" "$out"; }
fit() { python3 "$here/calibrate.py" "$out" "$@"; }
grade() {
  local lock=$1 mode=$2 seal
  shift 2
  seal=$(python3 -c 'import hashlib,sys,pathlib;print(hashlib.sha256(pathlib.Path(sys.argv[1]).read_bytes()).hexdigest())' "$out/$lock")
  printf 'Recorded %s %s before opening subsequent outcomes\n' "$lock" "$seal"
  freeze "$mode"
  python3 "$here/grade.py" "$out" "$seal" "$@"
}
freeze train
freeze freeze
fit
node --import tsx "$here/replay.mts" "$out" "$key"
grade locked.json grade
for mode in followup parity; do
  freeze "$mode"
  fit "$mode"
  grade "$mode-lock.json" "$mode-grade" "$mode"
done
node "$here/audit.mjs" "$out"
python3 "$here/challenge.py" "$key" "$out/synthetic.json"
for record in audit.json synthetic.json regressions.csv cv.json followup-cv.json parity-cv.json; do
  cmp "$here/results/$record" "$out/$record"
done
printf 'Replicated the scored cohorts, prior model selections, regression ledger and signed stress checks.\n'
