import { presentTeamCatalog } from './teamIdentity.ts';
/** Separate portable venture pack; no live runtime, provider calls or implicit activation. */
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { m, type Locale } from '@orqestria/i18n';
import { digest, validateBundle, type Bundle } from './bundle.ts';
import { curatedJson, type CuratedPackage } from './curated.ts';
import { builtinSkillFiles } from './builtins.ts';

const content = new URL('../../catalog-content/startup-venture-studio/', import.meta.url);
const locales = ['en','hu','de'] as const;
const reused = ['customer-discovery-jtbd','product-analytics-experiments','pricing-packaging'] as const;
const extra: Record<string, string[]> = {
  DISCOVERY: ['customer-discovery-jtbd'], PRODUCT: ['product-analytics-experiments'],
  MODEL: ['pricing-packaging'], LAUNCH: ['product-analytics-experiments'], FINANCE: ['pricing-packaging'],
};
const text = (key: string, locale: Locale) =>
  (m as unknown as Record<string, (inputs: {}, options: {locale:Locale}) => string>)[key]!({}, {locale});

/** Only regular authored files; stable ordering, no symlinks or generated Python caches. */
function resourcePaths(root: URL, prefix = ''): string[] {
  return readdirSync(new URL(prefix,root)).sort().flatMap(name => {
    const path = prefix + name;
    if (name === '__pycache__') return [];
    const stat = lstatSync(new URL(path,root));
    if (stat.isSymbolicLink()) throw new Error('venture_resource_symlink'); // i18n-ignore: build diagnostic.
    return stat.isDirectory() ? resourcePaths(root,path+'/') : stat.isFile() ? [path] : [];
  });
}
export function buildVentureStudioCatalog(): CuratedPackage[] {
  const profiles = JSON.parse(readFileSync(new URL('profiles.json',content),'utf8')) as Bundle['entities']['agents'][number]['profile'][];
  const blobs: Record<string,string> = {};
  const blob = (bytes: Buffer) => { const hash=digest(bytes); blobs[hash]=bytes.toString('base64'); return hash; };
  const skills: Bundle['entities']['skills'] = ['studio-protocol',...profiles.map(a=>'studio-'+a.name.toLowerCase())].map(name => {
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
  const agents=profiles.map(profile=>({id:'agent-studio-'+profile.name.toLowerCase(),origin:'orqestria-studio-'+profile.name.toLowerCase(),version:'1.0.0',profile,avatar,
    skills:[{skillId:'skill-studio-protocol',mode:'mandatory' as const},{skillId:'skill-studio-'+profile.name.toLowerCase(),mode:'mandatory' as const},
      ...(extra[profile.name]??[]).map(name=>({skillId:'skill-'+name,mode:'dynamic' as const}))]}));
  const team={id:'team-startup-venture-studio',origin:'orqestria-startup-venture-studio',version:'1.0.0',
    name:text('venture_name','en'),description:text('venture_description','en'),agentIds:agents.map(a=>a.id)};
  const editorial=Object.fromEntries(locales.map(locale=>[locale,{
    name:text('venture_name',locale),description:text('venture_description',locale),
    readme:'# '+text('venture_name',locale)+'\n\n'+text('venture_description',locale)+'\n\n'+text('venture_readme',locale),
    requirements:[text('venture_requirements',locale)],
  }])) as CuratedPackage['editorial'];
  const workflow: Bundle['entities']['workflows'][number]={
    id:'workflow-studio-research',origin:'orqestria-studio-research',version:'1.0.0',
    definition:{name:text('venture_workflow_name','en'),description:text('venture_workflow_description','en'),defaultFor:[],
      steps:[
        {type:'investigation',lead:'agent-studio-discovery',skillIds:['skill-studio-protocol','skill-studio-discovery'],gate:true,revisionRounds:2,reviewerCount:1,
          instructions:'Use the one venture project and scoped research brief. Coordinate independent specialist artifacts through existing tasks. Preserve provenance, budget and approvals. Draft experiments only; no contact, spending, build or production change. If review is unavailable, report the blocker.'},
        {type:'decision',lead:'agent-studio-venture',skillIds:['skill-studio-protocol','skill-studio-venture'],gate:true,revisionRounds:2,reviewerCount:1,
          instructions:'Produce the Hungarian Venture Decision Record and executive report from specialist evidence. G7 requires independent review, not self-approval. Missing evidence or critical objections block PROCEED_TO_MVP. Human approval and acceptance criteria precede technical handoff. PIVOT and REJECT are valid research outcomes.'},
      ]},
  };
  const bundle:Bundle={format:'orqestria.bundle',schemaVersion:1,
    package:{id:'orqestria-startup-venture-studio',version:'1.0.0',kind:'team',root:team.id,...editorial.en},
    entities:{agents,skills,teams:[team],workflows:[workflow],projects:[]},blobs};
  return presentTeamCatalog([{bundle:validateBundle(bundle),editorial}], '1.0.1');
}
