/**
 * Knowledge Base page — ContentTrail's KB list and document card (CONTENTTRAIL-AUDIT.md item 11)
 * re-implemented for project documents: live FTS search instead of a page reload, a revision
 * history with diffs, agent proposals against human-edited documents, the consistency check, and
 * ContentTrail's knowledge graph, with each document's own graph as its thumbnail (knowledgeGraph.ts).
 * A document lists the developments that wrote it and those built on it, each a link to the Git page.
 */
import { m } from '@orqestria/i18n';
import { ApiError, type GitDevelopmentRef, type GitDocumentDevelopments, type OrqestriaClient, type KnowledgeDiff, type KnowledgeDocument, type KnowledgeDocumentDetail, type KnowledgeGraph, type KnowledgeRevision } from '../src/client/api';
import { h, icon } from '../src/dom';
import { renderMarkdown } from '../src/markdown';
import { renderAvatar } from '../src/render/card';
import { createRichEditor } from '../src/richEditor';
import { attachmentImage, showLightbox } from './attachments';
import { renderMessageFiles } from './hubAttachments';
import { timeAgo } from './dashboard';
import { documentHref } from './appLinks';
import { gitCommitHref, gitItemHref } from './gitLinks';
import { developmentTitle } from './gitPanel';
import { drawDocumentThumbnail, mountKnowledgeGraph, type KnowledgeGraphView } from './knowledgeGraph';

/** The canonical key of the project's go-live rules (packages/server/src/knowledge.ts OPERATIONS_KEY). */
const RULES_KEY = 'project:operations'; // i18n-ignore: a document key
const GOALS_KEY = 'project:goals'; // i18n-ignore: a document key

/** Over the go-live rules: the limits code keeps whatever they say, and the steps Orqestria always takes. */
function rulesNote(): HTMLElement {
  const list = (title: string, lines: string[]) => h('div', { class: 'kb-rules__part' }, h('strong', {}, title), h('ul', {}, ...lines.map((line) => h('li', {}, line))));
  return h('div', { class: 'kb-alert kb-alert--rules', role: 'note' },
    list(m.knowledge_rules_limits_title(), [m.knowledge_rules_limit_money(), m.knowledge_rules_limit_dns(), m.knowledge_rules_limit_data(), m.knowledge_rules_limit_first_live()]),
    // Watching the live app (three checks before an outage, a closer watch after a publish) comes with O2, and its lines with it.
    list(m.knowledge_rules_mechanics_title(), [m.knowledge_rules_mechanic_test_first()]));
}

/** Each type's label is read in the current locale. */
const typeEntry = (label: () => string, iconName: string, tone?: string): { label: string; icon: string; tone?: string } => ({
  get label() {
    return label();
  },
  icon: iconName,
  ...(tone ? { tone } : {}),
});

export const DOC_TYPES: Record<string, { label: string; icon: string; tone?: string }> = {
  spec: typeEntry(m.knowledge_type_spec, 'bx-detail'),
  architecture: typeEntry(m.knowledge_type_architecture, 'bx-buildings'),
  adr: typeEntry(m.knowledge_type_adr, 'bx-check-square', 'adr'),
  ux: typeEntry(m.knowledge_type_ux, 'bx-palette'),
  impl_plan: typeEntry(m.knowledge_type_impl_plan, 'bx-list-check'),
  impl_note: typeEntry(m.knowledge_type_impl_note, 'bx-code-alt'),
  bug: typeEntry(m.knowledge_type_bug, 'bx-bug', 'bug'),
  spike: typeEntry(m.knowledge_type_spike, 'bx-bulb', 'spike'),
  plan: typeEntry(m.knowledge_type_plan, 'bx-network-chart'),
  note: typeEntry(m.knowledge_type_note, 'bx-note', 'note'),
  // Written by Orqestria when a development is integrated (server devlog.ts).
  devlog: typeEntry(m.knowledge_type_devlog, 'bx-receipt', 'devlog'),
};
/** A document of no known type. Like the types' icons, never one a menu item uses (knowledgeIcons.test.ts). */
export const DOC_FALLBACK_ICON = 'bx-file-blank';

export interface KnowledgePageDeps {
  client: OrqestriaClient;
  projectId: string | null;
  openWorkItem: (workItemId: string) => void;
  /** Opens an Agent Hub conversation (a revision's chat). */
  openConversation: (conversationId: string) => void;
  /** Opens an agent's profile (a revision's lead agent). */
  openAgent: (agentId: string) => void;
}

interface State {
  projectId: string | null;
  query: string;
  docType: string;
  purpose: string;
  openDocumentId: string | null;
  openVersion: number | null;
  showConsistency: boolean;
  view: 'list' | 'graph';
  /** The document the graph view centres on when it opens. */
  focusDocumentId: string | null;
}

const state: State = { projectId: null, query: '', docType: '', purpose: '', openDocumentId: null, openVersion:null, showConsistency: false, view: 'list', focusDocumentId: null };

const typeLabel = (docType: string) => DOC_TYPES[docType]?.label ?? docType;

function pill(text: string, tone: string, iconName?: string): HTMLElement {
  return h('span', { class: `kb-pill kb-pill--${tone}` }, iconName ? icon(iconName) : null, text);
}

/** Search snippets mark matches with [[ ]]; they become <mark> elements, never HTML. */
function snippet(text: string): HTMLElement {
  const p = h('p', { class: 'kb-desc' });
  for (const [i, part] of text.split(/\[\[|\]\]/).entries()) p.appendChild(i % 2 ? h('mark', {}, part) : document.createTextNode(part));
  return p;
}

function docIcon(docType: string): HTMLElement {
  const t = DOC_TYPES[docType] ?? DOC_TYPES.note!;
  return h('div', { class: `kb-icon${t.tone ? ` kb-icon--${t.tone}` : ''}`, 'aria-hidden': 'true' }, icon(t.icon));
}

/**
 * [ct] index.blade.php .graph-thumb-link: the document's icon gives way to its own graph (it, its
 * type, topics, work items and related documents) once the map is read; a click shows the
 * document in the knowledge graph. The icon stays when there is nothing to draw.
 */
function docThumb(doc: Pick<KnowledgeDocument, 'id' | 'docType' | 'title'>, graph: Promise<KnowledgeGraph | null>, showInGraph: (documentId: string) => void): HTMLElement {
  const placeholder = docIcon(doc.docType);
  void graph.then((g) => {
    const canvas = h('canvas', { width: 96, height: 96 });
    if (!g || !drawDocumentThumbnail(canvas, g, doc.id)) return;
    const button = h('button', { type: 'button', class: 'kb-icon kb-doc-thumb', title: m.knowledge_list_thumb_title(), 'aria-label': m.knowledge_list_thumb_label({ title: doc.title }) }, canvas);
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      showInGraph(doc.id);
    });
    placeholder.replaceWith(button);
  });
  return placeholder;
}

const purposeLabel = (purpose: string | undefined): string => ({reference:m.knowledge_purpose_reference,decision_record:m.knowledge_purpose_decision,observation:m.knowledge_purpose_observation,development_log:m.knowledge_purpose_log,unclassified:m.knowledge_purpose_unknown}[purpose ?? 'unclassified'] ?? m.knowledge_purpose_unknown)();
const isHistory = (doc: KnowledgeDocument) => ['observation','development_log'].includes(doc.reliability?.purpose ?? '');

function badges(doc: KnowledgeDocument): HTMLElement {
  return h('div', { class: 'kb-badges' },
    pill(DOC_TYPES[doc.docType]?.label ?? doc.docType, 'indigo'),
    pill(purposeLabel(doc.reliability?.purpose), 'gray'),
    pill(doc.reliability?.freshness === 'current' ? m.knowledge_fresh_current() : doc.reliability?.freshness === 'needs_review' ? m.knowledge_fresh_review() : m.knowledge_fresh_unknown(), doc.reliability?.freshness === 'needs_review' ? 'yellow' : 'gray'),
    doc.status === 'approved' ? pill(m.knowledge_badge_approved(), 'green', 'bx-check-circle') : pill(doc.status, 'gray'),
    doc.humanProtected ? pill(m.knowledge_badge_human(), 'fuchsia', 'bx-lock-alt') : null,
    doc.pendingProposals ? pill(m.knowledge_badge_proposals({ count: doc.pendingProposals }), 'yellow', 'bx-time-five') : null,
    doc.staleWorkItems ? pill(m.knowledge_badge_stale({ count: doc.staleWorkItems }), 'red', 'bx-error-circle') : null,
    doc.outdatedFlags ? pill(m.knowledge_badge_outdated(), 'red', 'bx-error-alt') : null,
  );
}

export function renderDiff(diff: KnowledgeDiff): HTMLElement {
  if (!diff.hunks.length) return h('p', { class: 'dash-muted' }, m.knowledge_diff_none());
  const pre = h('pre', { class: 'diff kb-diff', 'aria-label': m.knowledge_diff_label({ added: diff.added, removed: diff.removed }) });
  for (const hunk of diff.hunks) {
    pre.appendChild(h('span', { class: 'kb-diff__hunk' }, `@@ -${hunk.oldStart} +${hunk.newStart} @@\n`));
    for (const line of hunk.lines) {
      pre.appendChild(h('span', { class: line.op === '+' ? 'diff__add' : line.op === '-' ? 'diff__del' : '' }, `${line.op}${line.text}\n`));
    }
  }
  return h('div', {}, h('div', { class: 'dash-muted' }, `+${diff.added} −${diff.removed}${diff.truncated ? ` ${m.knowledge_diff_too_large()}` : ''}`), pre);
}

/** What a revision's provenance links to: the task, its chat and the lead agent's profile. */
export type ProvenanceDeps = Pick<KnowledgePageDeps, 'openWorkItem' | 'openConversation' | 'openAgent'>;

/** A link-styled button in the provenance list. */
function provenanceButton(title: string, open: () => void, ...content: Array<Node | string>): HTMLButtonElement {
  const button = h('button', { type: 'button', class: 'kb-provenance__link', title }, ...content);
  button.addEventListener('click', open);
  return button;
}

/**
 * Where a revision came from. What its provenance points at in the project links there: the task
 * it was written for, that task's Agent Hub chat, the lead agent (its profile) and the commit (the
 * Git page).
 */
export function provenanceList(rev: KnowledgeRevision, deps: ProvenanceDeps): HTMLElement {
  const p = rev.provenance;
  const links = rev.links;
  // [label, value, shown as code]
  const items: Array<[string, string | Node, boolean?]> = [];
  if (p.source === 'human') items.push([m.knowledge_provenance_edited_by(), String(p.editedBy ?? m.knowledge_provenance_a_person())]);
  if (p.acceptedBy) items.push([m.knowledge_provenance_accepted_by(), String(p.acceptedBy)]);
  const { workItem, chat, leadAgent } = links ?? { workItem: null, chat: null, leadAgent: null };
  if (workItem) items.push([m.knowledge_provenance_task(), provenanceButton(m.knowledge_provenance_open_task(), () => deps.openWorkItem(workItem.id), workItem.title)]);
  if (chat) items.push([m.knowledge_provenance_chat(), provenanceButton(m.knowledge_provenance_open_chat(), () => deps.openConversation(chat.conversationId), chat.title)]);
  if (leadAgent) {
    items.push([m.knowledge_provenance_lead(), provenanceButton(m.knowledge_provenance_open_agent({ name: leadAgent.name }), () => deps.openAgent(leadAgent.id),
      renderAvatar(leadAgent, leadAgent.name), leadAgent.name)]);
  }
  if (p.phase) items.push([m.knowledge_provenance_phase(), String(p.phase).replace(/_/g, ' ')]);
  if (p.reviews) items.push([m.knowledge_provenance_reviews(), String(p.reviews)]);
  if (p.artifactHash) items.push([m.knowledge_provenance_artifact(), String(p.artifactHash).slice(0, 12), true]);
  if (typeof p.commitSha === 'string' && p.commitSha) {
    items.push([m.knowledge_provenance_commit(), h('a', { href: gitCommitHref(p.commitSha), title: m.knowledge_provenance_open_commit() }, h('code', {}, p.commitSha.slice(0, 10)))]);
  }
  if (p.extractedFrom) items.push([m.knowledge_provenance_extracted_from(), String(p.extractedFrom).split(':')[0]!]);
  if (Array.isArray(p.contextRefs)) {
    // Run observations store only the document ID and version. Phase references also carry a key.
    const sources = p.contextRefs.flatMap((ref: unknown) => {
      if (!ref || typeof ref !== 'object') return [];
      const { canonicalKey, documentId, version } = ref as Record<string, unknown>;
      if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) return [];
      const prefix = typeof canonicalKey === 'string' ? canonicalKey.split(':', 1)[0]?.trim() : '';
      const name = prefix || (typeof documentId === 'string' ? documentId.trim() : '');
      return name ? [`${name} ${m.knowledge_developments_version({ version })}`] : [];
    });
    if (sources.length) items.push([m.knowledge_provenance_built_on(), sources.join(', ')]);
  }
  if (p.duplicateOf) items.push([m.knowledge_provenance_same_content(), String(p.duplicateOf).slice(0, 8)]);
  items.push([m.knowledge_provenance_content_hash(), rev.contentHash.slice(0, 12), true]);
  return h('ul', { class: 'kb-provenance' }, ...items.map(([k, v, code]) => h('li', {}, h('b', {}, k), code ? h('code', {}, v) : v)));
}

/**
 * "Developments": the work items that wrote or updated the document and those built on it (with the
 * version they used, and whether that is now stale), each a link to the Git page with its
 * development selected. An epic arrives as its subtasks, "Epic › Subtask". Null: the list could not be read.
 */
function developmentsSection(developments: GitDocumentDevelopments | null): HTMLElement {
  const section = h('section', { class: 'kb-developments' }, h('h3', { class: 'kb-section-title' }, m.knowledge_developments_title()));
  if (!developments) {
    section.append(h('p', { class: 'dash-muted' }, m.knowledge_developments_failed()));
    return section;
  }
  const item = (ref: GitDevelopmentRef, version: HTMLElement | null = null) =>
    h('li', {}, h('a', { href: gitItemHref(ref.workItemId), title: m.knowledge_developments_open() }, developmentTitle(ref)), version);
  const group = (label: string, items: HTMLElement[]) => {
    if (items.length) section.append(h('h4', { class: 'kb-subsection-title' }, label), h('ul', { class: 'kb-provenance kb-developments__list' }, ...items));
  };
  group(m.knowledge_developments_wrote(), developments.wrote.map((ref) => item(ref)));
  group(m.knowledge_developments_built_on(), developments.usedBy.map((ref) => item(ref, h('span', { class: `kb-developments__version${ref.stale ? ' is-stale' : ''}` },
    ref.stale ? m.knowledge_developments_version_stale({ version: ref.version }) : m.knowledge_developments_version({ version: ref.version })))));
  if (!developments.wrote.length && !developments.usedBy.length) section.append(h('p', { class: 'dash-muted' }, m.knowledge_developments_none()));
  return section;
}

export async function renderKnowledgePage(root: HTMLElement, deps: KnowledgePageDeps): Promise<void> {
  const { client, projectId } = deps;
  if (!projectId) {
    root.replaceChildren(h('div', { class: 'cai-empty-state' }, h('h2', {}, m.knowledge_no_project_title()), h('p', {}, m.knowledge_no_project_body())));
    return;
  }
  if (state.projectId !== projectId) Object.assign(state, { projectId, query: '', docType: '', purpose: '', openDocumentId: null, openVersion:null, view: 'list', focusDocumentId: null });
  if (state.openDocumentId) {
    root.replaceChildren(await documentView(root, deps, state.openDocumentId));
    return;
  }

  const search = h('input', { type: 'search', placeholder: m.knowledge_search_placeholder(), 'aria-label': m.knowledge_search_label(), value: state.query });
  const type = h('select', { 'aria-label': m.knowledge_type_filter_label() },
    h('option', { value: '' }, m.knowledge_type_filter_all()),
    ...Object.entries(DOC_TYPES).map(([id, t]) => h('option', { value: id }, t.label)));
  type.value = state.docType;
  const purpose = h('select', {'aria-label':m.knowledge_purpose_filter(),'data-knowledge-purpose':''},
    h('option',{value:''},m.knowledge_filter_all()), h('option',{value:'reference'},m.knowledge_purpose_reference()),
    h('option',{value:'decision_record'},m.knowledge_purpose_decision()),h('option',{value:'history'},m.knowledge_filter_history()),h('option',{value:'unclassified'},m.knowledge_purpose_unknown()));
  purpose.value=state.purpose;
  const sourceButton=h('button',{type:'button',class:'cai-button'},icon('bx-link'),m.knowledge_source_register());
  sourceButton.addEventListener('click',()=>openSourceRegistration(deps,()=>void renderKnowledgePage(root,deps)));

  const consistencyButton = h('button', { type: 'button', class: 'cai-button' }, icon('bx-check-shield'), m.knowledge_consistency_check());
  const newButton = h('button', { type: 'button', class: 'cai-button cai-button--dark' }, icon('bx-plus'), m.knowledge_new_document());
  const report = h('div', {});
  const list = h('ul', { class: 'kb-list', 'aria-live': 'polite' });
  // One read per render serves the thumbnails and the graph; a failed read keeps the list working.
  const graph = readGraph(client, projectId);
  let graphView: KnowledgeGraphView | null = null;
  const rerender = () => void renderKnowledgePage(root, deps);
  const showView = (view: State['view']) => {
    if (state.view === view) return;
    state.view = view;
    rerender();
  };
  const viewButton = (view: State['view'], iconName: string, text: string) => {
    const b = h('button', { type: 'button', 'aria-pressed': String(state.view === view) }, icon(iconName), text);
    b.addEventListener('click', () => showView(view));
    return b;
  };
  const showInGraph = (documentId: string) => {
    Object.assign(state, { view: 'graph', focusDocumentId: documentId });
    rerender();
  };
  const viewSwitch = h('div', { class: 'kb-view-switch', role: 'group', 'aria-label': m.knowledge_view_label() }, viewButton('list', 'bx-list-ul', m.knowledge_view_list()), viewButton('graph', 'bx-network-chart', m.knowledge_view_graph()));

  const fillGraph = async () => {
    const stage = h('div', { class: 'kg-stage', 'aria-busy': 'true' }, h('div', { class: 'kg-empty' }, icon('bx-network-chart'), h('p', {}, m.knowledge_graph_drawing())));
    list.replaceWith(stage);
    const g = await graph;
    if (!g || !g.documents) {
      stage.replaceChildren(h('div', { class: 'kg-empty', role: 'status' }, icon('bx-network-chart'),
        h('h3', {}, g ? m.knowledge_list_no_documents() : m.knowledge_graph_load_failed()),
        h('p', {}, g ? m.knowledge_graph_empty_hint() : m.knowledge_graph_failed_hint())));
      stage.removeAttribute('aria-busy');
      return;
    }
    graphView = mountKnowledgeGraph(g, {
      typeLabel,
      onOpenDocument: (documentId) => {
        state.openDocumentId = documentId;
        rerender();
      },
      onOpenWorkItem: deps.openWorkItem,
      onShowType: (docType) => {
        Object.assign(state, { docType, query: '', view: 'list' });
        rerender();
      },
      onSearchTopic: (topic) => {
        Object.assign(state, { query: topic, docType: '', view: 'list' });
        rerender();
      },
    });
    graphView.filter(state.query, state.docType);
    if (state.focusDocumentId) graphView.focus(`doc:${state.focusDocumentId}`);
    state.focusDocumentId = null;
    stage.replaceWith(graphView.element);
  };

  const fill = async () => {
    if (state.view === 'graph') {
      graphView?.filter(state.query, state.docType);
      return;
    }
    const docs = state.query.trim()
      ? (await client.searchKnowledge(projectId, state.query, state.docType || undefined)).map((hit) => ({ doc: hit.document, snippet: hit.snippet }))
      : (await client.knowledge(projectId, state.docType || undefined)).map((doc) => ({ doc, snippet: null as string | null }));
    const visible = docs.filter(({doc})=>!state.purpose || (state.purpose==='history' ? isHistory(doc) : (doc.reliability?.purpose ?? 'unclassified')===state.purpose));
    const rank=(doc:KnowledgeDocument)=>doc.reliability?.purpose==='reference'?0:doc.reliability?.purpose==='decision_record'?1:isHistory(doc)?3:2;
    visible.sort((a,b)=>rank(a.doc)-rank(b.doc));
    list.replaceChildren();
    if (!visible.length) {
      list.appendChild(h('li', { class: 'kb-row', style: 'cursor:default' }, h('div', { class: 'kb-info' },
        h('p', { class: 'kb-title' }, state.query ? m.knowledge_list_no_matches() : m.knowledge_list_no_documents()),
        h('p', { class: 'kb-desc' }, state.query ? m.knowledge_list_no_matches_hint() : m.knowledge_list_empty_hint()))));
      return;
    }
    for (const { doc, snippet: snip } of visible) {
      const row = h('li', { class: 'kb-row' },
        docThumb(doc, graph, showInGraph),
        h('div', { class: 'kb-info' }, h('p', { class: 'kb-title' }, h('button', { type: 'button', class: 'kb-link' }, doc.title)), snip ? snippet(snip) : null, badges(doc)),
        h('div', { class: 'kb-meta' },
          h('div', { class: 'kb-meta__item' }, h('span', { class: 'kb-meta__label' }, m.knowledge_list_version()), h('span', { class: 'kb-meta__value' }, icon('bx-history'), `v${doc.currentVersion}`)),
          h('div', { class: 'kb-meta__item' }, h('span', { class: 'kb-meta__label' }, m.knowledge_list_updated()), h('span', { class: 'kb-meta__value' }, timeAgo(doc.updatedAt)))));
      const open = () => {
        state.openDocumentId = doc.id; state.openVersion=null;
        void renderKnowledgePage(root, deps);
      };
      // The title button handles the keyboard; its click bubbles here like a click anywhere on the row.
      row.addEventListener('click', open);
      list.appendChild(row);
    }
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  search.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      state.query = search.value;
      void fill();
    }, 250);
  });
  purpose.addEventListener('change',()=>{state.purpose=purpose.value;state.view='list';void renderKnowledgePage(root,deps);});
  type.addEventListener('change', () => {
    state.docType = type.value;
    void fill();
  });
  consistencyButton.addEventListener('click', async () => {
    consistencyButton.disabled = true;
    try {
      const result = await client.consistency(projectId);
      report.replaceChildren(
        h('p',{},m.knowledge_consistency_limits()),
        h('h2', { class: 'kb-section-title' }, m.knowledge_consistency_title({
          result: result.issues.length ? m.knowledge_consistency_findings({ count: result.issues.length }) : m.knowledge_consistency_no_findings(),
          documents: result.documents,
        })),
        result.issues.length
          ? h('ul', { class: 'kb-issues' }, ...result.issues.map((issue) => {
            const li = h('li', { class: `kb-issue${issue.severity === 'info' ? ' kb-issue--info' : ''}` }, icon(issue.severity === 'info' ? 'bx-info-circle' : 'bx-error'), h('span', {}, issue.message));
            if (issue.documentId) {
              const b = h('button', { type: 'button', class: 'cai-button cai-button--small' }, m.knowledge_open_document());
              b.addEventListener('click', () => {
                state.openDocumentId = issue.documentId!;
                void renderKnowledgePage(root, deps);
              });
              li.appendChild(b);
            } else if (issue.workItemId) {
              const b = h('button', { type: 'button', class: 'cai-button cai-button--small' }, m.knowledge_open_work_item());
              b.addEventListener('click', () => deps.openWorkItem(issue.workItemId!));
              li.appendChild(b);
            }
            return li;
          }))
          : h('div', { class: 'kb-alert kb-alert--success' }, m.knowledge_consistency_ok()),
      );
    } catch (error) {
      report.replaceChildren(h('div', { class: 'kb-alert kb-alert--danger' }, error instanceof ApiError ? error.message : String(error)));
    } finally {
      consistencyButton.disabled = false;
    }
  });
  newButton.addEventListener('click', () => openNewDocument(deps, (documentId) => {
    state.openDocumentId = documentId;
    rerender();
  }));

  if (state.view === 'graph') search.placeholder = m.knowledge_search_graph_placeholder();
  root.replaceChildren(
    h('p', { class: 'page-lead' }, m.knowledge_page_lead()),
    h('div', { class: 'kb-toolbar' }, h('div', { class: 'kb-search' }, icon('bx-search'), search), type, purpose, viewSwitch, h('span', { class: 'kb-toolbar__spacer' }), consistencyButton, sourceButton, newButton),
    report,
    list,
  );
  if (state.view === 'graph') await fillGraph();
  else await fill();
}

async function documentView(root: HTMLElement, deps: KnowledgePageDeps, documentId: string): Promise<HTMLElement> {
  const { client } = deps;
  // Read with the document, so its tab shows whole at once; a failed read leaves the document working.
  const developments = Promise.resolve().then(() => client.documentDevelopments(documentId)).catch(() => null);
  let detail: KnowledgeDocumentDetail;
  try {
    detail = state.openVersion ? await client.document(documentId,state.openVersion) : await client.document(documentId);
  } catch (error) {
    state.openDocumentId = null; state.openVersion=null;
    return h('div', { class: 'kb-alert kb-alert--danger' }, error instanceof ApiError ? error.message : String(error));
  }
  const { document: doc, revisions, proposals } = detail;
  doc.reliability ??= detail.reliability;
  const outdated = detail.outdated ?? [];
  const developed = await developments;
  const current = state.openVersion ? revisions.find(r=>r.version===state.openVersion) : revisions[0];
  const historical = state.openVersion !== null;
  const pending = proposals.filter((p) => p.state === 'pending');
  const rerender = () => void renderKnowledgePage(root, deps);
  const back = h('button', { type: 'button', class: 'cai-button' }, icon('bx-arrow-back'), m.knowledge_doc_back());
  back.addEventListener('click', () => {
    state.openDocumentId = null; state.openVersion=null;
    rerender();
  });

  const tabs: Array<[string, () => Promise<HTMLElement> | HTMLElement]> = [
    [m.knowledge_doc_tab_document(), () => documentTab()],
    [m.knowledge_doc_tab_revisions({ count: revisions.length }), () => revisionsTab()],
    [m.knowledge_doc_tab_proposals({ count: pending.length }), () => proposalsTab()],
  ];
  const tabList = h('div', { class: 'cai-tabs', role: 'tablist' });
  const panel = h('div', { class: 'kb-doc__body', role: 'tabpanel' });
  const select = async (index: number) => {
    tabList.querySelectorAll('.cai-tab').forEach((t, i) => t.setAttribute('aria-selected', String(i === index)));
    panel.replaceChildren(await tabs[index]![1]());
  };
  tabs.forEach(([label], i) => {
    const t = h('button', { type: 'button', class: 'cai-tab', role: 'tab', 'aria-selected': String(i === 0) }, label);
    t.addEventListener('click', () => void select(i));
    tabList.appendChild(t);
  });

  function act(label: string, iconName: string, run: () => Promise<unknown>, dark = false): HTMLButtonElement {
    const b = h('button', { type: 'button', class: `cai-button${dark ? ' cai-button--dark' : ''}` }, icon(iconName), label);
    b.addEventListener('click', async () => {
      b.disabled = true;
      try {
        await run();
        rerender();
      } catch (error) {
        alert(error instanceof ApiError ? error.message : String(error));
        b.disabled = false;
      }
    });
    return b;
  }

  function documentTab(): HTMLElement {
    const box = h('div', {});
    if(historical) box.appendChild(h('p',{class:'kb-alert'},m.knowledge_historical_version({version:state.openVersion!})));
    if (detail.attachments?.length) box.appendChild(renderMessageFiles(client, detail.attachments));
    // The go-live rules: what no sentence of them can change stands over them (go-live design §4.1, §4.3).
    if (doc.canonicalKey === RULES_KEY) box.appendChild(rulesNote());
    // The team's goals draft says what confirming it means; for the goals, protecting them is confirming them.
    const goalsDraft = doc.canonicalKey === GOALS_KEY && !doc.humanProtected;
    if (goalsDraft) box.appendChild(h('div', { class: 'kb-alert', role: 'status' }, m.knowledge_goals_draft_note()));
    if (doc.humanProtected) box.appendChild(h('div', { class: 'kb-alert', role: 'status' }, m.knowledge_doc_protected()));
    // Pictures in a document (an implementation note's screenshots) are attachments: the page loads them.
    const docImages: Array<{ id: string; alt: string }> = [];
    const image = (id: string, alt: string) => {
      const index = docImages.push({ id, alt }) - 1;
      const open = h('button', { type: 'button', class: 'kb-doc__image', title: alt, 'aria-label': m.knowledge_doc_image_label({ name: alt }) }, attachmentImage(client, { id, name: alt }, 'kb-doc__image-img'));
      open.addEventListener('click', () => {
        void Promise.all(docImages.map((entry) => client.attachment(entry.id).catch(() => null))).then((loaded) => {
          const clicked = loaded[index];
          if (!clicked) return;
          const valid = loaded.filter((item): item is NonNullable<typeof item> => item !== null);
          showLightbox(client, clicked, valid);
        });
      });
      return open;
    };
    const text = h('div', { class: 'kb-doc__text kb-doc__text--markdown td-markdown' }, current?.content.trim() ? renderMarkdown(current.content, document, { image }) : h('span', { class: 'dash-muted' }, m.knowledge_doc_no_text()));
    const edit = h('button', { type: 'button', class: 'cai-button' }, icon('bx-edit-alt'), m.common_edit());
    const actions = h('div', { class: 'kb-actions' }, edit,
      doc.humanProtected
        ? act(m.knowledge_doc_allow_agents(), 'bx-lock-open-alt', () => client.setProtection(doc.id, false))
        : goalsDraft
          ? act(m.knowledge_goals_confirm(), 'bx-check', () => client.setProtection(doc.id, true), true)
          : act(m.knowledge_doc_protect(), 'bx-lock-alt', () => client.setProtection(doc.id, true)));
    if (doc.workItemId) {
      const open = h('button', { type: 'button', class: 'cai-button' }, icon('bx-link-external'), m.knowledge_open_work_item());
      open.addEventListener('click', () => deps.openWorkItem(doc.workItemId!));
      actions.appendChild(open);
    }
    const source = doc.reliability?.sources.find(s=>s.kind==='repository');
    if (doc.reliability?.owner==='repository') {
      edit.remove();
      if(source?.kind==='repository' && source.path) actions.replaceChildren(act(m.knowledge_source_refresh(),'bx-refresh',()=>client.registerKnowledgeSource(doc.projectId,{path:source.path!,title:doc.title})));
      box.appendChild(h('p',{class:'kb-alert'},m.knowledge_source_owned()));
    }
    const evidence=h('details',{class:'kb-source'},h('summary',{},m.knowledge_sources()));
    if(!doc.reliability?.sources.length) evidence.appendChild(h('p',{},m.knowledge_source_none()));
    else evidence.appendChild(h('ul',{},...doc.reliability.sources.map(source=>h('li',{},source.kind==='repository' ? `${source.path ?? ''} · ${source.commit}` : source.kind==='document' ? `${source.documentId} v${source.version}` : source.url))));
    if(doc.reliability?.verifiedAt) evidence.appendChild(h('p',{},m.knowledge_source_checked({date:timeAgo(doc.reliability.verifiedAt).textContent ?? ''})));
    box.appendChild(evidence);
    edit.addEventListener('click', () => {
      // The task description's editor; text it cannot keep visually (tables, images) opens as markdown.
      // The document's pictures show in the editor too; new ones cannot be added to a document.
      const editor = createRichEditor({
        placeholder: m.knowledge_doc_editor_placeholder(), label: m.knowledge_doc_editor_label(), markdown: current?.content ?? '', minHeight: 360,
        images: { url: (id) => client.attachmentUrl(id), upload: () => Promise.reject(new Error(m.knowledge_doc_no_pictures())) },
      });
      const error = h('p', { class: 'cai-error', role: 'alert' });
      const save = h('button', { type: 'button', class: 'cai-button cai-button--dark' }, icon('bx-save'), m.knowledge_doc_save_version());
      const cancel = h('button', { type: 'button', class: 'cai-button' }, m.common_cancel());
      cancel.addEventListener('click', () => {
        if (editor.dirty && !confirm(m.knowledge_doc_discard_confirm())) return;
        rerender();
      });
      save.addEventListener('click', async () => {
        // An untouched editor saves nothing: no new version, and the protection stays as it was.
        if (!editor.dirty) return rerender();
        save.disabled = true;
        try {
          await client.editDocument(doc.id, { content: editor.getMarkdown(), expectedVersion: doc.currentVersion });
          rerender();
        } catch (err) {
          error.textContent = err instanceof ApiError ? err.message : String(err);
          save.disabled = false;
        }
      });
      editor.el.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          save.click();
        }
      });
      box.replaceChildren(h('div', { class: 'kb-alert' }, m.knowledge_doc_editing({ version: doc.currentVersion })), editor.el, error, h('div', { class: 'kb-actions' }, save, cancel));
      editor.focus();
    });
    if (detail.decisions?.length) {
      const lifecycle = { proposed: m.knowledge_decision_proposed, current: m.knowledge_decision_current, superseded: m.knowledge_decision_superseded, withdrawn: m.knowledge_decision_withdrawn };
      box.append(h('h3', { class: 'kb-section-title' }, m.knowledge_decisions_title()), h('ul', { class: 'kb-revisions' }, ...detail.decisions.map(decision => h('li', { class: 'kb-revision' },
        h('div', { class: 'kb-revision__head' }, h('b', {}, lifecycle[decision.currentLifecycle]()), h('span', {}, decision.authority === 'person' ? m.knowledge_decision_person() : m.knowledge_decision_agent()),
          h('span', {}, decision.workItemId ? m.knowledge_decision_scope_work() : m.knowledge_decision_scope_project())),
        h('p', {}, decision.choice), h('p', { class: 'dash-muted' }, decision.why),
        h('a', { href: documentHref(decision.documentId, decision.documentVersion) }, m.knowledge_decision_source({ version: decision.documentVersion })),
        ...decision.successors.map(next => h('p', {}, m.knowledge_decision_replaced_by(), ' ', h('a', { href: documentHref(next.documentId, next.documentVersion) }, next.choice)))))));
    }
    box.append(text);
    if(!historical) box.append(actions);
    if (current) box.append(h('h3', { class: 'kb-section-title' }, m.knowledge_doc_provenance()), provenanceList(current, deps));
    box.append(developmentsSection(developed));
    return box;
  }

  function revisionsTab(): HTMLElement {
    const list = h('ol', { class: 'kb-revisions' });
    revisions.forEach((rev, index) => {
      const previous = revisions[index + 1];
      const who = rev.provenance.source === 'human'
        ? m.knowledge_revisions_edited_by({ name: String(rev.provenance.editedBy ?? m.knowledge_provenance_a_person()) })
        : rev.provenance.acceptedBy
          ? m.knowledge_revisions_accepted_by({ name: String(rev.provenance.acceptedBy) })
          : rev.provenance.phase ? m.knowledge_revisions_approved_in({ phase: String(rev.provenance.phase).replace(/_/g, ' ') }) : m.knowledge_revisions_written();
      const item = h('li', { class: 'kb-revision' }, h('div', { class: 'kb-revision__head' }, h('b', {}, `v${rev.version}`), h('span', {}, who), h('span', { class: 'dash-muted' }, timeAgo(rev.createdAt))));
      if (previous) {
        const compare = h('button', { type: 'button', class: 'cai-button cai-button--small' }, m.knowledge_revisions_compare({ version: previous.version }));
        compare.addEventListener('click', async () => {
          compare.disabled = true;
          item.appendChild(renderDiff(await client.documentDiff(doc.id, previous.version, rev.version)));
        });
        item.querySelector('.kb-revision__head')!.appendChild(compare);
      }
      list.appendChild(item);
    });
    return list;
  }

  function proposalsTab(): HTMLElement {
    if (!proposals.length) return h('p', { class: 'dash-muted' }, m.knowledge_proposals_empty());
    const list = h('ol', { class: 'kb-revisions' });
    for (const proposal of proposals) {
      const head = h('div', { class: 'kb-revision__head' },
        h('b', {}, m.knowledge_proposals_on({ version: proposal.baseVersion })),
        proposal.provenance.phase ? h('span', {}, m.knowledge_proposals_from({ phase: String(proposal.provenance.phase).replace(/_/g, ' ') })) : null,
        proposal.state === 'pending'
          ? pill(m.knowledge_proposals_pending(), 'yellow', 'bx-time-five')
          : pill(proposal.state === 'accepted' ? m.knowledge_proposals_accepted_by({ name: String(proposal.decidedBy) }) : m.knowledge_proposals_rejected_by({ name: String(proposal.decidedBy) }), proposal.state === 'accepted' ? 'green' : 'gray'),
        h('span', { class: 'dash-muted' }, timeAgo(proposal.createdAt)));
      const item = h('li', { class: 'kb-revision' }, head);
      if (proposal.state === 'pending') {
        const actions = h('div', { class: 'kb-actions' },
          act(m.knowledge_proposals_accept(), 'bx-check', () => client.decideProposal(proposal.id, 'accept'), true),
          act(m.knowledge_proposals_reject(), 'bx-x', () => client.decideProposal(proposal.id, 'reject')));
        item.appendChild(actions);
        void client.documentDiff(doc.id, doc.currentVersion, { proposalId: proposal.id }).then((diff) => item.insertBefore(renderDiff(diff), actions));
      }
      list.appendChild(item);
    }
    return list;
  }

  /** The open "looks outdated" flags: why, which work item's knowledge step raised them, and Dismiss. */
  function outdatedBanner(): HTMLElement | null {
    if (!outdated.length) return null;
    return h('div', { class: 'kb-outdated', role: 'status' },
      icon('bx-error-alt'),
      h('div', { class: 'kb-outdated__body' },
        h('p', { class: 'kb-outdated__title' }, m.knowledge_outdated_title()),
        h('ul', {}, ...outdated.map((flag) => {
          const item = flag.workItemTitle ?? flag.workItemId;
          const by = item && flag.step === 'knowledge_review' ? m.knowledge_outdated_by_review({ item })
            : item && flag.step === 'knowledge_update' ? m.knowledge_outdated_by_update({ item })
            : m.knowledge_outdated_by();
          const dismiss = act(m.knowledge_outdated_dismiss(), 'bx-x', () => client.dismissOutdated(flag.id));
          dismiss.classList.add('cai-button--small');
          dismiss.setAttribute('aria-label', m.knowledge_outdated_dismiss_label({ reason: flag.reason }));
          return h('li', {},
            h('span', { class: 'kb-outdated__reason' }, flag.reason),
            h('small', { class: 'kb-outdated__by' }, by, ' · ', timeAgo(flag.flaggedAt)),
            dismiss);
        }))));
  }

  const card = h('article', { class: 'kb-doc' },
    h('header', { class: 'kb-doc__header' }, docThumb(doc, readGraph(client, doc.projectId), (documentId) => {
      Object.assign(state, { openDocumentId: null, openVersion:null, view: 'graph', focusDocumentId: documentId });
      rerender();
    }), h('h2', {}, doc.title), badges({ ...doc, pendingProposals: pending.length, outdatedFlags: outdated.length }), pill(`v${state.openVersion ?? doc.currentVersion}`, 'blue', 'bx-history')),
    outdatedBanner(),
    h('div', { style: 'padding: 0 18px' }, tabList), // i18n-ignore (CSS)
    panel);
  await select(0);
  return h('div', {}, h('div', { class: 'kb-toolbar' }, back), card);
}

function readGraph(client: OrqestriaClient, projectId: string): Promise<KnowledgeGraph | null> {
  return Promise.resolve().then(() => client.knowledgeGraph(projectId)).catch(() => null);
}

/** An outline of "## Heading" sections, the headings in the current locale. */
const outline = (...headings: Array<() => string>) => headings.map((heading) => `## ${heading()}`).join('\n\n');

/** What a person starts a project-wide document as: what each type is for, and the outline it opens with. */
const NEW_DOCUMENT_TYPES: Array<{ id: string; hint: () => string; outline: () => string }> = [
  { id: 'note', hint: m.knowledge_new_hint_note, outline: () => '' },
  { id: 'architecture', hint: m.knowledge_new_hint_architecture, outline: () => outline(m.knowledge_new_outline_overview, m.knowledge_new_outline_components, m.knowledge_new_outline_data_flow, m.knowledge_new_outline_constraints) },
  { id: 'adr', hint: m.knowledge_new_hint_adr, outline: () => outline(m.knowledge_new_outline_context, m.knowledge_new_outline_decision, m.knowledge_new_outline_consequences) },
  { id: 'ux', hint: m.knowledge_new_hint_ux, outline: () => outline(m.knowledge_new_outline_users_goals, m.knowledge_new_outline_flows, m.knowledge_new_outline_interface_rules) },
  { id: 'spec', hint: m.knowledge_new_hint_spec, outline: () => outline(m.knowledge_new_outline_goal, m.knowledge_new_outline_requirements, m.knowledge_new_outline_out_of_scope, m.knowledge_new_outline_acceptance) },
];

interface NewDocumentDraft {
  title: string;
  docType: string;
  content: string;
}

const draftKey = (projectId: string) => `orqestria.knowledge.draft.${projectId}`;

function readDraft(projectId: string): NewDocumentDraft | null {
  try {
    const draft = JSON.parse(localStorage.getItem(draftKey(projectId)) ?? 'null') as NewDocumentDraft | null;
    return draft && typeof draft.title === 'string' && typeof draft.content === 'string' ? draft : null;
  } catch {
    return null;
  }
}

function writeDraft(projectId: string, draft: NewDocumentDraft | null): void {
  try {
    if (draft) localStorage.setItem(draftKey(projectId), JSON.stringify(draft));
    else localStorage.removeItem(draftKey(projectId));
  } catch {
    // Storage is off: the draft is simply not kept.
  }
}

/** Headings alone (an outline nobody wrote in) give the agents nothing to go on. */
const hasBody = (markdown: string) => markdown.replace(/^#{1,6}\s.*$/gm, '').trim().length > 0;
/** A pasted document names itself with its first "# Heading" when the title is left empty. */
const firstHeading = (markdown: string) => /^#\s+(.+?)\s*#*\s*$/m.exec(markdown)?.[1] ?? '';

/**
 * "New project document": the skill modal's frame, wide, with the task description's rich editor
 * (Visual / Markdown). The type opens with its outline until the person writes in it; titles that
 * match existing documents point to them; closing keeps the text as a draft for this project.
 */
export function openNewDocument(deps: KnowledgePageDeps, open: (documentId: string) => void): HTMLDialogElement {
  const { client } = deps;
  const projectId = deps.projectId!;
  const draft = readDraft(projectId);

  const dialog = h('dialog', { class: 'cai-dialog skill-modal kb-new-doc', 'aria-labelledby': 'kb-new-doc-heading' });
  const close = h('button', { type: 'button', class: 'skill-modal__close', 'aria-label': m.common_close() }, icon('bx-x'));
  const title = h('input', { type: 'text', id: 'kb-new-doc-title', class: 'skill-modal__input kb-new-doc__title', maxlength: 200, autocomplete: 'off', placeholder: m.knowledge_new_title_placeholder() });
  const similar = h('div', { class: 'kb-new-doc__similar', 'aria-live': 'polite' });
  const types = h('div', { class: 'kb-new-doc__types', role: 'radiogroup', 'aria-labelledby': 'kb-new-doc-type-label' });
  for (const t of NEW_DOCUMENT_TYPES) {
    const meta = DOC_TYPES[t.id]!;
    types.appendChild(h('label', { class: 'kb-type-card' },
      h('input', { type: 'radio', name: 'kb-new-doc-type', value: t.id, class: 'kb-type-card__input' }),
      h('span', { class: `kb-type-card__icon${meta.tone ? ` kb-icon--${meta.tone}` : ''}`, 'aria-hidden': 'true' }, icon(meta.icon)),
      h('span', {}, h('span', { class: 'kb-type-card__label' }, meta.label), h('span', { class: 'kb-type-card__hint' }, t.hint()))));
  }
  const editor = createRichEditor({ placeholder: m.knowledge_new_editor_placeholder(), label: m.knowledge_new_content(), minHeight: 320 });
  const notice = h('div', {});
  const error = h('p', { class: 'cai-error', role: 'alert' });
  const cancel = h('button', { type: 'button', class: 'cai-button skill-modal__cancel' }, m.common_cancel());
  const save = h('button', { type: 'submit', class: 'cai-button cai-button--dark skill-modal__save' }, m.knowledge_new_create());

  let docType = 'note';
  /** The content is the outline of the selected type, as it was put there. */
  let outlineShown = false;
  const selectType = (id: string, keepContent = false) => {
    docType = id;
    types.querySelectorAll<HTMLInputElement>('.kb-type-card__input').forEach((radio) => {
      radio.checked = radio.value === id;
    });
    if (keepContent || ((!outlineShown || editor.dirty) && editor.getMarkdown().trim())) return;
    const text = NEW_DOCUMENT_TYPES.find((t) => t.id === id)?.outline() ?? '';
    editor.setMarkdown(text);
    outlineShown = Boolean(text);
  };
  types.addEventListener('change', (event) => selectType((event.target as HTMLInputElement).value));

  if (draft) {
    title.value = draft.title;
    editor.setMarkdown(draft.content);
    selectType(NEW_DOCUMENT_TYPES.some((t) => t.id === draft.docType) ? draft.docType : 'note', true);
    const startOver = h('button', { type: 'button', class: 'kb-new-doc__link' }, m.knowledge_new_start_over());
    startOver.addEventListener('click', () => {
      writeDraft(projectId, null);
      title.value = '';
      similar.replaceChildren();
      editor.setMarkdown('');
      selectType(docType);
      notice.replaceChildren();
      title.focus();
    });
    notice.appendChild(h('div', { class: 'kb-alert', role: 'status' }, icon('bx-history'), ` ${m.knowledge_new_draft_back()} `, startOver));
  } else {
    selectType(docType);
  }

  // Existing documents that contain every word of the title: open one instead of writing it twice.
  let lookup = 0;
  let lookupTimer: ReturnType<typeof setTimeout> | undefined;
  const findSimilar = async () => {
    const query = title.value.trim();
    const n = ++lookup;
    const hits = query.length < 3 ? [] : await client.searchKnowledge(projectId, query).catch(() => []);
    if (n !== lookup) return;
    const matches = hits.filter((hit) => hit.score < 1000).slice(0, 3);
    similar.replaceChildren();
    if (!matches.length) return;
    similar.append(h('span', {}, icon('bx-info-circle'), ` ${matches.length > 1 ? m.knowledge_new_similar_many() : m.knowledge_new_similar_one()}`));
    for (const { document: doc } of matches) {
      const button = h('button', { type: 'button', class: 'kb-new-doc__match', title: m.knowledge_new_open_instead({ title: doc.title }) }, icon(DOC_TYPES[doc.docType]?.icon ?? DOC_FALLBACK_ICON), h('span', {}, doc.title));
      button.addEventListener('click', () => {
        dialog.close();
        open(doc.id);
      });
      similar.append(button);
    }
  };
  title.addEventListener('input', () => {
    clearTimeout(lookupTimer);
    lookupTimer = setTimeout(() => void findSimilar(), 300);
  });
  if (draft?.title.trim()) void findSimilar();

  const form = h('form', { method: 'dialog', novalidate: true },
    h('header', { class: 'skill-modal__header' },
      h('h2', { id: 'kb-new-doc-heading' }, icon('bx-book-add', 'skill-modal__icon'), m.knowledge_new_heading()),
      close),
    h('div', { class: 'skill-modal__body' },
      h('p', { class: 'skill-modal__help kb-new-doc__lead' }, m.knowledge_new_lead()),
      notice,
      h('div', { class: 'skill-modal__group' }, h('label', { class: 'skill-modal__label', for: 'kb-new-doc-title' }, m.knowledge_new_title()), title, similar),
      h('div', { class: 'skill-modal__group' }, h('span', { class: 'skill-modal__label', id: 'kb-new-doc-type-label' }, m.knowledge_new_type()), types),
      h('div', { class: 'skill-modal__group skill-modal__group--last' },
        h('div', { class: 'skill-modal__editor-head' }, h('span', { class: 'skill-modal__label' }, m.knowledge_new_content()), editor.modes),
        editor.el,
        h('div', { class: 'skill-modal__hint' }, icon('bx-info-circle'), ` ${m.knowledge_new_markdown_hint()}`)),
      error),
    h('footer', { class: 'skill-modal__footer' },
      h('span', { class: 'kb-new-doc__footnote' }, icon('bx-save'), `${m.knowledge_new_draft_note()} · `,
        h('kbd', {}, navigator.platform.startsWith('Mac') ? '⌘' : 'Ctrl'), h('kbd', {}, 'Enter'), // i18n-ignore (keyboard keys)
        ` ${m.knowledge_new_shortcut_creates()}`),
      cancel, save));

  close.addEventListener('click', () => dialog.close());
  cancel.addEventListener('click', () => dialog.close());
  title.addEventListener('keydown', (event) => {
    // Enter in the title moves on to the text instead of submitting a document without one.
    if (event.key === 'Enter' && !event.metaKey && !event.ctrlKey) {
      event.preventDefault();
      editor.focus();
    }
  });
  form.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      form.requestSubmit();
    }
  });

  let created = false;
  dialog.addEventListener('close', () => {
    clearTimeout(lookupTimer);
    lookup++;
    if (!created) {
      const content = editor.getMarkdown();
      writeDraft(projectId, title.value.trim() || hasBody(content) ? { title: title.value, docType, content } : null);
    }
    dialog.remove();
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    error.textContent = '';
    const content = editor.getMarkdown();
    const name = title.value.trim() || firstHeading(content);
    if (!name) {
      error.textContent = m.knowledge_new_error_title();
      title.focus();
      return;
    }
    if (!hasBody(content)) {
      error.textContent = m.knowledge_new_error_content();
      editor.focus();
      return;
    }
    save.disabled = true;
    try {
      const { document: doc } = await client.createDocument(projectId, { docType, title: name, content });
      created = true;
      writeDraft(projectId, null);
      dialog.close();
      open(doc.id);
    } catch (err) {
      error.textContent = err instanceof ApiError ? err.message : String(err);
      save.disabled = false;
    }
  });

  dialog.appendChild(form);
  document.body.appendChild(dialog);
  dialog.showModal();
  if (draft?.title.trim()) editor.focus();
  else title.focus();
  return dialog;
}

/** Opens a document directly (used by links from other pages). */
export function openDocument(projectId: string, documentId: string, version?: number): void {
  Object.assign(state, { projectId, query: '', docType: '', purpose: '', openDocumentId: documentId, openVersion:version ?? null });
}

/** Opens the knowledge graph centred on a document (the topbar search's "Graph" action). */
export function showDocumentInGraph(projectId: string, documentId: string): void {
  Object.assign(state, { projectId, query: '', docType: '', purpose: '', openDocumentId: null, openVersion:null, view: 'graph', focusDocumentId: documentId });
}

function openSourceRegistration(deps: KnowledgePageDeps, done:()=>void): void {
  const dialog=h('dialog',{class:'cai-dialog kb-new-doc','aria-labelledby':'kb-source-heading'});
  const path=h('input',{required:true,id:'kb-source-path',type:'text'});
  const title=h('input',{required:true,id:'kb-source-title',type:'text'});
  const error=h('p',{role:'alert',class:'cai-error'});
  const save=h('button',{type:'submit',class:'cai-button cai-button--dark'},m.knowledge_source_register());
  const cancel=h('button',{type:'button',class:'cai-button'},m.common_cancel());
  cancel.addEventListener('click',()=>dialog.close());
  const form=h('form',{},h('h2',{id:'kb-source-heading'},m.knowledge_source_register()),h('p',{},m.knowledge_source_hint()),
    h('label',{for:'kb-source-path'},m.knowledge_source_path()),path,h('label',{for:'kb-source-title'},m.knowledge_source_title()),title,error,h('div',{class:'kb-actions'},save,cancel));
  form.addEventListener('submit',async event=>{event.preventDefault();save.disabled=true;try{await deps.client.registerKnowledgeSource(deps.projectId!,{path:path.value.trim(),title:title.value.trim()});dialog.close();done();}catch(e){error.textContent=e instanceof Error?e.message:String(e);save.disabled=false;}});
  dialog.appendChild(form);dialog.addEventListener('close',()=>dialog.remove());document.body.appendChild(dialog);dialog.showModal();path.focus();
}
