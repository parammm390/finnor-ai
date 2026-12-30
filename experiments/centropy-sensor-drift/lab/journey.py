"""Local simulator script. No remote providers, human actions, or real transactions."""
from pathlib import Path
from tempfile import TemporaryDirectory
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from centropy.book import Book
from centropy.records import digest, Invalid
from .cases import public
from .replay import reply


def receipt(tag="bundle-9", at=27, revision=1):
    data=dict(source="recipient scanner",load=tag, unit="min", arrival=at, accepted=True,
              rev=revision,quantity=1,ref=f"scan-{tag}-v{revision}")
    if revision>1:
        data["replaces"]=f"scan-{tag}-v{revision-1}"
    return data


def start(b, key="W", parent=None):
    b.register(key,public(),parent)
    b.grant(key,10)
    b.request(key)


def receive(b,key="W",value=4):
    sensor=b.get(key)["sensor"]
    return b.select(key,3,reply(sensor,value,challenge=b.challenge(key)))


def intent(b, key="W", refuse=False):
    start(b,key)
    receive(b,key)
    if refuse:
        b.assign(key,"operator A",3,False)
    b.assign(key,"operator B",3)
    b.intent(key,3,"bundle-9")


def rejected(fn):
    try:
        fn()
    except Invalid as e:
        return str(e)
    raise AssertionError("required refusal missing")


def snapshot(b,key):
    return dict(state=b.get(key), events=b.trace(key), journal=b.entries(key))


def compete(folder):
    with Book(folder) as b:
        for name in ("one","two"):
            b.register(name,public())
            b.grant(name,5)
    barrier=Barrier(2)
    def try_read(name):
        with Book(folder) as b:
            barrier.wait(timeout=10)
            try:
                b.request(name)
                return "acquired"
            except Invalid as e:
                return str(e)
    with ThreadPoolExecutor(max_workers=2) as workers:
        return sorted(workers.map(try_read,["one","two"]))


def exercise(root):
    paths={}
    for label in ("complete","refused","race","veto","ambiguous","crash","late","stale","slow","relay"):
        folder=root/label
        folder.mkdir()
        paths[label]=folder
    out={"race":compete(paths["race"])}
    for mode in ("complete","refused"):
        with Book(paths[mode]) as b:
            b.register("control",public("stop"))
            b.grant("control",5)
            b.select("control",0)
            b.assign("control","operator B",0)
            b.internal("control",0)
            b.close("control",0)
            other=digest(snapshot(b,"control"))
            intent(b,refuse=mode=="refused")
            b.dispatch("W",3,loss=True)
            spent=b.get("W")["spent"]
        with Book(paths[mode]) as b:
            saved=b.get("W")["spent"]
            if not b.reconcile("W",4):
                raise AssertionError("unmatched")
            b.credit("W",22,26000,"memo-1")
            posted=b.get("W")["posting"]
            b.accept("W",27,receipt())
            original=b.assess("W",28)
            b.follow("W",29,dict(resource="tomorrow",minimum=12000,expiry=60,ref="option-2"))
            first=b.get("W")["next"]
            b.correct("W",40,receipt(at=32,revision=2))
            revised=b.get("W")
            after=b.get("W")["next"]
            b.close("W",41)
            out[mode]=dict(work=snapshot(b,"W"), effects=b.provider.count(), before_restart=spent,
                after_restart=saved, credit=posted, before=original, after=revised["assessment"],
                next=[first,after], other_unchanged=other==digest(snapshot(b,"control")))
    with Book(paths["veto"]) as b:
        intent(b)
        b.revoke("W",3)
        out["veto"]=dict(refusal=rejected(lambda:b.dispatch("W",3)),writes=b.provider.count())
    with Book(paths["ambiguous"]) as b:
        b.register("P",public("stop"))
        b.cancel("P",0)
        start(b,parent="P")
        receive(b)
        b.assign("W","operator A",3)
        b.intent("W",3,"bundle-9")
        b.dispatch("W",3,loss=True)
        b.provider.write(b.get("W")["intent"])  # Independent duplicate injected by the lab.
        b.reconcile("W",4)
        out["ambiguous"]=dict(child=b.get("W")["phase"],writes=b.provider.count(),
            parent_close=rejected(lambda:b.close("P",5)),events=b.trace("W"))
    with Book(paths["crash"]) as b:
        intent(b)
        try:
            b.dispatch("W",3,crash=True)
        except ConnectionError:
            pass
    with Book(paths["crash"]) as b:
        blocked=rejected(lambda:b.dispatch("W",3))
        b.reconcile("W",4)
        out["crash"]=dict(blocked=blocked,phase=b.get("W")["phase"],effects=b.provider.count(),
                          spent=b.get("W")["spent"],events=b.trace("W"))
    with Book(paths["late"]) as b:
        start(b)
        sensor=b.get("W")["sensor"]
        b.select("W",5)
        b.assign("W","operator B",5)
        b.internal("W",5)
        b.late("W",reply(sensor,4,minute=6))
        b.close("W",6)
        out["late"]=snapshot(b,"W")
    with Book(paths["stale"]) as b:
        start(b)
        stale=reply(b.get("W")["sensor"],4,challenge="other-shipment")
        msg=rejected(lambda:b.select("W",3,stale))
        out["stale"]=dict(rejected=msg, actual=receive(b,value=16))
    with Book(paths["slow"]) as b:
        start(b)
        receive(b,value=16)
        b.assign("W","operator A",3)
        b.internal("W",3)
        b.close("W",7)
        out["slow"]=snapshot(b,"W")
    with Book(paths["relay"]) as b:
        b.register("W",public("relay"))
        b.grant("W",5)
        b.select("W",0)
        b.assign("W","operator A",0)
        b.intent("W",0,"two-leg")
        b.dispatch("W",0)
        b.reconcile("W",1)
        b.accept("W",29,receipt("two-leg",29))
        b.assess("W",30)
        b.close("W",31)
        out["relay"]=snapshot(b,"W")
    return out


def replay():
    with TemporaryDirectory() as root:
        return exercise(Path(root))
