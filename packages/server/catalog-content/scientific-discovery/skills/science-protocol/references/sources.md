# Authoritative methodology and access — checked 2026-11-01

- [PRISMA 2020](https://www.prisma-statement.org/prisma-2020): reporting checklist/flow; record actual search and screening. Not a universal design-quality instrument.
- [EQUATOR / CONSORT 2025](https://equator-network.org/reporting-guidelines/consort/): randomized trial reporting. EQUATOR explicitly distinguishes reporting from design and quality appraisal. Route STROBE/SPIRIT/ARRIVE/TRIPOD+AI only by appropriate study/purpose; verify current version at use.
- [Cochrane Handbook](https://www.cochrane.org/handbook): health-evidence synthesis; apply only in scope, not automatically to mathematical/software studies.
- [COS preregistration](https://www.cos.io/initiatives/prereg): distinguish planned and unplanned analyses, disclose prior data access and amendments. Registered Reports may be useful; registration/publication are separate approved external actions.
- [FAIR original](https://www.nature.com/articles/sdata201618), [PMC mirror](https://pmc.ncbi.nlm.nih.gov/articles/PMC4792175/): persistent identifiers, metadata, interoperability, reuse/access conditions. FAIR does not mean unrestricted sensitive data. Publisher page was inaccessible during checking; never bypass access controls.
- [National Academies](https://www.nationalacademies.org/projects/DBASSE-BBCSS-17-03/publication/25303): distinguish same-data computational reproducibility from independent new-data replication.
- [NIH rigor guidance](https://grants.nih.gov/policy-and-compliance/policy-topics/reproducibility/guidance): assess scientific premise, design, relevant variables and resource authentication within its funding/domain scope.
- [Pearl causal inference](https://escholarship.org/uc/item/5wk4j60p): reference supplied by the user; this endpoint presented a verification page, so content was not treated as inspected. Seek an authorized author/PMC alternative. DAG assumptions are not causal truth.
- [Crossref metadata](https://www.crossref.org/documentation/retrieve-metadata): verify identity and update/retraction relationships; metadata coverage is incomplete and absence of a notice is not proof of currency. Respect current API access/rate rules.
- [NIST StRD](https://www.nist.gov/itl/sed/products-services/statistical-reference-data-sets-strd): certified numerical reference outputs support implementation verification, not empirical mechanism validation.

## Useful additions

Use target-trial specification to clarify observational intervention questions while retaining confounding/positivity limits. Use negative controls and rival graphs; multiverse/sensitivity analysis to expose dependence on defensible analytic choices; equivalence tests only with prespecified margins; posterior predictive checks for applicable Bayesian models; grouped/time-separated validation and data-lineage audits to prevent leakage; dimensional analysis and numerical convergence to verify computation. Each is optional and question-dependent, with assumptions, counterexamples and a decision impact.

## Source protocol

PubMed/PMC, Europe PMC, Crossref, OpenAlex, Semantic Scholar, arXiv and publishers are potential sources, not preconfigured accounts. Record ACCESSIBLE, ABSTRACT_ONLY, MANUAL_REVIEW, RESTRICTED or UNAVAILABLE; query/time, license and retrieved content extent. Check publisher/version and correction status. Do not assume API or bulk download rights. Stop on authentication, rate or budget boundaries; no paid access or connector creation without approval.

## Verified alternatives and extensions

The [PMC version of Pearl's paper](https://pmc.ncbi.nlm.nih.gov/articles/PMC2836213/) was accessible: the conditional nature of identification is central; graph assumptions require substantive justification. The original FAIR page and its PMC mirror were blocked in this retrieval, so use the accessible [GO FAIR Foundation principles](https://www.gofair.foundation/fair-principles), which explicitly allow authentication/authorization. [Stan's predictive-check guidance](https://mc-stan.org/docs/stan-users-guide/posterior-predictive-checks.html) distinguishes model checking from simply fitting observed data. The [target-trial framework paper](https://pubmed.ncbi.nlm.nih.gov/39961105/) was inspected at abstract/metadata level only; do not claim full-method appraisal from that access.
