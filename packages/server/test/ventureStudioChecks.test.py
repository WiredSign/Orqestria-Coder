"""Offline pack checks; no runtime/database/network access."""
import copy
import importlib.util
from pathlib import Path
import unittest

path = Path(__file__).resolve().parents[1] / "catalog-content/startup-venture-studio/skills/studio-protocol/scripts/checks.py"
spec = importlib.util.spec_from_file_location("venture_checks", path)
checks = importlib.util.module_from_spec(spec)
spec.loader.exec_module(checks)

def state():
    return dict(project_id="P1", business_owners=[dict(id="a1", role="VENTURE")],
        decision="DEEPER_RESEARCH", evidence=[], experiments=[], gates={},
        critical_open=[], review=dict(independent=False, rounds=0, max_rounds=2))

def number(value, unit="EUR/customer/month"):
    return dict(value=str(value), tag="ASSUMED", source="pilot fixture", unit=unit, date="2026-11-01")

class VentureChecks(unittest.TestCase):
    def test_single_owner(self):
        s=state(); self.assertTrue(checks.check(s)["valid"])
        s["business_owners"].append(dict(id="a2",role="VENTURE"))
        self.assertIn("one_business_owner",checks.check(s)["errors"])
    def test_project_boundaries(self):
        s=state();s["evidence"]=[dict(project_id="OTHER")]
        self.assertIn("cross_project_record",checks.check(s)["errors"])
    def test_dedup(self):
        s=state()
        s["evidence"]=[dict(id=str(i),project_id="P1",claim="C",kind="EXTERNAL_SIGNAL",status="SUPPORTED",origin_id="same",source="doc",date="2026-11-01",access="public",method="read",sample="one",owner="DISCOVERY",counterevidence=[]) for i in range(3)]
        self.assertEqual(checks.check(s)["independent_origins"],1)
    def test_fake_supported_interview(self):
        s=state();s["evidence"]=[dict(id="e",project_id="P1",claim="C",kind="INTERVIEW",status="SUPPORTED",origin_id="x",source="doc",date="2026-11-01",access="approved",method="synthetic",sample="one",owner="DISCOVERY",counterevidence=[],synthetic=True)]
        self.assertIn("synthetic_not_live_evidence",checks.check(s)["errors"])
    def test_critical_blocks_build(self):
        s=state();s.update(decision="PROCEED_TO_MVP",critical_open=["fatal"])
        self.assertIn("critical_review_open",checks.check(s)["errors"])
        self.assertIn("gate_G1_incomplete",checks.check(s)["errors"])
        self.assertIn("human_approval_required",checks.check(s)["errors"])
    def test_review_is_bounded(self):
        s=state();s["review"]["rounds"]=2
        self.assertTrue(checks.check(s)["escalate"])
    def test_reject_and_pivot_valid(self):
        for decision in ["REJECT","PIVOT"]:
            s=state();s["decision"]=decision;self.assertTrue(checks.check(s)["valid"])
    def test_plans_cannot_claim_results(self):
        s=state();s["experiments"]=[dict(project_id="P1",status="PREPARED",actual_results={"conversions":10})]
        self.assertIn("planned_experiment_has_results",checks.check(s)["errors"])
    def test_action_requires_approval(self):
        s=state();s["external_actions"]=[dict(action="outreach",approval_id=None)]
        self.assertIn("external_action_unapproved",checks.check(s)["errors"])
    def test_handoff_boundaries(self):
        s=state();s["handoff"]=dict(project_id="P1",business_owner="a2",technical_owner=None,acceptance=[],approval_id=None)
        errors=checks.check(s)["errors"]
        self.assertIn("handoff_business_owner_changed",errors)
        self.assertIn("handoff_incomplete",errors)
    def test_finance(self):
        f=checks.finance({k:number(v, {"fixed":"EUR/month","net_burn":"EUR/month","cash":"EUR","cac":"EUR/customer"}.get(k,"EUR/customer/month")) for k,v in dict(price=100,variable=50,fixed=5000,cac=300,cash=10000,net_burn=2000).items()})
        self.assertEqual(f["contribution"],"50")
        self.assertEqual(f["break_even_customers"],"100")
        self.assertEqual(f["payback_months"],"6")
        self.assertEqual(f["runway_months"],"5")
        self.assertEqual(f["tag"],"CALCULATED")
    def test_negative_contribution_and_zero_burn(self):
        f=checks.finance({k:number(v, {"fixed":"EUR/month","net_burn":"EUR/month","cash":"EUR","cac":"EUR/customer"}.get(k,"EUR/customer/month")) for k,v in dict(price=100,variable=110,fixed=5000,net_burn=0,cash=1000).items()})
        self.assertIsNone(f["break_even_customers"]);self.assertIsNone(f["runway_months"])
    def test_provenance_and_nonfinite(self):
        for value in [dict(value="1",tag="MEASURED",source="",unit="EUR",date="2026-11-01"),number("NaN"),number("-1")]:
            with self.assertRaises(ValueError):checks.finance(dict(price=value,variable=number(1),fixed=number(1)))
    def test_incompatible_units(self):
        for unit in ["USD/customer/month", "EUR/customer/year", "EUR/month"]:
            with self.assertRaises(ValueError):
                checks.finance(dict(price=number(100),variable=number(20,unit),fixed=number(1000,"EUR/month")))
    def test_partial_score(self):
        result=checks.score(dict(problem=10,payment=None))
        self.assertEqual(result["assessed_max"],15)
        self.assertEqual(result["assessed_points"],10)
        self.assertEqual(result["fields"]["payment"],"NOT_ASSESSED")
        self.assertIsNone(result["total"])
    def test_unknown_decisions_and_score_bounds(self):
        s=state();s["decision"]="AUTO_APPROVE"
        self.assertIn("invalid_decision",checks.check(s)["errors"])
        with self.assertRaises(ValueError):checks.score(dict(problem=16))
if __name__ == "__main__": unittest.main()
