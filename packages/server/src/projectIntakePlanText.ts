import { m, type Locale } from '@orqestria/i18n';
import type { IntakePlan } from './projectIntakePlan.ts';

/** Shared readable plan for review and the implementation brief; generated prose stays verbatim. */
export function intakePlanText(plan: IntakePlan, locale: Locale, names: Record<string, string> = {}): string {
  const messages = m as unknown as Record<string, (inputs: Record<string, never>, options: { locale: Locale }) => string>;
  const label = (key: string) => messages[`intake_${key.replace(/[A-Z]/g, letter => '_' + letter.toLowerCase())}`]!({}, { locale });
  const parts: string[] = [];
  for (const key of ['mission', 'audience', 'journeys', 'environment', 'firstVersion', 'later', 'success', 'constraints', 'assumptions', 'openQuestions'] as const) {
    const value = plan[key], text = Array.isArray(value) ? value.map(v => `- ${v}`).join('\n') : value;
    if (text) parts.push(`${label(key)}\n${text}`);
  }
  parts.push(`${label('foundation')}\n${label(plan.foundation.strategy)}${plan.foundation.reason ? ` — ${plan.foundation.reason}` : ''}`);
  if (plan.leader) parts.push(`${label('leader')}\n${names[plan.leader.agentId] ?? plan.leader.agentId} — ${plan.leader.reason}`);
  if (plan.team.length) parts.push(`${label('team')}\n${plan.team.map(member => `- ${names[member.agentId] ?? member.agentId}: ${member.responsibility}`).join('\n')}`);
  const op = plan.operations;
  parts.push(`${label('operations')}\n${label('target')}: ${label(op.target === 'later' ? 'production_later' : op.target)}\n${label('debugging')}: ${label(op.debugging)}\n${label('security')}: ${label(op.security)}`);
  if (plan.initialTasks.length) parts.push(`${label('initialTasks')}\n${plan.initialTasks.map((t, i) => `${i + 1}. ${t.title}\n${t.description}\n${t.acceptance.map(a => `- ${a}`).join('\n')}`).join('\n\n')}`);
  return parts.join('\n\n');
}
