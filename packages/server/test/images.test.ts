/**
 * Making pictures for a run and keeping them where the person looks: beside the work item or the Hub
 * reply the run is for. A run reaches the service through a token of its own; it may only take
 * references from its owner and its working folder, and only a writing run saves a picture into its
 * folder. No Codex runs here: a fake engine writes small PNGs, as the real one leaves them in its
 * job folder.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { m, verbatim } from '@orqestria/i18n';
import type { ProbeResult } from '@orqestria/providers';
import { afterEach, describe, expect, it } from 'vitest';
import { HUB_TASK_DEFAULTS } from '../src/chatTasks.ts';
import { migrate } from '../src/db.ts';
import { attachmentOptions, ScriptedBackend, type ExecutionRequest, type ExecutionResult, type ScriptFn } from '../src/execution/backend.ts';
import type { ImageEngine, ImageFailure, ImageJob, ImageJobResult } from '../src/images/engine.ts';
import { ImageService, type ImageRunContext } from '../src/images/service.ts';
import { imageToolNames } from '../src/images/tools.ts';
import { migrations } from '../src/migrations.ts';
import { ProviderHealthService } from '../src/providerHealth.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, fakeListModels, fakeProbe, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
let rt: Runtime | undefined;

afterEach(async () => {
  await rt?.chat.idle();
  await rt?.orchestrator.waitForIdle();
  rt?.close();
  rt = undefined;
  if (dir) cleanup(dir);
  dir = undefined;
});

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
const CHATGPT: Partial<ProbeResult> = { auth: { state: 'logged_in', method: 'ChatGPT', source: 'test' } };
const API_KEY: Partial<ProbeResult> = { auth: { state: 'logged_in', method: 'an API key - sk-…', source: 'test' } };

/** Writes the pictures a job asks for into a folder of its own, each with bytes of its own, and counts the disposals. */
class FakeEngine implements ImageEngine {
  readonly jobs: ImageJob[] = [];
  disposed = 0;
  /** How many of the pictures asked for come back (all by default), why the rest did not, and Codex's last message. */
  answer: { made?: number; failure?: ImageFailure; message?: string } = {};
  /** While set, every job waits for it before it answers. */
  hold: Promise<void> | null = null;
  private readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  async generate(job: ImageJob): Promise<ImageJobResult> {
    this.jobs.push(job);
    if (this.hold) await this.hold;
    const folder = join(this.root, randomUUID());
    mkdirSync(folder, { recursive: true });
    const made = Math.min(this.answer.made ?? job.count, job.count);
    const images = Array.from({ length: made }, (_, i) => {
      const path = join(folder, `image-${i + 1}.png`);
      writeFileSync(path, Buffer.concat([PNG, Buffer.from(randomUUID())]));
      return { path, mime: 'image/png' as const };
    });
    return {
      images,
      missing: job.count - made,
      failure: made < job.count ? this.answer.failure ?? 'failed' : null,
      message: this.answer.message ?? null,
      dispose: async () => {
        this.disposed += 1;
        rmSync(folder, { recursive: true, force: true });
      },
    };
  }
}

/** A promise a test settles itself. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/**
 * A runtime whose Codex is signed in with ChatGPT (as the last probe found it), a project, a work
 * item, and the context of a writing run on that work item in the project's folder.
 */
async function setup(script?: ScriptFn) {
  dir = scratchDir();
  const codex = { answer: CHATGPT };
  const providers = new ProviderHealthService({
    cwd: dir,
    ttlMs: 0,
    probeFn: async (adapter, cwd) => (adapter.id === 'codex' ? { provider: 'codex', installed: true, version: 'test', auth: { state: 'logged_in', source: 'test' }, ...codex.answer } : fakeProbe!(adapter, cwd)),
    listModelsFn: fakeListModels!,
  });
  const engine = new FakeEngine(join(dir, 'jobs'));
  const backend = new ScriptedBackend(script ? { script } : {});
  const runtime = makeRuntime(dir, {}, { providers, imageEngine: engine, backend });
  rt = runtime;
  await runtime.providers.get();
  const repo = await makeRepo(dir);
  const project = await runtime.projects.register({ repoPath: repo, name: 'Demo' }, 'test');
  const item = runtime.workItems.create({ projectId: project.id, type: 'task', title: 'Landing page' }, 'test');
  const ctx: ImageRunContext = { mode: 'workspace_write', owner: { type: 'work_item', workItemId: item.id }, projectId: project.id, agentId: 'agent-iris', agentName: 'Iris', cwd: repo };
  return { rt: runtime, engine, backend, codex, project, item, ctx, repo, dir };
}

const eventsOf = (runtime: Runtime, type: string) => runtime.events.readAfter({ limit: 10_000 }).filter((event) => event.type === type);
const generatedRows = (runtime: Runtime) => runtime.db.prepare('SELECT * FROM generated_images ORDER BY rowid').all() as Array<Record<string, unknown>>;
const attachmentCount = (runtime: Runtime) => (runtime.db.prepare('SELECT COUNT(*) AS n FROM attachments').get() as { n: number }).n;

/** A run of an agent on `provider` for the work item, given the tool as McpService gives it (runAccess), and what its token stands for. */
function access(f: Awaited<ReturnType<typeof setup>>, provider: 'claude-code' | 'codex' = 'claude-code', mode: ImageRunContext['mode'] = 'read_only') {
  f.rt.images.listening(4317);
  const agent = f.rt.agents.create({ name: `Iris ${randomUUID().slice(0, 4)}`, role: 'Designer', provider, preferredModel: null, fallbackModels: [] } as never, 'test');
  const given = f.rt.images.runAccess(agent, f.project.id, f.repo, { mode, owner: { type: 'work_item', workItemId: f.item.id } })!;
  const ctx = f.rt.images.contextFor(given.codex.env!.ORQESTRIA_IMAGES_TOKEN!)!;
  return { given, ctx, folder: ctx.folder! };
}

describe('making images', () => {
  it('makes images for a work item and attaches them to it', async () => {
    const f = await setup();
    const out = await f.rt.images.generate(f.ctx, { prompt: '  Blue hero background, soft light ', count: 2 });

    expect(out.missing).toBe(0);
    expect(out.images.map((image) => image.name)).toEqual(['blue-hero-background-soft-light-1.png', 'blue-hero-background-soft-light-2.png']);
    const attached = f.rt.attachments.forOwner('work_item', f.item.id);
    const ids = out.images.map((image) => image.attachmentId);
    expect(attached.map((a) => a.id)).toEqual(ids);
    expect(attached.map((a) => [a.kind, a.createdBy])).toEqual([['image', 'Iris'], ['image', 'Iris']]);
    // A path the agent can read the picture from.
    expect(out.images.map((image) => image.path)).toEqual(f.rt.attachments.files(attached).map((file) => file.path));
    expect(f.engine.jobs).toEqual([{ prompt: 'Blue hero background, soft light', shape: 'landscape', transparent: false, count: 2, references: [], signal: expect.any(AbortSignal) }]);

    expect(generatedRows(f.rt)).toEqual(ids.map((id) => ({
      attachment_id: id, project_id: f.project.id, agent_id: 'agent-iris', agent_name: 'Iris', prompt: 'Blue hero background, soft light',
      work_item_id: f.item.id, conversation_id: null, message_id: null, created_at: expect.any(String),
    })));
    const events = eventsOf(f.rt, 'images.generated');
    expect(events.map((event) => [event.projectId, event.actor, event.payload])).toEqual([[f.project.id, 'Iris', { workItemId: f.item.id, attachmentIds: ids, agentId: 'agent-iris', agentName: 'Iris' }]]);
    expect(f.rt.images.generatedIds([...ids, randomUUID()])).toEqual(new Set(ids));
    expect(f.rt.images.generatedIds([])).toEqual(new Set());
    expect(f.engine.disposed).toBe(1);
  });

  it('attaches images made during a Hub reply to that reply', async () => {
    const f = await setup();
    const sketch = await f.rt.attachments.upload(f.project.id, { name: 'sketch.png', mime: 'image/png', bytes: PNG }, 'gabor');
    const sent = await f.rt.chat.send(f.project.id, { message: 'Hi', attachmentIds: [sketch.id] }, 'gabor');
    await f.rt.chat.idle();
    const reply = f.rt.chat.get(sent.conversation.id).messages.find((message) => message.role === 'assistant')!;
    const ctx: ImageRunContext = { ...f.ctx, mode: 'read_only', owner: { type: 'chat_reply', conversationId: sent.conversation.id, messageId: reply.id } };

    // The person's files in the conversation are references the reply may use.
    const out = await f.rt.images.generate(ctx, { prompt: 'A cat on a sofa', count: 2, shape: 'square', transparent: true, references: [sketch.id] });
    const ids = out.images.map((image) => image.attachmentId);
    expect(f.rt.attachments.forOwner('chat_message', reply.id).map((a) => a.id)).toEqual(ids);
    expect(f.rt.attachments.forOwner('work_item', f.item.id)).toEqual([]);
    expect(f.engine.jobs[0]).toMatchObject({ shape: 'square', transparent: true, references: f.rt.attachments.files([sketch]).map((file) => file.path) });
    expect(generatedRows(f.rt).map((row) => [row.work_item_id, row.conversation_id, row.message_id])).toEqual([[null, sent.conversation.id, reply.id], [null, sent.conversation.id, reply.id]]);
    expect(eventsOf(f.rt, 'images.generated').map((event) => event.payload)).toEqual([{ conversationId: sent.conversation.id, messageId: reply.id, attachmentIds: ids, agentId: 'agent-iris', agentName: 'Iris' }]);
  });

  it('names files in plain ASCII', async () => {
    const f = await setup();
    const nameOf = async (prompt: string) => (await f.rt.images.generate(f.ctx, { prompt })).images[0]!.name;
    expect(await nameOf('Árvíztűrő tükörfúrógép, kék háttér')).toBe('arvizturo-tukorfurogep-kek-hatter-1.png');
    expect(await nameOf('Große Straße im Œuvre')).toBe('grosse-strasse-im-oeuvre-1.png');
    // At most 6 words and 48 characters.
    expect(await nameOf('one two three four five six seven eight')).toBe('one-two-three-four-five-six-1.png');
    expect(await nameOf('Pneumonoultramicroscopicsilicovolcanoconiosis and more')).toBe('pneumonoultramicroscopicsilicovolcanoconiosis-1.png');
    expect(await nameOf('x'.repeat(60))).toBe(`${'x'.repeat(48)}-1.png`);
    expect(await nameOf('!!! ??? 日本語の絵')).toBe('image-1.png');
  });

  it('refuses when the work item has no room, and makes nothing', async () => {
    const f = await setup();
    for (let i = 0; i < 49; i++) {
      await f.rt.attachments.upload(f.project.id, { name: `note-${i}.txt`, mime: 'text/plain', bytes: Buffer.from(`note ${i}`), workItemId: f.item.id }, 'gabor');
    }
    await expect(f.rt.images.generate(f.ctx, { prompt: 'Hero', count: 2 })).rejects.toMatchObject({ code: 'validation_error', message: m.srv_mcp_images_work_item_full({ room: 1 }) });
    expect(f.engine.jobs).toHaveLength(0);
    expect(f.rt.attachments.forOwner('work_item', f.item.id)).toHaveLength(49);

    // One fits, and then none.
    await f.rt.images.generate(f.ctx, { prompt: 'Hero', count: 1 });
    expect(f.rt.attachments.forOwner('work_item', f.item.id)).toHaveLength(50);
    await expect(f.rt.images.generate(f.ctx, { prompt: 'Hero' })).rejects.toMatchObject({ message: m.srv_mcp_images_work_item_full({ room: 0 }) });
    expect(f.engine.jobs).toHaveLength(1);
  });

  it('refuses while switched off, unavailable, or Codex is blocked', async () => {
    const f = await setup();
    await f.rt.images.update({ enabled: false }, 'test');
    await expect(f.rt.images.generate(f.ctx, { prompt: 'Hero' })).rejects.toMatchObject({ message: m.srv_mcp_images_off() });
    await f.rt.images.update({ enabled: true }, 'test');

    f.codex.answer = API_KEY;
    await f.rt.providers.get();
    await expect(f.rt.images.generate(f.ctx, { prompt: 'Hero' })).rejects.toMatchObject({ message: m.srv_mcp_images_unavailable() });

    f.codex.answer = CHATGPT;
    await f.rt.providers.get();
    f.rt.monitor.recordOutcome('codex', { ok: false, errorClass: 'rate_limited' }, 'test');
    expect(f.rt.engines.blockOf('codex')).toBe('held');
    // The reason reads as words, in the language of the request.
    await expect(f.rt.images.generate(f.ctx, { prompt: 'Hero' })).rejects.toMatchObject({ message: m.srv_mcp_images_blocked({ reason: m.task_block_engine_held() }) });
    expect(String(m.srv_mcp_images_blocked({ reason: m.task_block_engine_held() }))).toBe('Codex cannot make images right now (out of quota).');

    expect(f.engine.jobs).toHaveLength(0);
  });

  it("says why no image came back, with Codex's last message", async () => {
    const f = await setup();
    const said = 'The request was rejected by the safety system.';
    f.engine.answer = { made: 0, failure: 'refused', message: said };
    const refused = m.srv_mcp_images_codex_said({ reason: m.srv_mcp_images_refused(), message: verbatim(said) });
    await expect(f.rt.images.generate(f.ctx, { prompt: 'Hero' })).rejects.toMatchObject({ code: 'conflict', message: refused });
    expect(String(refused)).toBe(`ChatGPT refused to make this image. You may rephrase a genuine request once; if it is refused again, say so in your answer. Codex said: ${said}`);
    expect(f.engine.disposed).toBe(1);
    expect(attachmentCount(f.rt)).toBe(0);
    expect(eventsOf(f.rt, 'images.generated')).toEqual([]);
    // Without a message, the reason alone.
    for (const [failure, reason] of [['limit', m.srv_mcp_images_limit()], ['timeout', m.srv_mcp_images_timeout()], ['failed', m.srv_mcp_images_failed()]] as const) {
      f.engine.answer = { made: 0, failure };
      await expect(f.rt.images.generate(f.ctx, { prompt: 'Hero' }), failure).rejects.toMatchObject({ code: 'conflict', message: reason });
    }

    // Some came back: those are kept, and the rest is counted as missing.
    f.engine.answer = { made: 1, failure: 'refused', message: 'one was refused' };
    const out = await f.rt.images.generate(f.ctx, { prompt: 'Hero', count: 3 });
    expect([out.images.length, out.missing]).toEqual([1, 2]);
  });

  it('refuses at once while 6 calls are being made or wait their turn, and takes calls again as they end', async () => {
    const f = await setup();
    const gate = deferred();
    f.engine.hold = gate.promise;
    const calls = Array.from({ length: 6 }, () => f.rt.images.generate(f.ctx, { prompt: 'Hero' }));
    for (let i = 0; i < 200 && f.engine.jobs.length < 6; i++) await new Promise((r) => setTimeout(r, 5));
    expect(f.engine.jobs).toHaveLength(6);
    const busy = m.srv_mcp_images_busy();
    await expect(f.rt.images.generate(f.ctx, { prompt: 'Hero' })).rejects.toMatchObject({ code: 'conflict', message: busy });
    expect(String(busy)).toBe('Orqestria is making too many images right now. Try again in a few minutes, or say so in your answer.');
    expect(f.engine.jobs).toHaveLength(6);
    gate.resolve();
    await Promise.all(calls);
    f.engine.hold = null;
    // A call that fails gives its place back too.
    f.engine.answer = { made: 0 };
    await expect(f.rt.images.generate(f.ctx, { prompt: 'Hero' })).rejects.toMatchObject({ message: m.srv_mcp_images_failed() });
    f.engine.answer = {};
    await f.rt.images.generate(f.ctx, { prompt: 'Hero' });
    expect(f.engine.jobs).toHaveLength(8);
  });

  it("takes references only from the run's owner and its folder", async () => {
    const f = await setup();
    const epic = f.rt.workItems.create({ projectId: f.project.id, type: 'epic', title: 'Website' }, 'test');
    const sub = f.rt.workItems.create({ projectId: f.project.id, type: 'task', title: 'Hero', parentId: epic.id }, 'test');
    const ctx: ImageRunContext = { ...f.ctx, owner: { type: 'work_item', workItemId: sub.id } };
    const own = await f.rt.attachments.upload(f.project.id, { name: 'logo.png', mime: 'image/png', bytes: PNG, workItemId: sub.id }, 'gabor');
    const fromEpic = await f.rt.attachments.upload(f.project.id, { name: 'brand.png', mime: 'image/png', bytes: PNG, workItemId: epic.id }, 'gabor');
    mkdirSync(join(f.repo, 'img'));
    writeFileSync(join(f.repo, 'img', 'ref.png'), PNG);

    await f.rt.images.generate(ctx, { prompt: 'Hero', references: [own.id, fromEpic.id, 'img/ref.png'] });
    expect(f.engine.jobs[0]!.references).toEqual([...f.rt.attachments.files([own, fromEpic]).map((file) => file.path), realpathSync(join(f.repo, 'img', 'ref.png'))]);

    // Another project's picture, a sibling work item's picture, and a file that is not a picture.
    const otherProject = await f.rt.projects.register({ repoPath: await makeRepo(f.dir, 'other'), name: 'Other' }, 'test');
    const foreign = await f.rt.attachments.upload(otherProject.id, { name: 'secret.png', mime: 'image/png', bytes: PNG }, 'gabor');
    const sibling = await f.rt.attachments.upload(f.project.id, { name: 'sibling.png', mime: 'image/png', bytes: PNG, workItemId: f.item.id }, 'gabor');
    const notes = await f.rt.attachments.upload(f.project.id, { name: 'notes.txt', mime: 'text/plain', bytes: Buffer.from('notes'), workItemId: sub.id }, 'gabor');
    // Files outside the folder: above it, by an absolute path, and through a link out of it.
    writeFileSync(join(f.dir, 'x.png'), PNG);
    symlinkSync(join(f.dir, 'x.png'), join(f.repo, 'img', 'link.png'));
    for (const ref of [foreign.id, sibling.id, notes.id, '../x.png', join(f.repo, 'img', 'ref.png'), 'img/link.png', 'README.md', 'img/missing.png', 'img']) {
      await expect(f.rt.images.generate(ctx, { prompt: 'Hero', references: [ref] }), ref).rejects.toMatchObject({ code: 'validation_error', message: m.srv_mcp_images_reference({ ref }) });
    }
    expect(f.engine.jobs).toHaveLength(1);
  });

  it('takes a picture the run can see by the path its prompt lists', async () => {
    const f = await setup();
    const fileOf = (attachment: { id: string }) => f.rt.attachments.files([f.rt.attachments.get(attachment.id)])[0]!.path;
    // A later step of the work item passes the path of a picture an earlier step made.
    const { images: [earlier] } = await f.rt.images.generate(f.ctx, { prompt: 'Blue hero background' });
    await f.rt.images.generate(f.ctx, { prompt: 'Darker', references: [earlier!.path] });
    expect(f.engine.jobs[1]!.references).toEqual([earlier!.path]);

    // A later reply passes the path of a picture an earlier reply of its conversation made.
    const first = await f.rt.chat.send(f.project.id, { message: 'Draw a cat' }, 'gabor');
    await f.rt.chat.idle();
    const reply = (messageId: string): ImageRunContext => ({ ...f.ctx, mode: 'read_only', owner: { type: 'chat_reply', conversationId: first.conversation.id, messageId } });
    const { images: [cat] } = await f.rt.images.generate(reply(first.messages[1]!.id), { prompt: 'A cat' });
    const second = await f.rt.chat.send(f.project.id, { conversationId: first.conversation.id, message: 'Darker' }, 'gabor');
    await f.rt.chat.idle();
    await f.rt.images.generate(reply(second.messages[1]!.id), { prompt: 'A darker cat', references: [cat!.path] });
    expect(f.engine.jobs[3]!.references).toEqual([cat!.path]);

    // The path of a picture of another work item or another conversation, of a file that is not a
    // picture, or of a picture's folder.
    const sibling = f.rt.workItems.create({ projectId: f.project.id, type: 'task', title: 'Sibling' }, 'test');
    const theirs = await f.rt.attachments.upload(f.project.id, { name: 'sibling.png', mime: 'image/png', bytes: PNG, workItemId: sibling.id }, 'gabor');
    const notes = await f.rt.attachments.upload(f.project.id, { name: 'notes.txt', mime: 'text/plain', bytes: Buffer.from('notes'), workItemId: f.item.id }, 'gabor');
    for (const ref of [fileOf(theirs), cat!.path, fileOf(notes), dirname(earlier!.path)]) {
      await expect(f.rt.images.generate(f.ctx, { prompt: 'Hero', references: [ref] }), ref).rejects.toMatchObject({ code: 'validation_error', message: m.srv_mcp_images_reference({ ref }) });
    }
    await expect(f.rt.images.generate(reply(second.messages[1]!.id), { prompt: 'Cat', references: [earlier!.path] })).rejects.toMatchObject({ code: 'validation_error' });
    expect(f.engine.jobs).toHaveLength(4);
  });

  it('validates the request', async () => {
    const f = await setup();
    const refuses = (input: Parameters<ImageService['generate']>[1], message: string) => expect(f.rt.images.generate(f.ctx, input), JSON.stringify(input).slice(0, 80)).rejects.toMatchObject({ code: 'validation_error', message });
    await refuses({ prompt: '' }, m.srv_mcp_images_prompt());
    await refuses({ prompt: '   ' }, m.srv_mcp_images_prompt());
    await refuses({ prompt: 'x'.repeat(4001) }, m.srv_mcp_images_prompt());
    await refuses({ prompt: 'Hero', count: 0 }, m.srv_mcp_images_count());
    await refuses({ prompt: 'Hero', count: 5 }, m.srv_mcp_images_count());
    await refuses({ prompt: 'Hero', count: 1.5 }, m.srv_mcp_images_count());
    await refuses({ prompt: 'Hero', references: Array.from({ length: 9 }, (_, i) => `img/${i}.png`) }, m.srv_mcp_images_references());
    // What an agent sends over the wire is not typed.
    await refuses({ prompt: 'Hero', shape: 'wide' as never }, m.srv_mcp_images_shape());
    await refuses({ prompt: 42 as never }, m.srv_mcp_images_prompt());
    await refuses({ prompt: 'Hero', references: 'img/ref.png' as never }, m.srv_mcp_images_references());
    expect(f.engine.jobs).toHaveLength(0);

    await f.rt.images.generate(f.ctx, { prompt: 'x'.repeat(4000), count: 4 });
    expect(f.engine.jobs).toHaveLength(1);
  });

  it('keeps an image whose run already ended', async () => {
    const f = await setup();
    const { token, release } = f.rt.images.mint(f.ctx);
    const gate = deferred();
    f.engine.hold = gate.promise;
    const making = f.rt.images.generate(f.rt.images.contextFor(token)!, { prompt: 'Hero' });
    await new Promise((r) => setTimeout(r, 10));
    expect(f.engine.jobs).toHaveLength(1);
    release();
    expect(f.rt.images.contextFor(token)).toBeNull();
    gate.resolve();
    const out = await making;
    expect(f.rt.attachments.forOwner('work_item', f.item.id).map((a) => a.id)).toEqual([out.images[0]!.attachmentId]);
  });

  it('leaves nothing behind when the owner is gone', async () => {
    const f = await setup();
    let gate = deferred();
    f.engine.hold = gate.promise;
    const making = f.rt.images.generate(f.ctx, { prompt: 'Hero', count: 2 });
    await new Promise((r) => setTimeout(r, 10));
    f.rt.workItems.remove(f.item.id, 'test');
    gate.resolve();
    await expect(making).rejects.toMatchObject({ message: m.srv_mcp_images_owner_gone() });
    expect(attachmentCount(f.rt)).toBe(0);
    expect(generatedRows(f.rt)).toEqual([]);
    expect(eventsOf(f.rt, 'images.generated')).toEqual([]);
    expect(f.engine.disposed).toBe(1);
    // A run on a deleted work item does not even start a job.
    await expect(f.rt.images.generate(f.ctx, { prompt: 'Hero' })).rejects.toMatchObject({ message: m.srv_mcp_images_owner_gone() });
    expect(f.engine.jobs).toHaveLength(1);

    // A Hub reply whose conversation was removed meanwhile.
    const sent = await f.rt.chat.send(f.project.id, { message: 'Hi' }, 'test');
    await f.rt.chat.idle();
    const reply = f.rt.chat.get(sent.conversation.id).messages.find((message) => message.role === 'assistant')!;
    gate = deferred();
    f.engine.hold = gate.promise;
    const replying = f.rt.images.generate({ ...f.ctx, owner: { type: 'chat_reply', conversationId: sent.conversation.id, messageId: reply.id } }, { prompt: 'Hero' });
    await new Promise((r) => setTimeout(r, 10));
    f.rt.chat.remove(sent.conversation.id, 'test');
    gate.resolve();
    await expect(replying).rejects.toMatchObject({ message: m.srv_mcp_images_owner_gone() });
    expect(attachmentCount(f.rt)).toBe(0);
  });
});

describe('saving images into the project', () => {
  it("saves a generated image into a writing run's folder", async () => {
    const f = await setup();
    const [image] = (await f.rt.images.generate(f.ctx, { prompt: 'Hero' })).images;
    const bytes = (await f.rt.attachments.content(image!.attachmentId)).bytes;

    expect(await f.rt.images.save(f.ctx, { attachmentId: image!.attachmentId, path: 'public/img/hero.png' })).toEqual({ path: 'public/img/hero.png' });
    expect(readFileSync(join(f.repo, 'public', 'img', 'hero.png')).equals(bytes)).toBe(true);
    // Without an extension it gets the real one; an existing file is replaced.
    expect(await f.rt.images.save(f.ctx, { attachmentId: image!.attachmentId, path: 'public/img/banner' })).toEqual({ path: 'public/img/banner.png' });
    expect(readFileSync(join(f.repo, 'public', 'img', 'banner.png')).equals(bytes)).toBe(true);
    writeFileSync(join(f.repo, 'public', 'img', 'hero.png'), 'old');
    await f.rt.images.save(f.ctx, { attachmentId: image!.attachmentId, path: 'public/img/hero.png' });
    expect(readFileSync(join(f.repo, 'public', 'img', 'hero.png')).equals(bytes)).toBe(true);
    // The extension's case does not matter, and the path comes back as the folder sees it.
    expect(await f.rt.images.save(f.ctx, { attachmentId: image!.attachmentId, path: './public//img/Logo.PNG' })).toEqual({ path: 'public/img/Logo.PNG' });
  });

  it('saves an image named by the path generate_image returned or the prompt lists, in the run that may see it', async () => {
    const f = await setup();
    const run = access(f, 'claude-code', 'workspace_write');
    const later = access(f, 'codex', 'workspace_write');
    const [image] = (await f.rt.images.generate(run.ctx, { prompt: 'Hero' })).images;
    const bytes = (await f.rt.attachments.content(image!.attachmentId)).bytes;
    const file = f.rt.attachments.files([f.rt.attachments.get(image!.attachmentId)])[0]!.path;

    // The path the tool returned, in the run's own folder, and the attachment's path a later step's prompt lists.
    expect(await f.rt.images.save(run.ctx, { attachmentId: image!.path, path: 'public/a.png' })).toEqual({ path: 'public/a.png' });
    expect(await f.rt.images.save(later.ctx, { attachmentId: file, path: 'public/b' })).toEqual({ path: 'public/b.png' });
    for (const name of ['a.png', 'b.png']) expect(readFileSync(join(f.repo, 'public', name)).equals(bytes)).toBe(true);

    // Not through another run's folder, nor the path of a picture the run cannot see, nor a file that is no picture of it.
    const other = f.rt.workItems.create({ projectId: f.project.id, type: 'task', title: 'Other' }, 'test');
    const theirs = await f.rt.attachments.upload(f.project.id, { name: 'theirs.png', mime: 'image/png', bytes: PNG, workItemId: other.id }, 'gabor');
    writeFileSync(join(f.dir, 'loose.png'), PNG);
    for (const given of [image!.path, f.rt.attachments.files([theirs])[0]!.path, join(f.dir, 'loose.png'), 'public/a.png']) {
      await expect(f.rt.images.save(later.ctx, { attachmentId: given, path: 'public/c.png' }), given).rejects.toMatchObject({ code: 'not_found', message: m.srv_mcp_images_unknown({ id: given }) });
    }
    expect(existsSync(join(f.repo, 'public', 'c.png'))).toBe(false);
    run.given.release();
    later.given.release();
  });

  it('refuses to save from a read-only run, outside the folder, or under the wrong extension', async () => {
    const f = await setup();
    const [image] = (await f.rt.images.generate(f.ctx, { prompt: 'Hero' })).images;
    const attachmentId = image!.attachmentId;
    const save = (path: string, ctx: ImageRunContext = f.ctx) => f.rt.images.save(ctx, { attachmentId, path });

    await expect(save('public/hero.png', { ...f.ctx, mode: 'read_only' })).rejects.toMatchObject({ message: m.srv_mcp_images_save_read_only() });
    mkdirSync(join(f.dir, 'outside'));
    symlinkSync(join(f.dir, 'outside'), join(f.repo, 'out'));
    mkdirSync(join(f.repo, 'public'));
    symlinkSync(join(f.dir, 'outside', 'target.png'), join(f.repo, 'public', 'linked.png'));
    mkdirSync(join(f.repo, 'public', 'dir.png'));
    for (const path of ['../x.png', '/tmp/x.png', join(f.repo, 'abs.png'), 'out/x.png', 'out/deeper/x.png', 'public/linked.png', 'public/dir.png', 'README.md/x.png', '.git/hero.png', 'public/', '', '.']) {
      await expect(save(path), path).rejects.toMatchObject({ code: 'validation_error', message: m.srv_mcp_images_save_path({ path }) });
    }
    await expect(save('public/hero.jpg')).rejects.toMatchObject({ code: 'validation_error', message: m.srv_mcp_images_save_extension({ path: 'public/hero.jpg', ext: 'png' }) });
    await expect(save('public/hero.png.txt')).rejects.toMatchObject({ message: m.srv_mcp_images_save_extension({ path: 'public/hero.png.txt', ext: 'png' }) });

    // An image the run cannot see: another work item's, or none at all.
    const other = f.rt.workItems.create({ projectId: f.project.id, type: 'task', title: 'Other' }, 'test');
    const otherCtx: ImageRunContext = { ...f.ctx, owner: { type: 'work_item', workItemId: other.id } };
    await expect(save('public/hero.png', otherCtx)).rejects.toMatchObject({ code: 'not_found', message: m.srv_mcp_images_unknown({ id: attachmentId }) });
    await expect(f.rt.images.save(f.ctx, { attachmentId: 'not-an-id', path: 'public/hero.png' })).rejects.toMatchObject({ message: m.srv_mcp_images_unknown({ id: 'not-an-id' }) });

    // Nothing was written anywhere.
    expect(existsSync(join(f.dir, 'x.png'))).toBe(false);
    expect(existsSync(join(f.repo, 'abs.png'))).toBe(false);
    expect(existsSync(join(f.dir, 'outside', 'x.png'))).toBe(false);
    expect(existsSync(join(f.dir, 'outside', 'deeper'))).toBe(false);
    expect(existsSync(join(f.dir, 'outside', 'target.png'))).toBe(false);
    expect(existsSync(join(f.repo, 'public', 'hero.png'))).toBe(false);
    expect(existsSync(join(f.repo, 'public', 'hero.jpg'))).toBe(false);
  });
});

describe('images in the task', () => {
  it('shows each generated image in the task conversation', async () => {
    const f = await setup();
    const first = f.rt.conversation.post(f.item.id, { kind: 'comment', body: 'Make the hero blue' }, 'gabor').comment;
    const out = await f.rt.images.generate(f.ctx, { prompt: 'Blue hero background', count: 2 });
    const last = f.rt.conversation.post(f.item.id, { kind: 'comment', body: 'Nice' }, 'gabor').comment;
    // Another work item's images are not in this conversation.
    const other = f.rt.workItems.create({ projectId: f.project.id, type: 'task', title: 'Other' }, 'test');
    await f.rt.images.generate({ ...f.ctx, owner: { type: 'work_item', workItemId: other.id } }, { prompt: 'Elsewhere' });
    // The moments decide the order: the images come between the two comments.
    f.rt.db.prepare('UPDATE comments SET created_at = ? WHERE id = ?').run('2026-10-21T10:00:00.000Z', first.id);
    f.rt.db.prepare('UPDATE generated_images SET created_at = ?').run('2026-10-21T10:01:00.000Z');
    f.rt.db.prepare('UPDATE comments SET created_at = ? WHERE id = ?').run('2026-10-21T10:02:00.000Z', last.id);

    const entries = f.rt.conversation.timeline(f.item.id).filter((entry) => entry.kind === 'comment' || entry.kind === 'image');
    expect(entries.map((entry) => (entry.kind === 'image' ? entry.kind : entry.body))).toEqual(['Make the hero blue', 'image', 'image', 'Nice']);
    expect(entries.slice(1, 3)).toEqual(out.images.map((image) => ({
      at: '2026-10-21T10:01:00.000Z', kind: 'image', author: 'Iris', agentId: 'agent-iris', title: m.srv_work_timeline_image(),
      body: `![${image.name}](attachment:${image.attachmentId})`, prompt: 'Blue hero background',
    })));
    expect(String(entries[1]!.title)).toBe('Made an image');
  });

  it('lists generated images to later steps without sending them as pictures', async () => {
    const f = await setup(async (req) => {
      if (req.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] }) };
      if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, `${req.phase}.txt`), 'x\n');
      return { answer: `# ${req.phase}\n\ndone` };
    });
    for (const [name, provider] of [['Leo', 'claude-code'], ['Maya', 'codex'], ['Nova', 'antigravity']] as const) {
      f.rt.agents.create({ name, role: 'Engineer', provider, preferredModel: null, fallbackModels: [] } as never, 'test');
    }
    const epic = f.rt.workItems.create({ projectId: f.project.id, type: 'epic', title: 'Landing' }, 'gabor');
    const sub = f.rt.workItems.create({ projectId: f.project.id, type: 'subtask', title: 'Hero section', parentId: epic.id, acceptance: ['Shows the hero'] }, 'gabor');
    const logo = await f.rt.attachments.upload(f.project.id, { name: 'logo.png', mime: 'image/png', bytes: PNG, workItemId: sub.id }, 'gabor');
    const { images: [made] } = await f.rt.images.generate({ ...f.ctx, owner: { type: 'work_item', workItemId: sub.id } }, { prompt: 'Blue hero background' });
    const logoPath = f.rt.attachments.files([logo])[0]!.path;

    await f.rt.orchestrator.start(sub.id, 'gabor');
    await f.rt.orchestrator.waitForIdle();
    // A subtask runs the small workflow: one lead and one reviewer; its testing step calls no model.
    expect(f.backend.calls.map((c) => c.role)).toEqual(['lead', 'reviewer']);
    const heading = 'Images agents made for this work item';
    for (const call of f.backend.calls) {
      const files = new Map(call.attachments!.map((file) => [basename(file.path), file]));
      expect([...files.keys()].sort()).toEqual(['blue-hero-background-1.png', 'logo.png']);
      // The person's own picture goes along with the prompt as before; the agent's is opened from its path.
      expect(files.get('logo.png')).not.toHaveProperty('withPrompt');
      expect(files.get('blue-hero-background-1.png')).toMatchObject({ kind: 'image', withPrompt: false });
      expect(attachmentOptions(call.attachments).images).toEqual([logoPath]);
      // One group of its own, after the person's files, that lists the picture and nothing else.
      const group = call.prompt.indexOf(heading);
      expect(group).toBeGreaterThan(call.prompt.indexOf('Files attached to this work item'));
      expect(call.prompt.indexOf(logoPath)).toBeLessThan(group);
      expect(call.prompt.indexOf(made!.path)).toBeGreaterThan(group);
      expect(call.prompt.indexOf(made!.path)).toBe(call.prompt.lastIndexOf(made!.path));
      // With its attachment id beside the path, for save_image and references.
      expect(call.prompt).toContain(`${made!.path} (attachment id: ${made!.attachmentId})`);
      expect(call.prompt).not.toContain(`attachment id: ${logo.id}`);
    }
  });
});

describe('images in the Agent Hub', () => {
  /** The image token a run carries: Claude's as the bearer header of its run file, Codex's in its environment. */
  function tokenOf(req: ExecutionRequest): string {
    const claude = req.mcp?.claude?.definitions.orqestria_images as { headers: { Authorization: string } } | undefined;
    return claude ? claude.headers.Authorization.replace(/^Bearer /, '') : req.mcp!.env!.ORQESTRIA_IMAGES_TOKEN!;
  }

  /** Every reply makes one picture through the tool, with its run's own token, then ends as `then` says. */
  const drawing = (then: Partial<ExecutionResult>): ScriptFn => async (req) => {
    await rt!.images.generate(rt!.images.contextFor(tokenOf(req))!, { prompt: 'Blue hero background' });
    return then;
  };

  /** The context of a run that answers in the Hub: it only reads, and its pictures go under its reply. */
  const replyCtx = (ctx: ImageRunContext, conversationId: string, messageId: string): ImageRunContext => ({ ...ctx, mode: 'read_only', owner: { type: 'chat_reply', conversationId, messageId } });

  it('shows images made during a reply under that reply', async () => {
    const f = await setup(drawing({ answer: 'Here is the background.' }));
    f.rt.images.listening(4317);
    const sent = await f.rt.chat.send(f.project.id, { message: 'Draw a hero background' }, 'gabor');
    await f.rt.chat.idle();
    const reply = f.rt.chat.message(sent.messages[1]!.id);
    expect(reply).toMatchObject({ status: 'done', content: 'Here is the background.' });
    expect(reply.attachments.map((a) => [a.name, a.kind])).toEqual([['blue-hero-background-1.png', 'image']]);
    expect(f.rt.chat.message(sent.messages[0]!.id).attachments).toEqual([]);

    // The next reply learns of it as a file of that reply, by the path it may open it from (and pass
    // as a reference), but is not sent it as a picture.
    await f.rt.chat.send(f.project.id, { conversationId: sent.conversation.id, message: 'Make it darker' }, 'gabor');
    await f.rt.chat.idle();
    const next = f.backend.calls.find((call) => call.prompt.includes("The person's message:\nMake it darker"))!;
    expect(next.prompt).toContain('Cortex: Here is the background. [attached: blue-hero-background-1.png]');
    const heading = next.prompt.indexOf('Images agents made earlier in this conversation');
    expect(heading).toBeGreaterThan(-1);
    expect(next.prompt.indexOf(f.rt.attachments.files(reply.attachments)[0]!.path)).toBeGreaterThan(heading);
    expect(next.prompt).toContain(`${f.rt.attachments.files(reply.attachments)[0]!.path} (attachment id: ${reply.attachments[0]!.id})`);
    expect(next.attachments?.map((file) => [basename(file.path), file.withPrompt])).toEqual([['blue-hero-background-1.png', false]]);
  });

  it('lists the newest reply images that fit to a later reply', async () => {
    const f = await setup();
    let conversationId: string | undefined;
    let made = 0;
    const turn = async (message: string, files: number, picture?: { prompt: string; count: number }) => {
      const ids = [];
      for (let i = 0; i < files; i++) ids.push((await f.rt.attachments.upload(f.project.id, { name: `own-${++made}.png`, mime: 'image/png', bytes: PNG }, 'gabor')).id);
      const sent = await f.rt.chat.send(f.project.id, { ...(conversationId ? { conversationId } : {}), message, attachmentIds: ids }, 'gabor');
      await f.rt.chat.idle();
      conversationId = sent.conversation.id;
      if (picture) await f.rt.images.generate(replyCtx(f.ctx, conversationId, sent.messages[1]!.id), picture);
    };
    // 28 of the person's files leave room for 2 of the 3 pictures: the newest.
    await turn('First', 10, { prompt: 'Old picture', count: 1 });
    await turn('Second', 10);
    await turn('Third', 8, { prompt: 'New picture', count: 2 });
    await turn('Make it darker', 0);

    const call = f.backend.calls.find((c) => c.prompt.includes("The person's message:\nMake it darker"))!;
    const pictures = (prefix: string) => f.rt.attachments.files(f.rt.chat.get(conversationId!).messages.flatMap((msg) => msg.attachments).filter((a) => a.name.startsWith(prefix))).map((file) => file.path);
    const listed = call.prompt.slice(call.prompt.indexOf('Images agents made earlier in this conversation'));
    for (const path of pictures('new-picture')) expect(listed).toContain(path);
    expect(call.prompt).not.toContain(pictures('old-picture')[0]!);
    const readable = call.attachments!.map((file) => basename(file.path));
    expect(readable).toHaveLength(30);
    expect(readable.slice(28)).toEqual(['new-picture-1.png', 'new-picture-2.png']);
  });

  it('keeps the images of a reply that failed', async () => {
    const f = await setup(drawing({ ok: false, exitCode: 3, answer: '' }));
    f.rt.images.listening(4317);
    const sent = await f.rt.chat.send(f.project.id, { message: 'Draw a hero background' }, 'gabor');
    await f.rt.chat.idle();
    const reply = f.rt.chat.message(sent.messages[1]!.id);
    expect(reply.status).toBe('failed');
    expect(reply.attachments.map((a) => a.name)).toEqual(['blue-hero-background-1.png']);
  });

  it('posts the images of a task followed from the Hub as a note', async () => {
    const f = await setup();
    const sent = await f.rt.chat.send(f.project.id, { message: 'Build the landing page' }, 'gabor');
    await f.rt.chat.idle();
    const task = f.rt.chat.tasks.create({
      id: randomUUID(), conversationId: sent.conversation.id, projectId: f.project.id, speakerAgentId: null, originMessageId: sent.messages[1]!.id,
      title: 'Landing page', summary: '', consult: [], path: 'chat', autonomy: 'auto', status: 'running', settings: HUB_TASK_DEFAULTS,
    }, 'test');
    f.rt.chat.tasks.update(task.id, { workItemIds: [f.item.id] }, 'test');
    const out = await f.rt.images.generate(f.ctx, { prompt: 'Blue hero background', count: 2 });
    // A work item no task of the Hub follows.
    const other = f.rt.workItems.create({ projectId: f.project.id, type: 'task', title: 'Other' }, 'test');
    await f.rt.images.generate({ ...f.ctx, owner: { type: 'work_item', workItemId: other.id } }, { prompt: 'Elsewhere' });
    // The notes are written once the event is out.
    await new Promise((r) => setImmediate(r));

    const notes = f.rt.chat.get(sent.conversation.id).messages.filter((message) => message.kind === 'note');
    expect(notes.map((note) => [note.note, note.content])).toEqual([[{ kind: 'images', title: 'Landing page', count: 2, agent: 'Iris' }, 'Iris made 2 images for "Landing page".']]);
    expect(notes[0]!.attachments.map((a) => a.id)).toEqual(out.images.map((image) => image.attachmentId));
    expect(f.rt.db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE kind = 'note'").get()).toEqual({ n: 1 });
  });

  it("a work item made from the conversation takes the person's files first", async () => {
    const f = await setup(async () => ({ answer: 'Do it.\n```orqestria-work-items\n[{"title": "Build the hero", "type": "task"}]\n```' }));
    const upload = async (name: string) => (await f.rt.attachments.upload(f.project.id, { name, mime: 'image/png', bytes: PNG }, 'gabor')).id;

    const sent = await f.rt.chat.send(f.project.id, { message: 'Build this', attachmentIds: [await upload('sketch.png'), await upload('logo.png')] }, 'gabor');
    await f.rt.chat.idle();
    await f.rt.images.generate(replyCtx(f.ctx, sent.conversation.id, sent.messages[1]!.id), { prompt: 'Blue hero background' });
    const { workItem } = f.rt.chat.createProposal(sent.messages[1]!.id, 0, 'gabor');
    expect(f.rt.attachments.forOwner('work_item', workItem.id).map((a) => a.name)).toEqual(['sketch.png', 'logo.png', 'blue-hero-background-1.png']);

    // 49 of the person's own files leave room for one image: the newest a reply made.
    let conversationId: string | undefined;
    let last = '';
    let made = 0;
    const turn = async (files: number) => {
      const ids = [];
      for (let i = 0; i < files; i++) ids.push(await upload(`own-${++made}.png`));
      const more = await f.rt.chat.send(f.project.id, { ...(conversationId ? { conversationId } : {}), message: `Batch of ${files}`, attachmentIds: ids }, 'gabor');
      await f.rt.chat.idle();
      conversationId = more.conversation.id;
      last = more.messages[1]!.id;
    };
    for (const files of [10, 10, 10]) await turn(files);
    await f.rt.images.generate(replyCtx(f.ctx, conversationId!, last), { prompt: 'Between the files' });
    for (const files of [10, 9]) await turn(files);
    await f.rt.images.generate(replyCtx(f.ctx, conversationId!, last), { prompt: 'Latest picture' });
    const names = (id: string) => f.rt.attachments.forOwner('work_item', id).map((a) => a.name);
    const room = names(f.rt.chat.createProposal(last, 0, 'gabor').workItem.id);
    expect(room).toHaveLength(50);
    expect(room.filter((name) => !name.startsWith('own-'))).toEqual(['latest-picture-1.png']);

    // 50 of the person's own files fill the work item: no image a reply made goes along.
    await turn(1);
    const full = names(f.rt.chat.createProposal(last, 0, 'gabor').workItem.id);
    expect(full).toHaveLength(50);
    expect(full.every((name) => name.startsWith('own-'))).toBe(true);
  });

  it('gives each run of a consult round, draft, view and final answer, a token of its own for its own message, and ends it with the run', async () => {
    const tokens: Array<{ agent: string; token: string; owner: ImageRunContext['owner'] }> = [];
    const f = await setup(async (req) => {
      const token = tokenOf(req);
      const ctx = rt!.images.contextFor(token)!;
      tokens.push({ agent: req.agent.name, token, owner: ctx.owner });
      const prompt = req.agent.name === 'Otto' ? 'Otto view' : req.prompt.includes('You asked') ? 'Final hero' : 'Draft sketch';
      await rt!.images.generate(ctx, { prompt });
      return { answer: prompt === 'Draft sketch' ? 'Mine first.\n\n```orqestria-consult\n[{"agent":"Otto","question":"Which colour?"}]\n```' : `${prompt}.` };
    });
    f.rt.images.listening(4317);
    f.rt.agents.create({ name: 'Otto', role: 'Designer', provider: 'claude-code' }, 'test');
    const sent = await f.rt.chat.send(f.project.id, { message: 'Plan the hero' }, 'gabor');
    await f.rt.chat.idle();

    const messages = f.rt.chat.get(sent.conversation.id).messages;
    const [draft, view, final] = (['draft', 'view', 'final'] as const).map((step) => messages.find((x) => x.round?.step === step)!);
    expect([draft, view, final].map((x) => [x!.status, x!.attachments.map((a) => a.name)])).toEqual([
      ['done', ['draft-sketch-1.png']], ['done', ['otto-view-1.png']], ['done', ['final-hero-1.png']],
    ]);
    const reply = (messageId: string) => ({ type: 'chat_reply', conversationId: sent.conversation.id, messageId });
    expect(tokens.map((t) => [t.agent, t.owner])).toEqual([['Cortex', reply(draft!.id)], ['Otto', reply(view!.id)], ['Cortex', reply(final!.id)]]);
    expect(new Set(tokens.map((t) => t.token)).size).toBe(3);
    for (const t of tokens) expect(f.rt.images.contextFor(t.token)).toBeNull();
  });

  it('removing a conversation releases reply images too', async () => {
    const f = await setup();
    const sent = await f.rt.chat.send(f.project.id, { message: 'Draw a hero background' }, 'gabor');
    await f.rt.chat.idle();
    const { images: [made] } = await f.rt.images.generate(replyCtx(f.ctx, sent.conversation.id, sent.messages[1]!.id), { prompt: 'Blue hero background' });

    f.rt.chat.remove(sent.conversation.id, 'gabor');
    await new Promise((r) => setTimeout(r, 20));
    expect(() => f.rt.attachments.get(made!.attachmentId)).toThrow('Attachment not found');
    expect(existsSync(made!.path)).toBe(false);
    expect(generatedRows(f.rt)).toEqual([]);
  });
});

describe('the generated_images migration', () => {
  it('is recorded under its new id without building the table again, for a database that ran it as 0037_generated_images', () => {
    const images = migrations.find((x) => x.id === '0039_generated_images')!;
    expect(images.replaces).toEqual(['0037_generated_images']);
    expect(migrations.map((x) => x.id)).not.toContain('0037_generated_images');
    // A scratch home of this branch before main took 0037: main's migrations up to 0036, then the table as 0037_generated_images.
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
    const record = db.prepare('INSERT INTO schema_migrations VALUES (?, ?)');
    for (const x of migrations.slice(0, migrations.findIndex((x) => x.id === '0037_chat_rounds'))) {
      db.exec(x.sql);
      record.run(x.id, 'then');
    }
    db.exec(images.sql);
    record.run('0037_generated_images', 'then');

    // Every later migration still runs, except the image table already recorded under its former id.
    const later = migrations.slice(migrations.findIndex(x => x.id === '0037_chat_rounds'));
    expect(migrate(db)).toEqual(later.filter(x => x.id !== images.id).map(x => x.id));
    const recorded = (db.prepare('SELECT id FROM schema_migrations').all() as Array<{ id: string }>).map((r) => r.id);
    expect(recorded).toEqual(expect.arrayContaining(['0037_generated_images', '0037_chat_rounds', '0038_task_unblock', '0039_generated_images']));
    expect(migrate(db)).toEqual([]);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'generated_images'").all()).toEqual([{ name: 'generated_images' }]);
  });
});

describe('run tokens', () => {
  it('a token reaches its run until released', async () => {
    const f = await setup();
    const first = f.rt.images.mint(f.ctx);
    const second = f.rt.images.mint({ ...f.ctx, mode: 'read_only' });
    expect(first.token).toMatch(/^[\w-]{43}$/);
    expect(first.token).not.toBe(second.token);
    expect(f.rt.images.contextFor(first.token)).toEqual(f.ctx);
    expect(f.rt.images.contextFor(second.token)?.mode).toBe('read_only');
    expect(f.rt.images.contextFor('')).toBeNull();
    expect(f.rt.images.contextFor(`${first.token}x`)).toBeNull();
    first.release();
    expect(f.rt.images.contextFor(first.token)).toBeNull();
    expect(f.rt.images.contextFor(second.token)?.mode).toBe('read_only');

    // The time limit is a backstop for a run that never released its token.
    const short = new ImageService({ db: f.rt.db, events: f.rt.events, settings: f.rt.settings, attachments: f.rt.attachments, workItems: f.rt.workItems, providers: f.rt.providers, engines: f.rt.engines, engine: f.engine, runsDir: join(f.dir, 'runs'), tokenTtlMs: 5 });
    const { token } = short.mint(f.ctx);
    expect(short.contextFor(token)).toEqual(f.ctx);
    await new Promise((r) => setTimeout(r, 20));
    expect(short.contextFor(token)).toBeNull();
  });
});

describe("a run's own folder", () => {
  const runsOf = (f: Awaited<ReturnType<typeof setup>>) => join(f.dir, 'home', 'images', 'runs');

  it('gives each run a folder of its own that it can read from the start, and removes it when the run ends', async () => {
    const f = await setup();
    const a = access(f);
    const b = access(f, 'codex');
    expect(a.given.readDirs).toEqual([a.folder]);
    expect(b.given.readDirs).toEqual([b.folder]);
    expect(a.folder).not.toBe(b.folder);
    for (const run of [a, b]) {
      expect(dirname(run.folder)).toBe(runsOf(f));
      expect(statSync(run.folder).isDirectory()).toBe(true);
      expect(statSync(run.folder).mode & 0o777).toBe(0o700);
    }
    a.given.release();
    expect(existsSync(a.folder)).toBe(false);
    expect(f.rt.images.contextFor(a.given.codex.env!.ORQESTRIA_IMAGES_TOKEN!)).toBeNull();
    expect(existsSync(b.folder)).toBe(true);
    a.given.release(); // twice is fine
    b.given.release();
    expect(readdirSync(runsOf(f))).toEqual([]);
  });

  it("returns a path in the run's own folder for each image, a second name of the attachment's file", async () => {
    const f = await setup();
    const { given, ctx, folder } = access(f);
    const out = await f.rt.images.generate(ctx, { prompt: 'Blue hero background', count: 2 });
    const files = f.rt.attachments.files(f.rt.attachments.forOwner('work_item', f.item.id));
    expect(out.images.map((image) => image.path)).toEqual(out.images.map((image) => join(folder, image.attachmentId, image.name)));
    for (const [i, image] of out.images.entries()) {
      expect(readFileSync(image.path)).toEqual(readFileSync(files[i]!.path));
      expect(statSync(image.path).ino).toBe(statSync(files[i]!.path).ino);
    }
    // The run is over: its folder goes, the attachments stay.
    given.release();
    expect(out.images.some((image) => existsSync(image.path))).toBe(false);
    expect(files.every((file) => existsSync(file.path))).toBe(true);
  });

  it("takes a picture by its path in a run's own folder in that run only", async () => {
    const f = await setup();
    const first = access(f);
    const other = access(f, 'codex');
    const { images: [made] } = await f.rt.images.generate(first.ctx, { prompt: 'Blue hero background' });
    const file = f.rt.attachments.files([f.rt.attachments.get(made!.attachmentId)])[0]!.path;
    await f.rt.images.generate(first.ctx, { prompt: 'Darker', references: [made!.path] });
    expect(f.engine.jobs.at(-1)!.references).toEqual([file]);

    // Another run of the same work item reaches the picture by its id or its attachment's path, never through the first run's folder.
    await f.rt.images.generate(other.ctx, { prompt: 'Darker', references: [made!.attachmentId, file] });
    expect(f.engine.jobs.at(-1)!.references).toEqual([file, file]);
    const refuses = (ctx: ImageRunContext, ref: string) => expect(f.rt.images.generate(ctx, { prompt: 'Darker', references: [ref] }), ref).rejects.toMatchObject({ code: 'validation_error', message: m.srv_mcp_images_reference({ ref }) });
    await refuses(other.ctx, made!.path);
    // In its own folder, only the copy of a picture it can see: no other file, no folder.
    writeFileSync(join(first.folder, 'stray.png'), PNG);
    for (const ref of [join(first.folder, 'stray.png'), join(first.folder, made!.attachmentId), first.folder]) await refuses(first.ctx, ref);
    // Once the run is over, its folder is gone.
    first.given.release();
    await refuses(first.ctx, made!.path);
    other.given.release();
  });

  it('sweeps the folders runs that never ended left behind, and keeps the folder of a run still going', async () => {
    const f = await setup();
    const live = access(f);
    mkdirSync(join(runsOf(f), 'left-by-an-earlier-process', 'some-id'), { recursive: true });
    writeFileSync(join(runsOf(f), 'left-by-an-earlier-process', 'some-id', 'image.png'), PNG);
    await f.rt.images.sweep();
    expect(readdirSync(runsOf(f))).toEqual([basename(live.folder)]);
    live.given.release();
    await expect(f.rt.images.sweep()).resolves.toBeUndefined();
  });

  it('names its tools for every CLI, so a scoped Claude run can allow them one by one', async () => {
    const f = await setup();
    // A Claude reply that may also publish allows only server/tool entries; a bare server name fails the run.
    for (const provider of ['claude-code', 'codex'] as const) {
      for (const mode of ['read_only', 'workspace_write'] as const) expect(access(f, provider, mode).given.server.tools).toEqual(imageToolNames(mode));
    }
  });

  it('makes no folder for a run that does not get the tool', async () => {
    const f = await setup();
    await f.rt.images.update({ enabled: false }, 'test');
    const agent = f.rt.agents.create({ name: 'Iris', role: 'Designer', provider: 'claude-code', preferredModel: null, fallbackModels: [] } as never, 'test');
    f.rt.images.listening(4317);
    expect(f.rt.images.runAccess(agent, f.project.id, f.repo, { mode: 'read_only', owner: { type: 'work_item', workItemId: f.item.id } })).toBeNull();
    expect(existsSync(runsOf(f))).toBe(false);
  });
});
