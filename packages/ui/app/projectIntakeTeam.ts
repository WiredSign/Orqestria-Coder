import { m } from '@orqestria/i18n';
import type { ProjectIntakeSession, ServerAgent } from '../src/client/api';
import { h, icon } from '../src/dom';
import { renderAvatar } from '../src/render/card';
import { specialistRole } from '../src/specialistLabels';

/** A review of the real proposed agents; removals are saved by the intake service. */
export function drawIntakeTeam(root: HTMLElement, session: ProjectIntakeSession | null, agents: ServerAgent[], busy: boolean, remove: (id: string) => void, discuss: (text: string, action: string) => void, working: string | null = null): void {
  const plan = session?.plan;
  const members = [...(plan?.team ?? [])];
  if (plan?.leader && !members.some(a => a.agentId === plan.leader!.agentId)) members.unshift({ agentId: plan.leader.agentId, responsibility: plan.leader.reason });
  root.hidden = !plan || (!members.length && !session?.excludedAgentIds?.length);
  root.replaceChildren(h('h3', {}, m.intake_team_review_title()), h('p', { class: 'cai-field__hint' }, m.intake_team_review_hint()));
  const list = h('div', { class: 'project-intake__team-members' });
  for (const member of members) {
    const agent = agents.find(a => a.id === member.agentId);
    const name = agent?.name ?? m.project_lead_unavailable_agent();
    const lead = plan?.leader?.agentId === member.agentId;
    const button = h('button', { type: 'button', class: 'project-intake__team-remove', disabled: busy, 'data-remove-member': member.agentId, 'aria-label': m.intake_team_remove({ name }), title: m.intake_team_remove({ name }) }, icon('bx-x'));
    button.onclick = () => remove(member.agentId);
    list.append(h('article', { class: 'project-intake__team-member' }, renderAvatar({ id: member.agentId, name, avatarUrl: agent?.avatarUrl ?? null }, name, 'project-intake__team-avatar'),
      h('div', {}, h('strong', {}, name), h('p', { class: 'project-intake__team-role' }, agent ? specialistRole(agent) : member.responsibility),
        lead ? h('span', { class: 'project-intake__team-lead' }, m.intake_leader()) : null,
        h('p', {}, member.responsibility), lead && plan!.leader!.reason !== member.responsibility ? h('p', { class: 'cai-field__hint' }, plan!.leader!.reason) : null), button));
  }
  root.append(list);
  if (!members.length) root.append(h('p', {}, m.intake_team_empty()));
  const actions = h('div', { class: 'project-intake__team-actions' });
  for (const [key, label, text] of [['accept',m.intake_team_accept(),m.intake_team_accept_message()],['change',m.intake_team_change(),m.intake_team_change_message()],['expand',m.intake_team_expand(),m.intake_team_expand_message()]] as const) {
    // The answer this button sent is at work: it spins until Cortex replies.
    const pressed = working === key;
    const button = h('button', { type:'button', class:`cai-button${pressed ? ' is-working' : ''}`, disabled:busy || (key === 'accept' && !members.length), [`data-team-${key}`]:'', ...(pressed ? { 'aria-busy': 'true' } : {}) }, pressed ? icon('bx-loader-alt', 'bx-spin') : null, label);
    button.onclick = () => discuss(text, key); actions.append(button);
  }
  root.append(actions);
}
