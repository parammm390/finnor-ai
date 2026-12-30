"""Commit once to one fixed byte stream. Branch local answers only after commitment."""
import json
import subprocess
import sys
import shutil
from pathlib import Path
from tempfile import TemporaryDirectory
from centropy.records import digest, encode, contract
from .cases import public, row

ROOT=Path(__file__).resolve().parents[1]


def reply(instrument, value, minute=None, challenge=None):
    answer=dict(instrument=instrument["key"],value=value,unit=instrument["unit"],as_of=0,
                rights="planner",minute=instrument["minutes"] if minute is None else minute,
                **{"from":instrument["owner"]})
    if challenge is not None:
        answer["challenge"]=challenge
    return answer


def blind():
    # Fresh interpreter with only the product in the working directory. No fixture label,
    # CLI file name, latent value, or environment marker is passed to the selector.
    with TemporaryDirectory() as clean:
        shutil.copytree(ROOT/"centropy",Path(clean)/"centropy",ignore=shutil.ignore_patterns("__pycache__"))
        def invoke(operation,data):
            return subprocess.run([sys.executable,"-B","-S","-m","centropy",operation],
                cwd=clean,input=encode(data),env={"PYTHONHASHSEED":"0","LC_ALL":"C.UTF-8"},
                text=True,capture_output=True,check=True).stdout
        rows=public()
        payload=invoke("plan",rows)
        if invoke("plan",rows[::-1]) != payload:
            raise ValueError("ordering changed plan")
        before=json.loads(payload)
        question=before["proposal"]["instrument"]
        p=next(s for s in contract(rows)[0]["instruments"] if s["key"]==question)
        branches={}
        # No world has been selected before this point. Fork a single committed state.
        for name,value,minute in [("early",4,3),("blocked",16,3),("silent",None,5),("late",4,6)]:
            answer=None if value is None else reply(p,value,minute)
            after=json.loads(invoke("decide",dict(records=rows,before=before,
                                  answer=answer if minute<=before["deadline"] else None)))
            branches[name]=dict(before_digest=digest(before),receipt=answer,after=after,
                                ignored_after_timeout=minute>before["deadline"])
        decorated=rows+[row("N1","lot","ink colour","teal","print notes")]
        alternate=json.loads(invoke("plan",decorated))
        if alternate["proposal"] != before["proposal"]:
            raise ValueError("nuisance sensitivity")
        return dict(public_sha256=digest(rows),before=before,branches=branches,noise=alternate["proposal"],
                    controls=["one pre-observation call shared by both forks","reversed input","ink colour"])
