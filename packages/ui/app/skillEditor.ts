/**
 * Skill editor — ContentTrail's "Create Skill / Edit Skill" modal, one to one
 * (resources/views/agents/index.blade.php 445–572 markup, 576–803 styles, 819–1120 behaviour):
 * name, short description, assigned AI agents as chips with the Slack-style picker, the Quill
 * instructions editor saving markdown, and the Active switch.
 *
 * Orqestria additions: a Markdown view that keeps the SKILL.md text exactly; discovered skills
 * keep their file content read-only (assignment and the switch still apply); a reminder when the
 * current version is not trusted yet, because untrusted skills never reach an agent.
 */
import { ApiError, type OrqestriaClient, type ServerAgent, type SkillInfo } from '../src/client/api';
import { createAgentPicker } from '../src/agentPicker';
import { m } from '@orqestria/i18n';
import { h, icon } from '../src/dom';
import { createRichEditor } from '../src/richEditor';

export interface SkillEditorOptions {
  client: OrqestriaClient;
  agents: ServerAgent[];
  /** Omitted for "Create Skill". */
  skill?: SkillInfo & { body: string };
  /** Opens with the agent picker expanded (ContentTrail's "Add agent" shortcut on a skill card). */
  openPicker?: boolean;
  onSaved: (skill: SkillInfo) => void;
  /** A new skill is also turned on in this project (the one the person works in). */
  projectId?: string | null;
}

/** Agents that may use the skill: agent-level rules that are not "disabled", when the skill is limited to them. */
export function assignedAgentIds(skill: SkillInfo | undefined): string[] {
  if (!skill || skill.agentScope !== 'assigned') return [];
  return (skill.assignments ?? []).filter((a) => a.agentId && !a.phase && !a.projectId && a.mode !== 'disabled').map((a) => a.agentId!);
}

export function openSkillEditor(options: SkillEditorOptions): HTMLDialogElement {
  const { client, agents, skill } = options;
  const discovered = skill?.source === 'discovered';

  const dialog = h('dialog', { class: 'cai-dialog skill-modal', 'aria-labelledby': 'skill-modal-title' });
  const close = h('button', { type: 'button', class: 'skill-modal__close', 'aria-label': m.common_close() }, icon('bx-x'));
  const name = h('input', { type: 'text', class: 'skill-modal__input', id: 'skill-name', required: true, maxlength: 120, placeholder: m.skills_editor_name_placeholder(), value: skill?.name ?? '' });
  const description = h('input', { type: 'text', class: 'skill-modal__input', id: 'skill-description', maxlength: 2000, placeholder: m.skills_editor_description_placeholder(), value: skill?.description ?? '' });
  name.readOnly = discovered;
  description.readOnly = discovered;

  // ---- Assigned AI agents (Slack-style chips and picker)
  const count = h('span', { class: 'skill-modal__count' });
  const setCount = (n: number) => {
    count.textContent = m.skills_editor_agent_count({ count: n });
  };
  const picker = createAgentPicker({
    agents, selected: assignedAgentIds(skill), multiple: true, id: 'skill-agent-picker', emptyText: m.skills_editor_no_agents(), onChange: (ids) => setCount(ids.length),
  });
  setCount(picker.selected().length);

  // ---- Instructions and the switch
  const editor = createRichEditor({ placeholder: m.skills_editor_instructions_placeholder(), label: m.skills_editor_instructions(), markdown: skill?.body ?? '', readOnly: discovered });
  const active = h('input', { type: 'checkbox', role: 'switch', class: 'skill-modal__switch', id: 'skill-active', checked: skill ? skill.trust !== 'blocked' : true });

  const notices = h('div', {});
  if (discovered && skill?.originPath) {
    notices.appendChild(h('div', { class: 'kb-alert' }, icon('bx-lock-alt'), ` ${m.skills_editor_discovered({ path: skill.originPath })}`));
  }
  if (skill && !skill.usable && skill.trust !== 'blocked' && skill.status === 'available') {
    notices.appendChild(h('div', { class: 'kb-alert kb-alert--warning' }, m.skills_editor_untrusted()));
  }

  const error = h('p', { class: 'cai-error', role: 'alert' });
  const cancel = h('button', { type: 'button', class: 'cai-button skill-modal__cancel' }, m.common_cancel());
  const save = h('button', { type: 'submit', class: 'cai-button cai-button--dark skill-modal__save' }, m.skills_editor_save());

  const form = h('form', { method: 'dialog', novalidate: true },
    h('header', { class: 'skill-modal__header' },
      h('h2', { id: 'skill-modal-title' }, icon('bx-extension', 'skill-modal__icon'), skill ? m.skills_editor_edit_title() : m.skills_editor_create_title()),
      close),
    h('div', { class: 'skill-modal__body' },
      notices,
      h('div', { class: 'skill-modal__group' }, h('label', { class: 'skill-modal__label', for: 'skill-name' }, m.skills_editor_name()), name),
      h('div', { class: 'skill-modal__group' },
        h('label', { class: 'skill-modal__label', for: 'skill-description' }, `${m.skills_editor_description()} `, h('span', { class: 'skill-modal__optional' }, m.skills_editor_optional())),
        description),
      h('div', { class: 'skill-modal__group' },
        h('div', { class: 'skill-modal__agents-head' },
          h('span', { class: 'skill-modal__label skill-modal__label--icon' }, icon('bx-bot', 'skill-modal__icon'), m.skills_editor_agents()),
          count),
        h('p', { class: 'skill-modal__help' }, m.skills_editor_agents_help()),
        picker.el),
      h('div', { class: 'skill-modal__group skill-modal__group--last' },
        h('div', { class: 'skill-modal__editor-head' }, h('span', { class: 'skill-modal__label' }, m.skills_editor_instructions()), editor.modes),
        editor.el,
        h('div', { class: 'skill-modal__hint' }, icon('bx-info-circle'), ` ${m.skills_editor_markdown_hint()}`)),
      h('label', { class: 'skill-modal__switch-row', for: 'skill-active' }, active, h('span', {}, m.skills_editor_active())),
      error),
    h('footer', { class: 'skill-modal__footer' }, cancel, save));

  close.addEventListener('click', () => dialog.close());
  cancel.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    error.textContent = '';
    const body = editor.getMarkdown();
    if (!name.value.trim()) {
      error.textContent = m.skills_give_name();
      name.focus();
      return;
    }
    if (!skill && !body.trim()) {
      error.textContent = m.skills_editor_write_instructions();
      editor.focus();
      return;
    }
    save.disabled = true;
    try {
      const agentIds = picker.selected();
      let saved: SkillInfo;
      if (!skill) {
        saved = await client.createSkill({ name: name.value.trim(), description: description.value.trim(), body, agentIds, active: active.checked, ...(options.projectId ? { projectId: options.projectId } : {}) });
      } else {
        // Only what changed: an untouched editor must not rewrite the stored markdown.
        saved = await client.updateSkill(skill.id, {
          ...(!discovered && name.value.trim() !== skill.name ? { name: name.value.trim() } : {}),
          ...(!discovered && description.value.trim() !== skill.description ? { description: description.value.trim() } : {}),
          ...(!discovered && editor.dirty ? { body } : {}),
          agentIds,
          active: active.checked,
        });
      }
      dialog.close();
      options.onSaved(saved);
    } catch (err) {
      error.textContent = err instanceof ApiError ? err.message : String(err);
      save.disabled = false;
    }
  });

  dialog.appendChild(form);
  document.body.appendChild(dialog);
  dialog.showModal();
  if (options.openPicker) picker.setOpen(true);
  else name.focus();
  return dialog;
}
