#!/usr/bin/env bash
set -euo pipefail

# Use an already installed, pinned PostgreSQL distribution. Trust is limited to a
# fresh loopback-only server in this disposable replay directory.
: "${JOURNEY_PG_BIN:?Set JOURNEY_PG_BIN to the PostgreSQL bin directory}"
: "${JOURNEY_PG_PORT:?Set JOURNEY_PG_PORT to a free loopback port}"
runner_dir="$(mktemp -d)"
: "${WAKE_PG_LOG:?Set WAKE_PG_LOG to an absolute evidence log path}"
trap '"$JOURNEY_PG_BIN/pg_ctl" -D "$runner_dir/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$runner_dir"' EXIT
"$JOURNEY_PG_BIN/initdb" -D "$runner_dir/data" -U postgres -A trust --no-locale --encoding UTF8 >"$runner_dir/init.log"
"$JOURNEY_PG_BIN/pg_ctl" -D "$runner_dir/data" -l "$WAKE_PG_LOG" \
  -o "-h 127.0.0.1 -k '' -p $JOURNEY_PG_PORT -c track_commit_timestamp=on -c log_lock_waits=on -c deadlock_timeout=1ms" -w start >/dev/null
export DATABASE_URL="postgres://postgres@127.0.0.1:$JOURNEY_PG_PORT/postgres"
export FINNOR_TEST_MANAGED_EXTENSIONS=omit AWS_SECRETS_REQUIRED=0
export RATE_LIMIT_PER_MINUTE=100000 RATE_LIMIT_IP_PER_MINUTE=100000 RATE_LIMIT_INTAKE_PER_MINUTE=100000
export NO_PROXY=localhost,127.0.0.1
"$@"
