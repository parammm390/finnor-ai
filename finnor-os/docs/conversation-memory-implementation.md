# Conversation memory repair

Baseline: `f80266f8e50356e8537bc3d4a4475a601225fc1e`. Scope: authenticated CENTROPY Investigation chat, the answer and planner consumers, and native Work-input continuity through Objective restart and redirect. Production activation remains a separate qualification.

The [historical audit](conversation-memory-audit-2026-10-29.md) found that ordinary answers dropped the prepared transcript, planner prefix truncation could discard the latest correction, summary fields had no compactor, and Objective iterations did not reload the originating chat. The [research note](conversation-memory-research-2026-10-29.md) motivates preserving originals, incremental state, correction lineage, scoped retrieval and separate reading tests. It does not establish perfect retention or parity with another assistant.

## Implemented flow

```mermaid
flowchart LR
  A[Accepted user message] --> B[Immutable original in private thread]
  B --> C[Accepted sequence and native Work input]
  B --> D[Background compactor]
  D --> E[Server-owned exact citations]
  E --> F[Independent semantic review]
  F --> G[Append-only checkpoint with source digest]
  C --> H[Checkpoint + original tail + scoped source retrieval]
  G --> H
  H --> I[Budgeted answer or planner request]
  C --> J[Fresh Objective worker reload]
  J --> H
```

The DB owns original messages and immutable checkpoints. Publication checks the active owner under a row lock, private thread, contiguous range, original source digest, exact citations and prior-item retention before advancing the summary cursor. A stale publisher cannot overwrite a newer checkpoint. Corrections and user resolutions supersede earlier items explicitly; assistant proposals remain unverified claims.

The compactor seals complete exchanges in bounded batches. It asks the model for short source aliases and attaches exact original text on the server. Long messages use source chunks that preserve Unicode and numeric boundaries. When a short proposed statement adds a numeric literal absent from its cited text, the entire original cited text becomes the statement before semantic review. Relative dates therefore remain relative, with the source timestamp available for later interpretation. Oversized unsupported statements fail without publishing.

The server also preserves every original user source chunk omitted by extraction as a cited context item. Empty extraction therefore cannot erase the batch's user evidence. User-backed context items receive the same mandatory prompt reservation as extracted constraints. Exact duplicate copies of already retained items are ignored; immutable prior items are carried by the server. A mistaken assistant citation can be repaired only to an original user source that contains the complete proposed statement literally. Unsupported assistant claims remain rejected. These controls address observed failures where a fallible summarizer and reviewer both missed a correction.

User and assistant source arrays are separated for extraction. Groq GPT-OSS compaction calls explicitly request low reasoning effort within the existing output/deadline bounds, after a live response exhausted its output allowance before completing the requested JSON. This adapter option applies only to the supported model IDs; other adapters retain their existing behaviour. See the primary [Groq reasoning documentation](https://console.groq.com/docs/reasoning). This does not make model interpretation infallible.

One prompt packer supplies conversation evidence to ordinary answers and both Objective planners. It reserves current instructions, canonical state, active constraints, the newest exchange, output and framing before adding whole historical messages. Capacity comes from supported model identities or an explicit configured declaration. Only configured providers with adequate capacity remain eligible; governance, observability and request deadlines survive that selection. UTF-8 byte counting is a conservative text-token upper bound, not a tokenizer measurement.

Retrieval searches original private messages through the accepted sequence and can expand recall terms with the configured classification model. Expansion failure falls back to lexical retrieval with a degraded diagnostic. This is lexical/model-expanded retrieval. It does not introduce a vector store or make a claim about arbitrary multi-session recall.

The native Work input binds its exact source message. Fresh Objective workers and redirects reload that cut; later chat cannot rewrite accepted context or lend a future contact/action target to an earlier request. Historical claims confer no execution authority. Canonical business reads retain their existing route; requests to finish or share earlier work remain actionable requests.

## Verification and limits

The [failure model](conversation-memory-failure-model.md) preceded implementation. The [verification plan](../scripts/memory/verification-plan.json) names the requirements, finite limits and rerun commands. Drivers use disposable native Postgres, actual API handlers and queue workers. Capturing providers prove delivery and persistence only. Real-model interpretation is evaluated separately.

| Requirement | Decisive evidence | Current status |
| --- | --- | --- |
| Ordinary answers receive previous sources | Actual `/api/actions` model-input capture | Passed |
| 30 user exchanges and replies persist | 60 original messages; all notes reach answer requests | Passed with deterministic transport |
| Repeated compaction retains corrections | At least three checkpoint publications and final corrected source | Passed with deterministic transport and recorded live-model replay |
| Reload and private isolation | Actual thread GET, other-owner/tenant rejection, checkpoint scope | API passed; mounted browser reload unverified |
| Concurrent requests exclude future turns | Actual accepted cuts and captured prompts | Passed |
| Restart/retry preserves memory | Physical worker SIGKILL before publication and before acknowledgement | Passed |
| Objective restart and redirect retain their cut | Fresh native queue worker, canonical and compatibility paths | Passed |
| Revocation fences publication | Lock real principal row, revoke, observe refusal | Passed |
| Model budget is explicit | 32k whole-request bound, undersized fallback excluded, unknown/overflow refused | Passed |
| Long messages preserve exact provenance | 19,538-byte exchange, number spanning naive chunk boundary, checkpoint readback | Passed |
| Relative dates and invented numbers stay source-backed | Published source wording and original timestamp, injected 99 absent | Passed with deterministic transport |
| Empty extraction cannot drop original user evidence | Empty producer result, native checkpoint readback, both original sources in a budgeted request | Passed with native checkpoint and model-input readback |
| Reading, corrections, paraphrase, unknowns, dates and financial synthesis | Real-model 30-exchange scenario and strict final JSON oracles | All five live checks passed on the recorded source cuts; prior failures retained |
| Existing behaviour and release metadata remain valid | 29 existing tests, typecheck, API build, registry/domain checks | Passed on recorded cuts; API build passed; final pure TypeScript source guards also typechecked |
| Production activation | Protected main release, migration and API/worker parity | Not performed |

Raw local evidence lives in ignored `memory-evidence/`; it includes prompts, source hashes, results, worker PIDs, checkpoint lineage and rerun instructions. Do not publish credentials, browser authentication state or production environment files. The committed [evidence index](conversation-memory-evidence.json) records raw artifact hashes, source cuts and qualification limits.

The live scenario includes 30 user exchanges, an early 30-day term corrected to 45, USD rather than EUR, exact artifact identity, multiple financial inputs, a topic detour, unknown churn, unverified email status and a relative deadline. Failed runs are retained. Resume mode restores exact recorded source IDs, sequences, text, timestamps and checked checkpoint state into a fresh disposable scope. Its lineage explicitly separates restored real exchanges from new ones; it does not restore or qualify old Work bindings.

## Operation and activation

Apply `postx_y6_conversation_memory.sql` through the native migration owner before activating API and BACKGROUND worker code. The new partial unique index requires no duplicate user source rows for one Work input; production compatibility must inspect existing data before release. No production migration or deployment was performed from this repair session.

Defaults retain eight exact messages and schedule compaction at an 18,000-byte conservative text-token upper bound. `FINNOR_MEMORY_EXACT_TAIL_MESSAGES` and `FINNOR_MEMORY_COMPACTION_TRIGGER_TOKENS` configure those bounds. `FINNOR_LLM_CONTEXT_WINDOWS` declares exact model identity capacities; known ceilings can only be reduced. Missing capacity fails explicitly.

Production release remains governed by `.github/workflows/production-release.yml`, canonical topology, protected secrets, exact-commit certifications and `production-mutation-guard.mjs`. Local AWS credentials were expired and the available local DB URLs did not match the canonical production DB host; no alternate target was used. Vercel readback confirms the baseline still serves production. Browser control was disabled in Work settings during final mounted verification, so no mounted reload success is claimed.

The first PR CI run found two release blockers. The production contract, supplier canary and existing release-policy assertion now advance with the new repository migration head. The existing `@hono/node-server` override advances from 2.0.11 to 2.1.3 for [GHSA-rmxm-3fg6-px4f](https://github.com/advisories/GHSA-rmxm-3fg6-px4f); its lockfile changes only the package version, URL and integrity. Local release-truth validation, 81 release checks, 8 CI-process E2E checks and the patched adapter import passed. These are source changes for the next certified release, not a production activation.

This repair does not qualify financial business truth, external action execution, provider availability in every deployment, unlimited conversation length, perfect semantic completeness or ChatGPT/Claude parity. It makes retained source evidence available and checks the named behaviours against a finite recorded corpus.

The successful live replay used the recorded 30 real API/model exchanges across restarts and quota-driven provider fallback. The first 29 replies used 120B and the final reply and reading checks used 20B. Three checkpoint states span sequences 1–12, 13–24 and 25–36. The final reading returned 45 days, USD, 12%, 1,200,000 revenue, 360-day basis, 60% gross margin, 20% EBITDA margin, the exact artifact ID and 150,000 working capital; unknown churn remained null and email verification false. Paraphrase recall and the original UTC-relative deadline passed. The final stronger mandatory reservation of user-backed context has an additional native 32k E2E proof; the evidence index retains the distinct source cuts.

## Work commitments and reviewed organizational memory

The native Work input and intake order preserve the original text, accepting employee, time and business root. Redirects select a new decision. They leave the original commitment intact. A handoff loads the receiving employee's Work access and excludes the originating employee's thread.

Use the existing authenticated Work endpoint. Responses use private, no-store caching.

| Request | Purpose |
| --- | --- |
| `GET /api/works/{id}?view=mission` | Read the active input ID, commitment, live obligations and relevant current evidence. |
| `GET /api/works/{id}?view=mission&decision=Why%20did%20you%20stop%20recommending%20this%3F` | Retrieve rationale and compare the last two distinct, still readable decisions. |
| `GET /api/works/{id}?view=mission&asKnownAt={ISO-instant}` | Reconstruct the authorized knowledge cut. Use a returned `decidedAt` timestamp and URL-encode the offset. |
| `POST /api/works/{id}?view=mission` | Supply `operation` equal to `remember`, the current `workInputId`, a stable UUID `recordId`, and a strict [note](../packages/memory/src/mission.ts). |
| `GET /api/works/{id}?view=mission-review` | Inspect pending source-pinned lessons on a Work the reviewer may read. |
| `POST /api/works/{id}?view=mission` | Supply `operation` equal to `promote`, `workInputId` and `recordId` after independent artifact review. |

Each recording requires an authenticated employee who created the active input, current Work and source grants, a resolved business root and record authority. The server stamps knowledge time. A correction references its predecessor and the exact replacement versions. It cannot silently extend an unresolved deadline. Supersession history stays in the audit tables. The source owner can call `invalidateMissionSourceTx` in its write transaction. Changing a default current document head does this automatically.

A lesson requires an independently verified native completion proof, a different authorized reviewer, that person's current approval of each source version and an explicit promotion under `workforce:promote_learning`. A checked identity read can support a matching procedure. It cannot establish a monetary result. Only a promoted lesson can cross Works, and only at the same business root. The service never copies a private conversation into a proposed lesson. Authors and reviewers are responsible for the text they explicitly share.

The [mission reader](../packages/orchestration/src/mission-memory.ts) rechecks the source head, checksum, review, grants and proof before building the decision. `plannerMission` returns a request-local value and a freshness check. `learnableMissionIncidents` exposes classifications and flags to the learning consumer. These projections grant no execution authority. The broader PE world query retains its existing prohibition on a tenant-wide scan by a principal with any query denial.

### Economic basis

A planning obligation can identify one of its sources as `basisVersionId`. The [reader](../packages/private-equity/src/mission-basis.ts) accepts an independently approved XLSX workbook up to 256 KiB with a visible `Operations` sheet, literal `Field` and `Value` columns and at most 80 rows. `Original input` and `Business root` must equal the accepted IDs. The reader recognizes `Currency`, `Cash floor minor`, `Spending limit minor` and explicit next-fiscal-year boundaries. Ledger references resolve only to additional authorized, approved versions pinned on the same obligation. The reader ignores prose and rejects ambiguous keys and formulas. A ledger reference identifies evidence for inspection. It provides no finding of incremental profit.

The rolling period starts at acceptance and uses UTC calendar months with end-of-month clamping. A fiscal year requires its own calendar. A worker deadline is an execution limit. No financial result is measured from the development clock. The profit verification requirement remains open when independent attribution is unavailable.

### Revisiting an allocation

The Work reader applies knowledge time, effective time, expiry, supersession and human promotion at the requested instant. Effective time defaults to decision time. Current employee, reviewer, source and Work rights still apply. A corrected source is eligible for a prior cut only when the old bytes verify and the retirement is recorded after that cut. Withdrawal of source approval blocks use. The live planner never consumes an earlier plan or point-in-time response.

An unresolved obligation can bind a reviewed order sheet by `demandVersionId`. Use the same two-column Operations format and include that exact source in `sources`. The independent, reviewed backup quote has its own default head. Both sheets must name the original input, business root, currency and capacity ID. The [field reader](../packages/private-equity/src/mission-basis.ts) defines the literal field names. The supported decision concerns two indivisible USD orders, a day-two discount for the second buyer, usage-priced extra slots and a test whose fallback survives either result. A missing quote is unknown. Only a reviewed withdrawal establishes loss of the backup. Buyer identity comes from authorized organization IDs, even when display names coincide.

The [planner calculation](../packages/orchestration/src/mission-capacity.ts) compares the best immediate contribution with the expected improvement from accepting the second order on day two, net of the test cost. It uses integer cents and basis points, retains the better fallback after both answers and avoids testing on a tie. A proposal to contact the buyer must pass the current resource and amount check. A recommendation cannot authorize a message, expenditure or reservation. Any effect still needs the ordinary policy and execution checks. Projected contribution is separate from both verified cash and profit.

The selected plan and its separate immutable decision receipt commit together. The receipt binds the exact Work, input, observer, policy revision, demand, reviewed quote and versions. The Work endpoint revalidates these dependencies before returning an explanation. The live model input includes the current facts and proposal eligibility only. A changed or inaccessible dependency cannot reuse an earlier answer. Disputes and deadlines are mandatory even with zero optional bytes. Failure to fit them stops the call.

### Native replay

Run `npm run verify:mission-memory` from `finnor-os`. Set `FINNOR_MEMORY_EVIDENCE_DIR` outside the checkout to retain the synthetic requests and comparisons. The script uses signed, short-lived local development identities with distinct session IDs, disposable PostgreSQL roles, real Work and objective processing, native document revisions and review, the Work endpoint and the cached objective handler. Deterministic model transports make the request comparison reproducible. For capacity decisions the transport supplies only `{"abstain":true}`. The planner must find an advertised query on the accepted root, pass compilation, select the plan and bind its own calculation. No expected amount, choice or query plan enters that transport's reply. The separate lesson comparison freezes all other planning inputs to measure the effect of one permission change. Separate deliveries exercise live grants, reauthorization, an amendment and a handoff. The receipt includes UTF-8 bytes, output reserve, framing allowance and remaining conservative input capacity.

### Resuming under queue contention

A successful queue tick only establishes queue activity. An eligible job may belong to another Work, and a handler failure may leave the claimed job in backoff. To verify a specific resume, match the tenant, Work, loop, revision and step on the controller delivery. Join the physical attempt by job, worker and claim fence. Then verify the planner attempt and selected plan against the same input. Check the actual prompt against that input's frozen conversation sequence.

On an owner control, the Objective transaction retires queued version-one controller deliveries for the outgoing generation. The terminal job keeps its error and attempt history. The transition leaves running claims, recovery assignments and other Works alone. A late provider response must pass a generation and ownership check in the same transaction as plan selection. Source heads and current authority are checked there too. A late provider failure cannot charge the replacement generation's retry allowance or put it into recovery.

Run `node --import tsx scripts/memory/run-boundaries.mts` for cold workers and restart checks. Run `npm run verify:memory-workers` for separate long-lived canonical and compatibility workers. The second replay uses the signed development fixture, the actual interactive queue, and a deterministic transport. It forces a real compiler rejection, a valid retry, redirects during provider execution, source revocation during execution, and repeated withdrawal and repricing of reviewed quotes. Its default 25 rounds exercise 100 resumed selections per planner. Set `FINNOR_MEMORY_ROUNDS=1` for a short diagnostic. Each worker receives jobs from PostgreSQL. The test channel carries only scheduling and fault controls into the worker. Raw synthetic requests and the receipt index are written separately.

The short test lease belongs to compaction crash checks only. Objective workers use the native queue lease. In each direction, the stress replay expires one physical lease after its selected plan commits and before acknowledgement. It checks that the stale worker cannot acknowledge the delivery. After native recovery marks the original claim lost, the test advances only that job's retry time in disposable PostgreSQL. The other worker must complete it without a second provider call, selection or assessment.

For an overlapping delivery, run `FINNOR_MEMORY_ROUNDS=1 npm run verify:memory-workers -- --overlap`. One worker holds its response while the other selects two redirected plans on the same Work. The first redirect has lost access to a source. Its mission must match the earlier absent-source control on that worker. The second must use a fresh price after access returns. Release the first worker with either a response or a provider error, then compare the active plan, assessment, loop and retry count. The returning worker must also read the new version on its next decision.

The overlap run also exhausts each worker's disposable local PostgreSQL pool during a provider request. It requires a real checkout timeout, a recorded failed attempt and a retry of the same job and input after losing access to the quote. The other worker must omit the denied quote. Once the price changes and permission returns, the original worker must read the replacement. The test advances the retry time only in the disposable queue.

If an ordinary planner attempt encounters a PostgreSQL statement or pool checkout timeout, the replay allows one retry. It first requires a matching failed physical claim, a queued job, a timed-out planner attempt and no selected plan for that input. It saves the failed attempt and any prompt separately in `transient.jsonl`. It then moves only that retry's due time forward and requires another physical claim for the same job and input. Any other unexpected failure stops the run.
