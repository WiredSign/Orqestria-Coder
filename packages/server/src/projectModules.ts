/** Framework-independent file/project dependencies. No project code/configuration is executed. */
import { posix } from 'node:path';
import type { AppTopology, TopologyFile } from './appTopology.ts';
import { isTopologySource, lex, SOURCE_BYTE_LIMIT, SOURCE_FILE_LIMIT, SOURCE_TOTAL_LIMIT } from './sourceTopology.ts';

const safe = (path: string) => path !== '..' && !path.startsWith('../') && !path.startsWith('/') && !/[\x00-\x1f$*?{}]/.test(path);
const relative = (file: string, value: string) => {
  if (value.startsWith('/') || /[\x00-\x1f$*?{}]/.test(value)) return undefined;
  const path = posix.normalize(posix.join(posix.dirname(file), value.replaceAll('\\', '/')));
  return safe(path) ? path : undefined;
};
const language = (path: string) => ({ts:'TypeScript',tsx:'TypeScript',js:'JavaScript',jsx:'JavaScript',mjs:'JavaScript',cjs:'JavaScript',mts:'TypeScript',cts:'TypeScript',py:'Python',php:'PHP',java:'Java',cs:'C#',go:'Go',rs:'Rust',rb:'Ruby',kt:'Kotlin',kts:'Kotlin',swift:'Swift',c:'C',h:'C/C++',cpp:'C++',cc:'C++',hpp:'C++'}[posix.extname(path).slice(1)] ?? null);
const object = (v: unknown): Record<string, unknown> => v && typeof v==='object' && !Array.isArray(v) ? v as Record<string,unknown> : {};

export function attachProjectModules(t: AppTopology, owners: Map<string,string[]>, manifests: readonly TopologyFile[], sources: readonly TopologyFile[]): void {
  const issue = (source: string, code: 'unsupported'|'limit' = 'unsupported') => { if(!t.issues.some(i=>i.source===source && i.code===code)) t.issues.push({source,code}); };
  const roots = [...owners.keys()].sort((a,b)=>b.length-a.length);
  const owner = (path: string) => owners.get(roots.find(r=>r==='.' || path.startsWith(`${r}/`)) ?? '');
  const nodeOwner = new Map<string,string>();
  let moduleCount=0;
  const links = new Set(t.edges.map(e=>`${e.from}\0${e.to}\0${e.kind}`));
  let edges = 0;
  const edge = (from: string,to: string,source: string,kind: 'reference'|'dependency', evidence: 'declared'|'inferred'='declared') => {
    const key=`${from}\0${to}\0${kind}`;
    if(from===to || links.has(key)) return;
    if(edges>=4000) { issue(source,'limit'); return; }
    links.add(key); edges++; t.edges.push({from,to,source,kind,evidence,atRisk:false});
  };
  // Local packages with the same name are ambiguous. Never select one by traversal order.
  const names = new Map<string,string[]>();
  const json = new Map<string,Record<string,unknown>>();
  for(const f of manifests) if(/(?:package|composer)\.json$/.test(f.path)) {
    try { const doc=object(JSON.parse(f.content)); json.set(f.path,doc);
      if(typeof doc.name==='string') { const key=`${posix.basename(f.path)}:${doc.name}`; names.set(key,[...(names.get(key)??[]),f.path]); }
    } catch { issue(f.path); }
  }
  const projectLink = (from: string, targets: string[], inferred=false) => {
    if(targets.length!==1) { issue(from); return; }
    const a=owner(from),b=owner(targets[0]!);
    if(!a || !b || a.length!==1 || b.length!==1) { issue(from); return; }
    edge(a[0]!,b[0]!,from,'dependency',inferred?'inferred':'declared');
  };
  const manifestPaths = new Set(manifests.map(f=>f.path));
  for(const f of manifests) {
    const doc=json.get(f.path);
    if(doc) for(const [name,version] of Object.entries({...object(doc.dependencies),...object(doc.optionalDependencies),...object(doc.require)})) {
      if(typeof version!=='string') continue;
      if(/^(?:file|link):/.test(version)) {
        const path=relative(f.path,version.replace(/^(?:file|link):/,''));
        const target=path && posix.join(path,posix.basename(f.path));
        projectLink(f.path,target && manifestPaths.has(target)?[target]:[]);
      } else {
        const targets=names.get(`${posix.basename(f.path)}:${name}`);
        // Matching names alone do not prove the installed dependency is a local workspace.
        if(targets) projectLink(f.path,targets,!version.startsWith('workspace:'));
      }
    }
    if(f.path.endsWith('.csproj')) {
      const xml=f.content.replace(/<!--[\s\S]*?-->/g,'');
      if(/\b(?:Condition|Choose|Import)\b/.test(xml)) { issue(f.path); continue; }
      for(const m of xml.matchAll(/<ProjectReference\b[^>]*\bInclude\s*=\s*["']([^"']+)["'][^>]*>/g)) {
        const target=relative(f.path,m[1]!); projectLink(f.path,target && manifestPaths.has(target)?[target]:[]);
      }
    }
    if(f.path.endsWith('Cargo.toml')) {
      let section='';
      for(const line of f.content.split('\n')) {
        const heading=/^\s*\[([^\]]+)\]/.exec(line); if(heading) section=heading[1]!;
        if(section!=='dependencies') continue;
        const m=/^\s*[\w-]+\s*=\s*\{[^}]*\bpath\s*=\s*["']([^"']+)["']/.exec(line);
        if(m) { const dir=relative(f.path,m[1]!); const target=dir && posix.join(dir,'Cargo.toml'); projectLink(f.path,target && manifestPaths.has(target)?[target]:[]); }
      }
    }
  }
  let bytes=0;
  const eligible=sources.filter(f=>isTopologySource(f.path));
  if(eligible.length>SOURCE_FILE_LIMIT) issue('.','limit');
  const parsed=new Map<string,ReturnType<typeof lex>>();
  const modules=new Map<string,string[]>();
  for(const f of eligible.slice(0,SOURCE_FILE_LIMIT)) {
    const size=Buffer.byteLength(f.content); bytes+=size;
    if(size>SOURCE_BYTE_LIMIT || bytes>SOURCE_TOTAL_LIMIT) { issue(f.path,'limit'); continue; }
    const ids=owner(f.path); if(!ids) { issue(f.path); continue; }
    const p=lex(f.content,f.path.endsWith('.py'), /\.(?:php|py|rb)$/.test(f.path));
    if(/<<</.test(p.code)) { issue(f.path); continue; }
    parsed.set(f.path,p);
    const nodeIds:string[]=[];
    for(const id of ids) {
      if(moduleCount>=1000) { issue(f.path,'limit'); break; }
      const nodeId=`${id}/module:${encodeURIComponent(f.path)}`; nodeIds.push(nodeId); moduleCount++; nodeOwner.set(nodeId,id);
      t.nodes.push({id:nodeId,parentId:id,name:posix.relative(roots.find(r=>owners.get(r)===ids)??'.',f.path),kind:'module',tech:language(f.path),source:f.path,evidence:'declared',packages:[],exposure:'unknown',findingIds:[],severity:null});
    }
    modules.set(f.path,nodeIds);
  }
  const paths=[...modules.keys()];
  const reachable = (from: string, to: string) => {
    const seen=new Set([from]); const pending=[from];
    for(let i=0;i<pending.length;i++) for(const e of t.edges) {
      if(e.from!==pending[i] || e.kind!=='dependency' || e.evidence!=='declared' || seen.has(e.to)) continue;
      seen.add(e.to); pending.push(e.to);
    }
    return seen.has(to);
  };
  const connect=(from:string,targets:string[],multiple=false) => {
    const unique=[...new Set(targets)].filter(p=>p!==from && modules.has(p));
    if(!unique.length || (!multiple && unique.length>1)) { issue(from); return; }
    for(const target of unique) for(const a of modules.get(from)??[]) {
      const aid=nodeOwner.get(a);
      const bs=modules.get(target)??[];
      // Identical builds get their own local graph, never a cross-deployment claim.
      const local=bs.filter(b=>nodeOwner.get(b)===aid);
      const chosen=local.length?local:bs.length===1?bs:[];
      if(!chosen.length) issue(from);
      for(const b of chosen) {
        edge(a,b,from,'reference');
        const bid=nodeOwner.get(b);
        if(aid && bid && aid!==bid) edge(aid,bid,from,'dependency');
      }
    }
  };
  const resolve=(from:string,target:string|undefined,extensions:string[]) => {
    if(!target || !safe(target)) { issue(from); return; }
    if(modules.has(target)) { connect(from,[target]); return; }
    const candidates=extensions.flatMap(ext=>[`${target}${ext}`,`${target}/index${ext}`,`${target}/__init__${ext}`]).filter(p=>modules.has(p));
    connect(from,candidates);
  };
  // Namespace declarations are transient; only local source-file edges are saved.
  const namespaces=new Map<string,string[]>();
  for(const [path,p] of parsed) {
    const m=/\b(?:namespace|package)\s+([\w.\\]+)/.exec(p.code);
    if(m) { const key=`${posix.extname(path)}:${m[1]}`; namespaces.set(key,[...(namespaces.get(key)??[]),path]); }
  }
  for(const [path,p] of parsed) {
    const ext=posix.extname(path); const code=p.code;
    for(const [at,value] of p.strings) {
      const prefix=code.slice(Math.max(0,at-1000),at);
      if(/\.[cm]?[jt]sx?$/.test(path) && /(?:\b(?:import|export)\s+[^;]*?\bfrom\s*|\bimport\s*|\brequire\s*\(\s*)$/.test(prefix)) {
        if(value.startsWith('.')) resolve(path,relative(path,value),['.ts','.tsx','.js','.jsx','.mts','.cts','.mjs','.cjs']);
        else if(value.startsWith('@') || value.startsWith('/')) issue(path);
      }
      if(ext==='.rb' && /\brequire_relative\s*(?:\(\s*)?$/.test(prefix)) resolve(path,relative(path,value),['.rb']);
      if(/\.(?:c|cc|cpp|h|hpp)$/.test(path) && /#\s*include\s*$/.test(prefix)) resolve(path,relative(path,value),[]);
      if(ext==='.go' && /\bimport\s*(?:\([^)]*)?(?:[\w.]+\s+)?$/.test(prefix)) {
        const config=manifests.filter(f=>f.path.endsWith('go.mod') && (posix.dirname(f.path)==='.' || path.startsWith(posix.dirname(f.path)+'/'))).sort((a,b)=>b.path.length-a.path.length)[0];
        const name=config && /^\s*module\s+([^\s]+)/m.exec(config.content)?.[1];
        if(config && name && value.startsWith(name+'/')) { const dir=posix.join(posix.dirname(config.path),value.slice(name.length+1)); connect(path,paths.filter(p=>posix.dirname(p)===dir && p.endsWith('.go')),true); }
      }
    }
    if(ext==='.py') for(const m of code.matchAll(/^\s*from\s+([.\w]+)\s+import\s+([^\n]+)/gm)) {
      const dots=/^\.*/.exec(m[1]!)![0].length;
      const root=roots.find(r=>r==='.' || path.startsWith(r+'/'))??'.';
      const base=dots?posix.join(posix.dirname(path),...Array(dots-1).fill('..')):root;
      const module=posix.join(base,m[1]!.slice(dots).replaceAll('.','/'));
      const targets=[`${module}.py`,`${module}/__init__.py`].filter(p=>modules.has(p));
      if(targets.length) connect(path,targets);
      else for(const name of m[2]!.split(',')) { const id=/^\s*(\w+)/.exec(name)?.[1]; if(id) resolve(path,posix.join(module,id),['.py']); }
    }
    if(ext==='.py') for(const m of code.matchAll(/^\s*import\s+([\w.]+)/gm)) {
      const root=roots.find(r=>r==='.' || path.startsWith(r+'/'))??'.';
      const target=posix.join(root,m[1]!.replaceAll('.','/'));
      const found=[`${target}.py`,`${target}/__init__.py`].filter(p=>modules.has(p));
      if(found.length) connect(path,found);
    }
    if(ext==='.rs') for(const m of code.matchAll(/\bmod\s+(\w+)\s*;/g)) {
      const dir=/\/(?:lib|main|mod)\.rs$/.test('/'+path)?posix.dirname(path):path.slice(0,-3);
      const base=posix.join(dir,m[1]!); connect(path,[`${base}.rs`,`${base}/mod.rs`].filter(p=>modules.has(p)));
    }
    if(['.php','.java','.kt','.cs'].includes(ext)) {
      const pattern=ext==='.php'?/\buse\s+([\w\\]+)(?:\s+as\s+\w+)?\s*;/g:ext==='.cs'?/\busing\s+([\w.]+)\s*;/g:/\bimport\s+([\w.]+)\s*;?/g;
      for(const m of code.matchAll(pattern)) {
        const sep=ext==='.php'?'\\':'.'; const parts=m[1]!.split(sep); const symbol=parts.pop();
        const ns=ext==='.cs'?m[1]!:parts.join(sep);
        const candidates=(namespaces.get(`${ext}:${ns}`)??[]).filter(target=>ext==='.cs' || new RegExp(`\\b(?:class|interface|object|enum|record)\\s+${symbol}\\b`).test(parsed.get(target)!.code));
        const scoped=candidates.filter(target=>(owner(path)??[]).some(a=>(owner(target)??[]).some(b=>reachable(a,b))));
        if(scoped.length) connect(path,scoped,ext==='.cs');
        else if(candidates.length) issue(path);
      }
    }
    // A useful file inventory is still offered when semantic extraction is unavailable.
    if(!t.nodes.some(n=>n.source?.startsWith(path+':') && n.kind!=='module')) issue(path);
  }
}
