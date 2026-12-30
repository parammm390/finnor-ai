#!/usr/bin/env bash
# Fresh local backing services, synthetic providers, real queue and SQL roles.
# Run from the pinned checkout after both lockfile installs. No cloud targets.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
[[ "$(node -v)" == v22.22.3 && "$(npm -v)" == 10.9.8 ]]
[[ -x node_modules/.bin/vitest && -d ../node_modules/next ]]
destination=${1:?supply a new absolute evidence directory outside Git}
[[ "$destination" == /* && ! -e "$destination" ]]
mkdir -m 700 "$destination"
export TMPDIR="$destination/tmp"
mkdir "$TMPDIR"
export CLOUD_DB_PASSWORD=$(openssl rand -hex 32)
export CLOUD_REDIS_PASSWORD=$(openssl rand -hex 32)
export COMPOSE_PROJECT_NAME="centropy-cloud-$(openssl rand -hex 8)"
export COMPOSE_FILE="$(cd ../infra/aws/centropy-test && pwd)/compose.yaml"
unset AUTH_DEV_BYPASS FINNOR_MISSION_DEVELOPMENT_FACTS FINNOR_P4_PROFILE
unset SENTRY_DSN HEALTHCHECK_PING_URL ADMIN_DATABASE_URL FINNOR_ENVIRONMENT
export SECRETS_PROVIDER=env LOG_LEVEL=silent FINNOR_TEST_MANAGED_EXTENSIONS=omit
export FINNOR_SCOPE3_DISPOSABLE_DB=1
function cloudCompose() {
  env -u DOCKER_HOST -u DOCKER_CONTEXT -u DOCKER_TLS -u DOCKER_TLS_VERIFY -u DOCKER_CERT_PATH \
    docker --host=unix:///var/run/docker.sock compose --project-name "$COMPOSE_PROJECT_NAME" --file "$COMPOSE_FILE" "$@"
}
function teardownCloudFixture() {
  cloudCompose down --volumes --timeout 5 >"$destination/teardown.log" 2>&1 || echo "Inspect scoped stack $COMPOSE_PROJECT_NAME" >&2
}
trap teardownCloudFixture EXIT
cloudCompose up --wait --wait-timeout 120 --detach >"$destination/stack.log" 2>&1
function cloudSql() {
  cloudCompose exec -T postgres psql -X -U finnor -d "$1" -At -v ON_ERROR_STOP=1 "${@:2}"
}
pgHost=$(cloudCompose port postgres 5432)
redisHost=$(cloudCompose port redis 6379)
[[ "$pgHost" == 127.0.0.1:* && "$redisHost" == 127.0.0.1:* ]]
base="postgres://finnor:$CLOUD_DB_PASSWORD@$pgHost/finnor_scope3_cert_c10d"
export DATABASE_URL="$base" REDIS_URL="redis://:$CLOUD_REDIS_PASSWORD@$redisHost"
cloudCompose exec -T -e REDISCLI_AUTH="$CLOUD_REDIS_PASSWORD" redis redis-cli ping | grep -q PONG
cloudSql postgres -c "CREATE DATABASE finnor_scope3_cert_c10d_0"
DATABASE_URL="${base}_0" node --import=tsx scripts/centropy-cloud/upgrade.mts >"$destination/upgrade.log" 2>&1
npm run db:migrate >"$destination/db.log" 2>&1
npm run db:seed >>"$destination/db.log" 2>&1
node --import=tsx scripts/install-vertical-fixture-seam.ts >>"$destination/db.log" 2>&1
npm run setup:langgraph >>"$destination/db.log" 2>&1
cloudSql finnor_scope3_cert_c10d -c "SELECT current_setting('server_version'),current_setting('track_commit_timestamp'),extversion FROM pg_extension WHERE extname='vector'" | tee "$destination/database.txt" | grep -q '|on|'
for db in a b c d; do
  name="finnor_scope3_cert_c10d_$db"
  cloudSql postgres -c "CREATE DATABASE $name WITH TEMPLATE finnor_scope3_cert_c10d" -c "ALTER DATABASE $name SET search_path=finnor_os,public"
done
function cloudCheck() {
  local report=$1
  shift
  node_modules/.bin/vitest run --fileParallelism=false --maxWorkers=1 --reporter=json --outputFile="$destination/$report.json" "$@" >"$destination/$report.log" 2>&1
  node --input-type=module - "$destination/$report.json" <<'JS'
import { readFileSync } from 'node:fs';
const r=JSON.parse(readFileSync(process.argv[2]));
if (!r.success || !r.numPassedTests || r.numPassedTests!==r.numTotalTests || r.numFailedTests || r.numPendingTests || r.numTodoTests)
  throw Error("Failed or incomplete verification");
console.log(process.argv[2].split("/").at(-1),r.numPassedTests,"passed");
JS
}
DATABASE_URL="${base}_a" FINNOR_SCOPE3_CERTIFICATION=1 cloudCheck plane \
  tests/unit/{mission-compute,scope3-compute-contract,compute-backpressure,compute-control-leadership,compute-governor-routing}.test.ts \
  tests/unit/centropy-cloud tests/integration/{scope3-compute-plane,cost-governor}.test.ts
DATABASE_URL="${base}_b" FINNOR_SCOPE3_CERTIFICATION=1 FINNOR_SCOPE3_LOAD_BACKEND=container-postgres \
  FINNOR_SCOPE3_LOAD_EVIDENCE_FILE="$destination/backlog-data.json" cloudCheck backlog tests/integration/scope3-compute-load.test.ts
DATABASE_URL="${base}_c" cloudCheck recovery tests/integration/recovery-{authority,queue,receipts,manifest,snapshot}.test.ts
DATABASE_URL="${base}_d" FINNOR_CLOUD_TRAFFIC_FILE="$destination/mixed-data.json" cloudCheck mixed tests/integration/centropy-cloud/traffic.test.ts
cloudCheck signed tests/integration/centropy-cloud/production.test.ts
