import { getLocale, m } from '@orqestria/i18n';
import type { SecurityAppSurface, SecurityAppSurfaceKind, SecurityAppSurfaceNode, SecurityFindingView, SecuritySeverity } from '../src/client/api';
import { h, icon } from '../src/dom';

export interface SecurityMapOptions {
  surfaces: SecurityAppSurface[];
  findings: SecurityFindingView[];
  /** The page-wide project filter; null shows the project with the most affected parts. */
  projectId: string | null;
  onSelectProject: (projectId: string | null) => void;
  renderFinding: (finding: SecurityFindingView) => HTMLElement;
  severityLabel: (severity: SecuritySeverity) => string;
}

const CODE_KINDS = new Set<SecurityAppSurfaceKind>(['endpoint', 'controller', 'logic', 'repository', 'model']); // i18n-ignore

const KIND_LABEL: Record<SecurityAppSurfaceKind, () => string> = {
  module: m.security_map_kind_module,
  endpoint: m.security_map_kind_endpoint,
  controller: m.security_map_kind_controller,
  logic: m.security_map_kind_logic,
  repository: m.security_map_kind_repository,
  model: m.security_map_kind_model,
  service: m.security_map_kind_service,
  worker: m.security_map_kind_worker,
  queue: m.security_map_kind_queue,
  gateway: m.security_map_kind_gateway,
  internet: m.security_map_kind_internet,
  frontend: m.security_map_kind_frontend,
  backend: m.security_map_kind_backend,
  auth: m.security_map_kind_auth,
  database: m.security_map_kind_database,
  integration: m.security_map_kind_integration,
  cloud: m.security_map_kind_cloud,
};

const KIND_ICON: Record<SecurityAppSurfaceKind, string> = {
  module: 'bx-file',
  endpoint: 'bx-link',
  controller: 'bx-code-block',
  logic: 'bx-cog',
  repository: 'bx-layer',
  model: 'bx-data',
  service: 'bx-cube',
  worker: 'bx-cog',
  queue: 'bx-list-ul',
  gateway: 'bx-transfer',
  internet: 'bx-globe',
  frontend: 'bx-desktop',
  backend: 'bx-server',
  auth: 'bx-lock-alt',
  database: 'bx-data',
  integration: 'bx-plug',
  cloud: 'bx-cloud',
};

/** Left-to-right columns: the internet, what it reaches, then what those parts call. */
const KIND_COLUMN: Record<SecurityAppSurfaceKind, number> = {
  module: 0,
  endpoint: 0,
  controller: 1,
  logic: 2,
  repository: 3,
  model: 4,
  service: 1,
  worker: 2,
  queue: 3,
  gateway: 0,
  internet: 0,
  frontend: 1,
  backend: 2,
  auth: 3,
  database: 3,
  integration: 3,
  cloud: 3,
};

const SEVERITY_RANK: Record<SecuritySeverity, number> = { critical: 0, high: 1, medium: 2, low: 3 };
const SHOWN_FINDINGS = 3;
const ROW_HEIGHT = 96;

// Selection survives redraws of the page (scans, approvals) as long as the part still exists.
let selectedNodeId: string | null = null;

function pickSurface(surfaces: SecurityAppSurface[], projectId: string | null): SecurityAppSurface | null {
  if (projectId) return surfaces.find((s) => s.projectId === projectId) ?? null;
  const affected = (s: SecurityAppSurface) => s.nodes.filter((n) => n.findingIds.length > 0).length;
  return [...surfaces].sort((a, b) => affected(b) - affected(a))[0] ?? null;
}

function worstNode(nodes: SecurityAppSurfaceNode[]): SecurityAppSurfaceNode | null {
  return (
    nodes
      .filter((n) => n.severity)
      .sort((a, b) => SEVERITY_RANK[a.severity!] - SEVERITY_RANK[b.severity!])[0] ?? null
  );
}

function nodeName(node: SecurityAppSurfaceNode): string {
  if (node.id === 'unassigned') return m.security_map_unassigned();
  if (node.name) return node.name;
  return node.kind === 'integration' && node.tech ? node.tech : KIND_LABEL[node.kind]();
}

type OverviewRole = 'frontend' | 'backend' | 'application' | 'database' | 'queue' | 'worker' | 'gateway' | 'service';
type MapNode = SecurityAppSurfaceNode & { overviewRole?: OverviewRole };
const ROLE_LABEL: Record<OverviewRole, () => string> = {
  frontend: m.security_map_role_frontend, backend: m.security_map_kind_backend,
  application: m.security_map_role_application, database: m.security_map_kind_database,
  queue: m.security_map_kind_queue, worker: m.security_map_kind_worker,
  gateway: m.security_map_kind_gateway, service: m.security_map_role_service,
};
const ROLE_DESCRIPTION: Record<OverviewRole, () => string> = {
  frontend: m.security_map_about_frontend, backend: m.security_map_about_backend,
  application: m.security_map_about_application, database: m.security_map_about_database,
  queue: m.security_map_about_queue, worker: m.security_map_about_worker,
  gateway: m.security_map_about_gateway, service: m.security_map_about_service,
};
const GROUP_LABEL = [m.security_map_group_interface, m.security_map_group_services, m.security_map_group_data, m.security_map_group_other];
const roleGroup = (role: OverviewRole) => role === 'frontend' ? 0 : role === 'database' || role === 'queue' ? 2 : role === 'service' ? 3 : 1;
const displayName = (node: MapNode) => node.overviewRole ? ROLE_LABEL[node.overviewRole]() : nodeName(node);
function overviewRole(node: SecurityAppSurfaceNode, children: SecurityAppSurfaceNode[]): OverviewRole | undefined {
  if (node.id === 'unassigned') return undefined;
  if (['frontend','backend','database','queue','worker','gateway'].includes(node.kind)) return node.kind as OverviewRole;
  if (node.kind !== 'service') return undefined;
  const frontend = children.some(n => n.kind === 'frontend');
  const backend = children.some(n => n.kind === 'backend');
  return frontend && backend ? 'application' : frontend ? 'frontend' : backend ? 'backend' : 'service';
}

/** Dependency ranks for services; cycles stay in one column with enough vertical space. */
function layout(surface: SecurityAppSurface): { width: number; height: number; columns: number; headings: Array<{ x: number; label: string }>; at: Map<string, { x: number; y: number }> } {
  const column = new Map(surface.nodes.map(n => [n.id, KIND_COLUMN[n.kind]]));
  if (surface.nodes.some(n => n.name)) {
    const incoming = new Map(surface.nodes.map(n => [n.id, 0]));
    for (const e of surface.edges) incoming.set(e.to, (incoming.get(e.to) ?? 0) + 1);
    const queue = surface.nodes.filter(n => incoming.get(n.id) === 0).map(n => n.id);
    for (const n of surface.nodes) column.set(n.id, 0);
    for (let i = 0; i < queue.length; i++) {
      const id = queue[i]!;
      for (const e of surface.edges.filter(e => e.from === id)) {
        column.set(e.to, Math.min(4, Math.max(column.get(e.to) ?? 0, (column.get(id) ?? 0) + 1)));
        incoming.set(e.to, incoming.get(e.to)! - 1);
        if (incoming.get(e.to) === 0) queue.push(e.to);
      }
    }
  }
  const grouped = surface.nodes.some(n => (n as MapNode).overviewRole);
  if (grouped) for (const n of surface.nodes) column.set(n.id, roleGroup((n as MapNode).overviewRole ?? 'service'));
  const used = [...new Set(column.values())].sort((a, b) => a - b);
  const columns = used.map(col => surface.nodes.filter(n => column.get(n.id) === col));
  // Limit column height for unrelated services: distribute into a readable grid.
  if (!grouped && columns.length === 1 && surface.edges.length === 0 && surface.nodes.length > 6) {
    columns.splice(0, 1, ...Array.from({ length: 3 }, (_, i) => surface.nodes.filter((_, j) => j % 3 === i)));
  }
  const width = Math.max(440, columns.length * 260);
  const offset = grouped ? 38 : 0;
  const height = Math.max(3, ...columns.map(c => c.length)) * ROW_HEIGHT + offset;
  const at = new Map<string, { x: number; y: number }>();
  columns.forEach((nodes, ci) => nodes.forEach((node, ri) => at.set(node.id, {
    x: columns.length === 1 ? width / 2 : 110 + (ci * (width - 220)) / (columns.length - 1),
    y: offset + ((ri + 0.5) * (height - offset)) / nodes.length,
  })));
  const headings = grouped ? columns.map((nodes, i) => ({x: at.get(nodes[0]!.id)!.x, label: GROUP_LABEL[used[i]!]!()})) : [];
  return { width, height, columns: columns.length, headings, at };
}

function overview(surface: SecurityAppSurface): SecurityAppSurface {
  const namedComponents = surface.nodes.some(n => !n.parentId && n.name);
  return { ...surface, nodes: surface.nodes.filter(n => !n.parentId).map(n => {
    const members = [n, ...surface.nodes.filter(c => c.parentId === n.id)];
    return { ...n, overviewRole: namedComponents ? overviewRole(n, members.slice(1)) : undefined, tech: n.tech ?? ([...new Set(members.flatMap(c => c.tech ? [c.tech] : []))].slice(0, 2).join(' · ') || null), findingIds: [...new Set(members.flatMap(c => c.findingIds))], severity: worstNode(members)?.severity ?? null };
  }), edges: surface.edges.filter(e => surface.nodes.some(n => n.id === e.from && !n.parentId) && surface.nodes.some(n => n.id === e.to && !n.parentId)) };
}

const EXPOSURE_LABEL = {
  public: m.security_map_badge_public, internal: m.security_map_badge_internal,
  unknown: m.security_map_badge_unknown, host: m.security_map_badge_host, local: m.security_map_badge_local,
};
const EXPOSURE_TEXT = {
  public: m.security_map_exposure_public, internal: m.security_map_exposure_internal,
  unknown: m.security_map_exposure_unknown, host: m.security_map_exposure_host, local: m.security_map_exposure_local,
};

export function renderSecurityMap(options: SecurityMapOptions): HTMLElement | null {
  if (options.surfaces.length === 0) return null;
  const surface = pickSurface(options.surfaces, options.projectId);

  const head = h(
    'div',
    { class: 'sec-map__head' },
    h(
      'div',
      {},
      h('span', { class: 'sec-map__eyebrow' }, m.security_map_eyebrow()),
      h('h3', { class: 'sec-map__title' }, m.security_map_title()),
      h('p', { class: 'sec-map__lead' }, m.security_map_lead({ project: surface?.projectName ?? '' })),
    ),
  );
  if (options.surfaces.length > 1) {
    const select = h(
      'select',
      { class: 'sec-map__project', 'aria-label': m.security_map_project_label() },
      ...options.surfaces.map((s) => {
        const option = h('option', { value: s.projectId }, s.projectName);
        option.selected = s.projectId === surface?.projectId;
        return option;
      }),
    );
    select.addEventListener('change', () => options.onSelectProject(select.value));
    head.appendChild(select);
  }

  const section = h('section', { class: 'sec-section sec-map', 'data-testid': 'security-surface-map' }, head); // i18n-ignore
  if (surface?.issues?.length) {
    const messages = { invalid: m.security_map_issue_invalid, unsupported: m.security_map_issue_unsupported, limit: m.security_map_issue_limit, unscanned: m.security_map_issue_unscanned };
    section.appendChild(h('details', { class: 'sec-map__coverage' }, h('summary', {}, m.security_map_partial()),
      ...surface.issues.map(i => h('p', {}, messages[i.code]({ source: i.source })))));
  }
  if (!surface || surface.nodes.length === 0) {
    section.appendChild(h('div', { class: 'sec-empty' }, m.security_map_empty()));
    return section;
  }

  let parent: string | null = null;
  let focused = false;
  let view: 'code' | 'modules' | 'technologies' = 'code';
  let zoom = 1;
  const content = h('div', {});
  const search = h('input', { type: 'search', placeholder: m.security_map_search(), 'aria-label': m.security_map_search() });
  const back = h('button', { type: 'button', 'data-testid': 'security-map-overview' }, m.security_map_overview()); // i18n-ignore
  const focus = h('button', { type: 'button', 'data-testid': 'security-map-focus', 'aria-pressed': 'false' }, m.security_map_focus()); // i18n-ignore
  const title = h('strong', { class: 'sec-map__breadcrumb' });
  const zoomButton = (label: string, action: () => void) => {
    const button = h('button', { type: 'button', 'aria-label': label }, label);
    button.addEventListener('click', action);
    return button;
  };
  const draw = () => {
    back.hidden = !parent;
    title.textContent = parent ? nodeName(surface.nodes.find(n => n.id === parent)!) : m.security_map_overview();
    let shown = parent ? { ...surface, nodes: surface.nodes.filter(n => n.parentId === parent), edges: surface.edges } : overview(surface);
    const hasCode = Boolean(parent && shown.nodes.some(n => CODE_KINDS.has(n.kind)));
    const hasModules = Boolean(parent && shown.nodes.some(n => n.kind === 'module'));
    if (parent && view === 'code' && !hasCode) view = hasModules ? 'modules' : 'technologies';
    if (parent) shown = { ...shown, nodes: shown.nodes.filter(n => view === 'code' ? CODE_KINDS.has(n.kind) : view === 'modules' ? n.kind === 'module' : !CODE_KINDS.has(n.kind) && n.kind !== 'module') };
    const context = parent ? surface : shown;
    const anchor = shown.nodes.find(n => n.id === selectedNodeId) ?? worstNode(shown.nodes) ?? shown.nodes[0];
    const neighbours = new Set([anchor?.id, ...shown.edges.flatMap(e => e.from === anchor?.id ? [e.to] : e.to === anchor?.id ? [e.from] : [])]);
    const query = search.value.trim().toLocaleLowerCase(getLocale());
    const matches = (node: SecurityAppSurfaceNode) => [node, ...surface.nodes.filter(n => n.parentId === node.id)]
      .some(n => `${displayName(n)} ${nodeName(n)} ${n.tech ?? ''} ${n.source ?? ''} ${n.packages.join(' ')}`.toLocaleLowerCase(getLocale()).includes(query));
    shown = { ...shown, nodes: shown.nodes.filter(n => (!focused || neighbours.has(n.id)) && (!query || matches(n))) };
    const ids = new Set(shown.nodes.map(n => n.id));
    shown.edges = shown.edges.filter(e => ids.has(e.from) && ids.has(e.to));
    content.replaceChildren(renderGraph(shown, context, options, id => {
      parent = id; view = 'code'; focused = false; focus.setAttribute('aria-pressed', 'false'); search.value = ''; selectedNodeId = null; draw();
      back.focus();
    }, id => !parent && surface.nodes.some(n => n.parentId === id), zoom, () => { if (focused) draw(); }));
    if (parent) content.prepend(h('p', { class: 'sec-map__note' }, view === 'modules' ? m.security_map_modules_note() : view === 'code' ? m.security_map_code_note() : m.security_map_layer_note()));
    if (hasCode || hasModules) {
      const tabs = h('div', { class: 'sec-map__toolbar' });
      const choices = [
        ...(hasCode ? [['code', m.security_map_code()] as const] : []),
        ...(hasModules ? [['modules', m.security_map_modules()] as const] : []),
        ['technologies', m.security_map_technologies()] as const,
      ];
      for (const [key, label] of choices) {
        const button = h('button', { type: 'button', 'aria-pressed': String(view === key), 'data-testid': `security-map-${key}` }, label); // i18n-ignore
        button.addEventListener('click', () => { view = key; selectedNodeId = null; focused = false; focus.setAttribute('aria-pressed', 'false'); draw(); content.querySelector<HTMLButtonElement>(`[data-testid="security-map-${key}"]`)?.focus(); }); // i18n-ignore
        tabs.appendChild(button);
      }
      content.prepend(tabs);
    }
  };
  back.addEventListener('click', () => { selectedNodeId = parent; parent = null; focused = false; focus.setAttribute('aria-pressed', 'false'); draw(); content.querySelector<HTMLButtonElement>('.is-selected')?.focus(); });
  focus.addEventListener('click', () => { focused = !focused; focus.setAttribute('aria-pressed', String(focused)); draw(); });
  search.addEventListener('input', draw);
  const toolbar = h('div', { class: 'sec-map__toolbar' }, back, title, search, focus,
    zoomButton(m.security_map_zoom_out(), () => { zoom = Math.max(0.75, zoom - 0.25); draw(); }),
    zoomButton(m.security_map_zoom_in(), () => { zoom = Math.min(2, zoom + 0.25); draw(); }),
    zoomButton(m.security_map_zoom_reset(), () => { zoom = 1; draw(); }));
  section.append(toolbar, content);
  draw();
  return section;
}

function renderGraph(surface: SecurityAppSurface, context: SecurityAppSurface, options: SecurityMapOptions, open: (id: string) => void, hasLayers: (id: string) => boolean, zoom: number, onSelect: () => void): HTMLElement {
  if (!surface.nodes.length) return h('p', { class: 'sec-empty' }, m.security_map_no_match());
  const byId = new Map(surface.nodes.map((n) => [n.id, n]));
  if (!selectedNodeId || !byId.has(selectedNodeId)) selectedNodeId = worstNode(surface.nodes)?.id ?? surface.nodes[0]?.id ?? null;

  const { width, height, columns, headings, at } = layout(surface);
  const edgePaths = surface.edges
    .map((e) => {
      const a = at.get(e.from);
      const b = at.get(e.to);
      if (!a || !b) return '';
      const direction = Math.sign(b.x - a.x) || 1;
      const start = a.x + direction * 88 / zoom;
      const end = b.x - (a.x === b.x ? -1 : direction) * 96 / zoom;
      const mid = a.x === b.x ? a.x + 150 / zoom : (start + end) / 2;
      const cls = ['sec-map-edge', `sec-map-edge--${e.kind}`, e.atRisk ? 'is-at-risk' : '', e.evidence === 'inferred' ? 'is-inferred' : ''].join(' ').trim(); // i18n-ignore
      return `<path class="${cls}" marker-end="url(#sec-map-arrow)" d="M ${start} ${a.y} C ${mid} ${a.y}, ${mid} ${b.y}, ${end} ${b.y}" vector-effect="non-scaling-stroke"/>`; // i18n-ignore
    })
    .join('');

  const canvas = h('div', { class: 'sec-map__canvas', style: `--sec-map-ratio:${width} / ${height};--sec-map-cols:${columns};width:${width * zoom}px;height:${height * zoom}px` }); // i18n-ignore
  const svg = h('div', { class: 'sec-map__edges' });
  svg.innerHTML = `<svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true"><defs><marker id="sec-map-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 1 1 L 9 5 L 1 9" fill="none" stroke="context-stroke" stroke-width="1.5"/></marker></defs>${edgePaths}</svg>`; // i18n-ignore
  canvas.appendChild(svg);

  const panel = h('aside', { class: 'sec-map__panel', 'data-testid': 'security-surface-panel', 'aria-live': 'polite' }); // i18n-ignore
  const buttons: HTMLButtonElement[] = [];
  const showPanel = (id: string) => {
    panel.replaceChildren(...renderPanel(context, byId.get(id)!, options));
    if (hasLayers(id)) {
      const explore = h('button', { type: 'button', class: 'sec-map__explore', 'data-testid': 'security-map-open-service' }, m.security_map_open_service()); // i18n-ignore
      explore.addEventListener('click', () => open(id));
      panel.insertBefore(explore, panel.children[1] ?? null);
    }
  };
  const select = (id: string): void => {
    selectedNodeId = id;
    for (const b of buttons) { b.classList.toggle('is-selected', b.dataset.id === id); b.setAttribute('aria-pressed', String(b.dataset.id === id)); }
    showPanel(id);
    onSelect();
  };

  const ordered = headings.length ? [...surface.nodes].sort((a, b) => at.get(a.id)!.x - at.get(b.id)!.x || at.get(a.id)!.y - at.get(b.id)!.y) : surface.nodes;
  let lastColumn: number | undefined;
  for (const node of ordered) {
    const pos = at.get(node.id)!;
    if (headings.length && lastColumn !== pos.x) {
      const heading = headings.find(h => h.x === pos.x)!;
      canvas.appendChild(h('div', {class: 'sec-map__group', style: `left:${heading.x / width * 100}%`}, heading.label)); // i18n-ignore
      lastColumn = pos.x;
    }
    const affected = node.findingIds.length > 0;
    const button = h(
      'button',
      {
        type: 'button',
        class: ['sec-map-node', affected ? 'is-affected' : '', node.id === selectedNodeId ? 'is-selected' : ''].join(' ').trim(), // i18n-ignore
        'data-kind': node.kind,
        'aria-pressed': String(node.id === selectedNodeId),
        'data-id': node.id,
        style: `--x:${((pos.x / width) * 100).toFixed(2)}%;--y:${((pos.y / height) * 100).toFixed(2)}%`, // i18n-ignore
      },
      h('span', { class: 'sec-map-node__icon' }, icon(KIND_ICON[node.kind])),
      h(
        'span',
        { class: 'sec-map-node__text' },
        h('strong', { title: nodeName(node) }, node.kind === 'module' ? nodeName(node).split('/').at(-1)! : displayName(node)),
        (node as MapNode).overviewRole && node.name ? h('span', {title: node.name}, node.name) : null,
        node.kind === 'module' && node.name?.includes('/') ? h('span', { title: node.name }, node.name.slice(0, node.name.lastIndexOf('/'))) : null,
        node.tech && node.kind !== 'integration' ? h('span', {}, CODE_KINDS.has(node.kind) ? `${KIND_LABEL[node.kind]()} · ${node.tech}` : node.tech) : null,
      ),
      node.severity ? h('span', { class: `sec-badge sec-badge--${node.severity}` }, options.severityLabel(node.severity)) : null, // i18n-ignore
    ) as HTMLButtonElement;
    button.addEventListener('click', () => select(node.id));
    buttons.push(button);
    canvas.appendChild(button);
  }

  const legend = h(
    'div',
    { class: 'sec-map__legend' },
    h('span', { class: 'sec-map__legend-item sec-map__legend-item--risk' }, m.security_map_legend_risk()),
    h('span', { class: 'sec-map__legend-item sec-map__legend-item--flow' }, m.security_map_legend_flow()),
    h('span', { class: 'sec-map__legend-item sec-map__legend-item--hosts' }, m.security_map_dependency()),
    h('span', { class: 'sec-map__legend-item sec-map__legend-item--configured' }, m.security_map_configured_connection()),
    surface.edges.some(e => e.kind === 'reference') ? h('span', { class: 'sec-map__legend-item sec-map__legend-item--flow' }, m.security_map_reference()) : null,
  );

  if (selectedNodeId) showPanel(selectedNodeId);
  else panel.replaceChildren(h('p', { class: 'sec-map__all-clean' }, icon('bx-check-shield'), h('span', {}, m.security_map_all_clean({ project: surface.projectName }))));

  return h('div', { class: 'sec-map__body' }, h('div', { class: 'sec-map__stage', tabindex: '0', 'aria-label': m.security_map_title() }, canvas, legend), panel);
}

function renderPanel(surface: SecurityAppSurface, node: SecurityAppSurfaceNode, options: SecurityMapOptions): HTMLElement[] {
  const findings = node.findingIds
    .map((id) => options.findings.find((f) => f.id === id))
    .filter((f): f is SecurityFindingView => Boolean(f))
    .sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);
  // One step per package: the highest fixed version clears every advisory it has.
  const fixes = new Map<string, SecurityFindingView>();
  for (const f of findings) {
    const known = fixes.get(f.packageName);
    const newer = f.fixedVersion && (!known?.fixedVersion || f.fixedVersion.localeCompare(known.fixedVersion, undefined, { numeric: true }) > 0);
    if (!known || newer) fixes.set(f.packageName, f);
  }
  const block = (title: string, ...body: Array<HTMLElement | string | null>) =>
    h('div', { class: 'sec-map__block' }, h('h4', {}, title), ...body);

  const header = h(
    'div',
    { class: 'sec-map__panel-head' },
    h('span', { class: 'sec-map-node__icon' }, icon(KIND_ICON[node.kind])),
    h('div', {}, h('strong', {}, displayName(node)), (node as MapNode).overviewRole && node.name ? h('span', {}, node.name) : null, node.tech ? h('span', {}, CODE_KINDS.has(node.kind) ? `${KIND_LABEL[node.kind]()} · ${node.tech}` : node.tech) : null),
    h(
      'span',
      { class: `sec-map__exposure sec-map__exposure--${node.exposure}` }, // i18n-ignore
      EXPOSURE_LABEL[node.exposure](),
    ),
  );

  if (node.kind === 'internet') return [header];

  const blocks: HTMLElement[] = [header];
  const role = (node as MapNode).overviewRole;
  if (role) blocks.push(block(m.security_map_about(), h('p', {}, ROLE_DESCRIPTION[role]()),
    node.kind === 'service' && role !== 'service' ? h('p', {class: 'sec-map__note'}, m.security_map_role_inferred()) : null));
  const technical = h('details', {class: 'sec-map__technical'}, h('summary', {}, m.security_map_technical()));
  if (node.source) technical.appendChild(block(m.security_map_source(), h('p', {}, node.source),
    h('p', {}, node.kind === 'module' ? m.security_map_modules_note() : CODE_KINDS.has(node.kind) ? (node.evidence === 'declared' ? m.security_map_code_declared() : m.security_map_code_inferred()) : node.evidence === 'declared' ? m.security_map_evidence_declared() : m.security_map_evidence_inferred())));
  const edges = surface.edges.filter(e => e.from === node.id || e.to === node.id);
  if (edges.length) blocks.push(block(m.security_map_related(), ...edges.map(e => {
    const from = surface.nodes.find(n => n.id === e.from);
    const to = surface.nodes.find(n => n.id === e.to);
    return h('p', {}, `${from ? nodeName(from) : ''} → ${to ? nodeName(to) : ''} · ${e.kind === 'reference' ? m.security_map_reference() : e.kind === 'dependency' ? (e.evidence === 'inferred' ? m.security_map_dependency_inferred() : m.security_map_dependency()) : e.evidence === 'declared' ? (to?.kind === 'database' ? m.security_map_connection_database() : to?.kind === 'queue' ? m.security_map_connection_queue() : m.security_map_configured_connection()) : m.security_map_evidence_inferred()}`, null);
  })));
  if (edges.length) technical.appendChild(block(m.security_map_panel_connected(),
    ...edges.map(e => h('p', {}, `${surface.nodes.find(n => n.id === e.from) ? nodeName(surface.nodes.find(n => n.id === e.from)!) : ''} → ${surface.nodes.find(n => n.id === e.to) ? nodeName(surface.nodes.find(n => n.id === e.to)!) : ''}`, e.source ? h('small', {}, e.source) : null)),
    edges.some(e => e.kind === 'dependency') ? h('p', {}, m.security_map_dependency_note()) : null,
    edges.some(e => e.kind === 'flow' && e.evidence === 'declared') ? h('p', {}, m.security_map_configured_connection_note()) : null));
  if (findings.length === 0) {
    blocks.push(h('p', { class: 'sec-map__all-clean' }, icon('bx-check-shield'), h('span', {}, m.security_map_clean())));
  } else {
    const hidden = findings.length - SHOWN_FINDINGS;
    blocks.push(
      block(
        m.security_map_panel_vulns(),
        ...findings.slice(0, SHOWN_FINDINGS).map((f) => options.renderFinding(f)),
        hidden > 0 ? h('p', { class: 'sec-map__more' }, m.security_map_more_vulns({ count: hidden })) : null,
      ),
    );
  }
  if (!edges.length) blocks.push(block(m.security_map_related(), h('p', {}, m.security_map_connected_none())));
  blocks.push(block(m.security_map_panel_exposure(), h('p', {}, EXPOSURE_TEXT[node.exposure]())));
  if (findings.length > 0) {
    blocks.push(
      block(
        m.security_map_panel_fix(),
        h(
          'ul',
          { class: 'sec-map__fixes' },
          ...[...fixes.values()].map((f) =>
            h(
              'li',
              {},
              f.fixedVersion
                ? m.security_map_fix_update({ pkg: f.packageName, from: f.installedVersion, to: f.fixedVersion })
                : m.security_map_fix_none({ pkg: f.packageName }),
            ),
          ),
        ),
      ),
    );
  }
  if (node.packages.length > 0) {
    technical.appendChild(block(m.security_map_panel_packages(), h('div', { class: 'sec-map__packages' }, ...node.packages.map((p) => h('span', { class: 'sec-chip' }, p)))));
  }
  if (technical.children.length > 1) blocks.push(technical);
  return blocks;
}
