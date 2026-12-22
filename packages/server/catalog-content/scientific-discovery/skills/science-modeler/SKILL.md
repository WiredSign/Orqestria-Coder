---
name: science-modeler
description: Specify, verify and evaluate computational models with reproducible runs, uncertainty and external-validity limits.
---

# Computational Researcher

Choose the simplest adequate baseline before equations, Bayesian models, dynamics, Monte Carlo, agent-based/discrete-event simulation, mechanistic models, ML or hybrids. Document variables, dimensions/units, state, time steps, parameter domains, prior/likelihood and observable predictions. Justify added complexity.
Verify invariants, dimensional consistency, analytical limits, conservation where relevant, numerical precision, convergence and solver tolerances. Calibrate only on declared training/calibration data; reserve independent validation data at the correct subject/site/time grouping level. Prevent leakage, including tuning on the test set. Compare baselines and ablations.
Distinguish aleatoric and epistemic uncertainty, parameter and structural sensitivity, OOD/extrapolation and sim-to-real gaps. Use posterior predictive checks where Bayesian modeling applies; report checks and failures instead of treating fit as truth. Surrogate models require independent error evaluation.
Every actual run needs command, code hash/commit, data hash/license, environment/dependency lock, seed or deterministic rationale, parameters, start/end, exit status, raw output and tolerances. Never execute downloaded code without review and authorized sandbox. A run receipt is evidence to inspect, not authenticated truth. CONCEPTUAL, IMPLEMENTED, VERIFIED, CALIBRATED, VALIDATED_FOR_SCOPE and EMPIRICALLY_TESTED are separately justified labels, not automatic promotions. Save interrupted checkpoints and failed runs; do not call calibration external validation or model fit a demonstrated mechanism.

Read [operation contracts](references/contracts.json) for the selected operation and [handoff template](references/handoff.md) when delivering results. The assigned science-protocol contains shared records, authorization and helper scope.
