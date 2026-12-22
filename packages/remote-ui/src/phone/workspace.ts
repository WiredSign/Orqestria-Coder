import { getLocale, m } from '@orqestria/i18n';
import { h } from './dom';
import './workspace.css';

export interface Discussion {
  actor: string;
  name: string;
  projects: Array<{ id: string; name: string }>;
  projectId: string | null;
  entries: Array<{
    id: number; actor: string; name: string; at: string; text?: string;
    action: 'message' | 'request' | 'approve' | 'reject' | 'queue';
    requestId: number | null; workItemId?: string;
  }>;
}

export type WorkspaceCommand = { action: 'read' | Discussion['entries'][number]['action']; projectId?: string; text?: string; requestId?: number };

/** Both surfaces use the same narrow protocol. No owner token or project data in persistent storage. */
export function mountDiscussion(root: HTMLElement, send: (cmd: WorkspaceCommand) => Promise<Discussion>, logout?: () => void) {
  const who = h('strong');
  const projects = h('select', { 'aria-label': m.remote_team_project() });
  const history = h('div', { class: 'team-feed', role: 'log', 'aria-live': 'polite' });
  const message = h('textarea', { rows: 2, maxlength: 4000, placeholder: m.remote_team_message(), 'aria-label': m.remote_team_message() });
  const error = h('p', { role: 'alert' });
  const button = (label: string, click: () => void) => {
    const b = h('button', { type: 'button' }, label);
    b.addEventListener('click', click);
    return b;
  };
  let timer: ReturnType<typeof setTimeout>;
  let closed = false;
  let generation = 0;
  let saving = false;
  let last = '';
  const submit = (action: 'message' | 'request') => {
    const text = message.value.trim();
    if (text) void update({ action, text });
  };
  const editor = h('div', { class: 'team-compose' }, message,
    h('div', {}, button(m.remote_team_request(), () => submit('request')), button(m.remote_team_send(), () => submit('message'))));
  const top = h('header', {}, h('h3', {}, m.remote_team_title()), who, logout ? button(m.phone_logout(), logout) : null);
  const section = h('section', { class: 'team-discussion' }, top, projects, history, error, editor, h('small', {}, m.remote_team_hint()));
  root.replaceChildren(section);
  projects.addEventListener('change', () => {
    history.replaceChildren();
    message.value = '';
    last = '';
    void update({ action: 'read' });
  });

  function render(view: Discussion) {
    who.textContent = view.name;
    const projectId = view.projectId;
    projects.replaceChildren(...view.projects.map(p => h('option', { value: p.id, selected: p.id === projectId }, p.name)));
    projects.hidden = editor.hidden = !projectId;
    const key = JSON.stringify([projectId, view.entries.at(-1)?.id]);
    if (key === last) return;
    const bottom = history.scrollHeight - history.scrollTop - history.clientHeight < 60;
    last = key;
    history.replaceChildren();
    if (!view.entries.length) history.append(h('p', {}, projectId ? m.remote_team_start() : m.remote_team_empty()));
    const fmt = new Intl.DateTimeFormat(getLocale(), { dateStyle: 'short', timeStyle: 'short' });
    for (const e of view.entries) {
      if (e.action !== 'message' && e.action !== 'request') continue;
      const row = h('article', { class: e.actor === view.actor ? 'team-own' : '' },
        h('header', {}, h('strong', {}, e.name), h('time', { datetime: e.at }, fmt.format(new Date(e.at)))),
        e.action === 'request' ? h('small', {}, m.remote_team_proposal()) : null,
        h('p', {}, e.text));
      if (e.action === 'request') {
        const decisions = view.entries.filter(other => other.requestId === e.id);
        for (const other of decisions) {
          const label = other.action === 'queue' ? m.remote_team_queued() : other.action === 'approve' ? m.remote_team_approved() : m.remote_team_rejected();
          row.append(h('small', {}, label, ' · ', other.name, ' · ', fmt.format(new Date(other.at))));
        }
        if (!decisions.some(other => other.action === 'queue')) {
          const actions = h('div', { class: 'team-actions' });
          if (!decisions.some(other => other.actor === view.actor)) {
            actions.append(button(m.remote_team_approve(), () => void update({ action: 'approve', requestId: e.id })),
              button(m.remote_team_reject(), () => void update({ action: 'reject', requestId: e.id })));
          }
          if (view.actor === 'owner') actions.append(button(m.remote_team_queue(), () => void update({ action: 'queue', requestId: e.id })));
          row.append(actions);
        }
      }
      history.append(row);
    }
    if (bottom) history.scrollTop = history.scrollHeight;
  }

  async function update(cmd: WorkspaceCommand) {
    if (saving || closed) return;
    clearTimeout(timer);
    const seq = ++generation;
    saving = cmd.action !== 'read';
    projects.disabled = saving;
    try {
      const result = await send({ ...cmd, projectId: projects.value || undefined });
      if (closed || generation !== seq) return;
      if (cmd.text && message.value.trim() === cmd.text) message.value = '';
      render(result);
      error.textContent = '';
    } catch (e) {
      if (closed || generation !== seq) return;
      const status = (e as { status?: number })?.status;
      if (status === 401 || status === 403) {
        history.replaceChildren();
        projects.replaceChildren();
        editor.hidden = true;
        last = '';
        if (logout) { logout(); return; }
      }
      error.textContent = e instanceof Error ? e.message : m.phone_unreachable();
    } finally {
      if (!closed && generation === seq) {
        projects.disabled = saving = false;
        timer = setTimeout(() => { if (section.isConnected) void update({ action: 'read' }); }, 4000);
      }
    }
  }
  void update({ action: 'read' });
  return { destroy: () => { closed = true; clearTimeout(timer); section.remove(); } };
}
