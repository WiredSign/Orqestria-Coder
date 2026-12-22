import unittest, copy
from checks import audit, dag, affected, precision, holm, run_check, prereg
class Checks(unittest.TestCase):
 def graph(self,edges,z=[]):return {'nodes':['X','Y','Z','W'],'edges':edges,'exposure':'X','outcome':'Y','adjust':z}
 def test_confounder_open(self):self.assertFalse(dag(self.graph([['Z','X'],['Z','Y'],['X','Y']]))['backdoor_satisfied'])
 def test_confounder_adjusted(self):self.assertTrue(dag(self.graph([['Z','X'],['Z','Y'],['X','Y']],['Z']))['backdoor_satisfied'])
 def test_collider_closed(self):self.assertTrue(dag(self.graph([['X','Z'],['Y','Z']]))['backdoor_satisfied'])
 def test_collider_adjustment_forbidden(self):self.assertFalse(dag(self.graph([['X','Z'],['Y','Z']],['Z']))['backdoor_satisfied'])
 def test_collider_descendant(self):self.assertFalse(dag(self.graph([['Z','X'],['Z','W'],['Y','W']],['W']))['backdoor_satisfied'])
 def test_mediator_not_total_adjustment(self):self.assertFalse(dag(self.graph([['X','Z'],['Z','Y']],['Z']))['backdoor_satisfied'])
 def test_cycle(self):self.assertEqual(dag(self.graph([['X','Y'],['Y','X']]))['status'],'INVALID_DAG')
 def test_missing_node(self):self.assertEqual(dag(self.graph([['Q','X']]))['status'],'INVALID_DAG')
 def test_latent_adjustment(self):
  x=self.graph([['Z','X'],['Z','Y']],['Z']);x['unobserved']=['Z'];self.assertFalse(dag(x)['backdoor_satisfied'])
 def test_retraction_transitive(self):self.assertEqual(affected({'changed':['paper'],'dependencies':{'claim':['paper'],'model':['claim'],'decision':['model'],'other':['x']}})['needs_review'],['claim','decision','model','paper'])
 def test_precision(self):self.assertEqual(precision({'sd':10,'half_width':2,'confidence':.95})['n'],97)
 def test_precision_invalid(self):
  for x in [0,-1,True,float('inf')]:
   with self.assertRaises(ValueError):precision({'sd':x,'half_width':2,'confidence':.95})
 def test_holm(self):self.assertEqual(holm({'p_values':[.01,.04,.03],'alpha':.05})['reject'],[True,False,False])
 def test_holm_bad(self):
  with self.assertRaises(ValueError):holm({'p_values':[float('nan')],'alpha':.05})
 def record(self):return {'project_id':'SCI-1','owner':'PRINCIPAL','sources':[{'id':'s','project_id':'SCI-1','root_id':'study1','identifier':'10.1234/example','identity_verified':True,'status':'CURRENT','access':'FULL_TEXT'}],'claims':[{'id':'c','project_id':'SCI-1','type':'OBSERVATION','source_ids':['s'],'statement':'Scoped observation','limitations':'One sample'}],'decision':'MORE_EVIDENCE','critical_objections':[]}
 def test_good_record(self):self.assertEqual(audit(self.record())['errors'],[])
 def test_false_doi(self):
  r=self.record();r['sources'][0]['identity_verified']=False;self.assertIn('unverified_source:s',audit(r)['errors'])
 def test_string_verified(self):
  r=self.record();r['sources'][0]['identity_verified']='true';self.assertIn('unverified_source:s',audit(r)['errors'])
 def test_roots(self):
  r=self.record();s=copy.deepcopy(r['sources'][0]);s['id']='s2';r['sources'].append(s);self.assertEqual(audit(r)['independent_roots'],1)
 def test_owner(self):
  r=self.record();r['owner']=['PRINCIPAL','SCHOLAR'];self.assertIn('one_principal_required',audit(r)['errors'])
 def test_cross_project(self):
  r=self.record();r['sources'][0]['project_id']='other';self.assertIn('source_scope:s',audit(r)['errors'])
 def test_retracted(self):
  r=self.record();r['sources'][0]['status']='RETRACTED';self.assertIn('source_requires_review:s',audit(r)['errors'])
 def test_correlation(self):
  r=self.record();r['claims'][0]['type']='CAUSAL_EFFECT';self.assertIn('identification_missing:c',audit(r)['errors'])
 def test_critical(self):
  r=self.record();r['decision']='READY_FOR_COMPUTATIONAL_VALIDATION';r['critical_objections']=['open'];self.assertIn('critical_objection',audit(r)['errors'])
 def test_reject(self):
  r=self.record();r['decision']='REJECT';self.assertEqual(audit(r)['errors'],[])
 def test_empty_advance(self):
  r=self.record();r['claims']=[];r['decision']='ADVANCE_TO_HUMAN_REVIEW';self.assertIn('evidence_required_for_advance',audit(r)['errors'])
 def test_missing_gates(self):
  r=self.record();r['decision']='ADVANCE_TO_HUMAN_REVIEW';self.assertIn('gate_assessment_required',audit(r)['errors'])
 def test_regulated_action(self):
  r=self.record();r.update(external_action='human_trial',regulated=True,approval_ref='business-ok');self.assertIn('institutional_authority_required',audit(r)['errors'])
 def test_abstract_methods(self):
  r=self.record();r['sources'][0]['access']='ABSTRACT_ONLY';r['claims'][0]['requires_methods']=True;self.assertIn('methods_unavailable:c',audit(r)['errors'])
 def test_causal_gate_cannot_be_skipped(self):
  r=self.record();r['decision']='ADVANCE_TO_HUMAN_REVIEW';r['gates']={'G'+str(i):{'status':'PASS','reason':'reviewed'} for i in range(1,9)};r['gates']['G3']={'status':'NOT_APPLICABLE','reason':'skip'};r['claims'][0].update(type='CAUSAL_EFFECT',identification='IDENTIFIED_UNDER_ASSUMPTIONS',assumptions=['no confounding'],estimand='ATE');self.assertIn('gate_required:G3',audit(r)['errors'])
 def test_simulation_run_scope(self):
  r=self.record();run=self.receipt();run['project_id']='OTHER';r['claims'][0].update(type='SIMULATION',run=run);self.assertIn('run_scope:c',audit(r)['errors'])
 def test_null_seed_without_rationale(self):
  r=self.receipt();r['seed']=None;self.assertIn('seed_or_determinism_required',run_check(r)['errors'])
 def receipt(self):return {'status':'EXECUTED','exit_code':0,'command':'python run.py','code_sha256':'a'*64,'data_sha256':'b'*64,'output_sha256':'c'*64,'environment':'python3 lock-v1','seed':0,'started_at':'2026-11-01T10:00:00+00:00','ended_at':'2026-11-01T10:01:00+00:00','runner':'MODELER','scope':'benchmark','tolerance':1e-10}
 def test_run(self):self.assertEqual(run_check(self.receipt())['errors'],[])
 def test_not_run(self):
  r=self.receipt();r['status']='PLANNED';self.assertIn('not_executed',run_check(r)['errors'])
 def test_same_validation_data(self):
  r=self.receipt();r.update(model_status='VALIDATED_FOR_SCOPE',validation_data_sha256='b'*64,validation_independence='held-out');self.assertIn('validation_not_independent',run_check(r)['errors'])
 def test_self_reproduction(self):
  r=self.receipt();r.update(reproduction=True,original_runner='MODELER');self.assertIn('independent_runner_missing',run_check(r)['errors'])
 def test_missing_run_hash(self):
  r=self.receipt();r.pop('output_sha256');self.assertIn('output_sha256_required',run_check(r)['errors'])
 def test_prereg_draft(self):self.assertEqual(prereg({'status':'DRAFT'})['status'],'DRAFT')
 def test_posthoc(self):self.assertEqual(prereg({'status':'REGISTERED','registered_at':'2026-11-01T12:00:00+00:00','outcomes_seen_at':'2026-11-01T10:00:00+00:00','receipt':'url'})['status'],'EXPLORATORY')
 def test_no_receipt(self):self.assertEqual(prereg({'status':'REGISTERED'})['status'],'UNVERIFIED')
if __name__=='__main__':unittest.main()
