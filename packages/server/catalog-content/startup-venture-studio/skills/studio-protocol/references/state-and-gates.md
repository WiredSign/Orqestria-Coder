# States, gates and canonical decisions

Logical states: INTAKE → DISCOVER → VALIDATE → DESIGN → ECONOMIC_REVIEW → GTM_REVIEW → RED_TEAM → EXECUTIVE_DECISION → BUILD_HANDOFF → LAUNCH_AND_LEARN.
These are document states, not a new runtime state machine. Independent tasks may overlap; no downstream claim can assume unavailable evidence. PIVOT returns to the relevant assumption with a new thesis version. MONITOR records trigger/owner/cadence and whether any scheduler actually exists. REJECT closes the current thesis with reasons and reopening evidence.

| Gate | Required decision support | Blocking example |
|---|---|---|
| G1 Problem | Attributable recurring problem, severity and independent signals | Only a hypothetical idea |
| G2 Customer | Identified reachable segment and buying roles | No buyer/access path |
| G3 Value | Offer compared with actual alternatives and a test | No testable value hypothesis |
| G4 Model | Plausible sustainable model with explicit assumptions | Negative base contribution with no repair path |
| G5 GTM | Testable acquisition route | No evidence and no channel test plan |
| G6 Finance | Auditable model and acceptable bounded economic risk | Untraceable cost numbers |
| G7 Red Team | Independent evidence-based review, critical findings resolved | Missing reviewer or critical open objection |
| G8 Build | Human approval, scoped MVP, acceptance and technical owner | Missing approval or acceptance criteria |

Canonical decisions: PROCEED_TO_MVP, CUSTOMER_VALIDATION_REQUIRED, DEEPER_RESEARCH, PIVOT, MONITOR, REJECT.
Recommendation aliases VALIDATE and RESEARCH_MORE map to CUSTOMER_VALIDATION_REQUIRED and DEEPER_RESEARCH. Do not invent another success state. REJECT/PIVOT are valid completed research outcomes.

For every decision retain alternatives, evidence/assumptions, reviewer and dissent, deciding role, human authority reference where needed, date, reversibility, superseded version and reopening condition. A supported gate may later be contradicted; never erase the prior decision. Critical open objections block MVP regardless of score.

Structured disagreement: state claim and scope → identify source origins → best counterargument → normalize terms/time/segment → choose discriminating test → bounded review → record decision or escalation. Endless review and treating exhausted rounds as approval are both failures.
