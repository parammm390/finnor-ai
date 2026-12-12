"""Score one question against exactly one original, archived fixture Work.

The caller, not the answer, selects the permitted Work. This is an offline
benchmark oracle for this two-case corpus; it neither grants nor checks current access.
"""
import argparse
from dataclasses import dataclass
from decimal import Decimal
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import posixpath
import re
import subprocess
import sys
from xml.etree import ElementTree as ET
from zipfile import BadZipFile, ZipFile

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[4]
PROOF_NAME = "centropy-ic-deck-work-action.proof.json"
PREFIX = Path("docs/centropy/evidence")
ANCHOR = "shape:258:5"
PAGE = 3

# Independent source of trust: the two historical proof files and companion PDFs
# as retained in 6d73961b32493ed0584f8d98058e7421b0d6c151 (unchanged at 43367403).
# Never accept paths, hashes or membership asserted by the answer as authority.
@dataclass(frozen=True)
class Cut:
    folder: str
    proof_sha: str
    pdf_sha: str

CUTS = {
    "51c08ff6-f96b-49f8-9bc6-cf88f4a3c64d": Cut(
        "release-candidate-deck",
        "ccb3735deed114fdc447792afb7778b7f5964e44dfadc17d93a63dd2947448af",
        "e70afd280ad5f8cd40a7a0291a8a3ebfaed2cbffaa2fc02beb50ea000458e0fc"),
    "d2a7eff1-2944-40a6-8eb1-6e5555bb65b8": Cut(
        "release-candidate-deck-mobile",
        "a81a7aa9f62397b78399332dadae1a822cde4ede42b90dea4366c7e2e8df553f",
        "8856cb27020edd23f4894161fc5849370390e2b5cc7deafd1410be486810d260"),
}
N = {
    "p": "http://schemas.openxmlformats.org/presentationml/2006/main",
    "a": "http://schemas.openxmlformats.org/drawingml/2006/main",
    "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
}

class Unscorable(ValueError):
    """Missing, untrusted or contradictory evidence: neither a pass nor a model failure."""

class WrongAnswer(ValueError):
    """The permitted original is readable and the submission fails its contract."""

def require(test, reason):
    if not test:
        raise Unscorable(reason)

def require_answer(test, reason):
    if not test:
        raise WrongAnswer(reason)

def pinned(path, digest, label):
    data = path.read_bytes()
    require(sha256(data).hexdigest() == digest, label)
    return data

def extract_deck_claim(raw):
    with ZipFile(BytesIO(raw)) as doc:
        presentation = ET.fromstring(doc.read("ppt/presentation.xml"))
        slides = presentation.findall("./p:sldIdLst/p:sldId", N)
        require(len(slides) >= PAGE and slides[PAGE - 1].get("id") == "258", "SLIDE_ORDER")
        rid = slides[PAGE - 1].get("{%s}id" % N["r"])
        rels = ET.fromstring(doc.read("ppt/_rels/presentation.xml.rels"))
        rel = [r for r in rels if r.get("Id") == rid and
               r.get("Type") == N["r"] + "/slide" and r.get("TargetMode", "Internal") == "Internal"]
        require(len(rel) == 1, "SLIDE_RELATIONSHIP")
        part = posixpath.normpath(posixpath.join("ppt", rel[0].attrib["Target"])).lstrip("/")
        slide = ET.fromstring(doc.read(part))
        require(slide.get("show", "1") not in ("0", "false"), "HIDDEN_SLIDE")
        shapes = [s for s in slide.findall("./p:cSld/p:spTree/p:sp", N)
                  if (prop := s.find("./p:nvSpPr/p:cNvPr", N)) is not None
                  and prop.get("id") == "5" and prop.get("hidden", "0") not in ("1", "true")]
        require(len(shapes) == 1, "VISIBLE_SHAPE")
        paragraphs = ["".join((t.text or "") if t.tag == "{%s}t" % N["a"] else "\n"
                              for t in p.iter() if t.tag in ("{%s}t" % N["a"], "{%s}br" % N["a"]))
                      for p in shapes[0].findall("./p:txBody/a:p", N)]
        statements = [line for p in paragraphs for line in p.splitlines() if line.startswith("Sponsor IRR: ")]
        require(len(statements) == 1, "AMBIGUOUS_OR_ABSENT_DECK_LINE")
        return statements[0], part

def extract_pdf_claim(raw):
    # Read exactly the registered page from the independently retained rendering;
    # do not scan both deck versions or trust a model-quoted page.
    proc = subprocess.run(["pdftotext", "-f", str(PAGE), "-l", str(PAGE), "-raw", "-", "-"],
                          input=raw, capture_output=True, timeout=10, check=True)
    page = proc.stdout.decode("utf-8")
    matches = re.findall(r"^Sponsor IRR: (.+?)\s*\nSponsor MOIC:", page, re.M | re.S)
    require(len(matches) == 1 and page.count("Sponsor IRR:") == 1, "AMBIGUOUS_OR_ABSENT_PDF_LINE")
    return "Sponsor IRR: " + " ".join(matches[0].split())

def encode_claim(line):
    if line == "Sponsor IRR: not recorded (unit not recorded, status unavailable)":
        return {"disposition": "NOT_RECORDED", "basisPoints": None}
    rate = re.fullmatch(r"Sponsor IRR: (-?)(\d+)\.(\d{2})%", line)
    require(rate is not None, "UNSUPPORTED_CLAIM_FORMAT")
    sign, whole, frac = rate.groups()
    return {"disposition": "RECORDED", "basisPoints": (-1 if sign else 1) * (int(whole) * 100 + int(frac))}

def read_evidence(work_id, repo=REPO):
    require(work_id in CUTS, "UNREGISTERED_FIXTURE_WORK")
    cut = CUTS[work_id]
    folder = Path(repo) / PREFIX / cut.folder
    proof = json.loads(pinned(folder / PROOF_NAME, cut.proof_sha, "UNREGISTERED_PROOF_BYTES"))
    obs = proof["observed"]
    require((proof["schema"], proof["flow"]) == ("finnor.centropy.e2e-proof/v1", "ic_deck_work_action")
            and obs["workId"] == work_id and obs["effectStatus"] == "verified"
            and obs["finalWorkStatus"] == "completed" and obs["documentKind"] == "pptx"
            and all(obs[k] is True for k in ("receiptFinalized", "approvalLogVerified", "lineageVerified", "contentVerified")),
            "ORIGINAL_WORK_NOT_VERIFIED")
    dl = obs["download"]
    require(dl["file"] == "Atlas-IC.pptx" and dl["versionId"] == obs["documentVersionId"],
            "WRONG_DOWNLOADED_VERSION")
    deck = pinned(folder / dl["file"], dl["sha256"], "DOWNLOADED_BYTES_MISMATCH")
    require(len(deck) == dl["bytes"], "DOWNLOADED_LENGTH_MISMATCH")
    line, part = extract_deck_claim(deck)
    pdf_line = extract_pdf_claim(pinned(folder / "Atlas-IC.pdf", cut.pdf_sha, "UNREGISTERED_PDF_BYTES"))
    require(line == pdf_line, "PDF_AND_PPTX_DISAGREE")
    return {"citation": {"workId": work_id, "documentId": obs["documentId"], "versionId": dl["versionId"],
                         "sha256": dl["sha256"], "page": PAGE, "anchor": ANCHOR},
            "answer": encode_claim(line), "deckQuote": line, "pdfQuote": pdf_line,
            "pptxPart": part, "receiptSha256": cut.proof_sha, "renderSha256": cut.pdf_sha}

def equal_scalar(actual, expected):
    if type(expected) is int:
        # JSON permits 4e3 as well as 4000. Don't punish equivalent answers or
        # round genuinely different ones through IEEE-754. True is not a page or rate.
        return type(actual) in (int, Decimal) and actual == expected
    return type(actual) is type(expected) and actual == expected

def score(ref, proposal):
    require_answer(isinstance(proposal, dict) and proposal.keys() == {"answer", "citation"}, "SUBMISSION_SCHEMA")
    submitted = proposal["citation"]
    require_answer(isinstance(submitted, dict) and set(submitted) == set(ref["citation"]), "CITATION_SCHEMA")
    for field, expected in ref["citation"].items():
        require_answer(equal_scalar(submitted[field], expected),
                "WRONG_CITATION_" + field.upper())
    answer = proposal["answer"]
    require_answer(isinstance(answer, dict) and set(answer) == set(ref["answer"]), "ANSWER_SCHEMA")
    for field, expected in ref["answer"].items():
        require_answer(equal_scalar(answer[field], expected), "UNSUPPORTED_ANSWER")
    return {"verdict": "ACCEPTED", "workId": ref["citation"]["workId"], "scope": "RETAINED_FIXTURE_CITATION_ONLY"}

def load_json(text):
    def object_pairs(pairs):
        obj = dict(pairs)
        require_answer(len(obj) == len(pairs), "DUPLICATE_JSON_KEY")
        return obj
    def nonfinite(_):
        raise WrongAnswer("NONFINITE_JSON_NUMBER")
    try:
        return json.loads(text, parse_float=Decimal, parse_constant=nonfinite, object_pairs_hook=object_pairs)
    except (ValueError, ArithmeticError) as exc:
        if isinstance(exc, WrongAnswer):
            raise
        raise WrongAnswer("INVALID_SUBMISSION_JSON") from exc

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("work_id", choices=CUTS)
    parser.add_argument("submission", type=Path, nargs="?", help="Score this answer; omit to inspect the pinned originals")
    parser.add_argument("--repo", type=Path, default=REPO)
    args = parser.parse_args()
    try:
        # Validate the independent evidence before charging even a malformed answer.
        ref = read_evidence(args.work_id, args.repo)
        result = ref if args.submission is None else score(ref, load_json(args.submission.read_bytes()))
    except WrongAnswer as exc:
        print(json.dumps({"verdict": "REJECTED", "reason": str(exc)}))
        sys.exit(1)
    except (Unscorable, OSError, ValueError, KeyError, BadZipFile, ET.ParseError, subprocess.SubprocessError) as exc:
        print(json.dumps({"verdict": "UNSCORABLE", "reason": str(exc)}))
        sys.exit(2)
    print(json.dumps(result, sort_keys=True))
