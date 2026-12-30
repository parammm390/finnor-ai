#!/usr/bin/env bash
# Write only public, synthetic event traces to stdout. Invoke separately
# from the signed test so the experimental binary needs no database credentials.
set -euo pipefail
source_dir=$(cd "$(dirname "$0")" && pwd)
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
cd "$scratch"
blood --version | grep -F 'blood 0.0.28 ' >&2
blood new evidence >&2
cp "$source_dir/evidence.blood" evidence/main.blood
cd evidence
blood check >&2
blood test >&2
blood run
