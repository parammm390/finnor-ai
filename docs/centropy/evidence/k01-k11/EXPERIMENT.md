# K01–K11 controlled replay protocol

The requested target is 100× more independently verified, correct, on-time end
results per minute with unchanged resources, original deadlines, interactive p95
and tenant fairness. This experiment measures a defined local subset. It must
not be presented as production qualification when the original contracts are
missing.

## Frozen identity

- Repository: `parammm390/finnor-ai`, whose README identifies Centropy as FINNOR's
  Private Equity infrastructure.
- Baseline commit: `dca4921324fe138b5f44bdf81a7ac208d624aef4`.
- Manifest SHA-256: `05c015fa9fa38c7acf0d1c8c3e9e564821dd6e6e2ac05b8524d8fca74a2a801a`.
- Schedule SHA-256: `a44d4bc2a2e2e04bc4af8bc59e03ffeb3719847c62a608a9fb755c9a9f295cdd`.
- Each run records hashes of the executed queue, governor, actual handlers,
  capability repository, native engine and replay source. The comparison checks
  identical manifests, schedules and harness hashes.

No comparable measured arrival trace was recovered. The explicitly authorized
fallback mix is frozen at every load point. No existing repository definition
of K01–K11 was recovered; that label names this workstream, not an invented claim
that eleven pre-existing certification cases passed.

| Offered items/sec | Arrival duration | Offers | Reads | Actions | Digests | Capabilities |
|---:|---:|---:|---:|---:|---:|---:|
| 0.5 | 60 s | 30 | 12 | 9 | 6 | 3 |
| 2 | 60 s | 120 | 48 | 36 | 24 | 12 |
| 8 | 60 s | 480 | 192 | 144 | 96 | 48 |
| 32 | 60 s | 1,920 | 768 | 576 | 384 | 192 |
| 128 | 60 s | 7,680 | 3,072 | 2,304 | 1,536 | 768 |
| **Total per revision** | **300 s of arrivals** | **10,230** | **4,092** | **3,069** | **2,046** | **1,023** |

Offers follow their precomputed clock independently of prior responses,
verification or worker completion. Driver lateness remains part of latency and
is recorded. Each load point targets the same quota-window phase, with actual
phase recorded. The boundary gate requires no active canonical jobs or tracked
HTTP client promises from the preceding point. It does not independently prove
that an API owner whose client disconnected has stopped. Setup, alignment and
drain are reported separately.

## Actual work and independent expectations

The executable definitions are in
`finnor-os/scripts/benchmarks/k01-k11/contract.mts` and the adjacent README.
Reads use real signed private-thread routes. Actions are explicit signed
rejections of distinct pending actions, verified by durable state, actor, reason
and one audit. Digests execute the real learning handler for distinct original
tenant obligations, each with independently specified five failed and five
completed actions. Capabilities execute actual native DuckDB against immutable
CSV bytes; the oracle requires exact rows, columns, sources, principal, engine
version, query digest and independently recomputed result digest.

The signed transport uses the repository's disposable HMAC-verifying Supabase
fixture with `AUTH_DEV_BYPASS=0`, actual route owners and RLS. It does not include
production Supabase latency or the full browser/Next.js proxy transport. No
provider response or business handler result is fabricated.

The signed fixture constructs a new Request without propagating the incoming
client's abort signal. Client waiting and scoring obey the offered deadline;
production server-side cancellation propagation is not qualified by this fixture.

The first heavy and small capability offers arrive at 0 ms and 10 ms. Their
original slots are vacated to preserve the exact mix. The report checks actual
overlap between a waiting small tenant and the heavy handler, plus service and
tails for every tenant group at every point.

## Fixed local limits and their scope

| Resource | Both measured revisions |
|---|---|
| Node | 22.22.3 |
| Workers | Two processes: BACKGROUND with 2 slots; HEAVY with 1 slot |
| API and verifier | One harness process hosting the signed routes and observer |
| CPU affinity | CPUs 0 and 1, inherited by descendants |
| Node V8 old space | 512 MiB per Node process |
| PostgreSQL | 18.4, `max_connections=40` |
| PostgreSQL memory settings | `shared_buffers=128 MiB`, `work_mem=4 MiB`, `maintenance_work_mem=64 MiB` |
| PostgreSQL parallel settings | 8 worker processes, 8 parallel workers, 2 workers per gather; same CPU affinity |
| Observed application pool configuration | max 10 per observed pool; pool-instance count is unverified |
| Observer connection | One dedicated admin client, included in PostgreSQL's cap |
| Native analytics | DuckDB 1.4.5, one engine thread, 128 MB DuckDB limit |
| Idle queue poll | Original 2,000 ms |
| API admission limits | Original 120/minute per IP and tenant; 20 capability admissions/minute per tenant |
| Remote model/provider calls | None in this local mix; external quotas unexercised |

CPU affinity is not evidence of an original production CPU quota. V8 old-space
limits are not an aggregate physical memory ceiling; no such ceiling was
available. Sampled process-family RSS sums double-count shared pages and may miss
short-lived processes. The resource receipt's pool topology is the intended
configuration, not a measured count of distinct pool objects. The enforced
PostgreSQL cap and actual observed pool maxima remain independently recorded.

## Deadlines, scoring and reconciliation

Read and write scoring ceilings retain the current proxy's 20 s and 60 s values.
Capability scoring uses the current 60 s request timeout anchored to the original
offer. The capability owner's separate admission-anchored deadline is recorded
and never extends the scoring deadline. Digests use a **proposed local 60 s
deadline** because no original digest business deadline was recovered. No
original numerical interactive p95 budget was recovered.

Only independent expected-result verification before the offered deadline is
`correct_on_time`. Correct results verified later are `late`. Other final
categories are `incorrect`, `expired`, `rejected` and `unfinished`. A successful
HTTP admission or a worker's completion log is insufficient. Every logical offer
has exactly one final ledger row; retries never create extra offers.

Two goodput views are retained: cohort successes divided by the original arrival
duration, and successes verified inside the arrival window. Results verified
during drain, elapsed time through censoring, backlog growth and misses remain
visible. Cohort throughput alone does not prove stable sustainable capacity.

## Trace interpretation

Raw probes record client pool waits, SQL round trips, transactions, actual
claim/handler/verification timestamps, class queue ages, handler wall time,
process CPU and memory, and PostgreSQL wait samples. SQL categories are heuristic;
for example a completion UPDATE with a running-state predicate can match the
`queue.claim.update` category. Actual claim transactions are distinguished using
their trace context and job identity, not that category alone.

SQL elapsed time is not exclusive server CPU or exact lock-held time. Wait
samples are instantaneous observations, not an exhaustive duration trace.
Handler CPU windows are shared and may overlap; only disjoint process intervals
can be summed. The frozen native workload does not exercise compute-governor
permits or model time. Those measurements are unqualified, not fictitious zeros
for a provider workload.

The existing Scope-3 100,001-row load test uses no-op handlers and only four
claims. Its plan timings are diagnostic evidence, not this workload's completion
curve. Functional test databases are separate from the performance envelope.
