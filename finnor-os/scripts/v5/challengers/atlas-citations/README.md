# Grounded financial knowledge (#4): two retained Atlas citation cuts

Question in both cases: **“According to this Work’s approved IC deck, what sponsor IRR was recorded?”** The evaluator supplies one permitted original Work, separately from the answer. A response must cite that Work, its exact output document/version and download SHA-256, page and FINNOR shape anchor. Express a recorded percent as a JSON number in exact integer basis points (equivalent numeric spellings count); abstain as `NOT_RECORDED` only when the cited original says so. This is a two-case scoring contract, not a general restriction on how end users phrase answers.

| Original Work (prefix) | Output document/version (prefixes) | Download SHA-256 (prefix) | What the page says |
| --- | --- | --- | --- |
| `51c08ff6` | `0dee642b / 9715fed1` | `27f00cef` | Sponsor IRR: not recorded (unit not recorded, status unavailable) |
| `d2a7eff1` | `8531c6d5 / 222a8423` | `9dd77605` | Sponsor IRR: 40.00% |

These are **two distinct output documents and Works for the same IC case**, not two timeseries observations, and not successive revisions of one document. Both historical user-path proofs record a verified effect, finalized receipt, verified approval log, lineage, and the exact version/hash of the downloaded `Atlas-IC.pptx`. An independent offline examiner reads the selected PPTX’s relationships/visible shape, and Poppler reads only page 3 of its separately pinned PDF rendering. Both refer to slide ID 258, shape 5, page 3. The application’s native presentation reader is an additional independent implementation check: it must recover the original semantic hash, node location and text for each exact PPTX. The PDFs are corroboration, **not** receipts of a signed PDF download.

The failure this catches is observable without creating bad fixtures: both original receipts explicitly say `contentVerified: true`, both files have the same download name, and both answers occur on a real page 3. A title/pooled-corpus check therefore admits **both swapped answers**. The strict scorer requires the correct answer even with a perfect citation, and the correct citation even with a correct answer. It distinguishes an untrustworthy scoring packet from a wrong competitor answer.

## Reproduce

From this directory in the FINNOR checkout (unchanged six original input files pinned by proofs and PDFs from `6d73961b`, also present at `43367403`):

```sh
python3 controls.py                    # Python 3.10+ and pdftotext (Poppler) on PATH
python3 controls.py --node node        # also uses FINNOR's installed lockfile deps; Node 22.22.3 verified
python3 score.py 51c08ff6-f96b-49f8-9bc6-cf88f4a3c64d
python3 score.py d2a7eff1-2944-40a6-8eb1-6e5555bb65b8 path/to/submission.json
```

The inspection command emits the exact citation, answer and independent readbacks. Send only its `answer` and `citation` objects in a submission; the answer does not get to select or widen the permitted cut. Exit 0 means accepted, 1 wrong/malformed answer, 2 unscorable (e.g. substituted PDF/deck/proof or missing renderer). `controls.py` uses fresh temporary files, drives the CLI in separate processes and fails if any disposition or reason differs. It exercises the known originals, both whole-record and answer-only swaps, the same document’s known later edit ID, wrong anchor/page/units, a withheld value misreported as zero, and substituted evidence packets, including a bad packet paired with a malformed answer. No credentials, model calls, network, database or production changes.

**Scope:** retained fixture evidence and an evaluator control only. The current FINNOR parser is exercised with a supplied anchor; this is not a fresh signed user journey or live permission decision, blind language-model retrieval, an external challenger run, an accuracy/latency/cost baseline, or a 100× capability. A rights-cleared withheld corpus with independent questions/labels, matched equipped contenders and charged costs remains required. The existing Stage 4 score is unchanged.
