/**
 * One development-environment job at a time, in memory. A job is `done` only when a fresh status
 * says the environment is ready: an installer's exit code alone proves nothing. After a runtime
 * restart no job is remembered and the next status shows the machine as it is.
 */
import { m, type LocalizedString } from '@orqestria/i18n';
import { DomainError } from '../errors.ts';
import { EnvironmentDeclined, EnvironmentFailure, type EnvironmentFailureCode, type EnvironmentPhase, type EnvironmentProvider, type EnvironmentStatus } from './provider.ts';

export type EnvironmentAction = 'install' | 'repair';

export interface EnvironmentJob {
  action: EnvironmentAction;
  state: 'running' | 'done' | 'declined' | 'failed';
  /** The installer's output; the last 500 lines. */
  lines: string[];
  /** Why it failed, in the language of the request that started it. */
  error: LocalizedString | null;
  startedAt: string;
  finishedAt: string | null;
}

const KEEP_LINES = 500;
const NEEDS: Record<EnvironmentAction, EnvironmentPhase> = { install: 'missing', repair: 'needs_repair' };

const FAILURE: Record<EnvironmentFailureCode, () => LocalizedString> = {
  checksum: () => m.srv_setup_environment_checksum(),
  network: () => m.srv_setup_environment_network(),
  disk: () => m.srv_setup_environment_disk(),
  installer: () => m.srv_setup_environment_installer(),
  timeout: () => m.srv_setup_environment_timeout(),
  locked_volume: () => m.srv_setup_environment_locked_volume(),
  not_now: () => m.srv_setup_environment_not_now(),
  unsupported_machine: () => m.srv_setup_environment_unsupported_machine(),
  unprepared: () => m.srv_setup_environment_unprepared(),
};

export class EnvironmentService {
  private current: EnvironmentJob | null = null;
  private readonly provider: EnvironmentProvider | null;

  constructor(provider: EnvironmentProvider | null) {
    this.provider = provider;
  }

  status(): Promise<EnvironmentStatus> {
    if (!this.provider) return Promise.resolve({ provider: null, phase: 'unsupported', reason: 'platform', version: null, approval: false });
    return this.provider.status();
  }

  job(): EnvironmentJob | null {
    return this.current;
  }

  /** Starts an install or a repair when the machine needs exactly that; a running job is returned as it is. */
  async start(action: EnvironmentAction): Promise<EnvironmentJob> {
    const running = this.running();
    if (running) return running;
    const provider = this.provider;
    const now = await this.status();
    // Another request may have started a job while this one read the status.
    const started = this.running();
    if (started) return started;
    if (!provider || now.phase !== NEEDS[action]) throw new DomainError('conflict', m.srv_setup_environment_not_now(), { action, phase: now.phase });
    const job: EnvironmentJob = { action, state: 'running', lines: [], error: null, startedAt: new Date().toISOString(), finishedAt: null };
    this.current = job;
    void this.run(provider, job);
    return job;
  }

  private running(): EnvironmentJob | null {
    return this.current?.state === 'running' ? this.current : null;
  }

  private async run(provider: EnvironmentProvider, job: EnvironmentJob): Promise<void> {
    const log = (line: string) => {
      job.lines.push(line.replace(/\r$/, ''));
      if (job.lines.length > KEEP_LINES) job.lines.splice(0, job.lines.length - KEEP_LINES);
    };
    // Rendered now, in the language of the request that started the job (as setupInstall.ts does).
    let state: EnvironmentJob['state'] = 'done';
    let error: LocalizedString | null = null;
    try {
      await provider[job.action](log, new AbortController().signal);
      if ((await provider.status()).phase !== 'ready') {
        state = 'failed';
        error = m.srv_setup_environment_not_ready();
      }
    } catch (e) {
      if (e instanceof EnvironmentDeclined) state = 'declined';
      else {
        state = 'failed';
        error = e instanceof EnvironmentFailure ? FAILURE[e.code]() : m.srv_setup_environment_not_started({ reason: (e as Error).message });
      }
    }
    job.error = error;
    job.state = state;
    job.finishedAt = new Date().toISOString();
  }
}
