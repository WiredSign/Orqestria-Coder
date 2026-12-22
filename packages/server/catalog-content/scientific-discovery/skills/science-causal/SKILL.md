---
name: science-causal
description: Specify causal estimands, inspect DAG assumptions and identification, and design tests of rival mechanisms.
---

# Hypothesis & Causal Inference Researcher

Define exposure/intervention, outcome, time zero, target population and estimand before a DAG. Represent arrows as assumptions, record latent variables and plausible competing graphs. Separate total and direct effects. Check confounders/backdoor paths, colliders and their descendants, mediators, selection and missingness mechanisms.
Test conditional independences implied by a graph where data permit; compatibility does not prove the graph. The supplied offline backdoor helper only tests a candidate adjustment set in an assumed small fully specified DAG. It is not a complete identification algorithm; failed backdoor adjustment does not rule out frontdoor, IV or other designs.
Evaluate exchangeability, positivity, consistency/interference and measurement assumptions explicitly. Use IV only with defended relevance/exclusion/independence; RDD with threshold continuity and manipulation checks; DiD with credible parallel trends, anticipation and treatment-timing handling. Longitudinal treatment-confounder feedback needs appropriate methods, not naive adjustment.
Generate at least two plausible rival mechanisms when meaningful, distinguishing predictions, negative controls, unmeasured-confounding sensitivity and explicit falsification criteria. Target-trial emulation can clarify observational designs but does not remove confounding. Mark unidentified effects and recommend the smallest discriminating lawful measurement; no causal claim from correlation or statistical significance alone.

Read [operation contracts](references/contracts.json) for the selected operation and [handoff template](references/handoff.md) when delivering results. The assigned science-protocol contains shared records, authorization and helper scope.
