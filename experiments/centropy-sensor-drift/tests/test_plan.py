from unittest import TestCase
from copy import deepcopy
from fractions import Fraction as Q
from random import Random
from centropy.records import contract, project, Invalid
from centropy.physics import check_route
from centropy.reason import plan, decide
from centropy.audit import reconstruct
from lab.benchmark import run
from lab.cases import public, row
from lab.history import incidents
from lab.replay import blind, reply
from checks.economics import Examiner


class Decision(TestCase):
    @classmethod
    def setUpClass(cls):
        cls.rows=public()
        cls.p=plan(cls.rows)
        cls.request=cls.p["proposal"]

    def test_blind_process_and_forks(self):
        proof=blind()
        self.assertEqual(len({x["before_digest"] for x in proof["branches"].values()}),1)
        self.assertEqual({k:v["after"]["action"] for k,v in proof["branches"].items()},
                         {"early":"direct","blocked":"local","late":"local","silent":"local"})
        self.assertEqual(proof["branches"]["late"]["after"]["time"],5)
        self.assertEqual(proof["branches"]["early"]["after"]["net"],["14696"]*2)
        self.assertEqual(proof["noise"],self.request)

    def test_commitment_threshold_and_falsification(self):
        self.assertEqual(self.request["instrument"],"bay clock")
        self.assertTrue(self.request["hold"])
        limits=self.p["switches"]["direct"]
        self.assertEqual(limits["latest_gate"],dict(feeder=8,stamp=8))
        self.assertEqual(limits["p_beat_outside"],"8/13")
        self.assertEqual(self.request["min_response_to_beat_now"],"1101/2950")
        self.assertEqual([b["falsified_by"] for b in self.request["branches"]],[[16],[4]])
        self.assertEqual(self.request["fallback"]["action"],"local")
        self.assertEqual(self.request["fallback"]["net"],["3796"]*2)

    def test_exactly_at_threshold(self):
        r=public()
        contract(r)[0]["gates"]["feeder"]["values"]=[8,9]
        self.assertEqual([x["action"] for x in plan(r)["proposal"]["branches"]],["direct","local"])

    def test_no_hidden_id_order_or_future(self):
        rows=public()
        for i,record in enumerate(reversed(rows)):
            record["id"]=str(i)
        t=contract(rows)[0]
        t["instruments"].reverse()
        rows += [row("hidden","lot","gates",{},"spy",at=1,seen={"planner":0}),
                 row("secret","lot","tariff",{},"spy",seen={"planner":1}),
                 row("no","lot","policy",{},"spy",rights=["chair"])]
        self.assertEqual(plan(rows[::-1])["proposal"],self.request)

    def test_opaque_keys_and_changed_cause(self):
        rows=public("switch")
        t=contract(rows)[0]
        mapping={"feeder":"g39","stamp":"g20","desk":"g64"}
        t["gates"].update({mapping[k]:dict(v,label="X") for k,v in list(t["gates"].items())})
        for k in mapping:
            del t["gates"][k]
        for x in t["steps"]:
            x["needs"]=[mapping[k] for k in x["needs"]]
        for i,p in enumerate(t["instruments"]):
            p.update(gate=mapping[p["gate"]],key="p"+str(i),owner="y"+str(i))
        self.assertEqual(plan(rows)["proposal"]["instrument"],"p1")

    def test_denied_slow_no_read(self):
        self.assertEqual(set(self.p["excluded"]),{"archive","restricted"})
        for name in ("forecast_late","broken","joint","costly","thin"):
            self.assertEqual(plan(public(name))["proposal"]["action"],"local")
        self.assertEqual(plan(public("stop"))["proposal"]["action"],"stop")

    def test_receipt_rejections(self):
        p=contract(self.rows)[0]["instruments"][0]
        for delta in ({"from":"unknown"},{"unit":"hour"},{"minute":6},{"minute":1},{"value":9},
                      {"rights":"sales"},{"instrument":"other"},{"as_of":1},{"value":True}):
            out=decide(self.rows,self.p,reply(p,4)|delta)
            self.assertEqual((out["time"],out["action"]),(5,"local"))

    def test_tampered_registration(self):
        tampered=deepcopy(self.p)
        tampered["deadline"]=7
        with self.assertRaises(Invalid):
            decide(self.rows,tampered)

    def test_missing_distributions(self):
        p=plan(public("unknown"))
        self.assertEqual(p["now"]["alternatives"]["direct"],["-10002","15998"])
        self.assertEqual(p["proposal"]["action"],"local")
        self.assertEqual(next(q for q in p["readings"] if q["hold"] and q["field"]=="feeder")["net"],
                         ["3796","14696"])

    def test_conditional_nonresponse(self):
        r=public("selective")
        p=plan(r)
        self.assertEqual(p["proposal"]["net"],["7646"]*2)
        self.assertEqual(decide(r,p)["action"],"direct")
        self.assertEqual(decide(r,p,{"fake":1})["action"],"local")
        contract(r)[0]["instruments"][0]["response"]=[1,3]
        with self.assertRaisesRegex(Invalid,"inconsistent"):
            plan(r)

    def test_noisy_sensor_boundary(self):
        r=public("noisy")
        p=plan(r)
        q=p["proposal"]
        self.assertEqual(q["net"],["6436"]*2)
        self.assertEqual(q["branches"][0]["possible_actual"],[4,16])
        self.assertEqual(q["branches"][0]["predicted_arrivals"]["direct"]["p_on_time"],["4/5"]*2)
        self.assertEqual(plan(public("degraded"))["proposal"]["action"],"local")
        self.assertEqual(plan(public("uncalibrated"))["proposal"]["action"],"local")
        for numerator,action in [(3940,"act"),(3941,"act"),(3942,"request")]:
            contract(r)[0]["instruments"][0]["reliability"]=[numerator,5200]
            self.assertEqual(plan(r)["proposal"]["kind"],action)

    def test_causal_boundary(self):
        direct=self.request["branches"]
        self.assertEqual(direct[0]["predicted_arrivals"]["direct"]["range_min"],[26,27])
        self.assertEqual(direct[1]["predicted_arrivals"]["direct"]["range_min"],[38,38])
        self.assertEqual(plan(public("broken"))["service_if_booked_now"]["direct"],"always late")

    def test_transfer(self):
        x=plan(public("transfer"))["proposal"]
        self.assertEqual(x["instrument"],"licence log")
        self.assertEqual([b["action"] for b in x["branches"]],["direct","local"])

    def test_novel_path_and_kill_conditions(self):
        p=plan(public("relay"))
        self.assertEqual(p["proposal"]["action"],"feed+trunk")
        self.assertEqual(p["switches"]["direct"]["slack"],[-7,-3])
        self.assertEqual(p["switches"]["feed+trunk"]["margin_by_party"],{"feed":700,"trunk":400})
        for change in (dict(op="new"),dict(capacity=0),dict(consent=False),dict(floor=6100),
                       dict(resource="van"),dict(start="elsewhere")):
            rows=public("relay")
            offer=contract(rows)[0]["offers"][-1]
            offer.update(change)
            self.assertEqual(plan(rows)["proposal"]["action"],"local")
            with self.assertRaises(Invalid):
                check_route(contract(rows)[0],"feed+trunk",0,False)

    def test_rights_units_exact_costs(self):
        for group,key,bad in (("order","money_unit","USD"),("tariff","compute",1.1),
                               ("order","time_unit","hours"),("tariff","delay",True),
                               ("order","units",0)):
            rows=public()
            contract(rows)[0][group][key]=bad
            with self.assertRaises(Invalid):
                plan(rows)

    def test_confirmed_economics(self):
        calc=Examiner(self.rows)
        values=calc.frontier()
        self.assertEqual(max(values.values()),8516)
        self.assertEqual(values["bay clock, hold 0"],5916)
        self.assertEqual(max(s for k,s in values.items() if k.startswith("wait ") and not k.startswith("wait 0")),5896)
        self.assertEqual(calc.score(dict(action="direct",time=0))[0],2998)
        self.assertEqual(calc.score(dict(action="local",time=0))[0],5998)
        self.assertEqual(calc.score(self.request)[0],8516)

    def test_benchmark_retains_losses(self):
        t,raw,models=run()
        self.assertEqual(t["pair"]["scores"]["no_read"],"5998")
        self.assertEqual(t["pair"]["scores"]["rule"],t["pair"]["scores"]["candidate"])
        self.assertLess(Q(t["mirror"]["scores"]["rule"]),Q(t["mirror"]["scores"]["candidate"]))
        self.assertLess(Q(t["exchange"]["scores"]["stump"]),Q(t["exchange"]["scores"]["candidate"]))
        self.assertTrue(any(x["net"]<0 for x in raw["mirror"]["candidate"]))
        self.assertTrue(models["pair"]["stump"]["fitted"]["leaves"])

    def test_sweep(self):
        rng=Random(3701)
        for i in range(96):
            r=public("relay" if i%5==0 else "mirror")
            terms=contract(r)[0]
            terms["order"]["due"]=rng.randrange(17,44)
            terms["order"]["reward"]=rng.randrange(10000,43000)
            terms["fallback"]["margin"]=rng.randrange(-5000,10000)
            terms["fallback"]["hold"]=rng.randrange(1300)
            terms["tariff"]["budget"]=rng.randrange(9800,21000)
            for x in terms["instruments"]:
                x["response"]=[rng.randrange(11),10]
                x["minutes"]=rng.randrange(1,9)
            judge=Examiner(r)
            q=plan(r)["proposal"]
            self.assertEqual(Q(q["net"][0]),max(judge.frontier().values()),i)


class History(TestCase):
    def test_expert_and_outside(self):
        h=reconstruct(incidents(),30)
        flip=h["changes"][0]
        self.assertEqual((flip["cue"],flip["veto"],flip["corroboration"]),("H4","controller",["H8"]))
        self.assertFalse(flip["novice"][0]["cue_visible"])
        self.assertEqual(h["lineage"]["H5"],["bay clock"])
        self.assertEqual(h["quarantine"][0][0],"H18")
        self.assertEqual(h["work"][1]["exceptions"],["H15"])
        self.assertTrue(h["work"][1]["absent_at_dispatch"])
        self.assertEqual(h["work"][1]["misconduct"],"undetermined")
        self.assertEqual(h["conflicts"][0]["field"],"waiver")
        self.assertNotIn("H19",h["lineage"])
        self.assertTrue(h["work"][0]["independent_consequence"]["matches_posting"])

    def test_rev_and_visibility(self):
        rows=incidents()
        self.assertIn("H17",reconstruct(rows,32)["lineage"])
        after=reconstruct(rows,33)
        self.assertNotIn("H17",after["lineage"])
        self.assertNotIn("H20",after["lineage"])
        self.assertEqual(after["conflicts"],[])
        self.assertEqual(after["superseded"],["H17"])

    def test_no_corroboration_from_copy(self):
        h=reconstruct([r for r in incidents() if r["id"]!="H8"],30)
        self.assertFalse(h["changes"][0]["verified"])

    def test_contradictory_terms(self):
        with self.assertRaises(Invalid):
            plan(public()+[row("X","lot","order",{},"conflict")])

    def test_bad_ancestry(self):
        with self.assertRaises(Invalid):
            project([row("R","lot","price",20,"x",parents=["R"])],"planner",0,0)
