"""Offline record checks and Decimal arithmetic. No network or persistence.
Results concern supplied data only, never evidence authenticity or real authorization.
Machine-readable codes are operational diagnostics, not application UI messages.
"""
import json
import sys
from decimal import Decimal, InvalidOperation, ROUND_CEILING

WEIGHTS = dict(problem=15, payment=15, reach=10, differentiation=10, mvp=10, gtm=10, unit_economics=15, growth=10, risk=5)
DECISIONS = {"PROCEED_TO_MVP","CUSTOMER_VALIDATION_REQUIRED","DEEPER_RESEARCH","PIVOT","MONITOR","REJECT"}
STATUSES = {"UNTESTED","IN_RESEARCH","PARTIALLY_SUPPORTED","SUPPORTED","CONTRADICTED","INVALIDATED"}
KINDS = {"HYPOTHESIS","EXTERNAL_SIGNAL","INTERVIEW","OBSERVED_BEHAVIOR","PAYMENT"}
TAGS = {"MEASURED","EXTERNAL_VERIFIED","CALCULATED","ESTIMATED","ASSUMED"}

def check(state):
    if not isinstance(state, dict):
        raise ValueError("invalid_state")
    errors, origins = [], set()
    project = state.get("project_id")
    owners = state.get("business_owners", [])
    if not project:
        errors.append("project_id_required")
    if len(owners) != 1 or not isinstance(owners[0], dict) or owners[0].get("role") != "VENTURE" or not owners[0].get("id"):
        errors.append("one_business_owner")
    decision = state.get("decision")
    if decision not in DECISIONS:
        errors.append("invalid_decision")
    evidence = state.get("evidence", [])
    evidence_by_id = {}
    for e in evidence:
        if not isinstance(e, dict):
            errors.append("invalid_evidence")
            continue
        if e.get("project_id") != project:
            errors.append("cross_project_record")
        required = ["id","claim","origin_id","source","date","access","method","sample","owner"]
        if any(not e.get(k) for k in required) or "counterevidence" not in e:
            errors.append("evidence_incomplete")
        if e.get("kind") not in KINDS or e.get("status") not in STATUSES:
            errors.append("invalid_evidence_classification")
        if e.get("id") in evidence_by_id:
            errors.append("duplicate_evidence_id")
        evidence_by_id[e.get("id")] = e
        synthetic = e.get("synthetic") is True or e.get("method") == "synthetic"
        if synthetic and e.get("status") == "SUPPORTED" and e.get("kind") != "HYPOTHESIS":
            errors.append("synthetic_not_live_evidence")
        if e.get("origin_id") and not synthetic and e.get("kind") != "HYPOTHESIS" and e.get("status") in {"SUPPORTED","PARTIALLY_SUPPORTED"}:
            origins.add(e["origin_id"])
    for x in state.get("experiments", []):
        if x.get("project_id") != project:
            errors.append("cross_project_record")
        if x.get("status") == "PREPARED" and x.get("actual_results") not in (None, {}, []):
            errors.append("planned_experiment_has_results")
        if x.get("status") in {"RUNNING","COMPLETED"} and not x.get("approval_id"):
            errors.append("experiment_approval_missing")
        if x.get("status") == "COMPLETED" and not x.get("result_evidence_ids"):
            errors.append("experiment_result_evidence_missing")
        for ref in x.get("result_evidence_ids", []):
            if ref not in evidence_by_id or evidence_by_id[ref].get("synthetic"):
                errors.append("invalid_result_evidence")
        if x.get("criteria_version") != x.get("preregistered_version") and not x.get("amendment_record"):
            errors.append("unrecorded_criteria_change")
    for action in state.get("external_actions", []):
        if not action.get("approval_id"):
            errors.append("external_action_unapproved")
    review = state.get("review", {})
    rounds, maximum = review.get("rounds", 0), review.get("max_rounds", 2)
    if type(rounds) is not int or type(maximum) is not int or rounds < 0 or maximum < 1:
        errors.append("invalid_review_bound")
        escalate = True
    else:
        escalate = rounds >= maximum and not review.get("resolved", False)
    handoff = state.get("handoff")
    if handoff:
        if handoff.get("project_id") != project:
            errors.append("cross_project_record")
        if len(owners) != 1 or handoff.get("business_owner") != owners[0].get("id"):
            errors.append("handoff_business_owner_changed")
        if not all(handoff.get(k) for k in ["technical_owner","acceptance","approval_id","prd_version","scope","out_of_scope"]):
            errors.append("handoff_incomplete")
    if decision == "PROCEED_TO_MVP":
        gates = state.get("gates", {})
        for gate in ["G1","G2","G3","G4","G5","G6","G7","G8"]:
            record = gates.get(gate, {})
            if record.get("status") != "SUPPORTED" or not record.get("evidence_ids"):
                errors.append("gate_" + gate + "_incomplete")
            for ref in record.get("evidence_ids", []):
                e = evidence_by_id.get(ref)
                if not e or e.get("status") != "SUPPORTED" or e.get("synthetic") or e.get("kind") == "HYPOTHESIS":
                    errors.append("gate_" + gate + "_unsupported_evidence")
        if len(origins) < 2:
            errors.append("independent_problem_evidence_missing")
        if not review.get("independent") or not review.get("reviewer_id") or review.get("reviewer_id") in review.get("author_ids", []):
            errors.append("independent_review_missing")
        if state.get("critical_open"):
            errors.append("critical_review_open")
        if state.get("human_approved") is not True or not state.get("approval_id"):
            errors.append("human_approval_required")
        if not handoff:
            errors.append("handoff_required")
        if escalate:
            errors.append("review_limit_reached")
    return dict(valid=not errors, errors=sorted(set(errors)), independent_origins=len(origins),
                escalate=escalate, authority="supplied_records_only", grants=[])

def numeric(record, allow_negative=False):
    if not isinstance(record, dict) or record.get("tag") not in TAGS or not all(record.get(k) for k in ["source","unit","date"]):
        raise ValueError("number_provenance_required")
    value = record.get("value")
    if value is None or isinstance(value, bool):
        raise ValueError("invalid_number")
    try:
        result = Decimal(str(value))
    except InvalidOperation:
        raise ValueError("invalid_number")
    if not result.is_finite() or (result < 0 and not allow_negative):
        raise ValueError("invalid_number")
    return result

def decimal_text(value):
    return None if value is None else format(value.normalize(), "f")

def finance(inputs):
    n = {k:numeric(v, allow_negative=(k == "net_burn")) for k,v in inputs.items()}
    if not all(k in n for k in ["price","variable","fixed"]):
        raise ValueError("finance_inputs_missing")
    currency = inputs["price"]["unit"].split("/")[0]
    if len(currency) != 3 or not currency.isascii() or not currency.isupper() or not currency.isalpha():
        raise ValueError("invalid_currency")
    dimensions = dict(price="/customer/month", variable="/customer/month", fixed="/month", cac="/customer", cash="", net_burn="/month")
    if any(k not in dimensions or v["unit"] != currency + dimensions[k] for k,v in inputs.items()):
        raise ValueError("incompatible_units_monthly_inputs_required")
    contribution = n["price"] - n["variable"]
    return dict(
        contribution=decimal_text(contribution),
        break_even_customers=decimal_text((n["fixed"]/contribution).to_integral_value(rounding=ROUND_CEILING)) if contribution > 0 else None,
        payback_months=decimal_text(n["cac"]/contribution) if contribution > 0 and "cac" in n else None,
        runway_months=decimal_text(n["cash"]/n["net_burn"]) if "cash" in n and n.get("net_burn",Decimal(0)) > 0 else None,
        tag="CALCULATED", inputs=inputs,
        formulas=dict(contribution="price-variable",break_even_customers="ceil(fixed/positive_contribution)",payback_months="cac/positive_contribution",runway_months="cash/positive_net_burn"),
        limitations=["compatible_currency_period_and_customer_units_required","static_runway_only","no_retention_or_LTV_inferred","input_truth_not_verified"])

def score(values):
    if not isinstance(values, dict) or any(k not in WEIGHTS for k in values):
        raise ValueError("invalid_score_fields")
    fields, points, assessed = {}, 0, 0
    for k,weight in WEIGHTS.items():
        value = values.get(k)
        if value is None or value == "NOT_ASSESSED":
            fields[k] = "NOT_ASSESSED"
            continue
        if type(value) not in (int,float) or not Decimal(str(value)).is_finite() or not 0 <= value <= weight:
            raise ValueError("invalid_score")
        fields[k] = value
        points += value
        assessed += weight
    return dict(fields=fields,assessed_points=points,assessed_max=assessed,coverage_percent=assessed,
                total=points if assessed == 100 else None)

if __name__ == "__main__":
    try:
        request = json.load(sys.stdin)
        functions = dict(check=check,finance=finance,score=score)
        action = request.get("action")
        if action not in functions:
            raise ValueError("invalid_action")
        print(json.dumps(functions[action](request["input"]),ensure_ascii=False,allow_nan=False))
    except (ValueError,KeyError,TypeError,AttributeError,IndexError,ArithmeticError):
        print(json.dumps(dict(error="invalid_request_or_inputs")))
        sys.exit(1)
