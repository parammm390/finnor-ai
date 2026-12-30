#!/usr/bin/env bash
set -euo pipefail
cd finnor-os
suite=$1
db=finnor_scope3_cert_01
pg=$(docker run -d --rm --tmpfs /var/lib/postgresql/data:rw -e POSTGRES_USER=finnor \
  -e POSTGRES_PASSWORD=finnor -e POSTGRES_DB="$db" -p 127.0.0.1::5432 \
  pgvector/pgvector:pg17@sha256:b513c48566e4777cd3370451400000c78eda6a08131d68f4c31d4a76f27bd8fd \
  -c fsync=off -c synchronous_commit=off -c full_page_writes=off -c track_commit_timestamp=on -c max_connections=240 \
  -c shared_preload_libraries=pg_stat_statements)
trap 'rc=$?; docker stop "$pg" >/dev/null || rc=1; exit "$rc"' EXIT
port=$(docker port "$pg" 5432/tcp | cut -d: -f2)
[[ "$port" =~ ^[0-9]+$ ]]
SECONDS=0
until docker exec "$pg" pg_isready -h 127.0.0.1 -U finnor -d "$db" >/dev/null; do
  (( SECONDS < 30 )) || exit 1
  sleep 0.2
done
export DATABASE_URL="postgres://finnor:finnor@127.0.0.1:$port/$db"
export FINNOR_TEST_MANAGED_EXTENSIONS=omit
npm run db:migrate
case "$suite" in
  p2-postgres-transient) export FINNOR_CHAOS_TEST_CONTEXT=1 ;;
  scope3-compute-load|scope3-compute-plane) export FINNOR_SCOPE3_CERTIFICATION=1 FINNOR_SCOPE3_DISPOSABLE_DB=1 FINNOR_SCOPE3_LOAD_EVIDENCE_FILE="$RUNNER_TEMP/load.json" ;;
  microsoft365-sync-replay) export D01_REPLAY_OUTPUT="$RUNNER_TEMP/replay" D01_REPLAY_REVISION="$GITHUB_SHA" ;;
  outcome-pack-week) export FINNOR_OUTCOME_WEEK_EVIDENCE="$RUNNER_TEMP/week" FINNOR_OUTCOME_WEEK_GATE=1 ;;
  *) exit 2 ;;
esac
node ../scripts/ci/suites.mjs "$suite"
