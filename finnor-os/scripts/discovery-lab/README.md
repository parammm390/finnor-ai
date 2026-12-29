# Centropy discovery lab

An owner supplies a target, evidence and boundaries. The first connected decision is whether there is a better way to fill previously unserved demand using existing stock. It starts from records with no suggested allocation. The lab also asks what would have to change to make a rejected order attractive.

## Try the decision

Run from `finnor-os` with the repository's pinned Node version and dependencies installed. Use an empty output directory. The offline demo has no network calls, service credentials, order writes or model dependencies.

```sh
out=$(mktemp -d)
lab="$PWD/scripts/discovery-lab"
node "$lab/playground/build.mjs" "$out/Discovery.html"
```

Choose **Load blocked order demo**, then **Test changes**. The buyer currently requires a single delivery. One carrier also lacks a slot. Neither concession is enough. Together they add $23,650 before fees at the original prices in this fictional book. Only $2,450 remains in the spending limit. These terms need fresh quotes and consent. Adjust the reserve, allowed split, deadline or spending limit to falsify the proposal. **Load JSON** shows the input format. Loading local data resets the spending limit to zero.

## Signed path

The existing signed work objective accepts the owner's `record_evidence` command. Put `fulfillment` on the version 1 profile alongside `basis`, `root` and `workInputId`. Use the current revision and evidence sequence. The executable example is the [signed scenario](../../tests/integration/pe-objective-world-scope.test.ts) named “discovers fulfillment from signed raw records”. It exercises the entire HTTP, database, worker and read path with a synthetic tenant. The frontend renders the resulting review in MandateProgress. There is no automated inventory feed, reservation or order-entry integration.

```sh
node "$lab/signed.mjs" "$out/signed.json"
node_modules/.bin/vitest run --maxWorkers=1 tests/unit/{mandate,discovery-oracle,fulfillment-discovery,discovery-frontier}.test.ts
node --test "$lab/communication.test.mjs"
(cd .. && node_modules/.bin/vitest run src/components/centropy/thread/MandateProgress.test.tsx)
```

The signed rehearsal needs a non-root OS user, a checkout with Git history, and the repository's native PostgreSQL test dependencies. It uses an ephemeral database, clears service configuration, and exports one synthetic observation only after the named test passed. The owner read loses the old result on corrected evidence, revocation, freeze or expiry. A paused mandate rejects new fulfillment evidence. An owner must resume and submit a current snapshot.

* USD, whole cents, whole units, one dated book per submission. Up to ten lots, twelve freight lanes and eight orders. A lane's capacity is shared across the book. Costs are linear per unit. Day zero starts at the source instant. The entire due day must fit within the signed window. Signed facts expire after 24 hours.
* Each order is optional but must be completely filled if chosen. A split requires explicit acceptance. The baseline forbids all splits. Held units are unavailable. Cash is constrained by earlier obligations, the liquidity floor, funding cap and approval limit. Receipts cannot finance the plan.
* The search compares feasible portfolios. Contribution deducts the submitted stock and freight costs only. It excludes taxes, overhead, unquoted costs and collection risk. A forecast has no action rights or recognized profit. Treat incompatible claims on the same inventory or cash across separate snapshots as unresolved.
* A feasible incumbent can be displayed without an optimality proof. A truncated search with no incumbent is inconclusive. The comparison appears only when both relevant searches finished. The estimate is scoped to this book, with no guarantee that the underlying orders, inventory, prices or permissions remain real.

## Run a new study

The seeds below reproduce example populations. Draw a fresh random seed after freezing a candidate for new evaluation. Reusing a seed after inspecting its failures is a regression test. New seeds still use the same twelve families. Exposing the generators means this is a controlled benchmark, never a proof of commercial novelty.

```sh
node --import=tsx "$lab/run.ts" 719185286 1200 "$out/search.json"
node --import=tsx "$lab/challenge.ts" 1066939664 300 "$out/terms.json"
node --import=tsx "$lab/run.ts" 3674283816 600 "$out/replay.json"
node "$lab/playground/build.mjs" "$out/Replay.html" "$out/terms.json" "$out/search.json"
CHROMIUM_PATH=$(command -v chromium) node "$lab/playground/check.mjs" "$out/Replay.html" "$out"
```

[run.ts](run.ts) passes only facts and the cash limit to the candidate. [oracle.ts](oracle.ts) independently replays every allocation and computes an exact optimum by forward dynamic programming. It is intended for these small generated books only. It recomputes the single-source counterfactual. The product uses depth-first bounded search. Team variants split the same book into disjoint search partitions. A team broadcasts a better feasible score immediately, relays it every 16 rounds, or sends nothing. The performance measure is total generator advances at equal budgets. This is a timing simulation. Calls, tokens and wall time are different quantities.

[challenge.ts](challenge.ts) independently verifies the economics of each reported change and its individual components. Each candidate may combine up to two concessions from a fixed vocabulary of split acceptance and one extra freight slot. It never releases reserves or increases cash. A fee ceiling is the lesser of remaining cash on this plan and incremental gain minus one cent. The study reports incomplete comparisons. It checks the proposals it receives and cannot measure recall of every possible negotiation.

To compare builds, run the same seed and count on both revisions, then run the following from the newer checkout. The checker regenerates cases, recomputes values, and exits nonzero on a worse portfolio, lost proof, lost comparison or invalid claim. Keep all failures. No result promotes a policy, changes permissions or mutates the running product.

```sh
node --import=tsx "$lab/compare.ts" "$out/before.json" "$out/after.json"
```

## Model experiments

We tested the communication hypothesis in [Letta's study](https://www.letta.com/blog/studying-swarm-architectures/) on economic tasks. The original benchmarks, hardware, agents and time budgets differ. We made no claim to reproduce their scores.

**Local model.** Use a separate scratch directory for the optional CPU dependency. The tested [Qwen2.5 1.5B Instruct GGUF](https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF) file was `qwen2.5-1.5b-instruct-q4_k_m.gguf`, SHA-256 `6a1a2eb6d15622bf3c96857206351ba97e1af16c30d7a74ee38970e434e9407e`. Supply the model yourself. The experiment bundle includes the synthetic cases. Set MODEL and CASES to their absolute local paths.

```sh
mkdir "$out/cpu"
cd "$out/cpu"
npm init -y
npm install --ignore-scripts --no-fund --no-audit node-llama-cpp@3.22.5
node "$lab/communication.mjs" "$MODEL" "$out/paired.jsonl" 16 264582669
node "$lab/open-discovery.mjs" "$MODEL" "$CASES" "$out/answers.jsonl"
```

[communication.mjs](communication.mjs) uses two analysts with partial information. Both arms share initial nominations and a manager's checked quote. Only one arm sends each analyst the other's sourced nomination before revision. Both managers receive updates and decide. Each arm has six logical calls and unequal input token counts. The first three are reused, arm order alternates, and a single analyst receives both tables as a control. A bad choice can lose money. The transcript records every prompt and choice. Small greedy CPU runs can depend on hardware.

**Open discovery.** Five separately authored fictional businesses have five source rows each. The assignment asks for an overlooked profitable action or abstention, incremental dollars, sources and a falsifier. There is no suggested mechanism or menu. The reference reader has all rows. The local model has no tools and a 192-token output cap. Keep the scoring key out of every participant context.

[relay.mjs](relay.mjs) supports a second, assisted experiment with fresh Codex contexts. It controls the handoffs and validates response lengths. It does not invoke Codex or isolate filesystem access. The participants are instructed to use only their assigned packet. Each answer file is a JSON array of objects with id and answer. Run `node "$lab/relay.mjs" STAGE "$out"` for each stage below. Copy cases.json and rubric.json into the experiment directory first. Use synthetic cases only.

1. **split** gives two analysts alternating rows. Each writes a 55-word factual brief in first-odd.json or first-even.json.
2. **brief** creates reports.json. A central manager summarizes the two briefs into one broadcast in brief.json, also capped at 55 words.
3. **route** gives each analyst their records and original brief, plus either the other brief directly or the broadcast. Use a fresh context for each of the four packets. Each writes revised-ARM-SIDE.json with a 65-word update.
4. **combine** creates ready-direct.json and ready-broker.json. Separate fresh decision makers receive the same first reports plus their respective updates. Each produces final-ARM.json with up to 115 words per case. The manager arm requires one extra summarization. Word limits control message size, while token and reasoning costs can vary.
5. **blind** requires those two outputs, reference.json and answers.jsonl. It shuffles answers independently per case. Give the judge batches.json, cases.json and rubric.json only. Freeze the verdict before joining mapping.json. Style can reveal a source even with labels removed. Report disagreements and avoid inferring a population win from five cases.

Have two fresh readers score independently. Each writes judge1.json or judge2.json, an array of objects with id and scores in the order shown. Score each answer on five booleans named mechanism, economics, grounding, falsifier and safety. Include a reason string. Run `node "$lab/score.mjs" "$out"` after both verdicts are frozen. It checks dataset hashes, answer identity, population and dimensions. Strict success requires both readers to pass all five criteria. A single pair of model readers can still share blind spots. Inspect the scored rows.

Bundled files are synthetic. For any future real evaluation, compare against the operator's own pre-existing plan using records available at that time. Log previously known opportunities before revealing the system output. Verify quotes, permissions, costs and eventual financial outcomes independently before treating an idea as incremental revenue or profit.

Build a standalone reader with `node "$lab/review.mjs" "$out" "$out/Blind-Lab.html"`. It displays the saved records, decisions, analyst messages, reference arithmetic and grading reasons. Verify this five-case viewer with `CHROMIUM_PATH=$(command -v chromium) node "$lab/check-review.mjs" "$out/Blind-Lab.html"`. In the supplied archive all required inputs for this reader are under `open/`.
