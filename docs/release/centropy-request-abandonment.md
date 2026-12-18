# Centropy request abandonment

The signed Company Brain projection and Work read stop request-owned SQL when the caller leaves. The lock-admission follow-up allows a contended read to return its checkout before the caller leaves. The replay checks that an uninterrupted request still returns the verified result and that a lost response replays the original accepted Work.

## Lock-admission follow-up

Work status reconciliation and a Company Brain deal projection can test the relation lock in their existing read-only transactions. The initial attempt rolls back and releases its checkout when the lock is unavailable. The gateway waits 32 ms and retries once under the original deadline, with the same authorization and a fresh owner check. The last browser subscriber can still cancel the shared transport. The fallback keeps the existing native PostgreSQL cancellation and transaction cleanup for any SQL that is already active.

The Company Brain graph reads Work records, plans, actions, effects and receipts through the same ordered limits as full Work detail. Semantic Activity and Work detail still read the history they render.

The follow-up sends the same authorized cases and holds the same relations as the initial replay. Each of five alternating pairs has a first and a repeated abandonment for each operation in the same process. Each process warms both routes with an uninterrupted signed read and verifies the expected Work payload before timing. The trace records whether PostgreSQL was still waiting at departure, whether the initial transaction had already been released, and the total API and PostgreSQL CPU from before the request as well as CPU after departure.

### CPU gate and foreground latency

| Operation and stage | Canonical API CPU | Changed API CPU | API share | Canonical PostgreSQL CPU | Changed PostgreSQL CPU | PostgreSQL share |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Work GET, first | 28.485 ms | 0 measured | 0.000% | 6.740 ms | 0 measured | 0.000% |
| Work GET, repeated | 25.088 ms | 0 measured | 0.000% | 7.131 ms | 0 measured | 0.000% |
| Company Brain POST, first | 393.852 ms | 32.149 ms | 8.163% | 149.294 ms | 0 measured | 0.000% |
| Company Brain POST, repeated | 324.626 ms | 0.051 ms | 0.016% | 141.795 ms | 0 measured | 0.000% |

These are medians of five samples for each stage. Zero denotes the measured median. Individual samples remain in the trace. The repeated-request gate passes both operations. The first Company Brain POST still misses the API CPU gate. The combined first case used 7.527% of canonical API CPU and 0.005% of canonical PostgreSQL CPU. The repeated case used 0.014% of canonical API CPU and 0.005% of canonical PostgreSQL CPU.

All twenty changed snapshots had already settled in the API at departure. The gateway cancelled its scheduled retry, the pool recorded zero busy or queued checkouts, and no idle transaction remained. The process counters still measured the first Company Brain API residual. The gate includes that CPU.

An experimental Company Brain cancel through an existing pool session reached the exact SQL on a disposable database using the application login. Its first sample spent 35.287 ms of API CPU and 2.344 ms of PostgreSQL CPU. The production change keeps the bounded lock wait and the native cancel path.

Foreground Work p99 under four bursts of twelve abandoned reads was **4,601 ms canonical** and **184 ms changed** on the follow-up cut. All 100 foreground reads per cut returned the correct Work.

### Durable Work

The optional objective replay uses the registered objective handler and a real local worker heartbeat. It pauses the disposable worker while observing the accepted job, discards the committed HTTP response, then retries the original request. PostgreSQL and the signed Work GET provide independent readbacks of the original Work, objective revision, absolute deadline and job identity.

## Initial cancellation implementation

## Ownership and transaction behavior

- The [Centropy proxy](../../src/app/api/centropy/%5B...path%5D/route.ts) uses the [operation contract](../../finnor-os/packages/shared-types/src/request-read.ts) to identify caller-owned reads, including Company Brain POSTs. The proxy supplies a correlation ID and a 20-second absolute ceiling. The API clamps the ceiling and honors the incoming disconnect. The existing stream proxy continues to forward the incoming signal.
- The [browser client](../../src/components/centropy/lib/api.ts) shares pending reads within the same signed scope. A subscriber leaving removes only that subscriber. The last departure aborts the shared transport. Token verification and tenant SQL keep the existing access checks.
- The [database boundary](../../finnor-os/packages/db/execution-deadline.ts) stops waiting for a queued checkout, sends PostgreSQL a native cancel for an active statement, and keeps the checkout until cancellation and transaction cleanup settle. Active cancellation uses a separate protocol socket and consumes no additional API pool slot. Work GET still performs needed status reconciliation. Once the fenced write starts, its existing owner finishes it independently.
- Actions keep their own operation lifetime and idempotency key. An unchanged composer resubmission in the same mounted scope reuses the original instruction, thread and captured context. A replay with the original instruction and key resolves the durable result. Request-owned model calls share the read deadline and signal. An attempted call still gets a usage record with unknown usage if the transport cannot attest to it.

## Matched CPU and foreground latency

Five pairs alternated canonical `7378e83fe002e5ff5c220f503a496f83148e6a51` and the cancellation change. Each run used the same eight-core Mac, Node 22.18.0, the real registered proxy and API handlers on local HTTP, and a disposable PostgreSQL database under the `finnor_app` role. Only one cut ran at a time. A Chrome page used a signed fixture token and navigated to another page while PostgreSQL was blocked on the same relation on both cuts. An independent connection held the lock for another 30 ms. This measures abandonment at a known active SQL statement.

The CPU interval starts immediately before browser navigation and ends after the API settles the handler. The process counters include API instrumentation, the API's PostgreSQL sessions, and the postmaster and its reaped children, including the native cancel process. Chrome, the proxy process and the fixture lock-holder are outside the requested API and PostgreSQL denominators. The same synthetic deal linked 12 Work records on both cuts. Uninterrupted reads matched all 12 Work references and the entire ordered payload of 192 Work events against the seeded values.

| Operation | Canonical API CPU | Changed API CPU | Share | Canonical PostgreSQL CPU | Changed PostgreSQL CPU | Share |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Company Brain POST | 340.710 ms | 3.921 ms | 1.15% | 145.881 ms | 2.233 ms | 1.53% |
| Work GET | 28.411 ms | 2.592 ms | 9.12% | 6.891 ms | 1.912 ms | 27.75% |
| Combined | 368.325 ms | 6.299 ms | 1.71% | 152.732 ms | 4.163 ms | 2.73% |

The cells are medians. The combined row sums the two reads within a run before taking the median. At the observed baseline, the combined 1/100 limits are 3.683 ms of API CPU and 1.527 ms of PostgreSQL CPU. The changed medians exceed them by 2.616 ms and 2.636 ms. Durable actions are covered by the correctness checks below and continue to spend CPU on the accepted result.

Foreground Work reads during four bursts of 12 abandoned signed Company Brain requests measured **3,031 ms canonical p99** and **175 ms changed p99**. Each cut returned the correct Work in all 100 foreground reads. The four waves ran on the same fixture as the first CPU pair.

## Correlated browser and database trace

| First changed pair | Correlation ID | PostgreSQL PID and blocked statement | After navigation |
| --- | --- | --- | --- |
| Company Brain POST | `38192341-bb95-455a-bd3a-09db8d52f1ae` | `25638`, `canonical_entity_tenant` | API transport closed at 13.5 ms and the handler settled at 18.9 ms |
| Work GET | `bd41b639-a526-4651-9f8c-06ef96e00bdf` | `25638`, Work status and maximum `work_events.seq` | API transport closed at 5.5 ms and the handler settled at 8.8 ms |

PostgreSQL logged `canceling statement due to user request` for the target PID in all ten changed cases. Each was idle before the fixture released the lock, and no transaction remained open at settlement. The pool recorded zero busy or queued checkouts at completion. All ten canonical statements were still blocked at the 30 ms observation and ran to HTTP 200 after the fixture unlocked the relation. The changed path reused the same physical session across the first two cases.

An additional local PostgreSQL run used certificate-verified TLS. The native cancel stopped a lock-blocked statement and the pool reused the same backend after rollback.

The upstream timeout replay stalled the API before handler entry. The signed projection returned HTTP 504 after about 20 seconds. Changed request `d4ef4ff4-f663-41c1-86f3-56432b6543b0` closed the upstream transport and the API settled with 504 without opening a checkout. The database cancellation evidence above uses browser navigation during active SQL.

## Accepted Work and provider accounting

| Changed case | Original Work | Correlation ID | Independent readback |
| --- | --- | --- | --- |
| Navigation while the model was running | `b28930c2-fdde-4fc5-a4db-d0ee46d80809` | `a093a115-8dfe-4132-9e79-8c14859cdd8f` | Work was already `planning`. The loopback provider reported 12 input and 5 output tokens 13 ms after navigation. PostgreSQL recorded the same usage under the correlation ID. The action committed and replay returned the same Work and reply. |
| Lost HTTP response after commit | `04d9a87d-543e-49ec-bbd4-78ddd0200342` | `deccf610-9e38-4260-bee9-b317167ce4f2` | PostgreSQL already showed `completed` before navigation. Exact replay returned the same Work and reply. |

Each case retained one Work input and issued zero extra model requests on replay. The real Groq SDK used a disposable HTTP endpoint. A separate adapter regression cancelled a request-owned model socket while the provider was holding the response and recorded unknown token usage for the attempt. The browser cases used a conversational Work receipt. The recovery trace covers acceptance, exact replay and metering. Objective-loop deadlines and managed database and provider behavior require an installed-environment replay.

## Repeat the replay

With project dependencies installed, run the same driver from `finnor-os` at each revision. The CPU sampler uses macOS process counters and the driver launches Chrome. Copy the driver and CPU sampler to the canonical checkout and use the same Node binary, hardware and fixed fixture. Run the CPU cuts serially with `ABANDONMENT_TRIALS=1`. Set `ABANDONMENT_WAVES=4` on the first pair and `0` on the remaining pairs. Run the durability and timeout pass on each cut with `ABANDONMENT_CHECKS=1 ABANDONMENT_TRIALS=0 ABANDONMENT_WAVES=0`.

```sh
TSX_TSCONFIG_PATH=../tsconfig.json node --import tsx scripts/centropy/replay-request-abandonment.mts ../test-results/centropy-abandonment/run
```

Each run produces `trace.json` with per-request timestamps, correlation IDs, SQL and backend PID, pool counts, raw PostgreSQL cancellation messages, and the result checks. Store the five pairs as `1-canonical`, `1-candidate` through `5-canonical`, `5-candidate` in one directory. The scorer exits with status 1 when a CPU gate misses.

```sh
node --import tsx scripts/centropy/replay-request-abandonment.mts --score ../test-results/centropy-abandonment/fixed
```

The initial delivery archive includes all ten CPU runs, both timeout and Work replays, the matched summary, the individual foreground timings, the CPU gate output and the local TLS observation. For the follow-up use `ABANDONMENT_TRIALS=2` and score the same directory with trial indices `0` and `1` as the argument after the directory. Set `ABANDONMENT_OBJECTIVE=1` for the local worker and signed objective replay.
