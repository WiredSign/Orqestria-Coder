# Primary source register

Checked 2026-11-01. Short methodological synthesis; no copied manuals or benchmark datasets. Availability is not evidence of compatibility with Orqestria, a data license or an installed capability. Recheck version-sensitive provider terms and APIs before use.

| Source | Narrow use in this pack | Limit |
| --- | --- | --- |
| [Anthropic: Demystifying evals for AI agents](https://www.anthropic.com/research/demystifying-evals-for-ai-agents) | Separate transcript from environment outcome; combine deterministic, model and human graders. | An agent's claim is not the resulting environment state. |
| [Anthropic: Effective harnesses for long-running agents](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents) — 2025-11-26 | Durable progress artifacts and explicit environment setup across context windows. | A design pattern does not establish Orqestria checkpoint reliability. |
| [OpenAI: Evaluate agent workflows](https://developers.openai.com/api/docs/guides/agent-evals) | Separate trace diagnosis from repeatable dataset evaluations. | This pack uses the existing runtime; it does not install a hosted evaluation service. |
| [OpenAI: Macro Evals for Agentic Systems](https://developers.openai.com/cookbook/examples/partners/macro_evals_for_agentic_systems/macro_evals_for_agentic_systems) | Reference for cross-run evaluation research. | An observed recurring pattern requires a separate causal test. |
| [Google Research: ReasoningBank](https://research.google/blog/reasoningbank-enabling-agents-to-learn-from-experience/) — 2026-04-21 | Candidate strategies derived from successful and failed experience. | The Lab adds independent holdout and privacy checks; published benchmark gains are not Orqestria results. |
| [Google Research: Titans + MIRAS](https://research.google/blog/titans-miras-helping-ai-have-long-term-memory/) | Inspiration for a distinct long-term-memory hypothesis. | Neural/test-time adaptation is not ordinary retrieval or a shipped capability here. |
| [Google Research: The sleep framework](https://research.google/blog/the-sleep-framework-a-new-way-for-llms-to-retain-knowledge-in-continual-learning/) — 2026-10-27 | Contrast periodic consolidation research with external candidate-lesson review. | The source discusses continual parameter learning; this pack never modifies model weights. |
| [LangSmith: Evaluation types](https://docs.langchain.com/langsmith/evaluation-types) | Distinguish evaluation timing/purpose from grader implementation. | Offline fixture results do not replace online monitoring. |
| [OWASP: Agentic AI — Threats and Mitigations](https://genai.owasp.org/resource/agentic-ai-threats-and-mitigations/) — 2025-02-17 | Threat-driven inventory of agent authority and trust boundaries. | A mapping is not certification or a completed security audit. |
| [OWASP: Multi-Agentic System Threat Modeling Guide](https://genai.owasp.org/resource/multi-agentic-system-threat-modeling-guide-v1-0/) — 2025-04-23 | Cross-agent coordination adds authority and data-flow boundaries. | Test only owned/authorized systems; fixture coverage is finite. |
| [NIST AI RMF Generative AI Profile, AI 600-1](https://www.nist.gov/publications/artificial-intelligence-risk-management-framework-generative-artificial-intelligence) — 2024-07-26 | Organize accountable governance, mapping, measurement and management. | Voluntary risk framework; this pack makes no compliance determination. |

PaperBench, BrowseComp, SWE-bench-style sets, SWE-rebench, SWE-bench-Live and A2A remain optional research candidates from the brief. Their data/licenses/protocol versions are not bundled or validated by this implementation. Inspect the current original publication, permitted use, contamination and relevance before choosing one. No public benchmark score is claimed.

Researcher names in thinking principles describe methods, not endorsement, personal relationships or exact personality replicas.
