import { presentTeamCatalog } from './teamIdentity.ts';
/** Separate portable scientific research pack; no live runtime, provider calls or implicit activation. */
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { m, type Locale } from '@orqestria/i18n';
import { digest, validateBundle, type Bundle } from './bundle.ts';
import { curatedJson, type CuratedPackage } from './curated.ts';
import { builtinSkillFiles } from './builtins.ts';

const content = new URL('../../catalog-content/scientific-discovery/', import.meta.url);
const locales = ['en','hu','de'] as const;
const reused = ['evidence-grading-research-verification','empirical-micro-benchmark-prototyping'] as const;
const extra: Record<string, string[]> = { MODELER: ['empirical-micro-benchmark-prototyping','evidence-grading-research-verification'], REPLICATE: ['empirical-micro-benchmark-prototyping','evidence-grading-research-verification'] };
const text = (key: string, locale: Locale) =>
  (m as unknown as Record<string, (inputs: {}, options: {locale:Locale}) => string>)[key]!({}, {locale});

/** Only regular authored files; stable ordering, no symlinks or generated Python caches. */
function resourcePaths(root: URL, prefix = ''): string[] {
  return readdirSync(new URL(prefix,root)).sort().flatMap(name => {
    const path = prefix + name;
    if (name === '__pycache__') return [];
    const stat = lstatSync(new URL(path,root));
    if (stat.isSymbolicLink()) throw new Error('science_resource_symlink'); // i18n-ignore: build diagnostic.
    return stat.isDirectory() ? resourcePaths(root,path+'/') : stat.isFile() ? [path] : [];
  });
}
export function buildScientificDiscoveryCatalog(): CuratedPackage[] {
  const profiles = JSON.parse(readFileSync(new URL('profiles.json',content),'utf8')) as Bundle['entities']['agents'][number]['profile'][];
  const blobs: Record<string,string> = {};
  const blob = (bytes: Buffer) => { const hash=digest(bytes); blobs[hash]=bytes.toString('base64'); return hash; };
  const skills: Bundle['entities']['skills'] = ['science-protocol',...profiles.map(a=>'science-'+a.name.toLowerCase().replaceAll(' ', '-'))].map(name => {
    const root = new URL('skills/'+name+'/',content);
    return {id:'skill-'+name,origin:'orqestria-'+name,version:'1.1.0',name,
      files:resourcePaths(root).map(path=>({path,blob:blob(readFileSync(new URL(path,root))),executable:false}))};
  });
  for (const name of reused) {
    const source=builtinSkillFiles(name);
    Object.assign(blobs,source.blobs);
    const entity={id:'skill-'+name,origin:'orqestria-builtin-skill-'+name,name,files:source.files};
    skills.push({...entity,version:'1.0.0+'+digest(curatedJson(entity)).slice(0,24)});
  }
  const avatar={blob:blob(readFileSync(new URL('../../../ui/assets/brand/icon-512.png',import.meta.url))),mediaType:'image/png' as const};
  const agents=profiles.map(profile=>({id:'agent-science-'+profile.name.toLowerCase().replaceAll(' ', '-'),origin:'orqestria-science-'+profile.name.toLowerCase().replaceAll(' ', '-'),version:'1.1.0',profile,avatar,
    skills:[{skillId:'skill-science-protocol',mode:'mandatory' as const},{skillId:'skill-science-'+profile.name.toLowerCase().replaceAll(' ', '-'),mode:'mandatory' as const},
      ...(extra[profile.name]??[]).map(name=>({skillId:'skill-'+name,mode:'dynamic' as const}))]}));
  const team={id:'team-scientific-discovery',origin:'orqestria-scientific-discovery',version:'1.1.0',
    name:text('science_name','en'),description:text('science_description','en'),agentIds:agents.map(a=>a.id)};
  const editorial=Object.fromEntries(locales.map(locale=>[locale,{
    name:text('science_name',locale),description:text('science_description',locale),
    readme:'# '+text('science_name',locale)+'\n\n'+text('science_description',locale)+'\n\n'+text('science_readme',locale),
    requirements:[text('science_requirements',locale)],
  }])) as CuratedPackage['editorial'];
  const workflow: Bundle['entities']['workflows'][number]={
    id:'workflow-science-research',origin:'orqestria-science-research',version:'1.1.0',
    definition:{name:text('science_workflow_name','en'),description:text('science_workflow_description','en'),defaultFor:[],budget:24,
      steps:[
        {type:'investigation',lead:'agent-science-scholar',skillIds:['skill-science-protocol','skill-science-scholar'],gate:true,revisionRounds:2,reviewerCount:1,
          goal:'Assemble source-critical literature and structured CAUSAL, MODELER and STATS contributions for one research question.',
          deliverable:'Evidence map, causal assumptions, model alternatives and study protocol with scoped claims and missing inputs.',
          instructions:'Use one SCI project under PRINCIPAL. SCHOLAR and CAUSAL can explore independent questions after the brief; MODELER and STATS depend on scoped evidence. These workflow phases are read-only: prepare computational tasks for separately authorized sandbox execution, never fabricate run results. Preserve source roots, licensing, accessible-text limits, costs and finite stop rules.'},
        {type:'diagnosis',lead:'agent-science-replicate',skillIds:['skill-science-protocol','skill-science-replicate'],gate:true,revisionRounds:2,reviewerCount:1,
          goal:'Independently challenge scientific inference and computational provenance.',
          deliverable:'Reproducibility Report with APPROVE, REVISE, MORE_EVIDENCE, CRITICAL_BLOCKER or REJECT and closure conditions.',
          rubric:['Reviewer did not author the disputed artifact','Claims trace to inspected primary sources or actual run evidence','Unresolved critical objections block advancement'],
          instructions:'This scientific diagnosis is not software bug diagnosis. Inspect evidence, retractions, causal identification, leakage, multiplicity and run receipts. Actual reproduction requires a separate authorized execution task; code inspection alone is NOT_RUN. No human/animal intervention, paid compute, submission or sharing. Two rounds, then escalate.'},
        {type:'decision',lead:'agent-science-principal',skillIds:['skill-science-protocol','skill-science-principal'],gate:true,revisionRounds:2,reviewerCount:1,
          instructions:'Write the Hungarian Executive Research Report and versioned Research Decision Record. Choose ADVANCE_TO_HUMAN_REVIEW, READY_FOR_COMPUTATIONAL_VALIDATION, MORE_EVIDENCE, REVISE_HYPOTHESIS, MONITOR or REJECT. Preserve critical objections, unknowns and source/run links. Human review readiness is not institutional authorization. Update existing project knowledge and task artifacts; no automatic scientific-discovery claim or external action.'},
      ]},
  };
  const bundle:Bundle={format:'orqestria.bundle',schemaVersion:1,
    package:{id:'orqestria-scientific-discovery-team',version:'1.1.0',kind:'team',root:team.id,...editorial.en},
    entities:{agents,skills,teams:[team],workflows:[workflow],projects:[]},blobs};
  return presentTeamCatalog([{bundle:validateBundle(bundle),editorial}], '1.1.1');
}
