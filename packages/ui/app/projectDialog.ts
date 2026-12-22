/**
 * "Add a project" from anywhere in the app: the setup assistant's project step as a dialog. A new
 * project gets its folder, Git and a README (the Mac's own folder dialog or Orqestria's browser
 * picks where); an existing folder is checked first and gets Git when it has none. Both go through
 * POST /api/setup/project, so the kind's skills and the description as the project brief work as
 * in the first-launch setup.
 */
import { getLocale, m } from '@orqestria/i18n';
import { ApiError, type OrqestriaClient, type SetupFolderInfo, type SetupProjectInput } from '../src/client/api';
import { h, icon } from '../src/dom';
import { chooseProjectLocation, openFolderPicker } from './folderPicker';
import { createProjectTeamSelector } from './projectTeamPicker';
import { baseName, isAbsolutePath } from '../src/paths';
import { newProjectFolder, newProjectNote } from './setup';
import { createProjectLeadCreation } from './projectLead';
import { createProjectFoundationPicker } from './projectFoundationPicker';
import { templateName } from './projectSkills';

export interface ProjectAdded {
  projectId: string;
  /** The conversation in which the lead plans the project's agreed first version, to open instead of a new empty one. */
  conversationId?: string;
  /** False when the folder already was a project and the dialog only opened it. */
  created: boolean;
  /** Text for the Agent Hub composer when a description was written. */
  draft: string | null;
  /** The draft was already agreed (with Cortex): it is sent to the project at once, not left waiting. */
  sendDraft?: boolean;
  /** Files the person gave with the agreed draft, sent with it. */
  draftFiles?: string[];
}

interface DialogContext {
  templates: Array<{ id: string; name: string }>;
  mac: boolean;
  windows: boolean;
}

const message = (error: unknown) => (error instanceof ApiError || error instanceof Error ? error.message : String(error));
const formatNumber = (n: number) => n.toLocaleString(getLocale());
const formatList = (items: string[]) => new Intl.ListFormat(getLocale(), { type: 'conjunction' }).format(items);

/** The project kinds and the platform, asked once: an older runtime without /api/setup has neither. */
let context: Promise<DialogContext> | null = null;
function loadContext(client: OrqestriaClient): Promise<DialogContext> {
  context ??= client.setupState()
    .then((state) => ({ templates: state.templates, mac: state.platform === 'darwin', windows: state.platform === 'win32' }))
    .catch(() => {
      context = null;
      return { templates: [], mac: false, windows: false };
    });
  return context;
}

export function openProjectDialog(client: OrqestriaClient, onAdded: (result: ProjectAdded) => void, initialMode: 'new' | 'existing' = 'new'): void {
  let mode: 'new' | 'existing' = 'new';
  // inPlace: the location is an empty folder the person chose, which becomes the project folder itself.
  const f = { name: '', nameAuto: true, location: '~/Projects', inPlace: false, description: '', existingName: '', existingNameAuto: true, existingDescription: '', initGit: true };
  let info: SetupFolderInfo | null = null;
  let asked = '';
  let busy = false;
  let closed = false;
  let completed = false;
  let intent: {payload: string; key: string} | null = null;
  // The runtime's platform, once known: Windows paths are shown with backslashes.
  let windows = false;

  const dialog = h('dialog', { class: 'cai-dialog project-dialog', id: 'project-dialog', 'aria-labelledby': 'project-dialog-title' });
  const form = h('form', { method: 'dialog', novalidate: true });
  const error = h('p', { class: 'cai-error', role: 'alert' });
  const submit = h('button', { type: 'submit', class: 'cai-button cai-button--dark' });
  const cancel = h('button', { type: 'button', class: 'cai-button' }, m.common_cancel());
  const fields = h('fieldset', {class: 'project-creation-fields'});

  // ------------------------------------------------------------ new project
  const name = h('input', { id: 'project-name', maxlength: '120', autocomplete: 'off', spellcheck: 'false', placeholder: m.setup_required() });
  const kind = h('select', { id: 'project-kind' }, h('option', { value: '' }, m.setup_kind_unsure()));
  const location = h('input', { id: 'project-location', class: 'is-mono', value: f.location, autocomplete: 'off', spellcheck: 'false' });
  location.value = f.location;
  const chooseLocation = h('button', { type: 'button', class: 'cai-button' }, icon('bx-folder-open'), m.setup_choose());
  const description = h('textarea', { id: 'project-description', rows: '3', placeholder: m.setup_description_placeholder() });
  const note = h('p', { class: 'cai-field__hint project-dialog__note' });
  const kindField = h('label', { class: 'cai-field' }, m.setup_kind(), kind);
  const newPane = h('div', { class: 'project-dialog__pane' },
    h('div', { class: 'project-dialog__pair' },
      h('label', { class: 'cai-field' }, m.setup_name(), name),
      kindField),
    h('div', { class: 'cai-field' }, h('label', { for: 'project-location' }, m.setup_location()), h('div', { class: 'path-row' }, location, chooseLocation)),
    h('label', { class: 'cai-field' }, m.setup_description_label(), description),
    note);

  // ------------------------------------------------------------ existing folder
  const folder = h('input', { id: 'project-path', class: 'is-mono', autocomplete: 'off', spellcheck: 'false', placeholder: '~/Code/my-app' }); // i18n-ignore: a path
  const browse = h('button', { type: 'button', class: 'cai-button', id: 'project-browse' }, icon('bx-folder-open'), m.setup_choose());
  const status = h('div', { class: 'project-dialog__status', role: 'status', 'aria-live': 'polite' });
  const existingName = h('input', { id: 'project-existing-name', maxlength: '120', autocomplete: 'off', spellcheck: 'false' });
  const existingDescription = h('textarea', { id: 'project-existing-description', rows: '3', placeholder: m.setup_existing_description_placeholder() });
  const existingPane = h('div', { class: 'project-dialog__pane', hidden: true },
    h('div', { class: 'cai-field' }, h('label', { for: 'project-path' }, m.setup_folder()), h('div', { class: 'path-row' }, folder, browse), status),
    h('label', { class: 'cai-field' }, m.setup_name(), existingName),
    h('label', { class: 'cai-field' }, m.setup_existing_description_label(), existingDescription));

  const segment = (value: 'new' | 'existing', label: string) => {
    const b = h('button', { type: 'button', 'aria-pressed': value === mode ? 'true' : 'false' }, label);
    b.addEventListener('click', () => {
      if (busy || closed) return;
      mode = value;
      for (const s of segments) s.setAttribute('aria-pressed', s === b ? 'true' : 'false');
      newPane.hidden = mode !== 'new';
      existingPane.hidden = mode !== 'existing';
      error.textContent = '';
      update();
    });
    return b;
  };
  const segments = [segment('new', m.setup_mode_new()), segment('existing', m.setup_mode_existing())];

  const ready = (): boolean => {
    if (busy || closed || completed || (mode === 'new' && foundationPicker.pending())) return false;
    if (mode === 'new') return name.value.trim().length > 0 && location.value.trim().length > 0;
    if (!info?.exists || info.tooLarge || info.blocked || info.insideRepository) return false;
    return info.registeredProjectId !== null || info.isGit || f.initGit;
  };

  const teamSelector = createProjectTeamSelector({ client, variant: 'dialog' });
  const leadSelector = createProjectLeadCreation(client);
  const requiredReviewers = h('p', {class: 'cai-field__hint', 'data-required-reviewers': ''}, m.foundations_required_reviewers());
  const foundationPicker = createProjectFoundationPicker({client, onChange: () => update()});
  newPane.insertBefore(foundationPicker.element, note);

  const update = () => {
    f.name = name.value;
    f.location = location.value;
    f.description = description.value;
    foundationPicker.updateDescription(f.description);
    foundationPicker.setActive(mode === 'new');
    foundationPicker.setBusy(busy);
    const foundation = mode === 'new' ? foundationPicker.selection() : null;
    note.textContent = foundation
      ? m.foundations_clone_note({path: newProjectFolder(f.location, f.name, windows)})
      : newProjectNote(f, windows);
    kindField.hidden = Boolean(foundation);
    fields.disabled = busy;
    cancel.disabled = busy;
    teamSelector.updateContext(
      mode === 'new'
        ? { name: name.value, description: description.value, templateIds: kind.value ? [kind.value] : [] }
        : { name: existingName.value || (info?.path ? baseName(info.path) : ''), description: existingDescription.value, templateIds: info?.templates.map((t) => t.id) ?? [] },
    );
    const registered = mode === 'existing' && info?.registeredProjectId;
    teamSelector.element.hidden = Boolean(registered || foundation);
    leadSelector.element.hidden = Boolean(registered);
    requiredReviewers.hidden = Boolean(registered || foundation);
    submit.textContent = busy ? foundation ? m.foundations_cloning() : m.setup_creating() : mode === 'new' ? m.setup_create_project() : registered ? m.setup_open_project() : m.setup_add_project();
    submit.disabled = !ready();
  };

  const statusLine = (ok: boolean, ...body: Array<Node | string | null>) =>
    h('p', { class: `project-dialog__check${ok ? ' is-ok' : ''}` }, icon(ok ? 'bx-check-circle' : 'bx-error-circle'), h('span', {}, ...body));

  const renderStatus = () => {
    status.replaceChildren();
    if (!info) return;
    if (!info.exists) return status.append(statusLine(false, m.setup_folder_missing()));
    if (info.blocked) return status.append(statusLine(false, info.blocked));
    if (info.insideRepository) {
      const repo = info.insideRepository;
      const use = h('button', { type: 'button', class: 'cai-button cai-button--small' }, m.setup_use_repository());
      use.addEventListener('click', () => void check(repo));
      return status.append(statusLine(false, m.setup_folder_inside_repo({ path: repo }), use));
    }
    if (info.registeredProjectId) return status.append(statusLine(true, m.setup_folder_registered()));
    if (info.isGit) {
      const commits = info.commits ?? 0;
      const repo = m.setup_folder_git({ count: commits, label: formatNumber(commits), branch: info.branch ?? '?' });
      const kinds = info.templates.length ? ` ${m.setup_folder_kinds({ kinds: formatList(info.templates.map((t) => templateName(t))) })}` : '';
      return status.append(statusLine(true, `${repo}${kinds}`));
    }
    if (info.tooLarge) return status.append(statusLine(false, m.setup_folder_too_large()));
    const box = h('input', { type: 'checkbox', id: 'project-init-git' });
    box.checked = f.initGit;
    box.addEventListener('change', () => {
      f.initGit = box.checked;
      update();
    });
    const files = info.firstCommitFiles ?? 0;
    status.append(statusLine(false, m.setup_folder_no_git(),
      h('label', { class: 'cai-check', for: 'project-init-git' }, box, m.setup_init_git()),
      m.setup_first_commit({ count: files, label: formatNumber(files) })));
  };

  /** Checks the folder in the box; the same folder is not asked twice in a row. */
  const check = async (path: string) => {
    if (busy || closed) return;
    const wanted = path.trim();
    if (!wanted || wanted === asked) return;
    asked = wanted;
    folder.value = wanted;
    try {
      const checked = await client.setupFolder(wanted);
      if (closed || busy || asked !== wanted) return;
      info = checked;
      asked = folder.value = checked.path;
      if ((f.existingNameAuto || !existingName.value.trim()) && checked.exists) {
        existingName.value = baseName(checked.path);
        f.existingNameAuto = true;
      }
      error.textContent = '';
    } catch (err) {
      if (closed || busy || asked !== wanted) return;
      info = null;
      asked = '';
      error.textContent = message(err);
    }
    renderStatus();
    update();
  };

  name.addEventListener('input', () => {
    f.nameAuto = false;
    update();
  });
  kind.addEventListener('change', update);
  location.addEventListener('input', () => {
    // A typed location is where the project folder is made.
    f.inPlace = false;
    update();
  });
  description.addEventListener('input', update);
  existingDescription.addEventListener('input', update);
  chooseLocation.addEventListener('click', async () => {
    if (busy || closed) return;
    chooseLocation.disabled = true;
    const picked = await chooseProjectLocation(client, location.value.trim() || undefined, (await loadContext(client)).mac);
    chooseLocation.disabled = false;
    if (!picked || busy || closed || mode !== 'new') return;
    location.value = picked.path;
    f.inPlace = picked.empty;
    if (picked.empty && (f.nameAuto || !name.value.trim())) {
      name.value = baseName(picked.path);
      f.nameAuto = true;
    }
    update();
  });

  folder.addEventListener('input', () => {
    if (!info && !asked) return;
    // The check was for another folder: nothing may be added until the new one is checked.
    info = null;
    asked = '';
    renderStatus();
    update();
  });
  folder.addEventListener('change', () => void check(folder.value));
  folder.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || info) return;
    event.preventDefault();
    void check(folder.value);
  });
  browse.addEventListener('click', async () => {
    if (busy || closed) return;
    const typed = folder.value.trim();
    const picked = await openFolderPicker(client, info?.path ?? (isAbsolutePath(typed) ? typed : undefined));
    if (closed || busy || mode !== 'existing') return;
    if (picked) await check(picked);
    folder.focus();
  });
  existingName.addEventListener('input', () => {
    f.existingNameAuto = false;
    update();
  });

  const input = (): SetupProjectInput => {
    const agentIds = teamSelector.selectedAgentIds();
    const projectLead = leadSelector.value();
    if (mode === 'new') {
      return {
        mode: 'new', name: name.value.trim(), location: location.value.trim(),
        ...(f.inPlace ? { inPlace: true } : {}),
        ...(description.value.trim() ? { description: description.value.trim() } : {}),
        ...(kind.value ? { templateId: kind.value } : {}),
        ...(agentIds ? { agentIds } : {}),
        ...(projectLead ? { projectLead } : {}),
      };
    }
    return {
      mode: 'existing', path: info?.path ?? folder.value.trim(),
      ...(existingName.value.trim() ? { name: existingName.value.trim() } : {}),
      ...(existingDescription.value.trim() ? { description: existingDescription.value.trim() } : {}),
      ...(info && !info.isGit ? { initGit: f.initGit } : {}),
      ...(agentIds ? { agentIds } : {}),
        ...(projectLead ? { projectLead } : {}),
    };
  };

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!ready()) return;
    const registered = mode === 'existing' ? info?.registeredProjectId : null;
    if (registered) {
      dialog.close();
      onAdded({ projectId: registered, created: false, draft: null });
      return;
    }
    const brief = (mode === 'new' ? description.value : existingDescription.value).trim();
    const foundation = mode === 'new' ? foundationPicker.selection() : null;
    busy = true;
    error.textContent = '';
    update();
    try {
      await leadSelector.prepare();
      if (closed) return;
      let projectId: string;
      if (foundation) {
        const projectLead = leadSelector.value();
        const request = {name: name.value.trim(), parentPath: location.value.trim(), ...(brief ? {description: brief} : {}), ...(projectLead ? {projectLead} : {}), ...(foundation.preview.previewId ? {previewId: foundation.preview.previewId} : {})};
        const payload = JSON.stringify([foundation.repository.slug, request]);
        if (!intent || intent.payload !== payload) intent = {payload, key: crypto.randomUUID()};
        const result = await client.createRepositoryProject(foundation.repository.slug, request, intent.key);
        projectId = result.projectId;
      } else {
        projectId = (await client.setupCreateProject(input())).project.id;
      }
      completed = true;
      if (closed) return;
      dialog.close();
      onAdded({ projectId, created: true, draft: brief ? m.setup_draft_brief({ description: brief }) : null });
    } catch (err) {
      if (closed || completed) return;
      busy = false;
      error.textContent = message(err);
      update();
    }
  });
  cancel.addEventListener('click', () => {if (!busy) dialog.close();});
  dialog.addEventListener('cancel', (event) => {if (busy) event.preventDefault();});
  dialog.addEventListener('close', () => {closed = true; foundationPicker.dispose(); dialog.remove();});

  fields.append(
    h('div', { class: 'project-dialog__seg', role: 'group', 'aria-label': m.setup_mode_label() }, ...segments),
    newPane,
    existingPane,
    teamSelector.element,
    requiredReviewers,
    leadSelector.element,
  );
  form.append(
    h('h2', { id: 'project-dialog-title' }, m.setup_project_title_add()),
    h('p', { class: 'project-dialog__lead' }, m.setup_project_text()),
    fields,
    error,
    h('div', { class: 'cai-dialog__actions' }, cancel, submit),
  );
  dialog.append(form);
  document.body.appendChild(dialog);
  update();
  dialog.showModal();
  if (initialMode === 'existing') { segments[1]!.click(); folder.focus(); } else name.focus();

  void loadContext(client).then((ctx) => {
    if (closed) return;
    kind.append(...ctx.templates.map((t) => h('option', { value: t.id }, templateName(t))));
    if (!ctx.windows) return;
    windows = true;
    folder.placeholder = '~\\Code\\my-app'; // i18n-ignore: a path
    // The default location in the Windows way, unless the person already chose one.
    if (location.value === '~/Projects' && !f.inPlace) location.value = '~\\Projects'; // i18n-ignore: a path
    update();
  });
}
