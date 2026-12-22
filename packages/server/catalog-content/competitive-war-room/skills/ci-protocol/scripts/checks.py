"""Offline CI transforms. Supplied-record checks, not authentication or authorization.
No requests, database access, scheduling, notifications or persistent writes.
"""
import hashlib
import json
import sys
from decimal import Decimal, InvalidOperation
from datetime import datetime

def number(v):
    if isinstance(v,bool) or v is None: raise ValueError('invalid_number')
    try: n=Decimal(str(v))
    except InvalidOperation: raise ValueError('invalid_number')
    if not n.is_finite() or n<0: raise ValueError('invalid_number')
    return n

def stamp(v):
    d=datetime.fromisoformat(v.replace('Z','+00:00'))
    if d.tzinfo is None: raise ValueError('timezone_required')
    return d

def text(n): return format(n.normalize(),'f')

def price_diff(old,new):
    for s in [old,new]:
        if s.get('fetch_ok') is not True or s.get('verified') is not True or s.get('access')!='ACCESSIBLE':
            return dict(status='VERIFY_REQUIRED',alert=False)
    dimensions=['project_id','subject_id','region','currency','tax','unit','billing_months','contract_months','quantity','plan','eligibility','promotion','variant','entitlements']
    if any(k not in old or k not in new or old[k] is None or new[k] is None or str(old[k]).strip().upper() in ['', 'UNKNOWN', 'NOT_ASSESSED'] or str(new[k]).strip().upper() in ['', 'UNKNOWN', 'NOT_ASSESSED'] for k in dimensions):
        return dict(status='VERIFY_REQUIRED',alert=False,reason='missing_comparison_context')
    if any(not isinstance(s.get('entitlements'),dict) or not s['entitlements'] for s in [old,new]):
        return dict(status='VERIFY_REQUIRED',alert=False,reason='offer_scope_required')
    mismatches=[k for k in dimensions if old[k]!=new[k]]
    if mismatches:return dict(status='NOT_COMPARABLE',dimensions=mismatches,alert=False)
    if not all(s.get('source_id') and s.get('observed_at') for s in [old,new]):raise ValueError('provenance_required')
    if stamp(new['observed_at'])<stamp(old['observed_at']):raise ValueError('reversed_snapshot_dates')
    for k in ['billing_months','contract_months','quantity']:
        if number(old[k])<=0:raise ValueError('positive_comparison_unit_required')
    if old.get('amount') is None or new.get('amount') is None:return dict(status='UNKNOWN',alert=False)
    a,b=number(old['amount']),number(new['amount'])
    return dict(status='UNCHANGED' if a==b else 'CHANGED',old=text(a),new=text(b),delta=text(b-a),percent=text((b-a)/a*100) if a else None,
                monthly_unit_old=text(a/number(old['billing_months'])/number(old['quantity'])),monthly_unit_new=text(b/number(new['billing_months'])/number(new['quantity'])),
                alert=False,reason='verified_price_change_is_not_automatic_strategic_alert')

def event_key(event):
    keys=['project_id','subject_id','kind','event_date','region','change_id']
    if any(not isinstance(event.get(k),str) or not event[k].strip() for k in keys):raise ValueError('event_identity_required')
    return hashlib.sha256(json.dumps({k:event[k] for k in keys},sort_keys=True,separators=(',',':')).encode()).hexdigest()

def triage(event,history,policy,now):
    key=event_key(event)
    now=number(now)
    if any(type(event.get(k)) is not int or not 0<=event[k]<=5 for k in ['impact','urgency','novelty']):raise ValueError('invalid_dimension')
    if event.get('confidence') not in ['A','B','C','D']:raise ValueError('invalid_confidence')
    thresholds={k:number(policy[k]) for k in ['p0_impact','p0_urgency','p1_impact','p1_urgency']}
    if any(v>5 for v in thresholds.values()):raise ValueError('invalid_threshold')
    cooldown=number(policy['cooldown_seconds'])
    if not event.get('revision'):raise ValueError('revision_required')
    eligible=event.get('verified') is True and event.get('access')=='ACCESSIBLE' and bool(event.get('source_ids')) and bool(event.get('root_source_ids')) and isinstance(event.get('exposure'),str) and event['exposure'].strip().upper() not in ['', 'UNKNOWN', 'NOT_ASSESSED']
    verified_at=event.get('verified_at')
    freshness=verified_at is not None and 0<=now-number(verified_at)<=number(policy['max_age_seconds'])
    eligible=eligible and freshness
    confidence=event['confidence']
    severity='P3'
    if eligible and confidence in ['A','B']:
        if event['impact']>=thresholds['p0_impact'] and event['urgency']>=thresholds['p0_urgency']:severity='P0'
        elif event['impact']>=thresholds['p1_impact'] and event['urgency']>=thresholds['p1_urgency']:severity='P1'
        else:severity='P2'
    previous=[h for h in history if h.get('event_key')==key]
    # Same revision remains deduplicated after cooldown. Only a new material revision may reopen.
    repeated=any(h.get('revision')==event['revision'] for h in previous)
    cooling=any(now-number(h['notified_at'])<cooldown for h in previous)
    notify=eligible and severity in ['P0','P1'] and not repeated and not cooling
    return dict(event_key=key,severity=severity,notify=notify,decision_ready=eligible and not event.get('critical_open',False),
                reason='verify_source_or_exposure' if not eligible else 'duplicate' if repeated else 'cooldown' if cooling else 'candidate',
                proposed_receipt=dict(event_key=key,revision=event['revision'],notified_at=float(now)) if notify else None,
                authority='proposal_only_record_receipt_after_actual_authorized_notification')

def audit(record):
    errors=[];project=record.get('project_id');owners=record.get('owners',[])
    if not project:errors.append('project_required')
    if len(owners)!=1 or not owners[0]:errors.append('one_owner')
    sources={};roots=set()
    for source in record.get('sources',[]):
        if source.get('project_id')!=project:errors.append('cross_project')
        if not source.get('id') or not source.get('root_source_id'):errors.append('source_identity_missing')
        if source.get('id') in sources:errors.append('duplicate_source_id')
        sources[source.get('id')]=source
        if source.get('root_source_id'):roots.add(source['root_source_id'])
    kinds=['OBSERVED_FACT','COMPANY_CLAIM','ANALYST_INFERENCE','SCENARIO','RECOMMENDATION']
    for claim in record.get('claims',[]):
        if claim.get('type') not in kinds:errors.append('invalid_claim_type')
        if not claim.get('source_ids'):errors.append('unreferenced_claim')
        if any(ref not in sources for ref in claim.get('source_ids',[])):errors.append('unknown_source')
        if (claim.get('signal'),claim.get('statement_kind')) in [('hiring','roadmap-confirmed'),('ad-duration','profit'),('ad-duration','roas'),('commit','ga-release')] and claim.get('type')=='OBSERVED_FACT':errors.append('inference_presented_as_fact')
    return dict(valid=not errors,errors=sorted(set(errors)),independent_roots=len(roots),authority='supplied_records_only_not_truth_or_tenant_authorization')

def brier(forecasts):
    scores=[]
    for f in forecasts:
        p=number(f['probability'])
        if p>1:raise ValueError('probability_range')
        if type(f.get('resolved')) is not bool:raise ValueError('boolean_resolution_required')
        if not f['resolved']:continue
        if type(f.get('outcome')) is not int or f['outcome'] not in [0,1]:raise ValueError('binary_resolved_outcome_required')
        scores.append((p-f['outcome'])**2)
    return dict(brier=float(sum(scores)/len(scores)) if scores else None,resolved_count=len(scores),limitations=['binary_events_only','no_calibration_claim_from_small_sample','resolution_dates_and_criteria_require_review'])

def semantic_diff(old,new,fields):
    if not isinstance(fields,list) or not fields or any(not isinstance(k,str) or not k for k in fields):raise ValueError('explicit_field_selection_required')
    if any(s.get('fetch_ok') is not True or s.get('access')!='ACCESSIBLE' for s in [old,new]):return dict(status='VERIFY_REQUIRED',alert=False)
    if any(not old.get(k) or old.get(k)!=new.get(k) for k in ['project_id','subject_id','region']):return dict(status='NOT_COMPARABLE',alert=False)
    if any(k not in s.get('fields',{}) for s in [old,new] for k in fields):return dict(status='VERIFY_REQUIRED',reason='missing_field_not_proven_removal',alert=False)
    a={k:old['fields'][k] for k in sorted(set(fields))};b={k:new['fields'][k] for k in sorted(set(fields))}
    hashes=[hashlib.sha256(json.dumps(v,sort_keys=True,separators=(',',':'),ensure_ascii=False,allow_nan=False).encode()).hexdigest() for v in [a,b]]
    changes={k:dict(old=a[k],new=b[k]) for k in a if a[k]!=b[k]}
    return dict(status='CHANGED' if changes else 'UNCHANGED',changes=changes,normalized_hashes=hashes,alert=False,reason='selected_structured_fields_only_requires_semantic_review')

def collection_gate(record):
    # Evaluate proposed request only; never authenticate approval_id or issue requests.
    reasons=[]
    if not record.get('project_id') or record.get('project_id')!=record.get('source_project_id'):reasons.append('cross_project')
    if record.get('status')!='ACTIVE':reasons.append('paused')
    if record.get('access')!='ACCESSIBLE':reasons.append('access')
    if not record.get('approval_id'):reasons.append('approval_missing')
    keys=['now','last_request_at','min_interval','deadline','retries','max_retries','spent','cost','money_cap','requests','max_requests','tokens','estimated_tokens','token_cap']
    if any(record.get(k) is None for k in keys):reasons.append('limits_or_cost_unknown')
    else:
        n={k:number(record[k]) for k in keys}
        if n['now']>=n['deadline']:reasons.append('deadline')
        if n['now']-n['last_request_at']<n['min_interval']:reasons.append('rate_limit')
        if n['retries']>n['max_retries']:reasons.append('retry_limit')
        if n['requests']+1>n['max_requests']:reasons.append('request_cap')
        if n['spent']+n['cost']>n['money_cap']:reasons.append('money_cap')
        if n['tokens']+n['estimated_tokens']>n['token_cap']:reasons.append('token_cap')
    return dict(allowed=not reasons,blockers=reasons,authority='proposal_check_only_runtime_authorization_required')

if __name__=='__main__':
    try:
        request=json.load(sys.stdin);action=request['action'];data=request['input']
        if action=='price_diff':result=price_diff(data['old'],data['new'])
        elif action=='triage':result=triage(data['event'],data['history'],data['policy'],data['now'])
        elif action=='semantic_diff':result=semantic_diff(data['old'],data['new'],data['fields'])
        elif action=='collection_gate':result=collection_gate(data)
        elif action=='audit':result=audit(data)
        elif action=='brier':result=brier(data)
        else:raise ValueError('invalid_action')
        print(json.dumps(result,ensure_ascii=False,allow_nan=False))
    except (ValueError,KeyError,TypeError,AttributeError,IndexError,ArithmeticError):
        print(json.dumps(dict(error='invalid_request_or_inputs')));sys.exit(1)
