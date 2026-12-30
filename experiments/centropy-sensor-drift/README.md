# Centropy sensor drift experiment

This standalone Python replay tests whether independent physical records should change a dispatch decision. All devices, people, roles, ledgers and costs are synthetic. It runs locally using SQLite and never connects to a production provider. It has no effect on the installed Centropy application.

## Reproduce

Run from this directory with Python 3.11 or newer and SQLite support. The scripts use the standard library.

```sh
python3 -B -S -m unittest discover -v
python3 -B -S -m lab.export run
python3 -B -S -m checks.verify run
```

Open `run/report.html` for the interactive comparison. Inspect `run/trials.jsonl` for raw historical observations, `run/drift.json` for policy prices and outcomes, and `run/equipment.json` for the dispatch veto and the retained blind spot. The unmonitored comparison also emits `trace.json`, `comparison.json` and `outcomes.csv`. See [the input contract](CONTRACT.md) for the stdin interface.

The previous arm reconstructs the earlier policy with monitoring disabled. Local release verification checked its decisions against the preceding standalone executable on all ten monitored inputs. The original v0 control follows posted policy. The public development fixtures must stay outside any independent evaluation. The second calculator provides a local cross-check. No field outcome or attributable profit is claimed.

### Why equal accuracy can require opposite decisions

In both measurement windows the controller says it remains perfectly calibrated. The optical switch uses seconds and the load cell uses milliseconds, each on a separate registered time base. Their readings must agree after exact conversion. Every scheduled trial must be present, including jobs for which no van was booked. A copy cannot add a vote. Missing, conflicting, stale, related or unauthorized evidence suspends that channel. The controller supplies no drift flag.

| Next-job development condition | Previous net | New net | Monitored choice |
|---|---:|---:|---|
| Healthy | $85.16 | $85.06 | Hold and ask |
| 75% accurate, symmetric errors | $59.16 | $59.88 | Take local work |
| 75% accurate, all errors promise early release | $53.16 | $59.88 | Take local work |
| 75% accurate, all errors miss early release | $65.16 | $65.06 | Hold and ask |
| Last eight blocked trials all reported early, fault persists | $21.16 | $59.88 | Suspend sensor |
| Error frequency increases across eight cohorts | $53.16 | $59.88 | Suspend sensor |

A false early reading gives up $60 and loses $100 on the van. A false late reading gives up $100 of incremental opportunity. With balanced states, 80% replies and the monitored tariff, the expected contingent value in dollars is 85.06 − 40 × false-late rate − 64 × false-early rate. Each rate is conditional on the corresponding physical state. A monitor that uses only average accuracy loses $5.18 in the false-late-only scenario.

**Matched resources.** Every arm receives the same opportunities and the same one-active-read limit. The scheduled records are already available locally. The simulated incremental cost of processing them is 10¢ per monitored decision, including the fixed passive interface where present. Acquisition, compute, delay, displacement, failure and rescue use the original tariff. The ignored-audit arm pays the fee but uses the nominal reading. The pooled rule uses the aggregate measured rate. The fitted calibration stump uses empirical correctness by physical state with the same pricing tools. The previous product and immediate local policy do no audit and avoid its charge. The scenario weights and separate next-job error frequencies are explicit test assumptions. They never enter planning.

| Ten-case equal-weight mean | Net |
|---|---:|
| Immediate local | $59.98 |
| Previous executable | $61.82 |
| Ignore audit after paying for it | $61.72 |
| Pooled accuracy rule | $61.97 |
| Equipped calibration stump | $62.79 |
| Monitored candidate | $67.35 |

The $5.53 difference versus the previous version depends on this case mix. For a healthy device the previous version saves 10¢. When bad calibration is known in advance, immediate local work also saves 10¢. The test matrix deliberately includes both kinds of loss and gives no estimate of real-world prevalence.

### Statistical and economic checks

The fixed design compares two chronological blocks by physical class. For each of the four binomial proportions, two exact tails at 0.002 give outward-rounded accuracy bounds. A recent upper endpoint below its prior lower endpoint signals a decline. Two more one-sided conditional hypergeometric tests per class examine errors over the last eight and the last half of the recent observations. Concentration at either horizon suspends the stationary model. Changing only the case mix does not trigger the alarm in the replay. An overlapping interval means insufficient separation, never proof of health.

The planner enumerates every binary action map under each hold choice and evaluates the four corners of the accuracy rectangle. The lower envelope is conservative. In the 80% forward case the initial rectangle-only method declined to ask and lost $4.38 relative to the point policy. The new method also tests one fixed policy nominated by the contract and nominal channel, independent of the sample residuals. It must support at least one cent more than the best immediate action.

For that policy the expected loss is a linear function of the two conditional error probabilities. Under the null that loss reaches or exceeds the available headroom, the chance of observing a weighted loss this small decreases as either error probability increases. The worst case lies on the null boundary. The code covers that entire segment with rational intervals and bounds each part at the lower-left corner using exact integer binomial sums. Every bound must be at most 0.025. Unresolved covers fail closed. The separate checker reconstructs the error costs and recomputes these sums by consecutive mass ratios, checking all interval joins. This recovered $64.26 versus $59.88 in the borderline replay. The certified floor there is $59.89, distinct from the forward score.

A union bound gives 12 × 0.002 + 0.025 = 0.049 for the nominal statistical error allowance per instrument at one fixed look. This assumes independent, stationary Bernoulli errors within each class and window, trustworthy reference systems, fixed terms and an applicable forward regime. Repeated looks, multiple instruments, undeclared common causes, engineered stress trajectories and unknown deployment conditions lack that guarantee. These cases were used during development. There is no unseen validation claim.

### Current evidence and the remaining counterexample

The separate interlock experiment starts with clean scheduled history. The same favorable answer and durable intent precede each physical check. X1 records engagement at minute 2. A nine-minute minimum implies earliest release 11, after the required minute 8. The system withdraws the intent, requires reassignment, retains the original cutoff and spends $20.14. A missing check also fails closed. In another fork eight permitted corrections arrive after restart. A 12¢ review finds a recent cluster, withdraws the intent and leaves $39.74 net. Both paths produce zero provider writes.

**Strongest remaining counterexample.** In `equipment.json`, `admit` and `blind_spot` have identical events through dispatch. The latch permits a minute 4 release but cannot establish it. The recipient later records minute 27 in one case and 38 in the other. The latter loses $113.14. The verifier checks their pre-dispatch histories for exact equality. No policy can distinguish these two jobs from the available evidence in time. A different independent pre-cutoff measurement or an economically different reservation contract would be necessary. No such live evidence, authority or price was supplied.

## What the original pair establishes without a monitoring contract

The fixture names no preferred sensor. [lab/replay.py](lab/replay.py) uses a clean interpreter with only the product package, one common stdin stream and no scenario argument. It obtains a single precommitment, then forks it. No business-specific bit exists in that call. A reversed-input run, renamed keys, a decorative ink note, future records and a moved bottleneck test the boundary. One controller-restricted source and a slow archive are excluded.

The finite network takes the maximum of prerequisite release minutes, adds four minutes of packing, then adds 18 minutes of transit. The minute 30 contract makes minute 8 the latest possible release for either input. The label signature is available at 2 or 5, so it cannot flip the decision. The returns desk has no path to delivery. The feeder’s two explanations have distinct falsifiers and physical implications.

| Bay clock report | Earliest and latest arrival by van | Direct contribution before decision costs | Chosen alternative |
|---|---|---|---|
| 4 | 26–27 | $160 | Book the van |
| 16 | 38 | −$100 | Keep $60 local work |

The two feeder states have equal synthetic mass. The direct booking pays $260 times the chance of success less $100, so it beats $60 only above 8/13. A blind van booking nets $29.98. Any randomized blind mix is bounded by its best pure action, $59.98. Waiting one minute without information nets $58.96. Holding and waiting through minute 5 nets $50.96. The same check with no hold nets $59.16.

**Cost calculation.** A decision call costs two cents. Holding costs $4 in displaced capacity. The reading costs $6. Delay costs $1 per minute. A three-minute successful check costs $13.04 including two calls. The fast and blocked branches net $146.96 and $46.96, averaging $96.96. Timeout adds two minutes, $2 for the failed attempt and $5 for rescue, leaving $37.96. The assigned 80% timely-reply rate gives 0.8 × $96.96 + 0.2 × $37.96 = $85.16. The break-even timely-reply rate is 1,101/2,950. The simulator splits misses equally between silence and late replies. Both use the same timeout action.

[checks/economics.py](checks/economics.py) imports no product code. It enumerates legal edge permutations, simulates clock ticks and prices the best action within each observed information set. A different calculation by the same author offers a cross-check. It cannot substitute for an independent evaluator.

## Original fifteen-case comparison

All arms see the same records, legal offers, $160 spend ceiling, five-minute booking cutoff, one-read maximum, deterministic decision-service tariff and contingent response costs. Computation is billed per decision call, including model fitting within the call. This is a synthetic service tariff, with no claim about measured inference costs. The injected refusal costs another $5 in the separate operational replay. The matrix does not blend those deliberately injected faults into normal service probabilities.

| Arm | Mechanism | Pair net | Equal-weight mean across 15 scenarios |
|---|---|---:|---:|
| Frozen local v0 | Follow the queue policy and stop if local margin is nonpositive | $59.98 | $55.98 |
| Simple rule | Find the cheapest sensor capable of flipping the conditional choice, fully price that one and compare with acting | $85.16 | $69.27 |
| Equipped single model | One weighted multi-output regression stump fit to public simulated action payoffs. Its chosen split receives the same price, route, reservation and fallback tools | $85.16 | $70.42 |
| No reading | Same action and route search with acquisition disabled | $59.98 | $61.91 |
| Candidate | Compare the net decision value of every authorized observation with and without the option | $85.16 | $70.85 |

The single model is a fitted local decision tree. No authorized language-model endpoint or local LLM weights were available. The means describe these deliberately constructed cases only. The simpler rule ties on 14 of 15. Use it where a single candidate can flip the action, including the original pair. The candidate's gain comes from considering competing readings. In `mirror` the cheaper measurement fails to repay its cost and the rule stops early, leaving $23.66 on the table. In `exchange` the stump picks the larger predictive split but its $35 fee consumes the gain. The candidate uses the other sensor and earns $6.388 more. The candidate never exceeds the best comparator chosen separately in hindsight on each row. Removing observation eliminates $25.18 of expected value on the original pair. The loss file retains the −$113.04 result when a second gate blocks a booked trip.

The studio transfer changes terms, vocabulary, operation and decisive input. The planner requests the licence log. In `broken` even the earliest arrival misses the new deadline. The planner forgoes a useless read. In `stop` every active alternative is negative. The two-leg `relay` case has no supplied end-to-end winning route. Direct service misses by 3–7 minutes. Composing two compatible offers through a crossdock makes delivery possible at 25–29. Sellers are offered $52 and $59 against declared floors of $45 and $55. Both have simulated consent. The test rejects capacity loss, consent withdrawal, a failed floor, a disconnected leg, resource reuse or an unqualified operation. The local register separately checks simulator qualifications on dispatch. A real operation would need external approval and an actual adapter.

## Evidence and controls

The synthetic lead changed the recorded proposal after seeing H4. H8 corroborates it. H5 is a dependent copy. H6 shows the trainee used the pending queue entry before H4 was visible to that role. H0 and H1 identify the controller’s veto. H9–H12 join physical performance, contract and posting. This is an instrumented replay. There were no interviews. For J8, H13 and H14 expose work outside the visible queue. H15 is an informal exception, H16 and H17 conflict, H18 is quarantined as ambiguous, and the unauthorized record is absent from the exported history. H21 revises the conflicting record later and invalidates the copied H20. No misconduct inference follows.

The SQLite register saves prospective registration before exposure, charges the hold and read atomically, binds each reply to a fresh request, checks current authority at dispatch, and stores a durable intent. A separate local SQLite provider allows a crash between the two commits. Reconciliation compares load, route, endpoints, quantity, booking minute and price with an independent read. Missing or duplicate observations remain on hold. An unresolved child blocks closure. An acceptance requires the recipient source, possible arrival time, quantity and revision. A memo earns no cash or profit. In a correction stress test the late scan reverses the $260 accrual, moves modeled net from $146.96 to −$113.04 and releases an actual local lock on the next slot. Unrelated Work is unchanged. This injected correction is outside the ideal delivery model and has no assumed field frequency.

### Counterexamples and remaining limits

- A plausible response belonging to another shipment used to pass. An opaque correlation value now exists only after selection, outside the planner. The durable path rejects mismatches. The stateless interface is for calculations and replay.
- Silence can be selective. With documented fast and slow response rates of 1/5 and 4/5 the posterior fast probability after silence is 4/5. The fallback changes to direct service. With only a constant response rate the posterior stays unchanged. An invalid receipt does not count as informative silence.
- The earlier fault case involved a sensor and its own calibration record agreeing on the wrong value. A perfectly formatted wrong reading can cause the $113.04 loss. The development test models documented symmetric error. At 80% timely response the old policy is worth $104 × accuracy − $18.84 where its favorable reading justifies dispatch. The break-even accuracy is 3,941/5,200. At 75% it falls to $59.16, and the updated planner chooses local work. Unknown reliability is rejected. The new synthetic monitoring protocol above adds two independent physical references.
- The model requires finite, normalized input, accurate declared terms and supported independence of weighted gates. Unknown weights invoke conservative bounds. The one-reading search provides no general guarantee for correlated states, unlisted alternatives, adversarial inputs or multiple sequential measurements. The local roles, clock, receipts and provider are simulations. No process is monitoring a real deadline.
