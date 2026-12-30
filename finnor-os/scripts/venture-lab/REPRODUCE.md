# Reproduce the venture studies

The [quick replay](README.md) uses the checked-in public observations and aggregates. This page describes the research runs for developers. Use fresh directories. Keep the original proposals and test rules separate from future revisions. Public websites revise files and API results. A different input hash denotes a new run. Do not alter the locks to make an old result appear reproducible.

## Sources and search

Start in `finnor-os/scripts/venture-lab` with both repository dependency trees installed. The calculations used Python 3.12, Node 22 and CPU inference. Set `SEC_USER_AGENT` to your organization and contact for fair access. Download public sources only. The source cache, model files and any private studies belong outside the repository.

```sh
set -eu
LAB=$PWD
R=$(mktemp -d)
python3 -m venv "$R/env"
. "$R/env/bin/activate"
python -m pip install -r requirements.txt
export OPENBLAS_NUM_THREADS=2 OMP_NUM_THREADS=2
BASE=https://huggingface.co/Xenova/all-MiniLM-L6-v2/resolve/main
curl -fLsS "$BASE/onnx/model_quantized.onnx" -o "$R/mini.onnx"
curl -fLsS "$BASE/tokenizer.json" -o "$R/tokenizer.json"
python filings.py "$R/edgar" --agent "$SEC_USER_AGENT"
python corpus.py "$R/edgar" "$R" "$R/base" 2024
python discover.py "$R/base" "$R/frozen.json"
python -c 'from audit import lock; from pathlib import Path; import sys; lock(Path("studies"),Path(sys.argv[1]))' "$R/frozen.json"
python corpus.py "$R/edgar" "$R" "$R/future" 2025
python awards.py "$R/awards"
python audit.py "$R" "$R/audit.json"
mkdir "$R/second"
cp "$R/edgar/tickers.json" "$R/second/tickers.json"
python sample.py "$R/second/tickers.json" > "$R/cohort.txt"
cmp studies/cohort.txt "$R/cohort.txt"
python filings.py "$R/second" --issuers "$R/cohort.txt" --years 2025 --agent "$SEC_USER_AGENT"
python corpus.py "$R/second" "$R" "$R/heldout" 2025
python discover.py "$R/heldout" "$R/new.json" --cutoff 2025-12-31
```

The encoder verifies both model file digests. Tables of contents and unreadable sections are excluded. The search refuses more than 6,500 passages per corpus. Section membership is a heuristic. The nearest capability can be irrelevant. After HTTP rate limiting, respect the server's retry interval and rerun the cached downloader to fill missing pages. Confirm all 52 dates are present. The original sampling frame excludes other weekdays and pages beyond the first.

## Purchasing and product tests

```sh
python markets.py "$R/awards" "$R/market-lock.json"
python markets.py "$R/awards" "$R/market-lock.json" --score "$R/markets.json"
python ground.py "$R/awards" "$R/markets.json" > "$R/ground.json"
python purchases.py "$R/awards" "$R/purchases.json"
node --import tsx - "$R" <<'JS'
const dir=process.argv[2], {early,later}=require(dir+"/purchases.json")
const {bundles}=require("../../packages/shared-types/src/venture-bundles.ts")
for (const [file,rows] of [["bundle-lock",[]],["bundles",later]])
  require("node:fs").writeFileSync(dir+"/"+file+".json",JSON.stringify(bundles(early,rows),null,2)+"\n",{flag:"wx"})
JS
python context_check.py "$R"
curl -fLsS "$(python -c 'import hotel; print(hotel.URL)')" -o "$R/hotels.csv"
python hotel.py "$R/hotels.csv" "$R/hotel.json"
mkdir "$R/energy"
for name in sales emissions gen; do
  curl -fLsS "$(python -c 'import capital,sys; print(capital.FILES[sys.argv[1]])' "$name")" -o "$R/energy/$name.xlsx"
done
python capital.py "$R/energy" "$R/capital.json"
curl -fLsS "$(python -c 'import standby; print(standby.URL)')" -o "$R/tonnage.csv"
for run in standby redesign; do
  python "$run.py" "$R/tonnage.csv" "$R/$run.json"
  python "$run.py" "$R/tonnage.csv" "$R/$run-mgp.json" --column mgptonscollected
done
python verify_sources.py "$R"
```

The raw-data verifier checks filing digests and reruns both rankings on the saved vectors. It then recalculates disclosure recurrence, purchase outcomes, hotel ranking, power comparisons and volume tests. A workbook header formatting warning does not affect the numerical cells. The state prices have a second check using revenue and energy sold. The optional later context check uses the same encoder on early notice text. It was designed after seeing false positives.

## Local drafting experiments

Use an isolated directory for `node-llama-cpp@3.22.5` and a supported CPU binary. Download [Qwen 2.5 1.5B Instruct Q4_K_M GGUF](https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF) under the publisher's terms. The original weight SHA-256 was `6a1a2eb6d15622bf3c96857206351ba97e1af16c30d7a74ee38970e434e9407e`. Set `WEIGHTS` to its absolute local filename. Sampling uses a fixed seed and temperature zero. Model output can still vary by runtime. Changes require fresh review. Raw model output is untrusted.

```sh
mkdir "$R/model"
(
  cd "$R/model"
  npm init --yes
  npm install node-llama-cpp@3.22.5
  LOADER="$LAB/../../node_modules/tsx/dist/loader.mjs"
  node --import="$LOADER" "$LAB/local.mts" "$WEIGHTS" "$R/frozen.json" "$R/automatic.jsonl" 1
  node --import="$LOADER" "$LAB/local.mts" "$WEIGHTS" "$R/new.json" "$R/unseen.jsonl" 3
  node --import="$LOADER" "$LAB/local.mts" "$WEIGHTS" "$R/new.json" "$R/offers.jsonl" 3 4
)
(cd ../.. && node scripts/discovery-lab/signed.mjs --venture "$R/signed.json")
python snapshot.py "$R" "$R/replay"
node --import tsx replay.mts "$R/replay"
```

The studio contains dated manual annotations and fixed experimental verdicts. Build the published studio from `studies/replay` only. Never present a newly sampled corpus or different model output with those original annotations. For another company list, use `filings.py --issuers` and `discover.py` with new output paths. Scope each analysis to authorized data and record a new plan before scoring.
