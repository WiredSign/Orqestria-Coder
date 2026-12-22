import { presentTeamCatalog } from './teamIdentity.ts';
/** Separate portable competitive intelligence pack; no live runtime, provider calls or implicit activation. */
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { m, type Locale } from '@orqestria/i18n';
import { digest, validateBundle, type Bundle } from './bundle.ts';
import { curatedJson, type CuratedPackage } from './curated.ts';
import { builtinSkillFiles } from './builtins.ts';

const content = new URL('../../catalog-content/competitive-war-room/', import.meta.url);
const locales = ['en','hu','de'] as const;
const reused = ['market-research','pricing-packaging'] as const;
const extra: Record<string, string[]> = { WATCH: ['market-research'], OFFER: ['pricing-packaging'], SCENARIO: ['market-research'] };
const text = (key: string, locale: Locale) =>
  (m as unknown as Record<string, (inputs: {}, options: {locale:Locale}) => string>)[key]!({}, {locale});

/** Only regular authored files; stable ordering, no symlinks or generated Python caches. */
function resourcePaths(root: URL, prefix = ''): string[] {
  return readdirSync(new URL(prefix,root)).sort().flatMap(name => {
    const path = prefix + name;
    if (name === '__pycache__') return [];
    const stat = lstatSync(new URL(path,root));
    if (stat.isSymbolicLink()) throw new Error('ci_resource_symlink'); // i18n-ignore: build diagnostic.
    return stat.isDirectory() ? resourcePaths(root,path+'/') : stat.isFile() ? [path] : [];
  });
}
export function buildCompetitiveWarRoomCatalog(): CuratedPackage[] {
  const profiles = JSON.parse(readFileSync(new URL('profiles.json',content),'utf8')) as Bundle['entities']['agents'][number]['profile'][];
  const blobs: Record<string,string> = {};
  const blob = (bytes: Buffer) => { const hash=digest(bytes); blobs[hash]=bytes.toString('base64'); return hash; };
  const skills: Bundle['entities']['skills'] = ['ci-protocol',...profiles.map(a=>'ci-'+a.name.toLowerCase().replaceAll(' ', '-'))].map(name => {
    const root = new URL('skills/'+name+'/',content);
    return {id:'skill-'+name,origin:'orqestria-'+name,version:'1.0.0',name,
      files:resourcePaths(root).map(path=>({path,blob:blob(readFileSync(new URL(path,root))),executable:false}))};
  });
  for (const name of reused) {
    const source=builtinSkillFiles(name);
    Object.assign(blobs,source.blobs);
    const entity={id:'skill-'+name,origin:'orqestria-builtin-skill-'+name,name,files:source.files};
    skills.push({...entity,version:'1.0.0+'+digest(curatedJson(entity)).slice(0,24)});
  }
  const avatar={blob:blob(readFileSync(new URL('../../../ui/assets/brand/icon-512.png',import.meta.url))),mediaType:'image/png' as const};
  const agents=profiles.map(profile=>({id:'agent-ci-'+profile.name.toLowerCase().replaceAll(' ', '-'),origin:'orqestria-ci-'+profile.name.toLowerCase().replaceAll(' ', '-'),version:'1.0.0',profile,avatar,
    skills:[{skillId:'skill-ci-protocol',mode:'mandatory' as const},{skillId:'skill-ci-'+profile.name.toLowerCase().replaceAll(' ', '-'),mode:'mandatory' as const},
      ...(extra[profile.name]??[]).map(name=>({skillId:'skill-'+name,mode:'dynamic' as const}))]}));
  const team={id:'team-competitive-war-room',origin:'orqestria-competitive-war-room',version:'1.0.0',
    name:text('ci_name','en'),description:text('ci_description','en'),agentIds:agents.map(a=>a.id)};
  const editorial=Object.fromEntries(locales.map(locale=>[locale,{
    name:text('ci_name',locale),description:text('ci_description',locale),
    readme:'# '+text('ci_name',locale)+'\n\n'+text('ci_description',locale)+'\n\n'+text('ci_readme',locale),
    requirements:[text('ci_requirements',locale)],
  }])) as CuratedPackage['editorial'];
  const workflow: Bundle['entities']['workflows'][number]={
    id:'workflow-ci-research',origin:'orqestria-ci-research',version:'1.0.0',
    definition:{name:text('ci_workflow_name','en'),description:text('ci_workflow_description','en'),defaultFor:[],budget:24,
      steps:[
        {type:'investigation',lead:'agent-ci-watch',skillIds:['skill-ci-protocol','skill-ci-watch'],gate:true,revisionRounds:2,reviewerCount:1,
          instructions:'Use the one CI project and scoped KIQ. Obtain structured OFFER and PRODUCT RADAR evidence before SCENARIO synthesis. Preserve root sources, dates, maturity and comparability; bounded public research only. No recurring collection without actual authorized binding, no outreach or spending.'},
        {type:'diagnosis',lead:'agent-ci-challenge',skillIds:['skill-ci-protocol','skill-ci-challenge'],gate:true,revisionRounds:2,reviewerCount:1,
          goal:'Challenge the intelligence analysis against competing hypotheses and source lineage.',
          deliverable:'Red Team Findings with verdict, critical objections, root evidence and explicit resolution conditions.',
          rubric:['Independent author and source-root audit','Alternative explanations and disconfirming evidence','No recommendation passes with an unresolved critical objection'],
          instructions:'This read-only diagnosis reviews competitive reasoning, not a software bug. CHALLENGE must not have authored the disputed analysis. Return APPROVE, RESEARCH_MORE, CRITICAL_OBJECTION or REJECT_RECOMMENDATION. Bounded rounds; unavailable independent review is a visible blocker.'},
        {type:'decision',lead:'agent-ci-sentinel',skillIds:['skill-ci-protocol','skill-ci-sentinel'],gate:true,revisionRounds:2,reviewerCount:1,
          instructions:'Prepare Hungarian Executive Intelligence Brief and candidate alerts from source-linked, challenged evidence. Preserve dissent and critical blockers. Only confirmed authorized notification sends get a receipt; no automatic strategy execution. Unchanged events are quiet. Missing business exposure or approval remains a gap.'},
      ]},
  };
  const bundle:Bundle={format:'orqestria.bundle',schemaVersion:1,
    package:{id:'orqestria-competitive-war-room',version:'1.0.0',kind:'team',root:team.id,...editorial.en},
    entities:{agents,skills,teams:[team],workflows:[workflow],projects:[]},blobs};
  return presentTeamCatalog([{bundle:validateBundle(bundle),editorial}], '1.0.1');
}
