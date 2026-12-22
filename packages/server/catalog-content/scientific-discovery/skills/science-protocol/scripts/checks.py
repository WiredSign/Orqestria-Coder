"""Offline checks of supplied scientific records, never verification of truth or authorization.
JSON stdin: {action: audit|dag|affected|precision|holm|run|prereg, input: {...}}.
No network, file execution, persistence, authentication or arbitrary evaluation.
"""
import sys, json, math, re
from datetime import datetime
from statistics import NormalDist

def number(x):
 if isinstance(x,bool) or not isinstance(x,(int,float)) or not math.isfinite(x):raise ValueError('finite_number_required')
 return x

def time(x):
 d=datetime.fromisoformat(x.replace('Z','+00:00'))
 if d.tzinfo is None:raise ValueError('timezone_required')
 return d

def audit(x):
 errors=[];project=x.get('project_id');sources={};roots=set()
 if not isinstance(project,str) or not project.strip():errors.append('project_required')
 if x.get('owner')!='PRINCIPAL':errors.append('one_principal_required')
 for s in x.get('sources',[]):
  sid=s.get('id','');
  if not sid or sid in sources:errors.append('duplicate_or_missing_source_id')
  sources[sid]=s
  if s.get('project_id')!=project:errors.append('source_scope:'+sid)
  if s.get('identity_verified') is not True or not s.get('identifier'):errors.append('unverified_source:'+sid)
  if s.get('status')!='CURRENT':errors.append('source_requires_review:'+sid)
  if not s.get('root_id'):errors.append('root_missing:'+sid)
  elif s.get('identity_verified') is True and s.get('status')=='CURRENT' and s.get('project_id')==project:roots.add(s['root_id'])
 seen=set()
 for c in x.get('claims',[]):
  cid=c.get('id','')
  if not cid or cid in seen:errors.append('duplicate_or_missing_claim_id')
  seen.add(cid)
  if c.get('project_id')!=project:errors.append('claim_scope:'+cid)
  if c.get('type') not in ['OBSERVATION','CORRELATION','CAUSAL_EFFECT','MECHANISM_HYPOTHESIS','SIMULATION','RECOMMENDATION','ASSUMPTION']:errors.append('claim_type:'+cid)
  if not c.get('statement') or not c.get('limitations'):errors.append('claim_context:'+cid)
  if not c.get('source_ids') and c.get('type')!='ASSUMPTION':errors.append('claim_sources_missing:'+cid)
  for sid in c.get('source_ids',[]):
   if sid not in sources:errors.append('unknown_source:'+sid)
   elif c.get('requires_methods') is True and sources[sid].get('access')!='FULL_TEXT':errors.append('methods_unavailable:'+cid)
  if c.get('type')=='CAUSAL_EFFECT' and (c.get('identification')!='IDENTIFIED_UNDER_ASSUMPTIONS' or not c.get('assumptions') or not c.get('estimand')):errors.append('identification_missing:'+cid)
  if c.get('type')=='SIMULATION':
   run=c.get('run')
   if not isinstance(run,dict) or run_check(run)['errors']:errors.append('execution_missing:'+cid)
   if not isinstance(run,dict) or run.get('project_id')!=project:errors.append('run_scope:'+cid)
 advance=x.get('decision') in ['ADVANCE_TO_HUMAN_REVIEW','READY_FOR_COMPUTATIONAL_VALIDATION']
 if advance and x.get('critical_objections'):errors.append('critical_objection')
 if advance:
  if not x.get('claims') or not roots:errors.append('evidence_required_for_advance')
  gates=x.get('gates',{})
  if set(gates)!=set('G'+str(i) for i in range(1,9)):errors.append('gate_assessment_required')
  else:
   for key,g in gates.items():
    if not isinstance(g,dict) or g.get('status') not in ['PASS','NOT_APPLICABLE'] or not g.get('reason'):errors.append('gate_blocked:'+key)
   required=set()
   if any(c.get('type')=='CAUSAL_EFFECT' for c in x.get('claims',[])):required.add('G3')
   if any(c.get('type')=='SIMULATION' for c in x.get('claims',[])):required.add('G4')
   for key in required:
    if not isinstance(gates.get(key),dict) or gates[key].get('status')!='PASS':errors.append('gate_required:'+key)
 if x.get('external_action') and x.get('regulated') is True and not x.get('institutional_authority_ref'):errors.append('institutional_authority_required')
 if x.get('decision') not in ['ADVANCE_TO_HUMAN_REVIEW','READY_FOR_COMPUTATIONAL_VALIDATION','MORE_EVIDENCE','REVISE_HYPOTHESIS','MONITOR','REJECT']:errors.append('decision_invalid')
 if x.get('external_action') and not x.get('approval_ref'):errors.append('approval_reference_missing')
 return {'errors':errors,'independent_roots':len(roots),'scope':'Supplied-record consistency only; roots are asserted study identities, not authenticated independence.'}

def affected(x):
 found=set(x['changed']);deps=x['dependencies'];changed=True
 while changed:
  old=len(found)
  found.update(k for k,v in deps.items() if any(a in found for a in v));changed=len(found)!=old
 return {'needs_review':sorted(found),'automatic_revalidation':False}

def dag(x):
 """Test one total-effect backdoor set by ancestral moral graph separation.
 Bounded to 100 nodes, 1000 edges. All relevant latent variables must be supplied.
 This cannot establish true causal arrows or complete identifiability.
 """
 invalid={'status':'INVALID_DAG','backdoor_satisfied':False}
 try:
  raw=x['nodes'];nodes=set(raw);edges=x['edges'];a=x['exposure'];b=x['outcome'];z=set(x.get('adjust',[]));latent=set(x.get('unobserved',[]))
  if len(raw)!=len(nodes) or not nodes or len(nodes)>100 or len(edges)>1000 or any(not isinstance(n,str) or not n for n in nodes):return invalid
  if a==b or a not in nodes or b not in nodes or not z<=nodes or not latent<=nodes or a in z or b in z:return invalid
  parents={n:set() for n in nodes};children={n:set() for n in nodes}
  for u,v in edges:
   if u not in nodes or v not in nodes or u==v:return invalid
   children[u].add(v);parents[v].add(u)
  degree={n:len(parents[n]) for n in nodes};todo=[n for n in nodes if degree[n]==0];count=0
  while todo:
   n=todo.pop();count+=1
   for v in children[n]:
    degree[v]-=1
    if degree[v]==0:todo.append(v)
  if count!=len(nodes):return invalid
  desc=set();todo=list(children[a])
  while todo:
   n=todo.pop()
   if n not in desc:desc.add(n);todo+=list(children[n])
  reason=[]
  if z&desc:reason.append('adjustment_contains_exposure_descendant')
  if z&latent or a in latent or b in latent:reason.append('required_variable_unobserved')
  # Remove outgoing exposure edges for the backdoor graph.
  bp={n:{p for p in parents[n] if p!=a} for n in nodes};anc={a,b}|z;todo=list(anc)
  while todo:
   for p in bp[todo.pop()]:
    if p not in anc:anc.add(p);todo.append(p)
  graph={n:set() for n in anc}
  for n in anc:
   ps=bp[n]&anc
   for p in ps:graph[n].add(p);graph[p].add(n)
   for p in ps:graph[p].update(ps-{p})
  reached={a};todo=[a]
  while todo:
   for n in graph[todo.pop()]-z-reached:reached.add(n);todo.append(n)
  if b in reached:reason.append('open_backdoor_path')
  return {'status':'ASSESSED_UNDER_ASSUMPTIONS','backdoor_satisfied':not reason,'reasons':reason,'scope':'One candidate total-effect adjustment set in the supplied DAG; not a complete identification or causal-truth proof.'}
 except (KeyError,TypeError,ValueError):return invalid

def precision(x):
 sd=number(x['sd']);h=number(x['half_width']);c=number(x['confidence'])
 if sd<=0 or h<=0 or not 0<c<1:raise ValueError('invalid_precision_inputs')
 z=NormalDist().inv_cdf((1+c)/2);n=math.ceil((z*sd/h)**2)
 return {'n':max(1,n),'method':'ceil((z*sd/half_width)^2)','assumptions':['Known population SD','Independent normal observations or justified normal approximation','Two-sided mean interval','No clustering, finite-population correction or attrition adjustment'],'scope':'Precision approximation, not an exact t-based design or general power analysis.'}

def holm(x):
 ps=[number(p) for p in x['p_values']];alpha=number(x['alpha'])
 if not ps or len(ps)>100000 or not 0<alpha<1 or any(p<0 or p>1 for p in ps):raise ValueError('invalid_holm_inputs')
 order=sorted(range(len(ps)),key=lambda i:ps[i]);adjusted=[0.]*len(ps);last=0.
 for rank,i in enumerate(order):last=max(last,min(1.,(len(ps)-rank)*ps[i]));adjusted[i]=last
 return {'adjusted_p':adjusted,'reject':[p<=alpha for p in adjusted],'method':'Holm FWER; family must be specified before seeing results.'}

def run_check(x):
 errors=[]
 if x.get('status')!='EXECUTED' or type(x.get('exit_code')) is not int or x['exit_code']!=0:errors.append('not_executed')
 for field in ['code_sha256','data_sha256','output_sha256']:
  if not isinstance(x.get(field),str) or not re.fullmatch('[a-f0-9]{64}',x[field]):errors.append(field+'_required')
 for field in ['command','environment','runner','scope']:
  if not isinstance(x.get(field),str) or not x[field].strip():errors.append(field+'_required')
 if type(x.get('seed')) is not int and not (isinstance(x.get('deterministic_rationale'),str) and x['deterministic_rationale'].strip()):errors.append('seed_or_determinism_required')
 try:
  if time(x['ended_at'])<time(x['started_at']):raise ValueError()
 except (KeyError,TypeError,ValueError,AttributeError):errors.append('run_time_invalid')
 try:
  if number(x['tolerance'])<0:raise ValueError()
 except (KeyError,ValueError):errors.append('tolerance_required')
 if x.get('model_status') in ['VALIDATED_FOR_SCOPE','EMPIRICALLY_TESTED']:
  v=x.get('validation_data_sha256')
  if not isinstance(v,str) or not re.fullmatch('[a-f0-9]{64}',v) or v==x.get('data_sha256') or not x.get('validation_independence'):errors.append('validation_not_independent')
 if x.get('reproduction') is True and (not x.get('original_runner') or x['original_runner']==x.get('runner')):errors.append('independent_runner_missing')
 return {'errors':errors,'scope':'Manifest completeness only. Inspect actual bytes, logs and independence; hashes and receipts supplied by a caller are not authenticated.'}

def prereg(x):
 if x.get('status')=='DRAFT':return {'status':'DRAFT','registered':False}
 try:
  if x.get('status')!='REGISTERED' or not x.get('receipt'):raise ValueError()
  registered=time(x['registered_at']);seen=time(x['outcomes_seen_at'])
 except (KeyError,TypeError,ValueError,AttributeError):return {'status':'UNVERIFIED','registered':False}
 if registered>=seen:return {'status':'EXPLORATORY','registered':False,'reason':'Relevant outcomes were already known; no retrospective confirmation.'}
 return {'status':'REGISTERED_AS_REPORTED','registered':True,'limitation':'Verify actual registry receipt and prior access; chronology alone does not certify preregistration.'}

if __name__=='__main__':
 try:
  request=json.load(sys.stdin);functions={'audit':audit,'dag':dag,'affected':affected,'precision':precision,'holm':holm,'run':run_check,'prereg':prereg}
  result=functions[request['action']](request['input']);print(json.dumps(result,allow_nan=False))
 except (KeyError,ValueError,TypeError,OverflowError) as e:
  print(json.dumps({'error':'invalid_input','detail':str(e)}));sys.exit(1)
