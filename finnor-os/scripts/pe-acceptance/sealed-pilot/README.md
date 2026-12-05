# Sealed pilot cohort — internal pilot

**Internal pilot. Not an independent audit and not a passed release gate.**

Runs a sealed set of public-filing PE cases through FINNOR's employee objective intake and installed worker, then scores the observations with the release-gate harness (`../release-gates.ts`).

The cohort itself is sealed: it is kept outside the repository so the sessions building FINNOR cannot read it. Only its SHA-256 and the registration digest are committed here, in `PILOT-RESULT.md`.

From `finnor-os`:

```sh
npx tsx scripts/pe-acceptance/sealed-pilot/score.mts register <sealed-cohort.json> <registration.json>
# archive the printed digest before any run
npx tsx scripts/pe-acceptance/sealed-pilot/run-case.mts <sealed-cohort.json> <case-id> <observations-dir>
npx tsx scripts/pe-acceptance/sealed-pilot/score.mts assess <registration.json> <digest> <observations-dir> <results.json> <report.json>
```

`run-case.mts` starts a disposable embedded Postgres, creates a fixture tenant, ingests each verbatim exhibit as a PDF bound to a fixture deal, submits the case instruction to the real `objectives` route as the deal lead, and drains the registered objective and workforce handlers until the loop parks or the deadline passes. The only model is a local observer that returns no candidates, because no model provider is authorized. Each observation records the build revision, the runner digest and the cohort digest.

`score.mts assess` maps each observation to one FINNOR row of the harness. Intake counts as accepted only when the route returned 202 with a Work id. No row carries an independent proof, effort or time evidence, and no alternative arm is run. Those measurements are reported as unmeasured, not as zero.
