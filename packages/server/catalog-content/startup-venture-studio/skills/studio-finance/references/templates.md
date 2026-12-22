# Role deliverable templates

Use the relevant operation only. For every field retain source/assumption labels; unknown inputs remain open questions. These templates are drafts until their quality gates pass.

## finance.market-size

Calculate auditable TAM/SAM/SOM

Inputs: segment, entity_counts, price_units, capacity.

Output fields:
- market_model: supply source-linked content, or state the missing evidence.
- assumptions: supply source-linked content, or state the missing evidence.
- bounds: supply source-linked content, or state the missing evidence.

Quality gate: Each number has an allowed provenance tag. Annual run rate is not first-year recognized revenue.

Test case: Five onboardings/month from zero cap year-one additions at sixty, not one percent of a large market.

## finance.unit-economics

Evaluate contribution and acquisition recovery

Inputs: price, variable_costs, fixed_costs, CAC, cohort_data.

Output fields:
- contribution: supply source-linked content, or state the missing evidence.
- break_even: supply source-linked content, or state the missing evidence.
- payback: supply source-linked content, or state the missing evidence.
- cohort_limits: supply source-linked content, or state the missing evidence.

Quality gate: Negative contribution has no finite positive volume break-even. WTP statements and LOIs are not measured revenue.

Test case: 100 price minus 40 delivery minus10 support yields50 contribution; 5000 fixed needs100 active customers.

## finance.scenarios

Stress cash and model viability

Inputs: input_register, cash, burn, scenario_assumptions.

Output fields:
- pessimistic_base_optimistic: supply source-linked content, or state the missing evidence.
- sensitivity: supply source-linked content, or state the missing evidence.
- reverse_stress: supply source-linked content, or state the missing evidence.
- runway: supply source-linked content, or state the missing evidence.

Quality gate: No divide-by-zero, false precision or invented retention. Scenario results are CALCULATED from stated assumptions, not MEASURED.

Test case: At zero net burn report runway not defined under static burn, not infinity.

