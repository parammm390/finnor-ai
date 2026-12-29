# Centropy economic Work v1

The reference checkout was clean on main at `89e125b0a3242c83df7f3ffeddd1ec2d076319e7`, tree `d78f83be9a6f4477f40bb13c376ac023eb380694`. There was no base drift.

> Generate $100 million in additional net profit across my portfolio over the next twelve months. Preserve liquidity, respect existing obligations and operate within your approved authority.

Acceptance records the original WorkInput, wording, principal, subject, constraints, grant and exact acceptance instant. Authentication and current ownership establish who delegated the Work. There is no detached digital signature. The first record is immutable. Each later record has a separate sequence number and control generation. The database rejects changes to the accepted objective, success condition, grant and deadline, as well as reductions in cumulative consumption. Completing the loop also requires the current verified revision and the same source in its verification record. Gaps use decimal arithmetic and the lower bound of **independently attributable net profit after costs**. Until that bound exists, all of the target remains unproved. Unknown amounts stay null.

## Native seams

Import the named leaf modules. The synchronized event version is `MISSION_EVENT_VERSION = 1`. Runtime schemas live in [mandate-v1.ts](../packages/shared-types/src/mandate-v1.ts) and [mission-ports.ts](../packages/shared-types/src/mission-ports.ts). The latter exports `MissionSource`, `MissionMeasures`, `MissionRevision`, `Proposal`, `ResearchEvidence` and `Investigation`. The input and Work identities are UUIDs. A ledger reference has owner `S7`, version `s7-economic-record-v2`, and an ID of `economic-record:` followed by the exact 64 lowercase hex characters of its content digest.

```ts
// packages/shared-types/src/mission-ports.ts
type FinanceRead = (ctx: TenantContext, mandate: Readonly<AcceptedMandate>) => Promise<FinanceSource | null>
interface MissionInspection {
  evidenceDigest: string
  current: MandateRevision
  finance: FinanceAssessment | null
}
type MissionDecision =
  | { outcome: "continue" | "waiting" | "blocked" | "completed" | "cancelled" }
  | { outcome: "dispatch", review: "recover" | "learn" | "invent" | null,
      request: MissionQuery, evidenceDigest: string, activity?: Activity }

// packages/db/mandate-revisions.ts
function mandateHeadTx(client: PoolClient, tenantId: string, workId: string, lock?: boolean):
  Promise<{ current: MandateRevision, dirty: boolean } | null>
function appendMandateRevisionTx(client: PoolClient, value: MandateRevision, inspected?: boolean):
  Promise<MandateRevision>

// packages/orchestration/src/mandate-progress.ts
type MissionLoop = typeof workObjectiveLoops.$inferSelect
function acceptMandateTx(db: Db, ctx: TenantContext, loop: MissionLoop,
  input: typeof workInputs.$inferSelect, root: PeWorldRootRef | null, intent: Intent): Promise<MandateRevision>
function inspectMissionTx(client: PoolClient, ctx: TenantContext, head: MandateRevision, reader?: FinanceRead):
  Promise<MissionInspection & { profile: MissionRecords | null, readable: boolean }>
function readMandateProgress(ctx: TenantContext, workId: string, financeRead?: FinanceRead):
  Promise<MandateRevision | null>

// packages/orchestration/src/mandate-finance.ts
function resolveMissionFinance(ctx: TenantContext, m: AcceptedMandate, reader?: FinanceRead,
  profile?: MissionRecords | null):
  Promise<FinanceAssessment | null>

// packages/orchestration/src/advance-mission.ts
type Step = typeof workObjectiveSteps.$inferSelect
type Wake = (db: Db, loop: MissionLoop, runAt: Date, correlationId?: string) => Promise<boolean>
function advanceMission(ctx: TenantContext, claimed: MissionLoop, step: Step,
  wake: Wake, signal?: AbortSignal): Promise<MissionDecision>
```

The finance callback is optional. A callback may select a source by returning the tenant, principal, Work, WorkInput, loop and both full references (`registration`, `assessment`). The server resolves the current native record independently. Any mismatch with the current source withholds credit. A callback has no amount, completion or authority input.

## From intake to readback

1. The action router and objective POST enter `startWorkObjective`. The server binds `EconomicConditionV1` to the input and the field ledger version. It retains the default manual verification criterion. The normal query completion rules still apply to an ordinary narrow read. Duplicate input delivery can recover the accepted identity even if the optional conversation receipt never committed.
2. The controller in `ObjectiveLoopRuntime` calls `advanceMission` at the claimed iteration. It checks the lease, generation, owner and material evidence. A transaction writes the inspected revision, Work state, completed step and scheduled successor. P7 node reservations and workforce delivery use the existing compiler, plan frontier and native assignment handlers. They have their own recovery for interrupted delivery.
3. The most recent signed evidence in `work_mandate_evidence` takes precedence. Until then, the server reads `tenant_operating_profiles.business_facts.mandatesByInput[workInputId]` and falls back to `mandateV1`. Both paths validate `MissionProfile`. The organization must already exist. A registration or newly resolved subject requires a matching `workInputId` inside the profile. The signed owner or a trusted importer must supply the reporting basis, perimeter, comparator, costs, cash, dated obligations, limits and reserved decisions. Free text cannot grant authority. The selected fund can establish a compatible base currency. A dollar symbol alone does not establish USD.
4. A rolling period starts at acceptance and uses UTC calendar months, clamping month ends. A next financial year needs contiguous authorized periods containing the acceptance instant and its successor. Late evidence still uses the acceptance instant. A 14-day monitor keeps its existing timer. The default controller deadline is three months after a specified rolling horizon or 36 months after acceptance otherwise. Those are controller limits only. The next review depends on remaining turns and time. A worker lease is independent. The default economic grant permits 96 steps, 12 queries and zero new business actions. A bounded share of remaining compute is reserved at first claim. A reservation is an estimate, never an expense.
5. Tenant-scoped evidence versions linked to the exact entity contribute authorized topic signals. Hypotheses compete with up to 16 costed opportunities. The subset search excludes overlapping exposures, reserves dated cash needs and limits cumulative spending. It stress-tests losing the largest exposure. The single implemented investigative query is an authorized `pe_world_state` read for the selected root. `LLMPlanner.compileCandidatePlans` runs the deterministic compiler. The assignment result must join the exact query, original WorkInput, execution key, root, Work, generation and completed step. The readback uses the returned holdings, debt facilities, observations and coverage to propose a follow-up and challenge the plan again. Counts describe only that snapshot. A failed reservation can generate three separately assigned recovery, learning and invention checks. The original duty remains outstanding. Reviewers may be the same eligible employee. A draft SKILL.md remains in the revision and cannot install a tool.
6. `registerEnterpriseFieldTestMandate`, `appendEnterpriseFieldTestEntry` and `reconcileEnterpriseFieldTestLedger` own S7 records. Bind the prospective registration as `basis.ledger`. The reader joins the full history and revision chain, checks current knowledge and commit cuts, the registered comparison, population, currency, dates, authorization, execution, independent reviews and costs. The price leakage path also resolves `readEnterpriseFieldTestValue`. Only a closed, current, matched assessment at the accepted end can satisfy the default gate. Additional success criteria remain binding. New evidence can withdraw credit, reopen the Work and later support a lower assessment. Earlier event bodies remain unchanged.
7. `controlWorkObjective` fences stale controls with `expectedRevision`. A pause stops new work. The existing separate observation and reconciliation rules for earlier attempted actions still govern those attempts. `recoverRunnableObjectives` handles lost deliveries, dirty evidence and the native event waits in `event-waits.ts`. Notifications are hints. The durable scheduler view can rediscover pending work. Work GET, objective GET and the current canvas cut use the same owner-restricted progress reader. Reading the screen never schedules the next step.

## Evidence still needed

* The organization must provision real authorized profiles and prospective S7 registrations. No live field evidence was supplied. The native S7 contract covers a 12-month net profit estimand. A different horizon, an unspecified metric or an unmatched multiple cannot close through that contract.
* Journal and collection readbacks require the native protected programme crosswalk. Operating profit and distributions require independent signed statement pairs. A missing or unmatched source leaves that measure unavailable. The repository has no production issuer for the two new statement pairs. No signed contract, financing, collection, posted credit, projection or completed assignment supplies incremental net profit.
* Research covers the scoped native records and bounded lexical signals. This implementation does not provide open-ended market discovery, arbitrary commercial execution, multiple priced investigation providers or general simulator generation. The workforce uses existing capability grants and approved profile revisions. A proposed lesson needs the existing review and promotion process before it can alter a later assignment.
* Current progress is available to the authorized current owner. Additional employee views require a sharing grant and projection. No production workers, money movements or external deployment were exercised.

## Reproduce locally

Use a disposable PostgreSQL database with commit timestamps enabled. Set DATABASE_URL for that database only. The isolated run used PostgreSQL 16 and the repository's `FINNOR_TEST_MANAGED_EXTENSIONS=omit` development fallback. It did not test managed extensions. Migration `postz_zzzzzzzzzzzzzzzzzzz_0234_mandates.sql` follows both the IC packet migration 0230 and the public browser migration 0233. Run the following from finnor-os.

```sh
npm run db:bundle
npm run db:migrate
npx vitest run --no-file-parallelism tests/unit/mandate.test.ts tests/unit/price-leakage-attribution.test.ts tests/integration/work-kernel.test.ts tests/integration/recovery-queue.test.ts tests/integration/recovery-authority.test.ts
npx vitest run tests/integration/pe-objective-world-scope.test.ts -t 'selective freeze|capacity reversal|queued investigation|unselected portfolio|signed portfolio mandate|unassignable investigation|withdraws a completed|resolves a missing calendar|ordinary fourteen|keeps a fiscal mandate|fund profit objective|explicit fund businessRoot|unresolved profit outcome|selected opportunity instead'
```

The worker restart case kills an actual process after a claim. The evidence correction case imports a **synthetic historical** preregistration and persists assessments with the native S7 writer. The test target is 45. The initial interval is 47–53. A correction withdraws it. The next interval is 27–33, leaving a gap of 18. These are fixture values only.

## Earlier observations on migration 0234

The 12 focused objective cases passed against migration 0234. All five attempts to change the accepted deadline, refund a reservation, raise the query ceiling, replace the wording or force completion failed at the database boundary. The worker exercised real queue claims and SQL roles. The test driver advanced due jobs and simulated lease expiry and lost deliveries. It did not run a production scheduler for a financial year.

| Delegation in the fixture | Controller and node steps | Successful assigned reads linked to the original input | Unproved target at the final inspection |
| --- | ---: | ---: | --- |
| Portfolio with a selected fund, interrupted worker | 5 | 1 | USD 100,000,000 |
| Same wording with the fund resolved later, followed by new authorized evidence | 14 | 2 | USD 100,000,000 |
| Next financial year with calendar outstanding | 5 | 1 | USD 20,000,000,000 |
| Trillion-dollar ambition with the 100× comparison outstanding | 5 | 1 | USD 1,000,000,000,000 and an unmeasured multiple |

Each row retained one combination of original input, accepted wording, grant and acceptance time across revisions. The sum of step reservations matched the loop's cumulative reservation in each row. The separate ordinary read completed without establishing economic credit.

The backend and client TypeScript checks passed. The recovery, Work kernel and attribution group passed 81 tests. The thread and canvas group passed 25. Rebuilding the bundle reproduced the same bundle and head hashes, and reapplying the migrations found the schema current.

The broader objective file ran during implementation with 123 passes and three failures among 126 cases at that point. The fiscal reassessment and private commercial watch passed on a fresh run. The rebate recusal case missed its exercise window under load and passed in isolation with the original deadline. That revision had 129 cases. There was no single green run of all 129 together.

## Policy and assignment records on migration 0235

The owner request used in the additional signed journey is preserved in full.

> Increase incremental net profit by $1T over the next twelve months. Protect liquidity, current obligations and reserved decisions. Show verified cash separately. Bring me only decisions that require my authority.

The controller keeps the accepted WorkInput as the identity for every read and assessment. The signed redirect is another WorkInput on that Work. An instruction epoch advances only on a redirect. The controller generation also changes on interrupt and continue. Replayed commands check their event identity before applying any new restriction. A redirect during an owner pause leaves the objective blocked. In the client, retrying the same unresolved redirect reuses its input identity and reviewed revision.

A freeze can only restrict an existing permission. Known subjects include acquisitions, pricing, capacity, procurement and contact. A reservation for acquisitions excludes acquisition proposals while permitted pricing can still compete. A missing restriction list, unknown reserved subject or ambiguous freeze cannot authorize a proposal. New operating records may add reservations. Removing a signed restriction requires a separate review path that is not implemented. An organizational fact never supplies an authority grant.

### Contracts for other producers

The following leaf paths are relative to `finnor-os`. Existing v1 revisions without the new optional fields still parse. New decisions bind their evidence at assignment creation. The revision table remains append-only. Migration `postz_zzzzzzzzzzzzzzzzzzzz_0235_mission_policy.sql` depends on `postz_zzzzzzzzzzzzzzzzzzz_0234_mandates.sql`. The generated bundle and head use that order.

```ts
// packages/shared-types/src/mandate-v1.ts
// Runtime schemas MissionActivity, CapacityFacts, MissionProfile and MandateV1
// packages/shared-types/src/mission-ports.ts
// Runtime schemas MissionPolicy, CapacityDecision, MissionSource, MissionRevision
// The source of a mission's principal is the current employee owner.

// packages/orchestration/src/mission-policy.ts
function activityFor(lever: string, explicit?: Activity): Activity
function restriction(activity: Activity, reserved: string[] | undefined,
  policy?: MissionPolicyState): string | null
function revisePolicy(previous: MissionPolicyState | undefined, inputId: string,
  instruction: string, acceptance?: boolean): MissionPolicyState

// packages/orchestration/src/mission-capacity.ts
function compareCapacity(facts: NonNullable<MissionRecords["capacity"]>, m: AcceptedMandate,
  headroom: bigint | null, contact: boolean, policy?: MissionPolicyState): CapacityComparison
function capacityProposal(c: CapacityComparison): StrategyProposal

// packages/orchestration/src/advance-mission.ts
function fenceMissionNode(ctx: TenantContext, claimed: MissionLoop, step: Step,
  wake: Wake, assignmentId?: string): Promise<boolean>
function recordMissionControlTx(db: Db, loop: MissionLoop, actorId: string,
  command: "interrupt" | "cancel" | "continue" | "redirect", redirectInputId?: string): Promise<void>
function recordMissionChildTx(db: Db, loop: MissionLoop, step: Step, readId: string | null,
  result?: PeWorldStateResult): Promise<void>
function recoverMissionSignals(tenantId: string, wake: Wake): Promise<number>
```

A constructible example from the backend root follows. It creates a typed restriction and a nullable finance reader. These values are not credentials. A missing assessment returns no credit.

```ts
import { MissionPolicy, type FinanceRead } from "./packages/shared-types/src/mission-ports"
import { revisePolicy, restriction } from "./packages/orchestration/src/mission-policy"

const inputId = "40000000-0000-4000-8000-000000000050"
const instruction = "Freeze acquisitions. Continue permitted pricing work."
const policy = MissionPolicy.parse(revisePolicy(undefined, inputId, instruction))
const finance: FinanceRead = async () => null
if (restriction("pricing", [], policy) || !restriction("acquisitions", [], policy)) throw Error("Unexpected scope")
```

Run `npx vitest run tests/unit/mandate.test.ts` for the executable contract. Run the signed HTTP journey with `npx vitest run tests/integration/pe-objective-world-scope.test.ts -t 'selective freeze|capacity reversal'` against a migrated disposable database. The active integration is as follows.

| Producer | Consuming call and durable identity |
| --- | --- |
| 02 | `inspectMissionTx` calls `resolveMissionFinance`. A supplied `FinanceRead` must return the exact current native source. The optional callback cannot set an amount. |
| 03 | `recallMissionEvidenceTx` resolves scoped entity links and authorized evidence versions. Prose contributes topics only. Separate operating records can challenge the next investigation. |
| 04 | `draftInvestigationMethod` stores versioned SKILL.md content and digest on a challenged revision. This is a draft. |
| 05 | `proposeStrategies`, `challengeStrategies`, `compareCapacity` and `investigatePricing` compute alternatives, objections, fallback and break-even from scoped records. |
| 06 | `LLMPlanner.compileCandidatePlans` compiles the eligible read or independent check. `requestWorkforceAssignment` creates the physical assignment. The database binds its step, plan, profile revision, policy, evidence, reserved cost and deadline through `work_mandate_attempts`. |
| 07 | v1 admits native queries and checks. `orchestrationGenerationViolationTx` blocks a new unbound effect at the durable commit boundary. No field execution or external contact was authorized for this journey. Observation of existing attempts remains governed by the native reconciliation path. |
| 08 | The controller and graph use the existing admission and reservation records. The sum of step reservations is checked against the cumulative loop counter. |
| 09 | `recordLearningObservationForAssignment` links the original assigned revision and redacted incident category to the native observation. The learner receives no mandate text, financial values or authority fields. The normal workforce ranking reads approved learning revisions. No new promotion is inferred. |
| 10 | `readMandateProgress(ctx, workId, financeRead?)` supplies the current owner's authorized Work and canvas views. The Work panel displays restrictions, duties, estimated alternatives, pricing evidence and separate economic measures. |

### Comparing service against the original demand

The current Work owner can inspect this comparison in the existing mandate panel. The first inspection records two predictions from service tickets alone. Shorter service could free capacity, or staff could be skipping valuable requests. A later inspection compares observed outcomes across the original register, including requests with no ticket. A missing outcome remains unresolved even when a dashboard shows zero.

The existing evidence store accepts tenant observations linked to the exact business root and a single authorized external organization. The organization must match the operating basis when present. A source version can be one JSON object, an array or JSON Lines. Use one record kind per original source. Each event carries a process code and a case ID scoped to that company and process. A daily control carries the entire set of intake IDs instead.

| Kind | Required fields in addition to `process` and `caseId` | Optional |
| --- | --- | --- |
| Ticket | `route`, `startedAt`, `finishedAt` | `operatorId` |
| Intake | `route`, `requestedAt`, `maxContribution`, `currency` | |
| Outcome | `occurredAt`, `status`, `contribution`, `currency` | `competitorId` |

Use offset-bearing timestamps, opaque codes, the reporting currency and nonnegative decimal strings. A delivered outcome cannot exceed its quote. A refused, cancelled or lost case must have an explicit zero. The comparison cannot represent negative outcomes or demand missing from every register. Separate sources alone cannot establish independence. A declared copy in `snapshot.derivedFrom` carries an array of parent version UUIDs and adds no independent vote.

For two routes, compare median service time and match equally many arrivals on each UTC day by sorted quoted value. Each day needs a shared quote. For missing dispositions allow the entire interval from zero to the quote. Widen both ends by the sum of absolute quote mismatches, a sensitivity assumption of one unit per unit of quoted difference. Where a missing outcome could settle the sign, the panel gives its one-based register row and threshold. A positive historical comparison needs resolved lane totals, an outcome for every ticket, consistent days, resilience to losing the best pair and a staffing check on matched tickets. A recent adverse day or a reversal within every matched staff group can overturn the aggregate. Hidden customer selection can still reverse an intervention. A limited comparison supports only an investigation.

#### Recovering an incomplete register

An independent closing export may contain `process`, `intakeDay` (UTC YYYY-MM-DD), `caseIds`, `currency` and `totalContribution`. The day must have closed by the source snapshot. IDs must match the entire intake day exactly once, including requests without tickets. The total covers both routes. A disputed total, a wrong member or an amount outside the feasible interval stops the comparison.

Subtract the observed contributions from the total. For residual R and remaining quote ceilings A and B, the unknown amount on the faster route lies between max(0, R − B) and min(A, R). The other route receives the remainder. This can identify a difference without identifying any missing customer's outcome. The owner still sees the missing dispositions, observed amounts and original versions. No receipt, refusal or ledger credit is inferred.

#### Checking a hidden routing preference

Two operators can both appear better on a fast route while selecting which requests get there. A different fraction of work assigned to the two routes among matched operators triggers a hold. If an authorized, prospective intake roster is available, the ordinary worker can record a proposed allocation in the same Work. It never sends the proposal to a dispatcher. Independent approval, operational capacity, lawful eligibility, monitoring and a real assignment mechanism are prerequisites for any field use.

Use three separate original tenant observations. Each row also carries `process` and `caseId`.

| Observation | Additional fields | Timing |
| --- | --- | --- |
| Waiting roster | `queuedAt`, `operatorId`, `maxContribution`, `currency` | New, unique requests after the historical comparison. Use 8–64 pairs and at least two operators. |
| Initial dispatch | `assignedAt`, `assignedRoute` | After the Work revision commits. Cover every roster row exactly once with the committed route. |
| Closing record | `closedAt`, `servedRoute` (nullable), `currency`, `contribution`, `status` and optional `competitorId` | After the dispatch version commits. Include refusals, cancellations and competitive losses with zero contribution. A delivery needs the actual serving route. |

The worker groups by operator, exact queue instant and quote, orders opaque case IDs, pairs neighbors and draws an independent random bit for each pair. Odd groups stop the comparison. The signed owner sees one-based rows of the pinned roster, first the faster route and then the alternative. The controller checks PostgreSQL commit timestamps, source visibility, event times, scope and current grants. Commit tracking must be available. Use the original first versions. There is one draw for the process and company on this Work. A replacement cannot restart the comparison. The owner read never draws. The earlier of the plan limit, authority and evidence boundaries controls use.

Keep outcomes with original assignments even if the eventual route changes. Allow missing contributions anywhere between zero and the registered ceiling. The comparison requires the same direction throughout that range. For positive evidence it also requires an observed delivery on each assigned route. An adverse historical regime or unresolved historical ticket records still block promotion.

Under a sharp null of no effect on any request and independent fair allocation, swapping any subset of pairs is equally likely. A subset matches or exceeds the observed total if its signed differences sum to zero or less. Compute the two-sided tail by counting such subsets. Each missing difference is set against the proposed direction. Large state spaces use downward rounding, which can only grow that tail. The same test on signs guards against a single large missing ceiling. Reserve 0.9% for amounts and 0.1% for signs, with a combined 1% threshold. These are per-comparison error bounds under the assumptions. They do not establish generalization, absence of spillovers, truth of a reported assignment, an average treatment effect, a calibrated probability of success or verified profit. Keep the alternative open while evidence is inconclusive.

An explicit `evidence_source_version:<uuid>` in an opportunity's `evidence` or a capacity record's `source` requires a current readable version. A capacity opportunity citing a service log must also match the faster route code in `exposure` and have one favorable comparison. Existing costs, liquidity, authority and policy checks still apply. The worker cannot use this comparison to contact a buyer, change service or recognize profit.

The newest observable business snapshot wins, with version number breaking ties. Both retrieval and insertion must have occurred. The reader respects `validFrom`, `validTo`, `occurredAt` and `expiresAt` on time references or the version snapshot. It checks the original source and any declared ancestors again at use. Review is brought forward to a known validity boundary. Historical revisions remain immutable. The Work read projects only current evidence for the current owner.

A review considers at most 4,096 candidate sources, 128 versions, 256 KiB per body, 4 MiB in total, 4,096 activity rows, 32 versions per process, eight comparisons and 64 cited versions. Exceeding a limit withholds the comparison. Unlinked, inaccessible or unsupported data can leave coverage unknown.

Run the following in `finnor-os` on a disposable CI database with the local signed fixture. Set `FINNOR_MOUNTED_MANDATE=1` and `FINNOR_TEST_CHROMIUM` to the browser executable for the signed conversation check. Keep `FINNOR_PE_OBJECTIVE_EVIDENCE_DIR` outside the checkout.

```sh
node_modules/.bin/vitest run tests/unit/mandate-journeys.test.ts tests/unit/mandate.test.ts --maxWorkers=2
node_modules/.bin/vitest run tests/integration/pe-objective-world-scope.test.ts -t 'expires without a new revision|omitted requests|blind queue split|early noise' --maxWorkers=1
```

### Capacity and pricing

The capacity search enumerates whole requests over the available days. Overflow buys the backup once, only when the selected set uses it. A test preserves the original feasible set after either answer and consumes its fee once. Alternative schedules and projected improvements are estimates. Dated obligations, cash floor, funding cap and approval limit constrain exposure. The test needs a scoped buyer record and current authority for contact. A missing grant leaves the known fallback visible with an explicit permission duty. Passing a feasibility check never dispatches contact.

The pricing investigation calculates a break-even realization fraction by dividing incremental cost by gross quoted uplift, rounding up to one basis point. It records downside at no uplift, actual holding and metric counts from the bound read, and the remaining evidence needed for a controlled price comparison. It performs no price change and recognizes no profit.

### Missing records, deadlines and migration compatibility

The v1 event also accepts an optional `evidenceDuties` list. Every new revision binds each missing fact to its source, current owner, expiry and next observation. Its deadline can tighten if the business supplies an earlier close or obligation. Replaying a delivery, redirecting or changing the owner cannot postpone the deadline for an unresolved fact. One controller job inspects the full set. A material signal brings that inspection forward. Timed review and the expiry of a fact are distinct. A pause keeps the obligations visible and stops dispatch.

```ts
// packages/shared-types/src/mission-ports.ts
type Requirement = {
  missing: string
  source: "operating_profile" | "field_ledger" | "authority" | "owner_instruction"
  ownerId: string
  expiresAt: string
  successor: "observe"
}
// packages/db/mandate-revisions.ts
function evidenceDutiesFor(value: MandateRevision): Requirement[]
```

The original WorkInput remains the source of accepted restrictions for a v1 record created before the policy extension. The first new signed redirect adds its restrictions to that set. The existing default manual verification criterion remains required. A correction to a completed Work creates a withdrawal event before a later reassessment can supply new credit.

For an inline caller, the controller lets the scheduler reserve the plan node before running the exact assigned generation. For an asynchronous caller, the same reservation passes to the queue handler. Both callers use the same decision, query and readback guards. A node already marked as selected without a reservation would leave the scheduler waiting even though no query started.

The current signed regression set includes the demotion control before the contact restriction. This matters because native user demotion disables earlier custom assignments. Contact authority is checked against the active assignment, the exact test cost and the buyer. A restored owner role does not restore a deactivated custom role.

```sh
# From finnor-os on the isolated database
node node_modules/vitest/vitest.mjs run --experimental.fsModuleCache tests/integration/pe-objective-world-scope.test.ts -t 'selective freeze|capacity reversal|foreign business root|queued investigation|unselected portfolio|signed portfolio mandate|unassignable investigation|withdraws a completed|resolves a missing calendar|ordinary fourteen|keeps a fiscal mandate|fund profit objective|explicit fund businessRoot|unresolved profit outcome|selected opportunity instead|downgraded owner'
```

## Scoped owner evidence on migration 0236

Apply `postz_zzzzzzzzzzzzzzzzzzzzz_0236_mission_evidence.sql` after 0235 using the normal migration owner. The application appends to `work_mandate_evidence`. The worker can read it. An insert marks the matching watch dirty in the same transaction, so a lost notification cannot erase the change. The controller still consumes its original budget. For rollback, stop new evidence submissions and drain the upgraded workers before reverting readers. Preserve the tables and pending watches. A reader from before 0236 cannot see the new evidence stream.

`POST /api/works/{id}/objective` accepts the following command in the existing `ControlObjectiveSchema`. The owner supplies their current controller generation and the last accepted evidence sequence, initially zero. An exact replay under the same owner and generation returns the prior receipt. A stale overwrite returns HTTP 409. A different employee, subject or WorkInput receives HTTP 404. The submitted facts confer no permission to act.

```ts
// packages/shared-types/src/mandate-v1.ts
type EvidenceSubmission = z.infer<typeof RecordMissionEvidence>
// { command: "record_evidence", expectedRevision: number,
//   expectedSequence: number, profile: MissionRecords & { workInputId: string, root: PeWorldRootRef } }

// packages/orchestration/src/mandate-progress.ts
function recordMissionEvidence(ctx: TenantContext, workId: string, request: EvidenceSubmission):
  Promise<{ workId: string, workInputId: string, sequence: number, duplicate: boolean }>

// packages/orchestration/src/mandate-finance.ts
function resolveMissionFinance(ctx: TenantContext, m: AcceptedMandate, reader?: FinanceRead,
  profile?: MissionRecords | null): Promise<FinanceAssessment | null>
```

The first scoped submission supersedes the legacy profile for that WorkInput. Resolve the company, business root and buyers under current tenant grants. The current owner can supply missing terms and revise estimates. A later submission cannot silently release reserved decisions, rebase the comparator or edit the accepted period. Generic profile updates preserve the legacy scoped fields and exclude them from general prompts.

### Additional measurement sources

* Set `profile.programme` to the registered S7 programme reference, assessment reference and native `programmeSources`. The server resolves `readFieldProgramme` and checks the independent field measurement, registration, current S7 assessment, finance and bank references. It includes only matched candidate lines on the supported USD site. It rejects duplicate identities and out-of-period movements. The measure excludes control units, financing, unmatched cash and estimated savings. No programme value is added to the independent net result.
* `operatingStatement` and `distributionStatement` take two references named `finance` and `witness`. Both use `FINANCIAL_SOURCE`. The independent witnesses are `INDEPENDENT_VALUER` for operating profit and `TREASURY_SOURCE` for actual distributions. Each immutable source ID is `statementSlot(source, metric, owner)` from [mandate-measures.ts](../packages/orchestration/src/mandate-measures.ts). Resolve these through the native protected S6 owner transport using the registered issuers and rights. The two independent FIELD claims must agree exactly on the `finnor.mission-measure.v1` claim, including current source, reporting population, comparator, currency, period, recipient and amount range. Correcting the assessment changes the slots. Fabricated owner records in unit tests exercise the join and supply no field evidence.
* Only the existing current S7 reconciliation can verify net profit. If a projection covers the entire amount but the verified lower bound falls short, the controller still pursues the least cash-intensive eligible read within its existing limits.
