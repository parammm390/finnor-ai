# Signed production route startup measurements

This harness measures the actual compiled Next frontend on a disposable Atlas
fixture. It uses an ordinary password login against a real local Supabase Auth
service, canonical PostgreSQL records, the existing API route handlers, and the
normal frontend proxy and `/me` boundary. It does not intercept browser routes,
invent an authenticated user in JavaScript, or set an auth bypass flag.

Both the frontend and API use their actual `next build` and `next start`
production owners. The API, migrations, and seeds come from one immutable
baseline checkout with locally rooted `@finnor` workspace aliases. A transparent
loopback measurement proxy forwards to that API and is counted separately.
The API runs under the ordinary `finnor_app` database role. These are local
fixture measurements, not deployed-host or live-provider measurements. All
business records are authored disposable Atlas data.

## Files and ownership

- `route-startup-stack.mjs` owns the Auth, PostgreSQL, API, frontend, and browser
  process tree. File jobs allow all loopback services to share one network
  namespace even when the calling executor uses isolated namespaces.
- `route-startup-seed.mts` extends the existing Phase9 Atlas fixture with a real
  signed participant, an Investigation bound to completed Atlas Work, and a
  recorded evidence citation used by the Desk decision brief.
- `route-startup-api-proxy.mjs` forwards unchanged application requests and
  responses to the compiled API on port 3102. Its loopback statistics endpoint on
  port 3101 exposes counters and redacted request metadata. Authorization and
  rate limiting remain entirely with the production API.
- `route-startup-api.mts` is retained for the earlier unscored setup epoch, which
  used source handlers under `tsx`. It is not used by the final production stack.
- `route-startup-measure.mjs` performs the browser journeys, independent canonical
  readbacks, CPU/network/heap observations, full panel checks, accessibility
  audits, and separately identified diagnostics.
- `route-startup-compare.mjs` adapts the file-job inventory to the single tested
  comparison implementation in `compare-route-startup.mjs`.

Use a compatible installed Node version, the repository dependencies, a pinned
real Supabase Auth binary, PostgreSQL, and a pinned Chromium executable. Record
the executable versions and upstream checksums with the evidence. The existing
`scripts/project-z/start-isolated-auth.mjs` owns local Auth and database setup.

## Reproduce

Create separate baseline, candidate, and pinned API checkouts. Install their
dependencies without changing their lockfiles. The baseline and API checkout
must be the same reviewed immutable commit preceding the route split. Verify
that every backend `@finnor` workspace alias and source-custody root resolves
inside that checkout; an external `node_modules` link can otherwise silently
point at another source revision even when installed package versions match.
Build the API through its owning workspace build command and retain the
artifact/source-custody readiness receipt. Start a fresh stack directory; the harness
refuses to replace an existing directory and does not delete previous evidence.

After the canonical API build, create its checked readiness receipt with the
repository helper. Use the full pinned commit and the build ID that was supplied
to that build:

```sh
node scripts/centropy/route-startup-api-artifacts.mjs \
  --root=/absolute/path/to/pinned-api-checkout \
  --commit=<full-baseline-commit> \
  --build-id=<api-build-id> \
  --out=/absolute/path/to/api-build-ready.json \
  --manifest=/absolute/path/to/api-artifact-manifest.json
```

The helper checks local workspace/source-custody ownership, installed versions
against the lockfile, all owning source-stamp checks, emitted handlers, and the
normalized artifact digest. The stack also requires runtime release identity,
unsigned refusal, real signed identity resolution, and a nonsuperuser SQL role
with no RLS bypass; a successful artifact receipt alone does not attest those.

```sh
node scripts/centropy/route-startup-stack.mjs \
  --baseline=/absolute/path/to/baseline \
  --backend=/absolute/path/to/pinned-api-checkout \
  --api-ready=/absolute/path/to/api-build-ready.json \
  --state=/absolute/path/to/new-private-stack \
  --auth-binary=/absolute/path/to/pinned/auth \
  --chrome=/absolute/path/to/pinned/chrome-headless-shell
```

The stack emits `AUTH_READY_FOR_BUILD` with a private JSON environment path.
The API build can finish while the fresh canonical fixture is being seeded;
the stack waits for its successful readiness receipt before serving it.
Use its `SUPABASE_URL` and `SUPABASE_ANON_KEY` as the matching frontend
`NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY` build values.
Both builds need identical values because these are compiled into the frontend.
Keep private environment values out of logs and shell history. Use a small
process-spawn script to read the JSON and pass an environment object directly.

For the existing disposable-local CSP profile, both build and runtime use:

```text
FINNOR_Z1_INSTALLED_DEVELOPMENT=1
FINNOR_ENVIRONMENT=ordinary_disposable
FINNOR_Z1_PROFILE=ordinary_disposable
CENTROPY_ROUTE_CHUNK_PROOF=1
```

The final flag enables production source maps for diagnostic chunk/factory
mapping. Apply it equally to both builds. The timed browser does not download
these source maps, and source-map bytes are reported separately by graph proof.
Build both checkouts before submitting browser jobs. Do not run builds, test
suites, or other CPU-heavy tasks alongside scored measurements.

Create a `job-001-baseline-smoke.json` inside the stack directory:

```json
{
  "arm": "baseline",
  "repetitions": 1,
  "diagnostics": false,
  "qualification": "SMOKE_ONLY_PROTOCOL_ACCEPTANCE"
}
```

The stack starts the selected production frontend and creates a sibling
`job-001-baseline-smoke-evidence` directory. A `.done.json` receipt records its
exit status. `only` can select comma-separated `desk,investigation,world` or the
separate `continuity` suite. Every attempted job, including incomplete setup
runs, remains in the inventory. Define each run's purpose before executing it.

After both builds and the protocol pass smoke checks, freeze and commit the
source, then submit at least three scored pairs with alternating arm order:
baseline/candidate, candidate/baseline, baseline/candidate. A scored plan is:

```json
{
  "arm": "candidate",
  "pair": 1,
  "repetitions": 1,
  "diagnostics": false,
  "qualification": "SCORED"
}
```

Run separate jobs with `qualification: "DIAGNOSTIC"` and
`diagnostics: true` for coverage, sampled CPU profiles, screenshots, and traces.
Set `timed: false` on those jobs to avoid adding unused timed repetitions.
Run a `DIAGNOSTIC` job with `only: "continuity"` on each arm. Diagnostics and
setup are excluded from speedup ratios, while their outcomes remain visible.
Set `secondaryDrafts: true` on both final continuity jobs to include the bounded
mission builder and Settings form continuity checks described below.

```sh
node scripts/centropy/route-startup-compare.mjs \
  --input=/absolute/path/to/private-stack \
  --output=/absolute/path/to/comparison.json \
  --manifest=/absolute/path/to/run-inventory.json \
  --minimum-samples=3
```

The comparator refuses to qualify missing/incomplete scored runs, differing
browser limits or canonical fixtures, differing outputs or accessibility
violations, missing signed continuity, or incomplete phase accounting. Passing
quality checks does not imply a 100× speedup. `--require-target=1` additionally
fails unless every required first-action median uses at most 1/100 of baseline
renderer CPU. Never relabel an unsuccessful scored attempt after seeing its
result. If the protocol must change, retain and explain the old epoch.

Create `stop.json` in the stack directory to stop its owned processes when all
work is finished. The files and measurements remain available.

The maintained Auth fixture launcher stores its signing secret and both
normally signed integration JWTs in a separate mode0600 `signer.private.json`.
It never adds that signing secret to the application's environment file. If an
owned execution process is interrupted, start a new state directory. Explicit
`--reuse-signer=/absolute/path/to/previous/auth/signer.private.json` is accepted
only after validating both JWT signatures, issuer, roles, lifetime, expiry,
private file mode, and matching loopback endpoints. If the signer was not
retained, generate fresh normal keys and rebuild both frontend arms. A public
JWT from a different signer is never reused as an opaque substitute.

## Entry paths and identical verified actions

| Entry | First complete verified action | Follow-up panel |
| --- | --- | --- |
| Signed `/centropy/desk` | Open the recorded Atlas decision brief and verify exact Work/instruction, next actor, and Impact | Open Provenance and verify the recorded source, immutable version, and content hash |
| Direct `/centropy/investigations/<thread>` | Open source diagnostics and wait for both connection state and scoped evidence coverage | Open Causal Replay and verify exact Work, completeness counts, all existing narrative sections, causal edges, tab controls, and replay URL |
| Existing `/centropy/deals/<deal>/overview?threadId=…` | Verify redirect retains exact root/thread, open Relationships, verify canonical object/link counts | Open Provenance and verify canonical source/evidence counts |

Canonical expected values are read independently through the normal frontend
proxy before browser timings. The raw readback remains in
`canonical-outputs.json`. The comparison digest normalizes response clocks and
the World projection owner's per-query belief-view envelope clock and derived
ID/digest fields. Canonical claims, exact claim snapshots and content hashes,
rights revision, nodes, edges, Work, thread, replay, and action outputs remain
part of the digest. Rendered fingerprints normalize clock display text only.

## What is measured

Each timed run uses a fixed 1440×1000 viewport, 1× device scale, English locale,
UTC timezone, reduced motion, 4× CPU throttling, 40 ms latency, 1,250,000 B/s download,
625,000 B/s upload, and a 512 MiB JavaScript heap limit. The executable/browser
version and complete limits are recorded in each report.

A cold case starts a fresh Chromium process/context with empty HTTP and module
caches. Its legitimate session storage comes from the earlier ordinary login;
password entry is outside the timed signed-entry journey. The cold measurement
includes document loading, real `/me` restoration, hydration/startup, route
reads, the action, and complete independent output assertions. Each private
browser request must follow successful current `/me` verification.

The warm case uses the same browser context and HTTP cache. It navigates through
`about:blank` outside the measured interval so old document timers, DOM, and
coverage cannot be counted as the new journey. It then performs the same URL,
auth restoration, actions, and assertions. Browser HTTP caching stays enabled;
there are no `page.route` handlers that silently disable caching.

Reported phases are cumulative `first-action`, incremental `follow-up`, and
cumulative `complete`. The comparator checks the CPU addition exactly. After
the complete action, a bounded network-idle observation records `deferredTail`
and `includingDeferredTail` before accessibility instrumentation. Unfinished,
failed, refused, canceled, preloaded, and speculative requests remain visible.
The idle bound is explicitly recorded and is not a claim that arbitrarily late
background activity can never occur.

The primary CPU metric is CDP `SystemInfo.getProcessInfo` renderer-process CPU,
not elapsed action time. CDP Performance counters record main-thread
TaskDuration, ScriptDuration, LayoutDuration, and RecalcStyleDuration using
`threadTicks` where supported; the selected time domain is recorded. Server
CPU and resident memory are measured separately from Linux process counters
for the frontend, actual production API, measurement proxy, Go Auth service,
Auth transport wrapper, and PostgreSQL. Each group includes its owned root PID and live descendants;
waited-child CPU retains work from helpers that have already exited. Process
membership, CPU tick resolution and individual rows remain in the raw report.
The Auth transport wrapper is the exception: it counts only its own CPU and
RSS, because its Go Auth and PostgreSQL children already have separate groups.
Frontend process counters before login include its startup/readiness work;
separate after-warmup counters expose the excluded login/readback preparation.
The shared compiled API/Auth/database services are already running. These tests do not
claim a freshly deployed complete backend for each cold-browser case.

Every network resource type counts, including HTML, scripts, CSS, fonts, RSC,
API responses, preload, and speculative requests. The report keeps transferred
and decoded response/download bytes, resource initiators and cache flags, navigation/resource
timings, actual hint elements, JS used/total heap, heap growth, and DOM size.
Completed encoded byte counts use CDP's authoritative `loadingFinished` total.
Canceled or unfinished responses retain observed encoded body chunks and the
response's encoded-length metadata; the maximum is reported as an explicit
partial lower bound until a finished total is available. These are download
counts, not upload totals. Preload counts match requests to observed DOM and
response `Link` hints as well as explicit CDP preload evidence; parser initiators
are preserved instead of incorrectly treating them as proof of no preload.
Hydration-ready milestones and trace events are available; the harness does
not mislabel all startup JavaScript as hydration CPU.

The identical axe rules (`wcag2a`, `wcag2aa`, `wcag21aa`) run after the timed
journey and deferred tail. Their own CPU is counted separately. Runtime errors,
horizontal overflow, full-panel output mismatches, and accessibility differences
fail qualification. Existing violations, if any, remain in both the reports and
the comparison instead of being silently ignored.

The canonical API rate limit remains enabled. Before a whole journey, and
between complete continuity steps, the harness may wait for the next rate-limit
window. These admission waits are recorded and happen outside timed user
journeys. It never extends or disables the production limiter.

## Navigation and identity continuity

The separate signed continuity suite applies the same browser CPU/network
limits, records per-step counters, and
uses active trace instrumentation. These functional diagnostics never enter
the scored renderer CPU ratios. It verifies:

- Investigation→World→selected object→Canvas→browser back preserves exact root,
  object and thread URLs, an unsent draft, mode-button focus, and textarea caret.
  On the integrated baseline and candidate, selecting `sonnet` in the existing
  Intelligence model control survives those same route changes; browser back
  also preserves focus on that control. No model call is submitted by this check.
- The native Investigation dialog receives focus, closes on Escape, and restores
  its opener.
- With `secondaryDrafts: true`, an unsent bounded mission retains its objective,
  selected completion check, execution mode and open selection across
  Investigation↔World. An open Settings operating-profile form retains its
  typed employee title, selected form area, exact prepared review and human
  acknowledgement, plus that exact field's focus and caret selection, across
  browser back/forward. No mission or record mutation
  is submitted. A newly populated mission draft is also withdrawn after a
  canonical refusal and stays cleared on an authorized retry.
- Full Replay tabs, recorded moments, representation gaps, and `replayWorkId`
  survive reload; exact document/version draft artifact links reload identically.
- An active dictation instance survives route boundaries, cancellation restores
  its initial draft, and a late callback cannot insert stale text. Only its
  microphone event source is synthetic and explicitly marked; real microphone
  hardware/provider behavior is not claimed.
- Canonical session suspension causes a real 401/403 on an authorized panel
  refresh, removes private panels/composer/draft without document replacement,
  and an authorized retry performs fresh reads.
- A same-session canonical owner→participant role change removes the owner
  shell and its private panels.
- Ordinary provider signout completes, a different real participant signs in
  through the ordinary form, the previous private thread is denied, and the
  old Work and draft do not appear in that participant's workspace.

The owner fixture's original role and status are restored in `finally`, even
when an assertion fails. These mutations are limited to disposable fixture
identities and are never executed against a live account.

The authored Atlas Work contains one completed action and no pending governed
effect. These signed browser runs therefore do not claim to exercise a pending
effect's note or acknowledgement. The separate component scope/remount tests
cover that behavior without manufacturing a live execution or approval.

## Diagnostic artifacts and publication

Runtime errors retain their URL, epoch timestamp, and current action phase
(or most recently completed continuity step). An optional setup job with
`only: "hydration"`, `probeRepetitions: 10`, and a non-`SCORED` qualification
performs a narrow direct Replay reload investigation. It locates React's
hydration-mismatch function in the emitted production JS, pauses only when
that function is reached, records existing and expected host text, and resumes.
Its breakpoint instrumentation, attempts, errors, and sanitized trace are
retained separately and never qualify a timing comparison. It makes no changes
to either production application or its Auth boundary.

Timed jobs use network and counter observers. Separate diagnostic jobs enable
precise JS coverage, a sampled CPU profile, screenshots and Playwright tracing.
Their extra overhead is excluded from scored performance ratios. Coverage is
reset independently at the start of every cold and warm journey. Cumulative
coverage after each action and the deferred tail is available in
`runtime-chunks.json` for compiled module-factory reachability proof.

`executedScriptUrls` proves evaluation of a script/chunk; it does not imply that
every registered module factory executed. The compiled graph tool uses exact
factory offsets plus positive coverage counts for module initialization proof.
Full panel DOM assertions independently prove the complete replay was delivered
and rendered on first use. Sampled `.cpuprofile` files have phase epoch markers
for mapping remaining hot frames to source modules.

Raw traces end in `.private.zip` and must stay private. Public `.trace.zip`
archives sanitize every UTF8 archive member, including extensionless response
resources and nested JSON strings. Passwords, auth headers/cookies, opaque
refresh tokens, known fixture secrets, and generic JWT/Bearer values are
redacted. Local checkout and stack paths are normalized to relative paths in public traces; raw paths remain only in private archives. Exact-secret and JWT scans must pass again before publishing any
evidence bundle. Never publish the private environment, private fixture,
private process logs, Auth database, session storage, or raw trace archives.
The public report stores only a token digest, verified canonical identity,
statuses, authored fixture output, counters, and sanitized artifacts.

## Earlier setup epoch

The initial setup epoch used actual source route handlers under `tsx`. A later
provenance audit found its shared backend workspace aliases pointed at an older
checkout. Those original reports and all incomplete attempts are retained with
their original purposes and claims; the epoch is explicitly retired and cannot
qualify final results. Final scoring uses a newly seeded database, actual
compiled API, locally rooted pinned owners, freshly rebuilt frontend arms, and
one frozen harness. The comparator requires matching nonempty backend artifact
identity, production mode, served release identity and signed/unsigned probes,
as well as matching frontend build, browser version and harness for continuity.
