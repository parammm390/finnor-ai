# Capital review

An owner can open **Review capital decisions** on Centropy Home or ask the following question in the composer.

> What have we learned from the last 100 decisions that should fundamentally change how we deploy our next billion dollars?

The first answer may be to keep the mandate unchanged. A count of deals without a score is a reason to improve evidence collection. A forecast miss is a reason to investigate. Neither warrants a capital commitment by itself.

## Evidence path

1. In the committee finalization form, enter a probability for the event that the target’s total return strictly exceeds the named benchmark through a future UTC horizon. Use a consistent currency and basis points. A tie is a miss. Record the range, alternative explanation, material premise, reversal condition, risk, regime and competing terms. This field is optional for compatibility. The accountable forecast is the one supplied at finalization. It cannot establish that every voter held that belief earlier.
2. The existing authority, vote, dissent, packet and condition checks still apply. The authorized transaction pins the active investment case, thesis and assumption revisions, memo, underwriting run and recommendation on the decision receipt. Replaying the same request must recover one decision. Changing the forecast or terms on a retry fails. The history reader verifies the pinned hashes and shows later state changes separately.
3. Open **Ledger** at maturity. Record both total returns through the Digital Twin path, with evidence source ID, version ID and a calculation description. Use the exact target and end date. An observation is a report about the target. Even a valid report can be mistaken. The source link and the calculation still require human examination.
4. **Findings** keeps the most recent 100 authorized decisions and rejected screens before checking for labels. It identifies missed declines, breaches of forecast ranges and repeated high-confidence errors. The next finalization form can show previous comparable cases by risk, regime and probability band. It leaves the draft alone.
5. **Replay** uses the first eligible forecast for each distinct target in that window. It compares the later half of offered cases before filtering unobserved labels. The browser separately reconstructs the original denominator, Brier loss and proxy regret from the ledger. Public market and artificial tests have their own section. They never fill a tenant’s empty scorecard.
6. **Fund** rechecks the current owner’s original allocation history on demand. The portfolio view has a separate cutoff. A historical proposal has no current execution authority. Any new allocation must go through current clearing, reservation, approval, execution and observation.

The authenticated endpoint is `GET /api/private-equity/ic/learning`. Use the returned six-digit UTC `asOf` time to revisit a cut. Add `decision` to inspect its pinned revisions. Use `view=fund` alone for the separate portfolio read. All reads check current access. Missing commit history can prevent a historical read. Current rights, recusal or a later withdrawal may restrict what a past viewer can retrieve today. The database needs PostgreSQL commit timestamps for scoring. The normal retention of transaction metadata limits replay depth.

## Where experience was lost

The audit follows code and controlled records at the base revision `bfb1dc4`. It does not establish the contents of a customer installation. Paths below are relative to [the private equity package](../../finnor-os/packages/private-equity/src/) unless otherwise indicated.

| Stage | Existing evidence owner | What the review can establish and what remains missing |
|---|---|---|
| Screening | [World transitions](../../finnor-os/packages/private-equity/src/world-repository.ts) | A rejected opportunity retains its target, reason and rejection date. Early screens have no committee decision ID. They remain in coverage without an invented probability or subsequent return. |
| Observations and financial facts | [Digital Twin](../../finnor-os/packages/private-equity/src/digital-twin.ts) | Observations carry evidence versions and valid times. A target match alone cannot identify a forecast. Exact decision, subject, horizon, currency and benchmark are now required. |
| Thesis and underwriting | [Underwriting](../../finnor-os/packages/private-equity/src/underwriting-repository.ts) and [forecast pins](../../finnor-os/packages/private-equity/src/capital-learning/forecast.ts) | The original case, material assertions, memo and run can be traced. Importance is recorded by the decision maker. No causal attribution follows from an invalidation. Unrecorded conversations and discarded drafts cannot be reconstructed. |
| Decisions and approvals | [IC repository](../../finnor-os/packages/private-equity/src/ic-repository.ts) | The existing exact packet and votes now have a structured finalization forecast. Other P1 decisions remain visible. Supersession preserves the original observation unit. |
| Negotiations | [Bilateral worker](../../finnor-os/packages/private-equity/src/bilateral-opportunities/worker.ts) and [financing service](../../finnor-os/packages/private-equity/src/capital-formation/service.ts) | Bounds, term changes and permission checks belong to these owners. A different price or deferred payment can be tested conditionally. Counterparty acceptance of unoffered terms and causal effects of a different sequence are unknown. |
| Operating changes | [Intervention owner](../../finnor-os/packages/private-equity/src/enterprise-interventions.ts) | Fitting, validation and queries are separate. A modeled operating uplift in the terms lab has no treatment-effect status. It is never used as an observed training label. |
| Capital and execution | [Portfolio clearing](../../finnor-os/packages/private-equity/src/enterprise-allocation.ts) and [allocation history](../../finnor-os/packages/private-equity/src/allocation-experience.ts) | Readback covers the authorized episode census, including recorded refusals, reservations, costs, releases and reconciliations. The review does not infer that an IC decision caused an unrelated allocation. Models from different episodes cannot be added to reconstruct current balances. |
| Outcome and attribution | [Epistemic comparisons](../../finnor-os/packages/epistemic-runtime/src/durable.ts) and [economic attribution](../../finnor-os/packages/private-equity/src/enterprise-economic-attribution.ts) | Explicit assessment comparisons already exist. A matched target result now feeds a repeatable forecast review. Only finance can establish incremental, reversal-adjusted realized value against an admissible comparison. |
| Workflow improvement | [Policy learning](../../finnor-os/packages/private-equity/src/policy-learning/) and [research scripts](../../finnor-os/scripts/capital-learning/) | Existing permissions and acceptance remain in force. The alternative retrieval implementation runs outside the product. No generated executable is installed and the research process has no write or approval path into FINNOR. |

## What can change a decision

### Mistakes and counterfactuals

Within a risk group, at least two distinct targets forecast at 80% or higher must miss to propose a specific investigation. These findings are exploratory. The possible success range assigns every missing label first to a loss and then to a win. That range measures sensitivity to missing labels. It gives no confidence guarantee. The review does not know about opportunities outside FINNOR. It cannot repair selection into the recorded pipeline, nonrandom reporting, survivor bias, privately negotiated terms or market exposure with a regression.

[The terms lab](../../finnor-os/packages/shared-types/src/capital-sensitivity.ts) starts with a reference index of 100. It treats returns as a terminal value equivalent. It applies the specified operating change, exit haircut and growth during an extension. Subtract compounded debt and the seller payment. Floor the buyer’s residual at zero and show unpaid claims separately. The parity price is residual divided by the competing gross multiple, plus fixed debt, less upfront costs. The alternative is held flat through an optional delay. The model omits taxes, interim cash flows, refinancing availability and seller behavior. The laboratory independently checks the parity identity. Scenario edits are temporary and cannot change historical beliefs.

### Fund resilience

[The stress read](../../finnor-os/packages/private-equity/src/capital-learning/fund.ts) consumes certificates rechecked by the allocation owner. It enumerates every subset, including no new commitment. The native checker retains timing, safety reserves, debt, prior commitments, occupancy, couplings, concentration, joint interactions and the worst-path floor. No forecast proceeds are added. The ranking maximizes the lowest supplied joint-path utility, preferring fewer commitments on ties. For each policy the best achievable value with and without it identifies displacement cost. Infeasibility has no numeric price.

The stress overlay contracts positive post-reserve cash, borrowing, committed-capital, counterparty and covenant maxima together by 0%, 5%, 10% and 20%. Each witness is checked in its original unit. The smallest ratio of margin to positive maximum determines the first binding limit. Threshold comparisons use exact rationals. Other shocks such as delayed exits, additional calls, correlated failures and fee changes must be supplied in the joint paths or obligation schedules. Coverage outside those paths stays unknown. Enumeration stops above eight policies, 60,000 estimated cells or the time budget. The model review refuses a partial ranking. The source census has separate limits of 32 episodes, 64 certificates and 1,024 events. A missing or inaccessible model supplies no recommendation.

### Controlled execution

[The checked reservation outcome](capital-fund-check.json) comes from the existing four-program S5 fixture. With a leverage ceiling of 10, B and C jointly used 9 and produced 32 units of worst-path model utility. Six of 16 combinations were feasible. A simultaneous 10% tightening left the pair feasible exactly at the boundary. At 20% only five combinations survived. The review chose A at 20, a 12-unit cost of resilience.

The first attempt to reuse the original rights after the owner suspension test failed with a stale-input refusal. Reinstatement did not restore the old evidence witness. A fresh authorized test mandate rebuilt the four alternatives and tightened the binding covenant to 8. This exercised the covenant change, while the other simultaneous shocks remained sensitivities. The normal clearing handler reserved A. The application read and the independent Python optimizer both returned 20. The ordinary database role released the reservations. Final readback found no protected receipt or business effect. These are model values on generated inputs. The test uses a development identity in a disposable database. The separate browser tests use Supabase sign-in.

## The public experiment

[Verified aggregate results](capital-replay.json) come from the [Kenneth French 10 Industry Portfolios](https://mba.tuck.dartmouth.edu/pages/faculty/ken.french/ftp/10_Industry_Portfolios_CSV.zip). The input was the October 2026 CRSP extract, cut at December 2025. The unzipped SHA-256 is recorded with the results. This rolling source may change. Store a lawful copy of the matching vintage for a byte-for-byte rerun. No raw return series or tenant records are published here.

For each of 1,182 months from July 1927, pick the sector with the strongest compounded return over months 12 through 2 before the decision. Predict 55% if its cumulative gain is positive and 45% otherwise. Compare the selected sector with the same month’s equal-weight average of the ten value-weighted sector returns, rounded to a basis point. Market regimes use the mean of the ten lagged growth factors, split at −10%, 0% and +10%. Only prior outcomes released strictly before each decision can enter the 256-period memory. The first 591 choices are development history. The last 591 run from October 1976 through December 2025. Labels at month end are an optimistic timing convention. A second run delays every label by another month. Neither removes revisions in the source vintage.

| Method | Held-out Brier loss | Regret in bps | Mean of worst 5% in bps |
|---|---:|---:|---:|
| A · fixed forecast | 0.248693 | 139.00 | −940.20 |
| B · fixed pooling rule | 0.249945 | 140.12 | −963.50 |
| C · match probability band, regime and sector | 0.255161 | 161.13 | −872.77 |
| D · Laplace-smoothed recent 24 | 0.259784 | 174.66 | −858.87 |
| Drop sector from C | 0.252325 | 141.82 | −935.37 |
| Drop regime and sector from C | 0.249945 | 140.12 | −963.50 |

All methods face the same candidate, binary forecast event and choice of one-unit exposure above 50% or benchmark otherwise. Regret is the positive part of realized excess return less the chosen exposure’s excess return. The tail is the average of the lowest 30 realized proxy exposures including benchmark zeros. The testing unit is a monthly decision. Overlapping market exposures preclude treating these as independent investments. There is no historical deployment of the original FINNOR here. D is an accessible empirical reference. No search established a strongest possible competitor. Equal information and action limits do not establish a cost-matched institutional trial.

**Reject the matched challenger.** C worsened Brier loss by 0.005216 against B and increased proxy regret by 22.13 bps against A. It lost to A in all four regimes, including 31 stressed months. Its tail was less negative. With the longer release delay its loss rose to 0.256718. On a separate artificial reversal with 480 delayed events, the last 240 yielded losses of 0.280000 for A and 0.159577 for C. The gain did not clear the multiple-test guard. Removing the risk feature achieved the same controlled result. These observations do not support deployment.

### Admission and failure modes

- A is the frozen recorded forecast on tenant records and a fixed proxy in the public experiment. B pools past outcomes with prior weight eight. C conditions on the original probability band, market regime and risk group. D ignores the incumbent judgment. A later dispute can withdraw a signal without erasing what prior decisions knew. Corrections with no reliable commit clock cannot be reconstructed safely.
- The frozen comparison uses a minimum Brier gain of 0.005, at least 30 complete holdout labels, no worse proxy tail or regret and at most 0.02 loss degradation per regime. A one-look bound for five paired comparisons subtracts the square root of twice the logarithm of 200 divided by sample size. It is an independence-conditional diagnostic. Refreshing a changing cohort is exploratory. No repeated-look inference or promotion is allowed.
- The isolated retrieval candidate replaces repeated filtering with a rolling index. A trusted parent supplies features and released outcomes one period at a time. No source files, answer keys, credentials, network, writable volumes or acceptance actions are available in the container. Limits are one CPU, 128 MiB, 20 processes and a 30-second in-container timeout. The original scorer and the alternative agree to 1e−12 on 17,064 predictions across the two market timings and the control. This establishes equivalence within those inputs. It does not prove lower cost or new skill.
- The separate Python calculation uses integer products and rational probabilities. It checks the source, chronology, forecast values, calibration, regime losses, regret, tail and comparison decisions. A deliberate change to C in September 2011 was rejected. The versioned digest manifest detects file drift. It is not a signature or a grant to deploy code. Only a separate authorized review can change production. Security review, wider regression evidence, a prospective shadow trial, a release decision and a rollback rehearsal remain outstanding. Discarding the isolated candidate retains the current path and all existing receipts.
- The review supplies risk-specific proposals. It does not rewrite prompts, tool access, routing, approval gates or production code. It cannot infer a diligence cost saving, assign credit to an operating intervention or label an individual decision skillful based on one subsequent result.

## Research decisions

| Source | Application and boundary |
|---|---|
| [Gneiting and Raftery on proper scoring](https://sites.stat.washington.edu/raftery/Research/PDF/Gneiting2007jasa.pdf) and [Bayesian Workflow](https://arxiv.org/abs/2011.01808) | Score probabilities directly. Test shrinkage with a fixed prior mass and ablate its features. The prior is a hypothesis. |
| [Dudík, Langford and Li on off-policy evaluation](https://arxiv.org/abs/1103.4601) | Separate observable target returns from alternative ownership. The pipeline lacks logged selection propensities and verified overlap. No doubly robust causal estimate is claimed. |
| [Multi-period trading](https://arxiv.org/abs/1705.00109) and [Rockafellar and Uryasev on conditional value at risk](https://sites.math.washington.edu/~rtr/papers/rtr179-CVaR1.pdf) | Compare whole feasible paths, preserve dated obligations and inspect the lower tail. The fund uses a worst-path objective over supplied scenarios without invented probabilities. |
| [Adaptive data analysis](https://arxiv.org/abs/1506.02629), [backtest overfitting](https://scholarworks.wmich.edu/math_pubs/42/) and [time-uniform confidence sequences](https://arxiv.org/abs/1810.08240) | Freeze the challenger family, separate later observations, retain failed attempts and block promotion. A new trial needs a fresh holdout or a valid sequential plan. |
| [Catastrophic forgetting](https://arxiv.org/abs/1612.00796) | Test a return to an earlier regime, expose half-to-half deterioration and keep the original strategy available. No neural-network training is involved. |

## Reproduction

From the repository root, install the locked root and backend dependencies. Use Node 22, Python 3.12 and the matching public input. The isolated runner needs Docker and the image digest pinned in [isolate.py](../../finnor-os/scripts/capital-learning/isolate.py).

```sh
cd finnor-os
node --import=tsx scripts/capital-learning/run.mts "$FRENCH_CSV" > "$OUT/replay.json"
python3 scripts/capital-learning/publish.py "$FRENCH_CSV" "$OUT/replay.json" > "$OUT/verified.json"
cmp "$OUT/verified.json" ../docs/centropy/capital-replay.json
npx vitest run tests/unit/capital-learning.test.ts tests/unit/operating-profit-allocation.test.ts
npx vitest run tests/integration/private-equity-p5-ic-runtime.test.ts
```

The integration suite requires a disposable PostgreSQL database with vector, commit tracking, the ordinary FINNOR application role and Redis. The local run used the repository’s managed-extension omission option. Verify it reports all 50 cases. For the browser use the standard isolated owner login environment, run the API and Centropy, then run `npx playwright test e2e/centropy-capital-review.spec.ts` at the root. The local browser checks used headless Chromium at 1440×960 and 375×740.

For the controlled reservation exercise, install both pinned numerical requirement files under `finnor-os/packages/epistemic-runtime/src` in a Python 3.12 virtual environment. In `finnor-os`, set `FINNOR_S3_PYTHON` and `FINNOR_S5_PYTHON` to its interpreter. The script creates an embedded PostgreSQL instance and a fresh output directory. Pass that directory to the second command. Elapsed times and generated IDs vary by run.

```sh
python3 scripts/s5/run-local.py coupled-choice-original-covenant-and-bound,issuer-identity-foreign-scope-and-revision,reclear-after-covenant-shock,independent-final-accountability-readback
python3 scripts/capital-learning/fund-proof.py "$S5_OUTPUT"
```

## Distance to the economic target

Let E be independently verified incremental net realized value after reversals divided by complete operating cost. Use the same currency, horizon, population, capital limits, risk and accounting treatment in both periods. Include failed investigations, human review, tools, models, data and overhead. Prevent costs from entering the same measure twice. A positive, admissible baseline and positive operating costs are required.

The multiple is E for the new system divided by baseline E. The signed gap is 100 minus that multiple. Neither qualified E is available, so the multiple and gap are **unknown**. Investment returns, synthetic utility and avoided losses from a simulated action receive no credit. Before claiming any gain, obtain the matched finance-approved baseline, prospective treatment assignments with adequate overlap, realized effect receipts reconciled to the books, reversals and complete operating costs. The current replay cannot establish that FINNOR’s institutional judgment compounds.
