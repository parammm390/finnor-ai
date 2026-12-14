# L9 disposable replay and offline evaluation

Use a clean, isolated Linux runner with Node 22.22.3, Python 3, the two locked npm installations, the matching Chromium build and the pinned embedded PostgreSQL 18.4 distribution. The collector runs candidate code, starts loopback services and reads Git history. Give it no real accounts, credentials, signer keys or shared databases. Pin the original checkout separately at 6a72308aafe7aba7a08cdc62be5830dfaf23c48e. Keep the output private, outside both checkouts. Each run needs a fresh directory with an existing parent. Do not discard unsuccessful attempts.

From the candidate's finnor-os directory, with absolute paths in OUT and CONTROL_OS, run the following commands.

```sh
bash scripts/v5/independent/collect.sh "$OUT" local "$CONTROL_OS"
node --test scripts/v5/independent/*.test.mjs
```

The local profile replays five signed supplier journeys at 28 seconds each. It checks the ordinary and successor mounts, retained and replacement workbooks, physical arrivals, tenant dispatches, Work and S7, a later reversal, loss of a reader during unknown settlement, two signed installation preflights, Canvas, independent population coverage and the original upgrade suite. The installation probes deliberately lack eligible live runs. The reader rehearsal archives all exposed unknowns and fences admission. It does not replace a deployed worker.

Use the integrated profile with a new OUT after connecting the shared test registration, provider, field, authority and remote read owners. It adds seven correlated journeys, remote suspension with the session still present, native field tests and 200 signed authority reads. These extra controls must all pass. Two additional sourcing checks can be run individually with `node --import=tsx scripts/v5/run-supplier-journey.mjs` followed by `sourcing-execute` or `sourcing-crash-absent` and a new external directory. The local profile cannot establish integrated acceptance.

## Separate readback

Run the following from an independently retained and reviewed L9 checkout. TARGET is the candidate repository root, COMMIT and TREE are the full Git identities recorded by the release owner, and PROFILE matches collection. Use a fresh clean checkout with trusted Git configuration. Keep evidence immutable for the duration. The verifier imports only the trusted checkout's modules and fixture definitions. It never installs, builds, checks out or runs the candidate.

```sh
node finnor-os/scripts/v5/independent/verify-candidate.mjs "$TARGET" "$COMMIT" "$TREE" "$OUT" "$PROFILE"
```

An incomplete book exits 2. An identity, integrity or trust failure blocks qualification. A complete local fixture run can exit 0 with every live comparison UNSCORED. Integrated evaluation without a signed study also exits 2. Do not infer live outcomes, usage, independent sign-off or cash from generated receipts. Hold and refusal checks measure correct containment only.

## Independent study

Only the independent operator may supply the optional final argument, a separately provisioned trust document outside the target and evidence. Keep the signed study in OUT/signed-study.json. Use the evidenceDigest from the complete integrated readback. The trust document must bind that digest, studyId, asOf, registrationDigest, producer and installer exclusions by both principal and SHA-256 of the DER SPKI, and a separate principal and public Ed25519 PEM for each role. Never let the subject supply its own trust document. Keys used by unit tests have no authority.

Each packet contains body and a base64 signature of the UTF-8 JSON.stringify encoding of the array [ "finnor-evaluation-v1", role, context, body ]. Preserve property order. The registrar signs under the external study ID before exposure. The source and release sign under the registration digest. Each arm has destination, operations, cost, controller, treasury and local records signed under [registration digest, arm, release descriptor]. The evaluator signs under [registration digest, release packet digest, arms digest]. See evaluation.test.mjs for the exact data shapes and intentionally underpowered example. No signer is shipped.

Freeze the original offered units, economic IDs, scopes, site clusters, intervals, load grid, active limits, floors and controls. Require separate externally attested input completeness and reserved holdout results. Use independent equal-size clusters within each registered comparison. Keep repeated observations of a site in one cluster. Times are integer milliseconds and CPU is in microseconds. Use a common cost unit and whole USD for annual profit and tail cash. Register conservative finite bounds on cluster totals before exposure. Unsupported designs require an independently validated analysis. Never fit ranges to results.

The verifier charges every offered unit, censors missing or late completions, bounds ratios of totals and the p95 over dependent units within clusters, and adjusts the one-sided family error for arms, loads, strata and measures. External owners remain responsible for source completeness, site independence, strongest matched comparators, full operating costs, personnel attribution and original quality floors. No production authority, field qualification or deployment is granted by this tool.
