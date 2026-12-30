# Centropy venture discovery

Centropy can now start with evidence and no named opportunity. The objective thread has a purchase explorer. An owner can also submit dated public observations to the existing signed evidence path. The offline studio contains the original proposals, real company disclosures, later evidence, failed experiments and controls.

## Use the product

In an eligible owner objective, expand **Explore new offers from purchases**. Try the five public records or paste buyer names and purchase titles as two columns. Raise the minimum buyers per job from two to three. The tree services proposal disappears because too few different buyers support the second job. The scratchpad is local, unpersisted and scoped to the current work. It does not submit records, grant execution authority or change measured profit.

For the full offline studio, run these commands from `finnor-os` after installing the repository dependencies with the pinned Node version.

```sh
cd scripts/venture-lab
node --import tsx replay.mts
node playground/build.mjs studies/replay Centropy-Ventures.html
```

Open the HTML in a browser. No keys or data downloads are needed. Use **Find a connection** to remove Waste Management from six SEC excerpts, **Build an offer** to try your own purchases, or **Eight ventures** to change capacity assumptions. **Unseen companies** shows how the small model failed and **Buying signals** shows the later buyers. Edited scenarios never change recorded verdicts.

## What was tested

- We retrieved 133 annual reports from the initial list of 67 companies over two filing years. The 2024 search used 4,766 passages from 60 issuers. A model for sentence similarity and a text search linked two companies reporting a problem with a third reporting a capability. The first two passes informed tuning. The third produced 24 leads. Codex drafted eight commercial hypotheses and recorded the remaining 16 dispositions. The product ideas were absent from the search input.
- A later check found similar disclosures for 41 of 48 problem passages. Twenty-seven repeated verbatim. Different issuers cleared the same threshold twice. All eight offers had zero specific keyword matches in the separate sample of 3,211 UK procurements. The [original search design](studies/design.md) and [lock](studies/lock.json) predate scoring.
- A [second sample](studies/cohort.md) excluded prior issuers. It returned 32 reports from 50 selected names. The extractor found usable sections for 29, yielding 2,294 passages and 24 leads. Six local drafts on those leads failed human review, including three using a separate rejection rule. Two of the first three matches combined Marathon Petroleum and MPLX. We linked their documented control relationship and added a check for near copies. The affiliation file is partial. A further small-model run on the initial cohort failed schema validation. These outputs are distinct from the eight Codex proposals.
- For the [purchase phrase screen](studies/markets.md), seven of ten frequent phrases appeared with two or more new buyer names in later awards. None of ten lower-ranked comparison phrases did. Only three of five concrete labels cleared the rule. A contracting method or a buyer's name can recur. A subsequent equipment availability idea had no direct match. The same sample was reused for several tests.
- A [rule-based search](studies/bundles.md) proposed twelve combined offers from 1,710 early purchases. Among 1,501 later notices, three titles matched across two subjects. Two were false positives about chargers and washers. [Scotland's parliamentary award](https://www.find-tender.service.gov.uk/Notice/056917-2025) shows a related managed waste service already exists. After those checks, a separate text comparison found too little contextual support for six offers. This additional diagnostic uses descriptions for the original UK sample only.

| Experiment | Comparison | Result |
| --- | --- | --- |
| Hotel outage queue | Review 20% of eligible arrivals per hotel and day | Model caught 196 stale records. Sorting by shortest lead time caught 211. Failed. |
| Capital ranking | At $75 per metric ton, require more than half of at least three ranking reversals to persist | Two of six persisted. Failed. |
| Recycling, paper | Halve uncovered tons with 3% less reserved capacity | Flat pooling failed in 2024–25. The revised allocation cut the January–October 2026 shortfall 47.1%. Failed. |
| Recycling, metal, glass and plastic | Unchanged revised test in the same city | Modeled shortfall fell from 417.49 to 38.69 tons. Passed. A simpler mean allocation reached zero. |

The next discriminating test is to replay declined loads against two eligible processors' actual windows and price the simpler mean rule first. Stop when material acceptance, pickup times, cost or a current alternative eliminate the advantage. Monthly municipal volumes cannot establish a deliverable service. None of the companies is represented as a customer. No outreach, purchase, revenue recognition or independent market novelty finding occurred.

## Integration and verification

The existing `record_evidence` command accepts `profile.venture` alongside the owner's `basis`, `root` and `workInputId`. Start with [these six public observations](studies/observations.json). The [contract](../../packages/shared-types/src/venture-discovery.ts) bounds the evidence and permits optional explicitly sourced drafts. Use one issuer identifier for the whole economic group. The engine never visits pasted URLs. The worker applies the current owner, work, sequence, generation, policy and cutoff checks. The signed path runs a bounded lexical search. The larger semantic search and optional model calls run outside the transaction. Changing the evidence hides the previous review. The scratchpad and offline studio can never authorize actions.

The signed integration scenario uses an isolated PostgreSQL database, a synthetic tenant and public excerpts. Run as a non-root user with the repository development dependencies installed. The browser tests accept `CHROMIUM_PATH` if a system Chromium is preferred. Run the following from `finnor-os`.

```sh
node scripts/discovery-lab/signed.mjs --venture
node_modules/.bin/vitest run --maxWorkers=1 tests/unit/venture-discovery.test.ts tests/unit/venture-bundles.test.ts
cd scripts/venture-lab
node playground/check-thread.mjs
node playground/check.mjs Centropy-Ventures.html
```

[Reproduction instructions](REPRODUCE.md) cover the larger source run. The checked-in [data](studies/replay/) contains public excerpts, publication links, buyer names, aggregate studies, model attempts and the synthetic signed-workflow observation. Its hash manifest detects changes. It excludes credentials, full company reports, individual hotel rows, private buyer data and model weights.

## Sources

- [SEC EDGAR](https://www.sec.gov/edgar/search/) filing paths, filing dates and file hashes are recorded in the [initial](studies/replay/edgar/manifest.json) and [additional](studies/replay/second/manifest.json) inventories.
- [Find a Tender](https://www.find-tender.service.gov.uk/). Contains public sector information licensed under the [Open Government Licence v3.0](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/). We sampled the first page on Tuesdays in 2025 with a 100-notice limit. Two pages reached the limit.
- [Hotel booking demand datasets](https://doi.org/10.1016/j.dib.2018.11.126), Antonio, Almeida and Nunes, 2019, via TidyTuesday. The two anonymized hotels are unrelated to any named issuer for the purposes of this test.
- [US Energy Information Administration](https://www.eia.gov/electricity/data/state/), state commercial prices, net generation and emissions. [NYC Department of Sanitation](https://data.cityofnewyork.us/d/ebb7-mvp5), monthly district tonnage. The [capital](studies/capital.md), [standby](studies/standby.md), [redesign](studies/second-trial.md) and [transfer](studies/transfer.md) protocols document the assumptions.
