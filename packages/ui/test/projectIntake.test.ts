import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { m } from '@orqestria/i18n';
import { openProjectIntake } from '../app/projectIntake';
import { ApiError, type OrqestriaClient, type ProjectIntakeSession } from '../src/client/api';
import { replyFailureText } from '../app/hubSignIn';
const { pickLocation } = vi.hoisted(() => ({ pickLocation: vi.fn() }));
vi.mock('../app/folderPicker', () => ({ chooseProjectLocation: pickLocation }));
const tick = () => new Promise(r => setTimeout(r, 0));
// The conversation-only layout unless a test widens the window itself.
beforeEach(() => { (window as unknown as { happyDOM?: { setViewport(v: { width: number; height: number }): void } }).happyDOM?.setViewport({ width: 800, height: 900 }); });
afterEach(() => { document.querySelectorAll('dialog').forEach(d => { d.close(); d.remove(); }); localStorage.clear(); });
function fixture(team: unknown[] = []) {
  const session: ProjectIntakeSession = { id: 'intake1', messages: [], proposal: null, state: 'discussing' };
  const next: ProjectIntakeSession = { ...session, messages: [{ id: 'u', role: 'user', text: 'A bakery' }, { id: 'a', role: 'assistant', text: 'Start with a catalogue.', options: [] }], proposal: { name: 'Bakery', description: 'Bakery catalogue', templateId: null } };
  const create = vi.fn(async (..._args: Parameters<OrqestriaClient['createIntakeProject']>)  : Promise<{ projectId: string; conversationId?: string }> => ({ projectId: 'p1' }));
  const send = vi.fn(async () => next);
  const added = vi.fn();
  const client = { startProjectIntake: async () => session, projectIntake: async () => next, sendProjectIntake: send, createIntakeProject: create,
    setupState: async () => ({ templates: [], projectsDir: '~/Projects', platform: 'linux' }), team: async () => team, providerHealth: async () => [], request: async () => ({ enabled: false }) } as unknown as OrqestriaClient;
  openProjectIntake(client, added, () => {});
  return { client, create, send, added };
}
function type(selector: string, value: string) { const input = document.querySelector<HTMLInputElement>(selector)!; input.value = value; input.dispatchEvent(new Event('input', { bubbles: true })); }
it('prepares a proposal without creating a project and submits only after explicit creation', async () => {
  const t = fixture(); await tick();
  type('.hub-input__text', 'A bakery'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit(); await tick();
  expect(t.create).not.toHaveBeenCalled();
  expect(document.querySelector('.project-intake__proposal h2')?.textContent).toBe('Bakery');
  type('input[aria-label="Name"]', 'My bakery');
  document.querySelector<HTMLButtonElement>('[data-intake-create]')!.click(); await tick();
  expect(t.create).toHaveBeenCalledWith('intake1', expect.objectContaining({ project: expect.objectContaining({ name: 'My bakery', description: 'Bakery catalogue' }) }));
  expect(t.added).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'p1', created: true }));
  // The brief was agreed with Cortex already: it goes to the project lead at once.
  expect(t.added).toHaveBeenCalledWith(expect.objectContaining({ draft: expect.stringContaining('Bakery catalogue'), sendDraft: true }));
});
it('shows the creation at work on its own button, and its failure right under it', async () => {
  const t = fixture(); await tick();
  type('.hub-input__text', 'A recipe archive'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit(); await tick();
  let fail!: (err: Error) => void;
  t.create.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
  const button = document.querySelector<HTMLButtonElement>('[data-intake-create]')!;
  button.click(); await tick();
  expect(button.getAttribute('aria-busy')).toBe('true');
  expect(button.querySelector('.bx-spin')).not.toBeNull();
  fail(new Error('The disk is full')); await tick();
  expect(button.getAttribute('aria-busy')).toBeNull();
  expect(button.querySelector('.bx-spin')).toBeNull();
  expect(document.querySelector('.project-intake__proposal [data-intake-create-error]')?.textContent).toContain('The disk is full');
});
it('shows a team answer at work on the button that sent it', async () => {
  const t = fixture([{ id: 'lena', name: 'Lena', role: 'Translator' }]); await tick();
  const { intakePlanSchema } = await import('../../server/src/projectIntakePlan');
  const next = await t.send();
  t.send.mockResolvedValueOnce({ ...next, plan: intakePlanSchema.parse({ mission: 'Manuals in German', team: [{ agentId: 'lena', responsibility: 'Translation' }] }) });
  type('.hub-input__text', 'Translate manuals'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit(); await tick();
  t.send.mockImplementationOnce(() => new Promise(() => {}));
  document.querySelector<HTMLButtonElement>('[data-team-accept]')!.click(); await tick();
  const accept = document.querySelector<HTMLButtonElement>('[data-team-accept]')!;
  expect(accept.getAttribute('aria-busy')).toBe('true');
  expect(accept.querySelector('.bx-spin')).not.toBeNull();
  expect(document.querySelector('[data-team-change]')!.getAttribute('aria-busy')).toBeNull();
});

it('hands the import\'s planning conversation to the shell instead of opening an empty chat', async () => {
  const t = fixture(); await tick();
  t.create.mockResolvedValue({ projectId: 'p1', conversationId: 'import-plan' });
  type('.hub-input__text', 'Build the shipment import'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit(); await tick();
  document.querySelector<HTMLButtonElement>('[data-intake-create]')!.click(); await tick();
  expect(t.added).toHaveBeenCalledWith({ projectId: 'p1', created: true, draft: null, conversationId: 'import-plan' });
});
it('reopens the persisted planning conversation after the creation response was lost', async () => {
  const t = fixture(); await tick();
  document.querySelector<HTMLDialogElement>('dialog')!.close();
  const next = { ...await t.send(), state: 'created' as const, projectId: 'p1', conversationId: 'report-plan' };
  t.client.projectIntake = async () => next;
  localStorage.setItem('orqestria.project-intake', JSON.stringify({ id: next.id }));
  openProjectIntake(t.client, t.added, () => {}); await tick();
  Array.from(document.querySelectorAll('button')).find(button => button.textContent === m.intake_created())!.click();
  expect(t.added).toHaveBeenCalledWith({ projectId: 'p1', created: true, draft: null, conversationId: 'report-plan' });
  expect(t.create).not.toHaveBeenCalled();
});
it('keeps failed input and uses the same turn id when retrying', async () => {
  const t = fixture(); await tick(); t.send.mockRejectedValueOnce(new Error('Offline'));
  type('.hub-input__text', 'A bakery'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit(); await tick();
  expect(document.querySelector<HTMLTextAreaElement>('.hub-input__text')?.value).toBe('A bakery');
  document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit(); await tick();
  expect(t.send.mock.calls[1]).toEqual(t.send.mock.calls[0]); expect(t.create).not.toHaveBeenCalled();
});
it.each(['build', 'plan', 'discuss'] as const)('carries the structured %s mandate into the visible launch choices', async executionIntent => {
  const t = fixture(); await tick();
  const { intakePlanSchema } = await import('../../server/src/projectIntakePlan');
  const next = await t.send();
  t.send.mockResolvedValue({ ...next, plan: { ...intakePlanSchema.parse({ mission: 'Manage equipment maintenance' }), executionIntent } });
  type('.hub-input__text', 'Use the agreed mandate'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit(); await tick();
  expect(document.querySelector<HTMLInputElement>('[data-intake-task]')!.checked).toBe(executionIntent === 'build');
  expect(t.create).not.toHaveBeenCalled();
  document.querySelector<HTMLButtonElement>('[data-intake-create]')!.click(); await tick();
  expect(t.create).toHaveBeenLastCalledWith('intake1', expect.objectContaining({ launch: expect.objectContaining({ createTask: executionIntent === 'build', startTask: executionIntent === 'build' }) }));
});

it('preserves a person disabling immediate work across further turns', async () => {
  const t = fixture(); await tick();
  const { intakePlanSchema } = await import('../../server/src/projectIntakePlan');
  const next = { ...await t.send(), plan: { ...intakePlanSchema.parse({}), executionIntent: 'build' as const } };
  t.send.mockResolvedValue(next);
  t.client.projectIntake = async () => next;
  type('.hub-input__text', 'Build the maintenance app'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit(); await tick();
  const task = document.querySelector<HTMLInputElement>('[data-intake-task]')!;
  expect(task.checked).toBe(true); task.click();
  type('.hub-input__text', 'Keep the colours simple'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit(); await tick();
  expect(document.querySelector<HTMLInputElement>('[data-intake-task]')!.checked).toBe(false);
  document.querySelector<HTMLButtonElement>('[data-intake-create]')!.click(); await tick();
  expect(t.create).toHaveBeenLastCalledWith('intake1', expect.objectContaining({ launch: expect.objectContaining({ createTask: false, startTask: false }) }));
});
it('opens a new project on a clean page instead of an earlier idea discussion', async () => {
  const t = fixture(); await tick();
  type('.hub-input__text', 'A bakery'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit(); await tick();
  type('.hub-input__text', 'Half typed');
  document.querySelector<HTMLDialogElement>('dialog')!.close(); document.querySelector('dialog')?.remove();
  const fresh = vi.fn(async (): Promise<ProjectIntakeSession> => ({ id: 'intake2', messages: [], proposal: null, state: 'discussing' }));
  t.client.startProjectIntake = fresh;
  openProjectIntake(t.client, t.added, () => {}); await tick(); await tick();
  expect(fresh).toHaveBeenCalled();
  expect(document.querySelector('.hub-messages')).toBeNull();
  expect(document.querySelector<HTMLTextAreaElement>('.hub-input__text')!.value).toBe('');
});
it('enables the latest reply choices after a turn and locks them while its answer is being sent', async () => {
  const t = fixture(); await tick();
  const next = await t.send();
  t.send.mockResolvedValue({ ...next, messages: [{ id: 'a', role: 'assistant', text: 'Who uses it?', options: ['Only me', 'My team'] }] });
  type('.hub-input__text', 'A maintenance schedule'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit(); await tick();
  const option = document.querySelector<HTMLButtonElement>('.hub-ask__option')!;
  expect(option.disabled).toBe(false);
  let resolve!: (session: ProjectIntakeSession) => void;
  t.send.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  option.click();
  expect(document.querySelector<HTMLButtonElement>('.hub-ask__option')!.disabled).toBe(true);
  expect(t.send).toHaveBeenLastCalledWith('intake1', expect.objectContaining({ message: 'Only me' }));
  resolve(next); await tick();
  expect(document.querySelector<HTMLTextAreaElement>('.hub-input__text')!.disabled).toBe(false);
});

it('shows a chosen answer in the conversation with Cortex thinking under it while the reply is on its way', async () => {
  const t = fixture(); await tick();
  const next = await t.send();
  t.send.mockResolvedValue({ ...next, messages: [{ id: 'a', role: 'assistant', text: 'Who uses it?', options: ['Only me', 'My team'] }] });
  type('.hub-input__text', 'A maintenance schedule'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit(); await tick();
  let resolve!: (session: ProjectIntakeSession) => void;
  t.send.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  document.querySelector<HTMLButtonElement>('.hub-ask__option')!.click();
  const flow = document.querySelector('.hub-messages')!;
  expect([...flow.querySelectorAll('.hub-msg--user .hub-bubble')].at(-1)?.textContent).toBe('Only me');
  expect(flow.querySelector('[data-intake-thinking]')?.textContent).toContain(m.intake_thinking());
  expect(document.querySelector<HTMLTextAreaElement>('.hub-input__text')!.value).toBe('');
  resolve(next); await tick();
  expect(document.querySelector('[data-intake-thinking]')).toBeNull();
});
it('keeps Cortex at work below the team card once a team is proposed, and says the lead reason once', async () => {
  const t = fixture([{ id: 'nova', name: 'Nova', role: 'Clinic planner' }]); await tick();
  const { intakePlanSchema } = await import('../../server/src/projectIntakePlan');
  const next = await t.send();
  const plan = intakePlanSchema.parse({ mission: 'Clinic booking', leader: { agentId: 'nova', reason: 'Knows scheduling', instructions: '' } });
  t.send.mockResolvedValueOnce({ ...next, proposal: null, plan });
  type('.hub-input__text', 'A clinic'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit(); await tick();
  expect([...document.querySelectorAll('.project-intake__team-member p')].filter(p => p.textContent === 'Knows scheduling')).toHaveLength(1);
  t.send.mockImplementationOnce(() => new Promise(() => {}));
  type('.hub-input__text', 'Accept the team'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit();
  const flow = document.querySelector('.hub-messages')!;
  const card = flow.querySelector('[data-intake-team-review]')!, thinking = flow.querySelector('[data-intake-thinking]')!;
  expect(card.compareDocumentPosition(thinking) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it('keeps an open question next to the composer, with the proposed team above it', async () => {
  const t = fixture([{ id: 'nova', name: 'Nova', role: 'Clinic planner' }]); await tick();
  const { intakePlanSchema } = await import('../../server/src/projectIntakePlan');
  const next = await t.send();
  const plan = intakePlanSchema.parse({ mission: 'Clinic booking', leader: { agentId: 'nova', reason: 'Knows scheduling', instructions: '' } });
  t.send.mockResolvedValueOnce({ ...next, proposal: null, plan, messages: [...next.messages, { id: 'q', role: 'assistant', text: 'Where should it run?', options: ['Locally', 'Online'] }] });
  type('.hub-input__text', 'A clinic'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit(); await tick();
  const card = document.querySelector('[data-intake-team-review]')!, question = document.querySelector('[data-intake-reply]')!;
  expect(card.compareDocumentPosition(question) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it('shows the agents a Cortex reply introduces as cards with picture, role and expertise', async () => {
  const t = fixture([{ id: 'vera', name: 'Vera', role: 'Tax adviser', avatarUrl: '/a/vera.png', persona: { expertise: 'VAT and payroll' } }, { id: 'omar', name: 'Omar', role: 'Copywriter' }]); await tick();
  const next = await t.send();
  t.send.mockResolvedValueOnce({ ...next, messages: [...next.messages, { id: 'q', role: 'assistant', text: 'Who should check the invoices?', options: ['Vera'], agents: ['vera', 'gone'] }] });
  type('.hub-input__text', 'Bookkeeping for a shop'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit(); await tick();
  const cards = [...document.querySelectorAll<HTMLElement>('[data-intake-reply] [data-intake-agent]')];
  expect(cards.map(c => c.dataset.intakeAgent)).toEqual(['vera']);
  expect(cards[0]!.textContent).toContain('Tax adviser');
  expect(cards[0]!.textContent).toContain('VAT and payroll');
  expect(cards[0]!.querySelector('img')?.getAttribute('src')).toBe('/a/vera.png');
  const reply = document.querySelector('[data-intake-reply]')!;
  expect(reply.querySelector('.hub-bubble')!.compareDocumentPosition(cards[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(cards[0]!.compareDocumentPosition(reply.querySelector('.hub-ask')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it('follows the newest message on sending, and offers an arrow back to it once scrolled away', async () => {
  const frames = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => { cb(0); return 0; });
  try {
    const t = fixture(); await tick();
    const main = document.querySelector<HTMLElement>('.project-intake__main')!;
    Object.defineProperty(main, 'scrollHeight', { configurable: true, value: 2000 });
    Object.defineProperty(main, 'clientHeight', { configurable: true, value: 600 });
    const scrollTo = vi.fn((options: ScrollToOptions) => { main.scrollTop = options.top ?? 0; });
    main.scrollTo = scrollTo as unknown as typeof main.scrollTo;
    t.send.mockImplementationOnce(() => new Promise(() => {}));
    type('.hub-input__text', 'A garden planner'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit();
    expect(scrollTo).toHaveBeenLastCalledWith(expect.objectContaining({ top: 2000 }));
    const arrow = document.querySelector<HTMLButtonElement>('[data-intake-scroll-latest]')!;
    expect(arrow.hidden).toBe(true);
    main.scrollTop = 100; main.dispatchEvent(new Event('scroll'));
    expect(arrow.hidden).toBe(false);
    arrow.click();
    expect(main.scrollTop).toBe(2000);
    expect(arrow.hidden).toBe(true);
  } finally { frames.mockRestore(); }
});

it('opens the conversation with the first message and Cortex thinking under it', async () => {
  const t = fixture(); await tick();
  let resolve!: (session: ProjectIntakeSession) => void;
  t.send.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  type('.hub-input__text', 'A bakery'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit();
  const flow = document.querySelector('.hub-messages')!;
  expect(flow.querySelector('.hub-msg--user .hub-bubble')?.textContent).toBe('A bakery');
  expect(flow.querySelector('[data-intake-thinking]')).not.toBeNull();
  resolve(await t.client.projectIntake('intake1')); await tick();
  expect(document.querySelector('[data-intake-thinking]')).toBeNull();
});
it('brings a newly arrived Cortex reply into view from its start, once', async () => {
  const t = fixture(); await tick();
  const scrolled: Array<{ el: Element; arg: unknown }> = [];
  const original = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = function (this: Element, arg?: unknown) { scrolled.push({ el: this, arg }); };
  try {
    type('.hub-input__text', 'A tool rental shop'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit(); await tick();
    const reply = document.querySelector('[data-intake-reply]');
    expect(reply?.textContent).toContain('Start with a catalogue.');
    expect(scrolled.filter(s => s.el === reply)).toEqual([{ el: reply, arg: { block: 'start', behavior: 'smooth' } }]);
    scrolled.length = 0;
    type('input[aria-label="Name"]', 'Rentals'); await tick();
    expect(scrolled.filter(s => s.el.matches('[data-intake-reply]'))).toEqual([]);
  } finally { Element.prototype.scrollIntoView = original; }
});
it('folds the proposal while Cortex still waits on a choice and opens it once no question is open', async () => {
  const t = fixture(); await tick();
  const next = await t.send();
  t.send.mockResolvedValueOnce({ ...next, messages: [...next.messages, { id: 'q', role: 'assistant', text: 'Who uses it?', options: ['Only me', 'My team'] }] });
  type('.hub-input__text', 'A bakery'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit(); await tick();
  const draft = document.querySelector<HTMLDetailsElement>('[data-intake-draft]')!;
  expect(draft.open).toBe(false);
  expect(draft.contains(document.querySelector('.project-intake__proposal'))).toBe(true);
  type('.hub-input__text', 'Only me'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit(); await tick();
  expect(document.querySelector('[data-intake-draft]')).toBeNull();
  expect(document.querySelector('.project-intake__proposal')).not.toBeNull();
});

it('folds a plan without a proposal under an open question too', async () => {
  const t = fixture(); await tick();
  const { intakePlanSchema } = await import('../../server/src/projectIntakePlan');
  const next = await t.send();
  t.send.mockResolvedValueOnce({ ...next, proposal: null, plan: intakePlanSchema.parse({ mission: 'Internal CRM' }), messages: [...next.messages, { id: 'q', role: 'assistant', text: 'Who uses it?', options: ['Only me', 'My team'] }] });
  type('.hub-input__text', 'A CRM'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit(); await tick();
  const draft = document.querySelector<HTMLDetailsElement>('[data-intake-draft]')!;
  expect(draft.open).toBe(false);
  expect(draft.contains(document.querySelector('.project-intake__plan-review'))).toBe(true);
});

it('puts the plan on a page beside the conversation where there is room, even under an open question', async () => {
  const original = window.matchMedia;
  window.matchMedia = ((query: string) => ({ matches: query.includes('min-width'), media: query, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
  try {
    const t = fixture(); await tick();
    const { intakePlanSchema } = await import('../../server/src/projectIntakePlan');
    const next = await t.send();
    t.send.mockResolvedValueOnce({ ...next, proposal: null, plan: intakePlanSchema.parse({ mission: 'Clinic booking' }), messages: [...next.messages, { id: 'q', role: 'assistant', text: 'Who books?', options: ['Patients', 'Staff'] }] });
    type('.hub-input__text', 'A clinic'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit(); await tick();
    const paper = document.querySelector('[data-intake-paper]')!;
    expect(document.querySelector('[data-intake-draft]')).toBeNull();
    expect(paper.contains(document.querySelector('.project-intake__plan-review'))).toBe(true);
    expect(document.querySelector('.project-intake')!.classList.contains('has-paper')).toBe(true);
    expect(document.querySelector('.hub-messages')!.contains(paper)).toBe(false);
  } finally { window.matchMedia = original; }
});

it('shows Cortex formatting as formatting and the person text as written', async () => {
  const t = fixture(); await tick();
  const next = await t.send();
  t.send.mockResolvedValueOnce({ ...next, messages: [{ id: 'u', role: 'user', text: 'Use **stars**' }, { id: 'a', role: 'assistant', text: '**First question:** who uses it?\n\n1. A team\n2. Only me' }] });
  type('.hub-input__text', 'A CRM'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit(); await tick();
  const reply = document.querySelector('.hub-msg--ai .hub-bubble')!;
  expect(reply.querySelector('strong')?.textContent).toBe('First question:');
  expect(reply.querySelectorAll('ol li')).toHaveLength(2);
  expect(reply.textContent).not.toContain('**');
  expect(document.querySelector('.hub-msg--user .hub-bubble')?.textContent).toBe('Use **stars**');
});

it('starts a new discussion in the configured projects folder without reusing the previous destination', async () => {
  const t = fixture(); await tick();
  pickLocation.mockResolvedValueOnce({ path: '/work/Previous', empty: true });
  document.querySelector<HTMLButtonElement>('[data-intake-folder]')!.click(); await tick();
  type('.hub-input__text', 'A bakery'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit(); await tick();
  const restart = [...document.querySelectorAll<HTMLButtonElement>('.project-intake__back')].find(button => button.textContent === 'Start a new discussion')!;
  expect(restart).toBeDefined(); restart.click(); await tick();
  const folder = document.querySelector<HTMLButtonElement>('[data-intake-folder]')!;
  expect(folder.dataset.folderState).toBe('missing');
  expect(folder.title).toContain('~/Projects');
  type('.hub-input__text', 'A maintenance schedule'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit(); await tick();
  document.querySelector<HTMLButtonElement>('[data-intake-create]')!.click(); await tick();
  const project = t.create.mock.calls.at(-1)?.[1]?.project;
  expect(project).toMatchObject({ location: '~/Projects' });
  expect(project).not.toHaveProperty('inPlace', true);
});
it('does not carry a previous discussion\'s lead permissions into a new project', async () => {
  fixture([{ id: 'planner', name: 'Orion', role: 'Planner', avatarUrl: null, active: true, persona: {} }]); await tick();
  type('.hub-input__text', 'A bakery'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit(); await tick();
  const autonomy = document.querySelector<HTMLSelectElement>('[data-lead-autonomy]')!;
  expect(autonomy.disabled).toBe(false);
  autonomy.value = 'full'; autonomy.dispatchEvent(new Event('change', { bubbles: true }));
  document.querySelector<HTMLInputElement>('#pt-auto-team')!.click();
  [...document.querySelectorAll<HTMLButtonElement>('.project-intake__back')].find(button => button.textContent === 'Start a new discussion')!.click(); await tick();
  type('.hub-input__text', 'A maintenance schedule'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit(); await tick();
  expect(document.querySelector<HTMLSelectElement>('[data-lead-autonomy]')!.value).toBe('autonomous');
  expect(document.querySelector<HTMLInputElement>('#pt-auto-team')!.checked).toBe(true);
});
it('places starter choices before the tall composer and keeps voice off, saying why, without a connection', async () => {
  fixture(); await tick();
  const pills = document.querySelector('.hub-pills')!, form = document.querySelector('.hub-input')!;
  expect(pills.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  const mic = document.querySelector<HTMLButtonElement>('[data-voice-open]')!;
  expect(mic.hidden).toBe(false);
  expect(mic.disabled).toBe(true);
  expect(mic.title).toBe(m.live_poc_connect_required());
  expect(document.querySelector('.hub-input')?.textContent).not.toContain('Cortex');
});
it('offers concrete project ideas and fills an editable brief without sending it', async () => {
  const t = fixture(); await tick();
  const crm = document.querySelector<HTMLButtonElement>('[data-intake-idea="crm"]');
  expect(crm).not.toBeNull(); crm!.click();
  expect(document.querySelector<HTMLTextAreaElement>('.hub-input__text')!.value).toContain('CRM');
  expect(document.querySelector<HTMLTextAreaElement>('.hub-input__text')!.value).toMatch(/Business requirements:\n$/);
  expect(document.querySelector<HTMLTextAreaElement>('.hub-input__text')!.selectionStart).toBe(document.querySelector<HTMLTextAreaElement>('.hub-input__text')!.value.length);
  expect(t.send).not.toHaveBeenCalled();
  const more = document.querySelector<HTMLButtonElement>('[data-intake-more]')!;
  expect(more.getAttribute('aria-expanded')).toBe('false'); more.click();
  expect(more.getAttribute('aria-expanded')).toBe('true');
  expect(document.querySelector<HTMLButtonElement>('[data-intake-idea="learning"]')!.closest<HTMLElement>('[hidden]')).toBeNull();
});

it('chooses the destination from the composer before discussion without losing the AI proposal', async () => {
  const t = fixture(); await tick();
  pickLocation.mockResolvedValueOnce({ path: '/work/Bakery', empty: true });
  const folder = document.querySelector<HTMLButtonElement>('[data-intake-folder]'); expect(folder).not.toBeNull(); folder!.click(); await tick();
  expect(folder!.textContent).toContain('Bakery');
  type('.hub-input__text', 'A bakery'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit(); await tick();
  expect(document.querySelector('.project-intake__proposal h2')?.textContent).toBe('Bakery');
  document.querySelector<HTMLButtonElement>('[data-intake-create]')!.click(); await tick();
  expect(t.create).toHaveBeenCalledWith('intake1', expect.objectContaining({ project: expect.objectContaining({ name: 'Bakery', location: '/work/Bakery', inPlace: true }) }));
});

it('marks an unchosen folder as missing, keeps it missing on cancel, then shows a checked folder', async () => {
  fixture(); await tick();
  const folder = document.querySelector<HTMLButtonElement>('[data-intake-folder]')!;
  expect(folder.dataset.folderState).toBe('missing');
  pickLocation.mockResolvedValueOnce(null); folder.click(); await tick();
  expect(folder.dataset.folderState).toBe('missing');
  pickLocation.mockResolvedValueOnce({ path: '/work/Selected', empty: true }); folder.click(); await tick();
  expect(folder.dataset.folderState).toBe('selected');
  expect(folder.querySelector<HTMLElement>('.project-intake__folder-check')!.hidden).toBe(false);
  expect(folder.textContent).toBe('Selected');
});

it('reviews coaching decisions and creates startup work only when explicitly requested', async () => {
  const t = fixture(); await tick();
  const { intakePlanSchema } = await import('../../server/src/projectIntakePlan');
  const next = await t.send();
  t.send.mockResolvedValue({ ...next, plan: intakePlanSchema.parse({ mission: 'Help bakery customers order', operations: { target: 'local' } }) } as ProjectIntakeSession);
  type('.hub-input__text', 'A bakery'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit(); await tick();
  expect(document.querySelector('[data-intake-plan]')?.textContent).toContain('Help bakery customers order');
  const task = document.querySelector<HTMLInputElement>('[data-intake-task]')!;
  expect(task.checked).toBe(false); task.click();
  document.querySelector<HTMLButtonElement>('[data-intake-create]')!.click(); await tick();
  expect(t.create).toHaveBeenCalledWith('intake1', expect.objectContaining({ launch: { createTask: true, startTask: false, operations: { target: 'local', debugging: 'undecided', security: 'undecided' } } }));
  expect(t.added).toHaveBeenCalledWith(expect.objectContaining({ draft: null }));
});

it('shows a folder recovery card only for a folder failure and keeps the draft on selection', async () => {
  const { ApiError } = await import('../src/client/api');
  const t = fixture(); await tick();
  t.create.mockRejectedValueOnce(new ApiError(400, 'forbidden_path', 'Folder is not available', { path: '/blocked' }));
  expect(document.querySelector('[data-folder-recovery]')).toBeNull();
  type('.hub-input__text', 'A bakery'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit(); await tick();
  type('.hub-input__text', 'Keep this detail');
  document.querySelector<HTMLButtonElement>('[data-intake-create]')!.click(); await tick();
  expect(t.create).toHaveBeenCalledTimes(1);
  expect(t.added).not.toHaveBeenCalled();
  const card = document.querySelector<HTMLElement>('[data-folder-recovery]')!;
  expect(card).not.toBeNull();
  pickLocation.mockResolvedValueOnce(null); card.querySelector('button')!.click(); await tick();
  expect(card.dataset.folderRecovery).toBe('error');
  pickLocation.mockResolvedValueOnce({ path: '/work/Bakery', empty: true }); card.querySelector('button')!.click(); await tick();
  expect(card.dataset.folderRecovery).toBe('selected');
  expect(card.textContent).toContain('Bakery');
  expect(document.querySelector<HTMLTextAreaElement>('.hub-input__text')!.value).toBe('Keep this detail');
});

it('offers team discussion in chat and sends approval without creating the project', async () => {
  const t = fixture(); await tick();
  const { intakePlanSchema } = await import('../../server/src/projectIntakePlan');
  const next = await t.send();
  t.send.mockResolvedValue({ ...next, plan: intakePlanSchema.parse({ leader: { agentId: 'lead', reason: 'Coordinates delivery', instructions: 'Verify the first milestone' }, team: [{ agentId: 'lead', responsibility: 'Delivery and reviews' }] }) } as ProjectIntakeSession);
  type('.hub-input__text', 'A bakery'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit(); await tick();
  const card = document.querySelector('[data-intake-team-review]')!;
  expect(card.textContent).toContain('Delivery and reviews');
  expect(card.textContent).toContain('Coordinates delivery');
  card.querySelector<HTMLButtonElement>('[data-team-change]')!.click();
  expect(document.querySelector<HTMLTextAreaElement>('.hub-input__text')!.value).toContain('change');
  const calls = t.send.mock.calls.length;
  card.querySelector<HTMLButtonElement>('[data-team-accept]')!.click(); await tick();
  expect(t.send.mock.calls).toHaveLength(calls + 1);
  expect(t.create).not.toHaveBeenCalled();
});

it('saves removal, retains failed removals and restores the saved team', async () => {
  const { intakePlanSchema } = await import('../../server/src/projectIntakePlan');
  let state: ProjectIntakeSession = { id: 'saved-team', state: 'discussing', messages: [{id:'a',role:'assistant',text:'Review'}], proposal: null, plan: intakePlanSchema.parse({ team: [{agentId:'dev',responsibility:'Build'}] }) };
  const remove = vi.fn(async () => { state = {...state, excludedAgentIds:['dev'], plan:{...state.plan!,team:[]}}; return state; });
  remove.mockRejectedValueOnce(new Error('Offline'));
  const client = { startProjectIntake:async()=>state, projectIntake:async()=>state, removeIntakeTeamMember:remove, team:async()=>[{id:'dev',name:'Ada',role:'Developer',avatarUrl:'/ada.png',active:true,persona:{}}], setupState:async()=>({templates:[],projectsDir:'/Projects'}),providerHealth:async()=>[],request:async()=>({enabled:false}) } as unknown as OrqestriaClient;
  openProjectIntake(client,()=>{},()=>{}); await tick();
  const card = document.querySelector('[data-intake-team-review]')!;
  expect(card.textContent).toContain('Ada'); expect(card.textContent).toContain('Developer'); expect(card.querySelector('img')?.getAttribute('src')).toBe('/ada.png');
  card.querySelector<HTMLButtonElement>('[data-remove-member="dev"]')!.click(); await tick();
  expect(card.querySelector('[data-remove-member="dev"]')).not.toBeNull(); expect(document.querySelector('.cai-error')?.textContent).toContain('Offline');
  card.querySelector<HTMLButtonElement>('[data-remove-member="dev"]')!.click(); await tick();
  expect(remove).toHaveBeenLastCalledWith('saved-team','dev'); expect(card.querySelector('[data-remove-member="dev"]')).toBeNull();
  document.querySelector<HTMLDialogElement>('dialog')!.close(); openProjectIntake(client,()=>{},()=>{}); await tick();
  expect(document.querySelector('[data-remove-member="dev"]')).toBeNull(); expect(document.querySelector<HTMLElement>('[data-intake-team-review]')!.hidden).toBe(false);
});

it('can ask Cortex for additional business and ideation specialists without starting work', async () => {
  const t = fixture(); await tick();
  const { intakePlanSchema } = await import('../../server/src/projectIntakePlan');
  const next = await t.send();
  t.send.mockResolvedValue({...next, plan:intakePlanSchema.parse({team:[{agentId:'lead',responsibility:'Coordinate'}]})});
  type('.hub-input__text','Build an app'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit(); await tick();
  const button = document.querySelector<HTMLButtonElement>('[data-team-expand]');
  expect(button).not.toBeNull(); button!.click(); await tick();
  expect(t.send.mock.calls.at(-1)).toEqual(expect.arrayContaining([expect.objectContaining({message:expect.stringContaining('business')})]));
  expect(t.create).not.toHaveBeenCalled();
});

it('shows capacity waiting during an in-flight turn and accepts the reply without another send', async () => {
  const t = fixture(); await tick();
  const completed = await t.client.projectIntake('intake1');
  const poll = vi.fn(async () => ({ id: 'intake1', state: 'discussing' as const, busy: true, progress: 'waiting' as const, proposal: null,
    messages: [{ id: 'queued', role: 'user' as const, text: 'Plan a research archive' }] }));
  t.client.projectIntake = poll;
  let finish!: (value: ProjectIntakeSession) => void;
  t.send.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  vi.useFakeTimers();
  try {
    type('.hub-input__text', 'Plan a research archive'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit();
    await vi.advanceTimersByTimeAsync(1500);
    expect(poll).toHaveBeenCalledWith('intake1');
    expect(document.body.textContent).toContain(m.intake_waiting_capacity());
    expect(document.querySelector<HTMLTextAreaElement>('.hub-input__text')!.disabled).toBe(true);
    finish(completed); await vi.advanceTimersByTimeAsync(0);
    expect(t.send).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.project-intake__proposal h2')?.textContent).toBe('Bakery');
    expect(document.querySelector<HTMLTextAreaElement>('.hub-input__text')!.disabled).toBe(false);
  } finally { finish(completed); await vi.advanceTimersByTimeAsync(0); vi.useRealTimers(); }
});

it('shows a sent message once when the runtime already keeps it during the turn', async () => {
  const t = fixture(); await tick();
  let finish!: (value: ProjectIntakeSession) => void;
  t.send.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  // The runtime saves the person's message before Cortex answers; a poll mid-turn returns it.
  t.client.projectIntake = vi.fn(async () => ({ id: 'intake1', state: 'discussing' as const, busy: true, progress: 'running' as const, proposal: null,
    messages: [{ id: (t.send.mock.calls[0] as unknown as [string, { id: string }])[1].id, role: 'user' as const, text: 'Plan a choir rehearsal rota' }] }));
  vi.useFakeTimers();
  try {
    type('.hub-input__text', 'Plan a choir rehearsal rota'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit();
    await vi.advanceTimersByTimeAsync(1500);
    const shown = [...document.querySelectorAll<HTMLElement>('.hub-msg--user .hub-bubble')].filter(b => !b.closest('[hidden]') && b.textContent === 'Plan a choir rehearsal rota');
    expect(shown).toHaveLength(1);
  } finally { finish(await fixtureReply()); await vi.advanceTimersByTimeAsync(0); vi.useRealTimers(); }
  async function fixtureReply(): Promise<ProjectIntakeSession> { return { id: 'intake1', state: 'discussing', proposal: null, messages: [] }; }
});

it('creates a new child project without trying to index the populated parent folder', async () => {
  const t = fixture(); await tick();
  t.client.setupFolder = vi.fn().mockRejectedValue(new Error('Parent contains unrelated repositories without checked-out commits'));
  type('.hub-input__text', 'Build a fictional inventory app'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit(); await tick();
  document.querySelector<HTMLButtonElement>('[data-intake-create]')!.click(); await tick();
  expect(t.create).toHaveBeenCalledWith('intake1', expect.objectContaining({ project: expect.objectContaining({ mode: 'new', location: '~/Projects' }) }));
  expect(t.client.setupFolder).not.toHaveBeenCalled();
  expect(t.added).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'p1' }));
});

it('keeps a long project plan expandable without putting the launch controls inside it', async () => {
  const t = fixture(); await tick();
  const { intakePlanSchema } = await import('../../server/src/projectIntakePlan');
  const next = await t.send();
  const mission = 'Preserve museum collection provenance and audit history. '.repeat(20);
  t.send.mockResolvedValue({ ...next, plan: intakePlanSchema.parse({ mission, executionIntent: 'build' }) });
  type('.hub-input__text', 'Build the collection catalogue');
  document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit(); await tick();
  const plan = document.querySelector<HTMLDetailsElement>('details.project-intake__plan-review');
  expect(plan).not.toBeNull();
  expect(plan!.open).toBe(false);
  expect(plan!.textContent).toContain(mission.trim());
  const create = document.querySelector<HTMLButtonElement>('[data-intake-create]')!;
  expect(plan!.contains(create)).toBe(false); expect(create.disabled).toBe(false);
  plan!.querySelector('summary')!.click(); expect(plan!.open).toBe(true);
  const debugging = document.querySelector<HTMLSelectElement>(`select[aria-label="${m.intake_debugging()}"]`)!;
  debugging.value = 'investigate'; debugging.dispatchEvent(new Event('change', { bubbles: true }));
  expect(plan!.open).toBe(true);
  plan!.querySelector('summary')!.click(); expect(plan!.open).toBe(false);
  expect(t.create).not.toHaveBeenCalled();
});

it('says why Cortex could not answer, and keeps the message', async () => {
  const t = fixture(); await tick();
  const failure = { kind: 'isolation_unavailable' as const };
  t.send.mockRejectedValueOnce(new ApiError(409, 'conflict', 'generic', { cli: 'Codex CLI', failure }));
  type('.hub-input__text', 'A booking page for my clinic'); document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit(); await tick();
  expect(document.querySelector('.project-intake__composer .cai-error')?.textContent).toBe(`${replyFailureText(failure, 'Codex CLI')} ${m.intake_message_saved()}`);
  expect(document.querySelector<HTMLTextAreaElement>('.hub-input__text')!.value).toBe('A booking page for my clinic');
});
it('sends a file without words, shows it on the message and carries it to the project with the agreed draft', async () => {
  const t = fixture(); await tick();
  const logo = { id: 'file-1', projectId: '', name: 'guidelines.docx', mime: 'application/octet-stream', size: 4, kind: 'document', textChars: 0, createdBy: 'owner', createdAt: '' } as const;
  const upload = vi.fn(async (..._args: unknown[]) => logo);
  Object.assign(t.client, { uploadAttachment: upload, rememberAttachmentUrl: () => {}, discardAttachment: async () => ({ removed: '' }) });
  const reply = await t.send();
  t.send.mockResolvedValueOnce({ ...reply, messages: [{ id: 'u', role: 'user', text: '', attachments: [logo] }, reply.messages[1]!] });
  const picker = document.querySelector<HTMLInputElement>('.project-intake .hub-file-input')!;
  Object.defineProperty(picker, 'files', { value: [new File(['logo'], 'guidelines.docx')], configurable: true });
  picker.dispatchEvent(new Event('change')); await tick(); await tick();
  expect(upload).toHaveBeenCalledWith('intake1', expect.anything(), { intake: true });
  expect(document.querySelector<HTMLButtonElement>('.hub-send')!.disabled).toBe(false);
  document.querySelector<HTMLFormElement>('.hub-input')!.requestSubmit(); await tick();
  expect(t.send).toHaveBeenLastCalledWith('intake1', expect.objectContaining({ message: '', attachmentIds: ['file-1'] }));
  expect(document.querySelector('.hub-msg--user .hub-msg-files')?.textContent).toContain('guidelines.docx');
  expect(document.querySelector<HTMLElement>('.hub-attachments')!.hidden).toBe(true);
  document.querySelector<HTMLButtonElement>('[data-intake-create]')!.click(); await tick();
  expect(t.added).toHaveBeenCalledWith(expect.objectContaining({ sendDraft: true, draftFiles: ['file-1'] }));
});
