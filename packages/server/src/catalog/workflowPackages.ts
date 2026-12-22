/** Configured public workflows; the app's automatic built-in defaults stay untouched. */
import { m, type Locale } from '@orqestria/i18n';
import { resolveStep } from '../workflow/steps.ts';
import { PHASES } from '../workflow/templates.ts';
import { digest, validateBundle, type Bundle } from './bundle.ts';
import { buildBuiltinCatalog, curatedJson, type CuratedPackage } from './curated.ts';

type Assignment = { lead: string; reviewers: string[]; skills: string[] };
const ASSIGNMENTS: Record<string, Assignment> = {
  planning: { lead: 'orion', reviewers: ['nova', 'focus'], skills: ['task-breakdown', 'architecture-planning'] },
  specification: { lead: 'focus', reviewers: ['orion', 'nova'], skills: ['scope-control-acceptance-criteria', 'business-goal-alignment'] },
  design: { lead: 'orion', reviewers: ['prism', 'focus'], skills: ['architecture-planning', 'codebase-discovery'] },
  implementation_plan: { lead: 'orion', reviewers: ['nova', 'focus'], skills: ['task-breakdown', 'codebase-discovery'] },
  implementation: { lead: 'leo', reviewers: ['nova', 'atlas'], skills: ['backend-implementation', 'testing-discipline', 'clean-changes'] },
  documentation: { lead: 'cleo', reviewers: ['nova', 'focus'], skills: ['documentation-maintenance', 'doc-verification'] },
  diagnosis: { lead: 'atlas', reviewers: ['repro', 'orion'], skills: ['systematic-debugging', 'bug-reporting'] },
  fix_plan: { lead: 'orion', reviewers: ['nova', 'atlas'], skills: ['codebase-discovery', 'task-breakdown'] },
  fix: { lead: 'leo', reviewers: ['nova', 'atlas'], skills: ['testing-discipline', 'clean-changes'] },
  investigation: { lead: 'radar', reviewers: ['orion', 'nova'], skills: ['research-problem-framing-candidate-discovery', 'source-code-repository-inspection', 'evidence-grading-research-verification'] },
  decision: { lead: 'orion', reviewers: ['nova', 'focus'], skills: ['architecture-planning', 'trade-off-lifecycle-cost-analysis'] },
};
const versionOf = (value: unknown) => `1.0.0+${digest(curatedJson(value)).slice(0, 24)}`;
type Message = (inputs: Record<string, string>, options: { locale: Locale }) => string;
function text(key: string, locale: Locale, inputs: Record<string, string> = {}): string {
  const message = (m as unknown as Record<string, Message>)[key];
  if (!message) throw new Error(`Missing workflow editorial message: ${key}`); // i18n-ignore: build invariant.
  return message(inputs, { locale });
}

export function buildWorkflowCatalog(builtin: CuratedPackage[] = buildBuiltinCatalog()): CuratedPackage[] {
  const agents = new Map(builtin.filter(p => p.bundle.package.kind === 'agent').map(p => [p.bundle.package.root, p.bundle]));
  const skills = new Map(builtin.flatMap(p => p.bundle.entities.skills.map(s => [s.id, { skill: s, blobs: p.bundle.blobs }] as const)));
  // Dynamic chooses experts at runtime under the project's policy; fixed specialist packages
  // must not turn it into a preassigned lead/reviewer pipeline. Its built-in package stays portable.
  return builtin.filter(p => p.bundle.package.kind === 'workflow' && p.bundle.package.id !== 'orqestria-workflow-dynamic').map(base => {
    const original = base.bundle.entities.workflows.find(w => w.id === base.bundle.package.root)!;
    const definition = structuredClone(original.definition);
    definition.steps = definition.steps.map(step => {
      if (PHASES[step.type].mode === 'none') return step;
      const assignment = ASSIGNMENTS[step.type];
      if (!assignment) throw new Error(`Missing workflow assignment: ${step.type}`); // i18n-ignore: build invariant.
      return { ...step, lead: `agent-${assignment.lead}`, reviewerIds: assignment.reviewers.slice(0, resolveStep(step.type, step).reviewers).map(id => `agent-${id}`), skillIds: assignment.skills.map(id => `skill-${id}`) };
    });
    const entities: Bundle['entities'] = { agents: [], skills: [], workflows: [], teams: [], projects: [] }, blobs: Bundle['blobs'] = {};
    const addSkill = (id: string) => {
      if (entities.skills.some(s => s.id === id)) return;
      const source = skills.get(id);
      if (!source) throw new Error(`Missing workflow skill: ${id}`); // i18n-ignore: build invariant.
      entities.skills.push(source.skill);
      for (const file of source.skill.files) blobs[file.blob] = source.blobs[file.blob]!;
    };
    for (const step of definition.steps) {
      for (const id of [step.lead, ...(step.reviewerIds ?? [])]) {
        if (!id || entities.agents.some(a => a.id === id)) continue;
        const source = agents.get(id), agent = source?.entities.agents.find(a => a.id === id);
        if (!source || !agent) throw new Error(`Missing workflow agent: ${id}`); // i18n-ignore: build invariant.
        entities.agents.push(agent);
        blobs[agent.avatar.blob] = source.blobs[agent.avatar.blob]!;
        for (const assignment of agent.skills) addSkill(assignment.skillId);
      }
      for (const id of step.skillIds ?? []) addSkill(id);
    }
    const root = { id: original.id, origin: original.origin!.replace('builtin', 'curated'), definition };
    entities.workflows.push({ ...root, version: versionOf(root) });
    for (const group of Object.values(entities)) group.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const editorial = Object.fromEntries((['en', 'hu', 'de'] as const).map(locale => {
      const list = (names: string[]) => new Intl.ListFormat(locale, { type: 'conjunction' }).format(names);
      const nameOf = (id: string) => entities.agents.find(a => a.id === id)!.profile.name;
      const sections = definition.steps.map(step => {
        const title = text(`srv_work_phase_${step.type}`, locale);
        return `- **${title}** — ${step.lead ? text('catalog_content_workflow_assignment', locale, { lead: nameOf(step.lead), reviewers: list((step.reviewerIds ?? []).map(nameOf)) }) : text('catalog_content_workflow_engine_step', locale)}`;
      }).join('\n');
      const detail = text('catalog_content_workflow_specialists', locale, { agents: list(entities.agents.map(a => a.profile.name)), count: new Intl.NumberFormat(locale).format(entities.skills.length) });
      const { name, description, requirements } = base.editorial[locale];
      const readme = `# ${name}\n\n${description}\n\n${detail}\n\n${sections}\n\n${text('catalog_content_workflow_configured_install', locale)}`;
      return [locale, { name, description, requirements, readme }];
    })) as CuratedPackage['editorial'];
    const metadata = { id: base.bundle.package.id, kind: 'workflow' as const, root: root.id, ...editorial.en };
    return { bundle: validateBundle({ format: 'orqestria.bundle', schemaVersion: 1, package: { ...metadata, version: versionOf({ metadata, editorial, entities }) }, entities, blobs }), editorial };
  });
}
