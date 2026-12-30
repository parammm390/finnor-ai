# How well does the investigation hold up?

**Decision.** Keep the cash forecast out of the investment rule. Both attempts to improve the forecast lost on mean squared probability error. A third experiment reproduced the strongest selected comparator with lower local inference latency. The 100× target for independently verified decision-relevant intelligence per dollar and per hour remains open.

The [employee feature](../../../../docs/centropy/investment-investigation.md) and the evaluation answer different questions. One tests the consequences of entry terms and evidence. The other measures one verifiable forecast, whether a public issuer will report negative operating cash flow in the following fiscal year. These observations cannot establish buyout performance, intent, fraud, investability or a return on diligence spend.

## What happened

Three cuts contain 2,611 distinct issuers by CIK. Of these, 2,080 had qualifying subsequent filings and 531 lacked a usable outcome. Another 124 issuers were reserved before looking up outcomes. They are excluded throughout. Do not sum the repeated reserve count in the three reports.

| Q1 filing cut and candidate | Inputs | Matched | Events | Candidate Brier | Comparator Brier | Paired difference and 95% interval |
|---|---:|---:|---:|---:|---:|---:|
| [2018 signed Work](results/report.json), logistic | 529 | 446 | 142 | 0.085923 | Extra Trees 0.082861 | +0.003062 [−0.002018, +0.008260] |
| [2022 offline](results/followup-report.json), nonlinear features | 1,801 | 1,418 | 904 | 0.121719 | Random Forest 0.109921 | +0.011798 [+0.007843, +0.015774] |
| [2024 offline](results/parity-report.json), same trees in Node | 281 | 216 | 125 | 0.107553 | Extra Trees 0.107553 | 0 [0, 0] |

Lower Brier is better. Positive differences favor the comparator. The first result is inconclusive. The second model missed 18 more events while raising 43 fewer false alarms. The chosen 4 to 1 penalty made that trade worse. It was discarded. The third experiment checks implementation equivalence. Its zero interval follows from using the same estimator.

| Cut | Candidate detected / missed / false alerts | Comparator detected / missed / false alerts | Candidate vs comparator penalty | Worse / better decisions | Worse individual squared errors |
|---|---|---|---|---|---|
| 2018 | 124 / 18 / 44 | 125 / 17 / 46 | 116 vs 114 | 10 / 11 | 256 |
| 2022 | 845 / 59 / 114 | 863 / 41 / 157 | 350 vs 321 | 21 / 46 | 927 |
| 2024 | 121 / 4 / 27 | 121 / 4 / 27 | 43 vs 43 | 0 / 0 | 0 |

[Every deterioration](results/regressions.csv) has a pseudonymous case key, event, both forecasts and changes in penalty and squared error. The JSON reports retain improvements, calibration bins, absolute counts, Wilson 95% intervals for rates, and 5,000 seeded paired issuer bootstrap intervals for mean differences in Brier and penalty per case. These intervals condition on the observed sample and fixed trained models. Common shocks, training uncertainty, selective follow-up and model selection can widen uncertainty.

In the first cut, 15 profitable issuers later reported negative operating cash and 90 loss-making issuers later reported nonnegative operating cash. Either pattern merits a bridge. Neither is an investment outcome. Alert precision was 124/168 versus 125/171. Among cases the candidate would leave unflagged, 18/278 subsequently reported negative cash. There is no estimate of the quality of rejecting an actual acquisition.

## What the timing covers

The signed pass sent all 529 statements serially to one Work as private scenarios under a disposable participant identity. Every answer matched domain execution apart from the live response clock. All 1,058 earnings-gap and working-capital calculations matched separate integer arithmetic. The direct candidate took 0.599 seconds in total, the Python comparator 3.958 seconds, and authenticated calls 33.480 seconds. Median and 95th percentile signed times were 48.7 and 147.3 ms. These measurements include different work. They do not isolate the cost of authentication, the network or the database. Faster inference alone cannot close that end-to-end gap.

The last experiment evaluated the same selected ensemble in both runtimes. The largest absolute probability difference across 281 rows was zero. Serial local prediction took 45.7 ms in Node and 3,302.8 ms in Python. Batch observations were 18.5 ms and 56.5 ms with different input-loading boundaries. Hardware contention, runtime warmup, batching and loading matter. This is a single descriptive run, with no estimate of a productivity multiplier. Neither offline experiment ships a new model to Work.

Both arms received the same six fields, a one-second per-case inference limit and zero external paid inference calls. No prediction exceeded the limit. The cutoff is checked on measured durations. The training budget, human research effort, access to paid tools and total infrastructure costs were not matched. There is no basis to divide information by a zero or unknown dollar denominator. Full investment regret, unsupported material claims across open-ended research, human effort, incremental profit and expert comparison remain unmeasured.

## Source and timing controls

1. Use the [SEC Financial Statement Data Sets](https://www.sec.gov/data-research/sec-markets-data/financial-statement-data-sets). The eight archive digests are in [freeze.py](freeze.py). Q1 filings must be accepted and filed within that quarter, with December 31 year end, one CIK, form 10-K and fiscal period FY. Keep the earliest accepted filing per issuer with accession as tiebreaker. Use the current fiscal period only. Exclude ambiguous, dimensional, co-registrant, non-USD and non-US-GAAP facts. Require integer USD amounts below 10¹⁶ in magnitude, nonnegative balance sheet values and positive assets. The SEC reprocessed historical extracts. This reconstruction cannot guarantee the exact data vintage visible on each original filing date.
2. Use assets, liabilities, current assets, current liabilities, net income and annual operating cash. Withhold identity and accession from the estimator. The scorer joins by a hashed case ID. Store the accession and timestamp separately for audit. Reserve the SHA-256 issuer bucket 9. Buckets 0–4 supply 2016 training and 5–8 supply 2018 evaluation. Later cuts exclude every previously sampled CIK and bucket 9. Distinct CIKs can still belong to related companies.
3. For each cut, train only on earlier completed pairs, respectively 361, 807 and 2,225. Choose the lowest prior five-fold stratified Brier among previous cash sign, logistic, Extra Trees, Random Forest and histogram gradient boosting. Select logistic regularization inside the earlier cohort. The second candidate adds inverse hyperbolic sine features and sign interactions after the first failure. The third exports the selected trees after the second failure. The [first](results/cv.json), [second](results/followup-cv.json) and [last](results/parity-cv.json) selections are inspectable.
4. Before extracting each subsequent Q1 outcome, freeze both arms, model, input, custody, rule and timings. The runner prints the lock digest before extracting labels. The event requires the next annual operating cash value below zero from the same CIK. Never treat disappearance as success or failure. The fixed policy charges four units for a miss and one for a false alert, implying an alert threshold of 0.20. This is an illustrative screening loss in units.
5. [Python grading](grade.py) rejects changed digests, dates, missing predictions, duplicate cases and overlap. A [second scorer](audit.mjs) shuffles presentation independently per case, masks model identity and recomputes binary decisions, penalties, Brier and bridge identities. [Its totals](results/audit.json) agree. The same author produced both implementations. The local filesystem was under a single operator. This is procedural separation without independent custody, a timestamp authority or a human blind panel. The published cuts are now regression tests. Future adaptive evaluation requires fresh locked cases.

## Separate synthetic qualification

[challenge.py](challenge.py) generates 100 two-regime acquisitions with seeds 2000 through 2099. Before querying the signed endpoint, a Python rational-number implementation values each sales vintage from inception, accumulates cash independently of reported balances, prices all four contingent test policies and evaluates every point in a five-channel stress grid. It checks conditional policy, missing evidence, breach order, lack of execution authority and the minimum break distance. [The run](results/synthetic.json) matched 7,900 numerical fields to absolute tolerance 10⁻⁸ and 100 minimum distances across 24,300 grid points. Fourteen conditional committee outcomes were held back for missing evidence. Seventeen conditional rejections match the modeled policy. These checks cannot validate stress plausibility or real-world rejection quality.

[Focused domain cases](../../../tests/unit/investigation.test.ts) separately exercise cutoffs, earnings quality, largest-customer dependence, apparent growth, refinancing shortfalls, disputed payments, shared origins, conflicting statements, incomplete evidence and false comfort from an attractive exit after a covenant breach. They test signs and responses to stipulated facts. They do not establish detection rates for actual misconduct.

## Repeat from source

Use Node 22.22.3 and Python 3.12.14. Install the repository's locked root and backend dependencies. Start the [disposable Employee Desk fixture](../../../../docs/centropy/employee-task-study/README.md) on loopback. The historical replay only requires that fixture, with no frontend or external model keys. Place the SEC files named like `2016q1.zip` for 2016–2019 and 2022–2025 in an archive directory. The runner refuses an existing output directory. From `finnor-os` run the following with the source directory in `SEC_ZIPS`.

```sh
p=scripts/pe-acceptance/investigation
uv run --with-requirements "$p/requirements.txt" bash "$p/reproduce.sh" \
  "$SEC_ZIPS" ../test-results/investigation-run ../test-results/employee-desk-fixture/answer-key.json
```

Alternatively install [the pinned libraries](requirements.txt) into a Python environment and invoke the same shell script directly. The raw source hashes and [derived cut hashes](cuts.json) are strict. A changed archive requires a separately reviewed cut. Refit equality for the embedded coefficients is byte-exact and can depend on the numerical libraries and CPU. Timings change the prediction seal on each replay. Compare case scores and regressions, retaining each run's own seal.

For an already extracted original evidence packet, set `d` to its evaluation directory. Regrade from the original pre-label seals without starting services or installing Python packages.

```sh
p=scripts/pe-acceptance/investigation
python3 "$p/grade.py" "$d" cdf3d7c29aafbc08126df4b241cdce21cfc7d18ef1b0e57d748e7c3700df538c
python3 "$p/grade.py" "$d" 0169a0f3134be450eb1944644bbb6da84e51b66ab9f156eb46ba4bbdab12f93a followup
python3 "$p/grade.py" "$d" 2a622f013e3b039e79f88b0082ef2bf7a6f5cdbe4d7c4ddb268d2f7c31b7b0fc parity
node "$p/audit.mjs" "$d"
```

For a genuine prospective comparison, an independent custodian must freeze the accessible source versions, outcomes, fully loaded budgets, scoring policy and decision horizon before either arm begins. Lock the analysts' recommendations and reasons before unmasking subsequent cash, covenant, deal and exit records. Have independent reviewers score source support and actionability without seeing outcomes or arm identity. Keep abstentions, declined opportunities and unresolved cases visible. Do not use the 124 reserved issuers for development.

## Offline review by an independent analyst

An evaluator can generate an isolated form from the 529 signed inputs. Only the six amounts per case are inserted into the HTML. The form has no networking, models, CIKs, case hashes, issuer names or labels. Public financial figures can still be recognizable. Use only the form in a reviewer session. Keep the underlying evaluation directory, outcome files, code and other reviews with the custodian.

```sh
python3 "$p/review.py" form "$d" ../test-results/cash-review.html
python3 "$p/review.py" score "$d" "$RETURNED_REVIEW"
```

Record a probability or abstention, the strongest challenge and a specific reversal test for each case. Export the recorded answers before closing the browser. Resume from the file if needed. The scoring command is for the custodian after all reviews are closed. It reports unanswered, abstained, missing and scored counts separately. Wall time in an editable file is unverified. The file digest identifies the received record but does not prove independence, authorship or submission time. No outside human scores were collected in this run.

## Regression gate

The last step of the reproduction script compares all deterministic audit results, model selections, signed synthetic outcomes and the complete regression ledger with the checked-in results. A mismatch stops the run for examination. Changing a comparison rule requires separate review. Passing a rerun provides evidence of reproducibility only.
