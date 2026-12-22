import importlib.util
from pathlib import Path
import unittest
from copy import deepcopy
p=Path(__file__).with_name('checks.py')
s=importlib.util.spec_from_file_location('ci_checks',p);c=importlib.util.module_from_spec(s);s.loader.exec_module(c)
def snap():
 return dict(project_id='CI1',subject_id='vendor.product',region='US',currency='USD',tax='exclusive',unit='seat',billing_months=1,contract_months=1,quantity=1,plan='Pro',eligibility='all',promotion='none',variant='default',entitlements={'usage_cap':1000,'support':'standard'},source_id='s1',observed_at='2026-11-01T10:00:00Z',access='ACCESSIBLE',fetch_ok=True,verified=True,amount='10')
def event():
 return dict(project_id='CI1',subject_id='vendor.product',kind='price',event_date='2026-11-01',region='US',change_id='pro-price-10-to-12',verified=True,access='ACCESSIBLE',impact=5,urgency=5,novelty=3,confidence='A',exposure='our buyers',revision='v1',verified_at=9000,critical_open=False,source_ids=['s1'],root_source_ids=['root1'])
policy=dict(max_age_seconds=86400,cooldown_seconds=3600,p0_impact=5,p0_urgency=5,p1_impact=3,p1_urgency=3)
class Checks(unittest.TestCase):
 def test_price_change(self):
  a=snap();b=deepcopy(a);b['amount']='12';r=c.price_diff(a,b);self.assertEqual(r['status'],'CHANGED');self.assertEqual(r['percent'],'20')
 def test_units_contracts_and_regions(self):
  for k,v in [('region','HU'),('currency','EUR'),('tax','included'),('unit','workspace'),('contract_months',12),('promotion','3-month'),('variant','experiment-B'),('eligibility','new-customers'),('quantity',10)]:
   a=snap();b=deepcopy(a);b[k]=v;self.assertEqual(c.price_diff(a,b)['status'],'NOT_COMPARABLE',k)
 def test_fetch_failure_not_change(self):
  for k,v in [('fetch_ok',False),('access','RESTRICTED'),('verified',False)]:
   a=snap();b=deepcopy(a);b[k]=v;self.assertEqual(c.price_diff(a,b)['status'],'VERIFY_REQUIRED')
 def test_unknown_enterprise(self):
  a=snap();a['amount']=None;self.assertEqual(c.price_diff(a,snap())['status'],'UNKNOWN')
 def test_unknown_context_not_comparable(self):
  a=snap();a["tax"]="UNKNOWN";self.assertEqual(c.price_diff(a,a)["status"],"VERIFY_REQUIRED")
 def test_same_price(self):self.assertEqual(c.price_diff(snap(),snap())['status'],'UNCHANGED')
 def test_bad_amount(self):
  for v in ['NaN','Infinity','-1',True]:
   a=snap();a['amount']=v
   with self.assertRaises(ValueError):c.price_diff(a,snap())
 def test_zero_base(self):
  a=snap();a['amount']='0';self.assertIsNone(c.price_diff(a,snap())['percent'])
 def test_stable_identity(self):
  e=event();f=deepcopy(e);f['source_ids']=['copy'];self.assertEqual(c.event_key(e),c.event_key(f));f['project_id']='CI2';self.assertNotEqual(c.event_key(e),c.event_key(f))
 def test_triage(self):self.assertEqual(c.triage(event(),[],policy,10000)['severity'],'P0')
 def test_no_unverified_critical(self):
  e=event();e['verified']=False;self.assertFalse(c.triage(e,[],policy,10000)['notify'])
 def test_challenge_blocks(self):
  e=event();e['critical_open']=True;self.assertFalse(c.triage(e,[],policy,10000)['decision_ready'])
 def test_dedupe_and_reopen(self):
  e=event();h=[dict(event_key=c.event_key(e),revision='v1',notified_at=9000)]
  self.assertFalse(c.triage(e,h,policy,10000)['notify'])
  self.assertFalse(c.triage(e,h,policy,20000)['notify'])
  e['revision']='v2';self.assertFalse(c.triage(e,h,policy,10000)['notify']);self.assertTrue(c.triage(e,h,policy,20000)['notify'])
 def test_stale_event_quiet(self):
  self.assertFalse(c.triage(event(),[],policy,100000)['notify'])
 def test_source_failure_quiet(self):
  e=event();e['access']='UNAVAILABLE';self.assertFalse(c.triage(e,[],policy,10000)['notify'])
 def test_audit_one_owner_roots_and_scope(self):
  r=dict(project_id='CI1',owners=['sentinel-id'],sources=[dict(id='s1',project_id='CI1',root_source_id='r'),dict(id='s2',project_id='CI1',root_source_id='r')],claims=[])
  self.assertEqual(c.audit(r)['independent_roots'],1);r['owners'].append('other');self.assertIn('one_owner',c.audit(r)['errors']);r['sources'][0]['project_id']='CI2';self.assertIn('cross_project',c.audit(r)['errors'])
 def test_claim_trace_and_classification(self):
  r=dict(project_id='CI1',owners=['x'],sources=[],claims=[dict(type='OBSERVED_FACT',source_ids=['missing'],signal='hiring',statement_kind='roadmap-confirmed')])
  self.assertIn('unknown_source',c.audit(r)['errors']);self.assertIn('inference_presented_as_fact',c.audit(r)['errors'])
 def test_ad_roi_not_fact(self):
  r=dict(project_id='CI1',owners=['x'],sources=[],claims=[dict(type='OBSERVED_FACT',source_ids=[],signal='ad-duration',statement_kind='profit')]);self.assertIn('inference_presented_as_fact',c.audit(r)['errors'])
 def test_forecasts_resolved_only(self):
  r=c.brier([dict(probability=.8,outcome=1,resolved=True),dict(probability=.5,outcome=None,resolved=False)])
  self.assertAlmostEqual(r['brier'],.04);self.assertEqual(r['resolved_count'],1)
 def test_invalid_forecast(self):
  with self.assertRaises(ValueError):c.brier([dict(probability=1.2,outcome=1,resolved=True)])
 def test_structured_diff_ignores_ui_noise(self):
  a=dict(project_id='CI1',subject_id='p',region='US',fetch_ok=True,access='ACCESSIBLE',fields={'maturity':'preview','cookie':'old'})
  b=deepcopy(a);b['fields']['cookie']='new';self.assertEqual(c.semantic_diff(a,b,['maturity'])['status'],'UNCHANGED')
  b['fields']['maturity']='GA';self.assertEqual(c.semantic_diff(a,b,['maturity'])['changes'],{'maturity':{'old':'preview','new':'GA'}})
  b['fetch_ok']=False;self.assertEqual(c.semantic_diff(a,b,['maturity'])['status'],'VERIFY_REQUIRED')
 def test_collection_budget_pause_resume(self):
  r=dict(project_id='CI1',source_project_id='CI1',status='ACTIVE',access='ACCESSIBLE',approval_id='a1',now=100,last_request_at=0,min_interval=10,deadline=200,retries=0,max_retries=2,spent=9,cost=2,money_cap=10,requests=1,max_requests=3,tokens=50,estimated_tokens=10,token_cap=100)
  self.assertIn('money_cap',c.collection_gate(r)['blockers']);r['cost']=1;self.assertTrue(c.collection_gate(r)['allowed'])
  r['status']='PAUSED';self.assertFalse(c.collection_gate(r)['allowed']);r['status']='ACTIVE';r['approval_id']=None;self.assertIn('approval_missing',c.collection_gate(r)['blockers'])
 def test_collection_scope_access_and_rate(self):
  r=dict(project_id='CI1',source_project_id='CI2',status='ACTIVE',access='RESTRICTED',approval_id='x',now=100,last_request_at=99,min_interval=10,deadline=200,retries=0,max_retries=2,spent=0,cost=0,money_cap=0,requests=0,max_requests=1,tokens=0,estimated_tokens=0,token_cap=0)
  b=c.collection_gate(r)['blockers'];self.assertIn('cross_project',b);self.assertIn('access',b);self.assertIn('rate_limit',b)
 def test_unknown_exposure(self):
  for value in ['UNKNOWN','NOT_ASSESSED','   ']:
   e=event();e['exposure']=value;r=c.triage(e,[],policy,10000);self.assertFalse(r['notify']);self.assertFalse(r['decision_ready'])
 def test_offer_scope_required_and_equal(self):
  a=snap();b=deepcopy(a);b['entitlements']['usage_cap']=100;b['amount']='8';self.assertEqual(c.price_diff(a,b)['status'],'NOT_COMPARABLE')
  b=snap();b.pop('entitlements');self.assertEqual(c.price_diff(a,b)['status'],'VERIFY_REQUIRED')
 def test_forecast_resolution_boolean(self):
  with self.assertRaises(ValueError):c.brier([dict(probability=.8,outcome=1,resolved='false')])
if __name__=='__main__':unittest.main()
