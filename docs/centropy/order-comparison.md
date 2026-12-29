# Comparing order schedules in a profit mandate

The owner sends an economic objective through the usual actions or objectives route. With an accepted reporting basis and scoped operating records, the worker can discover that two orders cover the cost of a shared run even though neither can do so alone. It can instead keep the direct sale, seek a count or compare a paid check while other work continues. Reopen the same Work to review the forecast, conditional shortfall, next check and outstanding proof.

## Where the facts come from

`inspectMissionTx` reads the latest accessible, tenant-scoped observations for the accepted root. The comparison needs owner access to the company, world state and evidence. The tenant observation must identify the company and reporting currency. Scope every chunk of a register solely to that root. Use a new immutable version for a correction. An ordinary Work evidence submission supplies the financial perimeter, funding limits, liquidity floor, commitments and reserved decisions. It cannot submit a strategy comparison.

The operating snapshot contains `companyId`, `currency`, `validUntil` and one or more of the following tables. Dates are instants, money is a decimal string in reporting currency, and quantities are whole units. The parser also accepts flat `rows` with mixed order, shift, movement and contract records. The column mapping and limits are in [strategy-operations.ts](../../finnor-os/packages/orchestration/src/strategy-operations.ts).

| Table | Required facts |
| --- | --- |
| stock | One free balance per item. In flat rows, on hand less allocated and quality hold also works. Use slot-specific items for scarce operator time. |
| batches | One opportunity to run with an ID, start, finish, term, all-in incremental cost and gross cash outlay. |
| movements | For each batch in that version, negative issues at start and positive usable receipts at finish. Use separate items for distinct grades. |
| orders | One indivisible delivery per ID with item, units, ship date, settlement date, term, total proceeds, cost and outlay. |
| terms | An ID, expiry and open, revoked or pending status. A pending term also requires a decision date, cost to check and estimated acceptance in basis points. A separate access fee is charged once per used term when specified. |

Include displacement, conversion, downtime, losses, transition and continuing liabilities in the relevant charges. Exclude the separately stated access fee from line charges. Include refundable working capital in outlay. The model holds all outlays and dated obligations against available funding without recycling forecast proceeds. Include only optional, incremental deliveries in the order register. Account for binding obligations before estimating free balances. This calculation cannot establish that the supplier correctly measured any of these quantities.

## Decisions and limits

- The worker searches timed combinations of whole runs and orders. It compares the best immediate plan with waiting for one uncertain term, including refusal and loss of the fallback during the delay. It also tests which work can continue during that check. Both outcomes must contain exactly the same deliveries and starts through the answer time. Refusal keeps the expenses of those early commitments even if none of the resulting output sells. Reserve the larger gross outlay plus the check. The minimum acceptance rate must beat both the immediate schedule and the eligible existing portfolio. The source estimates are assumptions. A fixed fee ceiling describes the order book with and without that right.
- For two eligible pending checks, the worker also prices requesting both up front. All four outcomes retain identical commitments through the first reply. Work through a later second reply may depend only on the first answer. Both fees and the largest possible gross outlay must fit the available funds. The two marginal acceptance rates bound the chance of two grants. The worker evaluates both ends of that interval and keeps the joint plan only if its lower forecast improves on every immediate and single-check choice. The rates do not establish independence. Deferring the purchase of the second check and larger joint sets remain outside the comparison.
- A separate bounded reader looks for a firm order population, pooled supplier terms, service charges and a dated prepaid offer for one company in the next fiscal year. It can also reconcile two separate final rosters when a single pooled agreement explicitly covers two distinct locations. A duplicate location, a missing partition or a recognized withdrawal in a later record invalidates the price. It compares the complete invoice with and without the order, including any credit on prior commitments. It requires unambiguous quantities, per-unit charges, available capacity, a stated cutoff and a compatible currency. Missing or conflicting terms can withhold the comparison. The supported language is limited. A supplier must confirm actual eligibility before any commitment.
- The incumbent opportunity portfolio competes as a whole. Without evidence of independence the worker never adds it to operating proceeds. A lead about a missing input gives its deadline, cost to tie and room for additional cash. A lead about an unused output gives the net sale needed to tie. Neither lead contributes to the forecast.
- A matching current company metric uses the item as its key, frequency `instant` and unit `available_units`. A separate authorized source and version are required. The metered world read can refute any opening balance needed in either outcome, even one used only after refusal. The worker applies all observed shortages together. One bounded reconsideration then challenges the surviving orders and incumbent under the same policy. Supporting counts do not verify deliveries. A new evidence version signals review. A measurement posted later without a new evidence signal may need the next scheduled review.
- The comparison admits up to eight current root sources, 64 KiB per register, 64 balances, 32 terms, 32 combined orders and runs and 128 movements. The two searches share at most 32,768 decision nodes. For adjacent orders with identical units, item, contract, ship and settlement times, keep two choices at each quantity and affordable cash level. A lower-margin choice can win with tighter funding. Both enumeration and subsequent combinations draw on that limit. An incomplete feasible search cannot displace the incumbent. An incomplete search for one missing input suppresses that lead. A rejected register does not block the existing mandate path.
- The output authorizes no spending, buyer contact, reservation, production, dispatch or profit credit. An operational record is a conditional forecast. The existing independent finance checks still control completion.

## Reproduce

Run from `finnor-os` after the repository's CI dependency setup. For signed tests use **disposable** PostgreSQL and Redis with the CI migrations, seed, vertical fixture and LangGraph setup. The integration fixture changes SQL test roles. Supply `DATABASE_URL` and `REDIS_URL`. Check that the named case executed.

```sh
node_modules/.bin/vitest run tests/unit/strategy-production.test.ts tests/unit/strategy-credit.test.ts tests/unit/mandate.test.ts --maxWorkers=2
node_modules/.bin/vitest run tests/integration/pe-objective-world-scope.test.ts -t "reconsiders a joint run|protects a refusal outlet|reprices a firm invoice" --maxWorkers=1
```

For browser coverage install the root dependencies and set `FINNOR_TEST_CHROMIUM` to the Chromium executable. Set `FINNOR_PE_OBJECTIVE_EVIDENCE_DIR` to a new private output directory. Repeat the last command with `FINNOR_MOUNTED_PRODUCTION_REVIEW=1`. Each test signs in, sends the instruction, reopens the conversation and checks the withdrawal after a conflicting count. Run the two cases separately with fresh evidence directories to preserve both browser receipts. Keep captured traces outside the repository.

See the [billing comparison and review tests](strategy-review-r5.md) for the alternative built from billed quantities.
