# Decision checks

Run commands from the repository root after both locked installs. These development checks leave the pinned compiler, application dependencies, release gates and worker authority in place.

## Check a project or edit a buffer

Use an isolated npm prefix for the native compiler. Keep it outside the checkout. The application still uses the TypeScript 5 compiler API.

```bash
export DECIDE_TS7="$(mktemp -d)"
npm install --prefix "$DECIDE_TS7" --no-save --package-lock=false --ignore-scripts --no-audit --no-fund typescript@7.1.2
check=finnor-os/scripts/centropy-decide/native-check.mjs
node "$check" web full
node "$check" os full
node "$check" web probe src/components/centropy/lib/business-invalidation.ts src/app/api/auth/session/route.ts
node "$check" os probe finnor-os/packages/orchestration/src/mission-allocation.ts
```

Use `files` instead of `full` to print the compiler inventory. The backend config is built in a temporary directory. It translates the old baseUrl mapping and parses tracked CSS before giving each asset its own side-effect declaration. It enables side-effect import checking. Run the full checker after adding assets. There is no global wildcard declaration for missing files.

The probe tests syntax errors, discarding buffers, and alternating valid and invalid edits. It times 40 file checks per path after two warmups. With two module paths it also changes an export in memory and checks the importing module. Startup is measured separately. Local feedback covers the requested files. Run the full project checks before committing.

For an editor or coding agent, keep `node "$check" web edits` or `node "$check" os edits` alive and send one JSON object per line. Wait for the ready message. Each request contains a complete map of edited file names to their entire text, plus an optional array of additional consumers to check. Paths are absolute or relative to the launching directory.

```json
{"files":{"src/components/centropy/lib/business-invalidation.ts":"export const example: number = 'wrong'"}}
{"files":{}}
```

The first response should include TS2322. The second should clear it. Omitting a previously edited path restores its disk text. Responses include the checked files, diagnostic codes, formatted messages and elapsed milliseconds. Only use existing project sources. The session assumes a stable disk snapshot. Restart after external changes, including dependency, file list and config changes. Do not use a local diagnostic as a release decision.

## Cross-check the portfolio

```bash
cd finnor-os
node_modules/.bin/vitest run tests/unit/centropy-decide tests/unit/mission-allocation.test.ts
node --import=tsx scripts/centropy-decide/compare.mjs
```

The property suite shrinks counterexamples against a powerset oracle and repeats each portfolio in reverse order. The optional second command compiles a Rust reference with overflow checks and samples portfolios using the installed fast-check library. Pass the printed seed as the last argument to replay. Only synthetic bounded inputs are accepted for this comparison. Rust evaluates subsets on integers with precomputed masks. The TypeScript path includes preparation, eligibility, decimal formatting and sensitivity reporting. The kernel and batch times describe different work. No customer data, action or production decision goes through Rust.

## Replay the evidence model

Generate traces in a separate shell without credentials. The pinned Blood compiler uses Clang 16 or newer on Linux. Only the generated event names and expected eligibility cross into the signed test. The model has two live states, six independent ways to invalidate each and a terminal successful read. It visits 129 distinct states including combinations of failures. Each line records a shortest path to a state. This is a bounded model of eligibility.

```bash
traces="$(mktemp)"
bash finnor-os/scripts/centropy-decide/evidence-model.sh > "$traces"
```

Use the absolute trace path in a private disposable test cluster with the repository migrations, seed, vertical fixture, LangGraph, pgvector, commit timestamps and Redis. The fixture changes login roles and worker cutover. Never use a shared cluster. Run from finnor-os with the isolated test environment loaded and the database URL pointing to a fresh database.

```bash
export DECIDE_BLOOD_TRACES="$traces"
export FINNOR_DECIDE_DISPOSABLE_DATABASE="$DATABASE_URL"
node_modules/.bin/vitest run tests/integration/centropy-decide/prospective.test.ts --maxWorkers=1
```

The standard four-arm test releases the original observations after a question is committed. The model checks mutated copies of the signed challenge. Worker timing summaries come from stored assignments and query rows. To **require actual dispatch** repeat against another fresh database with `DECIDE_ASSERT_DISPATCH=1`. The source then withholds its first follow-up until it can match a successful worker receipt on that duty, revision, scope, generation, policy, binding, reservation and time window. A successful fallback cannot satisfy that check. This gate is expected to fail while the controller does not promote the duty.
