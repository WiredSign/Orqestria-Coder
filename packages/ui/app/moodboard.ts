/** Project-owned visual references and the protected design document, at the Roadmap's end. */
import { getLocale, m } from '@orqestria/i18n';
import type { OrqestriaClient } from '../src/client/api';
import { moodboardClient, type MoodboardJob, type MoodboardReference, type MoodboardSnapshot } from '../src/client/moodboard';
import { h, icon, normalizeText } from '../src/dom';
import { renderMarkdown } from '../src/markdown';
import { attachmentImage, downloadAttachment, errorText, isPreviewable, MAX_CHAT_FILE_BYTES, openAttachment, pastedFiles, trackFileDrag } from './attachments';
import '../src/moodboard.css';

export interface MoodboardDeps { client: OrqestriaClient; projectId: string; onEditingDone?: () => void }
type Editor = { kind: 'design' | 'proposal' | 'reference'; id?: string; content: string; reason: string; title: string; note: string; baseVersion: number };
interface PanelState {
  root: HTMLElement; deps: MoodboardDeps; api: ReturnType<typeof moodboardClient>; snapshot: MoodboardSnapshot | null;
  editor: Editor | null; form: 'search' | 'link' | null; query: string; count: number; link: string; linkTitle: string; linkNote: string;
  filter: string; category: string; error: string; busy: Set<string>; requestIds: Map<string, string>; preview: boolean;
}
const states = new WeakMap<HTMLElement, PanelState>();
type Draft = Pick<PanelState, 'editor' | 'form' | 'query' | 'count' | 'link' | 'linkTitle' | 'linkNote'>;
const drafts = new WeakMap<OrqestriaClient, Map<string, Draft>>();
const wired = new WeakSet<HTMLElement>();
const active = (s: PanelState) => states.get(s.root) === s && s.root.isConnected;
const pending = (job: MoodboardJob) => job.status === 'running' || job.status === 'waiting';
const currentVersion = (s: PanelState) => s.snapshot?.design?.document.currentVersion ?? 0;
const button = (label: string, action: string, handler: () => void, primary = false) => {
  const element = h('button', { type: 'button', class: `mb-button${primary ? ' mb-button--primary' : ''}`, 'data-action': action }, label);
  element.addEventListener('click', handler);
  return element;
};
function requestId(s: PanelState, operation: string, input: unknown): string {
  const key = `${operation}:${JSON.stringify(input)}`;
  if (!s.requestIds.has(key)) s.requestIds.set(key, crypto.randomUUID());
  return s.requestIds.get(key)!;
}
function editing(s: PanelState): void {
  let projects = drafts.get(s.deps.client);
  if (!projects) { projects = new Map(); drafts.set(s.deps.client, projects); }
  projects.set(s.deps.projectId, { editor: s.editor, form: s.form, query: s.query, count: s.count, link: s.link, linkTitle: s.linkTitle, linkNote: s.linkNote });
  const held = Boolean(s.editor || s.form || s.busy.size);
  s.root.toggleAttribute('data-editing', held);
  if (!held) s.deps.onEditingDone?.();
}

/** A late response may only paint the project instance that requested it. Drafts hold Roadmap reloads. */
export async function renderMoodboardPanel(root: HTMLElement, deps: MoodboardDeps): Promise<void> {
  const existing = states.get(root);
  if (existing?.deps.projectId === deps.projectId && (existing.editor || existing.form || existing.busy.size)) return;
  const draft = drafts.get(deps.client)?.get(deps.projectId);
  const s: PanelState = {
    root, deps, api: moodboardClient(deps.client, deps.projectId), snapshot: null, editor: null, form: null,
    query: '', count: 6, link: '', linkTitle: '', linkNote: '', filter: existing?.deps.projectId === deps.projectId ? existing.filter : '',
    category: existing?.deps.projectId === deps.projectId ? existing.category : 'all', error: '', busy: new Set(), requestIds: new Map(), preview: false,
    ...draft,
  };
  states.set(root, s);
  root.classList.add('mb-panel');
  root.setAttribute('aria-label', m.moodboard_title());
  root.toggleAttribute('data-editing', Boolean(s.editor || s.form));
  root.removeAttribute('data-dragging');
  if (!wired.has(root)) {
    wired.add(root);
    trackFileDrag(root, {
      onDragging: (dragging) => {
        root.toggleAttribute('data-dragging', dragging);
        root.classList.toggle('is-dragging', dragging);
        root.querySelector('[data-action="upload-dropzone"]')?.classList.toggle('is-dragging', dragging);
        const title = root.querySelector('.td-attach__drop-title');
        if (title) title.textContent = dragging ? m.moodboard_drop_active() : m.moodboard_drop_title();
      },
      onDrop: (files) => { const state = states.get(root); if (state) void uploadImages(state, files); },
    });
    root.addEventListener('paste', (event) => {
      const files = pastedFiles(event);
      if (!files.length) return;
      event.preventDefault();
      const state = states.get(root);
      if (state) void uploadImages(state, files);
    });
  }
  root.replaceChildren(h('p', { class: 'mb-hint', role: 'status' }, m.moodboard_loading()));
  await refresh(s);
}

async function refresh(s: PanelState): Promise<void> {
  try {
    const snapshot = await s.api.read();
    if (!active(s)) return;
    s.snapshot = snapshot;
  } catch (error) {
    if (!active(s)) return;
    s.error = errorText(error);
  }
  if (active(s)) draw(s);
}

async function mutate(s: PanelState, key: string, operation: () => Promise<unknown>, done?: () => void): Promise<void> {
  if (!active(s) || s.busy.has(key)) return;
  s.busy.add(key);
  s.error = '';
  draw(s);
  try {
    await operation();
    if (!active(s)) return;
    done?.();
    await refresh(s);
  } catch (error) {
    if (active(s)) s.error = errorText(error);
  } finally {
    s.busy.delete(key);
    if (active(s)) draw(s);
  }
}

async function uploadImages(s: PanelState, files: File[], state: MoodboardReference['state'] = 'candidate'): Promise<void> {
  if (s.busy.has('upload')) return;
  if (files.length > 10) { s.error = m.moodboard_upload_limit(); draw(s); return; }
  if (files.some((file) => !isPreviewable(file) || file.size > MAX_CHAT_FILE_BYTES)) {
    s.error = m.moodboard_upload_invalid(); draw(s); return;
  }
  await mutate(s, 'upload', async () => {
    for (const file of files) {
      if (!active(s)) return;
      const attachment = await s.deps.client.uploadAttachment(s.deps.projectId, file);
      if (!active(s)) return;
      await s.api.addReference({ title: file.name, attachmentId: attachment.id, state, requestId: requestId(s, 'upload', attachment.id) });
    }
  });
}

function draw(s: PanelState): void {
  if (!active(s)) return;
  const { root, snapshot } = s;
  const fileInput = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif', multiple: true, hidden: true, 'aria-label': m.moodboard_add_images() });
  fileInput.addEventListener('change', () => { const files = Array.from(fileInput.files ?? []); if (files.length) void uploadImages(s, files); fileInput.value = ''; });
  const header = h('div', { class: 'mb-header' }, h('div', {}, h('h2', {}, m.moodboard_title()), h('p', { class: 'mb-hint' }, m.moodboard_intro())));
  const toolbar = h('div', { class: 'mb-toolbar' },
    button(m.moodboard_search_open(), 'search-open', () => { s.form = s.form === 'search' ? null : 'search'; draw(s); root.querySelector<HTMLInputElement>('[data-field="query"]')?.focus(); }),
    button(m.moodboard_add_images(), 'upload', () => fileInput.click()),
    button(m.moodboard_add_link(), 'link-open', () => { s.form = s.form === 'link' ? null : 'link'; draw(s); root.querySelector<HTMLInputElement>('[data-field="link"]')?.focus(); }), fileInput,
  );
  const notice = h('p', { class: 'mb-error', role: 'alert' }, s.error);
  root.replaceChildren(header, toolbar, notice);
  // Reuse the task attachments' drop target. The panel owns the single drop handler,
  // so dropping on this button or anywhere else in the moodboard uploads only once.
  const dropzone = h('button', { type: 'button', class: 'td-attach__drop mb-dropzone', 'data-action': 'upload-dropzone' },
    h('span', { class: 'td-attach__drop-icon' }, icon('bx-cloud-upload')),
    h('span', { class: 'td-attach__drop-title' }, m.moodboard_drop_title()),
    h('span', { class: 'td-attach__drop-hint' }, m.moodboard_drop_hint()));
  dropzone.addEventListener('click', () => fileInput.click());
  root.append(dropzone);
  if (!snapshot) {
    root.append(button(m.moodboard_retry(), 'retry', () => { s.error = ''; void refresh(s); }));
    editing(s);
    return;
  }
  if (s.form === 'search') root.append(searchForm(s));
  if (s.form === 'link') root.append(linkForm(s));
  if (s.busy.has('upload')) root.append(h('p', { class: 'mb-hint', role: 'status' }, m.moodboard_uploading()));
  // Completion is announced by the runtime's once-per-job notice, never replayed from snapshots.
  // Only the latest finished problem of a kind stays, and a person can put it away for good.
  const hidden = dismissedJobs(s.deps.projectId);
  const shownKinds = new Set<string>();
  const visibleJobs = (snapshot.jobs ?? []).filter((job) => {
    if (job.status === 'completed' || job.status === 'cancelled' || hidden.has(job.id)) return false;
    if (pending(job)) return true;
    if (shownKinds.has(job.kind)) return false;
    shownKinds.add(job.kind);
    return true;
  }).slice(0, 6);
  if (visibleJobs.length || s.busy.has('job')) {
    const jobs = h('div', { class: 'mb-jobs', 'aria-live': 'polite' });
    if (s.busy.has('job') && !visibleJobs.some(pending)) {
      jobs.append(h('div', { class: 'mb-job', 'data-status': 'starting' },
        h('div', { class: 'mb-job__activity' },
          h('span', { class: 'rm-ai__spinner mb-job__spinner', 'aria-hidden': 'true' }),
          h('strong', {}, m.moodboard_job_starting()))));
    }
    jobs.append(...visibleJobs.map((job) => jobRow(s, job)));
    root.append(jobs);
  }
  const localSearch = h('input', { type: 'search', class: 'mb-input', placeholder: m.moodboard_filter(), 'aria-label': m.moodboard_filter(), 'data-field': 'filter', value: s.filter });
  const category = h('select', { class: 'mb-input', 'aria-label': m.moodboard_filter_state() },
    ...[['all', m.moodboard_all()], ['liked', m.moodboard_liked()], ['approved-design', m.moodboard_approved_reference()], ['archived', m.moodboard_archived()]].map(([value, label]) => h('option', { value, selected: s.category === value }, label)));
  localSearch.disabled = category.disabled = s.editor?.kind === 'reference';
  const cards = h('div', { class: 'mb-grid' });
  localSearch.addEventListener('input', () => { s.filter = localSearch.value; drawCards(s, cards); });
  category.addEventListener('change', () => { s.category = category.value; drawCards(s, cards); });
  root.append(h('div', { class: 'mb-filters' }, localSearch, category), cards);
  drawCards(s, cards);
  // Jobs arrive newest first. Reuse a submitted search, never an unsent form draft.
  const lastSearch = snapshot.jobs?.find(job => job.kind === 'search' && job.query?.trim());
  if (lastSearch?.query) {
    const search = { query: lastSearch.query, count: lastSearch.requestedCount ?? 6 };
    const more = h('button', { type: 'button', class: 'mb-more-images', 'data-action': 'search-more',
      title: m.moodboard_search_more_hint({ query: search.query, count: new Intl.NumberFormat(getLocale()).format(search.count) }) },
    icon('bx-refresh'), h('span', {}, m.moodboard_search_more()));
    more.disabled = s.busy.has('job') || snapshot.jobs.some(job => job.kind === 'search' && pending(job));
    more.addEventListener('click', () => startJob(s, 'search', search));
    root.append(more);
  }
  const liked = snapshot.references.filter((ref) => !ref.archivedAt && ref.state === 'liked');
  const distill = button(m.moodboard_distill(), 'distill', () => startJob(s, 'distill'), true);
  distill.disabled = !liked.length || s.busy.has('job') || (snapshot.jobs ?? []).some((job) => job.kind === 'distill' && pending(job));
  root.append(h('div', { class: 'mb-selection' }, h('div', {}, h('strong', {}, m.moodboard_selected({ count: String(liked.length) })), h('p', { class: 'mb-hint' }, m.moodboard_selection_hint())), distill));
  root.append(designSection(s));
  for (const proposal of snapshot.proposals.filter((p) => p.state === 'pending')) root.append(proposalSection(s, proposal));
  if (snapshot.revisions.length) root.append(historySection(s));
  if (s.editor) {
    for (const b of root.querySelectorAll<HTMLButtonElement>('[data-action="design-edit"], [data-action="reference-edit"], [data-action="proposal-edit"]')) b.disabled = true;
    if (s.editor.kind === 'reference') {
      for (const b of root.querySelectorAll<HTMLButtonElement>(`[data-reference="${CSS.escape(s.editor.id!)}"] [data-action="like"], [data-reference="${CSS.escape(s.editor.id!)}"] [data-action="reference-archive"], [data-reference="${CSS.escape(s.editor.id!)}"] [data-action="reference-approve"]`)) b.disabled = true;
    }
  }
  // Keep the exact submitted draft visible until its result arrives. Otherwise typing after
  // Save (or opening another editor) could be discarded by that earlier request's completion.
  if (s.busy.size) {
    for (const control of root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | HTMLButtonElement>('input, textarea, select, button')) { // i18n-ignore: CSS selector
      if (control.dataset.action !== 'job-cancel') control.disabled = true;
    }
  }
  if (s.busy.size) root.setAttribute('aria-busy', 'true'); else root.removeAttribute('aria-busy');
  // Retain a stable dirty marker even when a busy action rebuilds the section.
  editing(s);
}

function searchForm(s: PanelState): HTMLElement {
  const input = h('input', { type: 'text', class: 'mb-input', 'data-field': 'query', placeholder: m.moodboard_search_placeholder(), value: s.query, required: true, maxlength: 2000 });
  const count = h('select', { class: 'mb-input', 'data-field': 'count', 'aria-label': m.moodboard_search_count() },
    ...[4, 6, 8].map(value => h('option', { value: String(value), selected: s.count === value }, m.moodboard_search_count_option({ count: new Intl.NumberFormat(getLocale()).format(value) }))));
  count.value = String(s.count);
  count.addEventListener('change', () => { s.count = Number(count.value); editing(s); });
  const run = button(m.moodboard_search(), 'search', () => startJob(s, 'search'), true);
  const update = () => { run.disabled = !input.value.trim() || s.busy.has('job') || (s.snapshot?.jobs ?? []).some((job) => pending(job) && job.kind === 'search'); };
  input.addEventListener('input', () => { s.query = input.value; update(); editing(s); });
  const form = h('form', { class: 'mb-form' },
    h('div', { class: 'mb-search-fields' }, h('label', {}, h('span', {}, m.moodboard_search_label()), input), h('label', {}, h('span', {}, m.moodboard_search_count()), count)),
    h('p', { class: 'mb-hint' }, m.moodboard_search_hint()), h('div', { class: 'mb-actions' }, run, button(m.moodboard_cancel(), 'form-cancel', () => { s.form = null; draw(s); })));
  form.addEventListener('submit', (event) => { event.preventDefault(); if (!run.disabled) startJob(s, 'search'); });
  update();
  return form;
}
function startJob(s: PanelState, kind: MoodboardJob['kind'], search?: { query: string; count: number }): void {
  if (s.busy.has('job') || (s.snapshot?.jobs ?? []).some((job) => job.kind === kind && pending(job))) return;
  const query = (search?.query ?? s.query).trim();
  if (kind === 'search' && !query) return;
  if (kind === 'distill' && !s.snapshot?.references.some((ref) => !ref.archivedAt && ref.state === 'liked')) return;
  const input = { kind, ...(kind === 'search' ? { query, count: search?.count ?? s.count } : {}) };
  const id = requestId(s, 'job', { ...input, selection: s.snapshot?.selectionFingerprint, version: currentVersion(s) });
  void mutate(s, 'job', () => s.api.startJob({ ...input, requestId: id }), () => {
    if (!search) s.form = null;
    // Retain the key on an uncertain response, but a later deliberate search is a new request.
    for (const [key, value] of s.requestIds) if (value === id) s.requestIds.delete(key);
  });
}
function linkForm(s: PanelState): HTMLElement {
  const link = h('input', { type: 'url', class: 'mb-input', value: s.link, 'data-field': 'link', required: true, placeholder: 'https://', autocomplete: 'off' });
  const title = h('input', { type: 'text', class: 'mb-input', value: s.linkTitle, maxlength: 200 });
  const note = h('textarea', { class: 'mb-input', rows: 2, maxlength: 4000 }, s.linkNote);
  link.addEventListener('input', () => { s.link = link.value; editing(s); });
  title.addEventListener('input', () => { s.linkTitle = title.value; editing(s); });
  note.addEventListener('input', () => { s.linkNote = note.value; editing(s); });
  const add = () => {
    let url: URL;
    try { url = new URL(s.link.trim()); if (url.protocol !== 'https:' || url.username || url.password) throw new Error(); }
    catch { s.error = m.moodboard_link_invalid(); draw(s); return; }
    const input = { title: s.linkTitle.trim() || url.hostname, sourceUrl: url.href, note: s.linkNote.trim(), state: 'candidate' as const };
    void mutate(s, 'link', () => s.api.addReference({ ...input, requestId: requestId(s, 'link', input) }), () => { s.form = null; s.link = ''; s.linkTitle = ''; s.linkNote = ''; });
  };
  const save = button(m.moodboard_add(), 'link-save', add, true);
  save.disabled = s.busy.has('link');
  const form = h('form', { class: 'mb-form' },
    h('label', {}, h('span', {}, m.moodboard_link_label()), link), h('label', {}, h('span', {}, m.moodboard_reference_title()), title),
    h('label', {}, h('span', {}, m.moodboard_reference_note()), note), h('div', { class: 'mb-actions' }, save, button(m.moodboard_cancel(), 'form-cancel', () => { s.form = null; draw(s); })));
  form.addEventListener('submit', (event) => { event.preventDefault(); add(); });
  return form;
}

function drawCards(s: PanelState, grid: HTMLElement): void {
  const query = normalizeText(s.filter);
  const refs = s.snapshot!.references.filter((ref) => {
    if (s.category === 'archived' ? !ref.archivedAt : Boolean(ref.archivedAt)) return false;
    if (!['all', 'archived'].includes(s.category) && ref.state !== s.category) return false;
    return !query || normalizeText(`${ref.title} ${ref.note} ${ref.sourceUrl ?? ''}`).includes(query);
  });
  if (!refs.length) {
    grid.replaceChildren(h('div', { class: 'mb-empty' }, icon('bx-images'), h('strong', {}, s.snapshot!.references.length ? m.moodboard_no_matches() : m.moodboard_empty()), h('p', { class: 'mb-hint' }, m.moodboard_empty_hint())));
  } else {
    const gallery = refs.flatMap((ref) => (ref.attachment?.kind === 'image' ? [ref.attachment] : []));
    grid.replaceChildren(...refs.map((ref) => referenceCard(s, ref, gallery)));
  }
}
function referenceCard(s: PanelState, ref: MoodboardReference, gallery: readonly NonNullable<MoodboardReference['attachment']>[]): HTMLElement {
  const card = h('article', { class: 'mb-card', 'data-reference': ref.id, 'data-state': ref.state });
  if (ref.attachment?.kind === 'image') {
    const open = h('button', { type: 'button', class: 'mb-card__image', 'aria-label': m.moodboard_image_open({ title: ref.title }) }, attachmentImage(s.deps.client, ref.attachment, 'mb-image'));
    open.addEventListener('click', () => void openAttachment(s.deps.client, ref.attachment!, gallery).catch((error) => { s.error = errorText(error); draw(s); }));
    card.append(open);
  } else card.append(h('div', { class: 'mb-card__no-preview' }, icon('bx-link'), h('span', {}, m.moodboard_no_preview())));
  const body = h('div', { class: 'mb-card__body' },
    h('span', { class: 'mb-badge' }, ref.state === 'liked' ? m.moodboard_liked() : ref.state === 'approved-design' ? m.moodboard_approved_reference() : m.moodboard_candidate()), h('h3', {}, ref.title));
  if (ref.sourceUrl) {
    const href = safeSource(ref.sourceUrl);
    if (href) body.append(h('a', { class: 'mb-source', href, target: '_blank', rel: 'noopener noreferrer', title: m.moodboard_source() }, new URL(href).hostname, icon('bx-link-external'))); // i18n-ignore: link security attributes
  }
  if (ref.note) body.append(h('p', { class: 'mb-card__note' }, ref.note));
  const update = (patch: { state?: MoodboardReference['state']; archived?: boolean }) => {
    const input = { ...patch, expectedVersion: ref.version };
    void mutate(s, `reference:${ref.id}`, () => s.api.updateReference(ref.id, { ...input, requestId: requestId(s, ref.id, input) }));
  };
  const actions = h('div', { class: 'mb-card__actions' });
  if (!ref.archivedAt) {
    const like = button(ref.state === 'liked' ? m.moodboard_unlike() : m.moodboard_like(), 'like', () => update({ state: ref.state === 'liked' ? 'candidate' : 'liked' }));
    like.setAttribute('aria-pressed', String(ref.state === 'liked'));
    actions.append(like, button(m.moodboard_edit_reference(), 'reference-edit', () => { s.editor = { kind: 'reference', id: ref.id, title: ref.title, note: ref.note, content: '', reason: '', baseVersion: ref.version }; draw(s); s.root.querySelector<HTMLInputElement>('[data-field="reference-title"]')?.focus(); }));
    const more = h('details', { class: 'mb-card__more' }, h('summary', {}, m.moodboard_approved_reference()),
      button(ref.state === 'approved-design' ? m.moodboard_unapprove_reference() : m.moodboard_approve_reference(), 'reference-approve', () => update({ state: ref.state === 'approved-design' ? 'candidate' : 'approved-design' })),
      button(m.moodboard_archive(), 'reference-archive', () => update({ archived: true })));
    if (ref.attachment) more.append(button(m.moodboard_download_image(), 'reference-download', () => void downloadAttachment(s.deps.client, ref.attachment!).catch((error) => { s.error = errorText(error); draw(s); })));
    actions.append(more);
  } else actions.append(button(m.moodboard_restore_reference(), 'reference-restore', () => update({ archived: false })));
  if (s.busy.has(`reference:${ref.id}`)) for (const b of actions.querySelectorAll('button')) b.disabled = true;
  body.append(actions);
  if (s.editor?.kind === 'reference' && s.editor.id === ref.id) body.append(referenceEditor(s, ref));
  card.append(body);
  return card;
}
function referenceEditor(s: PanelState, ref: MoodboardReference): HTMLElement {
  const editor = s.editor!;
  const title = h('input', { class: 'mb-input', type: 'text', value: editor.title, 'data-field': 'reference-title', maxlength: 200 });
  const note = h('textarea', { class: 'mb-input', rows: 3, maxlength: 4000 }, editor.note);
  title.addEventListener('input', () => { editor.title = title.value; });
  note.addEventListener('input', () => { editor.note = note.value; });
  const save = button(m.moodboard_save(), 'reference-save', () => {
    if (!editor.title.trim()) { title.focus(); return; }
    const input = { title: editor.title.trim(), note: editor.note, expectedVersion: editor.baseVersion };
    void mutate(s, `reference:${ref.id}`, () => s.api.updateReference(ref.id, { ...input, requestId: requestId(s, ref.id, input) }), () => { s.editor = null; });
  }, true);
  save.disabled = s.busy.has(`reference:${ref.id}`);
  return h('div', { class: 'mb-form' }, h('label', {}, h('span', {}, m.moodboard_reference_title()), title), h('label', {}, h('span', {}, m.moodboard_reference_note()), note), h('div', { class: 'mb-actions' }, save, cancelEditor(s)));
}

function safeSource(value: string): string | null {
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password ? url.href : null; }
  catch { return null; }
}
function markdown(s: PanelState, content: string): HTMLElement {
  // Only known project attachment IDs can become authenticated image requests.
  const attachments = new Map(s.snapshot!.references.flatMap((ref) => ref.attachment ? [[ref.attachment.id, ref.attachment] as const] : []));
  const normalized = content.replace(/<!-- moodboard:references(?: [a-f0-9]+)? -->\n?/g, '').replace(/\]\(images\/([a-zA-Z0-9_-]+)\.(?:png|jpg|jpeg|gif|webp)\)/g, (whole, id: string) => attachments.has(id) ? `](attachment:${id})` : whole);
  return h('div', { class: 'mb-markdown td-markdown' }, renderMarkdown(normalized, document, { image: (id, alt) => attachments.has(id) ? attachmentImage(s.deps.client, { id, name: alt || attachments.get(id)!.name }, 'cai-attachment-image') : document.createTextNode(alt) }));
}
function designSection(s: PanelState): HTMLElement {
  const design = s.snapshot!.design;
  const section = h('section', { class: 'mb-design' }, h('div', { class: 'mb-subheading' }, h('h3', {}, m.moodboard_approved_title()), design ? h('span', { class: 'mb-badge' }, m.moodboard_version({ version: String(design.document.currentVersion) })) : null), h('p', { class: 'mb-hint' }, m.moodboard_approved_hint()));
  if (s.editor?.kind === 'design') {
    section.append(markdownEditor(s, 'design'), h('div', { class: 'mb-actions' },
      button(m.moodboard_design_save(), 'design-save', () => {
        const editor = s.editor!;
        if (!editor.content.trim()) return;
        const input = { content: editor.content, expectedVersion: editor.baseVersion, reason: editor.reason.trim() || m.moodboard_design_reason_default(), referenceIds: [...new Set([...(s.snapshot!.design?.referenceIds ?? []), ...s.snapshot!.references.filter((ref) => !ref.archivedAt && ref.state === 'approved-design').map((ref) => ref.id)])] };
        void mutate(s, 'design', () => s.api.saveDesign({ ...input, requestId: requestId(s, 'design', input) }), () => { s.editor = null; });
      }, true), cancelEditor(s)));
  } else {
    if (design) section.append(markdown(s, design.revision.content));
    else section.append(h('div', { class: 'mb-design__empty' }, h('strong', {}, m.moodboard_design_empty()), h('p', { class: 'mb-hint' }, m.moodboard_design_empty_hint())));
    const actions = h('div', { class: 'mb-actions' }, button(design ? m.moodboard_design_edit() : m.moodboard_design_create(), 'design-edit', () => {
      s.editor = { kind: 'design', content: design?.revision.content ?? '', reason: '', title: '', note: '', baseVersion: currentVersion(s) }; s.preview = false; draw(s); s.root.querySelector<HTMLTextAreaElement>('[data-field="design"]')?.focus();
    }));
    if (design) actions.append(button(m.moodboard_download(), 'design-download', () => downloadMarkdown(design.revision.content)), bundleButton(s, design.revision.version));
    section.append(actions);
  }
  for (const b of section.querySelectorAll<HTMLButtonElement>('[data-action="design-save"]')) b.disabled = s.busy.has('design') || !s.editor?.content.trim();
  return section;
}
function markdownEditor(s: PanelState, kind: 'design' | 'proposal'): HTMLElement {
  const editor = s.editor!;
  const area = h('textarea', { class: 'mb-input mb-editor', rows: 14, 'data-field': kind, 'aria-label': m.moodboard_design_label(), spellcheck: false }, editor.content);
  area.addEventListener('input', () => {
    editor.content = area.value;
    for (const b of s.root.querySelectorAll<HTMLButtonElement>('[data-action="design-save"], [data-action="proposal-accept"]')) b.disabled = !editor.content.trim() || s.busy.size > 0;
  });
  const wrapper = h('div', { class: 'mb-editor-wrap' }, button(s.preview ? m.moodboard_design_edit() : m.moodboard_preview(), 'editor-preview', () => { s.preview = !s.preview; draw(s); }), s.preview ? markdown(s, editor.content) : area);
  if (kind === 'design') {
    const reason = h('input', { class: 'mb-input', type: 'text', value: editor.reason, maxlength: 2000 });
    reason.addEventListener('input', () => { editor.reason = reason.value; });
    wrapper.append(h('label', {}, h('span', {}, m.moodboard_design_reason()), reason));
  }
  wrapper.append(h('span', { class: 'mb-hint' }, m.moodboard_unsaved()));
  return wrapper;
}
function cancelEditor(s: PanelState): HTMLButtonElement {
  return button(m.moodboard_cancel(), 'editor-cancel', () => { s.editor = null; s.preview = false; draw(s); });
}
function proposalSection(s: PanelState, proposal: MoodboardSnapshot['proposals'][number]): HTMLElement {
  const editingThis = s.editor?.kind === 'proposal' && s.editor.id === proposal.id;
  const section = h('section', { class: 'mb-proposal', 'data-proposal': proposal.id }, h('h3', {}, m.moodboard_proposal_title()), h('p', { class: 'mb-hint' }, m.moodboard_proposal_hint({ version: String(proposal.baseVersion) })));
  if (proposal.stale) section.append(h('p', { class: 'mb-stale', role: 'status' }, m.moodboard_proposal_stale()));
  section.append(editingThis ? markdownEditor(s, 'proposal') : markdown(s, proposal.content));
  const refs = s.snapshot!.references.filter((ref) => proposal.referenceIds.includes(ref.id));
  if (refs.length) section.append(h('details', { class: 'mb-proposal__references' }, h('summary', {}, m.moodboard_proposal_references()), h('ul', {}, ...refs.map((ref) => h('li', {}, ref.title, ref.note ? ` — ${ref.note}` : '')))));
  const accept = button(m.moodboard_proposal_accept(), 'proposal-accept', () => {
    if (proposal.stale) return;
    const content = editingThis ? s.editor!.content : proposal.content;
    if (!content.trim()) return;
    const input = { decision: 'accepted' as const, content, expectedVersion: proposal.baseVersion };
    void mutate(s, `proposal:${proposal.id}`, () => s.api.decideProposal(proposal.id, { ...input, requestId: requestId(s, proposal.id, input) }), () => { if (editingThis) s.editor = null; });
  }, true);
  accept.disabled = proposal.stale || s.busy.has(`proposal:${proposal.id}`) || (editingThis && !s.editor!.content.trim());
  const reject = button(m.moodboard_proposal_reject(), 'proposal-reject', () => {
    const input = { decision: 'rejected' as const, expectedVersion: proposal.baseVersion };
    void mutate(s, `proposal:${proposal.id}`, () => s.api.decideProposal(proposal.id, { ...input, requestId: requestId(s, proposal.id, input) }), () => { if (editingThis) s.editor = null; });
  });
  reject.disabled = s.busy.has(`proposal:${proposal.id}`);
  const actions = h('div', { class: 'mb-actions' }, accept, reject);
  if (!editingThis) actions.append(button(m.moodboard_proposal_edit(), 'proposal-edit', () => { s.editor = { kind: 'proposal', id: proposal.id, content: proposal.content, baseVersion: proposal.baseVersion, title: '', note: '', reason: '' }; s.preview = false; draw(s); }));
  else actions.append(cancelEditor(s));
  section.append(actions);
  return section;
}
function historySection(s: PanelState): HTMLElement {
  const history = h('details', { class: 'mb-history' }, h('summary', {}, m.moodboard_history()));
  for (const revision of s.snapshot!.revisions) {
    const current = revision.version === currentVersion(s);
    const label = h('summary', {}, m.moodboard_version({ version: String(revision.version) }), h('time', { dateTime: revision.createdAt }, formatDate(revision.createdAt)), current ? h('span', { class: 'mb-badge' }, m.moodboard_current_version()) : null);
    const details = h('details', { class: 'mb-revision' }, label);
    // Rendering large historical documents only when opened keeps normal reads light.
    details.addEventListener('toggle', () => {
      if (!details.open || details.children.length > 1) return;
      details.append(markdown(s, revision.content));
    }, { once: false });
    // The stored revision is the exact text that will be restored; restoration creates a new version.
    const actions = h('div', { class: 'mb-actions' }, button(m.moodboard_download(), 'revision-download', () => downloadMarkdown(revision.content)), bundleButton(s, revision.version));
    if (!current) actions.append(button(m.moodboard_restore_version(), 'revision-restore', () => {
      const input = { version: revision.version, expectedVersion: currentVersion(s), reason: m.moodboard_restore_reason({ version: String(revision.version) }) };
      void mutate(s, 'restore', () => s.api.restore({ ...input, requestId: requestId(s, 'restore', input) }));
    }));
    // Keep the action with its text inside the same expandable revision.
    details.addEventListener('toggle', () => { if (details.open && !actions.isConnected) details.append(actions); });
    history.append(details);
  }
  return history;
}
function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}
function jobRow(s: PanelState, job: MoodboardJob): HTMLElement {
  const status = job.status === 'waiting' ? m.moodboard_job_waiting() : job.status === 'completed' ? m.moodboard_job_completed() : job.status === 'failed' ? m.moodboard_job_failed() : job.status === 'cancelled' ? m.moodboard_job_cancelled() : job.status === 'stale' ? m.moodboard_job_stale() : job.kind === 'search' ? m.moodboard_job_search() : m.moodboard_job_distill();
  const row = h('div', { class: 'mb-job', 'data-status': job.status },
    h('div', { class: 'mb-job__activity' },
      pending(job) ? h('span', { class: 'rm-ai__spinner mb-job__spinner', 'aria-hidden': 'true' }) : null,
      h('div', {}, h('strong', {}, status),
        job.status === 'running' ? h('p', { class: 'mb-hint' }, m.moodboard_job_working()) : null,
        job.error ? h('p', { class: 'mb-hint' }, job.error) : null)));
  if (pending(job)) {
    const stop = button(m.moodboard_job_cancel(), 'job-cancel', () => void mutate(s, `job:${job.id}`, () => s.api.cancelJob(job.id)));
    stop.disabled = s.busy.has(`job:${job.id}`);
    row.append(stop);
  } else {
    row.append(button(m.moodboard_job_dismiss(), 'job-dismiss', () => {
      // Every older finished problem of this kind goes too, so none resurfaces behind it.
      const ids = (s.snapshot?.jobs ?? []).filter((other) => other.kind === job.kind && !pending(other)).map((other) => other.id);
      dismissJobs(s.deps.projectId, ids);
      draw(s);
    }));
  }
  return row;
}
const DISMISSED_KEY = 'orqestria.moodboard.dismissedJobs.'; // i18n-ignore: storage key
function dismissedJobs(projectId: string): Set<string> {
  try { return new Set(JSON.parse(localStorage.getItem(DISMISSED_KEY + projectId) ?? '[]') as string[]); } catch { return new Set(); }
}
function dismissJobs(projectId: string, ids: string[]): void {
  // The runtime lists at most 20 jobs per project, so a short tail keeps every hidden one.
  const next = [...new Set([...dismissedJobs(projectId), ...ids])].slice(-60);
  try { localStorage.setItem(DISMISSED_KEY + projectId, JSON.stringify(next)); } catch { /* Storage unavailable: hidden for this view only. */ }
}
function downloadMarkdown(content: string): void {
  downloadBlob(new Blob([content], { type: 'text/markdown;charset=utf-8' }), 'design.md');
}
function bundleButton(s: PanelState, version: number): HTMLButtonElement {
  const control = button(m.moodboard_download_bundle(), 'design-bundle', () => {
    if (control.disabled) return;
    control.disabled = true;
    void s.api.bundle(version).then((blob) => { if (active(s)) downloadBlob(blob, `design-v${version}.zip`); }, (error) => { if (active(s)) { s.error = errorText(error); draw(s); } }).finally(() => { control.disabled = false; });
  });
  return control;
}
function downloadBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: name, hidden: true });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
