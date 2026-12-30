from copy import deepcopy
from fractions import Fraction as F
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
import json

from centropy.book import Book
from centropy.reason import plan,decide
from centropy.records import contract,Invalid
from lab.drift_data import data,amendments,interlocked,occupancy
from lab.campaign import campaign
from lab.incident import prepare,incident
from lab.journey import receive
from lab.replay import reply
from checks.drift import verify,verify_prices


class Measured(TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp=TemporaryDirectory()
        cls.addClassCleanup(cls.tmp.cleanup)
        cls.folder=Path(cls.tmp.name)
        cls.campaign=campaign(cls.folder)
        cls.runs=cls.campaign["runs"]
        (cls.folder/"drift.json").write_text(json.dumps(cls.campaign))

    def test_independent_arithmetic(self):
        verify(self.folder)

    def test_identical_unchanged_claim(self):
        clean,changed=data("clean"),data("balanced")
        self.assertEqual(contract(clean),contract(changed))
        self.assertEqual([r for r in clean if r["source"]!="bay clock"],
                         [r for r in changed if r["source"]!="bay clock"])
        self.assertEqual(contract(changed)[0]["instruments"][0]["reliability"],[1,1])
        q=self.runs["balanced"]
        self.assertEqual(q["policies"]["previous"]["kind"],"request")
        self.assertEqual(q["plan"]["proposal"]["action"],"local")
        self.assertEqual(q["scores"]["previous"],"5916")
        self.assertEqual(q["scores"]["candidate"],"5988")
        self.assertEqual(q["scores"]["ablation"],"5906")
        self.assertEqual(q["plan"]["metrology"]["bay clock"]["status"],"drift")
        self.assertEqual(q["plan"]["metrology"]["bay clock"]["accepted"],1024)

    def test_equal_average_opposite_action(self):
        a,b=self.runs["optimistic"],self.runs["pessimistic"]
        for c in (a,b):
            classes=c["plan"]["metrology"]["bay clock"]["classes"]
            self.assertEqual(sum(F(x["recent"]["rate"]) for x in classes),F(3,2))
        self.assertEqual(a["plan"]["proposal"]["action"],"local")
        self.assertEqual(b["plan"]["proposal"]["kind"],"request")
        self.assertEqual(a["scores"]["previous"],"5316")
        self.assertEqual(b["scores"]["candidate"],"6506")
        self.assertEqual(b["scores"]["pooled"],"5988")

    def test_drift_can_still_be_worth_buying(self):
        x=self.runs["small"]["plan"]
        self.assertTrue(x["metrology"]["bay clock"]["decline"])
        self.assertEqual(x["proposal"]["kind"],"request")

    def test_mix_shift_is_not_drift(self):
        x=self.runs["mix"]["plan"]
        self.assertFalse(x["metrology"]["bay clock"]["decline"])
        self.assertEqual(x["proposal"]["kind"],"request")

    def test_recent_failure_cluster(self):
        x=self.runs["cluster"]
        sensor=x["plan"]["metrology"]["bay clock"]
        self.assertTrue(sensor["cluster"])
        self.assertFalse(sensor["decline"])
        self.assertEqual(sensor["classes"][1]["tail"]["errors"],8)
        self.assertEqual(x["scores"]["previous"],"2116")
        self.assertEqual(x["scores"]["candidate"],"5988")

    def test_gradual_degradation(self):
        case=self.runs["ramp"]
        audit=case["plan"]["metrology"]["bay clock"]
        self.assertTrue(audit["cluster"])
        self.assertLess(F(audit["classes"][1]["half"]["p"]),F(1,500))
        self.assertGreater(F(audit["classes"][1]["tail"]["p"]),F(1,500))
        self.assertEqual(case["plan"]["proposal"]["action"],"local")

    def test_vocabulary_transfer(self):
        x=self.runs["transfer"]
        self.assertEqual(x["plan"]["metrology"]["licence log"]["status"],"drift")
        self.assertEqual(x["scores"]["previous"],"5696")
        self.assertEqual(x["plan"]["proposal"]["action"],"local")

    def test_certified_borderline(self):
        p=self.runs["near"]["plan"]["proposal"]
        self.assertEqual(p["net"][0],"5989")
        self.assertLessEqual(p["certificate"]["bound_ppm"],25000)
        self.assertEqual(p["certificate"]["stakes"],["4000","6400"])
        m=next(x for x in p["policy_bounds"] if x["mapping"]==p["certificate"]["mapping"])
        self.assertLess(F(m["rectangular_net"][0]),5988)
        self.assertEqual(self.runs["near"]["scores"]["candidate"],"6426")

    def test_certificate_tampering(self):
        p=deepcopy(self.runs["near"]["plan"])
        q=next(x for x in p["readings"] if "certificate" in x)
        q["certificate"]["cover"].pop()
        r=data("near")
        with self.assertRaisesRegex(ValueError,"incomplete proof"):
            verify_prices(r,p,contract(r)[0]["instruments"][0],p["metrology"]["bay clock"])

    def test_pessimistic_report_changes_posterior(self):
        x=self.runs["pessimistic"]["plan"]
        r=data("pessimistic")
        a=contract(r)[0]["instruments"][0]
        y=decide(r,x,reply(a,4))
        self.assertEqual(y["action"],"direct")
        self.assertEqual(y["possible_actual"],[4,16])
        self.assertEqual(decide(r,x,reply(a,16))["action"],"local")
        self.assertEqual(decide(r,x,None)["time"],5)

    def test_no_hidden_order_or_stale_plan(self):
        r=data("clean",n=48)
        p=plan(r)
        self.assertEqual(p,plan(r[::-1]))
        r[-3]["value"]=4
        with self.assertRaisesRegex(Invalid,"registration"):
            decide(r,p)

    def test_unchanged_policy_has_real_loss(self):
        results=self.runs["optimistic"]["outcomes"]["previous"]
        self.assertTrue(any(x["net"]==-11304 and x["reported"]==4 and F(x["probability"])>0 for x in results))


class Eligibility(TestCase):
    def unavailable(self,rows):
        p=plan(rows)
        self.assertEqual(p["metrology"]["bay clock"]["status"],"insufficient")
        self.assertEqual(p["proposal"]["action"],"local")

    def test_missing_stale_shared(self):
        for k in ("incomplete","stale","common"):
            with self.subTest(k=k):
                self.unavailable(data(k,n=48))

    def test_missed_restricted_and_future(self):
        for change in (dict(rights=["auditor"]),dict(seen={"planner":2}),
                       dict(unit="s"),dict(at="04/02"),dict(at=2),dict(until=0),
                       dict(uncertainty="estimated"),dict(value=True)):
            with self.subTest(change=change):
                r=data(n=48)
                r[-1].update(change)
                self.unavailable(r)

    def test_contradiction(self):
        r=data(n=48)
        r[-1]["value"]=240000
        self.unavailable(r)

    def test_copied_data_cannot_add_votes(self):
        r=data(n=48)
        report=plan(r)
        for i in range(250):
            r.append(dict(r[-2-i],id=f"mirror-{i}",source="load cell",parents=[r[-2-i]["id"]]))
        self.assertEqual(plan(r),report)

    def test_renamed_dependent_channel(self):
        r=data("clean",n=48)
        last=r[-1]
        r[-1]=dict(last,source="proxy")
        r.append(dict(last,id="forwarded",parents=[last["id"]]))
        self.unavailable(r)

    def test_conflicting_original_and_cross_slot(self):
        r=data(n=48)
        r.append(dict(r[-1],id="unlinked"))
        self.unavailable(r)
        r=data(n=48)
        r[-1]["subject"]=r[-4]["subject"]
        self.unavailable(r)

    def test_common_calibration_and_indirect_path(self):
        for bad in ("controller","access register","beam","external relay"):
            r=data("clean",n=48)
            meta=r[9]["value"]["dependencies"]
            meta["load cell"].append("external relay")
            meta["external relay"]=[bad]
            self.unavailable(r)

    def test_tampered_coverage_and_alias(self):
        r=data("balanced",n=64)
        t=contract(r)[0]
        t["instruments"][-2]["minutes"]=1
        self.assertEqual(plan(r)["proposal"]["action"],"local")
        t["instruments"][0].pop("audit")
        with self.assertRaisesRegex(Invalid,"coverage"):
            plan(r)

    def test_no_cherry_picking_history(self):
        r=data("clean",n=48)
        r[9]["seen"]["planner"]=-20
        self.unavailable(r)
        r=data("clean",n=48)
        r[9]["value"]["sampling"]="booked only"
        self.unavailable(r)

    def test_small_sample_stays_uncertain(self):
        audit=plan(data("balanced",n=48,index=2))["metrology"]["timecard"]
        self.assertEqual(audit["status"],"within bounds")
        self.assertFalse(audit["decline"])
        self.assertTrue(all(c["recent"]["rate"]=="3/4" for c in audit["classes"]))

    def test_unused_sensor_not_influential(self):
        r=data("balanced",n=256,index=2)
        x=plan(r)
        self.assertEqual(x["proposal"]["instrument"],"bay clock")
        self.assertEqual(x["metrology"]["timecard"]["status"],"drift")

    def test_missing_rate_support(self):
        r=data("clean",n=48)
        contract(r)[0]["gates"]["feeder"]["weights"]=None
        self.unavailable(r)


class Execution(TestCase):
    @classmethod
    def setUpClass(cls):
        cls.result=incident()

    def setUp(self):
        tmp=TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder=Path(tmp.name)

    def test_one_shared_plan_acute_fault(self):
        good,bad=self.result["admit"],self.result["block"]
        self.assertEqual(good["precommit"],bad["precommit"])
        before=lambda x:[e for e in x["events"] if e["minute"]<=3][:6]
        self.assertEqual(before(good),before(bad))
        self.assertEqual((good["writes"],good["net"]),(1,14686))
        self.assertEqual((bad["writes"],bad["net"]),(0,3986))
        for run in (good,bad):
            self.assertEqual(run["before_restart"],run["after_restart"])
            self.assertEqual(run["phase"],"closed")
            self.assertEqual(run["deadline"],5)

    def test_missing_guard_and_unseen_failure(self):
        self.assertEqual(self.result["missing"]["writes"],0)
        self.assertEqual(self.result["blind_spot"]["net"],-11314)
        self.assertEqual(self.result["blind_spot"]["writes"],1)

    def test_decline_before_spend(self):
        x=self.result["avoid"]
        self.assertEqual(x["spent"],12)
        self.assertEqual(x["writes"],0)
        self.assertFalse(any(e["kind"]=="request" for e in x["events"]))

    def test_revision_cancels_intent_after_restart(self):
        revision=self.result["revision"]
        self.assertEqual((revision["net"],revision["writes"]),(3974,0))
        kinds=[e["kind"] for e in revision["events"]]
        self.assertLess(kinds.index("durable intent"),kinds.index("audit revised"))
        self.assertLess(kinds.index("intent withdrawn"),kinds.index("decision withdrawn"))
        self.assertEqual(kinds.count("accepted assignment"),2)

    def test_no_double_dispatch_after_crash(self):
        r=interlocked(n=48)
        with Book(self.folder) as b:
            prepare(b,r)
            with self.assertRaises(ConnectionError):
                b.dispatch("W",3,witness=occupancy(-5),crash=True)
        with Book(self.folder) as b:
            with self.assertRaisesRegex(Invalid,"reconcile"):
                b.revise_audit("W",3,amendments(r,n=48))
            with self.assertRaisesRegex(Invalid,"reconcile"):
                b.dispatch("W",3,witness=occupancy(2))
            self.assertTrue(b.reconcile("W",4))
            self.assertEqual(b.provider.count(),1)

    def test_current_guard_needs_native_fresh_matching(self):
        for change in (dict(subject="other"),dict(at=2),dict(source="bay clock"),
                       dict(parents=["forwarded"]),dict(unit="s"),dict(rights=["controller"])):
            with self.subTest(change=change), TemporaryDirectory() as tmp, Book(Path(tmp)) as b:
                prepare(b,interlocked(n=40))
                self.assertFalse(b.dispatch("W",3,witness=occupancy(-5)|change))
                self.assertEqual(b.provider.count(),0)

    def test_unsupported_current_dependency(self):
        r=interlocked(n=48)
        contract(r)[0]["permissions"]["interlocks"]["bay clock"]["dependencies"]=["controller"]
        with Book(self.folder) as b:
            prepare(b,r)
            self.assertFalse(b.dispatch("W",3,witness=occupancy(-5)))
            self.assertEqual(b.provider.count(),0)

    def test_received_revision_before_reply(self):
        r=data("clean",n=64)
        with Book(self.folder) as b:
            b.register("W",r)
            b.grant("W",5)
            b.request("W")
            self.assertEqual(b.revise_audit("W",2,amendments(r,minute=2,n=64)),"pending")
        with Book(self.folder) as b:
            self.assertEqual(receive(b),"local")
            self.assertEqual(b.get("W")["spent"],2026)

    def test_invalid_revision_and_valid_no_change(self):
        r=interlocked(n=48)
        with Book(self.folder) as b:
            prepare(b,r)
            change=amendments(r,n=48)[0]
            with self.assertRaises(Invalid):
                b.revise_audit("W",3,[change|{"source":"other"}])
            self.assertEqual(b.revise_audit("W",3,[change|{"value":16}]),"direct")
            self.assertTrue(b.dispatch("W",3,witness=occupancy(-5)))
            self.assertEqual(b.get("W")["spent"],11326)

    def test_veto_precedes_physical_check(self):
        with Book(self.folder) as b:
            prepare(b,interlocked(n=48))
            b.revoke("W",3)
            with self.assertRaisesRegex(Invalid,"authority"):
                b.dispatch("W",3,witness=occupancy(-5))
            self.assertEqual(b.provider.count(),0)
