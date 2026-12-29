# Strategy review · 01

## What a decision uses

Signed actions enter the existing objective loop and retain their Work, input and reporting period. During inspection, mandate-research.ts scopes the current source versions and mandate-progress.ts includes their identities in the evidence digest. In advance-mission.ts the proposal step learns possible billing rules. The challenge step prices the alternative portfolio, then chooseInvestigation can reserve a read of a disputed quantity. The existing worker reads company metrics. A missing reading retains the incumbent. A unique supporting reading allows a conservative comparison. The Work, answers and conversation show the outcome and hold the original finance duties. Dispatches in this comparison are hypothetical. No permission to perform work or recognize cash follows from a forecast.

The meter reader accepts one company root and three current, original, company-scoped observations. Each is a JSON document with companyId, account and currency. Use the same active reporting company and currency throughout. Terms, fees, coverage and service rights must be explicit.

* The ledger contains 4–32 posted bills with a number, positive units and 1–16 lines. Up to eight unbilled tickets have a number and lines. Each line has the same 1–6 named integer or categorical attributes. No field identifies a pricing formula.
* The register contains 2–9 dispatches with ref, attributes, earliest, latest, jointService, avoidable and changeCost. The outside service remains available on each unchanged job. Avoidable is the amount cancelled on switching. Change cost includes every extra charge, liability and displaced contribution for that job.
* The tariff specifies orderBy, validThrough, jointService, unitPrice, setupCost and maxUnits per invoice. Grouping requires consent from the provider and every affected job. Solo service survives a grouping veto. This model assumes independently available service at an instant in each common window and all expenses payable up front.
* The separate reading uses an instant billed_units series on the company, keyed by the ticket number. Its one current observation must be on or after mandate acceptance and tied to another readable original source. The measurement can be tested using the native signed fixture below. A different source identity alone cannot establish external independence.

The search enumerates sums and maxima over counts and numeric fields with up to two grouping columns. It retains every exact fit within the bounded language. More than 32 fits or 32 distinct conditional schedules withhold the result. It compares unbilled tickets by attainable upside, then by the largest set of explanations still indistinguishable. With no open tickets it constructs a reconciliation from the first 32 archived lines, preferring the pair that minimizes the largest unresolved difference in attainable contribution on a feasible invoice. It uses the number of surviving explanations and the spread in units to break ties. Every comparison includes the existing service, deadlines, gross room, change costs and permission to group. This criterion concerns single invoices. It need not minimize portfolio regret. This is a question for a separate meter. It grants no right to order a trial.

The worker minimizes the charge for every changed subset over its invoice partitions. The highest surviving quantity applies to each invoice even if the highest charges come from different rules. Replacing a job once removes its old charge once. Gross replacement cash must fit after reserving outstanding commitments. The full ordinary alternative competes for the same resources. When conservative net ties, the search may change the allocation if it improves the bill under at least one remaining explanation without losing under any. The forecast keeps the conservative value. The archived charges test in strategy-meter covers the evidence choice, the unresolved tie and a binding cash limit. If the billing basis drifts, even agreement on one ticket can misprice the next one. Reject a switch without confirming the actual service terms.

## Separate operating notes

The same scoped reader can also compare one production run with a direct sale or allocate daily service bookings. See tests/fixtures/mill-ledger.ts and tests/unit/strategy-service-notes.test.ts under finnor-os for independent development examples. These are bounded English readers. Their economic concepts and accepted wording were supplied in development. Each expects a complete set of original observations for one company. Unknown charges, missing permissions or ambiguous terms withhold the comparison.

* The mill example binds a dated inventory, one available run, multiple saleable outputs, licensed buyers, delivery charges, a shared permit, disposal terms and binding quotes. The signed mill check for 01.06 changes a single fee, then removes permission. It must return to the direct sale, then withdraw the comparison.
* The service example binds a credential to a daily quantity and each job to a separate staffed slot. All costs including the first use are reserved before receipts. For 01.05, try reusing the same slot while spare credential capacity remains. Only one assignment may proceed in the forecast.

Both readers feed strategy-operations.ts and strategy-production.ts. Existing forecasting and review constraints remain. These checks do not prove recognition of unrestricted correspondence, verify third-party claims or authorize an order.

## Reproduction

Use Node 22.22.3 and both locked dependency installations. After the normal CI setup on disposable PostgreSQL 16 with vector and commit timestamps, Redis, roles, migrations, seed, fixture seam and LangGraph, run the following from the repository root. Finish generation before tests. Use an isolated service per signed suite.

```sh
npm run release:generate
cd finnor-os
REPORT_METER=1 node_modules/.bin/vitest run tests/unit/{strategy-meter,strategy-credit,strategy-production,strategy-shop-notes,strategy-service-notes,mission-allocation,mandate,mandate-answer}.test.ts --maxWorkers=2
node_modules/.bin/vitest run tests/integration/pe-objective-world-scope.test.ts -t 'learns the invoice basis|reprices a firm invoice|protects a refusal outlet|reconsiders a joint run|rebuilds a mill comparison' --maxWorkers=1
FINNOR_MOUNTED_METER_REVIEW=1 node_modules/.bin/vitest run tests/integration/pe-objective-world-scope.test.ts -t 'learns the invoice basis' --maxWorkers=1
```

For the browser set FINNOR_TEST_CHROMIUM to a working Chromium executable. Keep FINNOR_PE_OBJECTIVE_EVIDENCE_DIR outside Git. To repeat a row run its entire named file using the command above. M, P, C, A and G refer respectively to strategy-meter, strategy-production, strategy-credit, mission-allocation and mandate under finnor-os/tests/unit with suffix .test.ts. S is the signed file in the second test command.

## What could falsify each check

All full outcomes remain OPEN. The middle columns describe bounded development checks that passed, including where they stop. A commercial or independent outcome requires separate evidence.

| ID | Test path and expectation | Negative control | Remaining test |
|---|---|---|---|
| 00.02 | S invoice basis picks an informative ticket from ordinary sheets. M also constructs a pair without a ticket. | Remove consent and retain existing service. | Unscreened work and a creator-blind move |
| 01.01 | G retains a permitted estimate with 988 billion still uncovered. | Reserve the activity and restore the full gap. | A second funded search after a verified first gain |
| 01.04 | M whole schedules price two distinct quantity laws at multiple loads. | A higher rate or tighter per-invoice cap removes the switch. | Measured yield, ramp, losses and downtime across volumes |
| 01.05 | P missing shift sets a maximum incremental cost. | Remove the required input and give no credit. | Identify a control target and verify post-close capability |
| 01.06 | P two individually losing orders pay for one run. | S joint run withdraws the right. | Verify both counterparties and compare a replacement contract |
| 01.07 | P gross working capital holds all early costs through refusal. | A funding cut invalidates a contingent schedule. | Originate financing, test default and simultaneous collateral calls |
| 01.08 | C marginal invoice compares retroactive and prospective prices. P later channel preserves access. | Uncovered clauses and missing capacity remove the estimate. | Actual risk sharing, channel uptake and competitive response |
| 01.09 | M disputed unit and S invoice basis direct a paid read. | A reading outside all predicted values vetoes the change. | Independently operated experiment with a capital consequence |
| 01.10 | M keeps separate bookings when grouping alone is denied. | A closed service window also blocks the solo change. | Independent verification of a changed legal or physical limit |
| 01.11 | M whole schedules compares the result with a simpler informed enumerator. | A tie cannot support a novelty premium. | Sealed expert alternatives and repeat field evidence |
| 03.01 | M competing grouping explanations give different decisions on one ticket. | A copy or another company cannot settle the dispute. | Distinct teams with independent assumptions and measured decisions |
| 03.02 | C reprices a marginal order including existing sales. | Lose the retrospective credit and the order loses money. | Incremental untreated demand, returns and repeat buying |
| 03.03 | P preserves identical early work through a delayed answer. | A reply too late for use removes the option. | Observed technology qualification and adoption delay |
| 03.04 | P missing input computes cost to tie a live alternative. | An alternative worth more removes the lead. | Bidder response, control premium and an actual walk-away |
| 03.06 | M independently enumerates every covered and unchanged job. | Split service windows and rate changes move the choice. | Verify realized throughput, defects, queues and spillovers |
| 03.07 | M derives a shared billing relation and compares single bookings. | Change the observation alone to select the incumbent. | Independently discovered cross-business dependencies |
| 03.08 | P count test rejects stale or self-sourced objections. S joint run replaces a contradicted plan. | A foreign count cannot defeat it. | Independent adversarial grading of needless and missed vetoes |
| 03.10 | M tests dissimilar metering laws on the same fields. | The informed rival recovers the value. | A novel cross-domain forecast surviving actual rival response |
| 08.08 | P preserves the common work up to each of two reply dates. A reprices a lost substitute. | Reverse a right or move its decision too late. | Observe a shock after a real binding commitment |

## Comparative result and research failure

REPORT_METER prints all 512 designed cases. The two families have 256 cases each. There were 36 and 44 positive changes worth 228 and 291 modeled dollars. Removing the biggest single gain of 23 leaves 496. Every other case is retained. The scorer independently places each job on an eligible invoice or its existing service. For each case it charges the positive difference from that witness. Infeasible service fails the check. No witness was exceeded. Aggregate measured loss was zero and the informed exhaustive rival also lost zero. The target of at most 1% of a positive material rival loss is **OPEN**. The 100× company profit comparison separately lacks external adoption, attributable profit, a defensible untreated outcome, matched full economic costs and independent replication.

The ability to synthesize and price a billing rule improved the available comparison. A conventional solver given the rule can recover it. The claim that this trial requires a uniquely superior solver failed. The grammar, input roles and permitted actions are supplied by developers. A fresh discriminating test should change only the charging basis while preserving the complete operating book and rights, and measure the subsequent invoice with an independent operator.
