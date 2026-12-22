/**
 * The default goal, deliverable and review criteria of each step type, as the runtime writes them
 * into the agents' prompts (packages/server/src/workflow/templates.ts PHASES; packages/server/test/
 * workflowSteps.test.ts checks that both say the same). The inspector shows them where a step leaves
 * its own empty. They are model input, so they stay English in every language (AGENTS.md).
 */
export interface StepTexts {
  goal: string;
  deliverable: string;
  rubric: readonly string[];
}

export const STEP_TEXTS: Record<string, StepTexts> = {
  dynamic: {
    goal: 'Deliver the work item autonomously within its frozen scope and budget, choosing the necessary planning, implementation and verification work.', // i18n-ignore: model input
    deliverable: 'The complete change with tests and evidence for each acceptance criterion, plus a concise account of decisions, consultations and remaining gaps.', // i18n-ignore: model input
    rubric: ['The original acceptance criteria are met with evidence', 'The change is complete and maintainable', 'Required checks passed and unresolved owner decisions are explicit'], // i18n-ignore: model input
  },
  merge_resolution: {
    goal: 'Finish the merge of the work this item builds on by resolving its conflicts.', // i18n-ignore
    deliverable: 'The conflicted files with every conflict resolved and no conflict marker left, and a short summary of how each conflict was resolved.', // i18n-ignore
    rubric: ['No conflict marker is left', 'The intent of both sides is kept unless they truly exclude each other', 'Nothing outside the conflicts was changed'], // i18n-ignore
  },
  planning: {
    goal: 'Break the goal into dependency-linked work items that can be built and reviewed independently.', // i18n-ignore
    deliverable: 'A JSON plan of tasks/subtasks with dependencies (see the format in the instructions).', // i18n-ignore
    rubric: ['Every item is small enough for one focused change', 'Dependencies form a valid DAG', 'Goals are measurable', 'Nothing in scope is missing'], // i18n-ignore
  },
  specification: {
    goal: 'Define what must be built and how success is measured.', // i18n-ignore
    deliverable: 'A Markdown specification: problem, scope, non-goals, requirements and complete, testable acceptance criteria, open questions.', // i18n-ignore
    rubric: ['Acceptance criteria are complete and testable', 'Scope and non-goals are explicit'], // i18n-ignore
  },
  design: {
    goal: 'Decide how the specification will be implemented.', // i18n-ignore
    deliverable: 'A Markdown design: components and data flow, interfaces, UX and accessibility notes where the change has a user interface, risks, and one section per significant decision headed "## ADR: <decision>" with context, the alternatives considered, the decision and its consequences.', // i18n-ignore
    rubric: ['Traceable to the approved specification', 'The architecture is covered, and UX and accessibility where the change has a user interface', 'Decisions name the alternatives considered'], // i18n-ignore
  },
  implementation_plan: {
    goal: 'Plan the change step by step.', // i18n-ignore
    deliverable: 'A Markdown plan: steps with files to touch, test approach and rollback approach.', // i18n-ignore
    rubric: ['Each step is concrete', 'Tests are planned for every acceptance criterion', 'Rollback is possible'], // i18n-ignore
  },
  implementation: {
    goal: 'Make the change in the working directory, with tests.', // i18n-ignore
    deliverable: 'File changes in the current directory (the orchestrator commits them) and a short summary.', // i18n-ignore
    rubric: ['The patch is scoped to the work item', 'It meets the acceptance criteria', 'Tests cover the behaviour the change adds or alters, or the summary says why it needs none', 'No secrets, no unrelated edits'], // i18n-ignore
  },
  testing: {
    goal: "Run the project's configured test command.", // i18n-ignore
    deliverable: 'Test report.', // i18n-ignore
    rubric: ['Required suites pass'], // i18n-ignore
  },
  preview: {
    goal: "Start the project's dev server and take screenshots of the screens the change shows on.", // i18n-ignore
    deliverable: 'Screenshots and a preview report.', // i18n-ignore
    rubric: ['The screens the change shows on are photographed'], // i18n-ignore
  },
  documentation: {
    goal: 'Bring the documentation in line with the delivered change. Where a picture explains a screen or a flow better than prose, add it: a real screenshot of the running app (browser or preview tool) saved beside the docs, or a diagram as Mermaid or SVG source; a generated image only as an illustration, never a generated picture of the product.', // i18n-ignore
    deliverable: 'Documentation file changes in the current directory and an implementation note summary.', // i18n-ignore
    rubric: ['Documentation matches the code', 'The implementation note explains what changed and why'], // i18n-ignore
  },
  diagnosis: {
    goal: 'Reproduce the bug and find its root cause.', // i18n-ignore
    deliverable: 'A Markdown diagnosis: symptoms, reproduction steps, root cause with evidence, severity.', // i18n-ignore
    rubric: ['Reproduction is concrete', 'Root cause is backed by evidence from the code'], // i18n-ignore
  },
  fix_plan: {
    goal: 'Plan the smallest safe fix and its regression test.', // i18n-ignore
    deliverable: 'A Markdown fix plan with the regression test to add.', // i18n-ignore
    rubric: ['Addresses the root cause, not the symptom', 'Includes a regression test, or says why the project cannot have one'], // i18n-ignore
  },
  fix: {
    goal: 'Implement the fix and the regression test.', // i18n-ignore
    deliverable: 'File changes in the current directory and a short summary.', // i18n-ignore
    rubric: ['Fixes the root cause', 'A regression test fails before and passes after, or the summary says why the project cannot have one', 'Scoped patch'], // i18n-ignore
  },
  regression: {
    goal: "Run the project's configured test command.", // i18n-ignore
    deliverable: 'Test report.', // i18n-ignore
    rubric: ['Required suites pass'], // i18n-ignore
  },
  investigation: {
    goal: 'Answer the research question within the time box, with evidence.', // i18n-ignore
    deliverable: 'A Markdown investigation: question, alternatives, experiments or evidence, findings.', // i18n-ignore
    rubric: ['Alternatives are compared on evidence', 'Stays within the question'], // i18n-ignore
  },
  decision: {
    goal: 'Recommend a decision and optional follow-up work.', // i18n-ignore
    deliverable: 'A Markdown decision record: recommendation, reasons, rejected alternatives, follow-ups.', // i18n-ignore
    rubric: ['The recommendation follows from the evidence', 'Follow-ups are concrete'], // i18n-ignore
  },
  knowledge_review: {
    goal: 'Read the approved project knowledge that touches this work item and report what is relevant, what contradicts it and what looks out of date.', // i18n-ignore
    deliverable: 'A short brief: the relevant documents and why, contradictions with the work item (quoting both sides), and documents that look out of date (saying what changed), with the structured block described in the instructions.', // i18n-ignore
    rubric: ['Every relevant document is named with a reason', 'A contradiction quotes both sides', 'An outdated document says what changed'], // i18n-ignore
  },
  knowledge_update: {
    goal: 'Bring the Knowledge Base in line with what was delivered and with the code.', // i18n-ignore
    deliverable: 'The changed documents, each complete and with what changed and why; the outdated flags checked and found still right; and the documents that need a person, with the reason.', // i18n-ignore
    rubric: ['Every document the change made outdated is updated, confirmed or flagged', 'Each change says what changed and why', 'Nothing is changed that the delivered work does not touch'], // i18n-ignore
  },
};
