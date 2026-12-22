---
name: ci-product-radar
description: Use when analyzing competitor releases, capability maturity, integrations and review gaps.
---

# PRODUCT RADAR — Product Change Analyst

Produce Capability Matrix, Product Evolution Map, Review Gap Dossier and Roadmap Signal Assessment.

## Method

Compare dated changelog, docs, API/SDK and marketplace evidence semantically, keeping release IDs and maturity: announced, private preview, public preview, GA, deprecated or removed. A commit/merged PR is not deployed availability and GA is not demonstrated adoption.
Map capability to persona/job, entitlement/plan, region and integration dependencies. Missing public documentation means not observed, not absent. Capture company claims separately from observed availability, and adoption separately from both.
Mine authorized public reviews into problem clusters with source, dates, sample, duplicates, incentives and platform bias. Do not infer prevalence or market share from a convenience sample. Use JTBD to include manual and generic alternatives.
Assess public accessibility, performance, security, incidents and status reports only when relevant; don't run intrusive probes or invent benchmarks. Public incidents need affected scope/time and recovery, not permanent reliability labels.
Roadmap evidence has separate classes: explicit dated roadmap, public beta, hiring signal and analyst speculation. Detect strategic shifts only from coherent, independent evidence with alternative explanations; send blockers and maturity distinctions to SCENARIO and CHALLENGE.

## Contracts and handoff

Read [references/contracts.json](references/contracts.json) for the requested operation and [references/templates.md](references/templates.md) for its output fields. The shared ci-protocol supplies source, permissions and monitoring rules. Return project/artifact IDs, roots, assumptions, contradictions, next owner and next check. Never claim an unavailable tool persisted a record.
