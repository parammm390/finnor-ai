# L9 disposable replay and offline evaluation

Use a clean, isolated Linux runner with Node 22.22.3, Python 3, the two locked npm installations, the matching Chromium build and the pinned embedded PostgreSQL 18.4 distribution. The collector runs candidate code, starts loopback services and reads Git history. Give it no real accounts, credentials, signer keys or shared databases. Pin the original checkout separately at 6a72308aafe7aba7a08cdc62be5830dfaf23c48e. Keep the output private, outside both checkouts. Each run needs a fresh directory with an existing parent. Do not discard unsuccessful attempts.

From the candidate's finnor-os directory, with absolute paths in OUT and CONTROL_OS, run the following commands.

```sh
bash scripts/v5/independent/collect.sh "$OUT" local "$CONTROL_OS"
node --test scripts/v5/independent/*.test.mjs
```

The local profile replays five signed supplier journeys at 28 seconds each. It checks the ordinary and successor mounts, retained and replacement workbooks, physical arrivals, tenant dispatches, Work and S7, a later reversal, loss of a reader during unknown settlement, two signed installation preflights, Canvas, independent population coverage and the original upgrade suite. The installation probes deliberately lack eligible live runs. The reader rehearsal archives all exposed unknowns and fences admission. It does not replace a deployed worker.

Use the integrated profile with a new OUT after connecting the shared test registration, provider, field, authority and remote read owners. It adds ten correlated journeys, remote suspension with the session still present, native field tests and 200 signed authority reads. These extra controls must all pass. Two additional sourcing checks can be run individually with `node --import=tsx scripts/v5/run-supplier-journey.mjs` followed by `sourcing-execute` or `sourcing-crash-absent` and a new external directory. The local profile cannot establish integrated acceptance.

In integrated mode also run the following in the candidate environment, even if the campaign reported an error. Supply TRUSTED_OS from a separately reviewed L9 verifier. This collector invokes the candidate's commercial planner and underwriting checker using only the public numerical example. Save stderr outside OUT. Never run this collector inside the offline verifier process.

```sh
node --import=tsx "$TRUSTED_OS/scripts/v5/independent/capture-commercial.mjs" > "$OUT/commercial.json"
```

The integrated profile keeps separate outcomes for control journeys, field substitution tests, native commands, observed cost coverage, installations and other gates. An engineering pass on an individual journey includes no field, programme or operating authorization. The signed field exercise must still include all five original and substituted identities. Missing field-owner exports remain open. The commercial component result permits only review. A real same-Work business chain, conflict and correction on the signed screen and the complete compound replay still require separate owner evidence and evaluator review.

## Separate readback

Run the following from an independently retained and reviewed L9 checkout. TARGET is the candidate repository root, COMMIT and TREE are the full Git identities recorded by the release owner, and PROFILE matches collection. Use a fresh clean checkout with trusted Git configuration. Keep evidence immutable for the duration. The verifier imports only the trusted checkout's modules and fixture definitions. It never installs, builds, checks out or runs the candidate.

```sh
node finnor-os/scripts/v5/independent/verify-candidate.mjs "$TARGET" "$COMMIT" "$TREE" "$OUT" "$PROFILE"
```

An incomplete book exits 2. An identity, integrity or trust failure blocks qualification. A complete local fixture run can exit 0 with every live comparison UNSCORED. Integrated evaluation without a signed study also exits 2. Do not infer live outcomes, usage, independent sign-off or cash from generated receipts. Hold and refusal checks measure correct containment only.

Use an immutable evidence copy. Each case has an external admission record, signed Work projections, the original destination arrivals, a transactionally consistent database census and independently re-read S6 references. For conditional cases the collector reads the destination SQLite owner in read-only mode after restart. The disposable ledger key is observed before dispatch. A fixture root cannot establish live identity. Isolate collection from inspection. The offline reader uses Node built-ins, hashes every tracked file against the supplied Git tree, refuses staged, untracked and mismatched sources and loads no candidate modules. Supply a clean, trusted repository configuration. The isolated collector and verifier each require their own reviewed build identities.

## Independent study

Only the independent operator may supply the optional final argument, a separately provisioned trust document outside the target and evidence. Keep the signed study in OUT/signed-study.json. Use the evidenceDigest from the complete integrated readback. The trust document must bind that digest, studyId, asOf, registrationDigest, producer and installer exclusions by both principal and SHA-256 of the DER SPKI, and a separate principal and public Ed25519 PEM for each role. Never let the subject supply its own trust document. Keys used by unit tests have no authority.

Each packet contains body and a base64 signature of the UTF-8 JSON.stringify encoding of the array [ "finnor-evaluation-v1", role, context, body ]. Preserve property order. The registrar signs under the external study ID before exposure. The source and release sign under the registration digest. Each arm has destination, operations, cost, controller, treasury and local records signed under [registration digest, arm, release descriptor]. The evaluator signs under [registration digest, release packet digest, arms digest]. See evaluation.test.mjs for the exact data shapes and intentionally underpowered example. No signer is shipped.

Freeze the original offered units, economic IDs, scopes, site clusters, intervals, load grid, active limits, floors and controls. Require separate externally attested input completeness and reserved holdout results. Use independent equal-size clusters within each registered comparison. Keep repeated observations of a site in one cluster. Times are integer milliseconds and CPU is in microseconds. Use a common cost unit and whole USD for annual profit and tail cash. Register conservative finite bounds on cluster totals before exposure. Unsupported designs require an independently validated analysis. Never fit ranges to results.

The verifier charges every offered unit, censors missing or late completions, bounds ratios of totals and the p95 over dependent units within clusters, and adjusts the one-sided family error for arms, loads, strata and measures. External owners remain responsible for source completeness, site independence, strongest matched comparators, full operating costs, personnel attribution and original quality floors. No production authority, field qualification or deployment is granted by this tool.

### Registration details for the current reader

The external offeredUnitIds must include every original offer. For C14 require one perimeter, policy, year cut and fixed tail across the complete census. Controller and treasury separately affirm disputed=false and supply bounded whole-USD actual, without, withoutMin and withoutMax per final line. The latter two are simultaneous hard identification bounds under that policy, not marginal quantiles. Only an independent evaluator can attest firmYearComplete and jointEnvelopes across every line and arm. Without both, money is unscored. Sum every signed difference once, including losses. Compare the worst candidate total with the best reference; overlapping thresholds are inconclusive. Do not replicate the firm year into time clusters.

Pin populationsDigest from the independent registration, using SHA-256 over UTF-8 JSON.stringify of study.populations. Each [measure ID][stratum][load] names the complete offered ID list and its independent clusters. Never reuse a global cluster count to fill a missing cell. Accepted C11 destinations bind the arm descriptor digest, material change ID, qualification and separate original clock witnesses for safe serving, verified production and a reproducible verdict.

The independent trust file must pin comparisonArmsDigest: SHA-256 of the UTF-8 JSON.stringify encoding of the complete comparison release body, not the recovery manifest. Bind candidate source commit and tree to the exact merge, and every arm's image, schema, configuration, policy, runtime and dataCut. Rebuilds or changed policies invalidate the pin. Never obtain it from candidate output.

The two site probes use distinct signed operators to enable, pause and restore the disposable pack, read each committed revision, and test participant refusal. On the second site a revoked operator and an unauthorized replacement cannot reopen revision 2. Only the newly authorized replacement can restore revision 3. First action means the accepted operator change, not recurring execution, deployment, sustained adoption or a C15 score. After an incompatible rollback keep admission fenced; use only the archived original identity and separately authorized finality reader to reconcile each exposed obligation. Missing, stale, ambiguous or contradictory evidence never permits a retry or release.

Integrated collection includes the authenticated private-watch probe. Only the draft text provider is a fixture. The offline reader requires one default seven-day watch and two explicit weekday watches, including their original local date boundaries. Three unresolved explicit cutoffs must stay inactive through retry and reopen. No business effect or posting is permitted. No worker executes here: this probes admission, not eventual completion.

Recollect into a new directory whenever a release input changes. After the separate commercial capture, run the extended mutation suite from the verifier checkout:

```sh
FINNOR_EXTENDED=1 FINNOR_REQUIRE_FIELD=1 FINNOR_TREE="$TREE" FINNOR_READBACK_BOOK="$OUT" node --test finnor-os/scripts/v5/independent/*.test.mjs
```

The signed source contains the complete ordered roster including refusals, intervals, severity, weights, scopes, clocks, economic IDs and arm-independent resources. The registrar commits to the digest of study.split. It names disjoint trainingSites and sites, trainingThrough, plus ordered nonoverlapping blocks with id, start and end. The evaluator must independently establish custody, source completeness, interference clusters and prior exclusion from training. All arms use the exact same roster. Every unit has a condition, site, block, cluster, original scheduled start and deadline. Every protected book, load and stratum spans the registered blocks. One site cannot be split over independent clusters. Repeated offers remain dependent. Use an equal-sized cluster design or provide another independently validated statistical procedure.

Supply each frontier with the considered roster and a disposition per name. Bind an eligible arm or an explicit supported exclusion with its evidence digest. Include the matched whole team. Compare every retained arm with the candidate and report both the strongest point and the limiting bound per stratum. For C06-H1, C10-H1 and PROGRAMME-H1 register curves of positive loads including closed-loop pressure and open-loop scheduled arrivals. All other measures use load zero for the fixed book. Supply absolute stability limits on oldestAge, ready, freshness and fairWait, together with backlog counts. A stalled or growing queue cannot establish sustainable throughput. Record all resource and cost categories even when unused. Installation support is charged against fixed cluster capacity. Supply one signed eligibility origin and per-site use history including consent, health, withdrawal, finance and the complete follow-up. For the C14 book bind each ledger to the same registered perimeter, first year and fixed tail. The independent finance mandate, capital constraints and operating qualification remain external.

The signed examples in evaluation.test.mjs are intentionally underpowered test data. None of their keys, frontier exclusions or schedules may be reused for an actual trial. Report censored latency and accepted-only diagnostics separately. The simultaneous family includes both arms and all eligible challengers, metrics, strata, grid cells and ratio components. Positive lower reference bounds are required. Neither withheld cases nor release credentials belong in this directory.
