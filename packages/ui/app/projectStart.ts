import { m } from '@orqestria/i18n';
import type { OrqestriaClient } from '../src/client/api';
import { h, icon } from '../src/dom';
import { isLiveVoiceAvailable } from './newAction';
import { openProjectDialog, type ProjectAdded } from './projectDialog';
import { openProjectIntake } from './projectIntake';
import '../src/projectIntake.css';

/** Every app-level New Project entry chooses its source before collecting any settings. */
export function openProjectStart(client: OrqestriaClient, onAdded: (result: ProjectAdded) => void): void {
  if (document.querySelector('#project-start, #project-intake')) return;
  const previous = document.activeElement as HTMLElement | null;
  const dialog = h('dialog', { id: 'project-start', class: 'cai-dialog project-start', 'aria-labelledby': 'project-start-title', 'aria-describedby': 'project-start-description' });
  const choice = (key: string, glyph: string, title: string, hint: string | null, action: () => void) => {
    const button = h('button', { type: 'button', class: 'project-start__choice', [`data-start-${key}`]: '' }, icon(glyph), h('span', {}, h('strong', {}, title), hint ? h('small', {}, hint) : null), hint ? icon('bx-chevron-right', 'project-start__chevron') : null);
    button.addEventListener('click', () => { dialog.close(); dialog.remove(); action(); }); return button;
  };
  // Talking needs a CLI that can speak (Codex or Antigravity): off, saying why, until one is ready.
  const voice = choice('voice', 'bx-microphone', m.intake_start_speak(), null, () => openProjectIntake(client, onAdded, () => openProjectStart(client, onAdded), { startVoice: true }));
  voice.disabled = true;
  void isLiveVoiceAvailable(client).then((available) => { voice.disabled = !available; voice.title = available ? '' : m.live_poc_connect_required(); });
  const cancel = h('button', { type: 'button', class: 'cai-button' }, m.common_cancel());
  cancel.onclick = () => dialog.close();
  dialog.append(
    h('header', { class: 'project-start__header' },
      h('h2', { id: 'project-start-title' }, m.intake_start_title()),
      h('p', { id: 'project-start-description' }, m.intake_choose())),
    h('section', { class: 'project-start__cortex', 'aria-labelledby': 'project-start-cortex-title' },
      h('h3', { id: 'project-start-cortex-title' }, icon('bx-conversation'), m.intake_start_plan()),
      h('p', {}, m.intake_start_plan_hint()),
      h('div', { class: 'project-start__methods' },
        choice('cortex', 'bx-edit-alt', m.intake_start_write(), null, () => openProjectIntake(client, onAdded, () => openProjectStart(client, onAdded))),
        voice)),
    h('div', { class: 'project-start__alternatives' },
      choice('manual', 'bx-slider-alt', m.intake_manual(), m.intake_manual_hint(), () => openProjectDialog(client, onAdded)),
      choice('existing', 'bx-folder-open', m.setup_mode_existing(), m.intake_existing_hint(), () => openProjectDialog(client, onAdded, 'existing'))),
    h('div', { class: 'cai-dialog__actions' }, cancel));
  dialog.addEventListener('close', () => { dialog.remove(); previous?.focus(); });
  document.body.append(dialog); dialog.showModal();
}
