# Centropy 04 · Reviewed decisions after a method failure

> Increase incremental net profit by $1T over the next twelve months. Protect liquidity, current obligations and reserved decisions. Show verified cash separately. Bring me only decisions that require my authority.

The same owner request can drive each investigation. A selected, current finance record supplies the scope, comparator, costs, liquidity, commitments, reserved decisions and an optional opportunity. The planner keeps the best existing programme, estimates the remaining gap and checks whether an authorized investigation is already available. A missing operation opens a review. The work stays open after the investigation. Only the independent attribution gate can certify parent profit. Verified cash stays unknown until independently established.

## What the owner sees

| Case | Recommendation | Reason |
| --- | --- | --- |
| Lower-cost acquisition, approvals end on day 10 and begin on day 11 | License at $75,000 | The $90,000 acquisition has no overlap. |
| The first approval now ends on day 11 | License | The overlap covers one day. Closing requires two. |
| The first approval now ends on day 12 | Acquisition | Days 11 and 12 are both available. |
| Both orders with extra capacity | Act at $38,000 | Testing has an expected value of $37,800 after its fee. |
| Extra capacity withdrawn | Test, subject to authority | The best immediate allocation is $24,000. Testing has an expected value of $32,200. |
| Contact right withdrawn | Request authority | The $8,200 estimated advantage gives no right to contact anyone. |
| Test fee would encroach on the reserve | Keep the fallback | The test would leave insufficient headroom for the fallback. |

These are projected contributions. For a test with a surviving fallback, multiply the gain in the acceptance branch by its probability and subtract the fee once. Break-even acceptance in the two capacity cases is 2/3 and 2/17 respectively. The implementation compares exact integers before rounding anything for display. It keeps the current plan at equality.

## Run a decision

Use an owner Work with a current JSON document as its only selected entity. For a financial Work the document is a `finnor.profit-planning.v1` record. Put one of the following objects in its optional `opportunity` field. Use calendar dates within the accepted period. For a standalone valuation, select the facts object directly. The document cannot specify a method, activation, grant, decision, prompt or path.

For example, ask “Which production route has simultaneous clearances?” All dates are inclusive. A route must fit its entire duration inside the intersection of the horizon and every prerequisite.

```json
{
  "schema": "finnor.decision-facts.v1",
  "currency": "USD",
  "horizon": {"from":"2030-06-01","through":"2030-06-30"},
  "choices": [
    {"id":"Lease","durationDays":2,"contributionMinor":80000,"costMinor":9000,
     "requirements":[{"from":"2030-06-02","through":"2030-06-10"},{"from":"2030-06-11","through":"2030-06-20"}]},
    {"id":"Partner","durationDays":3,"contributionMinor":79000,"costMinor":22000,
     "requirements":[{"from":"2030-06-12","through":"2030-06-16"}]}
  ]
}
```

For a second example, ask “Is a pilot worth its cost?” Use the actual counterparty reference in the authorized tenant. A missing contact or denied role cannot authorize outreach. The planner only recommends a next step. An actual message or expenditure still requires a separate approved effect.

```json
{
  "schema": "finnor.decision-facts.v1",
  "currency": "CAD",
  "capacity":[{"day":"2030-06-01","units":9},{"day":"2030-06-03","units":6}],
  "orders":[
    {"id":"R","units":7,"day":"2030-06-01","contributionMinor":29000,"costMinor":250},
    {"id":"T","units":4,"day":"2030-06-01","contributionMinor":23000,"costMinor":300,
     "requirements":[{"from":"2030-06-01","through":"2030-06-03"}]}
  ],
  "backup":null,
  "test":{"orderId":"T","alternativeDay":"2030-06-03","discountMinor":1300,"costMinor":410,
          "probabilityBps":6100,"fallbackSurvives":true,"contactId":"638fd76c-56bc-4d0a-a980-261e0cceb6ff"}
}
```

An explicit null means no backup is available. A missing field means the inputs are incomplete. A backup record contains one day, a positive unit count and its fixed cost in minor currency units. The cost applies only if the selected combination exceeds ordinary capacity. A discount reduces revenue. Orders are indivisible. Only the named order may move, and only if the offer succeeds. A test that destroys the fallback requires a different transition model and fails validation here.

## Several limits at once

“Which mix gives the highest net contribution under all resource caps?” can now trigger discovery. Each project is indivisible. Consumption is a vector in the exact order of the resources. A missing entry, duplicate identifier, negative use, untrusted limit or extra instruction fails validation. Quantities are integers. Each project may have inclusive `requirements` windows. When present, the method must first intersect them and check the specified allocation day. For a mandate the live period, cash after commitments and reserves, approval limit and reserved decisions further restrict the search.

```json
{
  "schema":"finnor.decision-facts.v1",
  "day":"2034-05-26",
  "currency":"EUR",
  "resources":[{"id":"Crew","units":6},{"id":"Fuel","units":4},{"id":"Space","units":5}],
  "projects":[
    {"id":"Rig","costMinor":5,"contributionMinor":35,"uses":[6,3,4]},
    {"id":"Stage","costMinor":2,"contributionMinor":17,"uses":[3,2,2]},
    {"id":"Sound","costMinor":4,"contributionMinor":21,"uses":[3,1,2]},
    {"id":"Grid","costMinor":1,"contributionMinor":14,"uses":[1,1,1]}
  ]
}
```

Sound plus Stage returns 32 cents of projected net contribution on six cents of outlay. Rig alone returns 30. The first mix leaves zero crew units, one fuel unit and one space unit. One extra crew unit could add Grid, raising the projection to 45 cents. The improvement disappears at a fee of 13 cents. The analysis grants no right to buy capacity.

The sandbox explores at most 65,536 subsets of two to sixteen projects with one to eight resource limits. It prunes a branch when its remaining positive margins cannot beat the second feasible mix or it already violates two limits. It separately tracks a mix that violates just one limit. That mix can appear only as a sensitivity estimate. An independent verifier walks all subsets in Gray code order and checks the selection, second choice, cash, remaining capacity and upside. A lack of upside from relaxing a single limit says nothing about relaxing two at once.

At equal margins, cash outlay ranks ahead of the number and names of commitments. For a paid signal this can preserve the best fallback after paying the test fee. Calendar comparisons also return days of slack, the next feasible option and the value lost if the winner disappears. A high-value infeasible alternative is kept separate from this fallback.

## Runtime costs and isolation

The registry reflects required reference fields once per Zod object. Callers receive separate arrays. The release verifier reparses changed manifests, reopens and hashes all listed files on every call and resolves the model route again. Up to two verification threads run beside current authority and run reads. No Work content enters the verification threads. Selection and readback retain independent database checks. No authority, receipt, grant, answer or projected result is cached across Work.

A credential-free Python supervisor reads one control byte and forks a fresh child. The child closes the control descriptor, sets resource limits and installs seccomp before reading the request. The supervisor never deserializes the payload. It confirms successful child exit before delimiting the reply. A changed worker file retires idle supervisors. Cancellation discards the supervisor. The pool has two slots shared with allocation search. The one-second projection, 4,096-byte result and 1,536-byte planner context bounds remain in force.

The tests in `planner-allocation.test.ts`, `planner-decisions.test.ts`, `planner-integrity.test.ts` and `private-equity-planner-isolation.test.ts` cover the native transfer, withdrawal, contradictory results, cancellation, same-size source substitution, replaced schemas and kernel restrictions.

## Runtime and evidence boundary

1. `LLMPlanner.plan` keeps deterministic routes first. For an open financial objective, `proposeProfitStep` can request a comparison against the authorized record. The same `proposeReviewedAnalysis` handles a standalone comparison. Work, input, account, selected version, current grants, budget and deadline are checked. The signed request remains the financial success condition.
2. `selectPlanRevision` records an unavailable operation. `verifiedAnalysisGap` re-reads the failed native attempt, current document and actor before submitting an idempotent capability job. A failed authority check supplies no permission to retry with a different operator.
3. `proposeAnalysis` receives the incident identity and typed roles. A deterministic no-model search explores at most 64 sets of available intermediate results. Breadth-first search returns a shortest acyclic sequence of up to eight fixed operations. Combined date and capacity inputs require an extra intersection and date filter in both allocation branches. No source values, held-out answers or arbitrary instructions are inputs to this search.
4. The existing isolated S8 interpreter uses calendar bounds and a sparse dynamic programme over occupied capacity and cost. The independent evaluator enumerates calendar days and every feasible job subset, including alternative scheduling after acceptance. The reviewed candidate must reproduce exact decisions, rejection reasons, coverage, fallback and rational values, compile on all three held-out tasks and beat the paired guidance-disabled baseline. The evaluator also withholds a required field. A separate test supplies a shape-valid candidate that ignores moved-order eligibility and verifies rejection.
5. Only the normal high-risk planner activation can make the reviewed artifact eligible. The first selected version stays pinned to a Work. A changed authority epoch, expired method, stale document, different principal or withdrawal stops reuse. The operational reader rechecks the active graph, source and answer digest. The query receipt retains identifiers and the disposition. A selected plan alone cannot mark a financial investigation observed.
6. The same typed `reviewed_analysis_v1` result supplies the recommendation to authorized downstream consumers. It includes the source and method versions, the answer digest and the structured decision. It grants no authority to reserve capacity, commit funds, promote a deal or recognize profit. In particular, the existing PE opportunity handoff requires a qualified opportunity and independent signatures. This analysis cannot manufacture those prerequisites.

The source contracts are in `packages/shared-types/src/decision.ts`. Limits are 12 alternatives, 12 prerequisite intervals per option, 731 calendar days for an interval search, 14 capacity dates, eight jobs, one optional backup and a binary signal. A multi-resource comparison supports 16 projects and eight resource limits. The projection is capped at 1,536 UTF-8 bytes, the worker frame at 196,608 bytes, the output at 4,096 bytes and each worker invocation at one second. Two worker slots, the existing admission policy, source manifest checks and Linux isolation still apply. Exact results are restricted to this finite model.

## Reproduce from finnor-os

Use the existing Node 22 environment, Python 3 and libseccomp. Use disposable PostgreSQL only. The fixtures provision the development grants and a message-free local planning provider. To capture JSON lines, set `CENTROPY_FIXTURE_REPORT=1` and a fresh writable `TMPDIR` for each integration suite.

```sh
npx vitest run tests/unit/{private-equity-planner-isolation,planner-analysis,planner-decisions,planner-integrity}.test.ts
npx vitest run tests/integration/planner-decisions.test.ts
npx vitest run tests/integration/planner-mandate.test.ts
npx vitest run tests/integration/planner-allocation.test.ts
npx vitest run tests/integration/planner-transfer.test.ts
npx vitest run tests/integration/planner-methods.test.ts
```

The decision suite alternates the guidance-disabled and reviewed arms on the same Work. A hand-written shadow method specifies both recipes and the combined recipe explicitly. It runs the same isolated primitives with the same facts and authority and compiles a native proposal. Only the properly reviewed method can dispatch. The shadow arm is a correctness comparator. Its time excludes full planner setup, catalog qualification and review, so it cannot establish a relative speedup. Two fresh refrigeration records are generated after admission. A separate controller test submits the exact financial request, runs the query and reopens the Work with an independent completion check.

For 10, assemble the complete release in a disposable copy. Run `npm run build:inputs:generate` followed by `npm run build:inputs:check`. The planner-only commands are `npm run capabilities:planner-manifest` and `npm run capabilities:planner-manifest -- --check`. Keep the generated skill catalog and replay manifest from the same tree. The system rejects drift on a pinned revision. To roll back, use `POST /api/capabilities/planner/activation` with the current revision, `operation=disable`, a fresh idempotency key and a review note. This barrier applies to the principal's existing planner activations, including pinned Work.

## Deciding what to learn next

“Which strategy maximizes expected net value across scenarios after test costs?” asks the planner to compare acting immediately, preserving cash and paying for one or more observations. A signal may be noisy about the decision, overlap another signal or have value only when combined with others. The planner can order later tests differently or stop on different branches. A proposed test is a valuation only. Procurement, contact, acceptance and financial recognition still require their own authority, evidence and controls.

This example is a selected current JSON document. A finance profile can bind the same object under `opportunity`.

```json
{
  "schema": "finnor.decision-facts.v1",
  "day": "2034-03-03",
  "currency": "USD",
  "cashLimitMinor": 900000,
  "floorMinor": -300000,
  "states": [
    {"id":"Rural","weightBps":5000},
    {"id":"Urban","weightBps":3000},
    {"id":"Mixed","weightBps":2000}
  ],
  "strategies": [
    {"id":"Depot","costMinor":200000,"expiresOn":"2034-03-05","contributionMinor":[1200000,30000,0]},
    {"id":"Hub","costMinor":600000,"expiresOn":"2034-03-06","contributionMinor":[20000,2000000,200000]},
    {"id":"Mobile","costMinor":50000,"expiresOn":"2034-03-06","contributionMinor":[380000,460000,1050000]}
  ],
  "probes": [
    {"id":"Coverage","delayDays":1,"feeMinor":40000,"yes":["Rural"]},
    {"id":"Traffic","delayDays":1,"feeMinor":60000,"yes":["Urban"]}
  ]
}
```

Mobile is the best immediate choice at an expected USD 4,880. The best single test raises that to USD 8,200. Starting with Coverage, choosing Depot on yes and paying for Traffic only on no gives USD 10,500. After Traffic choose Hub on yes or Mobile on no. The lowest modeled payoff after fees is USD 9,000. Peak outlay is USD 7,000. Starting with Traffic instead produces USD 10,320. Moving exactly 18 percentage points from Rural to Urban ties those two fixed strategies. Another basis point reverses their ordering. These figures are projections under the stated joint distribution.

Each of 2–10 states is mutually exclusive and has positive probability. Together they must total exactly 10,000 basis points. Gross contributions in each of 1–10 mutually exclusive strategies are signed integers in the order of the states. Strategies remain available through the inclusive expiry date. Each of 1–4 binary probes maps the same states to observable results. Each serial test adds its delay and fee to the realized path. No branch can use a state label that the observed tests have yet to distinguish. Preserving cash has zero initial value, and stopping later retains all sunk costs. The floor applies to terminal net value in every state. Peak outlay covers all test fees and the selected strategy on a path. A finance profile can only narrow dates, spending or choices. A reserved probe or strategy is excluded. Reserving `test` excludes all purchases of information. Forecast calibration, effects outside this table and the accuracy of submitted payoffs require separate evidence.

A standalone flat JSON export also works. Supply one row per state and strategy. Include `state`, `weight_bps`, `strategy`, `cost_minor`, `contribution_minor`, `expires_on`, `day`, `currency`, `cash_limit_minor` and `floor_minor`. For each probe identifier X include `signal_X` as a Boolean and integer `fee_minor_X` and `delay_days_X`. Every repeated field must agree at its proper level. The runtime rejects ambiguous or incomplete evidence. For missing pairs, duplicate pairs or inconsistent probability mass it can propose a specific clarification after checking access.

For allocation decisions an instruction such as “Choose the best mix under all resource limits and keep 2 units of Crew free.” protects those units before any feasible mix or sensitivity is computed. One holdback can be expressed this way. An unknown, ambiguous or oversized reserve requires clarification. The sensitivity prices additional external capacity while leaving the protected amount untouched.

## Safety, optimality and regression checks

The new composition nets scenario payoffs, partitions states by signal, optimizes the remaining choices and challenges the forecast. The worker memoizes equivalent branches within one request. The independent evaluator enumerates the admissible schedules and chooses optimal terminal actions with exact arithmetic. At four probes the unpruned bound is 23,105 schedules. Ties favor fewer test nodes, lower expected outlay and stable identifiers. The maximum answer tree has 19 nodes because splitting must strictly reduce the number of possible states. Positional references keep serialization within the existing 4 KiB worker pipe. Decoding checks every reference and validates the complete output schema. Review and dispatch each compare the result with the separate evaluator.

An expected score is in minor units multiplied by basis points. Divide it by the node's probability mass to get conditional expected net value. The forecast sensitivity moves the fewest whole basis points needed for the highest valued alternative with a different first move to win strictly, keeping both policies fixed. It is a pairwise sensitivity, not a guarantee against every possible alternative. The perfect-information ceiling assumes every state can be identified immediately for free. A change of record head invalidates the old readback and requires replanning.

Run the following from `finnor-os` using disposable services.

```sh
npx vitest run tests/unit/planner-adaptive.test.ts tests/integration/planner-adaptive.test.ts --maxWorkers=1
```
