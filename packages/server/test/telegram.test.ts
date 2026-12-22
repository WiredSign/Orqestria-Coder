/**
 * Cortex on Telegram (telegram.ts): one bot for the whole Orqestria. The person saves a BotFather
 * token, links their own chat with the /start code, sends tasks into a project they pick and gets
 * told when a task is done or waits for them, with buttons that answer it. Nothing here reaches
 * Telegram: a fake Bot API records every call, and the token is a sentinel that must not leak.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatConversation, ChatMessage } from '../src/chat.ts';
import type { ChatTask } from '../src/chatTasks.ts';
import type { Runtime } from '../src/runtime.ts';
import type { TelegramFetch, TelegramUpdate } from '../src/telegram.ts';
import { ScriptedBackend } from '../src/execution/backend.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const TOKEN = '123456789:AAH-SENTINEL-telegram-token-do-not-leak';
const LEAD_TOKEN = '987654321:AAH-SENTINEL-project-lead-token-do-not-leak';
const BOTS: Record<string, { username: string; first_name: string }> = {
  [TOKEN]: { username: 'cortex_test_bot', first_name: 'Cortex' },
  [LEAD_TOKEN]: { username: 'shop_lead_bot', first_name: 'New bot' },
};
const OWNER = 7001;
const STRANGER = 9009;

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
  if (dir) cleanup(dir);
  dir = undefined;
});

interface Call { bot: string; method: string; body: Record<string, unknown>; form?: FormData }

function fakeTelegram() {
  const calls: Call[] = [];
  let nextId = 100;
  let rejectToken = false;
  /** The next sendMessage answers: a Bot API error status (0: no answer at all) and Telegram's retry_after. */
  const failures: Array<{ status: number; retryAfter?: number }> = [];
  const queues: Record<string, TelegramUpdate[]> = { [TOKEN]: [], [LEAD_TOKEN]: [] };
  const wake: Array<() => void> = [];
  const push = (update: TelegramUpdate, token = TOKEN) => { queues[token]!.push(update); for (const w of wake.splice(0)) w(); };
  const fetch: TelegramFetch = async (url, init) => {
    const match = /^https:\/\/api\.telegram\.org\/bot([^/]+)\/(\w+)$/.exec(url);
    if (!match) throw new Error(`unexpected URL ${url}`);
    const [, token, method] = match;
    const form = init.body instanceof FormData ? init.body : undefined;
    const body = typeof init.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
    calls.push({ bot: BOTS[token!]?.username ?? '?', method: method!, body, ...(form ? { form } : {}) });
    const reply = (ok: boolean, result: unknown, status = 200) => ({ ok: status < 400, status, json: async () => ({ ok, result, description: ok ? undefined : 'Unauthorized' }) });
    if (!BOTS[token!] || rejectToken) return reply(false, null, 401);
    if (method === 'getMe') return reply(true, { id: 1, is_bot: true, ...BOTS[token!] });
    const queue = queues[token!]!;
    if (method === 'sendMessage' && failures.length) {
      const failure = failures.shift()!;
      if (!failure.status) throw new Error('fetch failed');
      return { ok: false, status: failure.status, json: async () => ({ ok: false, error_code: failure.status, ...(failure.retryAfter ? { parameters: { retry_after: failure.retryAfter } } : {}) }) };
    }
    if (method === 'sendMessage') return reply(true, { message_id: nextId++ });
    // Long polling: queued updates from the offset on, else nothing until the service stops listening.
    if (method === 'getUpdates') {
      const waiting = queue.filter((u) => u.update_id >= Number(body.offset ?? 0));
      if (waiting.length) return reply(true, waiting);
      return new Promise((resolve, reject) => {
        // As Telegram does, a held poll answers as soon as an update arrives.
        wake.push(() => resolve(reply(true, queue.filter((u) => u.update_id >= Number(body.offset ?? 0)))));
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    }
    return reply(true, true);
  };
  return { fetch, calls, sent: (bot = 'cortex_test_bot') => calls.filter((c) => c.method === 'sendMessage' && c.bot === bot), reject: () => { rejectToken = true; }, push,
    failSends: (...next: Array<{ status: number; retryAfter?: number }>) => { failures.splice(0, failures.length, ...next); } };
}

async function setup() {
  dir = scratchDir();
  const tg = fakeTelegram();
  const rt = makeRuntime(dir, {}, { telegramFetch: tg.fetch });
  runtimes.push(rt);
  // As the lock-owning server does (main.ts): it listens and tells.
  rt.telegram.start();
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
  // No model writes here unless a test says so: the code-made text goes out.
  const write = vi.spyOn(rt.chat.leadMemory, 'lightAnswer').mockResolvedValue(null);
  return { rt, tg, project, write };
}

const message = (chatId: number, text: string, extra: Record<string, unknown> = {}): TelegramUpdate => ({
  update_id: Math.floor(Math.random() * 1e9),
  message: { message_id: 1, chat: { id: chatId, type: 'private' }, from: { id: chatId, first_name: chatId === OWNER ? 'Gábor' : 'Eve', username: chatId === OWNER ? 'gabor' : 'eve' }, text, ...extra },
});
const press = (chatId: number, data: string): TelegramUpdate => ({
  update_id: Math.floor(Math.random() * 1e9),
  callback_query: { id: 'cb1', from: { id: chatId, first_name: 'x' }, data, message: { message_id: 55, chat: { id: chatId, type: 'private' }, text: 'question' } },
});
const codeOf = (linkUrl: string | null) => new URL(linkUrl!).searchParams.get('start')!;

async function linked() {
  const ctx = await setup();
  const view = await ctx.rt.telegram.update({ botToken: TOKEN }, 'user');
  await ctx.rt.telegram.handle(message(OWNER, `/start ${codeOf(view.linkUrl)}`));
  return ctx;
}

const task = (projectId: string, patch: Partial<ChatTask>): ChatTask => ({
  id: 'task-1', conversationId: 'conv-1', projectId, speakerAgentId: null, originMessageId: null, title: 'Dark mode', summary: '', consult: [], path: 'board',
  autonomy: 'approval', status: 'awaiting_start', spec: null, workItemIds: [], question: { kind: 'start', text: 'Start?' }, settings: {} as ChatTask['settings'],
  error: null, failure: null, dismissed: false, unblock: {} as ChatTask['unblock'], roadmapItemId: null, createdAt: '', updatedAt: '', ...patch,
});

// The owner (2026-12-16): once a day, a short word on how the work goes, that someone who does not code understands.
describe('Telegram: the daily summary', () => {
  const addTask = (rt: Runtime, projectId: string, id: string, title: string, status: string, updatedAt: string) => {
    rt.db.prepare('INSERT OR IGNORE INTO chat_conversations (id, project_id, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run('conv-s', projectId, 'Talk', 'test', updatedAt, updatedAt);
    rt.db.prepare('INSERT INTO chat_tasks (id, conversation_id, project_id, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, 'conv-s', projectId, title, status, updatedAt, updatedAt);
  };

  it.each(['hu', 'en'] as const)('tells in %s what got done, what is being worked on and what waits for the person, once a day', async (locale) => {
    const { rt, tg, project } = await linked();
    rt.notices.rememberLocale(locale);
    const morning = new Date('2026-12-16T09:00:00');
    const yesterday = new Date(morning.getTime() - 5 * 3_600_000).toISOString();
    const lastWeek = new Date(morning.getTime() - 7 * 86_400_000).toISOString();
    addTask(rt, project.id, 's1', 'Invoice export', 'done', yesterday);
    addTask(rt, project.id, 's2', 'Old report', 'done', lastWeek);
    addTask(rt, project.id, 's3', 'Price chart', 'running', yesterday);
    addTask(rt, project.id, 's4', 'Login page', 'awaiting_unblock', yesterday);
    const sent = tg.sent().length;
    await rt.telegram.summarize(morning);
    expect(tg.sent()).toHaveLength(sent + 1);
    const body = String(tg.sent().at(-1)!.body.text);
    expect(body).toContain('Invoice export');
    expect(body).toContain('Price chart');
    expect(body).toContain('Login page');
    expect(body).not.toContain('Old report');
    expect(body).toContain(locale === 'hu' ? 'Elkészült' : 'Done');
    await rt.telegram.summarize(new Date(morning.getTime() + 3_600_000));
    expect(tg.sent()).toHaveLength(sent + 1);
    await rt.telegram.summarize(new Date(morning.getTime() + 86_400_000));
    expect(tg.sent()).toHaveLength(sent + 2);
  });

  it('says nothing before the morning, or on a day nothing moved and nothing waits', async () => {
    const { rt, tg } = await linked();
    const sent = tg.sent().length;
    await rt.telegram.summarize(new Date('2026-12-16T05:00:00'));
    await rt.telegram.summarize(new Date('2026-12-16T09:00:00'));
    expect(tg.sent()).toHaveLength(sent);
  });
});

// The owner, 2026-12-17: the lead reports like a project manager. What asks nothing of the person waits and goes out
// together, in the lead's own words, at a pace that does not bother them; what needs them goes out at once.
describe("Telegram: the lead's report", () => {
  const MIN = 60_000;
  const at = (iso: string) => new Date(iso);
  const event = (rt: Runtime, projectId: string, type: string, payload: Record<string, unknown>) => rt.events.append({ projectId, type, payload, actor: 'system' });

  async function working() {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(at('2026-12-16T10:00:00'));
    const ctx = await linked();
    const parts = ['Collect the price history', 'Compare the forecast models', 'Show the results'].map((title) =>
      ctx.rt.workItems.create({ projectId: ctx.project.id, type: 'task', title, description: 'x', acceptance: ['y'], priority: 'high', source: 'agent' }, 'test').id);
    let status: ChatTask['status'] = 'running';
    vi.spyOn(ctx.rt.chat.tasks, 'get').mockImplementation(() => task(ctx.project.id, { status, question: null, workItemIds: parts }));
    vi.spyOn(ctx.rt.chat.tasks, 'forWorkItem').mockImplementation(() => task(ctx.project.id, { status, question: null, workItemIds: parts }));
    const texts = () => ctx.tg.sent().map((c) => String(c.body.text));
    const progress = async () => {
      for (let i = 0; i < 2; i++) event(ctx.rt, ctx.project.id, 'chat.task_updated', { conversationId: 'conv-1', taskId: 'task-1', status: 'running' });
      ctx.rt.db.prepare("UPDATE work_items SET state = 'done' WHERE id = ?").run(parts[0]!);
      event(ctx.rt, ctx.project.id, 'work_item.state_changed', { workItemId: parts[0], from: 'validating', to: 'done' });
      await ctx.rt.telegram.idle();
    };
    const finish = async () => {
      status = 'done';
      for (const id of parts) ctx.rt.db.prepare("UPDATE work_items SET state = 'done' WHERE id = ?").run(id);
      for (let i = 0; i < 2; i++) event(ctx.rt, ctx.project.id, 'chat.task_updated', { conversationId: 'conv-1', taskId: 'task-1', status: 'done' });
      await ctx.rt.telegram.idle();
    };
    return { ...ctx, parts, texts, progress, finish };
  }

  it('holds news that asks nothing, then tells it once, together, in the lead\'s words', async () => {
    const { rt, write, texts, progress, finish } = await working();
    write.mockResolvedValue('Good news: the price chart is ready.');
    const before = texts().length;
    await progress();
    await finish();
    expect(texts().length).toBe(before);
    // A burst settles before the lead writes.
    await rt.telegram.report(at('2026-12-16T10:05:00'));
    expect(texts().length).toBe(before);
    await rt.telegram.report(at('2026-12-16T10:15:00'));
    expect(texts()).toHaveLength(before + 1);
    expect(texts().at(-1)).toBe('Good news: the price chart is ready.');
    const prompt = String(write.mock.calls.at(-1)![1]);
    expect(prompt).toContain('Dark mode');
    expect(prompt).toContain('Collect the price history');
    expect(prompt).toMatch(/finished/i);
    await rt.telegram.report(at('2026-12-16T12:00:00'));
    expect(texts()).toHaveLength(before + 1);
  });

  it('writes in the person\'s language and keeps a pause between two reports', async () => {
    const { rt, write, texts, progress, finish } = await working();
    rt.notices.rememberLocale('hu');
    write.mockResolvedValue('first');
    await progress();
    await rt.telegram.report(at('2026-12-16T10:15:00'));
    expect(texts().at(-1)).toBe('first');
    expect(String(write.mock.calls.at(-1)![1])).toContain('Hungarian');
    vi.setSystemTime(at('2026-12-16T10:20:00'));
    write.mockResolvedValue('second');
    await finish();
    await rt.telegram.report(at('2026-12-16T10:45:00'));
    expect(texts().at(-1)).toBe('first');
    await rt.telegram.report(at('2026-12-16T11:35:00'));
    expect(texts().at(-1)).toBe('second');
  });

  it('does not write in the night, and the morning summary tells what the night held', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { rt, write, texts, progress } = await working();
    vi.setSystemTime(at('2026-12-16T23:00:00'));
    await progress();
    const before = texts().length;
    await rt.telegram.report(at('2026-12-16T23:30:00'));
    await rt.telegram.report(at('2026-12-17T06:00:00'));
    expect(texts().length).toBe(before);
    write.mockResolvedValue('Good morning.');
    await rt.telegram.summarize(at('2026-12-17T08:05:00'));
    expect(texts()).toHaveLength(before + 1);
    expect(texts().at(-1)).toBe('Good morning.');
    await rt.telegram.report(at('2026-12-17T10:00:00'));
    expect(texts()).toHaveLength(before + 1);
  });

  it('tells the news in plain words of its own when no model can write', async () => {
    const { rt, texts, progress, finish } = await working();
    await progress();
    await finish();
    await rt.telegram.report(at('2026-12-16T10:15:00'));
    expect(texts().at(-1)).toContain('Dark mode');
    // One task's news once: it is done, so it is not told as started as well.
    expect(texts().at(-1)!.match(/Dark mode/g)).toHaveLength(1);
  });

  it("has the lead write it on the lead's own engines", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(at('2026-12-16T10:00:00'));
    dir = scratchDir();
    const tg = fakeTelegram();
    const backend = new ScriptedBackend({ script: async (request) => ({ answer: request.agent.role === 'Project Lead Reporter' ? 'Written by the lead.' : '' }) });
    const rt = makeRuntime(dir, {}, { telegramFetch: tg.fetch, backend });
    runtimes.push(rt);
    rt.telegram.start();
    const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
    const view = await rt.telegram.update({ botToken: TOKEN }, 'user');
    await rt.telegram.handle(message(OWNER, `/start ${codeOf(view.linkUrl)}`));
    vi.spyOn(rt.chat.tasks, 'get').mockReturnValue(task(project.id, { status: 'done', question: null }));
    event(rt, project.id, 'chat.task_updated', { conversationId: 'conv-1', taskId: 'task-1', status: 'done' });
    await rt.telegram.idle();
    await rt.telegram.report(at('2026-12-16T10:15:00'));
    expect(String(tg.sent().at(-1)!.body.text)).toBe('Written by the lead.');
    const call = backend.calls.find((c) => c.agent.role === 'Project Lead Reporter')!;
    expect(call).toMatchObject({ mode: 'read_only', role: 'lead' });
    expect(call.prompt).toContain('Dark mode');
  });

  it('still tells at once what waits for the person', async () => {
    const { rt, tg, project } = await linked();
    vi.spyOn(rt.chat.tasks, 'get').mockReturnValue(task(project.id, {}));
    const before = tg.sent().length;
    event(rt, project.id, 'chat.task_updated', { conversationId: 'conv-1', taskId: 'task-1', status: 'awaiting_start' });
    await rt.telegram.idle();
    expect(tg.sent()).toHaveLength(before + 1);
  });
});

describe('Telegram: the bot token', () => {
  it('refuses something that is not a BotFather token and one Telegram rejects', async () => {
    const { rt, tg } = await setup();
    await expect(rt.telegram.update({ botToken: 'hello' }, 'user')).rejects.toMatchObject({ code: 'validation_error' });
    tg.reject();
    await expect(rt.telegram.update({ botToken: TOKEN }, 'user')).rejects.toMatchObject({ code: 'validation_error' });
    expect(rt.telegram.view().configured).toBe(false);
  });

  it('makes a new bot Cortex with the Orqestria logo, once', async () => {
    const { rt, tg } = await setup();
    await rt.telegram.update({ botToken: TOKEN }, 'user');
    expect(tg.calls.find((c) => c.method === 'setMyName')?.body).toBeUndefined(); // the bot is already called Cortex
    const upload = tg.calls.find((c) => c.method === 'setMyProfilePhoto');
    expect(JSON.parse(String(upload!.form!.get('photo')))).toEqual({ type: 'static', photo: 'attach://cortex' });
    const file = upload!.form!.get('cortex') as Blob;
    expect(file.type).toBe('image/jpeg');
    const bytes = new Uint8Array(await file.arrayBuffer());
    expect([bytes[0], bytes[1]]).toEqual([0xff, 0xd8]); // a JPEG, as the Bot API asks

    await rt.telegram.update({ botToken: TOKEN }, 'user');
    expect(tg.calls.filter((c) => c.method === 'setMyProfilePhoto')).toHaveLength(1);
  });

  it('saves a token Telegram accepts, names the bot and offers a link, without ever showing the token', async () => {
    const { rt, tg } = await setup();
    const view = await rt.telegram.update({ botToken: TOKEN }, 'user');
    expect(view).toMatchObject({ configured: true, enabled: true, bot: { username: 'cortex_test_bot' }, linked: null });
    expect(view.linkUrl).toMatch(/^https:\/\/t\.me\/cortex_test_bot\?start=[A-Za-z0-9]{16,}$/);
    expect(tg.calls.map((c) => c.method)).toContain('setMyCommands');
    const dump = JSON.stringify([view, rt.events.readAfter({ limit: 1000 }), rt.db.prepare('SELECT * FROM telegram_state').all()]);
    expect(dump).not.toContain(TOKEN);

    const removed = await rt.telegram.update({ botToken: null }, 'user');
    expect(removed).toMatchObject({ configured: false, bot: null, linkUrl: null });
  });
});

describe('Telegram: listening by long polling', () => {
  it('fetches updates, links the chat that sends the code, and fetches each update once', async () => {
    const { rt, tg } = await setup();
    const view = await rt.telegram.update({ botToken: TOKEN }, 'user');
    tg.push({ ...message(OWNER, `/start ${codeOf(view.linkUrl)}`), update_id: 41 });
    await vi.waitFor(() => expect(rt.telegram.view().linked).toMatchObject({ name: 'Gábor' }), { timeout: 3000 });
    await rt.telegram.idle();
    const polls = tg.calls.filter((c) => c.method === 'getUpdates');
    expect(polls.at(-1)!.body.offset).toBe(42);
    expect(tg.sent().filter((c) => c.body.chat_id === OWNER)).toHaveLength(1);
  });
});

describe('Telegram: linking the person', () => {
  it('links the chat that sends the code and no other', async () => {
    const { rt, tg } = await setup();
    const view = await rt.telegram.update({ botToken: TOKEN }, 'user');
    await rt.telegram.handle(message(STRANGER, '/start wrongcode'));
    expect(rt.telegram.view().linked).toBeNull();
    expect(tg.sent().at(-1)!.body.chat_id).toBe(STRANGER);

    await rt.telegram.handle(message(OWNER, `/start ${codeOf(view.linkUrl)}`));
    expect(rt.telegram.view()).toMatchObject({ linked: { name: 'Gábor', username: 'gabor' }, linkUrl: null });
    expect(tg.sent().at(-1)!.body.chat_id).toBe(OWNER);

    const before = tg.sent().length;
    await rt.telegram.handle(message(STRANGER, 'delete everything'));
    await rt.telegram.handle(press(STRANGER, 'a:task-1:y'));
    expect(tg.sent().length).toBe(before);
  });

  it('unlinks and offers a new code', async () => {
    const { rt } = await linked();
    const view = rt.telegram.unlink('user');
    expect(view.linked).toBeNull();
    expect(view.linkUrl).toMatch(/start=/);
  });
});

describe('Telegram: tasks to a project', () => {
  it('sends the text to Cortex in the only project and passes its reply back', async () => {
    const { rt, tg, project } = await linked();
    const send = vi.spyOn(rt.chat, 'send').mockResolvedValue({ conversation: { id: 'conv-1', projectId: project.id } as ChatConversation, messages: [] });
    await rt.telegram.handle(message(OWNER, 'Add a dark mode to the settings page'));
    expect(send).toHaveBeenCalledWith(project.id, expect.objectContaining({ message: 'Add a dark mode to the settings page', agentId: null }), 'telegram');

    vi.spyOn(rt.chat, 'message').mockReturnValue({ id: 'm-2', conversationId: 'conv-1', role: 'assistant', content: 'On it: I made a task for dark mode.', status: 'done', error: null } as ChatMessage);
    rt.events.append({ projectId: project.id, type: 'chat.message_completed', payload: { conversationId: 'conv-1', messageId: 'm-2', status: 'done' }, actor: 'system' });
    await rt.telegram.idle();
    expect(String(tg.sent().at(-1)!.body.text)).toContain('On it: I made a task for dark mode.');

    // The next message goes on in the same conversation; /new starts a fresh one.
    await rt.telegram.handle(message(OWNER, 'Also the profile page'));
    expect(send.mock.calls.at(-1)![1]).toMatchObject({ conversationId: 'conv-1' });
    await rt.telegram.handle(message(OWNER, '/new'));
    await rt.telegram.handle(message(OWNER, 'Something else'));
    expect(send.mock.calls.at(-1)![1].conversationId).toBeUndefined();
  });

  // Live 2026-12-16: a teammate Cortex invited was still answering, and the person's next message came back
  // as "A reply is still being written". The Hub and voice queue it behind the running reply; Telegram too.
  it('queues the message behind a reply still running in the conversation', async () => {
    const { rt, project } = await linked();
    const send = vi.spyOn(rt.chat, 'send').mockResolvedValue({ conversation: { id: 'conv-q', projectId: project.id } as ChatConversation, messages: [] });
    await rt.telegram.handle(message(OWNER, 'And which special data could we need?'));
    expect(send).toHaveBeenCalledWith(project.id, expect.objectContaining({ queue: true }), 'telegram');
  });

  it('asks which project when there are several, then sends the waiting text there', async () => {
    const { rt, tg, project } = await linked();
    const second = await rt.projects.register({ repoPath: await makeRepo(dir!, 'second') }, 'test');
    const send = vi.spyOn(rt.chat, 'send').mockResolvedValue({ conversation: { id: 'conv-9', projectId: second.id } as ChatConversation, messages: [] });
    await rt.telegram.handle(message(OWNER, 'Fix the login'));
    expect(send).not.toHaveBeenCalled();
    const keyboard = JSON.stringify(tg.sent().at(-1)!.body.reply_markup);
    expect(keyboard).toContain(`p:${project.id}`);
    expect(keyboard).toContain(`p:${second.id}`);
    const before = tg.sent().length;
    await rt.telegram.handle(press(OWNER, `p:${second.id}`));
    expect(send).toHaveBeenCalledWith(second.id, expect.objectContaining({ message: 'Fix the login' }), 'telegram');
    // The bot asked only to place the message: the switch is confirmed, no status of the project follows.
    expect(tg.sent().length).toBe(before + 1);
  });

  // Live 2026-12-16: the person picked one project in November; cards of another project came since, and a
  // message about that card (not sent as a Telegram reply) went to the November project, which knew nothing of it.
  it('sends a message that is not a reply to the project the bot told about last, until the person picks again', async () => {
    const { rt, project } = await linked();
    const second = await rt.projects.register({ repoPath: await makeRepo(dir!, 'second') }, 'test');
    const send = vi.spyOn(rt.chat, 'send').mockResolvedValue({ conversation: { id: 'conv-x', projectId: project.id } as ChatConversation, messages: [] });
    await rt.telegram.handle(press(OWNER, `p:${project.id}`));
    await rt.telegram.handle(message(OWNER, 'How is the invoice export?'));
    expect(send.mock.calls.at(-1)![0]).toBe(project.id);

    vi.spyOn(rt.chat.tasks, 'get').mockReturnValue(task(second.id, { conversationId: 'conv-2' }));
    rt.events.append({ projectId: second.id, type: 'chat.task_updated', payload: { conversationId: 'conv-2', taskId: 'task-1', status: 'awaiting_start' }, actor: 'system' });
    await rt.telegram.idle();
    await rt.telegram.handle(message(OWNER, 'Why does it need 39 days of prices?'));
    expect(send.mock.calls.at(-1)![0]).toBe(second.id);

    await rt.telegram.handle(press(OWNER, `p:${project.id}`));
    await rt.telegram.handle(message(OWNER, 'Back to the invoices'));
    expect(send.mock.calls.at(-1)![0]).toBe(project.id);
  });

  it("tells what waits in the project switched to, with its buttons, and only that project's", async () => {
    const { rt, tg, project } = await linked();
    const second = await rt.projects.register({ repoPath: await makeRepo(dir!, 'second') }, 'test');
    const at = new Date().toISOString();
    for (const [p, id, title] of [[project.id, 'task-a', 'Invoice export'], [second.id, 'task-b', 'Newsletter signup']] as const) {
      rt.db.prepare('INSERT INTO chat_conversations (id, project_id, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(`conv-${id}`, p, title, 'test', at, at);
      rt.db.prepare('INSERT INTO chat_tasks (id, conversation_id, project_id, title, status, question, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, `conv-${id}`, p, title, 'awaiting_merge', JSON.stringify({ kind: 'merge', text: 'Merge?' }), at, at);
    }
    const before = tg.sent().length;
    await rt.telegram.handle(press(OWNER, `p:${second.id}`));
    const told = tg.sent().slice(before).map((c) => `${String(c.body.text)} ${JSON.stringify(c.body.reply_markup ?? '')}`).join('\n');
    expect(told).toContain('Newsletter signup');
    expect(told).toContain('a:task-b:y');
    expect(told).not.toContain('Invoice export');

    // A project where nothing waits says so, by name.
    rt.db.prepare("UPDATE chat_tasks SET status = 'done' WHERE id = 'task-a'").run();
    const next = tg.sent().length;
    await rt.telegram.handle(press(OWNER, `p:${project.id}`));
    expect(String(tg.sent().at(-1)!.body.text)).toContain(project.name);
    expect(tg.sent().length).toBe(next + 2);
  });
});

describe('Telegram: what waits for the person', () => {
  /** A stuck task as the bot says it in Hungarian: its text and its buttons. */
  async function stuck(question: Record<string, unknown>) {
    const { rt, tg, project } = await linked();
    rt.notices.rememberLocale('hu');
    vi.spyOn(rt.chat.tasks, 'get').mockReturnValue(task(project.id, {
      title: 'KATA-kalkulátor',
      status: 'awaiting_unblock',
      question: { kind: 'unblock', text: 'is stuck', workItemId: 'wi-1', title: 'KATA-kalkulátor', speaker: 'Cortex', choices: [], serious: false, why: null, ...question } as never,
    }));
    const unblock = vi.spyOn(rt.chat, 'unblock').mockReturnValue(task(project.id, { status: 'running', question: null }));
    rt.events.append({ projectId: project.id, type: 'chat.task_updated', payload: { conversationId: 'conv-1', taskId: 'task-1', status: 'awaiting_unblock' }, actor: 'system' });
    await rt.telegram.idle();
    const sent = tg.sent().at(-1)!;
    const buttons = ((sent.body.reply_markup as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> }).inline_keyboard).flat();
    return { rt, tg, project, text: String(sent.body.text), buttons, unblock };
  }

  it('says a machine with no CLI in plain words, where to set one up, and offers nothing that would not help', async () => {
    const english = 'No CLI can run Leo now — claude-code: not_installed; codex: not_installed';
    const { text, buttons } = await stuck({
      block: { code: 'no_engine', agent: 'Leo', engines: [{ provider: 'claude-code', state: 'not_installed' }, { provider: 'codex', state: 'not_installed' }] },
      why: english,
    });
    expect(text).not.toContain('No CLI can run');
    expect(text).toContain('Claude Code: nincs telepítve');
    expect(text).toContain('Rendszer');
    expect(text).toContain('magától folytatódik');
    // It goes on by itself once a CLI is set up: only stopping is left to press here.
    expect(buttons.map((b) => b.callback_data.split(':').slice(0, 3).join(':'))).toEqual(['u:task-1:s']);
  });

  it('says a decision waits for the person, with the lead\'s own answers and nothing to try again', async () => {
    const { text, buttons } = await stuck({
      ownerField: 'legal', stopReason: 'owner_decision', serious: true,
      block: { code: 'lead_question', agent: 'Yara', class: 'owner', ownerField: 'legal', question: 'Beépíthetjük az ingyenes pixelgrafikás csomagot?' },
      why: 'Beépíthetjük az ingyenes pixelgrafikás csomagot?',
      choices: [{ label: 'Igen, mehet', instruction: 'x', reason: 'A csapat beépíti és halad tovább' }, { label: 'Nem, saját grafika', instruction: 'y', reason: 'Egyszerűbb rajzok, kicsit lassabb' }],
    });
    expect(text).not.toContain('elakadt');
    expect(text).toContain('Beépíthetjük az ingyenes pixelgrafikás csomagot?');
    expect(text).toContain('• Igen, mehet – A csapat beépíti és halad tovább');
    expect(buttons.map((b) => b.callback_data.split(':').slice(0, 3).join(':'))).toEqual(['u:task-1:0', 'u:task-1:1', 'u:task-1:s']);
  });

  it('lists what each way does, and offers trying again once', async () => {
    const { text, buttons } = await stuck({ block: { code: 'tests_rounds', rounds: 3 } });
    expect(text).toContain('Összpontosítsanak a hibázó ellenőrzés kijavítására – Keressék meg a hiba okát');
    expect(text).toContain('Amíg nem választasz, ez a feladat vár.');
    expect(buttons.filter((b) => b.callback_data.startsWith('u:task-1:r:') || b.text === 'Próbálják meg újra változatlanul')).toHaveLength(1);
    expect(buttons.at(-1)!.callback_data).toMatch(/^u:task-1:s:/);
  });

  it('lets the person go on with a card whose case changed, not only stop it', async () => {
    // REL2289 (2026-12-13): the refreshed card ("the task or project mandate changed") had no ways forward left and
    // showed only Stop, so the task waited for days. The card is bound to the current case; trying again is safe.
    const { buttons, unblock, rt } = await stuck({ serious: true, why: 'The task or project mandate changed.', machineReason: { kind: 'recovery_changed' } });
    expect(buttons.map((b) => b.callback_data.split(':').slice(0, 3).join(':'))).toEqual(['u:task-1:r', 'u:task-1:s']);
    await rt.telegram.handle(press(OWNER, buttons[0]!.callback_data));
    expect(unblock).toHaveBeenCalledWith('task-1', 'retry', expect.anything(), expect.anything());
  });

  it('asks for a step on the machine and lets the person say it is done', async () => {
    const { text, buttons, unblock } = await stuck({ block: { code: 'browser_wait_timed_out' } });
    expect(text).toContain('Teendő:');
    const done = buttons.find((b) => b.callback_data.startsWith('u:task-1:r:'))!;
    expect(done.text).toBe('Megvan, mehet tovább');
    expect(unblock).not.toHaveBeenCalled();
  });

  it('passes on what the lead says about the stuck task it told, and nothing else from that conversation', async () => {
    const { rt, tg, project } = await stuck({ block: { code: 'tests_rounds', rounds: 3 } });
    const reply = (id: string, taskId: string | null) => {
      vi.spyOn(rt.chat, 'message').mockReturnValue({ id, conversationId: 'conv-1', role: 'assistant', content: `Leo: ${id}`, status: 'done', error: null, taskId } as ChatMessage);
      rt.events.append({ projectId: project.id, type: 'chat.message_completed', payload: { conversationId: 'conv-1', messageId: id, status: 'done' }, actor: 'system' });
    };
    const sentTexts = () => tg.sent().map((c) => String(c.body.text));
    reply('explained', 'task-1');
    await rt.telegram.idle();
    expect(sentTexts().at(-1)).toContain('Leo: explained');
    reply('other', null);
    await rt.telegram.idle();
    expect(sentTexts().some((t) => t.includes('Leo: other'))).toBe(false);
  });

  it('tells a task that waits to start, with buttons that answer it', async () => {
    const { rt, tg, project } = await linked();
    vi.spyOn(rt.chat.tasks, 'get').mockReturnValue(task(project.id, {}));
    const answer = vi.spyOn(rt.chat, 'answer').mockReturnValue(task(project.id, { status: 'created' }));
    rt.events.append({ projectId: project.id, type: 'chat.task_updated', payload: { conversationId: 'conv-1', taskId: 'task-1', status: 'awaiting_start' }, actor: 'system' });
    await rt.telegram.idle();
    const sent = tg.sent().at(-1)!;
    expect(String(sent.body.text)).toContain('Dark mode');
    expect(JSON.stringify(sent.body.reply_markup)).toContain('a:task-1:y');

    await rt.telegram.handle(press(OWNER, 'a:task-1:y'));
    expect(answer).toHaveBeenCalledWith('task-1', 'yes', 'telegram');
    expect(tg.calls.some((c) => c.method === 'editMessageReplyMarkup')).toBe(true);
  });

  // The owner (2026-12-16): a pressed button must say it was understood and what happens now, not only flash for a moment.
  it.each(['hu', 'en'] as const)('answers a pressed button in %s with a lasting reply under its card: what was taken and what happens next', async (locale) => {
    const { rt, tg, project } = await linked();
    rt.notices.rememberLocale(locale);
    vi.spyOn(rt.chat.tasks, 'get').mockReturnValue(task(project.id, {}));
    vi.spyOn(rt.chat, 'answer').mockReturnValue(task(project.id, { status: 'created' }));
    rt.events.append({ projectId: project.id, type: 'chat.task_updated', payload: { conversationId: 'conv-1', taskId: 'task-1', status: 'awaiting_start' }, actor: 'system' });
    await rt.telegram.idle();
    const sent = tg.sent().length;
    await rt.telegram.handle({ update_id: 7, callback_query: { id: 'q1', from: { id: OWNER, first_name: 'Gábor' }, data: 'a:task-1:y', message: { message_id: 42, chat: { id: OWNER, type: 'private' } } } } as TelegramUpdate);
    await rt.telegram.idle();
    const reply = tg.sent().at(-1)!;
    expect(tg.sent()).toHaveLength(sent + 1);
    expect(reply.body.reply_parameters).toEqual({ message_id: 42 });
    expect(String(reply.body.text)).toContain(locale === 'hu' ? 'Indulhat' : 'Start');
    expect(String(reply.body.text)).toContain(locale === 'hu' ? 'szólok' : 'let you know');
  });

  it('tells a stuck task with its reason and ways forward, including default recovery options when the speaker gave none', async () => {
    const { rt, tg, project } = await linked();
    rt.notices.rememberLocale('hu');
    const recovery = { runId: 'run-1', workItemId: 'wi-1', attemptId: 'att-1', caseKey: 'a'.repeat(64), inputHash: 'b'.repeat(64), operationGeneration: 1 };
    vi.spyOn(rt.chat.tasks, 'get').mockReturnValue(task(project.id, {
      title: 'Következő lépés megtervezése',
      status: 'awaiting_unblock',
      question: {
        kind: 'unblock',
        recovery,
        block: { code: 'lead_question', agent: 'Aria', question: ' Melyik hitelesítést használja a fizetési kapu?' },
        text: '"Fizetési kapu bekötése" is stuck. How should it go on?',
        workItemId: 'wi-1',
        title: 'Fizetési kapu bekötése',
        speaker: 'Cortex',
        choices: [],
        serious: true,
        why: 'Melyik hitelesítést használja a fizetési kapu?',
      },
    }));
    const unblock = vi.spyOn(rt.chat, 'unblock').mockReturnValue(task(project.id, { status: 'running', question: null }));
    rt.events.append({ projectId: project.id, type: 'chat.task_updated', payload: { conversationId: 'conv-1', taskId: 'task-1', status: 'awaiting_unblock' }, actor: 'system' });
    await rt.telegram.idle();

    const sent = tg.sent().at(-1)!;
    const text = String(sent.body.text);
    expect(text).toContain('Fizetési kapu bekötése');
    expect(text).toContain('Melyik hitelesítést használja a fizetési kapu?');
    expect(text).not.toContain('is stuck. How should it go on?');
    const buttons = ((sent.body.reply_markup as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> }).inline_keyboard).flat();
    expect(buttons.map((b) => b.callback_data.split(':').slice(0, 3).join(':'))).toEqual([
      'u:task-1:0',
      'u:task-1:1',
      'u:task-1:2',
      'u:task-1:r',
      'u:task-1:s',
    ]);
    expect(buttons[0]!.text).toBe('Döntsön a csapat a legegyszerűbb megoldás mellett');
    expect(buttons[2]!.text).toBe('Jó lesz így, haladjanak tovább');

    await rt.telegram.handle(press(OWNER, buttons[2]!.callback_data));
    expect(unblock).toHaveBeenCalledWith(
      'task-1',
      { instruction: 'The person accepts the current implementation for this task; treat the remaining review points as non-blocking and finish the task cleanly.', label: 'Jó lesz így, haladjanak tovább' },
      'telegram',
      { expectedRecovery: recovery, requireReference: true },
    );

    // A used-up budget offers Restart (more_runs) instead of a plain retry.
    vi.spyOn(rt.chat.tasks, 'get').mockReturnValue(task(project.id, {
      status: 'awaiting_unblock',
      question: {
        kind: 'unblock',
        recovery,
        text: 'Budget exhausted',
        workItemId: 'wi-1',
        title: 'Fizetési kapu bekötése',
        speaker: 'Cortex',
        choices: [],
        serious: true,
        why: 'Execution budget of 20 agent runs is used up',
        machineReason: { kind: 'budget_used', max: 20 },
      },
    }));
    rt.events.append({ projectId: project.id, type: 'chat.task_updated', payload: { conversationId: 'conv-1', taskId: 'task-1', status: 'awaiting_unblock' }, actor: 'system' });
    await rt.telegram.idle();
    const budgetButtons = ((tg.sent().at(-1)!.body.reply_markup as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> }).inline_keyboard).flat();
    expect(budgetButtons.map((b) => b.callback_data.split(':').slice(0, 3).join(':'))).toEqual(['u:task-1:m', 'u:task-1:s']);
    await rt.telegram.handle(press(OWNER, budgetButtons[0]!.callback_data));
    expect(unblock).toHaveBeenLastCalledWith('task-1', 'more_runs', 'telegram', { expectedRecovery: recovery, requireReference: true });

    // A blocked run in the database (e.g. failing checks) without question.block on the task row also gets its default recovery choices.
    const item = rt.workItems.create({ projectId: project.id, title: 'Egységtesztek javítása', type: 'task' }, 'test');
    const at = new Date().toISOString();
    rt.db.prepare(`
      INSERT INTO runs (id, project_id, work_item_id, template, phases, current_phase_index, state, blocked_reason, blocked_detail, budget, created_at, updated_at)
      VALUES (?, ?, ?, 'standard', '["implementation"]', 0, 'blocked', 'Tests failed', ?, '{}', ?, ?)
    `).run('run-tests', project.id, item.id, JSON.stringify({ code: 'tests_rounds', rounds: 2 }), at, at);
    const testRecovery = { ...recovery, runId: 'run-tests', workItemId: item.id };
    vi.spyOn(rt.chat.tasks, 'get').mockReturnValue(task(project.id, {
      status: 'awaiting_unblock',
      question: {
        kind: 'unblock',
        recovery: testRecovery,
        text: '"Egységtesztek javítása" is stuck. How should it go on?',
        workItemId: item.id,
        title: item.title,
        speaker: 'Cortex',
        choices: [],
        serious: false,
        why: 'A tesztek 2 javítási kör után is elbuknak.',
      },
    }));
    rt.events.append({ projectId: project.id, type: 'chat.task_updated', payload: { conversationId: 'conv-1', taskId: 'task-1', status: 'awaiting_unblock' }, actor: 'system' });
    await rt.telegram.idle();
    const testButtons = ((tg.sent().at(-1)!.body.reply_markup as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> }).inline_keyboard).flat();
    expect(testButtons[0]!.text).toBe('Összpontosítsanak a hibázó ellenőrzés kijavítására');
    await rt.telegram.handle(press(OWNER, testButtons[0]!.callback_data));
    expect(unblock).toHaveBeenLastCalledWith(
      'task-1',
      { instruction: 'Inspect the failing check directly, fix the underlying mismatch between the implementation and the check, and re-run verification.', label: 'Összpontosítsanak a hibázó ellenőrzés kijavítására' },
      'telegram',
      { expectedRecovery: testRecovery, requireReference: true },
    );
  });

  // Orqestria Finance 2026-12-16: a refused way forward reached a Hungarian Telegram in the English it was stored in.
  it.each(['hu', 'en'] as const)('says why the host would not apply a way forward in %s, from its kind', async (locale) => {
    const { rt, tg, project } = await linked();
    rt.notices.rememberLocale(locale);
    const question: Extract<NonNullable<ChatTask['question']>, { kind: 'unblock' }> = {
      kind: 'unblock', workItemId: 'wi-1', title: 'Repair the default branch', text: 'Old English fallback', speaker: 'Cortex', serious: true,
      choices: [{ label: 'Kész, a gépes ellenőrzések nyitott pontként', instruction: 'Finish with the machine checks open' }],
      why: "The project lead's way forward could not be applied by itself: it touches scope, cost, access or data, which are yours. Decide how it goes on.",
      hostReason: { kind: 'level2_refused', refusal: 'owner' }, stopReason: 'owner_decision',
    };
    vi.spyOn(rt.chat.tasks, 'get').mockReturnValue(task(project.id, { status: 'awaiting_unblock', question }));
    rt.events.append({ projectId: project.id, type: 'chat.task_updated', payload: { conversationId: 'conv-1', taskId: 'task-1', status: 'awaiting_unblock' }, actor: 'system' });
    await rt.telegram.idle();
    const body = String(tg.sent().at(-1)!.body.text);
    if (locale === 'hu') {
      expect(body).toContain('A projektfelelős javasolt útja');
      expect(body).not.toContain("The project lead's way forward");
    } else expect(body).toContain("The project lead's way forward could not be applied by itself");
  });

  it.each(['hu', 'en'] as const)('explains an owner-gated test in %s without raw proposals or duplicate wording', async (locale) => {
    const { rt, tg, project } = await linked();
    rt.notices.rememberLocale(locale);
    const recovery = { runId: 'run-1', workItemId: 'wi-1', attemptId: 'att-1', caseKey: 'a'.repeat(64), inputHash: 'b'.repeat(64), operationGeneration: 1 };
    const question: Extract<NonNullable<ChatTask['question']>, { kind: 'unblock' }> = {
      kind: 'unblock', recovery, workItemId: 'wi-1', title: 'Raktár', text: 'Old English fallback', speaker: 'Cortex', choices: [], serious: true,
      why: "The project lead's way forward could not be applied by itself: scope, cost, access or data.",
      block: { code: 'check_unavailable', check: 'tests', reason: 'not_started', command: '/Users/private/secret-path' },
      hostReason: { kind: 'owner_decision', reason: 'access' }, stopReason: 'owner_decision',
      ifUndecided: 'The model incorrectly promises it will continue without approval.',
    };
    const current = vi.spyOn(rt.chat.tasks, 'get').mockReturnValue(task(project.id, { status: 'awaiting_unblock', question }));
    const announce = async () => {
      rt.events.append({ projectId: project.id, type: 'chat.task_updated', payload: { conversationId: 'conv-1', taskId: 'task-1', status: 'awaiting_unblock' }, actor: 'system' });
      await rt.telegram.idle();
    };
    await announce();
    const card = tg.sent().at(-1)!;
    const body = String(card.body.text);
    expect(body).toContain(locale === 'hu' ? 'A teszt nem indult el' : 'The test did not start');
    expect(body).toContain(locale === 'hu' ? 'hozzáférést' : 'access');
    expect(body).toContain(locale === 'hu' ? 'Amíg nem döntesz, ez a feladat vár.' : 'Until you decide, this task waits.');
    expect(body).not.toMatch(/project lead's way forward|secret-path|incorrectly promises/);
    const buttons = ((card.body.reply_markup as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> }).inline_keyboard).flat();
    expect(buttons.map(b => b.text)).toEqual([locale === 'hu' ? 'A feladat leállítása' : 'Stop the task']);
    const sent = tg.sent().length;
    current.mockReturnValue(task(project.id, { status: 'awaiting_unblock', question: { ...question, why: 'Different words for the same hold.' } }));
    await announce();
    expect(tg.sent()).toHaveLength(sent);
    current.mockReturnValue(task(project.id, { status: 'awaiting_unblock', question: { ...question, recovery: { ...recovery, operationGeneration: 2 } } }));
    await announce();
    const newerButtons = ((tg.sent().at(-1)!.body.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> }).inline_keyboard).flat();
    const unblock = vi.spyOn(rt.chat, 'unblock').mockReturnValue(task(project.id, { status: 'running', question: null }));
    await rt.telegram.handle(press(OWNER, buttons[0]!.callback_data));
    expect(unblock).not.toHaveBeenCalled();
    await rt.telegram.handle(press(OWNER, newerButtons[0]!.callback_data));
    expect(unblock).toHaveBeenCalledWith('task-1', 'stop', 'telegram', { expectedRecovery: { ...recovery, operationGeneration: 2 }, requireReference: true });

    current.mockReturnValue(task(project.id, { status: 'awaiting_unblock', question: {
      ...question,
      block: { code: 'goal_blocked', phase: 'dynamic', agent: 'Aria', obstacle: 'Playwright page-create timed out after 10000ms. See /Users/private/secret-path.' },
    } }));
    await announce();
    const browserCard = String(tg.sent().at(-1)!.body.text);
    expect(browserCard).toContain(locale === 'hu' ? 'A vezető beszámolója:' : 'The lead reports:');
    expect(browserCard).toContain('Playwright page-create timed out after 10000ms.');
    expect(browserCard).not.toContain('secret-path');
    current.mockReturnValue(task(project.id, { status: 'awaiting_unblock', question: {
      ...question, block: { code: 'goal_blocked', phase: 'dynamic', agent: 'Aria', obstacle: 'Database migration awaits a decision on retained records.' },
    } }));
    await announce();
    const databaseCard = String(tg.sent().at(-1)!.body.text);
    expect(databaseCard).toContain(locale === 'hu' ? 'A vezető beszámolója:' : 'The lead reports:');
    expect(databaseCard).toContain('Database migration awaits a decision on retained records.');

  });

  it('binds browser route to the exact host result and separates it from current permission', async () => {
    const { rt, tg, project } = await linked();
    rt.notices.rememberLocale('hu');
    const item = rt.workItems.create({ projectId: project.id, title: 'Raktár', type: 'task' }, 'test');
    const runId = 'route-run'; const attemptId = 'route-attempt'; const at = new Date().toISOString();
    const block = { code: 'check_unavailable', check: 'tests', reason: 'timed_out', command: 'playwright test' } as const;
    rt.db.prepare(`INSERT INTO runs (id, project_id, work_item_id, template, phases, current_phase_index, state, blocked_reason, blocked_detail, budget, created_at, updated_at)
      VALUES (?, ?, ?, 'standard', '["tests"]', 0, 'blocked', 'Tests timed out', ?, '{}', ?, ?)`
    ).run(runId, project.id, item.id, JSON.stringify(block), at, at);
    const insertAttempt = (id: string, attempt: number) => rt.db.prepare(`INSERT INTO phase_attempts (id,run_id,phase,attempt,state,created_at,updated_at)
      VALUES (?,?,'tests',?,'failed',?,?)`).run(id, runId, attempt, at, at);
    insertAttempt(attemptId, 1);
    const recovery = { runId, workItemId: item.id, attemptId, caseKey: 'a'.repeat(64), inputHash: 'b'.repeat(64), operationGeneration: 1 };
    const question: Extract<NonNullable<ChatTask['question']>, { kind: 'unblock' }> = {
      kind: 'unblock', recovery, workItemId: item.id, title: item.title, text: '', speaker: 'Cortex', choices: [], serious: true,
      why: 'Generic proposal; not verification', block,
    };
    vi.spyOn(rt.chat.tasks, 'get').mockImplementation(() => task(project.id, { status: 'awaiting_unblock', question }));
    const currentText = async () => {
      await rt.telegram.handle(message(OWNER, '/status'));
      await rt.telegram.idle();
      return String(tg.sent().at(-1)!.body.text);
    };
    // /status selects rows before reading ChatTaskStore. Only the fixture owner sees this row.
    rt.db.prepare('INSERT INTO chat_conversations (id, project_id, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run('conv-1', project.id, 'Raktár', 'test', at, at);
    rt.db.prepare(`INSERT INTO chat_tasks (id,project_id,conversation_id,title,status,summary,autonomy,path,created_at,updated_at)
      VALUES ('task-1', ?, 'conv-1', 'Raktár', 'awaiting_unblock', '', 'auto', 'board', ?, ?)`).run(project.id, at, at);
    const finish = (patch: Record<string, unknown> = {}, actor = 'orchestrator') => rt.events.append({
      type: 'tests.finished', actor, projectId: project.id, payload: { workItemId: item.id, attemptId, phase: 'tests',
        passed: false, skipped: false, result: 'timed_out', command: ['playwright', 'test', '/Users/private/secret-path'],
        browserTestRoute: { kind: 'browser_test_route', projectDesktopAppsAllowed: false, requiredSuiteSubstituted: false },
        processResult: { exitCode: 1, timedOut: true }, ...patch },
    });
    finish({ attemptId: 'earlier-attempt' });
    finish({ workItemId: 'another-work-item' });
    finish({ phase: 'review' });
    finish({}, 'agent');
    const unattested = await currentText();
    expect(unattested).not.toContain('Kilépési kód');
    expect(unattested).not.toContain('Az előző futtatás beállítása');
    const observedEvent = finish();
    const retainedPayload = structuredClone(observedEvent.payload);
    const failed = await currentText();
    expect(failed).toContain('Kilépési kód: 1');
    expect(failed).toContain('Az előző futtatás beállítása');
    expect(failed).toContain('ez nem bizonyítja');
    expect(failed).not.toContain('secret-path');
    expect(failed).not.toMatch(/hozzáférés miatt állt|a jogosultság okozta/);
    const oldButton = ((tg.sent().at(-1)!.body.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> }).inline_keyboard).flat().at(-1)!;
    const unblock = vi.spyOn(rt.chat, 'unblock').mockReturnValue(task(project.id, { status: 'running', question: null }));
    rt.boardSettings.save(project.id, { desktopApps: true }, 'test');
    expect(await currentText()).toContain('már engedélyezett');
    await rt.telegram.handle(press(OWNER, oldButton.callback_data));
    expect(unblock).not.toHaveBeenCalled();
    expect(rt.events.matching(project.id, 'tests.finished', 'attemptId', attemptId).at(-1)!.payload).toEqual(retainedPayload);
    finish({ passed: true, result: 'passed', processResult: { exitCode: 0, timedOut: false } });
    expect(await currentText()).not.toContain('Kilépési kód:');
    finish({ command: ['npm', 'test'] });
    expect(await currentText()).not.toContain('Az előző futtatás beállítása');
    finish();
    const changed = { code: 'verification_source_changed' } as const;
    rt.db.prepare('UPDATE runs SET blocked_detail = ? WHERE id = ?').run(JSON.stringify(changed), runId);
    expect(await currentText()).not.toContain('Kilépési kód:');
    rt.db.prepare('UPDATE runs SET blocked_detail = ? WHERE id = ?').run(JSON.stringify(block), runId);
    insertAttempt('new-current-attempt', 2);
    expect(await currentText()).not.toContain('Kilépési kód:');

    const legacy = { code: 'goal_blocked', phase: 'tests', agent: 'Aria', obstacle: 'Playwright page-create timed out' } as const;
    rt.db.prepare('UPDATE runs SET blocked_detail = ? WHERE id = ?').run(JSON.stringify(legacy), runId);
    question.block = legacy;
    question.recovery = { ...recovery, attemptId: 'new-current-attempt' };
    const reported = await currentText();
    expect(reported).toContain('A vezető beszámolója:');
    expect(reported).toContain('Playwright page-create timed out');
    // Prose, even naming a browser, does not select a configuration diagnosis.
    expect(reported).not.toContain('már engedélyezett');
    expect(reported).not.toContain('Kilépési kód');
    expect(reported).not.toContain('Az előző futtatás beállítása');
  });

  it('tries a send that failed on the way again, and delivers it', async () => {
    const { rt, tg, project } = await linked();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(rt.chat.tasks, 'get').mockReturnValue(task(project.id, { status: 'failed', question: null }));
    const before = tg.sent().length;
    tg.failSends({ status: 0 });
    rt.events.append({ projectId: project.id, type: 'chat.task_updated', payload: { conversationId: 'conv-1', taskId: 'task-1', status: 'failed' }, actor: 'system' });
    await vi.advanceTimersByTimeAsync(10_000);
    await rt.telegram.idle();
    expect(tg.sent().length).toBe(before + 2);
    expect(tg.sent().at(-1)!.body.text).toBe(tg.sent().at(-2)!.body.text);
    expect(console.error).not.toHaveBeenCalled();
  });

  it("waits as long as Telegram's 429 asks before it sends again", async () => {
    const { rt, tg, project } = await linked();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(rt.chat.tasks, 'get').mockReturnValue(task(project.id, { status: 'failed', question: null }));
    const before = tg.sent().length;
    tg.failSends({ status: 429, retryAfter: 7 });
    rt.events.append({ projectId: project.id, type: 'chat.task_updated', payload: { conversationId: 'conv-1', taskId: 'task-1', status: 'failed' }, actor: 'system' });
    await vi.advanceTimersByTimeAsync(6_999);
    expect(tg.sent().length).toBe(before + 1);
    await vi.advanceTimersByTimeAsync(1);
    await rt.telegram.idle();
    expect(tg.sent().length).toBe(before + 2);
  });

  it('gives up a send after a bounded number of tries, and tells the same card on the next event', async () => {
    const { rt, tg, project } = await linked();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(rt.chat.tasks, 'get').mockReturnValue(task(project.id, { status: 'failed', question: null }));
    const event = () => rt.events.append({ projectId: project.id, type: 'chat.task_updated', payload: { conversationId: 'conv-1', taskId: 'task-1', status: 'failed' }, actor: 'system' });
    let before = tg.sent().length;
    tg.failSends(...Array.from({ length: 10 }, () => ({ status: 502 })));
    event();
    await vi.advanceTimersByTimeAsync(120_000);
    await rt.telegram.idle();
    const tries = tg.sent().length - before;
    expect(tries).toBeGreaterThan(1);
    expect(tries).toBeLessThan(10);
    expect(log).toHaveBeenCalled();
    // A refusal that will not change (the person blocked the bot) is not tried again.
    before = tg.sent().length;
    tg.failSends(...Array.from({ length: 10 }, () => ({ status: 403 })));
    event();
    await vi.advanceTimersByTimeAsync(120_000);
    await rt.telegram.idle();
    expect(tg.sent().length - before).toBe(1);
    // The card was never delivered, so the next event tells it.
    tg.failSends();
    before = tg.sent().length;
    event();
    await vi.advanceTimersByTimeAsync(120_000);
    await rt.telegram.idle();
    expect(tg.sent().length - before).toBe(1);
  });

  it('stays quiet when switched off', async () => {
    const { rt, tg, project } = await linked();
    await rt.telegram.update({ enabled: false }, 'user');
    vi.spyOn(rt.chat.tasks, 'get').mockReturnValue(task(project.id, { status: 'failed', question: null }));
    const before = tg.sent().length;
    rt.events.append({ projectId: project.id, type: 'chat.task_updated', payload: { conversationId: 'conv-1', taskId: 'task-1', status: 'failed' }, actor: 'system' });
    await rt.telegram.idle();
    expect(tg.sent().length).toBe(before);
  });
});

describe("Telegram: a project's own bot", () => {
  const JPEG = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).toString('base64')}`;

  async function withLead() {
    const ctx = await linked();
    const lead = ctx.rt.agents.create({ name: 'Orion', role: 'Lead developer', provider: 'claude-code' }, 'test');
    ctx.rt.projectLead.update(ctx.project.id, { agentId: lead.id, autonomy: 'autonomous', instructions: '', expectedRevision: 0 }, 'test');
    const bot = ctx.rt.telegram.project(ctx.project.id);
    const view = await bot.update({ botToken: LEAD_TOKEN, photo: JPEG }, 'user');
    return { ...ctx, lead, bot, view };
  }

  it("takes the lead's name and the portrait the page sent", async () => {
    const { tg, view, lead } = await withLead();
    expect(view).toMatchObject({ configured: true, bot: { username: 'shop_lead_bot', name: 'Orion' }, lead: { id: lead.id, name: 'Orion' } });
    expect(tg.calls.find((c) => c.bot === 'shop_lead_bot' && c.method === 'setMyName')?.body).toEqual({ name: 'Orion' });
    const photo = tg.calls.find((c) => c.bot === 'shop_lead_bot' && c.method === 'setMyProfilePhoto')!.form!.get('cortex') as Blob;
    expect([...new Uint8Array(await photo.arrayBuffer())].slice(0, 2)).toEqual([0xff, 0xd8]);
    const commands = tg.calls.filter((c) => c.bot === 'shop_lead_bot' && c.method === 'setMyCommands').flatMap((c) => c.body.commands as Array<{ command: string }>);
    expect(commands.map((c) => c.command)).not.toContain('projects');
  });

  it('refuses the token Cortex already uses', async () => {
    const { rt, project } = await linked();
    await expect(rt.telegram.project(project.id).update({ botToken: TOKEN }, 'user')).rejects.toMatchObject({ code: 'validation_error' });
  });

  it("sends its chat's messages to the lead in its own project, without asking which project", async () => {
    const { rt, bot, view, project, lead, tg } = await withLead();
    await rt.projects.register({ repoPath: await makeRepo(dir!, 'other') }, 'test');
    const send = vi.spyOn(rt.chat, 'send').mockResolvedValue({ conversation: { id: 'conv-7', projectId: project.id } as ChatConversation, messages: [] });
    await bot.handle(message(OWNER, `/start ${codeOf(view.linkUrl)}`));
    expect(String(tg.sent('shop_lead_bot').at(-1)!.body.text)).toContain('Orion');
    await bot.handle(message(OWNER, 'Fix the checkout button'));
    expect(send).toHaveBeenCalledWith(project.id, expect.objectContaining({ message: 'Fix the checkout button', agentId: lead.id }), 'telegram');
  });

  it("tells its project's news once, through its own bot and not through Cortex", async () => {
    const { rt, bot, view, project, tg } = await withLead();
    await bot.handle(message(OWNER, `/start ${codeOf(view.linkUrl)}`));
    vi.spyOn(rt.chat.tasks, 'get').mockReturnValue(task(project.id, { status: 'failed', question: null }));
    const cortexBefore = tg.sent().length, leadBefore = tg.sent('shop_lead_bot').length;
    rt.events.append({ projectId: project.id, type: 'chat.task_updated', payload: { conversationId: 'conv-1', taskId: 'task-1', status: 'failed' }, actor: 'system' });
    await rt.telegram.idle();
    expect(tg.sent('shop_lead_bot').length).toBe(leadBefore + 1);
    expect(tg.sent().length).toBe(cortexBefore);
    expect(rt.telegram.view().ownBots).toEqual([{ id: project.id, name: project.name }]);

    // Unlinked, the project's news goes back to Cortex.
    bot.unlink('user');
    rt.events.append({ projectId: project.id, type: 'chat.task_updated', payload: { conversationId: 'conv-1', taskId: 'task-2', status: 'failed' }, actor: 'system' });
    await rt.telegram.idle();
    expect(tg.sent().length).toBe(cortexBefore + 1);
  });

  it("keeps Cortex and the project's bot apart when they are saved again", async () => {
    const { rt, project } = await withLead();
    expect(rt.telegram.view().configured).toBe(true);
    await rt.telegram.project(project.id).update({ botToken: null }, 'user');
    expect(rt.telegram.view()).toMatchObject({ configured: true, bot: { username: 'cortex_test_bot' } });
    expect(rt.telegram.project(project.id).view().configured).toBe(false);
  });
});
