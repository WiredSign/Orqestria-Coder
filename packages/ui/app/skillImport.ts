/**
 * Importing skills, in three ways chosen by tabs as the task modal's tabs are: SKILL.md files
 * picked or dropped (several at once, in the task modal's dashed dropzone and attachment rows), a
 * pasted SKILL.md, or a link to one (GitHub file and skill folder pages open as their raw file).
 * Files dropped anywhere on the dialog are added. Every imported skill starts untrusted.
 */
import { ApiError, type OrqestriaClient } from '../src/client/api';
import { m } from '@orqestria/i18n';
import { h, icon } from '../src/dom';
import { fileVisual, formatSize, trackFileDrag } from './attachments';

type Mode = 'file' | 'paste' | 'url';

/** The server's limit for one SKILL.md. */
const MAX_SKILL_BYTES = 256 * 1024;
const TEXT_FILE = /\.(md|markdown|txt)$/i;

interface Picked {
  file: File;
  content: string;
  /** From the front matter; when empty, nameInput names the skill. */
  name: string;
  description: string;
  nameInput: HTMLInputElement;
  problem: string | null;
}

/** The front matter's name and description, shown before importing (the server reads the whole file). */
export function skillPreview(content: string): { name: string; description: string } {
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content)?.[1] ?? '';
  const field = (key: string) => {
    const value = new RegExp(`^${key}:[ \\t]*(.*)$`, 'm').exec(block)?.[1]?.trim() ?? '';
    return /^[|>]-?$/.test(value) ? '' : value.replace(/^(['"])(.*)\1$/, '$2');
  };
  return { name: field('name'), description: field('description') };
}

/** The name a file without one in its front matter gets: its own name, unless it is just SKILL.md. */
export function nameFromFileName(fileName: string): string {
  return /^skill\.md$/i.test(fileName) ? '' : fileName.replace(TEXT_FILE, '');
}

function errorText(error: unknown): string {
  return error instanceof ApiError || error instanceof Error ? error.message : String(error);
}

/** projectId: the imported skills are also turned on in that project. */
export function openSkillImport(client: OrqestriaClient, onImported: () => void, projectId?: string | null): void {
  const project = projectId ?? undefined;
  let mode: Mode = 'file';
  let busy = false;
  const picked: Picked[] = [];

  const dialog = h('dialog', { class: 'cai-dialog cai-dialog--wide skill-import', 'aria-labelledby': 'skill-import-title' });
  const error = h('p', { class: 'cai-error', role: 'alert' });
  const cancel = h('button', { type: 'button', class: 'cai-button' }, m.common_cancel());
  const submit = h('button', { type: 'submit', class: 'cai-button cai-button--dark' }, m.skills_import_submit());

  // Upload: ContentTrail's dashed dropzone and one row per file.
  const input = h('input', { type: 'file', multiple: true, hidden: true, id: 'skill-import-file', accept: '.md,.markdown,.txt,text/markdown,text/plain' });
  const dropzone = h('label', { class: 'td-attach__drop', for: 'skill-import-file' },
    h('span', { class: 'td-attach__drop-icon' }, icon('bx-cloud-upload')),
    h('span', { class: 'td-attach__drop-title' }, m.skills_import_drop_title()),
    h('span', { class: 'td-attach__drop-hint' }, m.skills_import_drop_hint()),
    input);
  dropzone.tabIndex = 0;
  const list = h('div', { class: 'td-attach__list skill-import__list', role: 'list' });
  const filePanel = h('div', { class: 'skill-import__panel' }, dropzone, list);

  // Paste: the whole file; a name is asked for only when its front matter has none.
  const pasted = h('textarea', { rows: 12, placeholder: m.skills_import_paste_placeholder(), 'aria-label': 'SKILL.md' });
  const pastedName = h('input', { maxlength: 120, placeholder: m.skills_name_example() });
  const pastedNameField = h('label', { class: 'cai-field', hidden: true }, m.skills_name_label(), pastedName, h('span', { class: 'cai-field__hint' }, m.skills_import_no_name_hint()));
  const pastedSummary = h('p', { class: 'skill-import__summary', hidden: true });
  const pastePanel = h('div', { class: 'skill-import__panel', hidden: true }, h('label', { class: 'cai-field' }, 'SKILL.md', pasted), pastedSummary, pastedNameField);

  // Link: fetched by the runtime.
  const link = h('input', { type: 'url', placeholder: 'https://github.com/owner/repo/blob/main/skills/api-design/SKILL.md', autocomplete: 'off' });
  const urlPanel = h('div', { class: 'skill-import__panel', hidden: true },
    h('label', { class: 'cai-field' }, m.skills_import_link_label(), link),
    h('ul', { class: 'skill-import__examples' },
      h('li', {}, icon('bxl-github'), m.skills_import_link_github()),
      h('li', {}, icon('bx-file'), m.skills_import_link_raw()),
      h('li', {}, icon('bx-info-circle'), m.skills_import_link_only())));

  const panels: Record<Mode, HTMLElement> = { file: filePanel, paste: pastePanel, url: urlPanel };
  const fileBadge = h('span', { class: 'td-tab__badge', hidden: true });
  const tabs = h('div', { class: 'td-tabs skill-import__tabs', role: 'tablist', 'aria-label': m.skills_import_from() });
  const tabButtons = (Object.entries({ file: m.skills_import_tab_file(), paste: m.skills_import_tab_paste(), url: m.skills_import_tab_url() }) as Array<[Mode, string]>).map(([key, label]) => {
    const tab = h('button', { type: 'button', class: 'td-tab', role: 'tab', id: `skill-import-tab-${key}`, 'aria-controls': `skill-import-panel-${key}`, 'data-mode': key },
      icon(key === 'file' ? 'bx-upload' : key === 'paste' ? 'bx-paste' : 'bx-link'), label, key === 'file' ? fileBadge : null);
    panels[key].id = `skill-import-panel-${key}`;
    panels[key].setAttribute('role', 'tabpanel');
    panels[key].setAttribute('aria-labelledby', tab.id);
    tab.addEventListener('click', () => select(key));
    tabs.appendChild(tab);
    return tab;
  });
  tabs.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    const order: Mode[] = ['file', 'paste', 'url'];
    const next = order[(order.indexOf(mode) + (event.key === 'ArrowRight' ? 1 : order.length - 1)) % order.length]!;
    select(next);
    tabButtons[order.indexOf(next)]!.focus();
  });

  const importable = () => picked.filter((p) => !p.problem);
  const render = () => {
    for (const tab of tabButtons) {
      const selected = tab.dataset.mode === mode;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
    }
    for (const [key, panel] of Object.entries(panels)) panel.hidden = key !== mode;
    fileBadge.hidden = !picked.length;
    fileBadge.textContent = picked.length ? String(picked.length) : '';
    const count = mode === 'file' ? importable().length : 1;
    submit.textContent = busy ? m.skills_import_importing() : mode === 'file' && count > 1 ? m.skills_import_count({ count }) : m.skills_import_submit();
    submit.disabled = busy;
  };
  const select = (next: Mode) => {
    if (mode === next) return;
    mode = next;
    error.textContent = '';
    render();
    if (next === 'paste') pasted.focus();
    else if (next === 'url') link.focus();
  };

  const row = (p: Picked): HTMLElement => {
    const visual = fileVisual(p.file.name);
    const remove = h('button', { type: 'button', class: 'td-attach__btn td-attach__btn--delete', title: m.common_remove(), 'aria-label': m.skills_import_remove_file({ file: p.file.name }) }, icon('bx-x'));
    remove.addEventListener('click', () => {
      picked.splice(picked.indexOf(p), 1);
      fill();
    });
    const meta: Array<HTMLElement | string> = [h('span', {}, formatSize(p.file.size))];
    if (p.problem) meta.push(h('span', { 'aria-hidden': 'true' }, '•'), h('span', { class: 'skill-import__problem' }, icon('bx-error-circle'), p.problem));
    else if (p.name) meta.push(h('span', { 'aria-hidden': 'true' }, '•'), h('span', {}, m.skills_import_imports_as(), h('b', { class: 'skill-import__name' }, p.name)));
    return h('div', { class: `td-attach__row skill-import__row${p.problem ? ' has-problem' : ''}`, role: 'listitem' },
      h('div', { class: 'td-attach__main' },
        h('span', { class: 'td-attach__thumb td-attach__thumb--file', 'data-tone': visual.tone, 'aria-hidden': 'true' }, icon(visual.icon)),
        h('div', { class: 'td-attach__info' },
          h('span', { class: 'td-attach__name skill-import__file', title: p.file.name }, p.file.name),
          h('div', { class: 'td-attach__meta' }, ...meta),
          !p.problem && p.description ? h('p', { class: 'skill-import__desc' }, p.description) : null,
          !p.problem && !p.name ? h('label', { class: 'skill-import__rename' }, m.skills_name_label(), p.nameInput) : null)),
      h('div', { class: 'td-attach__actions' }, remove));
  };
  const fill = () => {
    list.replaceChildren(...picked.map(row));
    render();
  };

  const add = async (files: File[]) => {
    error.textContent = '';
    for (const file of files) {
      if (picked.some((p) => p.file.name === file.name && p.file.size === file.size && p.file.lastModified === file.lastModified)) continue;
      const nameInput = h('input', { maxlength: 120, placeholder: m.skills_name_example(), value: nameFromFileName(file.name) });
      const entry: Picked = { file, content: '', name: '', description: '', nameInput, problem: null };
      if (!TEXT_FILE.test(file.name) && !file.type.startsWith('text/')) entry.problem = m.skills_import_not_markdown();
      else if (file.size > MAX_SKILL_BYTES) entry.problem = m.skills_import_too_large();
      else if (!file.size) entry.problem = m.skills_import_empty();
      else {
        try {
          entry.content = await file.text();
          Object.assign(entry, skillPreview(entry.content));
        } catch (err) {
          entry.problem = m.skills_import_unreadable({ reason: errorText(err) });
        }
      }
      picked.push(entry);
    }
    fill();
  };

  input.addEventListener('change', () => {
    if (input.files?.length) void add(Array.from(input.files));
    input.value = '';
  });
  dropzone.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      input.click();
    }
  });
  // Files dropped anywhere on the dialog go to the upload tab.
  trackFileDrag(dialog, {
    onDragging: (dragging) => {
      if (dragging) select('file');
      dropzone.classList.toggle('is-dragging', dragging);
    },
    onDrop: (files) => {
      select('file');
      void add(files);
    },
  });
  pasted.addEventListener('input', () => {
    const text = pasted.value.trim();
    const { name } = skillPreview(text);
    pastedSummary.hidden = !text || !name;
    pastedSummary.replaceChildren(icon('bx-check-circle'), m.skills_import_imports_as_paste(), h('b', {}, name));
    pastedNameField.hidden = !text || Boolean(name);
  });

  const finish = () => {
    dialog.close();
    onImported();
  };
  const importFiles = async () => {
    const ready = importable();
    if (!ready.length) {
      error.textContent = picked.length ? m.skills_import_none_importable() : m.skills_import_pick_first();
      return;
    }
    const failed: string[] = [];
    let imported = 0;
    for (const p of ready) {
      const name = p.name ? undefined : p.nameInput.value.trim();
      if (name === '') {
        failed.push(m.skills_import_needs_name({ file: p.file.name }));
        continue;
      }
      try {
        await client.importSkill(p.content, name, project);
        picked.splice(picked.indexOf(p), 1);
        imported++;
      } catch (err) {
        failed.push(`${p.file.name}: ${errorText(err)}`);
      }
    }
    fill();
    if (!failed.length) return finish();
    if (imported) onImported();
    error.textContent = `${imported ? `${m.skills_import_imported({ count: imported })} ` : ''}${failed.join('. ')}`;
  };
  const importPasted = async () => {
    if (!pasted.value.trim()) {
      error.textContent = m.skills_import_paste_first();
      return;
    }
    const name = pastedNameField.hidden ? undefined : pastedName.value.trim();
    if (name === '') {
      error.textContent = m.skills_give_name();
      pastedName.focus();
      return;
    }
    await client.importSkill(pasted.value, name, project);
    finish();
  };
  const importLink = async () => {
    if (!link.value.trim()) {
      error.textContent = m.skills_import_link_first();
      return;
    }
    await client.importSkillFromUrl(link.value.trim(), project);
    finish();
  };

  const form = h('form', { method: 'dialog' },
    h('h2', { id: 'skill-import-title' }, m.skills_import_title()),
    h('p', { class: 'cai-field__hint skill-import__lead' }, `${m.skills_import_lead()}${project ? ` ${m.skills_import_lead_project()}` : ''}`),
    tabs, filePanel, pastePanel, urlPanel,
    error,
    h('div', { class: 'cai-dialog__actions' }, cancel, submit));
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy) return;
    busy = true;
    error.textContent = '';
    render();
    try {
      if (mode === 'file') await importFiles();
      else if (mode === 'paste') await importPasted();
      else await importLink();
    } catch (err) {
      error.textContent = errorText(err);
    } finally {
      busy = false;
      render();
    }
  });
  cancel.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  dialog.appendChild(form);
  document.body.appendChild(dialog);
  render();
  dialog.showModal();
}
