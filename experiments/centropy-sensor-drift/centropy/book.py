"""Transactional local Work register. All clocks are simulated integer minutes."""
import json
import sqlite3
from secrets import token_hex
from contextlib import contextmanager
from fractions import Fraction as F
from .records import Invalid, require, whole, encode, digest, contract, project
from .reason import plan, decide, partitions, guarded_price, resolve
from .metrology import inspect, physical_check
from .physics import check_route, demand, legal_read, worlds, ready, validate
from .provider import Provider


class Book:
    def __init__(self, directory):
        self.db = sqlite3.connect(directory / "book.sqlite", isolation_level=None, timeout=10)
        self.db.executescript("""
        PRAGMA foreign_keys=ON;
        PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS work(id TEXT PRIMARY KEY, parent TEXT REFERENCES work,
            phase TEXT NOT NULL, body TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS events(n INTEGER PRIMARY KEY, id TEXT REFERENCES work,
            kind TEXT, at INTEGER, detail TEXT, previous TEXT, checksum TEXT);
        CREATE TABLE IF NOT EXISTS locks(resource TEXT PRIMARY KEY, id TEXT REFERENCES work);
        CREATE TABLE IF NOT EXISTS releases(resource TEXT PRIMARY KEY, minute INTEGER);
        CREATE TABLE IF NOT EXISTS suspensions(op TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS reads(challenge TEXT PRIMARY KEY, id TEXT UNIQUE REFERENCES work);
        CREATE TABLE IF NOT EXISTS loads(load TEXT PRIMARY KEY, id TEXT UNIQUE REFERENCES work);
        CREATE TABLE IF NOT EXISTS matched(serial INTEGER PRIMARY KEY, id TEXT UNIQUE REFERENCES work);
        CREATE TABLE IF NOT EXISTS journal(n INTEGER PRIMARY KEY, id TEXT REFERENCES work,
            debit TEXT, credit TEXT, cents INTEGER CHECK(typeof(cents)='integer' AND cents>=0));
        """)
        self.provider = Provider(directory / "provider.sqlite")

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.db.close()
        self.provider.close()

    def get(self, key):
        result = self.db.execute("SELECT body FROM work WHERE id=?", (key,)).fetchone()
        require(result is not None, "unregistered Work")
        return json.loads(result[0])

    def trace(self, key):
        return [dict(work=key, kind=k, minute=at, data=json.loads(data), previous=prev, checksum=h)
                for k,at,data,prev,h in self.db.execute(
                    "SELECT kind,at,detail,previous,checksum FROM events WHERE id=? ORDER BY n",(key,))]

    def entries(self, key):
        return [dict(debit=d, credit=c, cents=n) for d,c,n in self.db.execute(
            "SELECT debit,credit,cents FROM journal WHERE id=? ORDER BY n",(key,))]

    def _event(self, w, kind, data):
        prev = self.db.execute("SELECT checksum FROM events WHERE id=? ORDER BY n DESC LIMIT 1",(w["id"],)).fetchone()
        link = prev[0] if prev else ""
        payload = [w["id"], kind, w["clock"], data, link]
        self.db.execute("INSERT INTO events(id,kind,at,detail,previous,checksum) VALUES(?,?,?,?,?,?)",
                        (w["id"], kind, w["clock"], encode(data), link, digest(payload)))

    @contextmanager
    def _tx(self):
        self.db.execute("BEGIN IMMEDIATE")
        try:
            yield
            self.db.commit()
        except BaseException:
            self.db.rollback()
            raise

    @contextmanager
    def _edit(self, key, minute, *allowed):
        with self._tx():
            w = self.get(key)
            require(w["phase"] in allowed, "wrong phase: "+w["phase"])
            require(whole(minute) >= w["clock"], "clock rollback")
            w["clock"] = minute
            yield w
            self._save(w)

    def _save(self, w):
        require(whole(w["spent"]) <= self._terms(w)["tariff"]["budget"], "budget exceeded")
        self.db.execute("UPDATE work SET phase=?, body=? WHERE id=?", (w["phase"],encode(w),w["id"]))

    def _terms(self, w):
        return validate(contract(w["records"])[0])

    def _entry(self, w, debit, credit, n):
        if whole(n):
            self.db.execute("INSERT INTO journal(id,debit,credit,cents) VALUES(?,?,?,?)",
                (w["id"],debit,credit,n))

    def _spend(self, w, purpose, amount):
        if whole(amount):
            w["spent"] += amount
            self._entry(w, purpose, "obligations", amount)

    def _lock(self, w, resource):
        last = self.db.execute("SELECT minute FROM releases WHERE resource=?",(resource,)).fetchone()
        require(not last or last[0]<=w["clock"],"retroactive allocation")
        owner = self.db.execute("SELECT id FROM locks WHERE resource=?",(resource,)).fetchone()
        require(not owner or owner[0]==w["id"], "resource busy")
        if not owner:
            self.db.execute("INSERT INTO locks VALUES(?,?)",(resource,w["id"]))

    def _free(self, w, resource=None):
        for (item,) in self.db.execute("SELECT resource FROM locks WHERE id=?",(w["id"],)).fetchall():
            if resource is None or item==resource:
                until=w["clock"]
                if w["phase"]=="internal":
                    until=max(until,w["decision"]["deadline"]+1)
                self.db.execute("INSERT OR REPLACE INTO releases VALUES(?,?)",(item,until))
                self.db.execute("DELETE FROM locks WHERE resource=?", (item,))

    def suspend(self, op, by):
        require(by=="controller","no suspension right")
        with self._tx():
            self.db.execute("INSERT OR IGNORE INTO suspensions VALUES(?)",(op,))

    def _qualified(self, op):
        # Independently qualified simulator primitives. New real operations cannot run here.
        require(op in {"haul","inspect","transmit"} and not self.db.execute(
            "SELECT 1 FROM suspensions WHERE op=?", (op,)).fetchone(), "no independent qualification")

    def _extra_delay(self,w):
        minutes=w["clock"]-w["picked"]["time"]
        self._spend(w,"delay",minutes*self._terms(w)["tariff"]["delay"])

    def _authority(self, w):
        a = w.get("grant")
        require(a and a["active"] and w["clock"] <= a["until"] and
                w["clock"] <= w["decision"]["deadline"], "no current authority")

    def register(self, key, rows, parent=None):
        visible = project(rows,"planner",0,0)["rows"]
        decision = plan(visible)
        t = contract(visible)[0]
        with self._tx():
            require(key and not self.db.execute("SELECT 1 FROM work WHERE id=?",(key,)).fetchone(), "already registered")
            if parent is not None:
                require(self.get(parent)["phase"] != "closed", "parent closed")
            w = dict(id=key, parent=parent, phase="registered", clock=0, records=visible,
                     decision=decision, spent=0, refused=[], held=False)
            self.db.execute("INSERT INTO work VALUES(?,?,?,?)",(key,parent,"registered",encode(w)))
            self._spend(w,"compute",t["tariff"]["compute"])
            self._spend(w,"monitor",t["tariff"].get("monitor",0))
            self._event(w,"registered",dict(evidence=decision["evidence"], plan=decision))
            self._save(w)
        return decision

    def grant(self, key, until, by="controller"):
        with self._edit(key,0,"registered") as w:
            require(by==self._terms(w)["permissions"]["veto"] and "grant" not in w, "not authorized")
            w["grant"] = dict(active=True, by=by, until=min(whole(until),w["decision"]["deadline"]))
            self._event(w,"authority",w["grant"])

    def revoke(self, key, minute, by="controller"):
        with self._edit(key,minute,"registered","reading","reserved","assigned","intent") as w:
            require(by==self._terms(w)["permissions"]["veto"] and "grant" in w, "no veto right")
            w["grant"]["active"]=False
            self._event(w,"revoked",w["grant"])

    def request(self, key):
        with self._edit(key,0,"registered") as w:
            self._authority(w)
            t, q = self._terms(w),w["decision"]["proposal"]
            require(q["kind"]=="request" and w["grant"]["until"]>=q["timeout"], "uncovered request")
            p = next(p for p in t["instruments"] if p["key"]==q["instrument"])
            require(legal_read(t,p), "read denied")
            self._qualified(p["op"])
            if q["hold"]:
                self._lock(w, t["fallback"]["resource"])
                self._spend(w, "displacement",t["fallback"]["hold"])
                w["held"]=True
            self._spend(w, "read",p["fee"])
            # A routing capability is minted AFTER selection. The reasoner never sees it.
            self.db.execute("INSERT INTO reads VALUES(?,?)",(token_hex(16),key))
            w.update(phase="reading", sensor=p)
            self._event(w,"request",dict(sensor=p, preserved=w["held"], fallback=q["fallback"],
                                          registration=digest(w["decision"])))
            return p["key"]

    def challenge(self, key):
        row=self.db.execute("SELECT challenge FROM reads WHERE id=?",(key,)).fetchone()
        require(row and self.get(key)["phase"]=="reading","no outstanding read")
        return row[0]

    def select(self, key, minute, answer=None):
        with self._edit(key,minute,"registered","reading") as w:
            self._authority(w)
            t, q = self._terms(w),w["decision"]["proposal"]
            require((q["kind"]=="request") == (w["phase"]=="reading"), "exposure before registration")
            require(answer is None or (w["phase"]=="reading" and answer["minute"]==minute), "future answer")
            if answer is not None:
                require(answer.get("challenge")==self.challenge(key),"receipt belongs to another request")
                answer={k:v for k,v in answer.items() if k!="challenge"}
            signal = answer if answer is not None else w.get("invalid")
            pick = decide(w["records"],w["decision"],signal)
            if answer is not None and minute<pick["time"]:
                w["invalid"]={"unverified":True}
                self._event(w,"invalid receipt",dict(digest=digest(answer)))
                return None
            require(minute==pick["time"],"wait until decision or timeout")
            if "review" in w:
                if pick["status"]=="observed":
                    pick = self._review_choice(w,answer,minute)
                    if pick["action"] is None:
                        safe = resolve(t,list(worlds(t)),w["sensor"],w["held"],minute,True)
                        pick = dict(safe,status="withdrawn reading",evidence=digest(w["review"]))
                        if pick["action"] not in ("local","stop"):
                            fallback = "local" if "local" in pick["alternatives"] and t["fallback"]["margin"]>0 else "stop"
                            pick.update(action=fallback,net=pick["alternatives"][fallback])
                pick["costs"]=dict(pick["costs"])
                pick["costs"]["audit review"]=w["review_spend"]
                pick["net"]=[str(F(x)-w["review_spend"]) for x in pick["net"]]
                pick["alternatives"]={k:[str(F(x)-w["review_spend"]) for x in pair]
                                       for k,pair in pick["alternatives"].items()}
            if w["phase"]=="reading":
                for field in ("delay","failure","rescue"):
                    self._spend(w,field,pick["costs"][field])
                self._spend(w,"compute",t["tariff"]["compute"])
            require(w["spent"]==sum(pick["costs"].values()),"spend mismatch")
            action = pick["action"]
            check_route(t,action,minute,w["held"])
            self._free(w)
            for asset in demand(t,action):
                self._lock(w,asset)
            w.update(phase="reserved", picked=pick, answer=answer)
            self._event(w,"reserved",dict(pick=pick,answer=answer,resources=demand(t,action)))
            return action

    def revise_audit(self, key, minute, corrections):
        """Reprice after authorized historical corrections, before an irreversible commitment.

        Submitted revisions belong to the same bounded set of historical slots. A fresh
        decision never buys a second reading, reopens the local option or changes the cutoff.
        """
        with self._edit(key, minute, "reading", "reserved", "assigned", "intent") as w:
            self._authority(w)
            sensor = w.get("sensor", {})
            require("audit" in sensor and corrections, "no monitored request")
            if "intent" in w:
                require(not self.provider.observe(w["intent"]["load"]), "possible effect, reconcile first")
            original = w["records"] + w.get("revisions", [])
            active = {r["id"]:r for r in project(original, "planner", minute, minute)["rows"]}
            replaced = set()
            for r in corrections:
                old = active.get(r.get("replaces"))
                require(old and old["id"] not in replaced and old["field"]=="duration" and
                        old["subject"].startswith(sensor["audit"]+"/") and not old["parents"] and
                        not r["parents"] and r["rev"] == old["rev"]+1 and
                        all(old[k]==r[k] for k in ("at","source","unit","field","subject")) and
                        r["seen"].get("planner")==minute and "planner" in r["rights"] and
                        (r["until"] is None or r["until"]>minute), "invalid calibration revision")
                replaced.add(old["id"])
            t = self._terms(w)
            before = w["decision"]
            require(before["proposal"]["kind"]=="request","no conditional decision")
            revisions = w.setdefault("revisions", [])
            revisions.extend(corrections)
            current = inspect(w["records"]+revisions,t,minute)[sensor["key"]]
            charge = t["tariff"]["compute"]+t["tariff"]["monitor"]
            tariff = t["tariff"]
            delay = max(0, minute-w.get("intent",{}).get("booked",w.get("picked",{}).get("time",0)))
            reserve = tariff["failed"]+tariff["rescue"]+delay*tariff["delay"]
            if w["phase"]=="reading":
                reserve = sum(before["proposal"]["fallback"]["costs"].values())-sum(
                    e["cents"] for e in self.entries(key) if e["debit"]!="audit review")
            if w["spent"] + charge + reserve > tariff["budget"]:
                w["phase"]="audit_hold"
                self._event(w,"unfunded audit hold",dict(revisions=corrections,required=charge+reserve))
                return "audit_hold"
            self._spend(w,"audit review",charge)
            w["review_spend"] = w.get("review_spend",0)+charge
            self._event(w,"audit revised",dict(revisions=corrections,prior=w.get("review",before["metrology"][sensor["key"]]),
                                               current=current,fee=charge))
            w["review"] = current
            if w["phase"]=="reading":
                return "pending"
            require(w["picked"]["status"]=="observed", "reading already retired")
            refreshed = self._review_choice(w, w["answer"], minute)
            same = refreshed["action"]==w["picked"]["action"]
            if same and current["usable"] and "intent" in w:
                same = (w["spent"] + w["intent"]["price"] <= t["tariff"]["budget"] and
                        w["intent"]["booked"]==minute)
            if same and current["usable"]:
                self._event(w,"reaffirmed",refreshed)
                return refreshed["action"]
            return self._withdraw(w,delay)

    def _withdraw(self,w,delay):
        t, minute, key, before = self._terms(w), w["clock"], w["id"], w["decision"]
        tariff=t["tariff"]
        if w["spent"]+delay*tariff["delay"]+tariff["failed"]+tariff["rescue"]>tariff["budget"]:
            w["phase"]="audit_hold"
            self._event(w,"unfunded reversal",dict(remaining=tariff["budget"]-w["spent"]))
            return "audit_hold"
        if "intent" in w:
            prior_intent = w.pop("intent")
            self._event(w,"intent withdrawn",prior_intent)
        # Charge the extra elapsed time, reversal and human rescue once. Never
        # rely on the retired reading to create a new irreversible commitment.
        self._spend(w,"delay",delay*tariff["delay"])
        for field in ("failure","rescue"):
            self._spend(w,field,t["tariff"]["failed" if field=="failure" else field])
        prior = w["picked"]
        costs = {}
        for entry in self.entries(key):
            if entry["credit"]=="obligations":
                item = entry["debit"]
                costs[item] = costs.get(item,0)+entry["cents"]
        # Releasing the prior reservation and exercising a preserved option
        # happen in one transaction. An unpreserved option cannot be recreated.
        f=t["fallback"]
        locks={r for (r,) in self.db.execute("SELECT resource FROM locks WHERE id=?",(key,))}
        can_keep=(w["held"] and f["resource"] in locks and minute<=f["extended"] and f["margin"]>0)
        action="local" if can_keep else "stop"
        net=(f["margin"] if can_keep else 0)-w["spent"]
        self._free(w)
        for resource in demand(t,action):
            self._lock(w,resource)
        new=dict(action=action,status="withdrawn reading",time=minute,costs=costs,net=[str(net)]*2)
        w.pop("operator",None)
        w.update(picked=new,phase="reserved")
        self._event(w,"decision withdrawn",dict(prior=prior,current=new,deadline=before["deadline"]))
        return action


    def _review_choice(self, w, answer, minute):
        t = self._terms(w)
        t["tariff"] = dict(t["tariff"],budget=t["tariff"]["budget"]-w["review_spend"])
        audit = w["review"]
        if audit["usable"]:
            p = dict(w["sensor"], minutes=minute)
            refreshed = guarded_price(t,list(worlds(t)),p,w["held"],audit)
            if refreshed:
                choice = next(b for b in refreshed["branches"] if b["observed"]==answer["value"])
                return dict(choice, status="observed", evidence=digest(audit), receipt=digest(answer))
        return dict(action=None)

    def late(self, key, answer):
        with self._edit(key,answer["minute"],"reserved","assigned","intent","uncertain","observed",
                        "accepted","assessed","internal","closed") as w:
            require(answer["minute"]>w["decision"]["deadline"],"not late")
            self._event(w,"late ignored",dict(receipt=digest(answer)))

    def assign(self,key,person,minute,accept=True):
        with self._edit(key,minute,"reserved") as w:
            self._authority(w)
            t = self._terms(w)
            require(person in t["permissions"]["people"] and person not in w["refused"], "operator unavailable")
            if not accept:
                w["refused"].append(person)
                self._spend(w,"reassignment", t["tariff"]["rescue"])
                self._event(w,"refused",person)
            else:
                w.update(phase="assigned", operator=person)
                self._event(w,"accepted assignment",person)

    def _instructions(self, w, load):
        t, action = self._terms(w), w["picked"]["action"]
        require(action not in ("stop","local"), "internal work only")
        path = check_route(t,action,w["clock"],w["held"])
        for edge in path:
            self._qualified(edge["op"])
        cost = sum(e["cost"] for e in path)
        actual = {r for (r,) in self.db.execute("SELECT resource FROM locks WHERE id=?",(w["id"],))}
        require(set(demand(t,action))==actual, "reservation lost")
        require(cost+w["spent"]<=t["tariff"]["budget"], "unfunded")
        return dict(load=load, route=action, origin=t["order"]["origin"], destination=t["order"]["target"],
                    quantity=t["order"]["units"], booked=w["clock"], price=cost)

    def intent(self, key, minute, load):
        with self._edit(key,minute,"assigned") as w:
            self._authority(w)
            require(isinstance(load,str) and load.strip(),"no physical tag")
            require(not self.provider.observe(load),"load already observed")
            self._extra_delay(w)
            instructions = self._instructions(w, load)
            self.db.execute("INSERT INTO loads VALUES(?,?)",(load,key))
            w.update(phase="intent",intent=instructions)
            self._event(w,"durable intent",instructions)

    def dispatch(self, key, minute, loss=False, crash=False, *, witness=None):
        # Serialize the final rights check with revoke. The provider commit is independent.
        with self._edit(key,minute,"intent") as w:
            self._authority(w)
            i = w["intent"]
            require(i==self._instructions(w,i["load"]), "stale or altered intent")
            require(not self.provider.observe(i["load"]), "possible prior effect, reconcile")
            if "preflight" in w["decision"]:
                self._qualified("inspect")
                gate = w["sensor"]["gate"]
                limit = w["decision"]["switches"][i["route"]]["latest_gate"].get(gate)
                report = w["answer"]["value"] if w["answer"] else None
                gate_check = physical_check(self._terms(w), w["sensor"], w["records"],
                                            witness,i["load"],minute,report,limit)
                self._event(w,"physical cross-check",gate_check)
                if not gate_check["permit"]:
                    self._withdraw(w,0)
                    return False
            self.provider.write(i)
            if crash:
                raise ConnectionError("simulated exit between provider and local commit")
            self._spend(w,"service",i["price"])
            w["phase"]="uncertain"
            self._event(w,"reply lost" if loss else "sent", {"load":i["load"]})
            return True

    def reconcile(self, key, minute):
        with self._edit(key,minute,"intent","uncertain","hold") as w:
            i = w["intent"]
            rows = self.provider.observe(i["load"])
            if len(rows)!=1 or rows[0]["fields"]!=i:
                w.update(phase="hold")
                self._event(w,"unresolved",dict(observations=rows))
                return False
            obs = rows[0]
            if not any(e["debit"]=="service" for e in self.entries(key)):
                self._spend(w,"service",i["price"])
            self.db.execute("INSERT INTO matched VALUES(?,?)",(obs["serial"],key))
            w.update(phase="observed", observation=obs)
            self._event(w,"observed",obs)
            return True

    def credit(self, key, minute, cents, ref):
        with self._edit(key,minute,"observed","accepted") as w:
            require("posting" not in w and ref, "duplicate or unreferenced credit")
            w["posting"] = dict(ref=ref,cents=whole(cents),cash=None,profit=None)
            self._event(w,"posted only",w["posting"])

    def _receipt(self, w, receipt, revision):
        t, i = self._terms(w),w["intent"]
        require(receipt["source"]=="recipient scanner" and receipt["load"]==i["load"] and
                receipt["unit"]=="min" and receipt["rev"]==revision and receipt["accepted"] is True and
                receipt["quantity"]==i["quantity"] and receipt["ref"],"unmatched acceptance")
        require(whole(receipt["arrival"])<=w["clock"], "future receipt")
        states = [s for s,p in worlds(t)]
        if w["picked"]["status"]=="observed" and "audit" in w["sensor"]:
            states = [s for s in states if s[w["sensor"]["gate"]] in w["picked"]["possible_actual"]]
        elif w["picked"]["status"]=="observed":
            states = [s for s,m in partitions(t,worlds(t),w["sensor"])[w["answer"]["value"]]]
        minimum = min(ready(t,s) for s in states)
        path = check_route(t,i["route"],i["booked"],w["held"])
        require(receipt["arrival"]>=max(minimum,i["booked"])+sum(e["minutes"] for e in path), "impossible arrival")
        w["receipt"]=receipt
        self._event(w,"accepted performance",receipt)

    def accept(self, key, minute, receipt):
        with self._edit(key,minute,"observed") as w:
            self._receipt(w,receipt,1)
            w["phase"]="accepted"
            self._free(w)

    def _assess(self,w):
        receipt,order=w["receipt"],self._terms(w)["order"]
        earned=order["reward"] if receipt["arrival"]<=order["due"] else 0
        self._entry(w,"receivable","earned",earned)
        w["assessment"]=dict(earned=earned, modeled_net=earned-w["spent"], cash=None, profit=None,
                            sources=[receipt["ref"],w["decision"]["records"]["order"][0],w["observation"]["serial"]])
        self._event(w,"assessment",w["assessment"])
        w["phase"]="assessed"

    def assess(self,key,minute):
        with self._edit(key,minute,"accepted") as w:
            self._assess(w)
            return w["assessment"]

    def _allocate(self,w):
        offer=w["follow"]
        self._free(w,offer["resource"])
        take=(w["assessment"]["modeled_net"]>=offer["minimum"] and w["clock"]<=offer["expiry"])
        if take:
            try:
                self._lock(w,offer["resource"])
            except Invalid:
                take=False
        w["next"]="reserve" if take else "decline"
        self._event(w,"next decision",dict(offer=offer, action=w["next"], depends=w["receipt"]["ref"]))

    def follow(self,key,minute,offer):
        with self._edit(key,minute,"assessed") as w:
            require("follow" not in w and offer["resource"] and offer["ref"] and
                    whole(offer["minimum"]) and whole(offer["expiry"])>=minute, "invalid follow-up")
            w["follow"]=offer
            self._allocate(w)

    def correct(self,key,minute,receipt):
        with self._edit(key,minute,"assessed","closed") as w:
            prior = w["receipt"]
            used={event["data"]["ref"] for event in self.trace(key) if event["kind"]=="accepted performance"}
            require(receipt["replaces"]==prior["ref"] and receipt["ref"] not in used, "wrong correction target")
            self._receipt(w,receipt,prior["rev"]+1)
            old = w["assessment"]
            self._entry(w,"earned","receivable",old["earned"])
            self._event(w,"withdrawn",old)
            self._assess(w)
            if "follow" in w:
                self._allocate(w)
            parent=w["parent"]
            while parent:
                above=self.get(parent)
                if above["phase"]=="closed":
                    above.update(phase=above["prior"], clock=max(minute,above["clock"]))
                    self._event(above,"child reopened",key)
                    self._save(above)
                parent=above["parent"]

    def cancel(self,key,minute):
        with self._edit(key,minute,"registered","reading","reserved","assigned","intent","audit_hold") as w:
            if w["phase"]=="reading":
                costs=self._terms(w)["tariff"]
                self._spend(w,"delay",min(minute,w["decision"]["deadline"])*costs["delay"])
                self._spend(w,"failure",costs["failed"])
            if "intent" in w:
                require(not self.provider.observe(w["intent"]["load"]), "reconcile first")
            self._free(w)
            w["phase"]="cancelled"
            self._event(w,"cancelled",dict(sunk=w["spent"]))

    def internal(self,key,minute):
        with self._edit(key,minute,"assigned") as w:
            self._authority(w)
            a=w["picked"]["action"]
            require(a in ("stop","local"), "provider observation required")
            check_route(self._terms(w),a,minute,w["held"])
            self._extra_delay(w)
            w.update(phase="internal",cash=None,profit=None)
            self._event(w,"internal commitment",dict(action=a))
            # Keep the resource until the internal job is released.

    def close(self,key,minute):
        with self._edit(key,minute,"assessed","internal","cancelled") as w:
            children=self.db.execute("SELECT body FROM work WHERE parent=?",(key,)).fetchall()
            require(all(json.loads(c[0])["phase"]=="closed" and json.loads(c[0])["clock"]<=minute
                        for c in children),
                    "unresolved child")
            require(w.get("next")!="reserve" or minute>w["follow"]["expiry"],"follow-up still reserved")
            self._free(w)
            w.update(prior=w["phase"],phase="closed")
            self._event(w,"closed",dict(spent=w["spent"]))
