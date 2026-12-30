"""Convert verified public runs into the small non-tenant evidence card."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys

here = Path(__file__).resolve().parent
data = Path(sys.argv[1])
report = Path(sys.argv[2])
proof = json.loads(subprocess.check_output([sys.executable, str(here/"isolate.py"), str(data), str(report)]))
replay = json.loads(report.read_bytes())
if replay["sourceSha256"] != "f1f9882b556d8b5e25f7a7574b6028a68cc990d5ea09c319604cf81e2bde81c9":
    raise ValueError("Different data vintage. Record a separate evaluation.")


def summarize(name):
    result = replay[name]
    return {
        "periods": result["offered"],
        "holdout": result["holdout"],
        "firstTest": result["rows"][-result["holdout"]]["id"],
        "lastTest": result["rows"][-1]["id"],
        "methods": result["scores"],
        "comparisons": result["comparisons"],
        "byRegime": {group["regime"]: dict(count=group["scores"]["A"]["count"],
                                           brier={k: v["brier"] for k, v in group["scores"].items()})
                     for group in result["regimes"]},
        "learningVsInformationBrierGain": result["learningVsInformation"],
        "incrementalEconomicCredit": None,
    }


evidence = dict(
    schema="finnor.public-capital-replay.v1",
    source="https://mba.tuck.dartmouth.edu/pages/faculty/ken.french/ftp/10_Industry_Portfolios_CSV.zip",
    vintage="202610 CRSP, monthly value weighted, truncated after December 2025",
    sourceCsvSha256=replay["sourceSha256"],
    protocol=replay["historical"]["protocol"],
    evaluationLockSha256=hashlib.sha256((here/"lock.json").read_bytes()).hexdigest(),
    historical=summarize("historical"), delayed=summarize("delayed"), controlled=summarize("controlled"),
    retrieval=proof, prospectiveShadow=None, realizedLive=None, discoveryCost=None, distanceTo100x=None,
    limits=["A fixed momentum proxy stands in for a missing historic FINNOR deployment.",
            "B uses pooling. C adds risk and regime. D is a rolling empirical reference.",
            "Repeated monthly market decisions share exposures. Vintage publication dates are unavailable.",
            "The controlled reversal tests mechanics. Only the public history has market basis points.",
            "No causal effect, investment performance or savings have been established."],
)
print(json.dumps(evidence, indent=2, allow_nan=False))
