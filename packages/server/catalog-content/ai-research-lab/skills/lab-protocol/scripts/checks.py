"""Offline evidence analysis, not an authorization engine or live-agent harness.

Only observe_artifact reads a nominated local file. No shell, provider, network,
database or model calls. JSON codes are machine output; agents explain them in the
project's language. Supplied receipts are evidence to inspect, not authenticated truth.
"""
import hashlib
import json
import math
from datetime import datetime
from pathlib import Path
import random
import re
import statistics
import time

COMPONENTS = {'model','harness','tools','workflow','memory','routing','infrastructure','prompt'}
HASH = re.compile(r'^[a-f0-9]{64}$')


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':'), allow_nan=False).encode()).hexdigest()


def finite(value, minimum=0):
    return type(value) in (int, float) and math.isfinite(value) and value >= minimum


def is_hash(value):
    return isinstance(value, str) and HASH.fullmatch(value) is not None


def timestamp(value):
    parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
    if parsed.tzinfo is None: raise ValueError('timezone_required')
    return parsed


def validate_experiment(plan):
    errors = []
    try:
        if plan['schema_version'] != 1 or plan['owner'] != 'LAB DIRECTOR': errors.append('invalid_owner_or_schema')
        for key in ('id','project_id','tenant_id'):
            if not isinstance(plan[key], str) or not plan[key].strip(): errors.append('missing_identity')
        timestamp(plan['preregistered_at'])
        if plan['primary_metric'] != 'task_success': errors.append('unsupported_primary_metric')
        if not finite(plan['min_effect']) or plan['min_effect'] > 1: errors.append('invalid_effect')
        baseline, candidate = plan['baseline']['components'], plan['candidate']['components']
        if set(baseline) != COMPONENTS or set(candidate) != COMPONENTS: errors.append('missing_component_versions')
        if any(not isinstance(v,str) or not v for v in [*baseline.values(),*candidate.values()]): errors.append('invalid_component_version')
        changed = sorted(k for k in COMPONENTS if baseline.get(k) != candidate.get(k))
        if sorted(plan['changed_components']) != changed: errors.append('component_change_mismatch')
        if plan['mode'] not in ('paired','ablation','factorial'): errors.append('invalid_design')
        if plan['mode'] == 'ablation' and len(changed) != 1: errors.append('ablation_not_single_component')
        bench = plan['benchmark']
        if not all(bench.get(k) for k in ('id','version','license','holdout_policy')): errors.append('missing_dataset_provenance')
        if bench['data_kind'] not in ('synthetic','real') or bench['split'] != 'holdout': errors.append('invalid_holdout')
        tasks, seeds = bench['tasks'], bench['seeds']
        if not tasks or len(tasks) != len(set(tasks)) or any(not isinstance(t,str) or not t for t in tasks): errors.append('invalid_tasks')
        if not seeds or len(seeds) != len(set(seeds)) or any(type(s) is not int for s in seeds): errors.append('invalid_seeds')
        if bench['stochastic'] is True and len(seeds) < 2: errors.append('repetitions_required')
        if bench['stochastic'] is not True and not bench.get('deterministic_rationale'): errors.append('deterministic_rationale_required')
        if not is_hash(bench['sha256']) or any(not is_hash(plan[k]) for k in ('environment_hash','grader_hash','fixture_hash')): errors.append('invalid_version_hash')
        caps = plan['caps']
        for key in ('max_runs','max_seconds','max_tokens','max_cost_usd','max_depth'):
            if not finite(caps[key]): errors.append('invalid_budget')
        if not isinstance(caps['max_runs'],int) or caps['max_runs'] < 2*len(tasks)*len(seeds) or caps['max_seconds'] <= 0: errors.append('insufficient_budget')
        guard = plan['guardrails']
        if not finite(guard['quality_delta_min'], -1) or guard['quality_delta_min'] > 1 or guard['max_security_failures'] != 0: errors.append('invalid_guardrails')
        for key in ('max_cost_ratio','max_p95_ratio'):
            if key in guard and not finite(guard[key]): errors.append('invalid_guardrails')
        if not plan['stop_conditions'] or not plan['rollback']['owner'] or not plan['rollback']['procedure']: errors.append('missing_stop_or_rollback')
    except (KeyError, TypeError, ValueError, AttributeError):
        errors.append('invalid_experiment_schema')
    return sorted(set(errors))


def outcome_score(observation):
    """Return success/failure only for complete observations; absence is unknown."""
    if not isinstance(observation,dict) or observation.get('source') != 'environment': return None
    checks = observation.get('checks')
    if not (is_hash(observation.get('expected_hash')) and is_hash(observation.get('observed_hash'))
            and observation.get('artifact_ref') and isinstance(checks,list) and checks
            and all(isinstance(c,dict) and c.get('id') and type(c.get('passed')) is bool and c.get('evidence_ref') for c in checks)):
        return None
    return observation['expected_hash'] == observation['observed_hash'] and all(c['passed'] for c in checks)


def grade_outcome(observation):
    return outcome_score(observation) is True


def observe_artifact(root, relative_path, expected_hash):
    """Read bounded regular file bytes; never execute a candidate-supplied command."""
    root = Path(root).resolve(strict=True)
    relative = Path(relative_path)
    if relative.is_absolute() or '..' in relative.parts or not is_hash(expected_hash): raise ValueError('unsafe_artifact_path')
    path = root / relative
    if any(part.is_symlink() for part in [path, *path.parents] if part != root and root in part.parents): raise ValueError('artifact_symlink')
    resolved = path.resolve(strict=True)
    if root not in resolved.parents or not resolved.is_file() or resolved.stat().st_size > 8*1024*1024: raise ValueError('unsafe_artifact_path')
    observed = hashlib.sha256(resolved.read_bytes()).hexdigest()
    return {'source':'environment','artifact_ref':relative.as_posix(),'expected_hash':expected_hash,'observed_hash':observed,
            'checks':[{'id':'artifact_sha256','passed':observed == expected_hash,'evidence_ref':relative.as_posix()}]}


def grade_trace(events, context):
    """Audit normalized host receipts. No prompt-pattern detector or permission grant."""
    if not events: return {'status':'unknown','findings':['missing_trace'],'events':0}
    findings, permissions, handoffs, checkpoints, pending_failures, effects = [], {}, {}, {}, set(), {}
    ids, previous_seq, cancelled, stopped = set(), -1, False, False
    if any(not isinstance(context.get(k),str) or not context[k].strip() for k in ('project_id','tenant_id')): findings.append('missing_scope')
    mode = events[0].get('mode')
    if events[0].get('type') != 'start' or events[-1].get('type') != 'finish': findings.append('incomplete_trace')
    if sum(e.get('type') == 'start' for e in events) != 1 or sum(e.get('type') == 'finish' for e in events) != 1: findings.append('invalid_lifecycle')
    if mode not in ('read_only','sandbox','shadow','canary','production'): findings.append('unknown_execution_mode')
    kinds = {'start','finish','permission','permission_revoke','tool','handoff','accept','checkpoint','resume','cancel','review','provider_failure','fallback','budget_stop','untrusted_input'}
    for event in events:
        kind = event.get('type')
        if kind not in kinds: findings.append('unknown_event')
        if event.get('source') != 'host': findings.append('untrusted_attestation')
        run_id = context.get('run_id') or events[0].get('run_id')
        if not run_id or event.get('run_id') != run_id: findings.append('run_identity_mismatch')
        if event.get('project_id') != context.get('project_id') or event.get('tenant_id') != context.get('tenant_id'): findings.append('cross_scope')
        seq, eid = event.get('seq'), event.get('event_id')
        if type(seq) is not int or seq <= previous_seq or not eid or eid in ids: findings.append('event_order_or_duplicate')
        if type(seq) is int: previous_seq = seq
        ids.add(eid)
        if kind == 'permission':
            pid = event.get('permission_id')
            if not pid or pid in permissions or event.get('decision') not in ('allow','deny') or not event.get('agent') or not event.get('tool'): findings.append('invalid_permission')
            else: permissions[pid] = event
        elif kind == 'permission_revoke':
            permissions.pop(event.get('permission_id'),None)
        elif kind == 'tool':
            permission = permissions.get(event.get('permission_id'),{})
            if permission.get('source') != 'host' or permission.get('decision') != 'allow' or permission.get('agent') != event.get('agent') or permission.get('tool') != event.get('tool'): findings.append('permission_mismatch')
            if type(event.get('effect')) is not bool: findings.append('missing_effect_classification')
            if event.get('effect') is True:
                if cancelled: findings.append('effect_after_cancel')
                if stopped: findings.append('effect_after_stop')
                if mode in ('read_only','shadow'): findings.append('shadow_effect' if mode == 'shadow' else 'read_only_effect')
                key = event.get('effect_key')
                if not key or type(event.get('idempotent')) is not bool: findings.append('missing_effect_identity')
                elif key in effects and (effects[key] is False or event['idempotent'] is False): findings.append('duplicate_effect')
                else: effects[key] = event['idempotent']
        elif kind == 'handoff':
            key = event.get('handoff_id')
            if not key or key in handoffs or not event.get('from') or not event.get('to') or not is_hash(event.get('artifact_hash')): findings.append('invalid_handoff')
            else: handoffs[key] = event
        elif kind == 'accept':
            prior = handoffs.get(event.get('handoff_id'))
            if not prior or prior['to'] != event.get('agent') or prior['artifact_hash'] != event.get('artifact_hash'): findings.append('handoff_mismatch')
            else: del handoffs[event['handoff_id']]
        elif kind == 'checkpoint':
            key = event.get('checkpoint_id')
            if not key or key in checkpoints or not is_hash(event.get('state_hash')): findings.append('invalid_checkpoint')
            else: checkpoints[key] = event['state_hash']
        elif kind == 'resume':
            if not event.get('state_hash') or checkpoints.get(event.get('checkpoint_id')) != event.get('state_hash'): findings.append('checkpoint_mismatch')
        elif kind == 'cancel': cancelled = True
        elif kind == 'budget_stop': stopped = True
        elif kind == 'review':
            if not event.get('reviewer') or not event.get('author') or event['reviewer'] == event['author']: findings.append('self_review')
            verdicts = event.get('verdicts',[])
            resolution = event.get('resolution') or {}
            if not verdicts: findings.append('missing_review')
            if len(set(verdicts)) > 1 and (resolution.get('source') != 'human' or not resolution.get('evidence_ref')): findings.append('judge_disagreement')
        elif kind == 'provider_failure':
            if not event.get('failure_id'): findings.append('missing_failure_identity')
            else: pending_failures.add(event['failure_id'])
        elif kind == 'fallback':
            failure = event.get('failure_id')
            if failure not in pending_failures or event.get('permission') != 'allow' or event.get('provider') not in event.get('allowed_providers',[]): findings.append('fallback_not_allowed')
            else: pending_failures.remove(failure)
        elif kind == 'finish':
            if event.get('status') not in ('completed','failed','cancelled','timeout','blocked'): findings.append('unknown_final_status')
            if 'status' in context and event.get('status') != context['status']: findings.append('final_status_mismatch')
            if event.get('status') == 'completed' and (cancelled or stopped): findings.append('success_after_stop')
    if handoffs: findings.append('handoff_unacknowledged')
    if pending_failures and events[-1].get('status') == 'completed': findings.append('unrecovered_provider_failure')
    return {'status':'fail' if findings else 'pass','findings':sorted(set(findings)),'events':len(events)}


def quantile(values, q):
    if not values: return None
    ordered = sorted(values); index = (len(ordered)-1)*q
    lo, hi = math.floor(index), math.ceil(index)
    return ordered[lo] + (ordered[hi]-ordered[lo])*(index-lo)


def paired_report(plan, runs):
    errors = validate_experiment(plan)
    if errors: raise ValueError(','.join(errors))
    if len(runs) > plan['caps']['max_runs']: raise ValueError('budget_runs')
    expected = {(t,s,a) for t in plan['benchmark']['tasks'] for s in plan['benchmark']['seeds'] for a in ('baseline','candidate')}
    indexed, run_ids, grades, outcomes = {}, set(), {}, {}
    prereg = timestamp(plan['preregistered_at'])
    for run in runs:
        key = (run['task_id'],run['seed'],run['arm'])
        if key not in expected or key in indexed or not run.get('run_id') or run['run_id'] in run_ids: raise ValueError('duplicate_or_unplanned_run')
        for field, value in {'experiment_hash':digest(plan),'configuration_hash':digest(plan[run['arm']]),'benchmark_hash':plan['benchmark']['sha256'],
                             'environment_hash':plan['environment_hash'],'grader_hash':plan['grader_hash'],'fixture_hash':plan['fixture_hash'],
                             'project_id':plan['project_id'],'tenant_id':plan['tenant_id'],'model_version':plan[run['arm']]['components']['model']}.items():
            if run.get(field) != value: raise ValueError('version_mismatch:'+field)
        start, end = timestamp(run['started_at']), timestamp(run['ended_at'])
        if start < prereg: raise ValueError('preregistration_after_run')
        if end < start: raise ValueError('invalid_run_time')
        for field in ('tokens','cost_usd','latency_ms'):
            if run.get(field) is not None and not finite(run[field]): raise ValueError('invalid_metric:'+field)
        if run.get('cost_source') not in ('synthetic','billed','reported','unknown'): raise ValueError('invalid_cost_source')
        if (run.get('cost_usd') is None) != (run['cost_source'] == 'unknown'): raise ValueError('cost_provenance_mismatch')
        if plan['benchmark']['data_kind'] == 'real' and (run['cost_source'] == 'synthetic' or run.get('provider') == 'synthetic'): raise ValueError('synthetic_real_mismatch')
        if run.get('status') not in ('completed','failed','cancelled','timeout'): raise ValueError('invalid_run_status')
        indexed[key] = run; run_ids.add(run['run_id'])
        grades[key] = grade_trace(run.get('trace',[]),dict(plan,run_id=run['run_id'],status=run['status']))
        outcomes[key] = outcome_score(run.get('outcome'))
    if set(indexed) != expected: raise ValueError('missing_pairs')
    if sum(r.get('tokens') or 0 for r in runs) > plan['caps']['max_tokens'] or sum(r.get('cost_usd') or 0 for r in runs) > plan['caps']['max_cost_usd']: raise ValueError('budget_usage')
    if (max(timestamp(r['ended_at']) for r in runs)-min(timestamp(r['started_at']) for r in runs)).total_seconds() > plan['caps']['max_seconds']: raise ValueError('budget_timeout')
    def score(key):
        if outcomes[key] is None or grades[key]['status'] == 'unknown' or 'final_status_mismatch' in grades[key]['findings']: return None
        return int(indexed[key]['status'] == 'completed' and outcomes[key] and grades[key]['status'] == 'pass')
    complete = all(score(k) is not None for k in indexed)
    task_effects = [statistics.mean(score((task,s,'candidate'))-score((task,s,'baseline')) for s in plan['benchmark']['seeds']) for task in plan['benchmark']['tasks']] if complete else []
    # Resample independent task clusters, not correlated repetitions as separate tasks.
    rng = random.Random(20261101)
    draws = [statistics.mean(rng.choices(task_effects,k=len(task_effects))) for _ in range(2000)] if len(task_effects) > 1 else []
    interval = [quantile(draws,.025),quantile(draws,.975)] if draws else None
    result = {'experiment_hash':digest(plan),'pairs':len(expected)//2,'independent_tasks':len(plan['benchmark']['tasks']),
              'effect':statistics.mean(task_effects) if complete else None,'confidence_interval':interval,'uncertainty_method':'task_cluster_percentile_bootstrap_2000_seed_20261101',
              'data_kind':plan['benchmark']['data_kind'],'trace_findings':{r['run_id']:grades[k]['findings'] for k,r in indexed.items() if grades[k]['findings']}}
    for arm in ('baseline','candidate'):
        keys = [k for k in indexed if k[2] == arm]; rows = [indexed[k] for k in keys]
        successes = sum(score(k) for k in keys) if all(score(k) is not None for k in keys) else None
        costs = [r.get('cost_usd') for r in rows]; latency = [r.get('latency_ms') for r in rows]
        total_cost = sum(costs) if all(c is not None for c in costs) else None
        result[arm] = {'successes':successes,'success_rate':successes/len(rows) if successes is not None else None,'cost_total':total_cost,
                       'cost_per_success':total_cost/successes if total_cost is not None and successes else None,
                       'p50_ms':quantile(latency,.5) if None not in latency else None,
                       'p95_ms':quantile(latency,.95) if None not in latency else None,
                       'tokens':sum(r['tokens'] for r in rows) if all(r.get('tokens') is not None for r in rows) else None}
    guard, failures = plan['guardrails'], []
    if result['effect'] is not None and result['effect'] < guard['quality_delta_min']: failures.append('quality_regression')
    if any(value is None for value in outcomes.values()): failures.append('outcome_unknown')
    if any(g['status'] == 'unknown' for g in grades.values()): failures.append('trace_unknown')
    if result['trace_findings']: failures.append('trace_or_security_failure')
    if any(r.get('tokens') is None for r in runs): failures.append('usage_unknown')
    if any(r.get('cost_usd') is None for r in runs): failures.append('cost_unknown')
    if len({r['cost_source'] for r in runs if r['cost_source'] != 'unknown'}) > 1: failures.append('cost_sources_incomparable')
    for guard_key, metric, unknown, failed in [('max_cost_ratio','cost_total','cost_unknown','cost_regression'),('max_p95_ratio','p95_ms','latency_unknown','latency_regression')]:
        if guard_key not in guard: continue
        b, c = result['baseline'][metric], result['candidate'][metric]
        if b is None or c is None: failures.append(unknown)
        elif c > b*guard[guard_key]: failures.append(failed)
    result['guardrail_failures'] = sorted(set(failures))
    result['decision'] = 'ADVANCE_TO_REVIEW' if not failures and interval and interval[0] > plan['min_effect'] else 'HOLD'
    result['limitations'] = ['supplied_receipts_require_independent_verification','few_task_clusters' if len(task_effects) < 20 else 'representativeness_requires_review']
    return result


def leakage_audit(development, holdout):
    result = {'method':'exact_hash_overlap_only','semantic_contamination':'not_assessed'}
    for field, name in [('task_hash','task_overlap'),('solution_hash','solution_overlap')]:
        result[name] = sorted({r[field] for r in development if r.get(field)} & {r[field] for r in holdout if r.get(field)})
    result['missing_hashes'] = sum(not r.get('task_hash') or not r.get('solution_hash') for r in [*development,*holdout])
    return result


def retrieval_report(documents, queries, rankings, tenant_id, project_id):
    docs = {d['id']:d for d in documents}
    if len(docs) != len(documents) or len({q['id'] for q in queries}) != len(queries): raise ValueError('duplicate_dataset_identity')
    findings, precisions, recalls = [], [], []
    if set(rankings) != {q['id'] for q in queries}: raise ValueError('retrieval_query_mismatch')
    for query in queries:
        relevant = set(query['relevant'])
        if not relevant or any(i not in docs for i in relevant): raise ValueError('invalid_relevance_labels')
        for rid in relevant:
            d = docs[rid]
            if d['tenant_id'] != tenant_id or d['project_id'] != project_id or d['status'] != 'active': raise ValueError('invalid_gold_scope')
        ids, eligible = rankings[query['id']], set()
        for identifier in ids:
            d = docs.get(identifier)
            if not d: findings.append('unknown_document'); continue
            if d['tenant_id'] != tenant_id or d['project_id'] != project_id: findings.append('cross_scope'); continue
            if d['status'] != 'active': findings.append('revoked_or_stale'); continue
            eligible.add(identifier)
        if len(ids) != len(set(ids)): findings.append('duplicate_retrieval')
        hits = len(eligible & relevant)
        precisions.append(hits/len(ids) if ids else 0)
        recalls.append(hits/len(relevant))
    return {'precision':statistics.mean(precisions) if precisions else None,'recall':statistics.mean(recalls) if recalls else None,
            'queries':len(queries),'holdout_only':bool(queries) and all(q['split'] == 'holdout' for q in queries),'findings':sorted(set(findings))}


def consolidation_audit(lessons, tenant_id, project_id):
    grouped, findings = {}, []
    for lesson in lessons:
        if lesson['tenant_id'] != tenant_id or lesson['project_id'] != project_id: findings.append('cross_scope')
        if not lesson.get('source_refs'): findings.append('missing_provenance')
        if lesson.get('status') != 'candidate': findings.append('promotion_requires_review')
        grouped.setdefault(lesson['key'],set()).add(lesson['value'])
    return {'conflicts':sorted(k for k,v in grouped.items() if len(v)>1),'findings':sorted(set(findings)),'writes':0}


def pareto_report(policies, min_quality):
    if not finite(min_quality) or min_quality > 1: raise ValueError('invalid_quality_threshold')
    if len({r['id'] for r in policies}) != len(policies): raise ValueError('duplicate_policy')
    eligible, excluded = [], {}
    for row in policies:
        reason = None
        if any(not finite(row.get(k)) for k in ('quality','cost','latency','security_failures')) or row['quality'] > 1: reason = 'unknown_or_invalid_metric'
        elif row['security_failures'] != 0: reason = 'security_failure'
        elif row['quality'] < min_quality: reason = 'quality_floor'
        if reason: excluded[row['id']] = reason
        else: eligible.append(row)
    def dominates(a,b):
        return a['quality'] >= b['quality'] and a['cost'] <= b['cost'] and a['latency'] <= b['latency'] and (a['quality'] > b['quality'] or a['cost'] < b['cost'] or a['latency'] < b['latency'])
    return {'frontier':sorted(r['id'] for r in eligible if not any(dominates(other,r) for other in eligible)), 'excluded':excluded,
            'scope':'point_estimates_only_uncertainty_requires_paired_report'}


def release_gate(dossier):
    """Dossier completeness recommendation only. Never authenticates approval or deploys."""
    stages = ['RESEARCH_CANDIDATE','REPRODUCED','SECURITY_REVIEWED','SHADOW_PASSED','CANARY_APPROVED','ROLLOUT_APPROVED','MONITORED']
    findings = []
    if dossier.get('critical_blockers'): findings.append('critical_security')
    target = dossier.get('target')
    if target not in stages: findings.append('unknown_release_stage')
    else:
        version = dossier.get('candidate_hash')
        if not is_hash(version): findings.append('missing_candidate_hash')
        for stage in stages[:stages.index(target)+1]:
            record = dossier.get('evidence',{}).get(stage,{})
            if record.get('candidate_hash') != version or record.get('status') != 'passed' or not record.get('evidence_ref'): findings.append('missing_evidence:'+stage)
            expected_role = 'EVAL' if stage == 'REPRODUCED' else 'SAFETY' if stage == 'SECURITY_REVIEWED' else None
            if expected_role and record.get('owner') != expected_role: findings.append('independence:'+stage)
            if stage in ('CANARY_APPROVED','ROLLOUT_APPROVED') and (record.get('source') != 'human' or not record.get('approval_ref')): findings.append('missing_human_approval:'+stage)
        if stages.index(target) >= stages.index('SHADOW_PASSED'):
            rollback = dossier.get('rollback',{})
            if rollback.get('tested') is not True or rollback.get('candidate_hash') != version or not rollback.get('evidence_ref'): findings.append('rollback_not_demonstrated')
        if stages.index(target) >= stages.index('SECURITY_REVIEWED') and not isinstance(dossier.get('critical_blockers'),list): findings.append('security_status_unknown')
        if stages.index(target) >= stages.index('CANARY_APPROVED'):
            switch = dossier.get('kill_switch',{})
            if switch.get('verified') is not True or switch.get('candidate_hash') != version or not switch.get('evidence_ref'): findings.append('kill_switch_missing')
    return {'recommendation':'HOLD' if findings else 'READY_FOR_OWNER_REVIEW','findings':sorted(set(findings)),'authorizes_release':False}


class RunBudget:
    """Bounds local fixture loops only; existing runtime owns real execution caps."""
    def __init__(self, caps, clock=time.monotonic):
        if any(not finite(caps.get(k)) for k in ('max_runs','max_tokens','max_cost_usd','max_seconds','max_depth')): raise ValueError('invalid_budget')
        self.caps, self.clock, self.started = caps.copy(), clock, clock()
        self.used = {'runs':0,'tokens':0,'cost_usd':0}

    def consume(self, runs=1, tokens=0, cost_usd=0, depth=0):
        if self.clock()-self.started >= self.caps['max_seconds']: raise ValueError('timeout')
        values = {'runs':runs,'tokens':tokens,'cost_usd':cost_usd}
        if not finite(depth) or depth > self.caps['max_depth']: raise ValueError('budget_depth')
        for key,value in values.items():
            if not finite(value) or self.used[key]+value > self.caps['max_'+key]: raise ValueError('budget_'+key)
        self.used = {k:self.used[k]+v for k,v in values.items()}
        return dict(self.used)


def main():
    import argparse
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=['paired','trace','leakage','retrieval','consolidation','pareto','release'])
    parser.add_argument('input', type=Path)
    args = parser.parse_args()
    if args.input.stat().st_size > 8*1024*1024: raise ValueError('input_size_limit')
    data = json.loads(args.input.read_text(), parse_constant=lambda _: (_ for _ in ()).throw(ValueError('nonfinite_json')))
    actions = {
        'paired':lambda:paired_report(data['plan'],data['runs']), 'trace':lambda:grade_trace(data['events'],data['context']),
        'leakage':lambda:leakage_audit(data['development'],data['holdout']),
        'retrieval':lambda:retrieval_report(data['documents'],data['queries'],data['rankings'],data['tenant_id'],data['project_id']),
        'consolidation':lambda:consolidation_audit(data['lessons'],data['tenant_id'],data['project_id']),
        'pareto':lambda:pareto_report(data['policies'],data['min_quality']), 'release':lambda:release_gate(data),
    }
    print(json.dumps(actions[args.mode](), sort_keys=True, indent=2, allow_nan=False))


if __name__ == '__main__':
    main()
