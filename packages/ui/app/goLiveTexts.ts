/**
 * Why merged work waits for the person to publish it, in the page's language, from the reason's code
 * (packages/server/src/golive/store.ts WaitReason). A decision by the rules says the rule line it
 * followed; a standing rule that did not cover the publish says why in plain words, never its code.
 */
import { m } from '@orqestria/i18n';
import type { GoLiveWaitReason } from '../src/client/api';

const REFUSALS: Record<string, () => string> = {
  blocked: m.hub_golive_refusal_blocked,
  first_live: m.hub_golive_refusal_first_live,
  offline: m.hub_golive_refusal_offline,
  new_warning: m.hub_golive_refusal_new_warning,
  paid: m.hub_golive_refusal_cost,
  cost: m.hub_golive_refusal_cost,
  dns: m.hub_golive_refusal_dns,
  destructive: m.hub_golive_refusal_destructive,
  test_first: m.hub_golive_refusal_test_first,
};

export function waitReasonText(reason: GoLiveWaitReason): string {
  switch (reason.code) {
    case 'merge_only': return m.hub_golive_reason_merge_only();
    case 'rules': return m.hub_golive_reason_rules({ reason: reason.reason, quote: reason.quote });
    case 'no_decision': return m.hub_golive_reason_no_decision();
    // A rule that no longer stands, or one of another target, is "not switched on" to the person.
    case 'not_covered': return (REFUSALS[reason.refusal] ?? m.hub_golive_refusal_no_rule)();
    case 'test_failed': return m.hub_golive_reason_test_failed();
    case 'live_failed': return m.hub_golive_reason_live_failed();
    case 'busy': return m.hub_golive_reason_busy();
    case 'publish_error': return m.hub_golive_reason_publish_error();
    case 'rolled_back': return m.hub_golive_reason_rolled_back();
    case 'behind': return m.hub_golive_reason_behind({ title: reason.title });
  }
}
