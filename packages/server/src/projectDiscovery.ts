/**
 * Getting to know a project that came with its own code (docs/superpowers/specs/2026-12-13-existing-project-discovery-design.md).
 * When a folder with existing code is registered (`project.registered` with `existing`), the lead gets a task
 * that makes the project openable and describes its screens as they are, the overview scan writes the
 * project overview without waiting for a Hub open, and an empty Roadmap gets a plan proposal from it.
 * Every step is an existing path; the Roadmap and the design stay proposals the person applies.
 */
import type { StoredEvent } from './events.ts';
import type { Locale } from '@orqestria/i18n';
import { currentLocale } from './locale.ts';

export interface DiscoveryDeps {
  events: { subscribe(listener: (event: StoredEvent) => void): () => void };
  /** HubSuggestionService.scanNow: true when it stored an overview. */
  scanNow(projectId: string, locale: Locale): Promise<boolean>;
  /** ChatService.startLaunchTask(projectId, {}, 'system', 'discovery'). */
  startTask(projectId: string): void;
  /** Live Roadmap parts of the project. */
  planParts(projectId: string): number;
  /** Roadmap AI proposals that are running or wait for the person. */
  openProposals(projectId: string): number;
  /** RoadmapAi.compose(projectId, {}, 'system'). */
  compose(projectId: string): void;
  /** False while the person has Orqestria's work switched off: nothing starts then. */
  active?(): boolean;
}

/** Starts listening; the returned function stops it. */
export function watchProjectDiscovery(d: DiscoveryDeps): () => void {
  return d.events.subscribe((event) => {
    if (event.type !== 'project.registered' || !event.projectId || event.payload.existing !== true || d.active?.() === false) return;
    const projectId = event.projectId;
    // The language of the request that added the project: the overview and the plan are written in it.
    const locale = currentLocale();
    try {
      d.startTask(projectId);
    } catch (error) {
      console.error('project discovery: the lead task did not start', error); // i18n-ignore: log line
    }
    void d.scanNow(projectId, locale).then((stored) => {
      if (stored && d.planParts(projectId) === 0 && d.openProposals(projectId) === 0) d.compose(projectId);
    }).catch((error: unknown) => {
      console.error('project discovery: overview or plan failed', error); // i18n-ignore: log line
    });
  });
}
