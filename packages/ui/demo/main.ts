/**
 * Demo of the extracted ContentTrail UI driven by a scripted, fake orchestrator event stream.
 * Run: npm run dev:ui (from the repository root) and open http://localhost:5178
 */
import '../src/styles.css';
import { m } from '@orqestria/i18n';
import {
  BoardController,
  ProjectSwitcher,
  locales,
  renderAvatar,
  type AgentRef,
  type BoardCard,
  type BoardColumn,
  type BoardEvent,
  type Locale,
  type Messages,
  type MoveRequest,
  type MoveResult,
  type Project,
} from '../src/index';

const agent = (id: string, name: string, color: string): AgentRef => ({ id, name, avatarUrl: `/agents/${id}.webp`, color });
// Agent names are names: the same in every language.
const leo = agent('leo', 'Leo', '#6366f1'); // i18n-ignore
const maya = agent('maya', 'Maya', '#ec4899'); // i18n-ignore
const orion = agent('orion', 'Orion', '#0ea5e9'); // i18n-ignore
const cleo = agent('cleo', 'Cleo', '#d946ef'); // i18n-ignore
const zoe = agent('zoe', 'Zoe', '#f97316'); // i18n-ignore
const nova = agent('nova', 'Nova', '#10b981'); // i18n-ignore

function columns(m: Messages): BoardColumn[] {
  return [
    { id: 'backlog', title: m.states.backlog, color: '#64748b', states: ['backlog'], quickAdd: true },
    { id: 'ready', title: m.states.ready, color: '#3b82f6', states: ['ready'], quickAdd: true },
    { id: 'running', title: m.states.running, color: '#f97316', states: ['running', 'waiting_approval', 'paused'] },
    { id: 'blocked', title: m.states.blocked, color: '#ef4444', states: ['blocked', 'failed'] },
    { id: 'validating', title: m.states.validating, color: '#8b5cf6', states: ['validating'] },
    { id: 'done', title: m.states.done, color: '#22c55e', states: ['done'] },
  ];
}

/** The demo's sample work, written in the demo's current language. */
function initialCards(locale: Locale): BoardCard[] {
  const o = { locale };
  const epic = { id: 'c1', title: m.demo_card_bug_intake({}, o) };
  const webhook = m.demo_card_webhook({}, o);
  const dedup = m.demo_card_dedup({}, o);
  return [
    {
      id: 'c1', title: epic.title, type: 'epic', priority: 'high', state: 'backlog', phase: m.demo_phase_planning({}, o), lead: orion,
      subtasks: [
        { id: 'c2', title: webhook, state: 'ready' },
        { id: 'c3', title: dedup, state: 'backlog' },
      ],
    },
    { id: 'c3', title: dedup, type: 'subtask', priority: 'medium', state: 'backlog', parent: epic, lead: zoe, phase: m.demo_phase_specification({}, o) },
    { id: 'c10', title: m.demo_card_flaky({}, o), type: 'bug', priority: 'low', state: 'backlog', commentCount: 1 },
    { id: 'c2', title: webhook, type: 'subtask', priority: 'high', state: 'ready', parent: epic, lead: leo, reviewers: [maya], phase: m.demo_phase_implementation_plan({}, o) },
    { id: 'c4', title: m.demo_card_login_loop({}, o), type: 'bug', priority: 'urgent', state: 'running', lead: leo, reviewers: [cleo, nova], phase: m.demo_phase_implementation({}, o), commentCount: 3, tokens: 184_300 },
    { id: 'c5', title: m.demo_card_switcher_keys({}, o), type: 'task', priority: 'medium', state: 'running', lead: maya, reviewers: [orion], phase: m.demo_phase_independent_review({}, o), commentCount: 7, tokens: 1_240_000, reviewVerdict: 'changes_requested' },
    { id: 'c6', title: m.demo_card_antigravity({}, o), type: 'spike', priority: 'high', state: 'paused', lead: nova, phase: m.demo_phase_investigation({}, o) },
    { id: 'c7', title: m.demo_card_worktree_cleanup({}, o), type: 'task', priority: 'low', state: 'validating', lead: cleo, reviewers: [leo], phase: m.demo_phase_testing({}, o), reviewVerdict: 'approved' },
    { id: 'c8', title: m.demo_card_quota({}, o), type: 'task', priority: 'high', state: 'blocked', lead: zoe, phase: m.demo_phase_implementation({}, o), commentCount: 12, tokens: 2_870_500 },
    { id: 'c9', title: m.demo_card_kb_write({}, o), type: 'task', priority: 'medium', state: 'done', lead: orion, phase: m.demo_phase_done({}, o), reviewVerdict: 'approved', commentCount: 4, tokens: 96_400 },
  ];
}

const projects: Project[] = [
  { id: 'p1', name: 'billing-api', runningCount: 3, blockedCount: 1 },
  { id: 'p2', name: 'content-studio', runningCount: 1 },
  { id: 'p3', name: 'Orqestria workspace' }, // i18n-ignore: a project name
  { id: 'p4', name: 'orqestria', blockedCount: 2 },
  { id: 'p5', name: 'case-finder' },
  { id: 'p6', name: 'Ad Campaign Manager', runningCount: 2 }, // i18n-ignore: a project name
  { id: 'p7', name: 'hibabejelentő' },
];

/**
 * Scripted stream: [delay before the event in ms, event without its sequence number]. Its texts
 * are written in the language the demo shows when each step plays.
 */
type ScriptStep = [number, Omit<BoardEvent, 'sequence'> & Record<string, unknown>];
const script = (locale: Locale): ScriptStep[] => [
  [600, { type: 'work.state', cardId: 'c4', working: true, agent: leo }],
  [1400, { type: 'agent.progress', cardId: 'c4', agent: leo, progress: 15, status: 'running', message: m.demo_progress_reproducing({}, { locale }) }],
  [1200, { type: 'comment.posted', cardId: 'c5', commentId: 'm1', isAgent: true, agent: maya }],
  [2600, { type: 'agent.progress', cardId: 'c4', agent: leo, progress: 45, status: 'running', message: m.demo_progress_patching({}, { locale }) }],
  [800, {
    type: 'task.created', agent: orion, parentId: 'c1',
    card: {
      id: 'c11', title: m.demo_card_bug_from_sentry({}, { locale }), type: 'subtask', priority: 'medium', state: 'backlog',
      parent: { id: 'c1', title: m.demo_card_bug_intake({}, { locale }) }, lead: orion, phase: m.demo_phase_specification({}, { locale }),
    },
  }],
  [2400, { type: 'agent.progress', cardId: 'c4', agent: leo, progress: 80, status: 'running', message: m.demo_progress_auth_tests({}, { locale }) }],
  [1600, { type: 'agent.progress', cardId: 'c4', agent: leo, progress: 100, status: 'completed', message: m.demo_progress_tests_green({}, { locale }) }],
  [900, { type: 'work.state', cardId: 'c4', working: false, agent: leo }],
  [400, { type: 'status.changed', cardId: 'c4', state: 'validating', agent: leo }],
  [3400, { type: 'status.changed', cardId: 'c2', state: 'running', agent: leo }],
  [3000, { type: 'work.state', cardId: 'c2', working: true, agent: leo }],
  [1800, { type: 'status.changed', cardId: 'c3', state: 'ready', agent: zoe }],
  [3600, { type: 'task.removed', cardId: 'c10', agent: cleo }],
  [2600, { type: 'comment.posted', cardId: 'c8', commentId: 'm2', isAgent: true, agent: zoe }],
];

// ---- wiring ----

const requested = new URLSearchParams(location.search).get('lang');
let locale: Locale = requested === 'hu' || requested === 'de' ? requested : 'en';
let messages = locales[locale];
let forceReducedMotion = false;
const reducedMotion = () => forceReducedMotion || window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const boardRoot = document.getElementById('board-root')!;
const switcherRoot = document.getElementById('project-switcher')!;
const presenceStrip = document.getElementById('presence-strip')!;
const playButton = document.getElementById('play') as HTMLButtonElement;
const reducedToggle = document.getElementById('reduced') as HTMLInputElement;
const langButton = document.getElementById('lang') as HTMLButtonElement;

const working = new Map<string, AgentRef>();
function renderPresenceStrip(): void {
  presenceStrip.replaceChildren(...[...working.values()].map((a) => renderAvatar(a, `${a.name} ${messages.isWorking}`)));
}

let activeProject = 'p1';
const switcher = new ProjectSwitcher({
  projects,
  activeId: activeProject,
  messages,
  onSelect: (id) => {
    activeProject = id;
    switcher.update({ activeId: id });
  },
  onCreate: () => console.info('New project dialog (not part of this demo)'),
});
switcherRoot.appendChild(switcher.el);

/** One durable sequence for scripted events and confirmed human moves, as a real orchestrator would have. */
let sequence = 0;

/**
 * Fake orchestrator answer to a human move: confirms after a short delay and then emits the
 * authoritative status.changed event; refuses marking work done before it was validated.
 */
async function fakeOrchestratorMove(request: MoveRequest): Promise<MoveResult> {
  await new Promise((r) => setTimeout(r, 450));
  if (request.targetState === 'done' && request.fromState !== 'validating') {
    return { ok: false, reason: m.demo_refuse_done({}, { locale }) };
  }
  if (request.targetState !== request.fromState) {
    void controller.apply({ sequence: ++sequence, type: 'status.changed', cardId: request.cardId, state: request.targetState });
  }
  return { ok: true };
}

/** Fake orchestrator answer to an archive or delete: the card leaves with a task.removed event. */
async function fakeRemoval(cardId: string): Promise<MoveResult> {
  await new Promise((r) => setTimeout(r, 400));
  void controller.apply({ sequence: ++sequence, type: 'task.removed', cardId });
  return { ok: true };
}

let quickAddCount = 0;
/** Fake orchestrator answer to a quick-add: the card arrives as task.created, like from the stream. */
async function fakeQuickAdd(columnId: string, title: string): Promise<MoveResult> {
  await new Promise((r) => setTimeout(r, 350));
  const state = columnId === 'ready' ? 'ready' : 'backlog';
  void controller.apply({ sequence: ++sequence, type: 'task.created', card: { id: `quick-${++quickAddCount}`, title, type: 'task', priority: 'medium', state } });
  return { ok: true };
}

let controller = createController();
function createController(): BoardController {
  boardRoot.replaceChildren();
  working.clear();
  renderPresenceStrip();
  sequence = 0;
  return new BoardController({
    root: boardRoot,
    columns: columns(messages),
    cards: initialCards(locale),
    messages,
    reducedMotion,
    onOpenCard: (id) => console.info('open card', id),
    onMoveRequest: fakeOrchestratorMove,
    onArchiveRequest: fakeRemoval,
    onDeleteRequest: fakeRemoval,
    onQuickAdd: fakeQuickAdd,
    // Epics are planned through the DAG and never executed directly.
    canMove: (card, column) => card.type !== 'epic' || column.id === 'backlog' || column.id === 'done',
  });
}

let playing = false;
async function play(): Promise<void> {
  if (playing) return;
  playing = true;
  playButton.setAttribute('aria-pressed', 'true');
  controller.destroy();
  controller = createController();
  for (let i = 0; i < script(locale).length; i++) {
    await new Promise((r) => setTimeout(r, script(locale)[i]![0]));
    // Read after the wait, so a language switch during the demo shows in the next step.
    const [, step] = script(locale)[i]!;
    const event = { ...step, sequence: ++sequence } as BoardEvent;
    if (event.type === 'work.state') {
      if (event.working) working.set(event.agent.id, event.agent);
      else working.delete(event.agent.id);
      renderPresenceStrip();
    }
    void controller.apply(event);
  }
  playing = false;
  playButton.setAttribute('aria-pressed', 'false');
}

/** The language button cycles English → Magyar → Deutsch. */
const NEXT_LOCALE: Record<Locale, Locale> = { en: 'hu', hu: 'de', de: 'en' };

/**
 * The page's data-i18n texts (demo catalog), rendered in the demo's own language: unlike the app,
 * the demo switches language live instead of reloading.
 */
const STATIC_TEXTS: Record<string, (locale: Locale) => string> = {
  demo_page_title: (locale) => m.demo_page_title({}, { locale }),
  demo_sidebar: (locale) => m.demo_sidebar({}, { locale }),
  demo_main: (locale) => m.demo_main({}, { locale }),
  demo_board: (locale) => m.demo_board({}, { locale }),
  demo_team: (locale) => m.demo_team({}, { locale }),
  demo_kb: (locale) => m.demo_kb({}, { locale }),
  demo_settings: (locale) => m.demo_settings({}, { locale }),
  demo_skills: (locale) => m.demo_skills({}, { locale }),
  demo_providers: (locale) => m.demo_providers({}, { locale }),
  demo_search: (locale) => m.demo_search({}, { locale }),
  demo_search_placeholder: (locale) => m.demo_search_placeholder({}, { locale }),
  demo_presence: (locale) => m.demo_presence({}, { locale }),
  demo_play: (locale) => m.demo_play({}, { locale }),
  demo_reduced: (locale) => m.demo_reduced({}, { locale }),
  demo_new_item: (locale) => m.demo_new_item({}, { locale }),
};
const STATIC_ATTRIBUTES = ['aria-label', 'placeholder'] as const;

function applyStaticTexts(): void {
  const text = (key: string | null | undefined) => (key ? STATIC_TEXTS[key]?.(locale) : undefined);
  document.documentElement.lang = locale;
  document.querySelectorAll<HTMLElement>('[data-i18n]').forEach((el) => {
    el.textContent = text(el.dataset.i18n) ?? el.textContent;
  });
  for (const attribute of STATIC_ATTRIBUTES) {
    document.querySelectorAll<HTMLElement>(`[data-i18n-${attribute}]`).forEach((el) => {
      const value = text(el.getAttribute(`data-i18n-${attribute}`));
      if (value !== undefined) el.setAttribute(attribute, value);
    });
  }
  langButton.textContent = NEXT_LOCALE[locale].toUpperCase();
}

playButton.addEventListener('click', () => void play());
reducedToggle.addEventListener('change', () => {
  forceReducedMotion = reducedToggle.checked;
  controller.syncMotionClass();
});
langButton.addEventListener('click', () => {
  locale = NEXT_LOCALE[locale];
  messages = locales[locale];
  switcher.update({ messages });
  if (!playing) {
    controller.destroy();
    controller = createController();
  } else {
    controller.setMessages(messages, columns(messages));
  }
  applyStaticTexts();
});
applyStaticTexts();

if (new URLSearchParams(location.search).has('autoplay')) void play();
