# Centropy 05 • Reviewing a strategy on one Work record

> Generate $100 million in additional net profit across my portfolio over the next twelve months. Preserve liquidity, respect existing obligations and operate within your approved authority.

The examples below use controlled records. No field profit, production authority, customer consent or 100× result has been established. The reporting unit is incremental net profit in USD cents. The owner record supplies the baseline, comparator, cost policy, calendar, opening and held balances, liquidity floor, dated obligations, approval and loss limits, and reserved decisions. Missing material records put the comparison on hold. The rolling and fiscal calendars are separate inputs.

## The decision and what changes it

| Plan | Gross benefit | Incremental costs | Conditional gain | First period | Second period |
| --- | ---: | ---: | ---: | --- | --- |
| Leave capacity idle | $0 | $0 | $0 | Free | Free |
| Existing plan A | $180,000 | $21,000 | $159,000 | A | A |
| Joint plan | $275,000 | $28,000 | $247,000 | B | C |
| B unavailable until the second period | $275,000 | $28,000 | $247,000 | C | B |

The independent gauge record makes B eligible. B and C leave $72,000 cash against a $60,000 floor. Their $247,000 modeled gain leaves $99,753,000 to the stated goal. A is the strongest different rejected plan. A verified $88,000.01 improvement in A alone would put it ahead on net gain. A much smaller cost change can also reverse the decision. B and C exhaust the $40,000 downside limit when B's opportunity cost reaches $12,000. One more cent disqualifies the pair. A corrected negative gauge reading also restores A.

The search constructs starts from resource records. Every proposed schedule goes through the independent S5 verifier including outstanding uses, cumulative prefixes, covenants and unknown outcomes. The ledger separately tests dated cash obligations without relying on future revenue. Candidates sharing a recovery or a supply method cannot both take credit. An incomplete search retains its checked incumbent and withholds a global ranking. Missing resource evidence makes the result inconclusive. In the separately tested payroll shortfall, even idle violates the floor. The target remains unchanged.

Two hypothetical $12B opportunities compete for one exclusive input. The matched S4 target uses 10% of a separately registered $200B revenue baseline. The signed finite model and independent four-subset enumeration agree on $12B. At least $8B of a $20B target or $988B of a $1T target must come from elsewhere. These statements apply only to that pair. Expiry, interruption, or a different input invalidates the outside-gap claim. A permitted supplier probe revealed a second shift in a separate fixture. Replanning held the original target and invalidated the old proof for that larger universe.

The 100× comparison uses the same metric with a declared hypothetical $159,000 benchmark and a $15.9M hurdle. The benchmark is an assumption. The proposal cannot establish attribution.

## From failure to offer

In the service fixture, accounting repeatedly repairs invalid remittances after close. The operator joins this failure to registered buyer demand for checked reconciliation. It packages intake, reconciliation, delivery acceptance and support. For two units the economics are as follows.

| Choice | Who benefits and who bears the burden | Conditional net | Evidence that changes the decision |
| --- | --- | ---: | --- |
| Manual repair | Accounting bears two corrections, distributor receives the corrected file | $2.00 | Rework costs differ from $4 per unit |
| Changed contract | Submitter bears rework before acceptance, with a 14-day collection delay | $5.50 | Submitter refuses or financing exceeds the allowance |
| Product redesign | Pre-import validation shifts correction to the submitter | $6.00 | Invalid records still post or validation costs change |
| Supported service | Buyers get checked files, the operator carries support and refund exposure | $7.00 | One of two buyer limits falls below $10 or consent lapses |

The service has $10 price and $6 direct lifecycle cost per unit with $1 setup. The redesign is the strongest rejected alternative. A $1.01 increase in its net benefit alone would put it ahead. The separate commercial engine also tests entry, fixed and receipt-dependent payments through early, late and absent collection. An outstanding contingent payment survives a missed receipt.

A distinct authenticated W4 trial exercised offer, delivery, collection and refund on one Work record. The synthetic one-cent receipt was fully reversed. All four effects had independent identity readback after the recipient restarted. Warranty support remained due. Zero independently eligible acceptances and 13 missing cost categories keep profit unknown. A separate loss test stops new exposure and retains delivery, warranty and refund duties.

## Integration and limits

Import `proposeStrategies`, `compareStrategies` and `advanceStrategyWork` from `@finnor/orchestration/strategies`. The strategy context is server-owned. It supplies source permissions, combined-use rights, the S5 snapshot, clock and evidence. Optional commercial terms, a W4 program and originals, a signed ceiling and a registered revenue mandate are separate inputs. A proposal carries no execution, contact or reservation grant.

The authenticated development route is `POST /api/company-brain/economic-orchestration-strategies`. It accepts the root, Work and input IDs, source ID and deadline, with optional observation source IDs and a node cap. The primary source holds a compact JSON string under `strategyV1` conforming to `strategyBook`. Its baseline and comparator are named fragments of that record. The same-root review accepts only the internal review right. Cross-company and paid experiments require other verified owner ports. A separately authorized `strategyObservation` names the exact Work input, book version, test, option, verdict and expiry. W1 reads the current version again and S5 rechecks the allocation digest. See `scripts/p2/strategy-story.mts` for the complete request and source shapes.

Each call to the Work continuation handles at most one read, charging the prior grant before dispatch and reconciling lost results by fingerprint. Durable scheduling, custody of the checkpoint and authorization belong to the supplied owners. The HTTP adapter runs a bounded review on request. It does not install background jobs or enable production execution. No private owner ledger or real buyer population was provided.

## Verification

The initial checkout on main matched commit `89e125b0a3242c83df7f3ffeddd1ec2d076319e7` and tree `d78f83be9a6f4477f40bb13c376ac023eb380694`. There were no prior edits or base drift. Use the repository toolchain in `finnor-os` and fresh evidence directories. The native W4 journey requires the repository's S3 and S5 runtimes.

```bash
node_modules/.bin/vitest run --maxWorkers=2 tests/unit/{growth-selection,strategies,strategy-discovery,commercial-choices,commercial-inquiry,commercial-financing-review,commercial-intake,enterprise-field-programme,field-programme,field-programme-evidence,revenue-profit-target,operating-profit-policy,operating-profit-allocation,operating-programme-search}.test.ts
run_dir="$(mktemp -d)"
FINNOR_STRATEGY_NATIVE=1 FINNOR_P2_EVIDENCE_DIR="$run_dir/owner" node --import=tsx scripts/p2/run-e2e.mts
FINNOR_W4_EVIDENCE_DIR="$run_dir/contracts" node --import=tsx scripts/w4/run-contract-e2e.mts
FINNOR_W4_REFUND=1 node --import=tsx scripts/w4/run-native-e2e.mts --output "$run_dir/refund"
```

The native W4 smoke scope leaves the wider structural matrix, mounted browser journey, independent installation and external field qualification open. The separate 1,536 MiB W4 semantic runner exhausted its heap. Full-project TypeScript verification with additional native script entry points was run separately.

## Cloud continuation for business discovery

The signed development journey uses the following owner mandate.

> Increase incremental net profit by $1T over the next twelve months. Protect liquidity, current obligations and reserved decisions. Show verified cash separately. Bring me only decisions that require my authority.

The existing Company Brain strategy review accepts original IDs only. The W1 source can contain a strict `strategyV1` book with a `field` of observations in place of legacy needs and methods. Supply requests, losses, assets, transformations, rights, price terms and calendar records. The server resolves the Work instruction and S5 cut. Use `proposeStrategies(book, serverContext)` for derived choices and `compareStrategies(book, serverContext)` for the comparison. No fixture supplies a preferred plan.

The field search follows missing inputs through at most eight transformations. One chain uses the whole work window and incurs its quoted lot charges once. Resource aliases combine before the canonical check. Cash includes all committed charges, backed obligations and any exercised capacity fee. Prospective receipts cannot fund today's commitments. Opportunity costs reduce economic value separately. The internal remedy yields no external receipt. The comparison covers at most one conditional capacity lot, one amendment and eight information channels. Known rates are integer basis points. A survey alone cannot price a signature. The exposed instances have no cross-company sharing. The search keeps up to 32 tied schedules for the selected portfolio and a different rival. A conflict, missing cut or search limit prevents reliance. A narrow search does not bound the wider economy.

In the workshop example, the existing remedy is worth $4,400. A courier's request connects graded offcuts to fitted returns, worth $8,200 conditional on acceptance. With separate permission to reuse patterns, a depot's request makes a $6,000 file license possible on the same bench. Removing offcuts selects that license. Losing depot consent restores the repair. An authorized $20 gauge check would challenge the first route. A $5 release check would challenge the second. Neither test ran against a customer. Stop at a failed test, a missing right or loss of the margin over the next feasible use. Verified cash and recognized profit remain unknown.

The server-only assignment entry is `reserveStrategyCapacity(owner, originalReviewRequest, binding, signal)`. Pin the original V5 allocation branch request key with `assignmentCapacityKey(revision, generation, deadlineAt)` before evaluation. The binding includes the same plan revision, positive generation, V5 evaluation ID as budget parent and proposal ID. The authorization path reads branch and proposal custody, uses the V5 dispatch key, checks the recorded compute debit, then binds the current source, exact occupancy envelope, rights and S5 certificate under the existing commit fence. Only an authorized dispatcher handling the original in-flight command can invoke it. A reviewer cannot create a dispatch. No automatic resubmission is allowed. Reconcile earlier attempts separately. The live V5 dispatcher has no connection to this new guard in this checkout. Positive assignment through 06 and current effect authority through 07 remain unverified. No service candidate can reserve.

The W4 independent check rebuilds covers from required outcomes and solves from the buyer population under the original support, delivery, money and consent constraints. It rejects feasible but inferior complete submissions, an empty offer set that drops feasible work and unsupported completeness at the cap. Explicitly partial incumbents still require continued search. No check confers admission.

Run the daily and hourly signed fixtures in separate disposable databases because their S5 calendar units differ. Both repeat the prior development acceptance case. Pick empty evidence directories and use the existing toolchain.

```sh
FINNOR_STRATEGY_NATIVE=1 FINNOR_P2_EVIDENCE_DIR="$run_dir/daily" node --import=tsx scripts/p2/run-e2e.mts
FINNOR_STRATEGY_NATIVE=1 FINNOR_STRATEGY_CREW=1 FINNOR_P2_EVIDENCE_DIR="$run_dir/hourly" node --import=tsx scripts/p2/run-e2e.mts
node --import=tsx scripts/s5/test-slot-contention.mjs
```

This is a local development result. The private coordinator, shared Ports revision and peer-owned assignment, accounting, observation and assessment paths were unavailable in Cloud. Retain the preceding evidence. No 100× or field-profit inference follows from the development measurements.

## Cloud follow-up on shared inputs, pricing and inspections

Use the same signed `POST /api/company-brain/economic-orchestration-strategies` operation. Read `review.field.answer` first. The amounts in `ownerBrief` and `strategyTree` are minor currency units unless a denominator is specified. `ownerBrief.attention` isolates the immediate request for permission. A quote, conditional plan or empty permission queue never grants authority. Stop on an incomplete search, a missing right or a changed original.

### When a group of small orders can pay for one expensive operation

An activity with no input can carry a structured `reuse` record with evidence, a right and a use limit. Free text cannot establish that right. The same permitted upstream lot in the same interval may serve several one-unit downstream orders. The planner reconstructs its resource load and direct, displacement and liability charges once, then charges each derivative in full. An unshared use still bears the whole setup cost. A release to make two copies cannot support three. The native reservation guard rejects these experimental opportunities and conditional policies.

For a complete comparison, `ownerBrief.payments` gives buyers, beneficiaries, sources and standalone net values. `sharedLots` gives the common input and which charges were counted only once. For one shared source and two to eight distinct external buyers on fixed terms, `terms` gives the best use without the source, the smallest viable groups and a separate limit for each relevant set of price reductions. To keep a strict lead, the sum of discounts to the buyers in each rule must remain below its headroom. A tie requires review. The proportional limit is rounded down to whole basis points. Recompute the decision when delivery, rights, terms or capacity change.

In the signed archive example, a single registration supports raised-line artwork, restoration tooling and lettering. At original quotes every standalone order loses money. All three together yield a conditional $12,000 after $12,000 of costs. The strongest pair yields $6,000 and the independent film license yields $3,200. Combined cuts of $4,000, $4,000 and $1,000 leave $3,000 and switch the preferred use to the film. Neither the $18,000 of duplicate charges avoided nor any forecast receipt is booked as income.

### What an observation is worth

With a supplied joint frequency table for the current operating terms, the planner considers stopping at every step. It uses up to 16 possible outcomes and eight potentially failing activities. Each terminal schedule must be feasible in all outcomes still indistinguishable on that path. Only exact pass or fail signals are modeled. Costs, permission requirements, worst-case net, time and alternative first questions remain explicit. Economic timestamps are compared to the source clock. The request deadline is checked on the wall clock. A survey still cannot stand in for a signature. Both the acceptance and refusal portfolios are re-optimized after withholding a question fee.

`strategyTree.sensitivity` holds the chosen checks fixed and finds the smallest adverse shift in probability that erases the lead over skipping all checks. Its witness moves probability from the best-paying paths to the worst. Exact fractions are retained. `firstAdverseBps` rounds the crossing up to the first whole basis point. A different policy may be preferable sooner. This diagnostic neither estimates the true probabilities nor prices events outside the supplied distribution.

In the separate uncertain example the sign maker quotes $4,800. A $90 distortion check comes first. Only a pass makes the $30 raised-line proof worth asking about. A failure preserves the film license. A valid already-recorded observation replaces the first hypothetical check at the next review. The earlier fee is not presumed paid. A record for another Work input cannot settle a question. The server accepts one authorized observation per request and never buys a test.

### Source and search limits

`strategySourceSnapshot` in `strategy-native.ts` keeps the original single-value format when possible. A larger book uses a digest and four bounded sections from one source version. A missing section, different witness or digest mismatch blocks release. The W1 limits remain six requirements, 8,192 bytes per value and 65,536 bytes per snapshot. Release rechecks W1, rights and the S5 snapshot even when no eligible evidence read calls for preliminary discovery. In that case `priorBest` is null and `costs.initialNodes` is zero. Both phases share the original node allowance.

For at least six existing, single-resource, single-window orders without shared lots or a required set of feasible alternatives, a fractional upper bound can rule out branches strictly below the runner-up. Ties survive. Other cases retain bounded search. For each physical vector on the same synchronous cut, exact integer totals enter the existing S5 rational verifier. The comparison still evaluates each plan's charges, commitments and windows. Incomplete evidence or exhausted allowance leaves an unresolved tail. No search here certifies a bound on unobserved opportunities.

Use the same daily and hourly commands above with fresh disposable evidence directories. The development journey also checks the retained prior example, removal of a route, simultaneous concessions, fewer rights, adverse and irrelevant edits, malformed sources, unrelated evidence and signed pass and fail observations. The result remains a local review until the private coordinator and downstream owners can provide an independent integrated replay.

### When a prospective buyer leaves

A withdrawn buyer blocks that sale. A non-contact measurement of the underlying asset may still be informative for another buyer when the only blocker on the former route is demand or consent. The diagnostic retains its own permission requirement. The planner excludes a contact check on that barred route and does not override a withheld method. A signed example changes the sign maker's consent and the joint frequencies. An independent $5 index check then identifies the foundry condition. Changing the check to require buyer contact restores the $90 geometry check. No data from that buyer is requested.
