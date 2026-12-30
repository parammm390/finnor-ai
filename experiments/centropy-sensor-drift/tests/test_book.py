from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from lab.cases import public
from lab.journey import replay, intent, receipt, start, receive
from lab.replay import reply
from centropy.book import Book
from centropy.records import Invalid, digest, contract


class EndToEnd(TestCase):
    @classmethod
    def setUpClass(cls):
        cls.report=replay()

    def test_ledger_lineage(self):
        x=self.report["complete"]["work"]
        last=""
        kinds=[]
        for event in x["events"]:
            self.assertEqual(event["previous"],last)
            last=digest([event["work"],event["kind"],event["minute"],event["data"],last])
            self.assertEqual(event["checksum"],last)
            self.assertEqual(event["work"],"W")
            kinds.append(event["kind"])
        self.assertLess(kinds.index("registered"),kinds.index("request"))
        self.assertLess(kinds.index("durable intent"),kinds.index("observed"))
        self.assertIn("withdrawn",kinds)
        journal=x["journal"]
        self.assertEqual(sum(e["cents"] for e in journal if e["credit"]=="obligations"),x["state"]["spent"])
        self.assertEqual(sum(e["cents"]*((e["debit"]=="receivable")-(e["credit"]=="receivable"))
                             for e in journal),0)

    def test_crash(self):
        x=self.report["crash"]
        self.assertEqual(x["effects"],1)
        self.assertEqual(x["spent"],11304)
        self.assertEqual(x["phase"],"observed")
        self.assertIn("reconcile",x["blocked"])

    def test_response_lost(self):
        x=self.report["complete"]
        self.assertEqual(x["before_restart"],x["after_restart"])
        self.assertEqual(x["effects"],1)
        self.assertEqual(x["before"]["modeled_net"],14696)
        self.assertEqual(x["after"]["modeled_net"],-11304)

    def test_withdrawal_and_consequence(self):
        x=self.report["complete"]
        self.assertEqual(x["before"]["earned"],26000)
        self.assertEqual(x["after"]["earned"],0)
        self.assertEqual(x["next"],["reserve","decline"])
        self.assertTrue(x["other_unchanged"])
        self.assertIsNone(x["credit"]["cash"])
        self.assertIsNone(x["credit"]["profit"])

    def test_refusal(self):
        x=self.report["refused"]
        self.assertEqual(x["work"]["state"]["operator"],"operator B")
        self.assertEqual(x["work"]["state"]["refused"],["operator A"])
        self.assertEqual(x["before"]["modeled_net"],14196)

    def test_race(self):
        self.assertEqual(self.report["race"],["acquired","resource busy"])

    def test_veto(self):
        self.assertEqual(self.report["veto"]["writes"],0)

    def test_unmatched_blocks_parent(self):
        x=self.report["ambiguous"]
        self.assertEqual(x["child"],"hold")
        self.assertEqual(x["parent_close"],"unresolved child")

    def test_fallback_and_late_answer(self):
        x=self.report["late"]["state"]
        self.assertEqual(x["spent"],2204)
        self.assertEqual(x["picked"]["action"],"local")
        self.assertEqual(x["picked"]["time"],5)
        self.assertEqual(x["phase"],"closed")
        self.assertEqual(self.report["slow"]["state"]["spent"],1304)

    def test_composed_service(self):
        x=self.report["relay"]["state"]
        self.assertEqual(x["assessment"]["modeled_net"],14898)
        self.assertEqual(x["intent"]["route"],"feed+trunk")

    def test_misrouted_receipt(self):
        self.assertEqual(self.report["stale"]["actual"],"local")
        self.assertIn("another",self.report["stale"]["rejected"])


class Guardrails(TestCase):
    def setUp(self):
        self.temp=TemporaryDirectory()
        self.folder=Path(self.temp.name)
        self.addCleanup(self.temp.cleanup)
        self.b=self.enterContext(Book(self.folder))

    def test_no_early_exposure_or_double_read(self):
        b=self.b
        with self.assertRaises(Invalid):
            b.request("W")
        b.register("W",public())
        with self.assertRaises(Invalid):
            b.request("W")
        b.grant("W",6)
        with self.assertRaises(Invalid):
            b.select("W",5)
        b.request("W")
        with self.assertRaises(Invalid):
            b.request("W")
        with self.assertRaises(Invalid):
            b.register("W",public())
        self.assertEqual(b.get("W")["spent"],1002)

    def test_reopen_outstanding_query(self):
        start(self.b)
        cap=self.b.challenge("W")
        with Book(self.folder) as other:
            self.assertEqual(other.challenge("W"),cap)
            self.assertEqual(other.get("W")["spent"],1002)
            self.assertEqual(receive(other),"direct")
        with self.assertRaises(Invalid):
            self.b.challenge("W")

    def test_no_retroactive_booking(self):
        b=self.b
        start(b)
        with self.assertRaises(Invalid):
            b.select("W",6)
        self.assertEqual(b.get("W")["decision"]["deadline"],5)
        self.assertEqual(b.get("W")["grant"]["until"],5)

    def test_no_backdated_capacity(self):
        b=self.b
        start(b)
        receive(b,value=16)
        b.assign("W","operator B",3)
        b.internal("W",3)
        b.close("W",3)
        b.register("other",public())
        b.grant("other",5)
        with self.assertRaisesRegex(Invalid,"retroactive"):
            b.request("other")

    def test_invalid_is_not_informative_silence(self):
        b=self.b
        b.register("W",public("selective"))
        b.grant("W",5)
        b.request("W")
        bad=reply(b.get("W")["sensor"],4,challenge=b.challenge("W"))|{"unit":"wrong"}
        self.assertIsNone(b.select("W",3,bad))
        self.assertEqual(b.select("W",5),"local")

    def test_wrong_person(self):
        b=self.b
        start(b)
        receive(b)
        with self.assertRaises(Invalid):
            b.assign("W","buyer",3)
        b.assign("W","operator A",3,False)
        with self.assertRaises(Invalid):
            b.assign("W","operator A",4)

    def test_budget_after_refusal(self):
        r=public()
        contract(r)[0]["tariff"]["budget"]=11400
        b=self.b
        b.register("W",r)
        b.grant("W",5)
        b.request("W")
        receive(b)
        b.assign("W","operator A",3,False)
        b.assign("W","operator B",3)
        with self.assertRaisesRegex(Invalid,"unfunded"):
            b.intent("W",3,"box")
        self.assertEqual(b.provider.count(),0)

    def test_extra_delay_and_suspended_op(self):
        b=self.b
        start(b)
        receive(b)
        b.assign("W","operator B",4)
        b.intent("W",4,"box")
        self.assertEqual(b.get("W")["spent"],1404)
        b.suspend("haul","controller")
        with self.assertRaisesRegex(Invalid,"qualification"):
            b.dispatch("W",4)
        self.assertEqual(b.provider.count(),0)

    def test_new_operation_requires_separate_qualification(self):
        r=public("relay")
        t=contract(r)[0]
        t["permissions"]["qualified"].append("lift")
        t["offers"][-1]["op"]="lift"
        b=self.b
        b.register("W",r)
        b.grant("W",5)
        b.select("W",0)
        b.assign("W","operator B",0)
        with self.assertRaisesRegex(Invalid,"qualification"):
            b.intent("W",0,"box")
        self.assertEqual(b.provider.count(),0)

    def test_provider_hold_wrong_amount(self):
        b=self.b
        intent(b)
        b.provider.write(dict(b.get("W")["intent"],price=99))
        self.assertFalse(b.reconcile("W",3))
        with self.assertRaises(Invalid):
            b.close("W",4)
        with self.assertRaises(Invalid):
            b.cancel("W",4)

    def test_posting_no_service(self):
        b=self.b
        intent(b)
        b.dispatch("W",3)
        b.reconcile("W",4)
        b.credit("W",5,26000,"memo-2")
        self.assertNotIn("assessment",b.get("W"))
        with self.assertRaises(Invalid):
            b.assess("W",28)
        self.assertFalse(any(x["credit"]=="earned" for x in b.entries("W")))

    def test_impossible_receipt(self):
        b=self.b
        intent(b)
        b.dispatch("W",3)
        b.reconcile("W",4)
        for delta in [dict(arrival=25),dict(load="other"),dict(quantity=2),dict(accepted=False),
                      dict(source="provider"),dict(arrival=40)]:
            with self.assertRaises(Invalid):
                b.accept("W",30,receipt()|delta)
        self.assertEqual(b.get("W")["phase"],"observed")

    def test_correction_reopens_parent(self):
        b=self.b
        b.register("P",public("stop"))
        b.cancel("P",0)
        start(b,parent="P")
        receive(b)
        b.assign("W","operator A",3)
        b.intent("W",3,"bundle-9")
        b.dispatch("W",3)
        b.reconcile("W",4)
        b.accept("W",27,receipt())
        b.assess("W",28)
        b.close("W",28)
        b.close("P",28)
        b.correct("W",40,receipt(at=32,revision=2))
        self.assertNotEqual(b.get("P")["phase"],"closed")
        with self.assertRaises(Invalid):
            b.close("P",41)
        with self.assertRaises(Invalid):
            b.correct("W",42,receipt(at=32,revision=2))
        b.close("W",43)
        b.close("P",43)
