/**
 * Go-live's entries in a task's timeline, worded in the language of the request that reads them
 * (design §6.2, §9.1): what happened, the version and the address, the rule line a decision followed,
 * and the one place to go next. Reasons are plain words, never codes.
 */
import { m } from '@orqestria/i18n';
import type { RuleRefusal } from '../publish/approvals.ts';
import type { Json } from '../publish/types.ts';
import type { GoLiveEntry, WaitReason } from './store.ts';

export type EntryLink = { kind: 'publish' } | { kind: 'url'; url: string };

const REFUSALS: Record<RuleRefusal, () => string> = {
  blocked: m.srv_work_golive_refusal_blocked,
  no_rule: m.srv_work_golive_refusal_no_rule,
  revoked: m.srv_work_golive_refusal_no_rule,
  expired: m.srv_work_golive_refusal_no_rule,
  other_target: m.srv_work_golive_refusal_no_rule,
  not_publish: m.srv_work_golive_refusal_no_rule,
  first_live: m.srv_work_golive_refusal_first_live,
  offline: m.srv_work_golive_refusal_offline,
  new_warning: m.srv_work_golive_refusal_new_warning,
  paid: m.srv_work_golive_refusal_cost,
  cost: m.srv_work_golive_refusal_cost,
  dns: m.srv_work_golive_refusal_dns,
  destructive: m.srv_work_golive_refusal_destructive,
  test_first: m.srv_work_golive_refusal_test_first,
};

/** Why the work waits, in plain words; a decision by the rules adds the line it followed. */
export function reasonText(reason: WaitReason): string {
  switch (reason.code) {
    case 'merge_only': return m.srv_work_golive_reason_merge_only();
    case 'rules': return `${reason.reason}\n${m.srv_work_golive_body_by_rules({ quote: reason.quote })}`;
    case 'no_decision': return m.srv_work_golive_reason_no_decision();
    case 'not_covered': return (REFUSALS[reason.refusal] ?? m.srv_work_golive_refusal_no_rule)();
    case 'test_failed': return m.srv_work_golive_reason_test_failed();
    case 'live_failed': return m.srv_work_golive_reason_live_failed();
    case 'busy': return m.srv_work_golive_reason_busy();
    case 'publish_error': return m.srv_work_golive_reason_publish_error();
    case 'rolled_back': return m.srv_work_golive_reason_rolled_back();
    case 'behind': return m.srv_work_golive_reason_behind({ title: reason.title });
  }
}

export function entryTitle(entry: GoLiveEntry): string {
  switch (entry.kind) {
    case 'published': return entry.payload['environment'] === 'test' ? m.srv_work_timeline_golive_published_test() : m.srv_work_timeline_golive_published_live();
    case 'waiting': return m.srv_work_timeline_golive_waiting();
    case 'failed': return m.srv_work_timeline_golive_failed();
    case 'other_branch': return m.srv_work_timeline_golive_other_branch({ branch: text(entry.payload['branch']) });
  }
}

export function entryBody(entry: GoLiveEntry): string {
  const p = entry.payload;
  switch (entry.kind) {
    case 'published': {
      const sha = text(p['sha']).slice(0, 7);
      const subject = text(p['subject']);
      const lines: string[] = [subject ? m.srv_work_golive_body_version({ sha, subject }) : m.srv_work_golive_body_version_only({ sha })];
      if (text(p['url'])) lines.push(text(p['url']));
      if (p['by'] === 'person') lines.push(m.srv_work_golive_body_by_you());
      else if (text(p['quote'])) lines.push(m.srv_work_golive_body_by_rules({ quote: text(p['quote']) }));
      return lines.join('\n');
    }
    case 'waiting': return reasonText(p['reason'] as unknown as WaitReason);
    case 'failed': return m.srv_work_golive_body_failed();
    case 'other_branch': return '';
  }
}

/** Where the entry leads: the published address, or the Publish page for anything that waits or failed. */
export function entryLink(entry: GoLiveEntry): EntryLink | undefined {
  if (entry.kind === 'published') return text(entry.payload['url']) ? { kind: 'url', url: text(entry.payload['url']) } : undefined;
  if (entry.kind === 'waiting' || entry.kind === 'failed') return { kind: 'publish' };
  return undefined;
}

const text = (value: Json | undefined): string => (typeof value === 'string' ? value : '');
