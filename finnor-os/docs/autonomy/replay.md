# Reproduce the operating month

Run only on two empty disposable PostgreSQL instances or databases in an isolated test cluster. The harness sets a local test login on the cluster, creates synthetic owners and adopts the authoritative queue epoch. Never use a shared team database, a production account or a live credential. Keep evidence outside Git. The fixture makes no external provider calls.

## What the clock means

The fixed calendar releases two mandates per day for 30 days across three tenants. Day zero is the measured start. One day takes eight wall-clock seconds by default. Another six simulated days and 2.5 real seconds allow the last deadlines to pass. Input times and the scheduler's idempotency buckets are accelerated. Leases, queue claims, authorization, source transactions and the final timestamp checks use the real clocks. The test explicitly calls the product scheduler at half-day intervals. This does not establish the wake behavior of an unattended scheduler. A separate native-clock test below checks that.

The 1,020 underlying obligations belong to 60 Work items. Each has 17 distinct underlying obligations created through private-equity domain owners. Half are seller requests. Half are dependencies between milestones and closing items. They share real processors. Each Work starts in approval mode with no action allowance. Separate synthetic reviewers make the scheduled source changes. The 960 source clearances are exogenous inputs and earn no credit for FINNOR.

The proposal adapter uses the fixed scope, type and an assigned sentinel resource. It proposes a wait, reread and checks. It cannot see the future delivery calendar, supply a result or override the plan compiler. Its sentinel is normally the last disclosed item. On partial disclosure another blocker remains. This is a structured orchestration test with a favorable planner and two known task families. General model discovery and real counterparty initiative are unmeasured.

Each ten-case block contains five ordinary, one repeated-delivery, one withheld, one late, one partial and one revoked case. A sponsor loses access independently of the employee maintaining the source. Both consumers stop during day 13, while source changes and scheduler deliveries continue. New consumers start on day 14. This is a clean restart. Process kill tests run separately.

## Matched revisions

| Study | Existing revision | Candidate revision | Scope |
| --- | --- | --- | --- |
| Main and first fixes | `bfb1dc42ac00f6c2f2dab5774f50c9ef23b3bbee` | `f714286fd625e8398e670b9c1acd2fc7f3e80a22` | Distinct proof and parent deadline scheduling, before the final database cutoff. |
| Integrated implementation | `34bb71fa7f6dfe7938cc24e5502ba00fc7d35fe1` | `7f7666bf47a9f81f65ee18e3ae7dd51d84a13fef` | The broader #398 mission and workforce implementation, then the five focused changes including the final cutoff. The next migration number on this base is 0244. |

The integrated candidate is a measurement branch. Review its dependencies separately before considering integration. Never apply both deadline migration variants to a single database. These revisions were evaluated locally with Node 22.22.3 and PostgreSQL 16.16. The local migration setting omits managed extensions. The branches `codex/month-measured` and `codex/integrated-replay` preserve the candidate revisions.

## Run

Use the repository's local database setup with two empty databases. Install the pinned dependencies in each checkout at the root and in `finnor-os`. Keep the original replay checkout in `REPLAY`. Set `BEFORE` and `AFTER` to the absolute roots of checkouts pinned to a row of the table. Set `BEFORE_DB` and `AFTER_DB` to their disposable loopback administrator URLs and `RESULTS` to an empty output directory. Use fresh databases for every rerun.

```sh
set -eu
export NODE_ENV=test SECRETS_PROVIDER=env FINNOR_TEST_MANAGED_EXTENSIONS=omit LOG_LEVEL=silent
unset ADMIN_DATABASE_URL
TEST=tests/integration/outcome-pack-month.test.ts
for ROOT in "$BEFORE" "$AFTER"; do
  cp "$REPLAY/finnor-os/$TEST" "$ROOT/finnor-os/$TEST"
done
(cd "$BEFORE/finnor-os" && DATABASE_URL="$BEFORE_DB" npm run db:migrate)
(cd "$AFTER/finnor-os" && DATABASE_URL="$AFTER_DB" npm run db:migrate)
mkdir -p "$RESULTS/before" "$RESULTS/after"
export FINNOR_MONTH_DAY_MS=8000
export FINNOR_MONTH_START_MS=$(node -p 'Date.now()+150000')
(cd "$BEFORE/finnor-os" && DATABASE_URL="$BEFORE_DB" FINNOR_MONTH_EVIDENCE="$RESULTS/before" \
  npx vitest run "$TEST") >"$RESULTS/before.log" 2>&1 &
b=$!
(cd "$AFTER/finnor-os" && DATABASE_URL="$AFTER_DB" FINNOR_MONTH_EVIDENCE="$RESULTS/after" \
  FINNOR_MONTH_GATE=1 npx vitest run "$TEST") >"$RESULTS/after.log" 2>&1 &
a=$!
before_status=0
after_status=0
wait "$b" || before_status=$?
wait "$a" || after_status=$?
echo "Baseline exit $before_status and candidate exit $after_status"
node "$REPLAY/finnor-os/scripts/due-scheduler/compare-month.mjs" \
  "$RESULTS/before" "$RESULTS/after" "$RESULTS/comparison.json"
test "$before_status" = 0 && test "$after_status" = 0
```

The initial barrier coordinates two processes. Provision enough setup time for both. The report records the actual skew and input timing slip. Run both participants on identical resources, preferably dedicated machines. A six-Work smoke run can use `FINNOR_MONTH_PROBE=1`. The comparison rejects smoke files. The full comparison writes its ledger even when the candidate fails and returns a nonzero status in that case. Missing evidence files are failures.

## Inspect a completed run, including a failed one

After collecting the month files, run these checks separately. The first command needs both directories and at least one verified case. It checks the ordinary comparison and then challenges it with 12 inconsistent copies, including a missing restart, a concealed effect request, a larger action budget, a repeated wake and stale proof. It never changes the originals. Use the standalone comparison to review a run with no successful cases.

```sh
cd "$REPLAY/finnor-os"
node scripts/due-scheduler/challenge-month.mjs "$RESULTS/before" "$RESULTS/after"
for arm in before after; do
  case "$arm" in before) db="$BEFORE_DB" ;; after) db="$AFTER_DB" ;; esac
  dir="$RESULTS/$arm"
  resume=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1])).inputs.find(i=>i.stage==="worker restart").ended' "$dir/month.json")
  psql "$db" -XAtq -v ON_ERROR_STOP=1 -v resume_ms="$resume" \
    -f scripts/due-scheduler/inspect-month-deliveries.sql > "$dir/deliveries.json"
done
```

The read-only SQL joins the exact tenant, Work and objective. It separates job acceptance to delivery start from execution time. Earlier attempts, deferred execution and queue contention can contribute to the first interval. The final job time describes when a job was admitted. The first post-restart claim can concern any objective. Neither metric establishes that a particular business obligation recovered.

## Independent scoring

Every ordinary and repeated-delivery case stays in the denominator, even if the reader malfunctions or the queue never dispatches it. There must be 36 eligible mandates. The observer checks each original owner row, actor state, latest source timestamp and deadline, reads the current deal as the independent reviewer and joins the actual query execution named by the success verification. It requires the current input, exact tenant and deal, correct intent, empty result, verified loop and pack, completed Work and zero outstanding waits or actions. The query execution's nullable input column alone cannot establish this link. A completion at or after the exclusive cutoff, or one without authorization, receives no credit. The scorer cross-checks 254 scheduled inputs and the per-Work counters against their totals. The comparison independently derives case eligibility and rescores exported observations. It cannot detect tampering by a privileged database administrator.

A closed failed case counts as a failure. An active case after cutoff counts separately. A clean ledger containing only failures cannot pass. Successful cases' p95 wait excludes misses. The sum of observed eligible waiting time counts unfinished cases through their deadline. A process CPU sample includes the harness and omits PostgreSQL. Estimated reservations are not bills. Provider costs, active employee minutes, interventions, comprehension time and the avoidable idle ratio stay unknown without instruments to observe them.

## Faults, desktop and source inventory

From `finnor-os` on the corresponding candidate, use the following checks with a separate disposable database. The real-time option starts the actual scheduler, kills its private PostgreSQL listener, observes reconnection and lets a pending approval expire. The process-kill seed selects provider checkpoints and runs two competing recovery sweeps.

```sh
FINNOR_DEADLINE_SOAK=1 node --import=tsx scripts/due-scheduler/check-boundaries.mts "$RESULTS/deadlines.json"
FINNOR_MONTH_CRASH_SEED=28886b12-0003-4df2-ac7d-8f4d738b4bd8 \
  npx vitest run tests/integration/scope2-crash-matrix.test.ts -t 'randomly interrupted'
npx vitest run tests/integration/scope2-crash-matrix.test.ts tests/integration/recovery-authority.test.ts \
  -t '^(?!.*executes one real SIGKILL transaction probe)'
npx vitest run tests/integration/external-effect-observation.test.ts
npx vitest run tests/integration/pe-objective-world-scope.test.ts \
  -t 'delivers the (sourcing-crash-unknown|sourcing-crash-absent|sourcing-crash-present|sourcing-zero-actions|acquisition-expired|diligence-incompatible) source-revision|rechecks current authority'
npx vitest run tests/integration/employee-desk.test.ts tests/integration/employee-work-visibility.test.ts --testTimeout=90000
npx vitest run tests/unit/objective-success-contract.test.ts tests/unit/scope1-orchestration-kernel.test.ts tests/unit/phase6-plan-progress.test.ts
node scripts/due-scheduler/inventory.mjs bfb1dc42ac00f6c2f2dab5774f50c9ef23b3bbee "$RESULTS/owners.csv"
```

The optional random-cut extension and inventory are in the replay branch. The scheduler, recovery, desk and frontier tests belong to their corresponding implementation branches. See [the signed employee study](../../../docs/centropy/employee-task-study/README.md) for the loopback desktop and mobile sign-in flow. Never publish browser traces, tokens, credential references or raw operator logs.
