import { m } from '@orqestria/i18n';
import { describe, expect, it } from 'vitest';
import { DomainError } from '../src/errors.ts';
import { EnvironmentDeclined, EnvironmentFailure, type EnvironmentProvider, type EnvironmentStatus } from '../src/environment/provider.ts';
import { EnvironmentService, type EnvironmentJob } from '../src/environment/service.ts';

const status = (over: Partial<EnvironmentStatus> = {}): EnvironmentStatus => ({ provider: 'fake', phase: 'missing', reason: null, version: null, approval: true, ...over });

/** A provider whose answers the test sets; install and repair wait until the test lets them go. */
function fakeProvider(first: EnvironmentStatus) {
  const answers = { current: first, after: status({ phase: 'ready', version: '1.0' }) };
  const calls = { install: 0, repair: 0 };
  let finish: (error?: Error) => void = () => undefined;
  const work = (kind: 'install' | 'repair') => (log: (line: string) => void) => {
    calls[kind]++;
    log(`${kind} started`);
    return new Promise<void>((resolve, reject) => {
      finish = (error) => {
        if (error) reject(error);
        else {
          answers.current = answers.after;
          resolve();
        }
      };
    });
  };
  const provider: EnvironmentProvider = { id: 'fake', status: async () => answers.current, install: work('install'), repair: work('repair') };
  return { provider, answers, calls, finish: (error?: Error) => finish(error) };
}

async function settled(service: EnvironmentService): Promise<EnvironmentJob> {
  for (let i = 0; i < 100; i++) {
    const job = service.job();
    if (job && job.state !== 'running') return job;
    await new Promise((r) => setTimeout(r, 1));
  }
  throw new Error('the job did not finish');
}

describe('EnvironmentService', () => {
  it('reports unsupported without a provider', async () => {
    const service = new EnvironmentService(null);
    expect(await service.status()).toEqual({ provider: null, phase: 'unsupported', reason: 'platform', version: null, approval: false });
    await expect(service.start('install')).rejects.toBeInstanceOf(DomainError);
  });

  it('starts an install only when the environment is missing', async () => {
    for (const phase of ['ready', 'leftover', 'needs_repair', 'busy', 'unsupported'] as const) {
      const fake = fakeProvider(status({ phase }));
      const error = await new EnvironmentService(fake.provider).start('install').catch((e: unknown) => e);
      expect(error).toBeInstanceOf(DomainError);
      expect((error as DomainError).code).toBe('conflict');
      expect(fake.calls.install).toBe(0);
    }
    const fake = fakeProvider(status({ phase: 'missing' }));
    const job = await new EnvironmentService(fake.provider).start('install');
    expect(job).toMatchObject({ action: 'install', state: 'running' });
  });

  it('starts a repair only when it needs repair', async () => {
    const ready = fakeProvider(status({ phase: 'missing' }));
    await expect(new EnvironmentService(ready.provider).start('repair')).rejects.toBeInstanceOf(DomainError);
    const broken = fakeProvider(status({ phase: 'needs_repair', reason: 'daemon_unreachable' }));
    expect(await new EnvironmentService(broken.provider).start('repair')).toMatchObject({ action: 'repair', state: 'running' });
    expect(broken.calls.repair).toBe(1);
  });

  it('returns the running job instead of starting a second, also for calls at the same moment', async () => {
    const fake = fakeProvider(status());
    const service = new EnvironmentService(fake.provider);
    const [first, second] = await Promise.all([service.start('install'), service.start('install')]);
    expect(second).toBe(first);
    expect(await service.start('install')).toBe(first);
    expect(fake.calls.install).toBe(1);
    fake.finish();
    expect(await settled(service)).toMatchObject({ state: 'done', error: null });
  });

  it('is done only when a fresh status is ready', async () => {
    const fake = fakeProvider(status());
    fake.answers.after = status({ phase: 'missing' });
    const service = new EnvironmentService(fake.provider);
    await service.start('install');
    fake.finish();
    const job = await settled(service);
    expect(job.state).toBe('failed');
    expect(job.error).toBe(m.srv_setup_environment_not_ready());
    expect(job.finishedAt).not.toBeNull();
  });

  it('ends declined when the person cancels', async () => {
    const fake = fakeProvider(status());
    const service = new EnvironmentService(fake.provider);
    await service.start('install');
    fake.finish(new EnvironmentDeclined());
    expect(await settled(service)).toMatchObject({ state: 'declined', error: null });
  });

  it('says why a failure happened', async () => {
    const reasons = [
      ['checksum', m.srv_setup_environment_checksum()],
      ['network', m.srv_setup_environment_network()],
      ['installer', m.srv_setup_environment_installer()],
      ['timeout', m.srv_setup_environment_timeout()],
      ['disk', m.srv_setup_environment_disk()],
      ['locked_volume', m.srv_setup_environment_locked_volume()],
      ['not_now', m.srv_setup_environment_not_now()],
      ['unsupported_machine', m.srv_setup_environment_unsupported_machine()],
    ] as const;
    for (const [code, text] of reasons) {
      const fake = fakeProvider(status());
      const service = new EnvironmentService(fake.provider);
      await service.start('install');
      fake.finish(new EnvironmentFailure(code));
      expect(await settled(service)).toMatchObject({ state: 'failed', error: text });
    }
    const fake = fakeProvider(status());
    const service = new EnvironmentService(fake.provider);
    await service.start('install');
    fake.finish(new Error('spawn tar ENOENT'));
    expect((await settled(service)).error).toBe(m.srv_setup_environment_not_started({ reason: 'spawn tar ENOENT' }));
  });

  it('keeps the last 500 log lines', async () => {
    const lines = Array.from({ length: 520 }, (_, i) => `line ${i}`);
    const provider: EnvironmentProvider = {
      id: 'fake',
      status: async () => status(),
      install: async (log) => { for (const line of lines) log(line); },
      repair: async () => undefined,
    };
    const service = new EnvironmentService(provider);
    await service.start('install');
    const job = await settled(service);
    expect(job.lines).toHaveLength(500);
    expect(job.lines[0]).toBe('line 20');
    expect(job.lines.at(-1)).toBe('line 519');
  });
});
