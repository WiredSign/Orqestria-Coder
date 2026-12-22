import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderSecurityMap } from '../app/securityMap';
import type { SecurityAppSurface } from '../src/client/api';

beforeEach(() => { localStorage.setItem('orqestria.locale', 'en'); });
const graph = {
  projectId: 'p', projectName: 'Shop', issues: [{ source: 'compose.yaml', code: 'unsupported' }],
  nodes: [
    { id: 'api', name: 'orders-api', kind: 'service', tech: null, packages: [], exposure: 'host', findingIds: [], severity: null, source: 'compose.yaml', evidence: 'declared' },
    { id: 'api/backend', parentId: 'api', kind: 'backend', tech: 'Express', packages: ['express'], exposure: 'unknown', findingIds: ['f'], severity: 'high', source: 'apps/api/package.json', evidence: 'inferred' },
    { id: 'db', name: 'orders-db', kind: 'database', tech: 'PostgreSQL', packages: [], exposure: 'unknown', findingIds: [], severity: null, source: 'compose.yaml', evidence: 'declared' },
    { id: 'other', name: 'analytics', kind: 'service', tech: null, packages: [], exposure: 'unknown', findingIds: [], severity: null },
  ],
  edges: [{ from: 'api', to: 'db', kind: 'dependency', evidence: 'declared', source: 'compose.yaml', atRisk: true }],
} as unknown as SecurityAppSurface;
const render = () => renderSecurityMap({ surfaces: [graph], findings: [], projectId: 'p', onSelectProject: vi.fn(), severityLabel: s => s, renderFinding: () => document.createElement('div') })!;

describe('service topology navigation', () => {
  it('starts with aggregate service risk, drills into layers and returns to overview', () => {
    const root = render();
    expect(root.querySelectorAll('.sec-map-node')).toHaveLength(3);
    expect(root.querySelector('[data-id="api"]')?.classList.contains('is-affected')).toBe(true);
    expect(root.textContent).toContain('Partial map');
    root.querySelector<HTMLButtonElement>('[data-testid="security-map-open-service"]')!.click();
    expect(root.querySelector('[data-id="api/backend"]')).not.toBeNull();
    expect(root.querySelector('[data-id="other"]')).toBeNull();
    expect(root.textContent).toContain('apps/api/package.json');
    root.querySelector<HTMLButtonElement>('[data-testid="security-map-overview"]')!.click();
    expect(root.querySelectorAll('.sec-map-node')).toHaveLength(3);
  });
  it('explains configured dependencies and host ports without claiming public reachability', () => {
    const root = render();
    root.querySelector<HTMLButtonElement>('[data-id="api"]')!.click();
    const text = root.querySelector('[data-testid="security-surface-panel"]')!.textContent;
    expect(text).toContain('Host port configured');
    expect(text).toContain('Declared dependency');
    expect(text).toContain('compose.yaml');
    expect(text).not.toContain('Anyone on the internet');
    root.querySelector<HTMLButtonElement>('[data-id="db"]')!.click();
    expect(root.textContent).toContain('Reachability unknown');
  });
  it('filters without leaving dangling edges and restores the graph when cleared', () => {
    const root = render();
    const search = root.querySelector<HTMLInputElement>('input[type="search"]')!;
    search.value = 'analytics'; search.dispatchEvent(new Event('input'));
    expect(root.querySelectorAll('.sec-map-node')).toHaveLength(1);
    expect(root.querySelectorAll('.sec-map-edge')).toHaveLength(0);
    search.value = ''; search.dispatchEvent(new Event('input'));
    expect(root.querySelectorAll('.sec-map-node')).toHaveLength(3);
    root.querySelector<HTMLButtonElement>('[data-id="api"]')!.click();
    root.querySelector<HTMLButtonElement>('[data-testid="security-map-focus"]')!.click();
    expect(root.querySelector('[data-id="other"]')).toBeNull();
  });
});

it('shows coverage diagnostics even when no component could be detected', () => {
  const root = renderSecurityMap({ surfaces: [{ ...graph, nodes: [], edges: [] }], findings: [], projectId: 'p', onSelectProject: vi.fn(), severityLabel: s => s, renderFinding: () => document.createElement('div') })!;
  expect(root.textContent).toContain('Partial map');
  expect(root.textContent).toContain('compose.yaml');
});

it('finds a service by a technology in its collapsed layers', () => {
  const root = render();
  const search = root.querySelector<HTMLInputElement>('input[type="search"]')!;
  search.value = 'Express'; search.dispatchEvent(new Event('input'));
  expect(root.querySelector('[data-id="api"]')).not.toBeNull();
  expect(root.querySelectorAll('.sec-map-node')).toHaveLength(1);
});

it('renders a large cyclic dependency graph without hiding services or losing finite positions', () => {
  const nodes = Array.from({ length: 30 }, (_, i) => ({ ...graph.nodes[0]!, id: `s${i}`, name: `service-${i}` }));
  const edges = nodes.map((n, i) => ({ from: n.id, to: nodes[(i + 1) % nodes.length]!.id, kind: 'dependency' as const, atRisk: false }));
  const root = renderSecurityMap({ surfaces: [{ ...graph, nodes, edges }], projectId: 'p', findings: [], onSelectProject: vi.fn(), severityLabel: s => s, renderFinding: () => document.createElement('div') })!;
  expect(root.querySelectorAll('.sec-map-node')).toHaveLength(30);
  expect(root.querySelector('.sec-map__canvas')?.getAttribute('style')).not.toMatch(/NaN|Infinity/);
  expect(root.querySelectorAll('.sec-map-edge')).toHaveLength(30);
});

it('keeps real connection evidence in the details when search hides the neighbouring node', () => {
  const root = render();
  const search = root.querySelector<HTMLInputElement>('input[type="search"]')!;
  search.value = 'PostgreSQL'; search.dispatchEvent(new Event('input'));
  expect(root.querySelectorAll('.sec-map-node')).toHaveLength(1);
  expect(root.querySelector('[data-testid="security-surface-panel"]')?.textContent).toContain('orders-api');
});

it('distinguishes configured endpoints from startup dependencies and observed traffic', () => {
  const root = renderSecurityMap({ surfaces: [{ ...graph, edges: [
    ...graph.edges,
    { from: 'api', to: 'db', kind: 'flow', evidence: 'declared', source: 'compose.yaml', atRisk: true },
  ] }], findings: [], projectId: 'p', onSelectProject: vi.fn(), severityLabel: s => s, renderFinding: () => document.createElement('div') })!;
  root.querySelector<HTMLButtonElement>('[data-id="api"]')!.click();
  expect(root.textContent).toContain('Configured connection');
  expect(root.textContent).toContain('does not confirm live traffic');
});

it('opens source layers separately from technologies and explains references without claiming live calls', () => {
  const codeNodes = [
    { ...graph.nodes[1]!, id:'api/code:controller', name:'OrderController', kind:'controller', tech:'Laravel', packages:[], findingIds:[], severity:null, source:'app/OrderController.php:7' },
    { ...graph.nodes[1]!, id:'api/code:service', name:'OrderService', kind:'logic', tech:'Laravel', packages:[], findingIds:[], severity:null, source:'app/OrderService.php:5' },
  ] as unknown as SecurityAppSurface['nodes'];
  const root = renderSecurityMap({surfaces:[{...graph,nodes:[...graph.nodes,...codeNodes],edges:[...graph.edges,{from:'api/code:controller',to:'api/code:service',kind:'reference',evidence:'inferred',source:'app/OrderController.php:7',atRisk:false}]}],findings:[],projectId:'p',onSelectProject:vi.fn(),severityLabel:s=>s,renderFinding:()=>document.createElement('div')})!;
  root.querySelector<HTMLButtonElement>('[data-testid="security-map-open-service"]')!.click();
  expect(root.textContent).toContain('Application code');
  expect(root.querySelector('[data-id="api/backend"]')).toBeNull();
  expect(root.textContent).toContain('Source reference');
  expect(root.textContent).toContain('app/OrderController.php:7');
  root.querySelector<HTMLButtonElement>('[data-testid="security-map-technologies"]')!.click();
  expect(root.querySelector('[data-id="api/backend"]')).not.toBeNull();
  expect(root.querySelector('[data-id="api/code:controller"]')).toBeNull();
});

it('offers a separate module view even without framework layers and keeps technologies separate',()=>{
 const module={...graph.nodes[1]!,id:'api/module:main',kind:'module',name:'main.go',tech:'Go',source:'cmd/main.go',packages:[],findingIds:[],severity:null};
 const root=renderSecurityMap({surfaces:[{...graph,nodes:[...graph.nodes,module] as SecurityAppSurface['nodes']}],findings:[],projectId:'p',onSelectProject:vi.fn(),severityLabel:s=>s,renderFinding:()=>document.createElement('div')})!;
 root.querySelector<HTMLButtonElement>('[data-testid="security-map-open-service"]')!.click();
 expect(root.querySelector('[data-id="api/module:main"]')).not.toBeNull();
 expect(root.textContent).toContain('Source modules');
 expect(root.querySelector('[data-id="api/backend"]')).toBeNull();
 root.querySelector<HTMLButtonElement>('[data-testid="security-map-technologies"]')!.click();
 expect(root.querySelector('[data-id="api/module:main"]')).toBeNull();
 expect(root.querySelector('[data-id="api/backend"]')).not.toBeNull();
});
it('names shared modules from other projects in the source detail panel',()=>{
 const a={...graph.nodes[1]!,id:'api/main',kind:'module',name:'main.ts',packages:[],findingIds:[],severity:null};
 const b={...a,id:'other/shared',parentId:'other',name:'shared.ts'};
 const root=renderSecurityMap({surfaces:[{...graph,nodes:[...graph.nodes,a,b] as SecurityAppSurface['nodes'],edges:[{from:a.id,to:b.id,kind:'reference',atRisk:false}]}],findings:[],projectId:'p',onSelectProject:vi.fn(),severityLabel:s=>s,renderFinding:()=>document.createElement('div')})!;
 root.querySelector<HTMLButtonElement>('[data-id="api"]')!.click();
 root.querySelector<HTMLButtonElement>('[data-testid="security-map-open-service"]')!.click();
 expect(root.querySelector('[data-testid="security-surface-panel"]')?.textContent).toContain('main.ts → shared.ts');
});

it('introduces readable roles and overview groups while preserving technical names and navigation',()=>{
 const root=renderSecurityMap({surfaces:[{...graph,nodes:[...graph.nodes,
  {...graph.nodes[0]!,id:'web',name:'storefront',tech:null},
  {...graph.nodes[1]!,id:'web/ui',parentId:'web',kind:'frontend',tech:'React',findingIds:[],severity:null},
 ]}],findings:[],projectId:'p',onSelectProject:vi.fn(),severityLabel:s=>s,renderFinding:()=>document.createElement('div')})!;
 expect(root.querySelector('[data-id="web"] strong')?.textContent).toBe('Web interface');
 expect(root.querySelector('[data-id="web"]')?.textContent).toContain('storefront');
 expect(root.querySelector('[data-id="api"] strong')?.textContent).toBe('Backend API');
 expect(root.querySelectorAll('.sec-map__group')).toHaveLength(4);
 const search=root.querySelector<HTMLInputElement>('input[type="search"]')!;
 search.value='Web interface';search.dispatchEvent(new Event('input'));
 expect(root.querySelectorAll('.sec-map-node')).toHaveLength(1);
 root.querySelector<HTMLButtonElement>('[data-id="web"]')!.click();
 root.querySelector<HTMLButtonElement>('[data-testid="security-map-open-service"]')!.click();
 expect(root.querySelector('[data-id="web/ui"]')).not.toBeNull();
 expect(root.querySelectorAll('.sec-map__group')).toHaveLength(0);
});
it('does not infer business purpose from service names and collapses technical evidence',()=>{
 const root=render(); root.querySelector<HTMLButtonElement>('[data-id="other"]')!.click();
 expect(root.querySelector('[data-id="other"] strong')?.textContent).toBe('Component');
 const panel=root.querySelector('[data-testid="security-surface-panel"]')!;
 expect(panel.textContent).toContain('What is this?');
 root.querySelector<HTMLButtonElement>('[data-id="api"]')!.click();
 const details=panel.querySelector<HTMLDetailsElement>('details.sec-map__technical');
 expect(details).not.toBeNull(); expect(details!.open).toBe(false);
 expect(details!.textContent).toContain('compose.yaml');
});
