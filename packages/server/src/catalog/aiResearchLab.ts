import { presentTeamCatalog } from './teamIdentity.ts';
/** Portable Lab content; building never activates agents or starts an experiment. */
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { m, type Locale } from '@orqestria/i18n';
import { digest, validateBundle, type Bundle } from './bundle.ts';
import { curatedJson, type CuratedPackage } from './curated.ts';
import { builtinSkillFiles, builtinSkillAssignedOnly } from './builtins.ts';

const content = new URL('../../catalog-content/ai-research-lab/', import.meta.url);
const version = '1.0.0';
const locales = ['en', 'hu', 'de'] as const;
const reused = {
  director: ['evidence-grading-research-verification'],
  runtime: ['llm-eval-observability', 'empirical-micro-benchmark-prototyping'],
  memory: ['agent-memory-retrieval'],
  eval: ['llm-eval-observability', 'evidence-grading-research-verification'],
  routing: ['llm-provider-adapters', 'llm-token-cache-accounting'],
  safety: ['mcp-tool-security-contracts'],
} as const;
type Role = keyof typeof reused;
type Profile = Bundle['entities']['agents'][number]['profile'];
type SourceProfile = Omit<Profile, 'role'> & { key: Role; roleKey: string };
const text = (key: string, locale: Locale) =>
  (m as unknown as Record<string, (inputs: {}, options: { locale: Locale }) => string>)[key]!({}, { locale });

function resourcePaths(root: URL, prefix = ''): string[] {
  return readdirSync(new URL(prefix, root)).sort().flatMap(name => {
    if (name === '__pycache__' || name.endsWith('.pyc') || name === '.DS_Store') return [];
    const path = prefix + name;
    const stat = lstatSync(new URL(path, root));
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) throw new Error('lab_unsafe_resource'); // i18n-ignore: build diagnostic.
    return stat.isDirectory() ? resourcePaths(root, path + '/') : [path];
  });
}

export function buildAiResearchLabCatalog(): CuratedPackage[] {
  const profiles = JSON.parse(readFileSync(new URL('profiles.json', content), 'utf8')) as SourceProfile[];
  const blobs: Record<string, string> = {};
  const blob = (bytes: Buffer) => { const hash = digest(bytes); blobs[hash] = bytes.toString('base64'); return hash; };
  const skills: Bundle['entities']['skills'] = ['protocol', ...profiles.map(p => p.key)].map(key => {
    const name = 'lab-' + key, root = new URL('skills/' + name + '/', content);
    return { id: 'skill-' + name, origin: 'orqestria-' + name, version, name,
      files: resourcePaths(root).map(path => ({ path, blob: blob(readFileSync(new URL(path, root))), executable: false })) };
  });
  for (const name of [...new Set(Object.values(reused).flat())].sort()) {
    const source = builtinSkillFiles(name);
    Object.assign(blobs, source.blobs);
    const entity = { id: 'skill-' + name, origin: 'orqestria-builtin-skill-' + name, name, files: source.files,
      ...(builtinSkillAssignedOnly(name) ? { agentScope: 'assigned' as const } : {}) };
    skills.push({ ...entity, version: '1.0.0+' + digest(curatedJson(entity)).slice(0, 24) });
  }
  // Existing product artwork, not fabricated individual portraits.
  const avatar = { blob: blob(readFileSync(new URL('../../../ui/assets/brand/icon-512.png', import.meta.url))), mediaType: 'image/png' as const };
  const agents = profiles.map(({ key, roleKey, ...source }) => ({
    id: 'agent-lab-' + key, origin: 'orqestria-lab-' + key, version,
    profile: { ...source, role: text(roleKey, 'en') }, avatar,
    skills: [
      { skillId: 'skill-lab-protocol', mode: 'mandatory' as const },
      { skillId: 'skill-lab-' + key, mode: 'mandatory' as const },
      ...reused[key].map(name => ({ skillId: 'skill-' + name, mode: 'dynamic' as const })),
    ],
  }));
  const team = { id: 'team-ai-research-lab', origin: 'orqestria-ai-research-engineering-lab', version,
    name: text('lab_name', 'en'), description: text('lab_description', 'en'), agentIds: agents.map(a => a.id) };
  const editorial = Object.fromEntries(locales.map(locale => [locale, {
    name: text('lab_name', locale), description: text('lab_description', locale),
    readme: '# ' + text('lab_name', locale) + '\n\n' + text('lab_description', locale) + '\n\n'
      + profiles.map(p => '**' + p.name + '** — ' + text(p.roleKey, locale)).join('\n\n') + '\n\n' + text('lab_readme', locale),
    requirements: [text('lab_requirements', locale)],
  }])) as CuratedPackage['editorial'];
  const workflow: Bundle['entities']['workflows'][number] = {
    id: 'workflow-lab-research', origin: 'orqestria-lab-research', version,
    definition: { name: text('lab_workflow_name', 'en'), description: text('lab_workflow_description', 'en'), defaultFor: [], budget: 24,
      steps: [
        { type: 'investigation', lead: 'agent-lab-director', reviewerIds: ['agent-lab-eval'], reviewerCount: 1,
          skillIds: ['skill-lab-protocol', 'skill-lab-director'], gate: true, revisionRounds: 2,
          goal: 'Audit existing capabilities and frame one falsifiable agent-engineering hypothesis.', // i18n-ignore: workflow model input.
          deliverable: 'Research RFC, frozen baseline/dataset/grader/environment versions, budgets, stop and rollback, plus dependency-linked specialist tasks.', // i18n-ignore: workflow model input.
          instructions: 'Use one LAB project with LAB DIRECTOR as its only project owner. Inspect existing code, tests, runtime evidence, memory, routing and permissions. RUNTIME, MEMORY and ROUTING contribute only where relevant. EVAL reviews preregistration before outcomes. This is a read-only phase: prepare separately authorized sandbox execution tasks through the existing Board; never invent a pilot result.' }, // i18n-ignore: workflow model input.
        { type: 'diagnosis', lead: 'agent-lab-eval', reviewerIds: ['agent-lab-director'], reviewerCount: 1,
          skillIds: ['skill-lab-protocol', 'skill-lab-eval'], gate: true, revisionRounds: 2,
          goal: 'Independently evaluate actual experiment evidence and identify validity threats.', // i18n-ignore: workflow model input.
          deliverable: 'Paired Evaluation Package, uncertainty, contamination and regression matrix, raw run/trace links and explicit unmeasured dimensions.', // i18n-ignore: workflow model input.
          instructions: 'Research evidence diagnosis, not a code-fixing phase. Require complete same-version paired trials and environment end-state evidence. Missing execution is NOT_RUN; missing money is UNKNOWN. EVAL retains ownership of immutable raw results; LAB DIRECTOR checks completeness and cannot rewrite results. Preserve independent/human judge disagreement and failed seeds. No external effects or implicit execution.' }, // i18n-ignore: workflow model input.
        { type: 'decision', lead: 'agent-lab-director', reviewerIds: ['agent-lab-eval', 'agent-lab-safety'], reviewerCount: 2,
          skillIds: ['skill-lab-protocol', 'skill-lab-director'], gate: true, revisionRounds: 2,
          rubric: ['All measured claims trace to actual evidence and exact candidate versions', 'EVAL results and SAFETY critical blockers are preserved', 'Research recommendation does not grant production permission'], // i18n-ignore: workflow model input.
          instructions: 'Issue ADVANCE, REVISE, HOLD or REJECT with scope and uncertainty. EVAL independently checks measurement claims; SAFETY supplies the Security & Reliability Gate. Critical security or unresolved permission failure blocks advancement. Write the project-language Executive Lab Report and engineering handoff in existing artifacts/Decision Ledger. Preserve the research release dossier stages; shadow/canary/rollout require separate host-enforced authorization, technical ownership and tested rollback. After two unresolved review cycles stop and escalate; do not start a recurring job.' }, // i18n-ignore: workflow model input.
      ],
    },
  };
  const bundle: Bundle = {
    format: 'orqestria.bundle', schemaVersion: 1,
    package: { id: 'orqestria-ai-research-engineering-lab', version, kind: 'team', root: team.id, ...editorial.en },
    entities: { agents, skills, teams: [team], workflows: [workflow], projects: [] }, blobs,
  };
  return presentTeamCatalog([{ bundle: validateBundle(bundle), editorial }], '1.0.1');
}
