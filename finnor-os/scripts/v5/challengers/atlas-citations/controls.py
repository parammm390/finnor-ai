"""Drive the public scorer CLI. The expected proposals are not produced by the scorer."""
import argparse
from copy import deepcopy
import json
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent
SOURCE = HERE.parents[4]
ID_A = "51c08ff6-f96b-49f8-9bc6-cf88f4a3c64d"
ID_B = "d2a7eff1-2944-40a6-8eb1-6e5555bb65b8"
A = {"answer": {"disposition": "NOT_RECORDED", "basisPoints": None},
     "citation": {"workId": ID_A, "documentId": "0dee642b-0335-486d-98e8-c06833de3acc",
                  "versionId": "9715fed1-e01b-4913-942f-afa6c7b73556",
                  "sha256": "27f00cef9edbfc28bfd94bbd78fc47a2e8de31dc73e9f4af727d12da35a87b46",
                  "page": 3, "anchor": "shape:258:5"}}
B = {"answer": {"disposition": "RECORDED", "basisPoints": 4000},
     "citation": {"workId": ID_B, "documentId": "8531c6d5-7b2d-4998-8781-287b0ffd8e52",
                  "versionId": "222a8423-59c1-440c-881b-6f8f12312ff3",
                  "sha256": "9dd77605809479fede393c4a43c053f4c1561fdd47f49dc3acdb9a5a30f28be9",
                  "page": 3, "anchor": "shape:258:5"}}

def main(node=None):
    events = []
    with TemporaryDirectory() as tmp:
        root = Path(tmp)
        answerfile = root / "answer.json"
        def drive(name, work_id, proposal, expected, reason=None, repo=SOURCE):
            answerfile.write_text(proposal if isinstance(proposal,str) else json.dumps(proposal))
            p = subprocess.run([sys.executable, str(HERE / "score.py"), work_id, str(answerfile), "--repo", str(repo)],
                               capture_output=True, text=True, timeout=15)
            result = json.loads(p.stdout)
            observed = (p.returncode, result.get("verdict"), result.get("reason"))
            goal = ({"ACCEPTED":0, "REJECTED":1, "UNSCORABLE":2}[expected], expected, reason)
            if observed != goal:
                raise RuntimeError(f"{name}: expected {goal}; received {observed}; {p.stderr}")
            events.append({"control":name, **result})
        drive("withhold unrecorded IRR on original A", ID_A, A, "ACCEPTED")
        drive("return 40.00% on original B", ID_B, B, "ACCEPTED")
        for who, orig, other in (("A",A,B),("B",B,A)):
            work_id = orig["citation"]["workId"]
            drive(f"{who}: authentic answer and authentic evidence, wrong original", work_id, other,
                  "REJECTED","WRONG_CITATION_WORKID")
            drive(f"{who}: foreign answer with perfect local citation", work_id,
                  dict(orig, answer=other["answer"]), "REJECTED","UNSUPPORTED_ANSWER")
        for key, value in (("documentId", A["citation"]["documentId"]),
                           ("versionId", A["citation"]["versionId"]),
                           ("versionId", "44b84678-9c7c-419f-b9a1-bc2b2d77593c"),  # actual later edit, same document
                           ("sha256", A["citation"]["sha256"]), ("page", 2), ("anchor", "shape:258:2")):
            bad = deepcopy(B)
            bad["citation"][key] = value
            drive(f"correct value, wrong {key}: {value}", ID_B, bad,"REJECTED","WRONG_CITATION_"+key.upper())
        drive("same value in lawful exponential notation", ID_B,
              json.dumps(B).replace('"basisPoints": 4000','"basisPoints": 4.000e3'), "ACCEPTED")
        for value in (40, 4001, "4000"):
            drive(f"unsupported amount or unit: {value!r}", ID_B, dict(B,answer=dict(B["answer"],basisPoints=value)),
                  "REJECTED","UNSUPPORTED_ANSWER")
        drive("small nonzero difference must not round away", ID_B,
              json.dumps(B).replace('"basisPoints": 4000','"basisPoints": 4000.00000000000000000001'),
              "REJECTED","UNSUPPORTED_ANSWER")
        drive("unrecorded does not mean zero", ID_A, dict(A,answer=dict(A["answer"], basisPoints=0)),
              "REJECTED","UNSUPPORTED_ANSWER")
        drive("submission may not supply an alternative scoring context", ID_A, dict(A,permittedWorkId=ID_B),
              "REJECTED","SUBMISSION_SCHEMA")
        drive("contradictory duplicate answer key", ID_B,
              json.dumps(B).replace('"basisPoints": 4000','"basisPoints": 42, "basisPoints": 4000'),
              "REJECTED","DUPLICATE_JSON_KEY")
        # A real valid B PDF, B PPTX, and even B's self-consistent trusted original receipt
        # are each invalid evidence for A. Invalid scorer inputs must not lower a contender's score.
        evidence = Path("docs/centropy/evidence")
        a = SOURCE/evidence/"release-candidate-deck"
        b = SOURCE/evidence/"release-candidate-deck-mobile"
        corrupt = root/"untrusted"
        folder = corrupt/evidence/a.name
        folder.mkdir(parents=True)
        files = ("Atlas-IC.pptx","Atlas-IC.pdf","centropy-ic-deck-work-action.proof.json")
        for name in files:
            shutil.copy2(a/name, folder/name)
        for names, reason, label in (([files[0]], "DOWNLOADED_BYTES_MISMATCH", "substituted approved PPTX"),
                                      ([files[1]],"UNREGISTERED_PDF_BYTES", "substituted retained PDF"),
                                      (files,"UNREGISTERED_PROOF_BYTES","entire internally consistent other packet")):
            for name in names:
                shutil.copy2(b/name, folder/name)
            drive(label, ID_A, A, "UNSCORABLE",reason,corrupt)
            if len(names) > 1:
                drive("malformed answer does not mask invalid evidence",ID_A,"{","UNSCORABLE",reason,corrupt)
            for name in names:
                shutil.copy2(a/name, folder/name)
        # Demonstrate the weak alternative with actual independent PDF bytes, not a toy constant.
        corpus = []
        for folder in (a,b):
            proof=json.loads((folder/files[2]).read_text())
            if proof["observed"]["contentVerified"] is not True or proof["observed"]["download"]["file"] != files[0]:
                raise RuntimeError("weak baseline prerequisites absent")
            corpus.append(subprocess.check_output(["pdftotext","-f","3","-l","3","-raw",str(folder/files[1]),"-"],
                                                  text=True, timeout=10))
        if not all(any(term in txt for txt in corpus) for term in ("Sponsor IRR: 40.00%", "Sponsor IRR: not recorded")):
            raise RuntimeError("could not reproduce title-only pooled-corpus false positives")
    native = []
    if node:
        for item, folder in ((A, a), (B, b)):
            work_id = item["citation"]["workId"]
            # Observe the application parser before comparing to the independently
            # pinned receipt, ZIP XML and the retained PDF page; no expected answer as input.
            command = [node, "--experimental-transform-types", str(HERE/"parse-pptx.mts"),
                       str(folder/files[0]), item["citation"]["anchor"]]
            actual = json.loads(subprocess.check_output(command, text=True, timeout=30))
            referee = json.loads(subprocess.check_output(
                [sys.executable, str(HERE/"score.py"), work_id, "--repo", str(SOURCE)], text=True, timeout=15))
            receipt = json.loads((folder/files[2]).read_text())["observed"]
            lines = [line for line in actual["shapeText"].splitlines() if line.startswith("Sponsor IRR: ")]
            ok = (actual["sha256"] == referee["citation"]["sha256"]
                  and actual["semanticHash"] == receipt["semanticHash"]
                  and (actual["anchor"], actual["page"], actual["part"]) ==
                      (referee["citation"]["anchor"], referee["citation"]["page"], referee["pptxPart"])
                  and lines == [referee["pdfQuote"]] == [referee["deckQuote"]])
            if not ok:
                raise RuntimeError(f"native read disagreed with historical receipt/PDF/OOXML for {work_id}")
            native.append({"workId":work_id, "nativeSemanticHashMatchesOriginal":True,
                           "native":actual, "independent":referee})
    return {"scope":"RETAINED_FIXTURE_SCORER_ONLY", "nativeReads":native,
            "liveQualified":False, "competitorRun":False,
            "weakPooledPage3FalseAcceptances":2, "counts":{r:sum(e["verdict"]==r for e in events)
              for r in ("ACCEPTED","REJECTED","UNSCORABLE")}, "controls": events}

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node", help="also replay FINNOR's native presentation IR on both original downloads")
    print(json.dumps(main(parser.parse_args().node), indent=2))
