/**
 * The development environment as the person sees it, in the setup assistant (setup.ts) and on the
 * System page (system.ts): one sentence on the state, the single action it needs, and what came of
 * the last install or repair. The words never name the provider (Nix): the person need not know it.
 */
import { m } from '@orqestria/i18n';
import { ApiError, type EnvironmentJob, type EnvironmentStatus, type OrqestriaClient } from '../src/client/api';
import { h, icon } from '../src/dom';

export interface EnvironmentView {
  detail: string;
  /** What came of the last job, when it did not end ready. */
  note: string | null;
  action: 'install' | 'repair' | null;
  tone: 'green' | 'gray' | 'yellow' | 'red';
  pill: string;
  busy: boolean;
}

const REASON: Partial<Record<NonNullable<EnvironmentStatus['reason']>, () => string>> = {
  volume_unmounted: () => m.setup_environment_volume_unmounted(),
  daemon_unreachable: () => m.setup_environment_daemon_unreachable(),
  locked_volume: () => m.setup_environment_locked_volume(),
  previous_install: () => m.setup_environment_previous_install(),
  incomplete: () => m.setup_environment_incomplete(),
};

/** Whether this machine has a development environment to show at all. */
export function environmentShown(status: EnvironmentStatus | null | undefined): status is EnvironmentStatus {
  return !!status && (status.phase !== 'unsupported' || status.reason === 'too_old');
}

function baseView(status: EnvironmentStatus): EnvironmentView {
  const view = (detail: string, action: EnvironmentView['action'], tone: EnvironmentView['tone'], pill: string): EnvironmentView => ({ detail, note: null, action, tone, pill, busy: false });
  const reason = (status.reason && REASON[status.reason]?.()) ?? '';
  switch (status.phase) {
    case 'ready': return view(m.setup_environment_ready(), null, 'green', m.setup_environment_pill_ready());
    case 'missing': return view(status.approval ? m.setup_environment_missing() : m.setup_environment_missing_no_approval(), 'install', 'gray', m.setup_environment_pill_missing());
    case 'needs_repair': return view(reason, 'repair', 'yellow', m.setup_environment_pill_repair());
    case 'leftover': return view(reason, null, 'yellow', m.setup_environment_pill_attention());
    case 'busy': return { ...view(m.setup_environment_busy(), null, 'gray', m.setup_environment_pill_working()), busy: true };
    case 'unsupported': return view(status.reason === 'too_old' ? m.setup_environment_too_old({ version: status.version ?? '' }) : '', null, 'yellow', m.setup_environment_pill_attention());
  }
}

export function environmentView(status: EnvironmentStatus, job: EnvironmentJob | null): EnvironmentView {
  if (job?.state === 'running') {
    return { detail: job.action === 'install' ? m.setup_environment_installing() : m.setup_environment_repairing(), note: null, action: null, tone: 'gray', pill: m.setup_environment_pill_working(), busy: true };
  }
  const base = baseView(status);
  if (job?.state === 'declined') return { ...base, note: m.setup_environment_declined() };
  if (job?.state === 'failed' && status.phase !== 'ready') return { ...base, note: job.error, tone: 'red', pill: m.setup_environment_pill_failed() };
  return base;
}

/** A failed request (the runtime restarting, a network blip) is asked again, waiting longer each time, this many times. */
const POLL_RETRIES = 20;
const POLL_MAX_MS = 30_000;

/**
 * Asks every `every` ms while a job runs or the environment is busy; stops when that is over, when
 * the runtime remembers no job, when `alive()` says the view is gone, or on `stop()`.
 */
export function pollEnvironment(client: OrqestriaClient, onChange: (state: { status: EnvironmentStatus; job: EnvironmentJob | null }) => void, every = 2000, alive: () => boolean = () => true): () => void {
  let stopped = false;
  let failures = 0;
  const tick = (delay: number) => setTimeout(async () => {
    if (stopped || !alive()) return;
    const state = await client.setupEnvironment().catch(() => null);
    if (stopped || !alive()) return;
    if (!state) {
      if (++failures <= POLL_RETRIES) tick(Math.min(delay * 2, POLL_MAX_MS));
      return;
    }
    failures = 0;
    onChange(state);
    if (state.job?.state === 'running' || state.status.phase === 'busy') tick(every);
  }, delay);
  tick(every);
  return () => { stopped = true; };
}

/** The System page card; null where this machine has no development environment to show. */
export function environmentCard(client: OrqestriaClient, initial: { status: EnvironmentStatus; job: EnvironmentJob | null } | null): HTMLElement | null {
  if (!initial || !environmentShown(initial.status)) return null;
  const card = h('section', { class: 'int-card sys-environment', 'aria-label': m.setup_environment_title() });
  let stop: (() => void) | null = null;
  const follow = () => {
    stop?.();
    stop = pollEnvironment(client, (state) => draw(state), 2000, () => card.isConnected);
  };
  const draw = (state: { status: EnvironmentStatus; job: EnvironmentJob | null }, error: string | null = null) => {
    const view = environmentView(state.status, state.job);
    const actions = h('div', { class: 'kb-actions' });
    if (view.action) {
      const action = view.action;
      const button = h('button', { type: 'button', class: 'cai-button cai-button--small' }, icon(action === 'install' ? 'bx-download' : 'bx-wrench'), action === 'install' ? m.setup_environment_install() : m.setup_environment_repair());
      button.addEventListener('click', async () => {
        button.disabled = true;
        try {
          const job = await (action === 'install' ? client.setupEnvironmentInstall() : client.setupEnvironmentRepair());
          draw({ status: state.status, job });
          follow();
        } catch (err) {
          // The runtime's own reason in the person's language; anything else is a generic failure.
          draw(state, err instanceof ApiError ? err.message : m.setup_install_failed());
        }
      });
      actions.append(button);
    }
    card.replaceChildren(
      h('div', { class: 'sys-notices__head' }, h('h2', {}, icon('bx-package'), m.setup_environment_title()), h('span', { class: `kb-pill kb-pill--${view.tone}` }, view.pill)),
      h('p', { class: 'dash-muted', style: 'margin:0 0 10px', role: 'status', 'aria-live': 'polite' }, view.detail),
      ...(view.note ? [h('p', { class: view.tone === 'red' ? 'cai-error' : 'dash-muted', style: 'margin:0 0 10px' }, view.note)] : []),
      ...(error ? [h('p', { class: 'cai-error', role: 'alert', style: 'margin:0 0 10px' }, error)] : []),
      ...(view.action ? [actions] : []),
    );
  };
  draw(initial);
  if (initial.job?.state === 'running' || initial.status.phase === 'busy') follow();
  return card;
}
