#!/usr/bin/env bash
# Separate lockfiles and node_modules trees. npm's content-addressed cache
# can be shared. Always reap both installs, including when the first fails.
set -euo pipefail
cd "$(dirname "$0")/../.."
npm ci --no-audit --no-fund &
root_pid=$!
npm ci --prefix finnor-os --no-audit --no-fund &
backend_pid=$!
root_status=0
backend_status=0
wait "$root_pid" || root_status=$?
wait "$backend_pid" || backend_status=$?
if (( root_status || backend_status )); then
  printf 'Locked installs failed (root=%d, backend=%d)\n' "$root_status" "$backend_status" >&2
  exit 1
fi
