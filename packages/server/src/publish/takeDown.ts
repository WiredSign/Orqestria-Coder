/**
 * What taking a site offline means for Orqestria's own records, whatever the host: which targets a
 * take-down reaches, whether it may be planned at all, and what is true once the site is down, by a
 * take-down run or because it was deleted at the provider. The deleting itself is an adapter's step.
 */
import type { EventStore } from '../events.ts';
import type { DeployAdapter } from './adapters/contract.ts';
import type { PublishStore } from './store.ts';
import type { DeploymentTarget, PlanNotice } from './types.ts';

/** Why a target cannot be taken offline from here: the plan's blocker, and what the page says instead. */
export type TakeDownRefusal = 'take_down_nothing_live' | 'take_down_unsupported' | 'take_down_with_live' | 'take_down_not_created';

/** Why a site that was published is not online: taken down here, or found deleted at the provider. */
export interface Offline { reason: 'taken_down' | 'gone'; at: string }

/** The target and every other one that publishes into the same resource at the provider (a Vercel Test lives in Live's project). */
export function sharingResource(store: PublishStore, target: DeploymentTarget): DeploymentTarget[] {
  if (target.remoteResourceId === null) return [target];
  return [target, ...store.targetsOf(target.projectId).filter((other) => other.id !== target.id && other.state !== 'archived'
    && other.provider === target.provider && other.remoteResourceId === target.remoteResourceId)];
}

export function takeDownRefusal(store: PublishStore, adapter: DeployAdapter | undefined, target: DeploymentTarget): TakeDownRefusal | null {
  if (!store.liveRelease(target.id)) return 'take_down_nothing_live';
  if (!adapter?.takesDown) return 'take_down_unsupported';
  if (target.environment === 'test' && sharingResource(store, target).some((other) => other.environment === 'live')) return 'take_down_with_live';
  if (target.remoteResourceId === null || !store.createdResource(target, target.remoteResourceId)) return 'take_down_not_created';
  return null;
}

/** What the person has to know before they approve, beside what the adapter's plan deletes. */
export function takeDownWarnings(store: PublishStore, target: DeploymentTarget): PlanNotice[] {
  const reached = sharingResource(store, target);
  const names = reached.flatMap((each) => attachedDomains(store, each.id)).map((binding) => binding.host);
  return [
    { code: 'take_down_permanent' },
    ...(reached.some((other) => other.id !== target.id && store.liveRelease(other.id)) ? [{ code: 'take_down_test_too' }] : []),
    ...(names.length ? [{ code: 'take_down_domains', params: { names: names.join(', ') } }] : []),
  ];
}

const attachedDomains = (store: PublishStore, targetId: string) =>
  store.bindingsFor(targetId).filter((binding) => binding.detachedAt === null && binding.attachState === 'attached');

/** A site that was online and is not: publishing it again is a person's decision, never a rule's. */
export function isOffline(store: PublishStore, targetId: string): boolean {
  return store.liveRelease(targetId) === null && store.releases(targetId)[0]?.state === 'retired';
}

export function offlineOf(store: PublishStore, events: EventStore, target: DeploymentTarget): Offline | null {
  if (!isOffline(store, target.id)) return null;
  const event = events.matching(target.projectId, 'publish.target_changed', 'targetId', target.id).findLast((each) => each.payload['change'] === 'offline');
  return event ? { reason: event.payload['reason'] === 'gone' ? 'gone' : 'taken_down', at: event.createdAt } : null;
}

/**
 * The site is down: its version is no longer live. With `resourceGone` the resource itself is gone, for
 * every target that shares it: no earlier version can come back, the id is let go so the next publish
 * makes a new one, and the domains are no longer connected. A plan made before is no longer about what is there.
 * The caller holds the transaction.
 */
export function retire(store: PublishStore, events: EventStore, target: DeploymentTarget, reason: Offline['reason'], resourceGone: boolean, actor: string): void {
  for (const each of resourceGone ? sharingResource(store, target) : [target]) {
    const wasLive = store.liveRelease(each.id) !== null;
    for (const release of store.releases(each.id)) {
      if (release.state === 'live' || (resourceGone && release.state === 'previous')) store.setReleaseState(release.id, 'retired');
    }
    for (const plan of store.plansFor(each.id, ['awaiting_approval', 'approved'])) store.setPlanState(plan.id, 'superseded');
    if (resourceGone) {
      store.updateTarget(each.id, { remoteResourceId: null });
      for (const { id } of attachedDomains(store, each.id)) {
        const binding = store.updateBinding(id, { attachState: 'not_attached', dnsState: 'unknown', tlsState: 'unknown', nextCheckAt: null });
        events.append({
          projectId: each.projectId, type: 'domain.binding_changed',
          payload: { bindingId: id, targetId: each.id, attachState: binding.attachState, dnsState: binding.dnsState, tlsState: binding.tlsState }, actor,
        });
      }
    }
    if (wasLive) events.append({ projectId: each.projectId, type: 'publish.target_changed', payload: { targetId: each.id, change: 'offline', reason }, actor });
  }
}
