/** Bounded structural source analysis. No execution, compiler plugins, source bodies or literal values are persisted. */
import { posix } from 'node:path';
import type { AppTopology, TopologyFile } from './appTopology.ts';
import type { AppSurfaceKind, AppSurfaceNodeView } from './appSurface.ts';

export const SOURCE_FILE_LIMIT = 400;
export const SOURCE_BYTE_LIMIT = 128_000;
export const SOURCE_TOTAL_LIMIT = 8_000_000;
export const isCodeManifest = (path: string) => /(?:^|\/)(?:go\.mod|Cargo\.toml|Gemfile|pom\.xml|build\.gradle(?:\.kts)?|[^/]+\.csproj)$/.test(path);
export function isTopologySource(path: string): boolean {
  return /\.(?:php|[cm]?tsx?|[cm]?jsx?|py|java|cs|go|rs|rb|kt|kts|swift|c|cc|cpp|h|hpp)$/.test(path) &&
    !/(?:^|\/)(?:node_modules|vendor|tests?|__tests__|__pycache__|fixtures?|dist|build|target|bin|obj|generated|migrations|\.git)(?:\/|$)/i.test(path) &&
    !/(?:\.d\.ts|\.(?:test|spec|generated|g)\.[^.]+|Test\.java|Tests?\.cs)$/.test(path);
}
type Framework = 'Laravel' | 'Express' | 'Hono' | 'NestJS' | 'Django' | 'FastAPI' | 'Spring' | '.NET';
type Lexed = { code: string; strings: Map<number, string> };
/** Mask comments and strings while preserving offsets/lines; route literals are kept transiently only. */
export function lex(source: string, python: boolean, hashComments = true): Lexed {
  // Offsets must stay UTF-16, like JavaScript's regexp indices.
  const out = source.split('');
  const strings = new Map<number, string>();
  const blank = (start: number, end: number) => { for (let k = start; k < end; k++) if (out[k] !== '\n' && out[k] !== '\r') out[k] = ' '; };
  for (let i = 0; i < source.length;) {
    const start = i;
    if ((!python && source.startsWith('//', i)) || (hashComments && source[i] === '#')) {
      i = source.indexOf('\n', i); if (i < 0) i = source.length; blank(start, i);
    } else if (!python && source.startsWith('/*', i)) {
      const end = source.indexOf('*/', i + 2); i = end < 0 ? source.length : end + 2; blank(start, i);
    } else if (source[i] === '"' || source[i] === "'" || source[i] === '`') {
      const quote = source[i]!;
      const triple = python && source.startsWith(quote.repeat(3), i);
      const size = triple ? 3 : 1;
      i += size;
      while (i < source.length) {
        if (source[i] === '\\') { i += 2; continue; }
        if (source.startsWith(quote.repeat(size), i)) { i += size; break; }
        i++;
      }
      if (!triple && quote !== '`') strings.set(start, source.slice(start + size, i - size));
      blank(start, Math.min(i, source.length));
    } else if (!python && source[i] === '/' && /(?:^|[=(,:!\[;]|\breturn)\s*$/.test(source.slice(Math.max(0, i - 20), i))) {
      i++;
      let bracket = false;
      while (i < source.length && source[i] !== '\n') {
        if (source[i] === '\\') { i += 2; continue; }
        if (source[i] === '[') bracket = true;
        if (source[i] === ']') bracket = false;
        if (source[i++] === '/' && !bracket) break;
      }
      blank(start, i);
    } else i++;
  }
  return { code: out.join(''), strings };
}
const lineAt = (text: string, at: number) => text.slice(0, at).split('\n').length;
function frameworksOf(files: readonly TopologyFile[]): Framework[] {
  const signals = files.map(file => {
    if (file.path.endsWith('package.json') || file.path.endsWith('composer.json')) {
      try { const doc = JSON.parse(file.content); return Object.keys({ ...doc.dependencies, ...doc.require }).join('\n'); } catch { return ''; }
    }
    if (/\.csproj$/.test(file.path)) return 'Microsoft.NET.Sdk.Web';
    if (/pom\.xml$|build\.gradle(?:\.kts)?$/.test(file.path)) return file.content.replace(/<!--[\s\S]*?-->/g,'');
    if (/requirements\.txt$|pyproject\.toml$/.test(file.path)) return file.content.split('\n').filter(line => !line.trim().startsWith('#')).join('\n');
    return '';
  }).join('\n');
  return ([
    ['Laravel', /laravel\/framework/], ['NestJS', /@nestjs\/(?:core|common)/], ['Hono', /(?:^|\n)hono(?:$|\n)/],
    ['Express', /(?:^|\n)express(?:$|\n)/], ['Django', /\bdjango\b/i], ['FastAPI', /\bfastapi\b/i],
    ['Spring', /org\.springframework/], ['.NET', /Microsoft\.NET\.Sdk\.Web/],
  ] as const).filter(([,pattern]) => pattern.test(signals)).map(([name]) => name);
}
function frameworkFor(path: string, frameworks: Framework[], parsed: Lexed): Framework | undefined {
  if (!/\.(?:php|py|java|cs|[cm]?[jt]sx?)$/.test(path)) return undefined;
  const language = path.endsWith('.php') ? ['Laravel'] : path.endsWith('.py') ? ['FastAPI','Django'] : path.endsWith('.java') ? ['Spring'] : path.endsWith('.cs') ? ['.NET'] : ['NestJS','Hono','Express'];
  const available = frameworks.filter(f => language.includes(f));
  if (available.length < 2) return available[0];
  if (available.includes('FastAPI') && /from\s+fastapi\s+import/.test(parsed.code)) return 'FastAPI';
  if (available.includes('Django') && /from\s+django\b/.test(parsed.code)) return 'Django';
  for (const module of parsed.strings.values()) {
    if (available.includes('Hono') && module === 'hono') return 'Hono';
    if (available.includes('Express') && module === 'express') return 'Express';
    if (available.includes('NestJS') && module.startsWith('@nestjs/')) return 'NestJS';
  }
  return available[0];
}
function routerReceivers(parsed: Lexed, framework: Framework): Set<string> {
  const factories = new Set<string>();
  for (const [at, module] of parsed.strings) {
    if (module !== 'express' && module !== 'hono') continue;
    const prefix = parsed.code.slice(Math.max(0, at - 250), at);
    const imported = /import\s+([\w$]+)\s+from\s*$/.exec(prefix) ?? /([\w$]+)\s*=\s*require\s*\(\s*$/.exec(prefix);
    if (imported) factories.add(imported[1]!);
    const named = /import\s*\{([^}]+)\}\s*from\s*$/.exec(prefix);
    if (named) for (const entry of named[1]!.split(',')) {
      const match = /^\s*(Hono|Router)(?:\s+as\s+(\w+))?\s*$/.exec(entry);
      if (match) factories.add(match[2] ?? match[1]!);
    }
  }
  if (framework === 'FastAPI') for (const m of parsed.code.matchAll(/from\s+fastapi\s+import\s+([^\n]+)/g)) {
    for (const entry of m[1]!.split(',')) {
      const match = /^\s*(FastAPI|APIRouter)(?:\s+as\s+(\w+))?\s*$/.exec(entry);
      if (match) factories.add(match[2] ?? match[1]!);
    }
  }
  const receivers = new Set<string>();
  for (const m of parsed.code.matchAll(/\b(\w+)\s*=\s*(?:new\s+)?(\w+)(?:\s*\.\s*Router)?\s*\(/g)) if (factories.has(m[2]!)) receivers.add(m[1]!);
  return receivers;
}

interface Entity { node: AppSurfaceNodeView; path: string; symbol: string; start: number; end: number; body: string; }
function role(name: string, header: string, path: string): { kind: AppSurfaceKind; declared: boolean } | undefined {
  if (/@\s*(?:RestController|Controller)\b|\[\s*ApiController\b|\b(?:extends\s+Controller|ControllerBase)\b/.test(header)) return { kind: 'controller', declared: true };
  if (/@\s*(?:Entity|Document)\b|\[\s*Table\b|\bextends\s+Model\b|\bmodels\s*\.\s*Model\b|\bSQLModel\b[^\n]*\btable\s*=\s*True/.test(header)) return { kind: 'model', declared: true };
  if (/\b(?:JpaRepository|CrudRepository|MongoRepository|DbContext)\b/.test(header) || /@\s*Repository\b/.test(header)) return { kind: 'repository', declared: true };
  if (/@\s*Service\b/.test(header)) return { kind: 'logic', declared: true };
  if (/(?:Controller|Handler|ViewSet|View)$/.test(name) || /(?:^|\/)(?:controllers?|views)(?:\/|\.)/i.test(path)) return { kind: 'controller', declared: false };
  if (/(?:Repository|Repo|DAO|Store|Context)$/.test(name) || /(?:^|\/)(?:repositories|repository|repos)(?:\/|\.)/i.test(path)) return { kind: 'repository', declared: false };
  if (/(?:Service|UseCase|Interactor)$/.test(name) || /(?:^|\/)(?:services?|usecases?)(?:\/|\.)/i.test(path)) return { kind: 'logic', declared: false };
  if (/(?:Model|Entity)$/.test(name) || /(?:^|\/)(?:models|entities)(?:\/|\.)/i.test(path)) return { kind: 'model', declared: false };
  if (/@\s*Injectable\b/.test(header)) return { kind: 'logic', declared: true };
  return undefined;
}
function bodyEnd(code: string, at: number, python: boolean): number {
  if (python) {
    const start = code.lastIndexOf('\n', at - 1) + 1;
    const indent = code.slice(start, at).search(/\S/);
    const actual = indent < 0 ? at - start : indent;
    let end = code.indexOf('\n', at);
    if (end < 0) return code.length;
    while (end < code.length) {
      const next = code.indexOf('\n', end + 1);
      const text = code.slice(end + 1, next < 0 ? undefined : next);
      if (text.trim() && text.search(/\S/) <= actual) return end;
      if (next < 0) return code.length;
      end = next;
    }
    return code.length;
  }
  const brace = code.indexOf('{', at);
  const semi = code.indexOf(';', at);
  if (brace < 0 || (semi >= 0 && semi < brace)) return semi < 0 ? code.length : semi + 1;
  let depth = 1;
  for (let i = brace + 1; i < code.length; i++) { if (code[i] === '{') depth++; if (code[i] === '}' && --depth === 0) return i + 1; }
  return code.length;
}
function routePatterns(framework: Framework): RegExp[] {
  switch (framework) {
    case 'Laravel': return [/\bRoute\s*::\s*(get|post|put|patch|delete|options|head|any|match|resource|apiResource)\s*\(/g];
    case 'Express': case 'Hono': return [/\b([A-Za-z_$][\w$]*)\s*\.\s*(get|post|put|patch|delete|options|head|all)\s*\(/g];
    case 'FastAPI': return [/@\s*([A-Za-z_]\w*)\s*\.\s*(get|post|put|patch|delete|options|head|api_route)\s*\(/g];
    case 'Django': return [/\b(path|re_path)\s*\(/g];
    case 'NestJS': return [/@\s*(Get|Post|Put|Patch|Delete|Options|Head|All)\s*\(/g];
    case 'Spring': return [/@\s*(GetMapping|PostMapping|PutMapping|PatchMapping|DeleteMapping|RequestMapping)\b/g];
    case '.NET': return [/\[\s*(HttpGet|HttpPost|HttpPut|HttpPatch|HttpDelete|HttpHead|HttpOptions)\b/g, /\b\w+\s*\.\s*(MapGet|MapPost|MapPut|MapPatch|MapDelete|MapMethods)\s*\(/g];
  }
}

function importTargets(path: string, parsed: Lexed, entities: Entity[], root: string): Map<string, Entity[]> {
  const result = new Map<string, Entity[]>();
  const normalized = (p: string) => p.replace(/\.(?:[cm]?[jt]sx?|py)$/, '').replace(/\/(?:index|__init__)$/, '');
  const bind = (local: string, imported: string | undefined, module: string) => {
    const matches = entities.filter(e => e.node.kind !== 'endpoint' && normalized(e.path) === normalized(module) && (!imported || e.symbol === imported));
    result.set(local, matches);
  };
  for (const [at,module] of parsed.strings) {
    if (!module.startsWith('.')) continue;
    const prefix = parsed.code.slice(Math.max(0,at-500),at);
    const match = /import\s+([^;]*?)\s+from\s*$/.exec(prefix);
    if (!match || match[1]!.includes(';')) continue;
    const target = posix.normalize(posix.join(posix.dirname(path), module));
    const named = /\{([^}]+)\}/.exec(match[1]!);
    if (named) for (const entry of named[1]!.split(',')) {
      const m = /^\s*(?:type\s+)?(\w+)(?:\s+as\s+(\w+))?\s*$/.exec(entry);
      if (m) bind(m[2] ?? m[1]!,m[1],target);
    }
    const direct = /^(\w+)(?:\s*,|\s*$)/.exec(match[1]!.trim());
    if (direct) bind(direct[1]!,undefined,target);
  }
  if (path.endsWith('.py')) for (const match of parsed.code.matchAll(/from\s+([.\w]+)\s+import\s+([^\n]+)/g)) {
    const dots = /^\.*/.exec(match[1]!)![0].length;
    const module = match[1]!.slice(dots).replaceAll('.', '/');
    const target = dots ? posix.join(posix.dirname(path), ...Array(Math.max(0,dots-1)).fill('..'), module) : posix.join(root,module);
    for (const entry of match[2]!.split(',')) {
      const m = /^\s*(\w+)(?:\s+as\s+(\w+))?\s*$/.exec(entry);
      if (m) bind(m[2] ?? m[1]!, m[1], target);
    }
  }
  return result;
}

/** Attach source nodes directly below their service so existing drilldown/search/zoom continue to work. */
export function attachSourceLayers(topology: AppTopology, owners: Map<string, string[]>, manifests: readonly TopologyFile[], sourceFiles: readonly TopologyFile[]): void {
  const issue = (source: string, code: 'limit' | 'unsupported') => { if (!topology.issues.some(i => i.source === source && i.code === code)) topology.issues.push({source, code}); };
  let sourceNodeCount = 0;
  let sourceEdgeCount = 0;
  const roots = [...owners.keys()].sort((a,b) => b.length - a.length);
  const grouped = new Map<string, TopologyFile[]>();
  let total = 0;
  const eligible = sourceFiles.filter(f => isTopologySource(f.path));
  if (eligible.length > SOURCE_FILE_LIMIT) issue('.', 'limit');
  for (const file of eligible.slice(0, SOURCE_FILE_LIMIT)) {
    total += Buffer.byteLength(file.content);
    if (Buffer.byteLength(file.content) > SOURCE_BYTE_LIMIT || total > SOURCE_TOTAL_LIMIT) { issue(file.path, 'limit'); continue; }
    const root = roots.find(r => r === '.' || file.path.startsWith(`${r}/`));
    if (root !== undefined) grouped.set(root, [...(grouped.get(root) ?? []), file]);
  }
  for (const [root, files] of grouped) {
    const frameworks = frameworksOf(manifests.filter(f => { const dir = posix.dirname(f.path); return dir === root || dir === '.' || root.startsWith(`${dir}/`); }));
    if (!frameworks.length) continue;
    for (const owner of owners.get(root) ?? []) {
      if (sourceNodeCount >= 1000) { issue(root, 'limit'); break; }
      const entities: Entity[] = [];
      const parsedSources = new Map<string, Lexed>();
      let framework: Framework = frameworks[0]!;
      const add = (file: TopologyFile, name: string, kind: AppSurfaceKind, start: number, end: number, declared: boolean, code: string): Entity | undefined => {
        if (entities.length >= 200 || sourceNodeCount >= 1000) { issue(file.path, 'limit'); return; }
        const node: AppSurfaceNodeView = { id: `${owner}/code:${encodeURIComponent(file.path)}:${start}:${kind}`, parentId: owner, name, kind, tech: framework, source: `${file.path}:${lineAt(file.content,start)}`, evidence: declared ? 'declared' : 'inferred', packages: [], exposure: 'unknown', findingIds: [], severity: null };
        const entity = {node,path:file.path,symbol:name,start,end,body:code.slice(start,end)};
        entities.push(entity); topology.nodes.push(node); sourceNodeCount++; return entity;
      };
      for (const file of files) {
        const python = file.path.endsWith('.py');
        const parsed = lex(file.content, python);
        const detected = frameworkFor(file.path, frameworks, parsed);
        if (!detected) continue;
        framework = detected;
        parsedSources.set(file.path, parsed);
        const code = parsed.code;
        if (/<<</.test(code)) { issue(file.path, 'unsupported'); continue; }
        if (/\b(?:eval|exec)\s*\(/.test(code)) issue(file.path, 'unsupported');
        const declarations = /\b(class|interface|def|function)\s+([A-Za-z_$][\w$]*)/g;
        for (const match of code.matchAll(declarations)) {
          const start = match.index!;
          if (match[1] === 'function' && !/\.[cm]?[jt]sx?$/.test(file.path)) continue; // PHP methods belong to their class.
          if (entities.some(e => e.path === file.path && e.start < start && e.end > start)) continue;
          const end = bodyEnd(code,start,python);
          const previous = Math.max(code.lastIndexOf('}',start-1),code.lastIndexOf(';',start-1));
          const headerEnd = python ? code.indexOf('\n',start) : code.indexOf('{',start);
          let header = code.slice(Math.max(previous+1,start-300),headerEnd < 0 ? end : headerEnd);
          if (python) {
            const preceding = code.slice(0, code.lastIndexOf('\n', start - 1) + 1).trimEnd().split('\n');
            const decorators: string[] = [];
            while (preceding.length && preceding.at(-1)!.trim().startsWith('@')) decorators.unshift(preceding.pop()!);
            header = decorators.join('\n') + '\n' + code.slice(start, headerEnd < 0 ? end : headerEnd);
          }
          let found = role(match[2]!, header, file.path);
          if (!found && python && /@\s*\w+\s*\.\s*(?:get|post|put|patch|delete)\s*\(/.test(header)) found = {kind:'controller',declared:true};
          if (found) add(file,match[2]!,found.kind,start,end,found.declared,code);
        }
        const receivers = routerReceivers(parsed, framework);
        for (const pattern of routePatterns(framework)) for (const match of code.matchAll(pattern)) {
          const start = match.index!;
          if (framework === 'Spring' && match[1] === 'RequestMapping') {
            const brace = code.indexOf('{', start);
            if (/\b(?:class|interface)\b/.test(code.slice(start, brace < 0 ? start + 500 : brace))) continue;
          }
          if (framework === 'Django' && /\binclude\s*\(/.test(code.slice(start, code.indexOf(')', start) + 1))) { issue(file.path, 'unsupported'); continue; }
          if (framework === 'Express' || framework === 'Hono') {
            const argStart = start + match[0].length;
            const literal = [...parsed.strings].find(([at]) => at >= argStart && /^\s*$/.test(code.slice(argStart, at)));
            if (!literal || !/^\s*,/.test(code.slice(literal[0] + literal[1].length + 2))) continue;
          }
          if (['Express','Hono','FastAPI'].includes(framework) && !receivers.has(match[1]!)) { issue(file.path,'unsupported'); continue; }
          let end = code.indexOf(';',start); if (end < 0 || end-start > 3000) end = Math.min(code.length,start+500);
          if (python) { const next = code.indexOf('\n',start); if(next>=0) end=next; }
          const method = (match[2] ?? match[1] ?? '').replace(/^(Http|Map)/,'').replace(/Mapping$/,'').toUpperCase();
          // A source location names the registration without exposing path literals or fabricating mounted prefixes.
          const route = add(file,`${method} · ${posix.basename(file.path)}:${lineAt(file.content,start)}`,'endpoint',start,end,true,code);
          if (!route) continue;
          let handler = entities.find(e => e.path === file.path && e.node.kind === 'controller' && e.start <= start && e.end >= start);
          if (!handler && python && framework === 'FastAPI') handler = entities.find(e => e.path === file.path && e.node.kind === 'controller' && e.start > start);
          if (handler) topology.edges.push({from:route.node.id,to:handler.node.id,kind:'reference',evidence:'declared',source:route.node.source,atRisk:false});
        }
      }
      const bySymbol = new Map<string, Entity[]>();
      for (const e of entities.filter(e => e.node.kind !== 'endpoint')) bySymbol.set(e.symbol,[...(bySymbol.get(e.symbol) ?? []),e]);
      // Only explicit symbol-to-class registrations; factories, string tokens and runtime order remain unresolved.
      const bindings = new Map<string, Array<{implementation: string; path: string; at: number}>>();
      for (const [path, parsed] of parsedSources) {
        const patterns = path.endsWith('.cs') ? [/\bAdd(?:Scoped|Transient|Singleton)\s*<\s*(\w+)\s*,\s*(\w+)\s*>\s*\(/g]
          : path.endsWith('.php') ? [/->(?:bind|singleton|scoped)\s*\(\s*(\w+)::class\s*,\s*(\w+)::class/g]
          : /\.[cm]?[jt]sx?$/.test(path) ? [/\bprovide\s*:\s*(\w+)\s*,\s*useClass\s*:\s*(\w+)/g] : [];
        for (const pattern of patterns) for (const match of parsed.code.matchAll(pattern)) {
          bindings.set(match[1]!, [...(bindings.get(match[1]!) ?? []), {implementation:match[2]!,path,at:match.index!}]);
        }
      }
      for (const [contract, entries] of bindings) {
        if (entries.length !== 1) { for (const entry of entries) issue(entry.path,'unsupported'); continue; }
        const entry = entries[0]!;
        const from = bySymbol.get(contract), to = bySymbol.get(entry.implementation);
        if (from?.length !== 1 || to?.length !== 1) { issue(entry.path,'unsupported'); continue; }
        if (from[0] === to[0]) continue;
        if (sourceEdgeCount >= 4000) { issue(entry.path,'limit'); continue; }
        sourceEdgeCount++;
        topology.edges.push({from:from[0]!.node.id,to:to[0]!.node.id,kind:'reference',evidence:'declared',source:`${entry.path}:${lineAt(parsedSources.get(entry.path)!.code,entry.at)}`,atRisk:false});
      }
      const imports = new Map([...parsedSources].map(([path, parsed]) => [path, importTargets(path, parsed, entities, root)]));
      for (const from of entities) {
        const references = new Set(from.body.match(/[A-Za-z_$][\w$]*/g) ?? []);
        for (const symbol of references) {
          const targets = imports.get(from.path)?.get(symbol) ?? bySymbol.get(symbol) ?? [];
          if (targets.length > 1) { issue(from.path,'unsupported'); continue; }
          const to = targets[0];
          if (!to || to === from || from.node.kind === 'model') continue;
          if (sourceEdgeCount >= 4000) { issue(from.path, 'limit'); break; }
          if (topology.edges.some(e => e.from === from.node.id && e.to === to.node.id)) continue;
          sourceEdgeCount++;
          topology.edges.push({from:from.node.id,to:to.node.id,kind:'reference',evidence:'inferred',source:from.node.source,atRisk:false});
        }
      }
    }
  }
}
