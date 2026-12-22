import { cortexEntity, gooeyFilter } from './cortexEntity';
import { MediaConnectionCard, isMediaProvider, type MediaProvider } from './mediaConnections';
import { LiveVoiceDialog } from './liveVoice';
import { hasLiveVoiceProvider } from './newAction';
import { specialistRole } from '../src/specialistLabels';
/**
 * Agent Hub page — ported from ContentTrail's ai-chat page ("Ügynökközpont",
 * resources/views/ads/ai-chat/index.blade.php and its Alpine `aiChat()` component).
 *
 * Kept from ContentTrail: the Cortex blob (it speeds up while you type and while a reply is
 * written), the selected agent's portrait with the fanned team, the greeting, suggestion pills
 * and agent heads, an agent's action cards, the history sidebar with search and delete, the
 * conic composer with the agent and skill drop-ups, copy, read-aloud with its autoplay toggle,
 * retry and quick replies. ContentTrail's
 * MCP tool cards become work item proposals: a reply may propose work items, and one click puts
 * one on the board. Replies arrive as runtime events (chat.message_completed, chat.activity).
 */
import { getLocale, m } from '@orqestria/i18n';
import { documentHref } from './appLinks';
import { Marked } from 'marked';
import {
  ApiError,
  type Attachment,
  type BoardDecisionAction,
  type BoardDecisionItem,
  type BrowserLoginRequest,
  type ChatConversation,
  type ChatMessage,
  type ChatNextStep,
  type ChatTask,
  type LaunchTargetRef,
  type Autonomy,
  type WorkMode,
  type ProjectLeadView,
  type HubIdea,
  type HubSuggestionsInfo,
  type NoteScreen,
  type OrqestriaClient,
  type CortexStatus,
  type ModelOption,
  type ProviderModels,
  type ServerAgent,
  type ServerEvent,
  type SkillInfo,
  type WorkItemProposal,
} from '../src/client/api';
import { renderChatLoginBox } from './browserWait';
import { h, icon, initial, normalizeText } from '../src/dom';
import { elapsedText } from '../src/runSteps';
import { isPublishRoute, isRepositoryProjectRoute } from '../src/markdown';
import { relativeTime } from './dashboard';
import { renderAgentProposal } from './hubAgentProposal';
import { renderLaunchRecipeProposal } from './hubLaunchProposal';
import { renderRoadmapIdeas } from './hubRoadmapIdeas';
import { renderWorkflowProposal } from './hubWorkflowProposal';
import { renderSettingsProposal } from './hubSettingsProposal';
import { renderLearnProposal } from './hubLearnProposal';
import { revealSkill } from './skills';
import { agentModelButtonLabel, createModelPicker, effortLabel, modelDecisionText, modelSelectionLabel, modelText } from './modelPicker';
import { ComposerAttachments, renderMessageFiles } from './hubAttachments';
import { renderHandoff } from './hubHandoff';
import { openHubSettings } from './hubSettings';
import { cliSignIns, isSetupProvider } from './cliSignIn';
import { renderSignInCard, replyFailureText } from './hubSignIn';
import { claimReading, ReadAloud, speechText } from './readAloud';
import { ReplyTyping } from './replyTyping';
import { blockParts, defaultRecoveryChoices, markedAnswer } from './runText';
import { unblockReasonText } from './hubTaskText';
import { AiGuide, guideTargets, stripReplyControlTags } from './aiGuide';
import { renderBoardDecisionCard } from './hub/boardDecisionCards';
import {
  engineStateText,
  failureText,
  formatAskOption,
  inProgress,
  nameList,
  ownerDecision,
  noteText,
  PROVIDER_LABEL,
  questionText,
  replyError,
  roundDraftId,
  roundsOf,
  taskError,
  waitingText,
  waitsOnPerson,
  type RoundParts,
} from './hub/noteFormatters';
import { CORTEX, findAgentReferences, mentionQuery } from './hub/mentions';
import { ideaCard, ideaSkeleton } from './hub/ideaCards';
import { NoteGroups, openNoteGroupOf } from './hub/noteGroups';
import { responsibilityTable } from './hub/responsibilities';

export { failureText, noteText, questionText, taskError };

/** The coordinator's name: the same in every language. */
type Provider = 'claude-code' | 'codex' | 'antigravity';
/** Cortex's order for "Auto": the first CLI that can run. */
const CORTEX_ORDER: Provider[] = ['claude-code', 'codex', 'antigravity'];
const CORTEX_MODEL_KEY = 'orqestria.hub.cortexModel';
const IDEAS_SHOWN = 4;

/** The CLI and model Cortex runs on; null is Auto (the first available CLI, its default model). */
export interface CortexModel {
  provider: Provider;
  /** A version from the CLI's list (ModelOption.id); null: the CLI's default model. */
  model: string | null;
  /** One of the version's effort levels; null: its default level, or the CLI's own choice. */
  effort: string | null;
}

/** A slider step: a level, or null for "the CLI picks". */
function stepLabel(step: string | null): string {
  return step ? effortLabel(step) : m.hub_effort_auto();
}

interface Prompt {
  label: string;
  icon: string;
  prompt: string;
  /** Put the text in the composer instead of sending it, so the person can finish it. */
  draft?: boolean;
}

/** The suggestion pills; the prompt is sent in the person's language, as if they had typed it. */
function cortexPrompts(): Prompt[] {
  return [
    { label: m.hub_prompt_understand_label(), icon: 'bx-compass', prompt: m.hub_prompt_understand_text() },
    { label: m.hub_prompt_board_label(), icon: 'bx-columns', prompt: m.hub_prompt_board_text() },
    { label: m.hub_prompt_risks_label(), icon: 'bx-shield-quarter', prompt: m.hub_prompt_risks_text() },
    { label: m.hub_prompt_feature_label(), icon: 'bx-bulb', prompt: m.hub_prompt_feature_text(), draft: true },
    { label: m.hub_prompt_architecture_label(), icon: 'bx-sitemap', prompt: m.hub_prompt_architecture_text() },
  ];
}

function morePrompts(): Prompt[] {
  return [
    { label: m.hub_prompt_changes_label(), icon: 'bx-git-commit', prompt: m.hub_prompt_changes_text() },
    { label: m.hub_prompt_tests_label(), icon: 'bx-check-shield', prompt: m.hub_prompt_tests_text() },
    { label: m.hub_prompt_dead_code_label(), icon: 'bx-trash-alt', prompt: m.hub_prompt_dead_code_text() },
    { label: m.hub_prompt_readme_label(), icon: 'bx-book-open', prompt: m.hub_prompt_readme_text() },
    { label: m.hub_prompt_refactors_label(), icon: 'bx-git-merge', prompt: m.hub_prompt_refactors_text() },
    { label: m.hub_prompt_who_label(), icon: 'bx-group', prompt: m.hub_prompt_who_text() },
  ];
}

/** The controls of the start screen's header that keep the focus when the cards are drawn again. */
const KEEP_FOCUS = ['hub-ideas__refresh', 'hub-ideas__retry'];

/** Hub-only events: shared work-item events must also continue to the board and other views. */
export const isHubEvent = (type: string): boolean => type.startsWith('chat.') || type.startsWith('browser.') || type === 'media.connection_requested' || type === 'images.generated' || type === 'documents.delivered' || type === 'documents.attached' || type === 'hub.suggestions_ready'; // i18n-ignore: event types

/** Deliver to the hub; true means the shell can stop routing this hub-only event. */
export function forwardHubEvent(hub: Pick<AgentHub, 'onEvent'>, event: ServerEvent): boolean {
  hub.onEvent(event);
  return isHubEvent(event.type);
}

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Model output as markdown: raw HTML stays text, links open outside and only with safe schemes. */
const chatMarked = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    html({ text }) {
      return escapeHtml(text);
    },
    link({ href, title, tokens }) {
      const text = this.parser.parseInline(tokens);
      if (isPublishRoute(href) || isRepositoryProjectRoute(href)) return `<a href="${escapeHtml(href)}">${text}</a>`;
      // This action only opens a modal. Every external effect still needs its own user click.
      if (href === '#/git/connect') return `<a href="#/git/connect">${text}</a>`;
      if (!/^(https?:|mailto:)/i.test(href)) return text;
      return `<a href="${escapeHtml(href)}"${title ? ` title="${escapeHtml(title)}"` : ''} target="_blank" rel="noopener noreferrer">${text}</a>`;
    },
    image({ text }) {
      return escapeHtml(text);
    },
  },
});

/** One cursor for the page; Cortex carries the Orqestria mark. */
const aiGuide = new AiGuide({ fallbackAvatar: '/brand/orqestria-mark.png' });

export function renderChatMarkdown(markdown: string): string {
  // A reply's UI guide tags ([>#nav-git]) move the cursor; they are not text (aiGuide.ts).
  return chatMarked.parse(stripReplyControlTags(markdown), { async: false }) as string;
}

/**
 * Quick replies, as in ContentTrail's extractOptions: a reply that ends with a question or a
 * colon followed by 2–3 short list items offers those items as one-click answers. A longer list is
 * not a choice to click (the Hub's replies give 2 or 3 options, chatFrame.ts). `question`: the list
 * follows a question, so its first item is the one the reply recommends. `lead` is that question
 * (or the line before the colon) for the card's head, `body` the reply without the two.
 */
export interface QuestionChoiceItem {
  lead: string;
  options: string[];
  question: boolean;
}

export function extractOptions(content: string): { options: string[]; question: boolean; lead: string; body: string; questions?: QuestionChoiceItem[] } {
  const lines = content.trimEnd().split('\n');
  const questions: QuestionChoiceItem[] = [];
  let cursor = lines.length - 1;
  let bodyEnd = lines.length;
  while (cursor >= 0) {
    let i = cursor;
    while (i >= 0 && !lines[i]!.trim()) i--;
    if (i < 0) break;
    const options: string[] = [];
    for (; i >= 0; i--) {
      const line = lines[i]!;
      if (options.length >= 2 && /[?:]\s*$/.test(line.replace(/\*\*|__/g, '').trim())) break;
      const m = /^\s*(?:[A-Ea-e][).]|\d{1,2}[.)]|[-*•])\s+(.+?)\s*$/.exec(line);
      if (!m) break;
      options.unshift(m[1]!.replace(/\*\*/g, '').trim());
    }
    while (i >= 0 && !lines[i]!.trim()) i--;
    // A question in bold ("**Which one?**") is still a question.
    const rawLead = i >= 0 ? lines[i]!.trim().replace(/\*\*|__/g, '').trim() : '';
    const lead = rawLead.replace(/^(?:\d{1,2}[.)]|[-*•])\s+/, '').trim();
    if (options.length < 2 || options.length > 3 || !/[?:]$/.test(lead)) break;
    if (!options.every((o) => o.length > 0 && o.length <= 260)) break;
    const question = lead.endsWith('?');
    questions.unshift({
      options,
      question,
      lead: question ? lead : lead.slice(0, -1).trim(),
    });
    bodyEnd = i;
    cursor = i - 1;
  }
  const none = { options: [], question: false, lead: '', body: content };
  if (!questions.length) return none;
  const first = questions[0]!;
  const body = lines.slice(0, bodyEnd).join('\n').trim();
  return {
    options: first.options,
    question: first.question,
    lead: first.lead,
    body,
    ...(questions.length > 1 ? { questions } : {}),
  };
}

export interface AgentHubOptions {
  client: OrqestriaClient;
  openWorkItem: (workItemId: string) => void;
  /** Opens an agent in the team editor (a proposed agent once it is created). */
  openAgent?: (agentId: string) => void;
  /** Opens the "Open project" launch dialog (after saving a proposed launch recipe). */
  openLaunchModal?: (target?: LaunchTargetRef) => void;
  /** Opens "Add a project" from the Hub's empty state, when there is no project yet. */
  addProject?: () => void;
  /** Agents working on a task right now (the topbar presence), shown with a pulse. */
  workingAgentIds: () => Set<string>;
}

type Menu = 'agent' | 'skill' | 'model' | 'autonomy' | 'more' | null;

const AUTONOMY_KEY = 'orqestria.hub.autonomy';
const WORK_MODE_KEY = 'orqestria.hub.workMode';
/** The composer's work mode: how much ceremony a task given in the Hub gets. */
function workModes(): Array<{ value: WorkMode; label: string; icon: string; text: string }> {
  return [
    { value: 'team', label: m.hub_work_mode_team_label(), icon: 'bx-group', text: m.hub_work_mode_team_text() },
    { value: 'quick', label: m.hub_work_mode_quick_label(), icon: 'bx-bolt-circle', text: m.hub_work_mode_quick_text() },
  ];
}
const AUTOPLAY_KEY = 'orqestria.hub.autoplay';
/** The composer's autonomy picker: who decides what needs the person's approval in a task. */
function autonomyLevels(): Array<{ value: Autonomy; label: string; icon: string; text: string }> {
  return [
    { value: 'auto', label: m.hub_autonomy_auto_label(), icon: 'bx-adjust', text: m.hub_autonomy_auto_text() },
    { value: 'autonomous', label: m.hub_autonomy_autonomous_label(), icon: 'bx-rocket', text: m.hub_autonomy_autonomous_text() },
    { value: 'approval', label: m.hub_autonomy_approval_label(), icon: 'bx-user-check', text: m.hub_autonomy_approval_text() },
  ];
}

/** Before its work starts, a task can be cancelled (the server's CANCELLABLE). */
const CANCELLABLE: ReadonlyArray<ChatTask['status']> = ['choosing', 'consulting', 'specifying', 'awaiting_start'];

const TASK_STATUS: Record<ChatTask['status'], () => string> = {
  choosing: m.hub_task_status_choosing, consulting: m.hub_planning_views, specifying: m.hub_task_status_specifying, awaiting_start: m.hub_task_status_awaiting_start,
  created: m.hub_task_on_board, running: m.hub_task_status_running, unblocking: m.hub_task_status_unblocking, awaiting_unblock: m.hub_task_status_awaiting_unblock,
  awaiting_merge: m.hub_task_status_awaiting_merge, merging: m.hub_task_status_merging,
  done: m.hub_task_status_done, failed: m.hub_task_status_failed, cancelled: m.hub_task_status_cancelled,
};
/** Statuses in which the team is working on the task, not waiting for the person. */
const TASK_WORKING: ReadonlySet<ChatTask['status']> = new Set(['consulting', 'specifying', 'running', 'unblocking', 'merging']);

/** A work item type or priority from a proposal, in the person's language; an unknown one as it came. */
const PROPOSAL_WORDS: Record<string, () => string> = {
  epic: m.hub_proposal_type_epic, task: m.hub_proposal_type_task, subtask: m.hub_proposal_type_subtask, bug: m.hub_proposal_type_bug, spike: m.hub_proposal_type_spike,
  low: m.hub_proposal_priority_low, medium: m.hub_proposal_priority_medium, high: m.hub_proposal_priority_high, urgent: m.hub_proposal_priority_urgent,
};
const proposalWord = (value: string) => (Object.hasOwn(PROPOSAL_WORDS, value) ? PROPOSAL_WORDS[value]!() : value);

function loadWorkMode(): WorkMode {
  try {
    return localStorage.getItem(WORK_MODE_KEY) === 'quick' ? 'quick' : 'team';
  } catch {
    return 'team';
  }
}

function loadAutonomy(): Autonomy {
  try {
    const saved = localStorage.getItem(AUTONOMY_KEY);
    return autonomyLevels().some((a) => a.value === saved) ? saved as Autonomy : 'auto';
  } catch {
    return 'auto';
  }
}

/** Auto read-aloud is off until the person turns it on. */
function loadAutoplay(): boolean {
  try {
    return localStorage.getItem(AUTOPLAY_KEY) === '1';
  } catch {
    return false;
  }
}

export class AgentHub {
  readonly el: HTMLElement;
  private readonly o: AgentHubOptions;
  private projectId: string | null = null;
  private projectName = '';
  private agents: ServerAgent[] = [];
  private readonly modelSettingsSaving = new Set<string>();
  private rosterRevision = 0;
  private skills: SkillInfo[] = [];
  private cortex: CortexStatus | null = null;
  /** The CLI probes take a few seconds on first use; the page does not wait for them. */
  private cortexLoaded = false;
  private conversations: ChatConversation[] = [];
  private conversationId: string | null = null;
  private messages: ChatMessage[] = [];
  private boardDecisions: BoardDecisionItem[] = [];
  /** The person paused the project: its waiting work waits for the resume, not for an answer. */
  private boardPaused = false;
  private boardDecisionsTimer: ReturnType<typeof setTimeout> | undefined;
  private boardDecisionsRevision = 0;
  private mediaRevision = 0;
  private mediaRequests = new Map<string, Map<MediaProvider, HTMLElement>>();
  private browserLoginRevision = 0;
  private browserLoginRequests = new Map<string, Map<string, { saved: boolean; el: HTMLElement }>>();

  private setBrowserLoginRequest(conversationId: string, request: BrowserLoginRequest): void {
    if (!this.projectId) return;
    const key = `${this.projectId}:${conversationId}`;
    const cards = this.browserLoginRequests.get(key) ?? new Map<string, { saved: boolean; el: HTMLElement }>();
    const existing = cards.get(request.name);
    if (!existing || existing.saved !== request.saved) {
      cards.set(request.name, { saved: request.saved, el: renderChatLoginBox(request, this.o.client) });
      this.browserLoginRevision++;
    }
    this.browserLoginRequests.set(key, cards);
  }

  private async loadBrowserLoginRequests(conversationId: string): Promise<void> {
    const projectId = this.projectId;
    if (!projectId || typeof this.o.client.browserLoginRequests !== 'function') return;
    try {
      const { requests } = await this.o.client.browserLoginRequests(projectId, conversationId);
      if (projectId !== this.projectId || conversationId !== this.conversationId) return;
      for (const request of requests) if (request.owner.type === 'chat_reply' && request.owner.conversationId === conversationId) this.setBrowserLoginRequest(conversationId, request);
    } catch { /* A transient failure is retried with the next conversation refresh. */ }
  }

  private addMediaRequest(conversationId: string, provider: MediaProvider): void {
    if (!this.projectId) return;
    const key = `${this.projectId}:${conversationId}`;
    const cards = this.mediaRequests.get(key) ?? new Map<MediaProvider, HTMLElement>();
    if (!cards.has(provider)) {
      cards.set(provider, MediaConnectionCard(this.o.client, this.projectId, provider));
      this.mediaRevision++;
    }
    this.mediaRequests.set(key, cards);
  }

  private async loadMediaRequests(conversationId: string): Promise<void> {
    const projectId = this.projectId;
    if (!projectId || typeof this.o.client.mediaConnectionRequests !== 'function') return;
    try {
      const { requests } = await this.o.client.mediaConnectionRequests(projectId, conversationId);
      if (projectId !== this.projectId || conversationId !== this.conversationId) return;
      for (const request of requests) if (request.owner.type === 'conversation' && request.owner.id === conversationId && isMediaProvider(request.provider)) this.addMediaRequest(conversationId, request.provider);
    } catch { /* A transient failure is retried with the next conversation refresh. */ }
  }
  /** The conversation's tasks; the latest one not closed is pinned at the top. */
  private tasks: ChatTask[] = [];
  private nextStep: ChatNextStep | null = null;
  private planningNextSteps = new Set<string>();
  private readonly expandedTasks = new Set<string>();
  private readonly expandedNotes = new Set<string>();
  private readonly noteGroups = new NoteGroups();
  private readonly expandedUserMessages = new Set<string>();
  private readonly uncheckedRoadmapProposals = new Map<string, Set<string>>();
  /** Answered consult rounds the person opened, by their draft's id; folded by default, for the session. */
  private readonly openRounds = new Set<string>();
  private autonomy: Autonomy = loadAutonomy();
  private workMode: WorkMode = loadWorkMode();
  private agentId: string | null = null;
  private defaultLeadId: string | null = null;
  private skillId: string | null = null;
  /** Each agent's actual prepared ideas for the start screen, in this project. */
  private readonly ideas = new Map<string, HubSuggestionsInfo>();
  /** Successful sends must not reappear in a late read, even if marking them used fails. */
  private readonly usedIdeas = new Set<string>();
  private readonly loadingIdeas = new Set<string>();
  /** Request errors are separate from a completed generation that the server reports as failed. */
  private readonly ideasRequestErrors = new Map<string, 'load' | 'refresh'>();
  /** Agents whose "New ideas" is on its way: their current cards stay until the runtime says the batch is over. */
  private readonly refreshing = new Set<string>();
  /** The latest ask for each agent's ideas, so an older answer arriving late is dropped. */
  private readonly ideasAsk = new Map<string, number>();
  /** The start screen's cards, so they can be drawn again without the portrait and greeting above them. */
  private discovery: HTMLElement | null = null;
  /** Each reply's steps as its CLI reported them (live `chat.activity` lines), kept for the open conversation. */
  private readonly trails = new Map<string, string[]>();
  /** The step lists the person opened (`id:live` while a reply works, `id:done` after: a finished reply starts closed). */
  private readonly openTrails = new Set<string>();
  /** Ticks the working time of the replies in progress; stops itself when none is on screen. */
  private trailClock: ReturnType<typeof setInterval> | undefined;
  /** What the chat has already shown (message ids, `id:proposals`): only what is new pops in when the chat is drawn again. */
  private readonly shown = new Set<string>();
  /** A reply that finishes while the chat is open types in; one waiting behind it makes it hurry. */
  private readonly typer = new ReplyTyping({
    onDone: () => {
      const nearBottom = this.isNearBottom();
      this.renderContent();
      if (nearBottom) this.scrollToBottom(false);
    },
    follow: (apply) => {
      const nearBottom = this.isNearBottom();
      apply();
      if (nearBottom) this.main.scrollTop = this.main.scrollHeight;
    },
  });
  /** The system voice reading replies aloud; autoplay reads each reply that finishes. */
  private readonly voice = new ReadAloud({
    onChange: () => {
      this.renderSpeakState();
      this.renderAutoplay();
    },
  });
  private autoplay = loadAutoplay();
  private readonly autoplayButton: HTMLButtonElement | null = null;
  private historyOpen = false;
  private historySearch = '';
  private skillSearch = '';
  private menu: Menu = null;
  /** The open completion popup: trigger position, query and highlighted result. */
  private mention: { start: number; query: string; active: number; trigger: '@' | '/' } | null = null;
  private readonly mentionBox: HTMLElement;
  private cortexModel: CortexModel | null = loadCortexModel();
  /** Each CLI's own model list, loaded when the model drop-up first opens. */
  private readonly models = new Map<Provider, ProviderModels | 'loading' | 'failed'>();
  private sending = false;
  /** The visible draft's scope stays stable across asynchronous project/conversation changes. */
  private composerDraftKey: string | null = null;
  private confirmDelete: string | null = null;
  /** What the topbar search or launch dialog asked to open; taken by the next show(). */
  private requested: { conversationId: string; messageId?: string } | { agentId: string } | { prompt: string } | { conversations: true } | { fresh: true } | null = null;
  private visible = false;
  private reloadTimer: ReturnType<typeof setTimeout> | undefined;
  private listTimer: ReturnType<typeof setTimeout> | undefined;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private toastTimer: ReturnType<typeof setTimeout> | undefined;
  // Blob physics (ContentTrail's rAF loop): typing adds energy that decays; a reply keeps it awake.
  private typingTarget = 0;
  private typing = 0;
  private activeState = 0;
  private raf = 0;

  private readonly main: HTMLElement;
  private readonly content: HTMLElement;
  private readonly historyList: HTMLElement;
  private readonly historySearchInput: HTMLInputElement;
  private readonly form: HTMLFormElement;
  private readonly input: HTMLTextAreaElement;
  private readonly toolbarLeft: HTMLElement;
  private liveDialog: LiveVoiceDialog | null = null;
  private voiceContext = 0;
  private liveAvailable = false;
  private readonly askPages = new Map<string, number>();
  private readonly askAnswers = new Map<string, Map<number, string>>();
  private taskPage = 0;
  private consultingAskMessageId: string | null = null;
  private readonly liveButton: HTMLButtonElement;
  private liveAvailabilityRevision = 0;
  private liveAvailabilityTimer?: ReturnType<typeof setTimeout>;
  private readonly liveAvailabilityFocus = () => { void this.refreshLiveAvailability(); };
  private noteMeasurements = new Map<Element, () => void>();
  private noteResize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(entries => {
    for (const entry of entries) this.noteMeasurements.get(entry.target)?.();
  });
  private readonly queueList = h('div', { class: 'hub-queue', hidden: true, 'aria-label': m.hub_queue_label(), 'aria-live': 'polite' });
  private draggingQueueId: string | null = null;
  private readonly sendButton: HTMLButtonElement;
  private readonly scrollButton: HTMLButtonElement;
  /** ContentTrail's paperclip and drop overlay; the files wait as thumbnails above the text. */
  private readonly files: ComposerAttachments;

  constructor(options: AgentHubOptions) {
    this.o = options;
    this.files = new ComposerAttachments({
      client: options.client,
      projectId: () => this.projectId,
      onChange: () => {
        this.renderSendState();
        // The text's top padding follows the thumbnails above it.
        this.autoGrow();
      },
      toast: (text) => this.toast(text),
    });
    this.main = h('main', { class: 'hub-main' });
    this.content = h('div', { class: 'hub-content' });
    this.main.appendChild(this.content);
    this.main.addEventListener('scroll', () => this.updateScrollButton(), { passive: true });

    // History sidebar
    this.historySearchInput = h('input', { type: 'search', placeholder: m.hub_history_search_placeholder(), 'aria-label': m.hub_history_search_label() });
    this.historySearchInput.addEventListener('input', () => {
      this.historySearch = this.historySearchInput.value;
      this.renderHistory();
    });
    this.historyList = h('div', { class: 'hub-history__list' });
    const newChat = h('button', { type: 'button', class: 'hub-history__new' }, icon('bx-plus'), m.hub_history_new_chat());
    newChat.addEventListener('click', () => this.newChat());
    const close = h('button', { type: 'button', class: 'hub-history__close', 'aria-label': m.hub_history_close() }, icon('bx-x'));
    close.addEventListener('click', () => this.setHistory(false));
    const overlay = h('div', { class: 'hub-history__overlay' });
    overlay.addEventListener('click', () => this.setHistory(false));
    const history = h('aside', { class: 'hub-history', 'aria-label': m.hub_history_title() },
      h('div', { class: 'hub-history__header' },
        h('h2', { class: 'hub-history__title' }, icon('bx-chat'), m.hub_history_title()),
        h('div', { class: 'hub-history__actions' }, newChat, close)),
      h('label', { class: 'hub-history__search' }, icon('bx-search'), this.historySearchInput),
      this.historyList);

    // Floating buttons
    const floatNew = h('button', { type: 'button', class: 'hub-float__btn hub-float__btn--new', title: m.hub_history_new_chat(), 'aria-label': m.hub_history_new_chat() }, icon('bx-plus'));
    floatNew.addEventListener('click', () => this.newChat());
    const floatHistory = h('button', { type: 'button', class: 'hub-float__btn', title: m.hub_history_title(), 'aria-label': m.hub_history_title() }, icon('bx-history'));
    floatHistory.addEventListener('click', () => this.setHistory(true));
    const openSettings = () => {
      if (this.projectId) openHubSettings(this.o.client, this.projectId, () => this.toast(m.hub_settings_saved(), true));
    };
    // The task settings again under the conversations, besides the gear next to the send button.
    const floatSettings = h('button', { type: 'button', class: 'hub-float__btn', title: m.hub_settings_title(), 'aria-label': m.hub_settings_title() }, icon('bx-cog'));
    floatSettings.addEventListener('click', openSettings);
    // ContentTrail's autoplay toggle, right under the conversations: reads each finished reply aloud.
    if (this.voice.supported) {
      this.autoplayButton = h('button', { type: 'button', class: 'hub-float__btn hub-float__btn--autoplay' });
      this.autoplayButton.addEventListener('click', () => this.toggleAutoplay());
      this.renderAutoplay();
    }

    // Composer
    this.input = h('textarea', { class: 'hub-input__text', rows: 1, 'aria-label': m.hub_composer_message() });
    this.mentionBox = h('div', { class: 'hub-mention', role: 'listbox', 'aria-label': m.hub_composer_pick_agent(), hidden: true });
    this.input.addEventListener('input', () => {
      this.saveDraft();
      this.autoGrow();
      this.typingTarget = Math.min(2, this.typingTarget + 0.8);
      this.kick();
      this.renderSendState();
      this.updateMention();
    });
    this.input.addEventListener('click', () => this.updateMention());
    this.input.addEventListener('paste', (event) => this.files.handlePaste(event));
    this.input.addEventListener('keydown', (event) => {
      if (this.mention && this.handleMentionKey(event)) return;
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        void this.send();
      }
    });
    this.input.addEventListener('focus', () => this.form.classList.add('is-focused'));
    this.input.addEventListener('blur', () => {
      this.form.classList.remove('is-focused');
      // Late enough for a click on the popup to land first.
      setTimeout(() => this.closeMention(), 150);
    });
    this.toolbarLeft = h('div', { class: 'hub-input__left' });
    const historyButton = h('button', { type: 'button', class: 'hub-icon-btn hub-composer-desktop', title: m.hub_history_title(), 'aria-label': m.hub_history_title() }, icon('bx-history'));
    // The task settings, next to the send button.
    const settingsButton = h('button', { type: 'button', class: 'hub-icon-btn hub-composer-desktop', title: m.hub_settings_title(), 'aria-label': m.hub_settings_title() }, icon('bx-cog'));
    settingsButton.addEventListener('click', openSettings);
    historyButton.addEventListener('click', () => this.setHistory(true));
    this.liveButton = h('button', { type: 'button', class: 'hub-icon-btn', hidden: true, title: m.live_poc_connect_required(), 'aria-label': m.live_poc_connect_required(), 'aria-disabled': 'true', 'data-voice-open': '' }, icon('bx-microphone'));
    this.liveButton.addEventListener('click', () => this.startLiveVoice());
    this.sendButton = h('button', { type: 'submit', class: 'hub-send', 'aria-label': m.hub_composer_send() }, icon('bx-up-arrow-alt'));
    this.form = h('form', { class: 'hub-input' },
      this.files.overlay,
      this.files.strip,
      this.input,
      h('div', { class: 'hub-input__toolbar' }, this.toolbarLeft, h('div', { class: 'hub-input__right' }, this.files.button, this.files.input, historyButton, this.liveButton, settingsButton, this.sendButton)));
    this.form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (this.busy() && !this.input.value.trim() && !this.files.count()) void this.stop();
      else void this.send();
    });
    this.scrollButton = h('button', { type: 'button', class: 'hub-scroll-bottom', 'aria-label': m.hub_composer_scroll_latest(), hidden: true }, icon('bx-chevron-down'));
    this.scrollButton.addEventListener('click', () => this.scrollToBottom(true));

    this.el = h('div', { class: 'hub' },
      gooeyFilter(),
      h('div', { class: 'hub-ambient', 'aria-hidden': 'true' }, h('div', { class: 'hub-ambient__blob hub-ambient__blob--1' }), h('div', { class: 'hub-ambient__blob hub-ambient__blob--2' })),
      h('div', { class: 'hub-float' }, floatNew, floatHistory, this.autoplayButton, floatSettings),
      this.main,
      h('div', { class: 'hub-dock' }, h('div', { class: 'hub-dock__inner' }, this.scrollButton, this.mentionBox, this.queueList, this.form)),
      overlay,
      history);
    // Files dragged anywhere over the chat, as over ContentTrail's chat container.
    this.files.attachTo(this.el, () => Boolean(this.projectId) && !this.form.hidden);

    document.addEventListener('mousedown', (event) => {
      if (this.menu && !(event.target as Element).closest?.('.hub-tool, .hub-more')) this.setMenu(null);
    });
    // The question card's number keys, while no field or menu takes the key.
    document.addEventListener('keydown', (event) => {
      if (!this.visible || !this.el.isConnected || this.menu || event.metaKey || event.ctrlKey || event.altKey || !/^[1-9]$/.test(event.key)) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest?.('input, textarea, select, [contenteditable=""], [contenteditable="true"]')) return; // i18n-ignore: a selector
      const card = this.el.querySelector('.hub-ask');
      if (!card) return;
      const row = card.querySelector<HTMLButtonElement>(`[data-ask-key="${event.key}"]`); // i18n-ignore: a selector
      if (row) row.click();
      else if (Number(event.key) === card.querySelectorAll('.hub-ask__option').length + 1) card.querySelector<HTMLInputElement>('.hub-ask__input')?.focus();
      else return;
      event.preventDefault();
    });
    this.el.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      if (this.menu) this.setMenu(null);
      else if (this.historyOpen) this.setHistory(false);
    });
  }

  // ------------------------------------------------------------------ lifecycle

  async show(projectId: string | null, projectName: string): Promise<void> {
    this.visible = true;
    ++this.rosterRevision;
    const switched = projectId !== this.projectId;
    if (switched) this.liveDialog?.close();
    this.liveButton.hidden = true;
    window.addEventListener('focus', this.liveAvailabilityFocus);
    void this.refreshLiveAvailability();
    // Files waiting in the composer belong to the project they were uploaded to.
    if (switched) this.files.clear();
    this.projectId = projectId;
    this.projectName = projectName;
    if (!projectId) {
      const add = this.o.addProject ? h('button', { type: 'button', class: 'cai-button cai-button--dark' }, icon('bx-folder-plus'), m.shell_register_project()) : null;
      add?.addEventListener('click', () => this.o.addProject?.());
      this.content.replaceChildren(h('div', { class: 'hub-empty' }, h('h2', {}, m.hub_empty_no_project_title()), h('p', {}, m.hub_empty_no_project_text()), add));
      this.form.hidden = true;
      return;
    }
    this.form.hidden = false;
    const cortex = this.o.client.cortex().catch(() => null);
    let agents: ServerAgent[];
    let skills: SkillInfo[];
    let conversations: ChatConversation[];
    let lead: ProjectLeadView | null;
    try {
      [agents, skills, conversations, lead] = await Promise.all([
        this.readAgents(projectId),
        this.o.client.skills(projectId).catch(() => [] as SkillInfo[]),
        this.o.client.chats(projectId),
        this.o.client.projectLead?.(projectId).catch(() => null) ?? Promise.resolve(null),
      ]);
    } catch (error) {
      // Seen as a switch next time, so a retry loads the saved conversation again.
      this.projectId = null;
      this.renderLoadError(error, projectId, projectName);
      return;
    }
    if (projectId !== this.projectId) return;
    const previousDefaultLeadId = this.defaultLeadId;
    this.defaultLeadId = lead?.configured && lead.available ? lead.policy.agentId : null;
    if (!switched && !this.conversationId && this.agentId === previousDefaultLeadId) this.agentId = this.defaultLeadId;
    if (lead?.configured) {
      this.autonomy = lead.available && lead.policy.agentId ? lead.policy.autonomy : 'approval';
      try {
        const saved = localStorage.getItem(`${AUTONOMY_KEY}.${projectId}`) ?? localStorage.getItem(AUTONOMY_KEY);
        const levels: Record<Autonomy, number> = { approval: 0, auto: 1, autonomous: 2 };
        if (saved && Object.hasOwn(levels, saved) && levels[saved as Autonomy] < levels[this.autonomy]) this.autonomy = saved as Autonomy;
      } catch { /* Browser storage may be unavailable. */ }
    } else if (switched) this.autonomy = loadAutonomy();
    this.agents = agents;
    this.skills = skills;
    this.conversations = conversations;
    // The saved Cortex model shows by its version name, so its CLI's list is read up front.
    if (this.cortexModel && !this.models.has(this.cortexModel.provider)) void this.loadModels(this.cortexModel.provider);
    void cortex.then((status) => {
      if (projectId !== this.projectId) return;
      this.cortex = status;
      this.cortexLoaded = true;
      if (!this.messages.length) this.renderContent();
      this.renderToolbar();
    });
    const requested = this.requested;
    this.requested = null;
    // A batch still running is told by the runtime now, not by a spinner from before the page was left.
    this.refreshing.clear();
    if (switched) {
      this.trails.clear();
      this.openTrails.clear();
      this.messages = [];
      this.conversationId = null;
      this.agentId = this.defaultLeadId;
      this.skillId = null;
      this.ideas.clear();
      this.usedIdeas.clear();
      this.loadingIdeas.clear();
      this.ideasRequestErrors.clear();
    }
    // A link names one past the history's 200 too; only one that was deleted (a work item keeps its quotes) says so.
    let gone = false;
    let open = Boolean(requested && 'conversationId' in requested);
    if (requested && 'conversationId' in requested && !conversations.some((c) => c.id === requested.conversationId)) {
      try {
        open = (await this.o.client.chat(requested.conversationId)).conversation.projectId === projectId;
      } catch (error) {
        open = false;
        gone = error instanceof ApiError && error.status === 404;
      }
    }
    if (requested && 'conversationId' in requested && open) {
      await this.load(requested.conversationId);
      this.setHistory(false);
    } else if (requested && 'agentId' in requested) {
      this.startChat(this.agent(requested.agentId)?.active ? requested.agentId : null);
    } else if (requested && ('prompt' in requested || 'fresh' in requested)) {
      this.startChat(this.defaultLeadId);
    } else if (requested && 'conversations' in requested) {
      if (this.conversationId) await this.reload();
    } else if (switched) {
      const saved = this.savedConversation();
      if (saved && conversations.some((c) => c.id === saved)) await this.load(saved);
    } else if (this.conversationId) {
      await this.reload();
    }
    await this.loadBoardDecisions();
    this.restoreDraft();
    this.renderAll();
    if (requested && 'conversations' in requested) this.setHistory(true);
    if (this.agentId && !this.messages.length) void this.loadIdeas(this.agentId);
    if (requested && 'prompt' in requested) {
      await this.send(requested.prompt);
      return;
    }
    if (gone) this.toast(m.hub_conversation_gone());
    // A conversation opens at its latest message, as one picked from the history does, or at the message a link names.
    const focus = requested && 'messageId' in requested ? requested.messageId : undefined;
    if (focus && this.messages.some((x) => x.id === focus)) this.focusMessage(focus);
    else if (this.messages.length) this.scrollToBottom(false);
    else this.input.focus({ preventScroll: true });
  }

  /** Scrolls the chat to a message and lights it up for a moment. */
  private focusMessage(messageId: string): void {
    // A draft or view folded under its round's answer is opened first, so the link finds it.
    const target = this.messages.find((x) => x.id === messageId);
    const draftId = target && target.round?.step !== 'final' ? roundDraftId(target) : null;
    if (draftId && !this.openRounds.has(draftId)) {
      this.openRounds.add(draftId);
      this.renderContent();
    }
    const el = this.content.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(messageId)}"]`);
    if (!el) return;
    openNoteGroupOf(el);
    // From its start (a long reply would show only its middle), at once, as a conversation opens at its end.
    el.scrollIntoView({ block: 'start' });
    el.classList.remove('is-focused');
    void el.offsetWidth;
    el.classList.add('is-focused');
    setTimeout(() => el.classList.remove('is-focused'), 2600);
  }

  /** The work items each message went into: the cards on the board that chose it. */
  private usedIn(): Map<string, Array<{ workItemId: string; title: string }>> {
    const used = new Map<string, Array<{ workItemId: string; title: string }>>();
    for (const x of this.messages) {
      for (const p of x.proposals) {
        if (!p.workItemId || !p.context) continue;
        for (const c of p.context) {
          const list = used.get(c.messageId) ?? [];
          if (!list.some((u) => u.workItemId === p.workItemId)) list.push({ workItemId: p.workItemId, title: p.title });
          used.set(c.messageId, list);
        }
      }
    }
    return used;
  }

  /** The marks under a message a card took onto the board: one per work item, opening it. */
  private renderUsed(used: Array<{ workItemId: string; title: string }> | undefined): HTMLElement | null {
    if (!used?.length) return null;
    return h('div', { class: 'hub-msg__used' }, ...used.map((u) => {
      const chip = h('button', { type: 'button', class: 'hub-msg__used-chip', title: m.hub_msg_open_work_item() }, icon('bx-link-alt'), m.hub_msg_in_work_item({ title: u.title }));
      chip.addEventListener('click', () => this.o.openWorkItem(u.workItemId));
      return chip;
    }));
  }

  /** A blank page says nothing: say why the hub could not load, and offer to try again. */
  private renderLoadError(error: unknown, projectId: string, projectName: string): void {
    this.form.hidden = true;
    // An older runtime answers the new UI's chat routes with "No such route".
    const outdated = error instanceof ApiError && error.status === 404 && error.code === 'not_found';
    const retry = h('button', { type: 'button', class: 'hub-retry' }, icon('bx-refresh'), m.hub_empty_try_again());
    retry.addEventListener('click', () => void this.show(projectId, projectName));
    this.content.replaceChildren(h('div', { class: 'hub-empty', role: 'alert' },
      h('h2', {}, outdated ? m.hub_empty_outdated_title() : m.hub_empty_load_failed_title()),
      h('p', {}, outdated
        ? m.hub_empty_outdated_text()
        : error instanceof Error ? error.message : String(error)),
      retry));
  }

  /** The topbar search, or a work item's quote: the next show() opens this conversation of the project, at this message when one is named. */
  openConversation(conversationId: string, messageId?: string): void {
    this.requested = { conversationId, ...(messageId ? { messageId } : {}) };
  }

  /** The topbar search: the next show() starts a new chat with this agent (ContentTrail's ?agent_id=). */
  chatWith(agentId: string): void {
    this.requested = { agentId };
  }

  /** "Fix with agent" in the launch dialog: the next show() starts a new chat and sends this prompt. */
  ask(prompt: string): void {
    this.requested = { prompt };
  }

  /** The sidebar's New chat: the next show() starts an empty conversation with the project's lead. */
  freshChat(): void {
    this.requested = { fresh: true };
  }

  /** A count on the Agent Hub menu item: the next show() opens the conversation list, where they are marked. */
  showConversations(): void {
    this.requested = { conversations: true };
  }

  hide(): void {
    this.saveDraft();
    ++this.liveAvailabilityRevision;
    clearTimeout(this.liveAvailabilityTimer);
    clearTimeout(this.boardDecisionsTimer);
    window.removeEventListener('focus', this.liveAvailabilityFocus);
    this.liveDialog?.close();
    this.visible = false;
    ++this.rosterRevision;
    this.voice.stop();
    this.typer.clear();
    this.setMenu(null);
    this.stopPoll();
  }

  private startLiveVoice(prompt?: string): void {
    if (!this.projectId || this.liveDialog || this.liveButton.getAttribute('aria-disabled') === 'true') return;
    const agent = this.agentId ? this.agents.find(a => a.id === this.agentId)
      : { id: 'cortex', name: CORTEX, role: m.setup_cortex_role(), avatarUrl: '/brand/orqestria-mark.png' };
    if (!agent) return;
    this.voice.stop();
    const projectId = this.projectId;
    const context = ++this.voiceContext;
    this.liveDialog = new LiveVoiceDialog({ client: this.o.client, projectId, agent,
      ...(this.conversationId ? { conversationId: this.conversationId } : {}),
      autonomy: this.autonomy,
      workMode: this.workMode,
      ...(prompt ? { prompt } : {}),
      onConversation: id => {
        if (this.projectId !== projectId || context !== this.voiceContext) return;
        this.conversationId = id; this.saveConversation(); this.refreshListSoon(); this.reloadSoon();
      },
      onClose: () => { this.liveDialog = null; this.reloadSoon(); },
    });
    void this.liveDialog.open();
  }

  private renderConsultButtons(question: string, options: string[], onChatConsult?: () => void): HTMLElement {
    const formattedOptions = options.map((opt, idx) => `${idx + 1}. ${opt}`).join('\n');
    const promptText = () => m.hub_question_consult_prompt({ question, options: formattedOptions });
    const chatLabel = m.hub_question_consult_chat();
    const chatBtn = h('button', {
      type: 'button',
      class: 'hub-consult-btn hub-consult-btn--chat',
      'data-question-consult': 'chat',
      title: chatLabel,
      'aria-label': chatLabel,
    }, icon('bx-message-rounded-dots'));
    chatBtn.addEventListener('click', () => {
      onChatConsult?.();
      void this.send(promptText(), true);
    });
    const voiceLabel = m.hub_question_consult_voice();
    const voiceBtn = h('button', {
      type: 'button',
      class: 'hub-consult-btn hub-consult-btn--voice',
      'data-question-consult': 'voice',
      hidden: this.liveButton.hidden,
      disabled: !this.liveAvailable,
      title: this.liveAvailable ? voiceLabel : m.live_poc_connect_required(),
      'aria-label': this.liveAvailable ? voiceLabel : m.live_poc_connect_required(),
    }, icon('bx-microphone'));
    voiceBtn.addEventListener('click', () => {
      this.startLiveVoice(promptText());
    });
    return h('div', { class: 'hub-consult-actions' }, chatBtn, voiceBtn);
  }

  private setLiveAvailable(available: boolean): void {
    this.liveAvailable = available && !this.liveButton.hidden;
    this.liveButton.setAttribute('aria-disabled', String(!available));
    const label = available ? m.live_poc_open() : m.live_poc_connect_required();
    this.liveButton.title = label;
    this.liveButton.setAttribute('aria-label', label);
    // A question's voice consultation is off, saying why, as the microphone is.
    this.el.querySelectorAll<HTMLButtonElement>('.hub-consult-btn--voice').forEach(button => {
      button.hidden = this.liveButton.hidden;
      button.disabled = !this.liveAvailable;
      const text = this.liveAvailable ? m.hub_question_consult_voice() : m.live_poc_connect_required();
      button.title = text;
      button.setAttribute('aria-label', text);
    });
  }

  /** Desktop menu entry: use the same availability gate and dialog as the microphone button. */
  async openLiveVoice(): Promise<void> {
    const projectId = this.projectId;
    await this.refreshLiveAvailability();
    if (!this.visible || this.projectId !== projectId) return;
    if (this.liveButton.hidden || this.liveButton.getAttribute('aria-disabled') === 'true') {
      this.toast(m.live_poc_connect_required());
      return;
    }
    this.liveButton.click();
  }

  private async refreshLiveAvailability(): Promise<void> {
    clearTimeout(this.liveAvailabilityTimer);
    const revision = ++this.liveAvailabilityRevision;
    this.setLiveAvailable(false);
    if (!this.visible) return;
    const current = () => this.visible && revision === this.liveAvailabilityRevision;
    try {
      const state = await this.o.client.request?.<{ enabled: boolean }>('GET', '/api/live-voice');
      if (!current()) return;
      this.liveButton.hidden = !state?.enabled;
      if (!state?.enabled) return;
      const health = await this.o.client.providerHealth?.();
      if (!current()) return;
      this.setLiveAvailable(hasLiveVoiceProvider(health));
    } catch { if (current()) this.setLiveAvailable(false); }
    finally {
      // The runtime caches CLI probes. Keep an open chat in sync after login/logout too.
      if (current() && !this.liveButton.hidden) this.liveAvailabilityTimer = setTimeout(() => { void this.refreshLiveAvailability(); }, 30000);
    }
  }

  onEvent(event: ServerEvent): void {
    if (event.type === 'hub.suggestions_ready') return this.ideasReady(event);
    if (!this.projectId || event.projectId !== this.projectId) return;
    const p = event.payload;
    if (event.type === 'media.connection_requested') {
      const owner = p.owner as { type?: string; id?: string } | undefined;
      if (owner?.type === 'conversation' && owner.id && isMediaProvider(p.provider)) {
        this.addMediaRequest(owner.id, p.provider);
        if (owner.id === this.conversationId) this.renderContent();
      }
      return;
    }
    if (event.type === 'browser.login_requested') {
      const request = p.request as BrowserLoginRequest | undefined;
      if (request?.owner.type === 'chat_reply' && request.owner.conversationId) {
        this.setBrowserLoginRequest(request.owner.conversationId, request);
        if (request.owner.conversationId === this.conversationId) this.renderContent();
      }
      return;
    }
    if (event.type === 'browser.login_saved') {
      if (this.conversationId) void this.loadBrowserLoginRequests(this.conversationId).then(() => this.renderContent());
      return;
    }
    // A picture made during a reply of the open conversation shows under it, even while the reply is written.
    if (event.type === 'images.generated' || event.type === 'documents.delivered' || event.type === 'documents.attached') {
      if (p.conversationId === this.conversationId) this.reloadSoon();
      return;
    }
    if (
      event.type.startsWith('work_item.') || // i18n-ignore: event prefix
      event.type.startsWith('run.') || // i18n-ignore: event prefix
      event.type.startsWith('approval.') || // i18n-ignore: event prefix
      event.type.startsWith('integration.') // i18n-ignore: event prefix
    ) {
      this.refreshBoardDecisionsSoon();
      return;
    }
    if (!event.type.startsWith('chat.')) return; // i18n-ignore: an event type
    if (event.type === 'chat.activity') {
      if (typeof p.messageId !== 'string' || typeof p.text !== 'string') return;
      // Kept even before the reply is on screen: the first line can beat the send response.
      const steps = this.trails.get(p.messageId) ?? [];
      if (steps.at(-1) !== p.text) this.trails.set(p.messageId, [...steps, p.text]);
      const slot = this.content.querySelector<HTMLElement>(`[data-trail="${CSS.escape(p.messageId)}"]`);
      const shown = this.messages.find((message) => message.id === p.messageId);
      if (slot && shown?.status === 'running') slot.replaceWith(this.renderTrail(shown));
      return;
    }
    this.refreshListSoon();
    if (p.conversationId !== this.conversationId) return;
    if (event.type === 'chat.conversation_deleted') this.newChat();
    else this.reloadSoon();
  }

  // ------------------------------------------------------------------ state

  /** A reply is being written, or waits for a quota. */
  private busy(): boolean {
    return this.messages.some((m) => inProgress(m.status));
  }

  private guide(reply: ChatMessage): void {
    const agent = this.agent(reply.agentId);
    for (const selector of guideTargets(reply.content)) aiGuide.showMeWhere(selector, agent?.name ?? reply.author, agent?.avatarUrl ?? null);
  }

  private agent(id: string | null): ServerAgent | null {
    return id ? this.agents.find((a) => a.id === id) ?? null : null;
  }

  private readAgents(projectId: string): Promise<ServerAgent[]> {
    return this.o.client.projectAgents
      ? this.o.client.projectAgents(projectId).then(list => list.map(agent => ({ ...agent, active: agent.active && agent.activeInProject })))
      : this.o.client.team();
  }

  /** A send can install experts; late reads must not replace another conversation's roster. */
  private async refreshAgents(projectId: string, conversationId: string | null): Promise<boolean> {
    const revision = ++this.rosterRevision;
    try {
      const agents = await this.readAgents(projectId);
      if (!this.visible || projectId !== this.projectId || conversationId !== this.conversationId || revision !== this.rosterRevision) return false;
      const changed = JSON.stringify(agents) !== JSON.stringify(this.agents);
      this.agents = agents;
      return changed;
    } catch {
      // Keep the usable roster; the next send or unknown speaker can retry.
      return false;
    }
  }

  private activeAgents(): ServerAgent[] {
    return this.agents.filter((a) => a.active);
  }

  private storageKey(): string {
    return `orqestria.hub.${this.projectId}`;
  }

  private draftKey(): string | null {
    return this.projectId ? `orqestria.hub.draft.${JSON.stringify([this.projectId, this.conversationId])}` : null;
  }

  private saveDraft(): void {
    if (!this.composerDraftKey) return;
    try {
      if (this.input.value) localStorage.setItem(this.composerDraftKey, this.input.value);
      else localStorage.removeItem(this.composerDraftKey);
    } catch { /* Keep the editable text when browser storage is unavailable. */ }
  }

  private restoreDraft(): void {
    const key = this.draftKey();
    if (key === this.composerDraftKey) return;
    this.saveDraft();
    this.composerDraftKey = key;
    try { this.input.value = key ? localStorage.getItem(key) ?? '' : ''; }
    catch { this.input.value = ''; }
    this.autoGrow();
    this.renderSendState();
  }

  private savedConversation(): string | null {
    try {
      return localStorage.getItem(this.storageKey());
    } catch {
      return null;
    }
  }

  private saveConversation(): void {
    try {
      if (this.conversationId) localStorage.setItem(this.storageKey(), this.conversationId);
      else localStorage.removeItem(this.storageKey());
    } catch {
      // private mode
    }
  }

  private async load(conversationId: string): Promise<void> {
    if (conversationId !== this.conversationId) this.voiceContext++;
    try {
      const { conversation, messages, tasks, nextStep } = await this.o.client.chat(conversationId);
      this.voice.stop();
      this.typer.clear();
      this.shown.clear();
      this.conversationId = conversation.id;
      this.restoreDraft();
      this.messages = messages;
      this.tasks = tasks ?? [];
      this.nextStep = nextStep ?? null;
      const agent = this.agent(conversation.agentId);
      this.agentId = agent?.active ? agent.id : null;
      this.saveConversation();
      this.syncPoll();
      await Promise.all([this.loadMediaRequests(conversation.id), this.loadBrowserLoginRequests(conversation.id)]);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        this.conversationId = null;
        this.messages = [];
        this.saveConversation();
      } else throw error;
    }
  }

  private async reload(): Promise<void> {
    if (!this.conversationId) return;
    const nearBottom = this.isNearBottom();
    const id = this.conversationId;
    const projectId = this.projectId;
    try {
      const mediaRevision = this.mediaRevision;
      const browserLoginRevision = this.browserLoginRevision;
      const { messages, tasks, nextStep } = await this.o.client.chat(id);
      await Promise.all([this.loadMediaRequests(id), this.loadBrowserLoginRequests(id)]);
      if (id !== this.conversationId || projectId !== this.projectId) return;
      const priorAuthors = new Map(this.messages.map(message => [message.id, message.agentId]));
      const rosterChanged = projectId && messages.some(message => message.agentId && !this.agent(message.agentId) && priorAuthors.get(message.id) !== message.agentId)
        ? await this.refreshAgents(projectId, id) : false;
      if (id !== this.conversationId || projectId !== this.projectId) return;
      if (rosterChanged) this.renderToolbar();
      // Replies that finished since the last look type in, in the chat's order (a waiting one too).
      const before = new Map(this.messages.map((m) => [m.id, m.status]));
      const finished = before.size
        ? messages.filter((m) => m.role === 'assistant' && m.kind !== 'note' && m.status === 'done' && m.content && inProgress(before.get(m.id) ?? 'running'))
        : [];
      if (ReplyTyping.enabled()) for (const m of finished) this.typer.add(m.id);
      // Autoplay reads them in the same order, while they type in.
      if (this.autoplay && this.visible && finished.length) void this.autoplayReplies(finished, id);
      // A fresh reply's guide tags send the cursor, with the speaker's portrait, to the element they name.
      if (this.visible) for (const reply of finished) this.guide(reply);
      // The poll while a reply is being written mostly finds nothing new: the chat stays as it is drawn.
      const same = JSON.stringify(messages) === JSON.stringify(this.messages) && JSON.stringify(tasks ?? []) === JSON.stringify(this.tasks) && JSON.stringify(nextStep ?? null) === JSON.stringify(this.nextStep);
      this.messages = messages;
      this.tasks = tasks ?? [];
      this.nextStep = nextStep ?? null;
      if (same && !rosterChanged && mediaRevision === this.mediaRevision && browserLoginRevision === this.browserLoginRevision) {
        this.syncPoll();
        return;
      }
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return this.newChat();
      return;
    }
    this.renderContent();
    this.renderSendState();
    this.syncPoll();
    if (nearBottom) this.scrollToBottom(false);
  }

  private reloadSoon(): void {
    clearTimeout(this.reloadTimer);
    this.reloadTimer = setTimeout(() => void this.reload(), 120);
  }

  private refreshListSoon(): void {
    clearTimeout(this.listTimer);
    this.listTimer = setTimeout(async () => {
      if (!this.projectId) return;
      try {
        this.conversations = await this.o.client.chats(this.projectId);
        this.renderHistory();
      } catch {
        // the next event refreshes it again
      }
    }, 300);
  }

  /** The event stream delivers replies; polling only covers a stream that is reconnecting. */
  private syncPoll(): void {
    if (this.busy() && this.visible) {
      this.pollTimer ??= setInterval(() => void this.reload(), 5000);
    } else this.stopPoll();
    this.kick();
  }

  private stopPoll(): void {
    clearInterval(this.pollTimer);
    this.pollTimer = undefined;
  }

  private newChat(): void {
    this.liveDialog?.close();
    this.startChat(this.defaultLeadId);
    this.renderAll();
    this.input.focus({ preventScroll: true });
    // A refill may have finished while the conversation hid its ready event; a pool still due is filled.
    if (this.agentId) void this.loadIdeas(this.agentId);
  }

  /** An empty conversation with the given speaker (null: Cortex), not rendered yet. */
  private startChat(agentId: string | null): void {
    this.voiceContext++;
    this.conversationId = null;
    this.messages = [];
    this.tasks = [];
    this.nextStep = null;
    this.agentId = agentId;
    this.skillId = null;
    this.confirmDelete = null;
    this.voice.stop();
    this.typer.clear();
    this.shown.clear();
    this.saveConversation();
    this.stopPoll();
    this.setHistory(false);
    this.restoreDraft();
  }

  private selectAgent(agentId: string | null): void {
    this.voiceContext++;
    this.liveDialog?.close();
    this.agentId = agentId;
    // A skill limited to its assigned agents may not fit the new speaker; the server checks it again.
    this.setMenu(null);
    this.renderAll();
    this.input.focus({ preventScroll: true });
    if (agentId && !this.messages.length) void this.loadIdeas(agentId);
  }

  /** Picking an agent may start a fill; `{ fill: false }` reads the settled batch without another paid attempt. */
  private async loadIdeas(agentId: string, options?: { fill: false }): Promise<void> {
    const projectId = this.projectId;
    if (!projectId) return;
    const ask = (this.ideasAsk.get(agentId) ?? 0) + 1;
    this.ideasAsk.set(agentId, ask);
    this.loadingIdeas.add(agentId);
    this.ideasRequestErrors.delete(agentId);
    this.redrawIdeas(agentId);
    let info: HubSuggestionsInfo | null = null;
    try {
      info = await (options ? this.o.client.hubSuggestions(projectId, agentId, options) : this.o.client.hubSuggestions(projectId, agentId));
    } catch {
      // Keep any real ideas, but make the failed read visible and retryable below.
    }
    if (projectId !== this.projectId || ask !== this.ideasAsk.get(agentId)) return;
    this.loadingIdeas.delete(agentId);
    if (info) {
      // The server retains valid ideas through failures and withdraws ones whose source changed.
      this.ideas.set(agentId, this.availableIdeas(info));
    } else {
      this.ideasRequestErrors.set(agentId, 'load');
      this.refreshing.delete(agentId);
    }
    this.redrawIdeas(agentId);
  }

  /** Keep four visible ideas and up to four ready replacements, excluding consumed or duplicate IDs. */
  private availableIdeas(info: HubSuggestionsInfo): HubSuggestionsInfo {
    const seen = new Set(this.usedIdeas);
    const available = [...info.ideas, ...(info.reserve ?? [])].filter((idea) => {
      if (seen.has(idea.id)) return false;
      seen.add(idea.id);
      return true;
    });
    return { ...info, ideas: available.slice(0, IDEAS_SHOWN), reserve: available.slice(IDEAS_SHOWN, IDEAS_SHOWN * 2) };
  }

  /**
   * The runtime says a batch of ideas is over, whatever came of it: spinners end and the open
   * agent's start screen reads its ideas again. Only reads: a batch that failed or was dropped is
   * not started again by this. A hub nobody is looking at, or one in a conversation, waits: show()
   * and picking the agent ask again.
   */
  private ideasReady(event: ServerEvent): void {
    const agentIds = event.payload.agentIds;
    if (!this.projectId || event.projectId !== this.projectId || !Array.isArray(agentIds)) return;
    for (const id of agentIds) this.refreshing.delete(String(id));
    if (this.visible && this.agentId && !this.messages.length && agentIds.includes(this.agentId)) void this.loadIdeas(this.agentId, { fill: false });
  }

  /** Draws the start screen's cards again when they are what shows for this agent; the portrait and greeting stay as they are. */
  private redrawIdeas(agentId: string): void {
    if (agentId !== this.agentId || this.messages.length || !this.discovery?.isConnected) return;
    // A control that has the focus keeps it so keyboard and screen reader users keep their place.
    const active = document.activeElement;
    const kept = active instanceof HTMLElement && this.discovery.contains(active) ? KEEP_FOCUS.find((name) => active.classList.contains(name)) : undefined;
    const next = this.renderDiscovery();
    this.discovery.replaceWith(next);
    this.discovery = next;
    if (!kept) return;
    // A control that is gone (the cards were replaced) hands the focus to the button for new ideas.
    const target = next.querySelector<HTMLElement>(`.${kept}`) ?? next.querySelector<HTMLElement>('.hub-ideas__refresh');
    target?.focus({ preventScroll: true });
  }

  private async refreshIdeas(agentId: string): Promise<void> {
    const projectId = this.projectId;
    // While ideas are on their way a press would only pay for another batch on top.
    if (!projectId || this.refreshing.has(agentId) || this.loadingIdeas.has(agentId) || (this.ideas.get(agentId)?.preparing && !this.ideasRequestErrors.has(agentId))) return;
    this.refreshing.add(agentId);
    this.ideasRequestErrors.delete(agentId);
    this.redrawIdeas(agentId);
    try {
      await this.o.client.refreshHubSuggestions(projectId, agentId);
    } catch {
      if (projectId !== this.projectId) return;
      this.refreshing.delete(agentId);
      this.ideasRequestErrors.set(agentId, 'refresh');
      this.redrawIdeas(agentId);
    }
  }

  /**
   * One of the agent's ideas: sent as the person's message, like a fixed card, and marked used for
   * good once it was. A send that did not go ahead (another one is on its way) or failed leaves it.
   */
  private async useIdea(agentId: string, idea: HubIdea): Promise<void> {
    const projectId = this.projectId;
    if (!projectId || !(await this.send(idea.prompt))) return;
    // Promote a prefetched replacement before waiting on the server's bookkeeping.
    if (projectId === this.projectId) {
      this.usedIdeas.add(idea.id);
      const info = this.ideas.get(agentId);
      if (info) this.ideas.set(agentId, this.availableIdeas(info));
      this.redrawIdeas(agentId);
    }
    try {
      await this.o.client.useHubSuggestion(projectId, idea.id);
    } catch {
      if (projectId === this.projectId) this.toast(m.hub_ideas_use_failed());
      return;
    }
    // Reads the remaining pool and starts the existing refill only when too few ideas remain.
    if (projectId === this.projectId) await this.loadIdeas(agentId);
  }

  /** Sends the text (the composer's when none is given); true when the message went to the runtime. */
  private async send(text?: string, keepConsult = false, files: string[] = []): Promise<boolean> {
    if (!keepConsult) this.consultingAskMessageId = null;
    const message = (text ?? this.input.value).trim();
    // The composer's files go with what the person writes there, not with a pill or quick reply.
    const attachmentIds = text === undefined ? this.files.ids() : files;
    if ((!message && !attachmentIds.length) || !this.projectId || this.sending) return false;
    if (text === undefined && this.files.blocking()) return false;
    const projectId = this.projectId, conversationId = this.conversationId;
    const sentDraftKey = this.composerDraftKey, sentText = this.input.value;
    this.sending = true;
    // A new question shows the answers before it whole, and stops the one being read.
    this.voice.stop();
    this.typer.clear();
    this.renderSendState();
    try {
      const learnIntent = /^\/learn(?:\s|$)/i.test(message); // keyword-ok: explicit /learn slash command syntax
      const task = this.pinnedTask();
      const result = await this.o.client.sendChat(projectId, {
        message,
        queue: true,
        ...(this.conversationId ? { conversationId: this.conversationId } : {}),
        ...(task && !['done', 'cancelled', 'failed'].includes(task.status) ? { taskId: task.id } : {}),
        agentId: this.agentId,
        skillId: this.skillId,
        // Only Cortex takes a CLI and model from here; an agent runs on its own.
        ...(!this.agentId && this.cortexModel ? { provider: this.cortexModel.provider, model: this.cortexModel.model, effort: this.cortexModel.effort } : {}),
        autonomy: this.autonomy,
        ...(this.workMode === 'quick' ? { workMode: 'quick' as const } : {}),
        ...(attachmentIds.length ? { attachmentIds } : {}),
        ...(learnIntent ? { learnIntent: true } : {}),
      });
      // Remove only text the server actually accepted, even when navigation happened during send.
      if (text === undefined && sentDraftKey) {
        try { if (localStorage.getItem(sentDraftKey) === sentText) localStorage.removeItem(sentDraftKey); }
        catch { /* Browser storage may be unavailable. */ }
      }
      if (projectId !== this.projectId || conversationId !== this.conversationId) return true;
      const same = result.conversation.id === this.conversationId;
      this.conversationId = result.conversation.id;
      this.messages = same ? [...this.messages, ...result.messages] : result.messages;
      if (text === undefined) {
        if (this.input.value === sentText) this.input.value = '';
        this.autoGrow();
        this.files.sent();
      }
      this.saveDraft();
      // A new conversation acquires the still-visible text, including typing during send.
      const nextDraftKey = this.draftKey();
      if (this.composerDraftKey && this.composerDraftKey !== nextDraftKey) {
        try {
          if (localStorage.getItem(this.composerDraftKey) === this.input.value) localStorage.removeItem(this.composerDraftKey);
        } catch { /* Browser storage may be unavailable. */ }
      }
      this.composerDraftKey = nextDraftKey;
      this.saveDraft();
      this.conversations = [result.conversation, ...this.conversations.filter((c) => c.id !== result.conversation.id)];
      this.saveConversation();
      this.renderAll();
      this.scrollToBottom(true);
      this.syncPoll();
      void this.refreshAgents(projectId, result.conversation.id).then(changed => {
        if (changed) {
          this.renderContent();
          this.renderToolbar();
        }
      });
      return true;
    } catch (error) {
      this.toast(error instanceof ApiError ? error.message : String(error));
      return false;
    } finally {
      this.sending = false;
      this.renderSendState();
    }
  }

  /** The composer's Stop: the reply in progress; during a consult round, the whole round (its draft's Stop). */
  private async stop(only?: string): Promise<void> {
    const running = only ? this.messages.find((m) => m.id === only) : this.messages.find((m) => inProgress(m.status));
    if (!running) return;
    const target = !only && running.round?.step === 'view' ? running.round.of : running.id;
    try {
      await this.o.client.stopChat(target);
      this.reloadSoon();
    } catch (error) {
      this.toast(error instanceof ApiError ? error.message : String(error));
    }
  }

  /** Pushes a queued turn immediately so the CLI receives it without waiting in the queue. */
  private async pushQueued(messageId: string): Promise<void> {
    try {
      await this.o.client.pushChat(messageId);
      this.reloadSoon();
    } catch (error) {
      this.toast(error instanceof ApiError ? error.message : String(error));
    }
  }

  /** Reorders queued turns in memory and persists the new sequence on the server. */
  private async reorderQueue(messageIds: string[]): Promise<void> {
    const conversationId = this.conversationId;
    if (!conversationId) return;
    const queued = this.queuedMessages();
    const byReply = new Map(queued.map(item => [item.reply.id, item]));
    const orderedTurns = messageIds.flatMap(id => {
      const item = byReply.get(id);
      if (!item) return [];
      byReply.delete(id);
      return [item];
    }).concat([...byReply.values()]);
    const queuedSet = new Set(queued.flatMap(({ reply, question }) => [reply.id, ...(question ? [question.id] : [])]));
    const reorderedMessages = orderedTurns.flatMap(({ reply, question }) => [...(question ? [question] : []), reply]);
    let inserted = false;
    this.messages = this.messages.flatMap(msg => {
      if (!queuedSet.has(msg.id)) return [msg];
      if (inserted) return [];
      inserted = true;
      return reorderedMessages;
    });
    this.renderQueue();
    try {
      if (this.o.client.reorderChatQueue) {
        const res = await this.o.client.reorderChatQueue(conversationId, messageIds);
        if (this.conversationId === conversationId && res?.messages) {
          this.messages = res.messages;
          this.renderContent();
        }
      }
    } catch (error) {
      this.toast(error instanceof ApiError ? error.message : String(error));
      this.reloadSoon();
    }
  }

  private async remove(conversationId: string): Promise<void> {
    try {
      await this.o.client.deleteChat(conversationId);
      this.conversations = this.conversations.filter((c) => c.id !== conversationId);
      this.confirmDelete = null;
      if (conversationId === this.conversationId) {
        this.conversationId = null;
        this.messages = [];
        this.voice.stop();
        this.typer.clear();
        this.saveConversation();
        this.renderContent();
      }
      this.renderHistory();
    } catch (error) {
      this.toast(error instanceof ApiError ? error.message : String(error));
    }
  }

  private async createProposal(message: ChatMessage, index: number, button: HTMLButtonElement): Promise<void> {
    button.disabled = true;
    try {
      const result = await this.o.client.createChatProposal(message.id, index);
      this.messages = this.messages.map((m) => (m.id === message.id ? result.message : m));
      this.renderContent();
      // The work items it waits for came onto the board with it: their cards in other replies change too.
      const along = (result.created ?? []).filter((w) => w.id !== result.workItem.id);
      if (along.length) this.reloadSoon();
      // What it needs that is not on the board holds it in the Backlog.
      const waiting = result.message.proposals[index]?.waitingFor ?? [];
      this.toast(waiting.length
        ? m.hub_proposal_backlog_toast({ title: result.workItem.title, titles: nameList(waiting) })
        : along.length
          ? m.hub_proposal_ready_chain_toast({ title: result.workItem.title, titles: nameList(along.map((w) => w.title)) })
          : m.hub_proposal_ready_toast({ title: result.workItem.title }), true);
    } catch (error) {
      button.disabled = false;
      this.toast(error instanceof ApiError ? error.message : String(error));
    }
  }

  /** Every card of a reply that is not on the board yet, at once. */
  private async createAllProposals(message: ChatMessage, button: HTMLButtonElement): Promise<void> {
    button.disabled = true;
    try {
      const result = await this.o.client.createAllChatProposals(message.id);
      this.messages = this.messages.map((m) => (m.id === message.id ? result.message : m));
      this.renderContent();
      // Cards of other replies that a chain brought along change too.
      this.reloadSoon();
      this.toast(m.hub_proposals_add_all_toast({ count: result.created.length }), true);
    } catch (error) {
      button.disabled = false;
      this.toast(error instanceof ApiError ? error.message : String(error));
    }
  }

  /** The answer of a round that has none, from the views that came in. */
  private async finishRound(draftId: string, button: HTMLButtonElement): Promise<void> {
    button.disabled = true;
    try {
      await this.o.client.finishRound(draftId);
      this.reloadSoon();
    } catch (error) {
      button.disabled = false;
      this.toast(error instanceof ApiError ? error.message : String(error));
    }
  }

  // ------------------------------------------------------------------ rendering

  private renderAll(): void {
    this.renderContent();
    this.renderToolbar();
    this.renderHistory();
    this.renderSendState();
    this.input.placeholder = this.agent(this.agentId)
      ? m.hub_composer_placeholder_agent({ name: this.agent(this.agentId)!.name })
      : m.hub_composer_placeholder_cortex();
  }

  private async loadBoardDecisions(): Promise<void> {
    const revision = ++this.boardDecisionsRevision;
    const projectId = this.projectId;
    if (!projectId || typeof this.o.client.boardDecisions !== 'function') {
      this.boardDecisions = [];
      this.boardPaused = false;
      return;
    }
    const convId = this.conversationId ?? undefined;
    try {
      const res = await this.o.client.boardDecisions(projectId, convId);
      if (revision !== this.boardDecisionsRevision || projectId !== this.projectId || convId !== (this.conversationId ?? undefined)) return;
      this.boardDecisions = Array.isArray(res?.items) ? res.items : [];
      this.boardPaused = res?.paused === true;
    } catch {
      /* Next event or open refreshes it. */
    }
  }

  private refreshBoardDecisionsSoon(): void {
    clearTimeout(this.boardDecisionsTimer);
    this.boardDecisionsTimer = setTimeout(() => {
      void this.loadBoardDecisions().then(() => this.renderContent());
    }, 150);
  }

  private async handleBoardDecisionAction(workItemId: string, action: BoardDecisionAction): Promise<void> {
    if (!this.projectId || typeof this.o.client.actBoardDecision !== 'function') return;
    try {
      await this.o.client.actBoardDecision(this.projectId, workItemId, action);
      await this.loadBoardDecisions();
      this.renderContent();
    } catch (error) {
      this.toast(error instanceof ApiError ? error.message : String(error));
    }
  }

  /**
   * Board work waiting for the person's decision (an approval, a merge): its cards sit in the chat flow. Stuck work is
   * told in the notices (a toast and the bell) and handled on the board; running work stays on the board.
   */
  private renderBoardDeck(): HTMLElement | null {
    const waiting = this.boardDecisions.filter((d) => d.kind !== 'running');
    if (!waiting.length) return null;
    if (this.boardPaused) return h('div', { class: 'hub-board-deck', 'data-hub-board-deck': '' }, this.pausedCard(waiting.length));
    const decisions = waiting.filter((d) => d.kind === 'approval' || d.kind === 'merge');
    if (!decisions.length) return null;
    return h(
      'div',
      { class: 'hub-board-deck', 'data-hub-board-deck': '' },
      ...decisions.map((item) =>
        renderBoardDecisionCard(item, {
          onAction: (id, action) => this.handleBoardDecisionAction(id, action),
          onOpenBoard: (id) => this.o.openWorkItem(id),
        }),
      ),
    );
  }

  /** One card in place of a paused project's waiting work: their old questions are not what holds them. */
  private pausedCard(count: number): HTMLElement {
    const resume = h('button', { type: 'button', class: 'hub-task__go', 'data-hub-resume-project': '' }, icon('bx-play'), m.projects_resume());
    resume.addEventListener('click', async () => {
      const projectId = this.projectId;
      if (!projectId) return;
      resume.setAttribute('disabled', 'true');
      try {
        await this.o.client.setProjectPaused(projectId, false);
        await this.loadBoardDecisions();
        this.renderContent();
      } catch (error) {
        resume.removeAttribute('disabled');
        this.toast(error instanceof ApiError ? error.message : String(error));
      }
    });
    return h('section', { class: 'hub-task hub-board-decision', 'data-hub-paused': '' },
      h('div', { class: 'hub-task__head' },
        h('span', { class: 'hub-task__icon' }, icon('bx-pause-circle')),
        h('div', { class: 'hub-task__titles' }, h('strong', { class: 'hub-task__title' }, m.hub_board_paused_title()))),
      h('div', { class: 'hub-task__body' },
        h('p', { class: 'hub-board-decision__summary' }, m.hub_board_paused_text({ count })),
        h('div', { class: 'hub-task__actions hub-board-decision__actions' }, resume)));
  }

  private renderContent(): void {
    this.noteResize?.disconnect();
    this.noteMeasurements.clear();
    this.renderQueue();
    if (!this.projectId) return;
    if (!this.messages.length) {
      this.discovery = this.renderDiscovery();
      // Board work's cards belong in a chat, not above the greeting; only a paused project says so here.
      const deck = this.boardPaused ? this.renderBoardDeck() : null;
      this.content.replaceChildren(...(deck ? [deck] : []), this.renderHero(), this.renderCopy(), this.discovery);
    } else {
      this.discovery = null;
      this.content.replaceChildren(this.renderMessages());
    }
    this.updateScrollButton();
  }

  private renderHero(): HTMLElement {
    const agent = this.agent(this.agentId);
    const hero = h('div', { class: `hub-hero${agent ? ' has-agent' : ''}` });
    if (!agent) {
      hero.appendChild(h('div', { class: 'hub-hero__layer' },
        cortexEntity()));
      return hero;
    }
    const others = this.activeAgents().filter((a) => a.id !== agent.id);
    const positions = ['l1', 'r1', 'l2', 'r2', 'l3', 'r3'];
    const fan = h('div', { class: 'hub-agent-hero__fan' });
    others.slice(0, positions.length).forEach((other, i) => {
      const card = h('button', { type: 'button', class: 'hub-fan-card', 'data-pos': positions[i]!, 'aria-label': m.hub_discovery_talk_with({ name: other.name }) },
        h('span', { class: 'hub-fan-card__img' }, portrait(other)),
        h('span', { class: 'hub-fan-card__name' }, other.name));
      card.addEventListener('click', () => this.selectAgent(other.id));
      fan.appendChild(card);
    });
    const reset = h('button', { type: 'button', class: 'hub-agent-hero__reset', 'aria-label': m.hub_discovery_back_to_cortex() },
      h('span', { class: 'hub-agent-hero__reset-icon' }, icon('bx-x')),
      h('span', { class: 'hub-agent-hero__reset-label' }, CORTEX));
    reset.addEventListener('click', () => this.selectAgent(null));
    fan.appendChild(h('div', { class: 'hub-agent-hero__img-wrap' },
      h('div', { class: 'hub-agent-hero__glow' }),
      h('div', { class: 'hub-agent-hero__img' }, portrait(agent)),
      reset));
    hero.appendChild(h('div', { class: 'hub-hero__layer' }, h('div', { class: 'hub-agent-hero' }, fan)));
    return hero;
  }

  private renderCopy(): HTMLElement {
    const agent = this.agent(this.agentId);
    const name = agent?.name ?? CORTEX;
    let runtime: HTMLElement;
    if (agent) {
      // A family the agent runs on reads as people pick it: "Opus (latest)", not "opus".
      const model = agent.modelSelection && agent.modelSelection !== 'manual' ? modelSelectionLabel(agent.modelSelection) : agent.preferredModel ? modelText(agent.provider as Provider, agent.preferredModel) : m.hub_copy_default_model();
      runtime = h('p', { class: 'hub-copy__runtime' }, icon('bx-terminal'), m.hub_copy_agent_runtime({ cli: PROVIDER_LABEL[agent.provider] ?? agent.provider, model }));
    } else if (this.cortexModel) {
      const blocked = this.cortexLoaded ? this.blockedReason(this.cortexModel.provider) : null;
      const cli = PROVIDER_LABEL[this.cortexModel.provider]!;
      const effort = this.chipEffort();
      runtime = blocked
        ? h('p', { class: 'hub-copy__runtime is-warning' }, icon('bx-error'), m.hub_copy_blocked({ cli, reason: blocked }))
        : h('p', { class: 'hub-copy__runtime' }, icon('bx-terminal'), effort
          ? m.hub_copy_runs_on_model_effort({ cli, model: this.choiceLabel(false), effort })
          : m.hub_copy_runs_on_model({ cli, model: this.choiceLabel(false) }));
    } else if (!this.cortexLoaded) {
      runtime = h('p', { class: 'hub-copy__runtime' }, icon('bx-loader-alt', 'bx-spin'), m.hub_copy_checking());
    } else if (this.cortex?.provider) {
      runtime = h('p', { class: 'hub-copy__runtime', title: cortexDetail(this.cortex) }, icon('bx-terminal'), m.hub_copy_runs_on({ cli: String(this.cortex.label) }));
    } else {
      runtime = h('p', { class: 'hub-copy__runtime is-warning', title: this.cortex ? cortexDetail(this.cortex) : '' }, icon('bx-error'), cortexUnavailable(this.cortex));
    }
    // The name keeps its gradient wherever the language puts it in the sentence.
    const [before = '', after = ''] = m.hub_copy_greeting({ name: '\u0000' }).split('\u0000');
    return h('div', { class: 'hub-copy' },
      h('h1', { class: 'hub-copy__title' }, before || null, h('span', { class: 'hub-gradient-text' }, name), after || null),
      h('p', { class: 'hub-copy__subtitle' }, agent ? specialistRole(agent) : m.hub_copy_cortex_subtitle({ project: this.projectName })),
      runtime);
  }

  private renderDiscovery(): HTMLElement {
    const agent = this.agent(this.agentId);
    if (agent) {
      const info = this.ideas.get(agent.id);
      const pending = !info?.needsGoal && this.ideasPending(agent.id, info);
      const grid = h('div', { class: 'hub-actions', 'aria-busy': pending ? 'true' : null });
      for (const idea of info?.ideas ?? []) grid.appendChild(ideaCard(idea, () => void this.useIdea(agent.id, idea)));
      if (pending) {
        for (let slot = info?.ideas.length ?? 0; slot < IDEAS_SHOWN; slot++) grid.appendChild(ideaSkeleton());
      }
      return h('div', { class: 'hub-ideas' }, this.renderIdeasHead(agent.id, info),
        this.renderIdeasNotice(agent.id, info), grid);
    }
    const pills = h('div', { class: 'hub-pills' });
    for (const prompt of cortexPrompts()) pills.appendChild(this.pill(prompt));
    const more = h('div', { class: 'hub-more' });
    const moreButton = h('button', { type: 'button', class: 'hub-pill hub-pill--more', 'aria-expanded': this.menu === 'more' ? 'true' : 'false' }, icon('bx-dots-horizontal-rounded'), m.hub_discovery_more());
    moreButton.addEventListener('click', () => this.setMenu(this.menu === 'more' ? null : 'more'));
    more.appendChild(moreButton);
    if (this.menu === 'more') {
      const menu = h('div', { class: 'hub-menu hub-more__menu', role: 'menu' }, h('div', { class: 'hub-menu__title' }, m.hub_discovery_more_prompts()));
      for (const prompt of morePrompts()) {
        const item = h('button', { type: 'button', class: 'hub-menu__item', role: 'menuitem' }, h('span', { class: 'hub-menu__avatar hub-menu__avatar--icon' }, icon(prompt.icon)), h('span', { class: 'hub-menu__name' }, prompt.label));
        item.addEventListener('click', () => {
          this.setMenu(null);
          this.usePrompt(prompt);
        });
        menu.appendChild(item);
      }
      more.appendChild(menu);
    }
    pills.appendChild(more);

    const heads = h('div', { class: 'hub-heads', role: 'group', 'aria-label': m.hub_discovery_team() });
    const working = this.o.workingAgentIds();
    this.activeAgents().forEach((agent, i) => {
      const head = h('button', { type: 'button', class: 'hub-head', style: `--i: ${i}`, title: working.has(agent.id) ? m.hub_discovery_head_working({ name: agent.name, role: specialistRole(agent) }) : `${agent.name}, ${specialistRole(agent)}` },
        h('span', { class: 'hub-head__img' }, portrait(agent), working.has(agent.id) ? ekgBadge() : h('span', { class: 'hub-head__dot' })),
        h('span', { class: 'hub-head__name' }, agent.name),
        h('span', { class: 'hub-head__role' }, specialistRole(agent)));
      head.addEventListener('click', () => this.selectAgent(agent.id));
      heads.appendChild(head);
    });
    heads.appendChild(h('a', { class: 'hub-head hub-head--add', href: '#/team', style: `--i: ${this.activeAgents().length}`, title: m.hub_discovery_new_agent() },
      h('span', { class: 'hub-head__img' }, icon('bx-plus')),
      h('span', { class: 'hub-head__name' }, m.hub_discovery_new_agent())));
    return h('div', {}, pills, heads);
  }

  private ideasPending(agentId: string, info?: HubSuggestionsInfo): boolean {
    return this.loadingIdeas.has(agentId) || this.refreshing.has(agentId)
      || (!this.ideasRequestErrors.has(agentId) && (!info || info.preparing));
  }

  /** Above the cards: what they are, that more are on their way, and the button for new ones. */
  private renderIdeasHead(agentId: string, info?: HubSuggestionsInfo): HTMLElement {
    const refreshing = this.refreshing.has(agentId);
    const loading = this.loadingIdeas.has(agentId) || (!info && !this.ideasRequestErrors.has(agentId));
    const preparing = refreshing || (info?.preparing && !this.ideasRequestErrors.has(agentId));
    const head = h('div', { class: 'hub-ideas__head' }, h('span', { class: 'hub-ideas__title' }, m.hub_ideas_title()));
    if (loading || preparing) head.appendChild(h('span', { class: 'hub-ideas__status', role: 'status' }, preparing ? m.hub_ideas_preparing() : m.hub_ideas_loading()));
    if (!info?.needsGoal) {
      // `aria-disabled` preserves keyboard focus while a duplicate press is ignored.
      const refresh = h('button', { type: 'button', class: 'hub-ideas__refresh', title: m.hub_ideas_refresh(), 'aria-label': m.hub_ideas_refresh(), 'aria-disabled': loading || preparing ? 'true' : null },
        icon('bx-refresh', refreshing ? 'bx-spin' : ''));
      refresh.addEventListener('click', () => void this.refreshIdeas(agentId));
      head.appendChild(refresh);
    }
    return head;
  }

  /** Loading, generation and transport failures are visible; only actual generated ideas become cards. */
  private renderIdeasNotice(agentId: string, info?: HubSuggestionsInfo): HTMLElement | null {
    const requestError = this.ideasRequestErrors.get(agentId);
    if (this.loadingIdeas.has(agentId) || this.refreshing.has(agentId) || (info?.preparing && !requestError) || (!info && !requestError)) return null;
    const failed = Boolean(requestError || info?.error || info?.status === 'failed' || info?.status === 'unavailable');
    if (!failed && (info?.ideas.length || info?.needsGoal)) return null;
    const explanation = requestError === 'load' ? m.hub_ideas_load_failed()
      : requestError === 'refresh' ? m.hub_ideas_refresh_failed()
      : info?.error === 'timeout' ? m.hub_ideas_timeout()
      : info?.error === 'invalid_output' ? m.hub_ideas_invalid_output()
      : info?.error === 'quota_exhausted' ? m.hub_ideas_quota_exhausted()
      : info?.error === 'rate_limited' ? m.hub_ideas_rate_limited()
      : info?.error === 'auth' ? m.hub_ideas_auth()
      : info?.error === 'not_installed' ? m.hub_ideas_not_installed()
      : info?.error === 'licence' ? m.hub_ideas_licence()
      : info?.error === 'provider_unavailable' ? m.hub_ideas_provider_unavailable()
      : info?.error === 'repository_unavailable' ? m.hub_ideas_repository_unavailable()
      : failed ? m.hub_ideas_failed() : m.hub_ideas_empty();
    const notice = h('div', { class: `hub-ideas__notice${failed ? ' hub-ideas__notice--error' : ''}`, role: failed ? 'alert' : 'status' },
      h('p', {}, explanation));
    if (failed && info?.ideas.length) notice.appendChild(h('p', {}, m.hub_ideas_previous_kept()));
    const retryAt = info?.retryAt ? new Date(info.retryAt) : null;
    if (failed && !requestError && retryAt && Number.isFinite(retryAt.getTime())) {
      const time = new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(retryAt);
      notice.appendChild(h('time', { datetime: info!.retryAt! }, m.hub_ideas_retry_after({ time })));
    }
    const retry = h('button', { type: 'button', class: 'hub-ideas__retry' }, failed ? m.hub_empty_try_again() : m.hub_ideas_prepare());
    retry.addEventListener('click', () => void (requestError === 'load' ? this.loadIdeas(agentId) : this.refreshIdeas(agentId)));
    notice.appendChild(retry);
    return notice;
  }

  private pill(prompt: Prompt): HTMLElement {
    const pill = h('button', { type: 'button', class: 'hub-pill' }, icon(prompt.icon), prompt.label);
    pill.addEventListener('click', () => this.usePrompt(prompt));
    return pill;
  }

  private usePrompt(prompt: Prompt): void {
    if (prompt.draft) {
      this.draft(prompt.prompt);
      return;
    }
    void this.send(prompt.prompt);
  }

  /** Sends text the person already agreed to (a brief settled with Cortex), as if typed and sent. */
  sendDraft(text: string, attachmentIds: string[] = []): void {
    void this.send(text, false, attachmentIds);
  }

  /** Puts text in the composer without sending it (a draft prompt, or the setup assistant's first message). */
  draft(text: string): void {
    this.input.value = text;
    this.saveDraft();
    this.autoGrow();
    this.renderSendState();
    this.input.focus();
    this.input.setSelectionRange(this.input.value.length, this.input.value.length);
  }

  private queuedMessages(): Array<{ reply: ChatMessage; question: ChatMessage | undefined }> {
    return this.messages.flatMap((reply, index) => reply.queued ? [{ reply, question: this.messages.slice(0, index).findLast(message => message.role === 'user') }] : []);
  }

  private renderQueue(): void {
    const queued = this.queuedMessages();
    this.queueList.hidden = !queued.length || !this.projectId;
    const canReorder = queued.length > 1;
    this.queueList.replaceChildren(...queued.map(({ reply, question }) => {
      const text = question?.content || question?.attachments?.map(file => file.name).join(', ') || m.hub_queue_label();
      const handle = h('span', {
        class: `hub-queue__handle${canReorder ? ' is-draggable' : ''}`,
        ...(canReorder ? { title: m.hub_queue_reorder(), 'aria-label': m.hub_queue_reorder() } : {}),
      }, icon('bx-list-plus'));
      const edit = h('button', { type: 'button', class: 'hub-queue__action hub-queue__edit', 'aria-label': m.hub_queue_edit(), title: m.hub_queue_edit() }, icon('bx-pencil'));
      const push = h('button', { type: 'button', class: 'hub-queue__action hub-queue__push', 'aria-label': m.hub_queue_push(), title: m.hub_queue_push() }, icon('bx-up-arrow-alt'));
      const remove = h('button', { type: 'button', class: 'hub-queue__action hub-queue__remove', 'aria-label': m.hub_queue_remove(), title: m.hub_queue_remove() }, icon('bx-trash'));
      const setDisabled = (disabled: boolean) => {
        edit.disabled = disabled;
        push.disabled = disabled;
        remove.disabled = disabled;
      };
      edit.addEventListener('click', () => {
        setDisabled(true);
        if (question?.content) this.draft(question.content);
        void this.stop(reply.id).finally(() => setDisabled(false));
      });
      push.addEventListener('click', () => {
        setDisabled(true);
        void this.pushQueued(reply.id).finally(() => setDisabled(false));
      });
      remove.addEventListener('click', () => {
        setDisabled(true);
        void this.stop(reply.id).finally(() => setDisabled(false));
      });
      const row = h('div', {
        class: 'hub-queue__row',
        'data-reply-id': reply.id,
        ...(canReorder ? { draggable: 'true' } : {}),
      }, handle, h('span', { class: 'hub-queue__text', title: text }, text), h('div', { class: 'hub-queue__actions' }, edit, push, remove));
      if (canReorder) {
        row.addEventListener('dragstart', (event) => {
          this.draggingQueueId = reply.id;
          row.classList.add('is-dragging');
          if (event.dataTransfer) {
            event.dataTransfer.effectAllowed = 'move';
            event.dataTransfer.setData('text/plain', reply.id);
          }
        });
        row.addEventListener('dragover', (event) => {
          const fromId = this.draggingQueueId || event.dataTransfer?.getData('text/plain');
          if (!fromId || fromId === reply.id) return;
          event.preventDefault();
          if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
          for (const el of this.queueList.querySelectorAll('.hub-queue__row.is-drop-target')) {
            if (el !== row) el.classList.remove('is-drop-target');
          }
          row.classList.add('is-drop-target');
        });
        row.addEventListener('dragleave', () => {
          row.classList.remove('is-drop-target');
        });
        row.addEventListener('drop', (event) => {
          event.preventDefault();
          row.classList.remove('is-drop-target');
          const fromId = this.draggingQueueId || event.dataTransfer?.getData('text/plain');
          this.draggingQueueId = null;
          if (!fromId || fromId === reply.id) return;
          const ids = this.queuedMessages().map(item => item.reply.id);
          const fromIndex = ids.indexOf(fromId);
          const toIndex = ids.indexOf(reply.id);
          if (fromIndex < 0 || toIndex < 0) return;
          ids.splice(fromIndex, 1);
          ids.splice(toIndex, 0, fromId);
          void this.reorderQueue(ids);
        });
        row.addEventListener('dragend', () => {
          this.draggingQueueId = null;
          row.classList.remove('is-dragging');
          for (const el of this.queueList.querySelectorAll('.hub-queue__row.is-drop-target')) {
            el.classList.remove('is-drop-target');
          }
        });
      }
      return row;
    }));
  }

  private renderMessages(): HTMLElement {
    const list = h('div', { class: 'hub-messages', role: 'log', 'aria-live': 'polite' });
    const last = this.messages[this.messages.length - 1];
    const rounds = roundsOf(this.messages);
    const used = this.usedIn();
    const queued = new Set([
      ...this.queuedMessages().flatMap(({ reply, question }) => [reply.id, ...(question ? [question.id] : [])]),
      ...this.messages.flatMap((message, index) => message.role === 'user' && message.status === 'cancelled'
        ? [message.id, ...(this.messages[index + 1]?.role === 'assistant' && this.messages[index + 1]?.status === 'cancelled' ? [this.messages[index + 1]!.id] : [])]
        : []),
    ]);
    this.noteGroups.start();
    this.messages.forEach((message, index) => {
      if (queued.has(message.id)) return;
      if (message.kind !== 'note') this.noteGroups.end();
      const draftId = roundDraftId(message);
      const round = draftId ? rounds.get(draftId) : undefined;
      const answered = round?.final?.status === 'done';
      // A round with its answer: its draft and views wait behind one toggle, drawn above that answer.
      if (round && answered && message !== round.final) return;
      // While they are folded away, the pictures they made show under the answer, so none is out of sight.
      let folded: Attachment[] = [];
      if (round && answered) {
        const open = this.openRounds.has(draftId!);
        list.appendChild(this.renderRoundToggle(round, draftId!, open));
        const steps = [round.draft, ...round.views].filter((step): step is ChatMessage => Boolean(step));
        if (open) for (const step of steps) list.appendChild(this.renderReply(step, this.messages.indexOf(step), last, used));
        else folded = steps.flatMap((step) => step.attachments ?? []);
      }
      if (message.kind === 'note' && message.note?.kind === 'handoff') {
        this.noteGroups.end();
        list.appendChild(renderHandoff(message.note, message.id, message.attachments ?? [], {
          client: this.o.client,
          projectId: this.projectId,
          portrait: (name) => this.portraitNamed(name),
          openWorkItem: (id) => this.o.openWorkItem(id),
          ...(this.o.openLaunchModal ? { openLaunchModal: this.o.openLaunchModal } : {}),
        }, this.fresh(message.id)));
        if (message === last && this.nextStep?.messageId === message.id) {
          list.appendChild(this.renderNextStep(this.nextStep));
        }
        return;
      }
      if (message.kind === 'note') {
        // A task's Preview phase sends its screenshots and checked screens with the note.
        const shots = message.attachments?.length ? renderMessageFiles(this.o.client, message.attachments) : null;
        const screens = message.note?.kind === 'screenshots' && message.note.screens?.length
          ? h('div', { class: 'hub-note__screens' }, ...message.note.screens.map((s) => h('span', { class: 'hub-note__screen' }, icon('bx-window-open'), h('span', { class: 'hub-note__screen-title' }, s.title), h('code', { class: 'hub-note__screen-path' }, s.path))))
          : null;
        const text = h('span', { class: 'hub-note__text' }, noteText(message));
        // A level-2 recovery step's note carries its undo while the step can still be taken back.
        const undo = message.note?.kind === 'recovery_step' && message.note.undoable && message.note.checkpointEventId !== null && message.taskId
          ? this.undoButton(message.taskId, message.note.checkpointEventId) : null;
        // The rules an author or repository kept open in Knowledge, where the person can change or delete them.
        const rules = message.note?.kind === 'lessons_learned' || message.note?.kind === 'repo_lessons_learned'
          ? h('a', { class: 'hub-note__undo', href: documentHref(message.note.documentId) }, icon('bx-book-content'), m.hub_note_lessons_open())
          : null;
        const skillOpen = message.note?.kind === 'skill_drafted'
          ? (() => {
              const draftedSkillId = message.note.skillId;
              const btn = h('button', { type: 'button', class: 'hub-note__undo' }, icon('bx-extension'), m.hub_note_skill_open());
              btn.addEventListener('click', (e) => {
                e.stopPropagation();
                revealSkill(draftedSkillId);
                window.location.hash = '#/skills'; // i18n-ignore
              });
              return btn;
            })()
          : null;
        let heading: HTMLElement = h('div', { class: 'hub-note__heading' }, text, undo, rules, skillOpen);
        const note = h('div', { class: `hub-note${shots || screens ? ' hub-note--files' : ''}${waitsOnPerson(message.note) ? ' hub-note--ask' : ''}${this.fresh(message.id)}`, 'data-message-id': message.id }, heading, screens, shots);
        const measure = () => {
          if (!note.isConnected) return;
          const lineHeight = Number.parseFloat(getComputedStyle(text).lineHeight) || 19.2;
          const expandable = text.scrollHeight > lineHeight * 3 + 1;
          if (expandable === (heading.tagName === 'BUTTON')) return;
          const expanded = this.expandedNotes.has(message.id);
          const replacement = expandable
            ? h('button', { type: 'button', class: 'hub-note__toggle', 'aria-expanded': String(expanded), 'aria-label': expanded ? m.hub_note_collapse() : m.hub_note_expand() }, text, icon('bx-chevron-down'))
            : h('div', { class: 'hub-note__heading' }, text);
          if (expandable) replacement.addEventListener('click', () => {
            const open = replacement.getAttribute('aria-expanded') !== 'true';
            if (open) this.expandedNotes.add(message.id);
            else this.expandedNotes.delete(message.id);
            replacement.setAttribute('aria-expanded', String(open));
            replacement.setAttribute('aria-label', open ? m.hub_note_collapse() : m.hub_note_expand());
          });
          heading.replaceWith(replacement);
          heading = replacement;
        };
        this.noteMeasurements.set(text, measure);
        this.noteResize?.observe(text);
        requestAnimationFrame(measure);
        // A note that brings pictures or screens stays its own card.
        if (shots || screens) {
          this.noteGroups.end();
          list.appendChild(note);
        } else this.noteGroups.add(list, note, message.id);
        // A review's insights, offered as Roadmap ideas under their note.
        const ideas = this.roadmapIdeasCard(message);
        if (ideas) {
          this.noteGroups.end();
          list.appendChild(ideas);
        }
        return;
      }
      if (message.role === 'user') {
        // The files the person sent sit above the bubble; a message of files only has no bubble.
        const files = message.attachments?.length ? renderMessageFiles(this.o.client, message.attachments) : null;
        let userBubble: HTMLElement | null = null;
        if (message.content || !files) {
          const collapsible = message.content.length > 280 || message.content.split('\n').length > 5;
          if (collapsible) {
            const expanded = this.expandedUserMessages.has(message.id);
            const more = h('button', {
              type: 'button',
              class: 'hub-bubble__more',
              'data-user-more': '',
              'aria-expanded': String(expanded),
            }, expanded ? m.hub_msg_show_less() : m.hub_msg_show_more());
            more.addEventListener('click', () => {
              if (this.expandedUserMessages.has(message.id)) this.expandedUserMessages.delete(message.id);
              else this.expandedUserMessages.add(message.id);
              this.renderContent();
            });
            userBubble = h('div', { class: `hub-bubble hub-bubble--collapsible${expanded ? '' : ' is-collapsed'}` },
              h('div', { class: 'hub-bubble__user-body' }, ...this.withMentionTags(message.content)),
              more);
          } else {
            userBubble = h('div', { class: 'hub-bubble' }, ...this.withMentionTags(message.content));
          }
        }
        list.appendChild(h('div', { class: `hub-msg hub-msg--user${this.fresh(message.id)}`, 'data-message-id': message.id }, h('div', { class: 'hub-msg__group' },
          files,
          userBubble,
          this.renderUsed(used.get(message.id)))));
        return;
      }
      list.appendChild(this.renderReply(message, index, last, used, folded));
      // Under an open round's last message: whom the speaker waits for, or the way to finish it.
      if (round && !answered && message === round.lastPart) {
        const tail = this.renderRoundTail(round, draftId!);
        if (tail) list.appendChild(tail);
      }
    });
    this.noteGroups.finish();
    // A closed task that still waits for the person keeps its buttons at the end of the chat.
    const waiting = [...this.tasks].reverse().find((t) => t.dismissed && (t.status === 'choosing' || t.question));
    if (waiting) list.appendChild(this.renderTask(waiting, true));
    // The current task sits in the chat, after the talk that made it, not pinned over it.
    const current = this.pinnedTask();
    if (current) list.appendChild(this.renderTask(current, false));
    const deck = this.renderBoardDeck();
    if (deck) list.appendChild(deck);
    for (const card of this.mediaRequests.get(`${this.projectId}:${this.conversationId}`)?.values() ?? []) list.appendChild(card);
    for (const entry of this.browserLoginRequests.get(`${this.projectId}:${this.conversationId}`)?.values() ?? []) list.appendChild(entry.el);
    return list;
  }

  /**
   * One reply of an agent or Cortex: its meta line, bubble, cards and, at the end of the chat, its
   * quick replies or Retry. `folded`: the pictures of a round's draft and views while they are folded under this answer.
   */
  private renderReply(message: ChatMessage, index: number, last: ChatMessage | undefined, used: ReturnType<AgentHub['usedIn']>, folded: Attachment[] = []): HTMLElement {
    const agent = this.agent(message.agentId);
    const group = h('div', { class: 'hub-msg__group' });
    const metaParts: Array<Node | string> = [h('strong', {}, message.author || agent?.name || CORTEX)];
    // A consulted teammate answers the speaker that asked it, not the person.
    if (message.round?.step === 'view' && message.invitedBy) metaParts.push(h('span', { class: 'hub-msg__guest' }, ` · ${m.hub_msg_asked_by({ name: message.invitedBy })}`));
    else if (message.invitedBy) metaParts.push(h('span', { class: 'hub-msg__guest' }, ` · ${message.invitedBy === 'person' ? m.hub_msg_guest_you() : m.hub_msg_guest_by({ name: message.invitedBy })}`));
    const cli = message.provider ? PROVIDER_LABEL[message.provider] ?? message.provider : null;
    if (cli) metaParts.push(` · ${cli}`);
    if (message.model) metaParts.push(` · ${message.model}`);
    if (message.effort) metaParts.push(` · ${m.hub_effort_named({ effort: effortLabel(message.effort) })}`);
    group.appendChild(h('div', { class: 'hub-msg__meta' }, ...metaParts));
    if (message.modelSelection) group.appendChild(h('div', { class: 'hub-model-decision' }, modelDecisionText(message.modelSelection)));
    // A round's draft and views are not answers to click: only the final answer offers a question card.
    const isLast = message === last;
    const isConsultedAsk = this.consultingAskMessageId === message.id;
    const offer = (isLast || isConsultedAsk) && message.status === 'done' && (!message.round || message.round.step === 'final');
    const choice = offer ? extractOptions(stripReplyControlTags(message.content)) : null;
    const asks = Boolean(choice?.options.length);
    const missing = message.round?.step === 'view' && (message.status === 'failed' || message.status === 'cancelled');
    if (missing) {
      // A view that did not come in says why in a line; the round's answer went on without it.
      const missingText = message.failure?.kind === 'quota_skipped' ? m.hub_round_view_quota({ agent: message.author }) : m.hub_round_view_missing({ agent: message.author });
      group.appendChild(h('div', { class: 'hub-round__missing' }, message.failure?.kind === 'provider_skipped'
        ? `${missingText} · ${replyFailureText(message.failure, '')}` : missingText)); // i18n-ignore: separator between translated messages
    } else {
      // A reply whose CLI is not signed in says so on its sign-in card, in place of a bubble with only that line.
      const signIn = message === last && !message.round ? this.signInCard(message, index) : null;
      // The question and its options move to the card; a reply that is only the question keeps its bubble whole.
      if (!signIn || message.content) group.appendChild(this.renderBubble(message, asks && choice!.body ? choice!.body : undefined));
      if (signIn) group.appendChild(signIn);
    }
    // The pictures the agent made while it answered, under its text (also when the reply failed or was stopped).
    const pictures = [...(message.attachments ?? []), ...folded];
    if (pictures.length) group.appendChild(h('div', { class: 'hub-reply-files' }, renderMessageFiles(this.o.client, pictures)));
    if (message.round?.step === 'draft') {
      const speaker = message.author || CORTEX;
      group.appendChild(h('ul', { class: 'hub-round__asked' }, ...message.round.ask.map((a) => h('li', {}, m.hub_round_asked({ speaker, agent: a.agent, question: a.question })))));
    }
    // Proposals and quick replies come once the reply has typed in.
    const typing = this.typer.has(message.id);
    if (message.proposals.length && !typing) {
      const notOnBoard = message.proposals.filter((p) => !p.workItemId).length;
      if (notOnBoard >= 2) {
        const all = h('button', { type: 'button', class: 'hub-proposals__all' }, icon('bx-list-plus'), m.hub_proposals_add_all({ count: notOnBoard }));
        all.addEventListener('click', () => void this.createAllProposals(message, all));
        group.appendChild(all);
      }
      group.appendChild(this.renderProposals(message));
    }
    if (message.proposalOverflow?.length && !typing) group.appendChild(h('p', { class: 'hub-proposals__overflow' }, m.hub_proposals_overflow({ titles: nameList(message.proposalOverflow) })));
    if (message.agentProposal && !typing) group.appendChild(this.renderAgentProposal(message));
    if (message.launchRecipeProposal && !typing) group.appendChild(this.renderLaunchRecipeProposal(message));
    if (message.workflowProposal && !typing) group.appendChild(this.renderWorkflowProposal(message));
    if (message.settingsProposal && !typing) group.appendChild(this.renderSettingsProposal(message));
    if (message.learnProposal && !typing) group.appendChild(this.renderLearnProposal(message));
    if (!typing) {
      const card = this.roadmapIdeasCard(message);
      if (card) group.appendChild(card);
    }
    if (asks && !typing) group.appendChild(this.renderAsk(message, choice!));
    if (message === last && !typing && this.nextStep?.messageId === message.id) group.appendChild(this.renderNextStep(this.nextStep));
    // A round's message is finished from the round ("Finish the answer"), not by asking again.
    if (message === last && !message.round && (message.status === 'failed' || message.status === 'cancelled')) {
      const question = this.messages.slice(0, index).reverse().find((m) => m.role === 'user');
      if (question) {
        const retry = h('button', { type: 'button', class: 'hub-retry' }, icon('bx-refresh'), m.common_retry());
        retry.addEventListener('click', () => void this.send(question.content));
        group.appendChild(this.nextStepsCard(retry));
      }
    }
    const avatar = h('div', { class: 'hub-msg__avatar-wrap' },
      h('div', { class: 'hub-msg__avatar' }, agent ? portrait(agent) : h('span', { class: 'hub-cortex-mark' })),
      message.invitedBy ? h('span', { class: 'hub-guest-badge', title: m.hub_msg_guest_expert() }, '@') : null);
    // The work items this message went into, as Cortex chose it for their cards.
    const marks = this.renderUsed(used.get(message.id));
    if (marks) group.appendChild(marks);
    return h('div', { class: `hub-msg hub-msg--ai${this.fresh(message.id)}`, 'data-message-id': message.id }, avatar, group);
  }

  private renderNextStep(step: ChatNextStep): HTMLElement {
    const start = h('button', {
      type: 'button',
      class: 'hub-task__go hub-task__go--detailed hub-task__go--recommended',
      disabled: this.planningNextSteps.has(step.messageId),
    },
    icon('bx-play'),
    h('span', { class: 'hub-task__go-body' },
      h('span', { class: 'hub-task__go-label' }, m.hub_next_step_plan()),
      h('span', { class: 'hub-task__reason' }, m.hub_next_step_plan_description())));
    const projectId = this.projectId, conversationId = this.conversationId;
    start.addEventListener('click', async () => {
      if (this.planningNextSteps.has(step.messageId)) return;
      this.planningNextSteps.add(step.messageId);
      start.disabled = true;
      try {
        await this.o.client.planChatNextStep(step.messageId, this.autonomy);
        if (projectId === this.projectId && conversationId === this.conversationId) await this.reload();
      } catch (error) {
        if (projectId === this.projectId && conversationId === this.conversationId) {
          this.toast(error instanceof ApiError ? error.message : String(error));
          if (error instanceof ApiError && error.status === 409) await this.reload();
        }
      } finally {
        this.planningNextSteps.delete(step.messageId);
        if (projectId === this.projectId && conversationId === this.conversationId) this.renderContent();
      }
    });
    const ownInput = h('input', {
      type: 'text',
      class: 'hub-task__own-input',
      maxLength: 4000,
      placeholder: m.hub_task_own_placeholder(),
      'aria-label': m.hub_task_own_placeholder(),
    }) as HTMLInputElement;
    const ownSend = h('button', {
      type: 'submit',
      class: 'hub-task__own-send',
      disabled: true,
    }, icon('bx-send'), m.hub_task_own_send()) as HTMLButtonElement;
    ownInput.addEventListener('input', () => {
      ownSend.disabled = !ownInput.value.trim();
    });
    const consult = this.renderConsultButtons(
      m.hub_next_steps_title(),
      [`${m.hub_next_step_plan()} — ${m.hub_next_step_plan_description()}`],
    );
    const ownForm = h('form', { class: 'hub-task__own' }, ownInput, consult, ownSend);
    ownForm.addEventListener('submit', (event) => {
      event.preventDefault();
      const instruction = ownInput.value.trim();
      if (!instruction) return;
      ownSend.disabled = true;
      ownInput.disabled = true;
      void this.send(instruction);
    });
    return this.nextStepsCard(start, ownForm);
  }

  private nextStepsCard(...content: HTMLElement[]): HTMLElement {
    return h('section', { class: 'hub-next-steps hub-ask', 'aria-label': m.hub_next_steps_title() },
      h('h3', { class: 'hub-ask__head' }, icon('bx-right-arrow-alt'), m.hub_next_steps_title()), ...content);
  }

  /** The toggle above a round's answer that shows or hides its draft and the views. */
  private renderRoundToggle(round: RoundParts, draftId: string, open: boolean): HTMLElement {
    const speaker = round.draft?.author || CORTEX;
    const toggle = h('button', { type: 'button', class: 'hub-round__toggle', 'aria-expanded': open ? 'true' : 'false' },
      icon(open ? 'bx-chevron-up' : 'bx-chevron-down'), m.hub_round_toggle({ speaker, names: nameList(round.views.map((v) => v.author)) }));
    toggle.addEventListener('click', () => {
      if (open) this.openRounds.delete(draftId);
      else this.openRounds.add(draftId);
      this.renderContent();
    });
    return toggle;
  }

  /**
   * Under a round without an answer: whom the speaker waits for, that it is putting the answer
   * together, or, when nothing runs and the round is the last thing in the chat, "Finish the answer".
   */
  private renderRoundTail(round: RoundParts, draftId: string): HTMLElement | null {
    const speaker = round.draft?.author || CORTEX;
    const running = round.views.filter((v) => inProgress(v.status));
    if (running.length) return h('div', { class: 'hub-round__status', role: 'status' }, m.hub_round_waiting({ speaker, names: nameList(running.map((v) => v.author)) }));
    if (round.final && inProgress(round.final.status)) return h('div', { class: 'hub-round__status', role: 'status' }, m.hub_round_writing({ speaker }));
    const wentOn = this.messages.slice(this.messages.indexOf(round.lastPart) + 1).some((x) => x.role === 'user');
    if (!round.draft || wentOn) return null;
    const finish = h('button', { type: 'button', class: 'hub-round__finish' }, icon('bx-check-double'), m.hub_round_finish());
    finish.addEventListener('click', () => void this.finishRound(draftId, finish));
    return this.nextStepsCard(finish);
  }

  /** ' is-new' the first time the chat draws `key`, so only that pops in; '' after. */
  private fresh(key: string): string {
    if (this.shown.has(key)) return '';
    this.shown.add(key);
    return ' is-new';
  }

  /** ContentTrail's "Active skill" pills at the top of a reply: the skill the person picked, then those the reply said it drew on. */
  private skillPills(message: ChatMessage): HTMLElement | null {
    const picked = message.skillId ? this.skills.find((s) => s.id === message.skillId)?.name : undefined;
    const names: string[] = [];
    for (const name of [...(picked ? [picked] : []), ...(message.activeSkills ?? [])]) {
      if (!names.some((n) => n.toLowerCase() === name.toLowerCase())) names.push(name);
    }
    if (!names.length) return null;
    return h('div', { class: 'hub-skill-pills' }, ...names.map((name) =>
      h('span', { class: 'hub-skill-pill' }, icon('bx-target-lock'), h('span', { class: 'hub-skill-pill__label' }, m.hub_msg_skill_active()), name)));
  }

  /**
   * The question card of a reply that ends with a question and 2–3 options: numbered rows (a
   * click or the row's number key answers), the recommended one first and marked, a field for an
   * own answer and Skip, which hands the choice back to the agent.
   */
  /** The Roadmap ideas a reply or a note proposed, to take as ideas or dismiss; null when it has none. */
  private roadmapIdeasCard(message: ChatMessage): HTMLElement | null {
    if (!message.roadmapIdeas?.length || !this.projectId) return null;
    return renderRoadmapIdeas(message, {
      client: this.o.client,
      projectId: this.projectId,
      onChange: (updated) => {
        this.messages = this.messages.map((x) => (x.id === updated.id ? updated : x));
        this.renderContent();
      },
      openRoadmap: () => {
        window.location.hash = '#/roadmap'; // i18n-ignore: a route
      },
    });
  }

  private renderAsk(message: ChatMessage, choice: ReturnType<typeof extractOptions>): HTMLElement {
    const questions = choice.questions?.length ? choice.questions : [{ lead: choice.lead, options: choice.options, question: choice.question }];
    const total = questions.length;
    const page = Math.min(Math.max(0, this.askPages.get(message.id) ?? 0), total - 1);
    const current = questions[page]!;
    const answers = this.askAnswers.get(message.id) ?? new Map<number, string>();
    // After a question a reply to the person names the option it recommends first (chatFrame.ts
    // OPTIONS_RULES); a teammate an agent brought in and a task step were not asked to.
    const recommends = current.question && (!message.invitedBy || message.invitedBy === 'person') && !message.taskId;
    const submitMulti = () => {
      const lines = questions.map((q, idx) => {
        const picked = answers.get(idx) ?? q.options[0] ?? '';
        return `${idx + 1}. ${q.lead}: ${picked}`;
      });
      this.askPages.delete(message.id);
      this.askAnswers.delete(message.id);
      void this.send(lines.join('\n'));
    };
    const pickOption = (value: string) => {
      if (total <= 1) {
        void this.send(value);
        return;
      }
      answers.set(page, value);
      this.askAnswers.set(message.id, answers);
      if (page < total - 1) {
        this.askPages.set(message.id, page + 1);
        this.renderContent();
      } else {
        submitMulti();
      }
    };
    const selectedAnswer = answers.get(page);
    const rows = current.options.map((option, at) => {
      const recommended = recommends && at === 0;
      const isSelected = selectedAnswer === option || (selectedAnswer === undefined && recommended && total > 1);
      const row = h('button', {
        type: 'button',
        class: `hub-ask__option${recommended ? ' hub-ask__option--recommended' : ''}${isSelected ? ' is-selected' : ''}`,
        'data-ask-key': String(at + 1),
      },
      h('span', { class: 'hub-ask__num', 'aria-hidden': 'true' }, String(at + 1)),
      formatAskOption(option),
      recommended ? h('span', { class: 'hub-ask__badge' }, m.hub_ask_recommended()) : null);
      row.addEventListener('click', () => pickOption(option));
      return h('li', {}, row);
    });
    const own = h('input', { type: 'text', class: 'hub-ask__input', placeholder: m.hub_ask_own_placeholder(), 'aria-label': m.hub_ask_own_placeholder() }) as HTMLInputElement;
    own.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.isComposing || !own.value.trim()) return;
      event.preventDefault();
      pickOption(own.value.trim());
    });
    const consult = this.renderConsultButtons(current.lead, current.options, () => {
      this.consultingAskMessageId = message.id;
    });
    const skip = h('button', { type: 'button', class: 'hub-ask__skip' }, m.hub_ask_skip());
    skip.addEventListener('click', () => {
      if (total > 1 && page < total - 1) {
        this.askPages.set(message.id, page + 1);
        this.renderContent();
        return;
      }
      void this.send(m.hub_ask_skip_message());
    });
    let continueBtn: HTMLElement | null = null;
    if (total > 1) {
      const cont = h('button', { type: 'button', class: 'hub-ask__continue', 'data-ask-continue': '' }, m.hub_ask_continue(), ' ↵');
      cont.addEventListener('click', () => {
        const custom = own.value.trim();
        if (custom) {
          pickOption(custom);
          return;
        }
        const currentPick = answers.get(page) ?? current.options[0];
        if (currentPick) pickOption(currentPick);
      });
      continueBtn = cont;
    }
    let pager: HTMLElement | null = null;
    if (total > 1) {
      const prev = h('button', {
        type: 'button',
        class: 'hub-ask__nav',
        'data-ask-prev': '',
        disabled: page <= 0,
        title: m.hub_ask_prev_question(),
        'aria-label': m.hub_ask_prev_question(),
      }, icon('bx-left-arrow-alt'));
      prev.addEventListener('click', () => {
        if (page <= 0) return;
        this.askPages.set(message.id, page - 1);
        this.renderContent();
      });
      const next = h('button', {
        type: 'button',
        class: 'hub-ask__nav',
        'data-ask-next': '',
        disabled: page >= total - 1,
        title: m.hub_ask_next_question(),
        'aria-label': m.hub_ask_next_question(),
      }, icon('bx-right-arrow-alt'));
      next.addEventListener('click', () => {
        if (page >= total - 1) return;
        this.askPages.set(message.id, page + 1);
        this.renderContent();
      });
      pager = h('div', { class: 'hub-ask__pager' },
        prev,
        h('span', { class: 'hub-ask__step' }, `${page + 1}/${total}`),
        next);
    }
    return h('section', { class: 'hub-ask', 'aria-label': current.lead },
      h('div', { class: 'hub-ask__head' }, icon('bx-help-circle'), h('span', { class: 'hub-ask__question' }, current.lead), pager),
      h('ol', { class: 'hub-ask__options' }, ...rows),
      h('div', { class: 'hub-ask__own' }, h('span', { class: 'hub-ask__num', 'aria-hidden': 'true' }, String(rows.length + 1)), own, consult, skip, continueBtn));
  }

  /**
   * A reply's steps, as Claude Code lists them: while it works, its latest step, its working time and
   * Stop; once it is done, one closed line with the count and the time it took. Either opens the list.
   */
  private renderTrail(message: ChatMessage): HTMLElement {
    const steps = this.trails.get(message.id) ?? [];
    const running = message.status === 'running';
    const key = `${message.id}:${running ? 'live' : 'done'}`;
    const open = this.openTrails.has(key) && steps.length > 0;
    const time = h('span', { class: 'hub-trail__time' });
    if (running) {
      time.dataset.elapsed = message.createdAt;
      time.textContent = elapsedText(message.createdAt) ?? '';
      this.startTrailClock();
    } else time.textContent = elapsedText(message.createdAt, Date.parse(message.completedAt ?? message.createdAt)) ?? '';
    const latest = steps.at(-1);
    const label = running
      ? [latest ? null : h('span', { class: 'hub-typing__dots', 'aria-hidden': 'true' }, h('span', {}), h('span', {}), h('span', {})),
        h('span', { class: 'hub-typing__text' }, ...(latest ? [icon('bx-cog', 'bx-spin'), latest] : [m.hub_msg_thinking()]))]
      : [h('span', { class: 'hub-trail__summary' }, m.hub_trail_steps({ count: steps.length }), time.textContent ? ` · ${time.textContent}` : '')];
    const chevron = steps.length ? icon('bx-chevron-down', 'hub-trail__chevron') : null;
    const head = steps.length
      ? h('button', { type: 'button', class: 'hub-trail__head', 'aria-expanded': String(open), 'aria-label': open ? m.hub_trail_collapse() : m.hub_trail_expand() }, ...label, running ? time : null, chevron)
      : h('div', { class: 'hub-trail__head' }, ...label, running ? time : null);
    const list = h('ol', { class: 'hub-trail__steps', hidden: !open },
      ...steps.map((step, i) => h('li', { class: 'hub-trail__step' }, running && i === steps.length - 1 ? icon('bx-loader-alt', 'bx-spin') : icon('bx-check'), step)));
    const trail = h('div', { class: `hub-trail${running ? ' hub-typing' : ''}${open ? ' is-open' : ''}`, 'data-trail': message.id }, head);
    if (running) {
      const stop = h('button', { type: 'button', class: 'hub-typing__stop' }, icon('bx-stop-circle'), m.hub_msg_stop());
      // A view's own Stop skips that view; the round goes on with the others.
      stop.addEventListener('click', () => void this.stop(message.round?.step === 'view' ? message.id : undefined));
      trail.appendChild(stop);
    }
    trail.appendChild(list);
    if (steps.length) head.addEventListener('click', (event) => {
      // Inside a reply that types in, opening the steps does not also hurry the typing.
      event.stopPropagation();
      const opening = !this.openTrails.has(key);
      if (opening) this.openTrails.add(key);
      else this.openTrails.delete(key);
      list.hidden = !opening;
      trail.classList.toggle('is-open', opening);
      head.setAttribute('aria-expanded', String(opening));
      head.setAttribute('aria-label', opening ? m.hub_trail_collapse() : m.hub_trail_expand());
    });
    return trail;
  }

  private startTrailClock(): void {
    this.trailClock ??= setInterval(() => {
      const clocks = this.content.querySelectorAll<HTMLElement>('[data-elapsed]');
      if (!clocks.length) {
        clearInterval(this.trailClock);
        this.trailClock = undefined;
        return;
      }
      for (const clock of clocks) clock.textContent = elapsedText(clock.dataset.elapsed) ?? '';
    }, 1000);
  }

  /** `shown`: the text to show in place of the whole reply (its question card shows the rest). */
  private renderBubble(message: ChatMessage, shown?: string): HTMLElement {
    const bubble = h('div', { class: 'hub-bubble' });
    const stopButton = () => {
      const stop = h('button', { type: 'button', class: 'hub-typing__stop' }, icon('bx-stop-circle'), m.hub_msg_stop());
      // A view's own Stop skips that view; the round goes on with the others.
      stop.addEventListener('click', () => void this.stop(message.round?.step === 'view' ? message.id : undefined));
      return stop;
    };
    if (message.status === 'running') {
      bubble.appendChild(this.renderTrail(message));
      return bubble;
    }
    if (message.status === 'waiting') {
      bubble.appendChild(h('div', { class: 'hub-waiting' }, icon('bx-time-five'), h('span', { class: 'hub-waiting__text' }, waitingText(message)), stopButton()));
      return bubble;
    }
    if (this.typer.waiting(message.id)) {
      bubble.appendChild(h('div', { class: 'hub-typing' },
        h('span', { class: 'hub-typing__dots', 'aria-hidden': 'true' }, h('span', {}), h('span', {}), h('span', {})),
        h('span', { class: 'hub-typing__text' }, m.hub_msg_writing())));
      return bubble;
    }
    if (this.trails.get(message.id)?.length) bubble.appendChild(this.renderTrail(message));
    if (message.content) {
      const pills = this.skillPills(message);
      if (pills) bubble.appendChild(pills);
      const body = h('div', {});
      // The only innerHTML on the page: model output rendered by chatMarked, which escapes raw HTML.
      body.innerHTML = renderChatMarkdown(shown ?? message.content);
      this.tagMentionsIn(body);
      bubble.appendChild(body);
      if (this.typer.has(message.id)) {
        bubble.classList.add('is-typing-in');
        bubble.title = m.hub_msg_show_all();
        body.setAttribute('aria-busy', 'true');
        bubble.addEventListener('click', () => this.typer.skip(message.id));
        this.typer.attach(message.id, body);
        return bubble;
      }
      if (this.voice.supported) {
        const speak = h('button', { type: 'button', class: 'hub-speak-btn', 'data-speak': message.id });
        speak.addEventListener('click', () => this.voice.toggle(message.id, speechText(renderChatMarkdown(message.content))));
        this.renderSpeakButton(speak);
        bubble.appendChild(speak);
      }
      const copy = h('button', { type: 'button', class: 'hub-copy-btn', title: m.common_copy(), 'aria-label': m.hub_msg_copy_reply() }, icon('bx-copy'));
      copy.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(stripReplyControlTags(message.content));
          copy.replaceChildren(icon('bx-check'));
          setTimeout(() => copy.replaceChildren(icon('bx-copy')), 1500);
        } catch {
          this.toast(m.hub_msg_clipboard_unavailable());
        }
      });
      bubble.appendChild(copy);
    }
    if (message.status === 'failed') bubble.appendChild(h('p', { class: 'hub-bubble__error' }, replyError(message)));
    if (message.status === 'cancelled') bubble.appendChild(h('p', { class: 'hub-bubble__note' }, m.hub_msg_stopped()));
    return bubble;
  }

  /** The sign-in card of the last reply when it failed because its CLI is not signed in (hubSignIn.ts). */
  private signInCard(message: ChatMessage, index: number): HTMLElement | null {
    if (message.status !== 'failed' || message.failure?.kind !== 'auth' || !isSetupProvider(message.provider)) return null;
    const question = this.messages.slice(0, index).reverse().find((earlier) => earlier.role === 'user');
    const failedAt = Date.parse(message.completedAt ?? message.createdAt);
    return renderSignInCard(cliSignIns(this.o.client), message.provider, PROVIDER_LABEL[message.provider]!, failedAt, question ? () => void this.send(question.content) : null);
  }

  /** The card of an agent Cortex proposed, or a teammate to turn on (hubAgentProposal.ts); the agent joins the hub's team at once. */
  private renderAgentProposal(message: ChatMessage): HTMLElement {
    return renderAgentProposal(message, {
      client: this.o.client,
      team: () => this.agents,
      skills: () => this.skills,
      projectId: () => this.projectId,
      onChange: (updated, agent) => {
        this.messages = this.messages.map((m) => (m.id === updated.id ? updated : m));
        if (agent) this.agents = this.agents.some((a) => a.id === agent.id) ? this.agents.map((a) => (a.id === agent.id ? agent : a)) : [...this.agents, agent];
        this.renderContent();
        if (agent) this.toast(updated.agentProposal?.activate ? m.hub_agent_activated_toast({ name: agent.name }) : m.hub_agent_created_toast({ name: agent.name }), true);
      },
      openAgent: (agentId) => this.o.openAgent?.(agentId),
      toast: (text) => this.toast(text),
    });
  }

  /** The card of an "Open project" launch recipe proposed in the reply (hubLaunchProposal.ts). */
  private renderLaunchRecipeProposal(message: ChatMessage): HTMLElement {
    return renderLaunchRecipeProposal(message, {
      client: this.o.client,
      onChange: (updated, openModal) => {
        this.messages = this.messages.map((m) => (m.id === updated.id ? updated : m));
        this.renderContent();
        if (updated.launchRecipeProposal?.applied) {
          this.toast(m.launch_recipe_proposal_applied(), true);
          if (openModal) this.o.openLaunchModal?.();
        }
      },
      openLaunchModal: () => this.o.openLaunchModal?.(),
      toast: (text) => this.toast(text),
    });
  }

  /** The card of a workflow proposed in the reply (hubWorkflowProposal.ts). */
  private renderWorkflowProposal(message: ChatMessage): HTMLElement {
    return renderWorkflowProposal(message, {
      client: this.o.client,
      onChange: (updated, openKey) => {
        this.messages = this.messages.map((m) => (m.id === updated.id ? updated : m));
        this.renderContent();
        if (updated.workflowProposal?.savedKey) {
          this.toast(m.hub_workflow_proposal_saved_toast({ name: updated.workflowProposal.workflow.name }), true);
          if (openKey) window.location.hash = `#/workflows/${encodeURIComponent(openKey)}`; // i18n-ignore
        }
      },
      openWorkflow: (key) => {
        window.location.hash = `#/workflows/${encodeURIComponent(key)}`; // i18n-ignore
      },
      toast: (text) => this.toast(text),
    });
  }

  /** The card of a settings change the reply's agent proposed (hubSettingsProposal.ts). */
  private renderSettingsProposal(message: ChatMessage): HTMLElement {
    return renderSettingsProposal(message, {
      client: this.o.client,
      onChange: (updated) => {
        this.messages = this.messages.map((m) => (m.id === updated.id ? updated : m));
        this.renderContent();
        if (updated.settingsProposal?.applied) this.toast(m.hub_settings_proposal_applied(), true);
      },
      toast: (text) => this.toast(text),
    });
  }

  /** Institutional memory card (`orqestria-learn`, hubLearnProposal.ts). */
  private renderLearnProposal(message: ChatMessage): HTMLElement {
    return renderLearnProposal(message, {
      client: this.o.client,
      onChange: (updated) => {
        this.messages = this.messages.map((msg) => (msg.id === updated.id ? updated : msg));
        this.renderContent();
        if (updated.learnProposal?.applied) {
          this.toast(m.hub_learn_applied(), true);
          if (this.projectId && updated.learnProposal.savedSkillId) {
            void this.o.client.skills(this.projectId).then((list) => {
              this.skills = list;
            }).catch(() => undefined);
          }
        }
      },
      openSkill: (skillId) => {
        revealSkill(skillId);
        window.location.hash = '#/skills'; // i18n-ignore
      },
      toast: (text) => this.toast(text),
    });
  }

  /** The messages a card brings into its work item, as Cortex chose them; each shows its message in the chat. */
  private renderCardContext(proposal: WorkItemProposal): HTMLElement | null {
    const chosen = (proposal.context ?? []).flatMap((c) => {
      const x = this.messages.find((y) => y.id === c.messageId);
      return x ? [{ x, why: c.why }] : [];
    });
    if (!chosen.length) return null;
    return h('details', { class: 'hub-proposal__context' },
      h('summary', {}, icon('bx-message-square-detail'), m.hub_proposal_context_count({ count: chosen.length })),
      h('ul', {}, ...chosen.map(({ x, why }) => {
        const show = h('button', { type: 'button', class: 'hub-proposal__context-item', title: m.hub_proposal_context_show() },
          h('strong', {}, x.role === 'user' ? m.hub_proposal_context_person() : x.author || CORTEX), `: ${why || (x.role === 'user' ? m.hub_proposal_context_request() : m.hub_proposal_context_proposed())}`);
        show.addEventListener('click', () => this.focusMessage(x.id));
        return h('li', {}, show);
      })));
  }

  private renderProposals(message: ChatMessage): HTMLElement {
    const grid = h('div', { class: `hub-proposals${this.fresh(`${message.id}:proposals`)}` });
    message.proposals.forEach((proposal: WorkItemProposal, index) => {
      // The teammate it names, or the one Cortex picks by role; none while the pick runs, or when the board's rules decide.
      const lead = this.agent(proposal.leadAgentId ?? null);
      const card = h('div', { class: `hub-proposal${proposal.workItemId ? ' is-created' : ''}` },
        h('div', { class: 'hub-proposal__chips' },
          h('span', { class: 'hub-proposal__chip', 'data-type': proposal.type }, proposalWord(proposal.type)),
          h('span', { class: 'hub-proposal__chip hub-proposal__chip--priority', 'data-priority': proposal.priority }, proposalWord(proposal.priority)),
          proposal.workflow ? h('span', { class: 'hub-proposal__chip' }, icon('bx-git-branch'), proposal.workflow) : null),
        h('div', { class: 'hub-proposal__title' }, proposal.title),
        proposal.description ? h('div', { class: 'hub-proposal__text' }, proposal.description) : null,
        lead ? h('div', { class: 'hub-proposal__lead' }, h('span', { class: 'hub-proposal__lead-img' }, portrait(lead)), m.hub_proposal_lead({ name: lead.name })) : null,
        proposal.dependsOn?.length ? h('div', { class: 'hub-proposal__deps' }, icon('bx-link'), m.hub_proposal_waits_for({ titles: nameList(proposal.dependsOn) })) : null,
        proposal.workItemId && proposal.waitingFor?.length ? h('div', { class: 'hub-proposal__waiting' }, icon('bx-time-five'), m.hub_proposal_missing({ titles: nameList(proposal.waitingFor) })) : null,
        this.renderCardContext(proposal),
        proposal.acceptance.length
          ? h('details', { class: 'hub-proposal__accept' },
            h('summary', {}, m.hub_proposal_acceptance_count({ count: proposal.acceptance.length })),
            h('ul', {}, ...proposal.acceptance.map((a) => h('li', {}, a))))
          : null);
      if (proposal.workItemId) {
        const open = h('button', { type: 'button', class: 'hub-proposal__open' }, icon('bx-check-circle'), m.hub_proposal_open());
        open.addEventListener('click', () => this.o.openWorkItem(proposal.workItemId!));
        card.appendChild(open);
      } else {
        const create = h('button', { type: 'button', class: 'hub-proposal__create' }, icon('bx-plus'), m.hub_proposal_add());
        create.addEventListener('click', () => void this.createProposal(message, index, create));
        card.appendChild(create);
      }
      grid.appendChild(card);
    });
    return grid;
  }

  // ------------------------------------------------------------------ Agent and skill completion

  private mentionCandidates(): Array<ServerAgent | SkillInfo | { kind: 'command'; name: string; description: string }> {
    if (!this.mention) return [];
    const q = normalizeText(this.mention.query);
    if (this.mention.trigger === '/') {
      const commands = this.mention.start === 0 && (!q || 'learn'.startsWith(q)) // i18n-ignore: slash command identifier
        ? [{ kind: 'command' as const, name: 'learn', description: m.hub_command_learn_desc() }] // i18n-ignore
        : [];
      const skills = this.skills
        .filter((s) => s.usable && (!q || normalizeText(`${s.name} ${s.description}`).includes(q)))
        .slice(0, Math.max(0, 8 - commands.length));
      return q ? [...commands, ...skills] : [...skills, ...commands];
    }
    return this.activeAgents().filter((a) => !q || normalizeText(a.name).startsWith(q) || normalizeText(`${a.name} ${a.role} ${specialistRole(a)}`).includes(q)).slice(0, 8);
  }

  private updateMention(): void {
    const caret = this.input.selectionStart ?? this.input.value.length;
    const agentQuery = mentionQuery(this.input.value, caret);
    const trigger = agentQuery ? '@' : '/';
    const found = agentQuery ?? mentionQuery(this.input.value, caret, '/');
    if (!found) return this.closeMention();
    const keep = this.mention && this.mention.start === found.start && this.mention.query === found.query && this.mention.trigger === trigger;
    this.mention = { ...found, trigger, active: keep ? this.mention!.active : 0 };
    if (!this.mentionCandidates().length) return this.closeMention();
    this.renderMention();
  }

  private closeMention(): void {
    if (!this.mention && this.mentionBox.hidden) return;
    this.mention = null;
    this.mentionBox.hidden = true;
    this.mentionBox.replaceChildren();
  }

  /** Arrow keys move, Enter or Tab picks, Escape closes (ContentTrail's mention hint). */
  private handleMentionKey(event: KeyboardEvent): boolean {
    const items = this.mentionCandidates();
    if (!this.mention || !items.length) return false;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      this.mention.active = (this.mention.active + step + items.length) % items.length;
      this.renderMention();
      return true;
    }
    if ((event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      this.pickMention(items[this.mention.active] ?? items[0]!);
      return true;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.closeMention();
      return true;
    }
    return false;
  }

  private pickMention(agent: ServerAgent | SkillInfo | { kind: 'command'; name: string; description: string }): void {
    if (!this.mention) return;
    const caret = this.input.selectionStart ?? this.input.value.length;
    const before = this.input.value.slice(0, this.mention.start);
    const after = this.input.value.slice(caret).replace(/^\S*/, '');
    const inserted = `${this.mention.trigger}${agent.name} `;
    this.input.value = `${before}${inserted}${after.replace(/^ /, '')}`;
    this.saveDraft();
    const at = before.length + inserted.length;
    this.input.setSelectionRange(at, at);
    if ('usable' in agent) this.selectSkill(agent.id);
    else if ('kind' in agent && agent.kind === 'command') this.selectSkill(null);
    this.closeMention();
    this.autoGrow();
    this.renderSendState();
    this.input.focus({ preventScroll: true });
  }

  private renderMention(): void {
    const items = this.mentionCandidates();
    const working = this.o.workingAgentIds();
    const list = h('div', { class: 'hub-mention__list' });
    const isSlashCommand = (
      entry: ServerAgent | SkillInfo | { kind: 'command'; name: string; description: string },
    ): entry is { kind: 'command'; name: string; description: string } => 'kind' in entry && entry.kind === 'command';
    items.forEach((agent, i) => {
      let avatarNode: HTMLElement;
      let roleText: string;
      let nameText: string;
      if (isSlashCommand(agent)) {
        avatarNode = icon('bx-bulb');
        roleText = agent.description;
        nameText = `/${agent.name}`;
      } else if ('usable' in agent) {
        avatarNode = icon('bx-extension');
        roleText = agent.description || agent.origin;
        nameText = agent.name;
      } else {
        avatarNode = portrait(agent);
        roleText = working.has(agent.id) ? m.hub_composer_mention_working({ role: specialistRole(agent) }) : specialistRole(agent);
        nameText = agent.name;
      }
      const item = h('button', { type: 'button', class: `hub-mention__item${i === this.mention!.active ? ' is-active' : ''}`, role: 'option', 'aria-selected': i === this.mention!.active ? 'true' : 'false', tabindex: -1 },
        h('span', { class: 'hub-mention__avatar' }, avatarNode),
        h('span', { class: 'hub-mention__info' },
          h('span', { class: 'hub-mention__name' }, nameText),
          h('span', { class: 'hub-mention__role' }, roleText)));
      // mousedown, not click: the textarea keeps its focus and caret.
      item.addEventListener('mousedown', (event) => {
        event.preventDefault();
        this.pickMention(agent);
      });
      list.appendChild(item);
    });
    const onlyCommands = this.mention?.trigger === '/' && items.every((entry) => 'kind' in entry && entry.kind === 'command');
    const label = this.mention?.trigger === '/' ? (onlyCommands ? m.hub_commands_title() : m.hub_skills_title()) : m.hub_composer_pick_agent();
    this.mentionBox.setAttribute('aria-label', label);
    this.mentionBox.replaceChildren(
      h('div', { class: 'hub-mention__header' }, icon(this.mention?.trigger === '/' ? (onlyCommands ? 'bx-bulb' : 'bx-extension') : 'bx-at'), label),
      list,
      h('div', { class: 'hub-mention__hint' }, h('kbd', {}, '↑'), h('kbd', {}, '↓'), m.hub_composer_mention_move(), h('kbd', {}, '↵'), m.hub_composer_mention_pick(), h('kbd', {}, 'Esc'), m.hub_composer_mention_close())); // i18n-ignore: Esc is the key's name
    this.mentionBox.hidden = false;
  }

  /** Known agent references open the editor without changing the composer's draft. */
  private withMentionTags(text: string): Array<Node | string> {
    const parts: Array<Node | string> = [];
    let at = 0;
    for (const hit of findAgentReferences(text, this.agents)) {
      if (hit.start > at) parts.push(text.slice(at, hit.start));
      parts.push(this.mentionTag(hit.agent, text.slice(hit.start, hit.end)));
      at = hit.end;
    }
    if (at < text.length) parts.push(text.slice(at));
    return parts;
  }

  /** Text nodes only: code and existing interactive controls are never rewritten. */
  private tagMentionsIn(root: HTMLElement): void {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.parentElement?.closest('code, pre, a, button, input, textarea, select, [contenteditable]') && node.nodeValue?.trim()) nodes.push(node as Text);
    }
    for (const node of nodes) {
      const parts = this.withMentionTags(node.nodeValue ?? '');
      if (parts.length > 1 || typeof parts[0] !== 'string') node.replaceWith(...parts);
    }
  }

  private mentionTag(agent: ServerAgent, text: string): HTMLElement {
    const label = m.hub_open_agent_editor({ name: agent.name });
    const tag = h('button', { type: 'button', class: 'hub-mention-tag', title: label, 'aria-label': label },
      h('span', { class: 'hub-mention-tag__avatar', 'aria-hidden': 'true' }, portrait(agent)), h('strong', {}, text));
    tag.addEventListener('click', event => {
      // A reference inside a revealing reply must not trigger the bubble's "show all" action.
      event.stopPropagation();
      this.o.openAgent?.(agent.id);
    });
    return tag;
  }

  private renderToolbar(): void {
    const agent = this.agent(this.agentId);
    const agentButton = h('button', { type: 'button', class: 'hub-tool__btn', 'aria-haspopup': 'menu', 'aria-expanded': this.menu === 'agent' ? 'true' : 'false', title: m.hub_composer_who_answers() },
      agent ? h('span', { class: 'hub-tool__thumb' }, portrait(agent)) : icon('bxs-magic-wand'),
      h('span', {}, agent ? agent.name : CORTEX), icon('bx-chevron-up', 'hub-tool__chev'));
    agentButton.addEventListener('click', () => this.setMenu(this.menu === 'agent' ? null : 'agent'));
    const agentTool = h('div', { class: 'hub-tool' }, agentButton);
    if (this.menu === 'agent') agentTool.appendChild(this.agentMenu());

    const skill = this.skillId ? this.skills.find((s) => s.id === this.skillId) : null;
    const skillButton = h('button', { type: 'button', class: 'hub-tool__btn', 'aria-haspopup': 'menu', 'aria-expanded': this.menu === 'skill' ? 'true' : 'false', title: m.hub_composer_skill_title() },
      icon('bx-extension'), h('span', {}, skill ? skill.name : m.hub_composer_skill()), icon('bx-chevron-up', 'hub-tool__chev'));
    skillButton.addEventListener('click', () => this.setMenu(this.menu === 'skill' ? null : 'skill'));
    const skillTool = h('div', { class: 'hub-tool hub-composer-desktop' }, skillButton);
    if (this.menu === 'skill') skillTool.appendChild(this.skillMenu());

    // The agent's preference is shared with its editor; Cortex keeps its separate conversation choice.
    let modelTool: HTMLElement | null = null;
    {
      const choice = this.cortexModel;
      const modelButton = h('button', { type: 'button', class: 'hub-tool__btn', 'aria-haspopup': 'menu', 'aria-expanded': this.menu === 'model' ? 'true' : 'false', title: m.hub_composer_model_title() },
        icon('bx-brain'),
        h('span', {}, agent ? agentModelButtonLabel(agent) : choice ? this.choiceLabel() : m.hub_model_auto()),
        icon('bx-chevron-up', 'hub-tool__chev'));
      modelButton.addEventListener('click', () => this.setMenu(this.menu === 'model' ? null : 'model'));
      modelTool = h('div', { class: 'hub-tool' }, modelButton);
      if (this.menu === 'model') modelTool.appendChild(agent ? this.agentModelMenu(agent) : this.modelMenu());
    }
    const level = autonomyLevels().find((a) => a.value === this.autonomy)!;
    const quick = this.workMode === 'quick' ? workModes().find((w) => w.value === 'quick')! : null;
    const autonomyButton = h('button', { type: 'button', class: 'hub-tool__btn', 'aria-haspopup': 'menu', 'aria-expanded': this.menu === 'autonomy' ? 'true' : 'false', title: m.hub_autonomy_button_title() },
      icon(quick?.icon ?? level.icon), h('span', {}, quick ? `${m.hub_work_mode_quick_short()} · ${level.label}` : level.label), icon('bx-chevron-up', 'hub-tool__chev')); // i18n-ignore: a separator between two translated labels
    autonomyButton.addEventListener('click', () => this.setMenu(this.menu === 'autonomy' ? null : 'autonomy'));
    const autonomyTool = h('div', { class: 'hub-tool' }, autonomyButton);
    if (this.menu === 'autonomy') autonomyTool.appendChild(this.autonomyMenu());
    this.toolbarLeft.replaceChildren(agentTool, skillTool, ...(modelTool ? [modelTool] : []), autonomyTool);
  }

  /** Saves only the changed preference; the agent's identity and inactive manual settings stay intact. */
  private agentModelMenu(agent: ServerAgent): HTMLElement {
    const projectId = this.projectId;
    let provider = agent.provider as Provider;
    const picker = createModelPicker({ provider, preferredModel: agent.preferredModel, preferredEffort: agent.preferredEffort,
      fallbackModels: agent.fallbackModels ?? [], modelSelection: agent.modelSelection ?? null },
    { adaptive: true, compact: true, loadModels: provider => this.o.client.providerModels(provider), loadHealth: () => this.o.client.providerHealth() });
    const providerSelect = h('select', { class: 'hub-agent-model__provider', 'aria-label': m.team_field_cli() },
      ...Object.entries(PROVIDER_LABEL).map(([id, label]) => h('option', { value: id }, label)));
    providerSelect.value = provider;
    providerSelect.addEventListener('change', () => {
      provider = providerSelect.value as Provider;
      picker.setProvider(provider);
    });
    const error = h('p', { class: 'cai-error', role: 'alert' });
    const save = h('button', { type: 'button', class: 'cai-button cai-button--dark', disabled: this.modelSettingsSaving.has(agent.id) }, m.common_save());
    const details = picker.preferred.querySelector('details')!;
    details.append(picker.selection, h('p', { class: 'cai-field__hint' }, m.model_selection_future_tasks()));
    const menu = h('div', { class: 'hub-menu hub-menu--model hub-agent-model', role: 'group', 'aria-label': m.model_selection_label() },
      picker.effort, providerSelect, picker.preferred, details, picker.note, error, save);
    save.addEventListener('click', async () => {
      if (this.modelSettingsSaving.has(agent.id)) return;
      const problem = picker.problem();
      if (problem) { error.textContent = problem; return; }
      save.disabled = true;
      this.modelSettingsSaving.add(agent.id);
      const selected = picker.value();
      try {
        const updated = await this.o.client.updateAgent(agent.id, {
          ...(provider !== agent.provider ? { provider, fallbackModels: selected.fallbackModels, preferredModel: selected.preferredModel, preferredEffort: selected.preferredEffort } : {}),
          modelSelection: selected.modelSelection,
          ...(selected.modelSelection === 'manual' || selected.modelSelection === null ? { preferredModel: selected.preferredModel, preferredEffort: selected.preferredEffort } : {}),
        });
        this.agents = this.agents.map(current => current.id === updated.id ? { ...current, ...updated } : current);
        if (this.projectId === projectId && this.agentId === agent.id) { this.setMenu(null); this.renderAll(); }
      } catch (err) {
        error.textContent = err instanceof Error ? err.message : String(err);
        save.disabled = false;
      } finally {
        this.modelSettingsSaving.delete(agent.id);
        if (this.projectId === projectId && this.agentId === agent.id && !menu.isConnected && this.menu === 'model') this.renderToolbar();
      }
    });
    return menu;
  }

  private autonomyMenu(): HTMLElement {
    const menu = h('div', { class: 'hub-menu hub-menu--autonomy', role: 'menu' }, h('div', { class: 'hub-menu__title' }, m.hub_autonomy_title()));
    for (const level of autonomyLevels()) {
      menu.appendChild(this.menuItem({
        avatar: h('span', { class: 'hub-menu__avatar hub-menu__avatar--icon' }, icon(level.icon)),
        name: level.label,
        sub: level.text,
        selected: this.autonomy === level.value,
        onClick: () => {
          this.autonomy = level.value;
          try {
            localStorage.setItem(AUTONOMY_KEY, level.value);
            if (this.projectId) localStorage.setItem(`${AUTONOMY_KEY}.${this.projectId}`, level.value);
          } catch {
            // private mode: it lasts for this page
          }
          this.setMenu(null);
          this.input.focus({ preventScroll: true });
        },
      }));
    }
    menu.appendChild(h('div', { class: 'hub-menu__title' }, m.hub_work_mode_title()));
    for (const mode of workModes()) {
      menu.appendChild(this.menuItem({
        avatar: h('span', { class: 'hub-menu__avatar hub-menu__avatar--icon' }, icon(mode.icon)),
        name: mode.label,
        sub: mode.text,
        selected: this.workMode === mode.value,
        onClick: () => {
          this.workMode = mode.value;
          try { localStorage.setItem(WORK_MODE_KEY, mode.value); } catch { /* private mode: it lasts for this page */ }
          this.setMenu(null);
          this.input.focus({ preventScroll: true });
        },
      }));
    }
    return menu;
  }

  // ------------------------------------------------------------------ tasks

  /** The waiting tasks not closed with their X. */
  private waitingTasks(): ChatTask[] {
    return this.tasks.filter((t) => !t.dismissed && (t.status === 'choosing' || Boolean(t.question)));
  }

  /** The latest task not closed with its X, or the selected waiting task when several wait. */
  private pinnedTask(): ChatTask | null {
    const waiting = this.waitingTasks();
    if (waiting.length > 1) {
      const idx = Math.min(Math.max(0, this.taskPage), waiting.length - 1);
      return waiting[waiting.length - 1 - idx] ?? waiting[waiting.length - 1]!;
    }
    return [...this.tasks].reverse().find((t) => !t.dismissed) ?? null;
  }

  /** A teammate's portrait by name; Cortex, who is no teammate, has its mark. */
  private portraitNamed(name: string): HTMLElement {
    const agent = this.agents.find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (agent) return portrait(agent);
    return /^cortex$/i.test(name) ? h('span', { class: 'hub-cortex-mark' }) : h('span', {}, initial(name));
  }

  private assigneeChip(a: { agent: string; provider?: string; model?: string | null; effort?: string | null }): HTMLElement {
    const agent = this.agents.find((x) => x.name.toLowerCase() === a.agent.toLowerCase());
    const model = a.model && a.provider ? modelText(a.provider as Provider, a.model) : a.model;
    const detail = [a.provider ? PROVIDER_LABEL[a.provider] ?? a.provider : null, model, a.effort ? effortLabel(a.effort) : null].filter(Boolean).join(' · ');
    return h('span', { class: 'hub-task__person' },
      h('span', { class: 'hub-task__person-avatar' }, agent ? portrait(agent) : h('span', { class: 'hub-cortex-mark' })),
      a.agent, detail ? h('small', {}, detail) : null);
  }

  private people(part: { lead: { agent: string } | null; reviewers: Array<{ agent: string }> }): HTMLElement {
    const box = h('div', { class: 'hub-task__people' });
    if (part.lead) box.appendChild(this.assigneeChip(part.lead));
    if (part.reviewers.length) {
      box.appendChild(h('span', { class: 'hub-task__arrow' }, part.lead ? m.hub_task_then_reviewed_by() : m.hub_task_reviewed_by()));
      for (const r of part.reviewers) box.appendChild(this.assigneeChip(r));
    }
    return box;
  }

  /** A running task whose work waits for other work: the status names it, and opens it on the board. */
  private waitingStatus(waiting: NonNullable<ChatTask['waitingOn']>): HTMLElement {
    const status = h('button', { type: 'button', class: 'hub-task__status hub-task__status--waiting', 'data-status': 'waiting', title: m.hub_task_open_on_board() },
      m.hub_task_status_waiting_on({ title: waiting.title })) as HTMLButtonElement;
    status.addEventListener('click', () => this.o.openWorkItem(waiting.workItemId));
    return status;
  }

  private renderTask(task: ChatTask, inline: boolean): HTMLElement {
    const collapsed = !this.expandedTasks.has(task.id);
    const card = h('section', { class: `hub-task${inline ? ' hub-task--inline' : ''}${collapsed && !inline ? ' is-collapsed' : ''}${this.fresh(`task:${task.id}:${inline ? 'inline' : 'pinned'}`)}`, 'aria-label': m.hub_task_aria({ title: task.title }) });
    const pathLabel = task.path === 'board' ? m.hub_task_path_board() : task.path === 'chat' ? m.hub_task_path_chat() : m.hub_task_path_none();
    const toggle = h('button', { type: 'button', class: 'hub-task__btn', 'aria-label': collapsed ? m.hub_task_show_spec() : m.hub_task_hide_spec(), 'aria-expanded': collapsed ? 'false' : 'true' }, icon(collapsed ? 'bx-chevron-down' : 'bx-chevron-up'));
    toggle.addEventListener('click', () => {
      if (collapsed) this.expandedTasks.add(task.id);
      else this.expandedTasks.delete(task.id);
      this.renderContent();
    });
    const close = h('button', { type: 'button', class: 'hub-task__btn hub-task__btn--close', 'aria-label': m.hub_task_close_card(), title: m.common_close() }, icon('bx-x'));
    close.addEventListener('click', async () => {
      try {
        await this.o.client.dismissTask(task.id);
        this.tasks = this.tasks.map((t) => (t.id === task.id ? { ...t, dismissed: true } : t));
        this.renderContent();
      } catch (error) {
        this.toast(error instanceof ApiError ? error.message : String(error));
      }
    });
    card.appendChild(h('div', { class: 'hub-task__head' },
      // While the team works on it (not when it waits for the person or other work) the icon turns.
      h('span', { class: 'hub-task__icon' }, TASK_WORKING.has(task.status) && !task.waitingOn ? icon('bx-loader-alt', 'bx-spin') : icon('bx-task')),
      h('div', { class: 'hub-task__titles' }, h('span', { class: 'hub-task__label' }, pathLabel), h('strong', { class: 'hub-task__title', title: task.spec?.title ?? task.title }, task.spec?.title ?? task.title)),
      task.waitingOn ? this.waitingStatus(task.waitingOn) : h('span', { class: 'hub-task__status', 'data-status': task.status }, TASK_STATUS[task.status]()),
      inline ? null : toggle,
      inline ? null : close));

    if (!inline) {
      const body = h('div', { class: 'hub-task__body' });
      const spec = task.spec;
      const description = spec?.description || task.summary;
      if (description) {
        const desc = h('div', { class: 'hub-task__desc' });
        // Model output, rendered like a reply: raw HTML stays text.
        desc.innerHTML = renderChatMarkdown(description);
        body.appendChild(desc);
      }
      if (spec?.acceptance.length) {
        body.append(h('div', { class: 'hub-task__section' }, m.hub_task_acceptance()), h('ul', { class: 'hub-task__criteria' }, ...spec.acceptance.map((a) => h('li', {}, icon('bx-check-circle'), a))));
      }
      if (spec && !spec.subtasks.length && (spec.lead || spec.reviewers.length)) body.append(h('div', { class: 'hub-task__section' }, m.hub_task_who()), this.people(spec));
      body.append(...responsibilityTable(spec?.responsibilities));
      if (spec?.subtasks.length) {
        const doneTitles = new Set<string>();
        const startedTitles = new Set<string>();
        for (const msg of this.messages) {
          if (msg.taskId !== task.id || msg.kind !== 'note' || !msg.note) continue;
          if (msg.note.kind === 'done') doneTitles.add(msg.note.title);
          if (msg.note.kind === 'started') startedTitles.add(msg.note.title);
        }
        body.append(h('div', { class: 'hub-task__section' }, m.hub_task_subtasks()),
          h('ol', { class: 'hub-task__subtasks' }, ...spec.subtasks.map((sub) => {
            const cls = doneTitles.has(sub.title) ? 'is-done' : startedTitles.has(sub.title) ? 'is-running' : undefined;
            return h('li', cls ? { class: cls } : {}, h('strong', {}, sub.title), this.people(sub));
          })));
      }
      if (!spec && task.consult.length && (task.status === 'consulting' || task.status === 'choosing')) {
        body.append(h('div', { class: 'hub-task__section' }, m.hub_task_planning_from()), h('div', { class: 'hub-task__people' }, ...task.consult.map((name) => this.assigneeChip({ agent: name }))));
      }
      if (task.workItemIds.length) {
        const items = h('div', { class: 'hub-task__items' });
        // The epic first, then its subtasks, in the order the specification lists them.
        const names = spec ? (spec.subtasks.length ? [spec.title, ...spec.subtasks.map((sub) => sub.title)] : [spec.title]) : [];
        task.workItemIds.forEach((id, i) => {
          const label = names[i] ? (i === 0 && spec?.subtasks.length ? m.hub_task_epic({ title: names[i]! }) : names[i]!) : m.common_open();
          const open = h('button', { type: 'button', class: 'hub-task__item', title: m.hub_task_open_on_board() }, icon(i === 0 && spec?.subtasks.length ? 'bx-layer' : 'bx-columns'), label);
          open.addEventListener('click', () => this.o.openWorkItem(id));
          items.appendChild(open);
        });
        body.append(h('div', { class: 'hub-task__section' }, m.hub_task_on_board()), items);
      }
      const taskScreens: NoteScreen[] = [];
      const seenScreens = new Set<string>();
      const taskShots: Attachment[] = [];
      for (const msg of this.messages) {
        if (msg.taskId !== task.id || msg.kind !== 'note' || msg.note?.kind !== 'screenshots') continue;
        for (const s of msg.note.screens ?? []) {
          const key = `${s.title}\u0000${s.path}`;
          if (!seenScreens.has(key)) {
            seenScreens.add(key);
            taskScreens.push(s);
          }
        }
        if (msg.attachments?.length) taskShots.push(...msg.attachments);
      }
      const canOpenProject = (task.status === 'awaiting_merge' || task.status === 'done') && Boolean(this.o.openLaunchModal);
      if (taskScreens.length || taskShots.length || canOpenProject) {
        const review = h('div', { class: 'hub-task__review' });
        if (taskScreens.length) {
          review.appendChild(h('div', { class: 'hub-task__screens' }, ...taskScreens.map((s) =>
            h('span', { class: 'hub-task__screen' }, icon('bx-window-open'), h('span', { class: 'hub-task__screen-title' }, s.title), h('code', { class: 'hub-task__screen-path' }, s.path)))));
        }
        if (taskShots.length) {
          const shotsEl = renderMessageFiles(this.o.client, taskShots);
          if (shotsEl) review.appendChild(h('div', { class: 'hub-task__shots' }, shotsEl));
        }
        if (this.o.openLaunchModal) {
          const openProj = h('button', { type: 'button', class: 'hub-task__open-project' }, icon('bx-link-external'), m.hub_task_open_project());
          openProj.addEventListener('click', () => this.o.openLaunchModal?.(task.status === 'done' ? { kind: 'main' } : undefined));
          review.appendChild(openProj);
        }
        body.append(h('div', { class: 'hub-task__section' }, m.hub_task_what_to_check()), review);
      }
      const error = taskError(task);
      if (error) body.appendChild(h('p', { class: 'hub-task__error' }, error));
      card.appendChild(body);
    }

    const actions = this.taskActions(task);
    // Cancel alone is no next step: it waits in the opened card, the closed one is its title only.
    if (actions?.classList.contains('hub-task__actions--quiet')) { if (!collapsed) card.appendChild(actions); }
    else if (actions) {
      actions.classList.add('hub-next-steps');
      actions.setAttribute('role', 'group');
      actions.setAttribute('aria-label', m.hub_next_steps_title());
      const waiting = !inline ? this.waitingTasks() : [];
      let taskPager: HTMLElement | null = null;
      if (waiting.length > 1) {
        const total = waiting.length;
        const page = Math.min(Math.max(0, this.taskPage), total - 1);
        const prev = h('button', {
          type: 'button',
          class: 'hub-ask__nav',
          'data-ask-prev': '',
          disabled: page <= 0,
          title: m.hub_ask_prev_question(),
          'aria-label': m.hub_ask_prev_question(),
        }, icon('bx-left-arrow-alt'));
        prev.addEventListener('click', () => {
          if (page <= 0) return;
          this.taskPage = page - 1;
          this.renderContent();
        });
        const next = h('button', {
          type: 'button',
          class: 'hub-ask__nav',
          'data-ask-next': '',
          disabled: page >= total - 1,
          title: m.hub_ask_next_question(),
          'aria-label': m.hub_ask_next_question(),
        }, icon('bx-right-arrow-alt'));
        next.addEventListener('click', () => {
          if (page >= total - 1) return;
          this.taskPage = page + 1;
          this.renderContent();
        });
        taskPager = h('div', { class: 'hub-ask__pager' },
          prev,
          h('span', { class: 'hub-ask__step' }, `${page + 1}/${total}`),
          next);
      }
      actions.prepend(h('h3', { class: 'hub-ask__head' }, icon('bx-right-arrow-alt'), m.hub_next_steps_title(), taskPager));
      card.appendChild(actions);
    }
    return card;
  }

  /** The Undo of a level-2 recovery step (recovery autonomy design §6): the server refuses it once the work went on. */
  private undoButton(taskId: string, checkpointEventId: number): HTMLElement {
    const b = h('button', { type: 'button', class: 'hub-note__undo' }, icon('bx-undo'), m.hub_recovery_undo());
    b.addEventListener('click', async () => {
      b.disabled = true;
      try {
        await this.o.client.undoRecoveryStep(taskId, checkpointEventId);
        await this.reload();
      } catch (error) {
        b.disabled = false;
        this.toast(error instanceof ApiError ? error.message : String(error));
        if (error instanceof ApiError && error.status === 409) await this.reload();
      }
    });
    return b;
  }

  private taskActions(task: ChatTask): HTMLElement | null {
    const button = (label: string, iconName: string, plain: boolean, run: () => Promise<unknown>, reason?: string | null) => {
      const labelEl = h('span', { class: 'hub-task__go-label' }, label);
      const contentEl = reason
        ? h('span', { class: 'hub-task__go-body' }, labelEl, h('span', { class: 'hub-task__reason' }, reason))
        : labelEl;
      const b = h('button', { type: 'button', class: `hub-task__go${plain ? ' hub-task__go--plain' : ''}${reason ? ' hub-task__go--detailed' : ''}` }, icon(iconName), contentEl);
      b.addEventListener('click', async () => {
        b.disabled = true;
        try {
          await run();
          await this.reload();
        } catch (error) {
          b.disabled = false;
          this.toast(error instanceof ApiError ? error.message : String(error));
          if (error instanceof ApiError && error.status === 409) await this.reload();
        }
      });
      return b;
    };
    // The recommended answer comes first, with a star, as a reply's quick replies show it.
    const recommended = <T extends HTMLElement>(b: T, label: string): T => {
      b.classList.add('hub-task__go--recommended');
      b.setAttribute('aria-label', m.hub_option_recommended({ option: label }));
      b.querySelector('i')?.replaceWith(icon('bx-star'));
      return b;
    };
    // Until its work starts, the whole task can be cancelled: the planning view or specification in progress stops.
    const cancel = CANCELLABLE.includes(task.status) ? button(m.hub_task_cancel(), 'bx-x-circle', true, async () => {
      // Not confirmed: the card stays as it was, its button usable again.
      if (!confirm(m.hub_task_cancel_confirm({ title: task.spec?.title ?? task.title }))) { cancel!.disabled = false; return; }
      await this.o.client.cancelTask(task.id);
    }) : null;
    cancel?.classList.add('hub-task__go--cancel');
    if (task.status === 'choosing') {
      // The level set in the composer first: it is the one the person would get without the question.
      const levels = autonomyLevels().sort((a, b) => Number(b.value === this.autonomy) - Number(a.value === this.autonomy));
      const questionLabel = m.hub_task_question_carry();
      return h('div', { class: 'hub-task__actions' },
        h('div', { class: 'hub-task__question-row' },
          h('p', { class: 'hub-task__question' }, questionLabel),
          this.renderConsultButtons(questionLabel, levels.map((l) => `${l.label} — ${l.text}`))),
        ...levels.map((level, i) => {
          const b = button(level.label, level.icon, i > 0, () => this.o.client.chooseTask(task.id, level.value));
          b.title = level.text;
          return i === 0 ? recommended(b, level.label) : b;
        }),
        cancel);
    }
    if (task.question?.kind === 'unblock' && task.question.waitingForAgentId) {
      const agentId = task.question.waitingForAgentId;
      const agent = this.agent(agentId);
      const projectId = this.projectId;
      const proposal = this.messages.find(message => message.agentProposal?.activate?.agentId === agentId && !message.agentProposal.dismissed && !message.agentProposal.agentId);
      return h('div', { class: 'hub-task__actions' },
        h('p', { class: 'hub-task__question', role: 'status' }, task.question.why ?? task.question.text),
        agent && projectId ? button(m.hub_next_step_activate({ name: agent.name }), 'bx-play', false, async () => {
          if (proposal) await this.o.client.activateAgentFromProposal(proposal.id);
          else await this.o.client.activateProjectAgents(projectId, [agentId]);
          await this.refreshAgents(projectId, task.conversationId);
        }) : null,
        button(m.hub_task_unblock_stop(), 'bx-stop-circle', true, () => this.o.client.unblockTask(task.id, 'stop')));
    }
    if (task.question?.kind === 'unblock') {
      const question = task.question;
      const why = unblockReasonText(question);
      const parts = question.block || (why && (why.length > 600 || (why.length > 320 && why.includes('; ')))) ? blockParts(why ?? '', question.block, why) : null;
      // A decision the lead kept for the person is its own question, written for them: no "I am asking because" before it.
      const decision = ownerDecision(question);
      const summaryText = parts
        ? (question.serious && !decision ? m.hub_task_unblock_serious({ why: parts.summary }) : parts.summary)
        : question.serious && why && !decision
          ? m.hub_task_unblock_serious({ why })
          : why ?? null;
      const detailsEl = parts && parts.details.length
        ? h('details', { class: 'hub-task__details' },
          h('summary', {}, m.hub_task_details_toggle({ count: parts.details.length })),
          h('ul', { class: 'hub-task__details-list' }, ...parts.details.map((item) => h('li', {}, item))))
        : null;
      const consultOptions: string[] = [];
      const ways = question.choices.length
        ? question.choices.map((choice, i) => {
          const label = question.businessCheck ? (i === 0 ? m.srv_dynamic_hub_business_yes() : m.srv_dynamic_hub_business_no()) : choice.label;
          // A business check's reason is the lead's summary, shown once above as its why.
          const choiceWhy = question.businessCheck ? null : choice.reason ?? choice.cost;
          consultOptions.push(choiceWhy ? `${label} — ${choiceWhy}` : label);
          const b = button(label, 'bx-right-arrow-alt', !markedAnswer(question, choice, i), () => this.o.client.unblockTask(task.id, i, question.recovery), choiceWhy);
          b.title = question.businessCheck ? label : choice.instruction;
          return markedAnswer(question, choice, i) ? recommended(b, label) : b;
        })
        // A used-up budget: a retry would not raise it, the person's restart starts from a fresh allowance, as the board's.
        : question.machineReason?.kind === 'budget_used'
          ? (() => {
            consultOptions.push(m.hub_task_unblock_more_runs());
            return [button(m.hub_task_unblock_more_runs(), 'bx-play', false, () => this.o.client.unblockTask(task.id, 'more_runs', question.recovery))];
          })()
          : question.block
            ? (() => {
              // No CLI can run the work: the way forward is on the machine, so the first way leads to the CLIs' setup.
              const setup = question.block.code === 'no_engine'
                ? h('a', { class: 'hub-task__go', href: '#/system' }, icon('bx-cog'), h('span', { class: 'hub-task__go-label' }, m.task_recovery_setup_clis())) // i18n-ignore: a route
                : null;
              const choices = defaultRecoveryChoices(question.block).map((c, i) => {
                consultOptions.push(c.hint ? `${c.label} — ${c.hint}` : c.label);
                const plain = Boolean(setup) || i > 0;
                const b = button(c.label, 'bx-right-arrow-alt', plain, () =>
                  this.o.client.unblockTask(task.id, c.instruction ? { instruction: c.instruction, label: c.label } : 'retry', question.recovery), c.hint);
                b.title = c.label;
                return plain ? b : recommended(b, c.label);
              });
              return setup ? [recommended(setup, m.task_recovery_setup_clis()), ...choices] : choices;
            })()
            : (() => {
              consultOptions.push(m.hub_task_unblock_retry());
              return [button(m.hub_task_unblock_retry(), 'bx-refresh', false, () => this.o.client.unblockTask(task.id, 'retry', question.recovery))];
            })();
      const questionHeading = decision ? m.hub_task_question_decision()
        : !question.businessCheck && question.title === (task.spec?.title ?? task.title)
          ? m.hub_task_question_unblock_compact()
          : questionText(question);
      const consultContext = [questionHeading, summaryText].filter(Boolean).join(' — ');
      const consultButtons = this.renderConsultButtons(consultContext, consultOptions);
      const canInstruct = Boolean(question.workItemId) && !question.businessCheck && question.machineReason?.kind !== 'budget_used';
      let ownForm: HTMLElement | null = null;
      if (canInstruct) {
        const ownInput = h('input', {
          type: 'text',
          class: 'hub-task__own-input',
          maxLength: 4000,
          placeholder: m.hub_task_own_placeholder(),
          'aria-label': m.hub_task_own_placeholder(),
        });
        const ownSend = h('button', {
          type: 'submit',
          class: 'hub-task__own-send',
          disabled: true,
        }, icon('bx-send'), m.hub_task_own_send());
        ownInput.addEventListener('input', () => {
          ownSend.disabled = !ownInput.value.trim();
        });
        const form = h('form', { class: 'hub-task__own' }, ownInput, consultButtons, ownSend);
        form.addEventListener('submit', async (event) => {
          event.preventDefault();
          const instruction = ownInput.value.trim();
          if (!instruction) return;
          ownSend.disabled = true;
          ownInput.disabled = true;
          try {
            await this.o.client.unblockTask(task.id, { instruction }, question.recovery);
            await this.reload();
          } catch (error) {
            ownSend.disabled = false;
            ownInput.disabled = false;
            this.toast(error instanceof ApiError ? error.message : String(error));
            if (error instanceof ApiError && error.status === 409) await this.reload();
          }
        });
        ownForm = form;
      }
      return h('div', { class: 'hub-task__actions hub-task__actions--stuck' },
        h('div', { class: 'hub-task__question-row' },
          h('p', { class: 'hub-task__question' }, icon(decision ? 'bx-help-circle' : 'bx-error-circle'), questionHeading),
          ownForm ? null : consultButtons),
        summaryText ? h('p', { class: 'hub-task__why' }, summaryText) : null,
        detailsEl,
        question.ifUndecided ? h('p', { class: 'hub-task__if-undecided' }, m.hub_task_if_undecided({ text: question.ifUndecided })) : null,
        ...ways,
        ownForm,
        button(m.hub_task_unblock_stop(), 'bx-stop-circle', true, () => this.o.client.unblockTask(task.id, 'stop', question.recovery)));
    }
    if (task.question?.kind === 'merge' && task.question.publish) {
      // With automatic go-live on, one click merges and publishes (go-live design §3.2); Merge only holds it.
      const qText = questionText(task.question);
      return h('div', { class: 'hub-task__actions' },
        h('div', { class: 'hub-task__question-row' },
          h('p', { class: 'hub-task__question' }, qText),
          this.renderConsultButtons(qText, [m.hub_task_merge_publish(), m.hub_task_merge_only()])),
        recommended(button(m.hub_task_merge_publish(), 'bx-rocket', false, () => this.o.client.answerTask(task.id, 'yes')), m.hub_task_merge_publish()),
        button(m.hub_task_merge_only(), 'bx-git-merge', true, () => this.o.client.answerTask(task.id, 'merge_only')));
    }
    if (task.question) {
      const yes = task.question.kind === 'start' ? m.hub_task_start_now() : m.hub_task_merge();
      const roadmap = task.question.kind === 'start' ? task.question.roadmap : undefined;
      const unchecked = this.uncheckedRoadmapProposals.get(task.id) ?? new Set<string>();
      if (roadmap) this.uncheckedRoadmapProposals.set(task.id, unchecked);
      const choices = (roadmap?.proposals ?? []).map((proposal) => {
        const checkbox = h('input', { type: 'checkbox', checked: !unchecked.has(proposal.id) });
        checkbox.addEventListener('change', () => {
          if (checkbox.checked) unchecked.delete(proposal.id);
          else unchecked.add(proposal.id);
        });
        return h('label', { class: 'hub-task__roadmap' }, checkbox, h('span', {}, m.hub_task_add_roadmap({ path: proposal.path })));
      });
      const start = task.question.kind === 'start';
      const asked = task.question;
      const startReason = asked.kind === 'start' && asked.reason && asked.reason !== asked.text ? asked.reason : null;
      const yesReason = start ? startReason : m.hub_task_merge_yes_reason();
      const noReason = startReason || !start ? (start ? m.hub_task_start_no_reason() : m.hub_task_merge_no_reason()) : null;
      const qText = questionText(task.question);
      return h('div', { class: 'hub-task__actions' },
        h('div', { class: 'hub-task__question-row' },
          h('p', { class: 'hub-task__question' }, qText),
          this.renderConsultButtons(qText, [
            yesReason ? `${yes} — ${yesReason}` : yes,
            noReason ? `${m.hub_task_not_now()} — ${noReason}` : m.hub_task_not_now(),
          ])),
        ...choices,
        button(yes, start ? 'bx-play' : 'bx-git-merge', false, () => roadmap
          ? this.o.client.answerTask(task.id, 'yes', { roadmapProposalIds: roadmap.proposals.filter((proposal) => !unchecked.has(proposal.id)).map((proposal) => proposal.id), roadmapVersion: roadmap.expectedVersion })
          : this.o.client.answerTask(task.id, 'yes'), yesReason),
        button(m.hub_task_not_now(), 'bx-time-five', true, () => this.o.client.answerTask(task.id, 'no'), noReason),
        cancel);
    }
    // While its agents plan, the cancel is the only control: a quiet row, not a next step.
    return cancel ? h('div', { class: 'hub-task__actions hub-task__actions--quiet' }, cancel) : null;
  }

  /** Why Cortex cannot run on this CLI now, or null when it can. */
  private blockedReason(provider: Provider): string | null {
    const candidate = this.cortex?.candidates.find((c) => c.provider === provider);
    if (!candidate) return this.cortex ? m.hub_cli_not_available() : null;
    if (candidate.state === 'held') return cortexHoldText(candidate);
    const reasons: Record<string, (() => string) | null> = { ready: null, unknown_auth: null, check_failed: m.setup_auth_check_failed, logged_out: m.hub_cli_not_signed_in, not_installed: m.hub_cli_not_installed };
    return reasons[candidate.state]?.() ?? null;
  }

  /** The versions a CLI offers, once its list is loaded; plain names when it sent no options. */
  private optionsOf(provider: Provider): ModelOption[] {
    const list = this.models.get(provider);
    if (!list || list === 'loading' || list === 'failed') return [];
    return list.options ?? list.models.map((id) => ({ id, label: id, efforts: [], defaultEffort: null }));
  }

  private currentOption(): ModelOption | null {
    const choice = this.cortexModel;
    return choice?.model ? this.optionsOf(choice.provider).find((o) => o.id === choice.model) ?? null : null;
  }

  /**
   * The slider's steps for the current choice: the version's own levels, led by "Auto" when the CLI
   * decides by default. A CLI's default model takes the levels its versions share.
   */
  private effortSteps(): Array<string | null> {
    const choice = this.cortexModel;
    if (!choice) return [];
    const option = this.currentOption();
    if (option) return option.defaultEffort === null && option.efforts.length ? [null, ...option.efforts] : option.efforts;
    if (choice.provider === 'antigravity') return [];
    const shared = [...new Set(this.optionsOf(choice.provider).flatMap((o) => o.efforts))];
    return shared.length ? [null, ...shared] : [];
  }

  /** What the button and the greeting say: "Opus 5.5 · Low". */
  private choiceLabel(withEffort = true): string {
    const choice = this.cortexModel;
    if (!choice) return m.hub_model_auto();
    const name = this.currentOption()?.label ?? choice.model ?? m.hub_model_cli_default({ cli: PROVIDER_LABEL[choice.provider]! });
    const effort = choice.effort ?? (this.currentOption()?.defaultEffort ?? null);
    return withEffort && effort ? `${name} · ${effortLabel(effort)}` : name;
  }

  /** The effort level the greeting names, or '' when there is none. */
  private chipEffort(): string {
    const effort = this.cortexModel?.effort ?? this.currentOption()?.defaultEffort ?? null;
    return effort ? effortLabel(effort) : '';
  }

  private modelMenu(): HTMLElement {
    const menu = h('div', { class: 'hub-menu hub-menu--model', role: 'menu' }, h('div', { class: 'hub-menu__title' }, m.hub_model_title()));
    const steps = this.effortSteps();
    if (steps.length > 1) menu.appendChild(this.effortSlider(steps));
    const auto = !this.cortexLoaded ? m.hub_copy_checking() : this.cortex?.provider ? m.hub_model_first_available({ cli: String(this.cortex.label) }) : m.hub_model_no_cli();
    menu.appendChild(this.menuItem({
      avatar: h('span', { class: 'hub-menu__avatar hub-menu__avatar--icon' }, icon('bxs-magic-wand')),
      name: m.hub_model_auto(),
      sub: m.hub_model_auto_sub({ auto }),
      selected: !this.cortexModel,
      onClick: () => this.selectCortexModel(null),
    }));
    for (const provider of CORTEX_ORDER) {
      const blocked = this.cortexLoaded ? this.blockedReason(provider) : null;
      menu.appendChild(h('div', { class: 'hub-menu__title' }, PROVIDER_LABEL[provider]!, blocked ? h('span', { class: 'hub-menu__title-note' }, ` · ${blocked}`) : null));
      const list = this.models.get(provider);
      if (!list) void this.loadModels(provider);
      const chosen = this.cortexModel?.provider === provider ? this.cortexModel : null;
      // A new version starts at its own default level; the slider then changes it.
      const pick = (model: string | null) => this.selectCortexModel({ provider, model, effort: null });
      menu.appendChild(this.menuItem({
        avatar: h('span', { class: 'hub-menu__avatar hub-menu__avatar--icon' }, icon('bx-terminal')),
        name: m.hub_model_default(),
        sub: m.hub_model_default_sub({ cli: PROVIDER_LABEL[provider]! }),
        selected: Boolean(chosen && chosen.model === null),
        disabled: Boolean(blocked),
        onClick: () => pick(null),
      }));
      if (!list || list === 'loading') {
        menu.appendChild(h('div', { class: 'hub-menu__empty' }, icon('bx-loader-alt', 'bx-spin'), ` ${m.hub_model_loading()}`));
        continue;
      }
      if (list === 'failed') {
        menu.appendChild(h('div', { class: 'hub-menu__empty' }, m.hub_model_list_failed()));
        continue;
      }
      const options = this.optionsOf(provider);
      for (const option of options) {
        const levels = !option.efforts.length ? m.hub_effort_none()
          : option.efforts.length > 1 ? m.hub_effort_range({ from: effortLabel(option.efforts[0]!), to: effortLabel(option.efforts.at(-1)!) })
          : m.hub_effort_named({ effort: effortLabel(option.efforts[0]!) });
        menu.appendChild(this.menuItem({
          avatar: h('span', { class: 'hub-menu__avatar hub-menu__avatar--icon' }, icon('bx-chip')),
          name: option.label,
          sub: `${option.label === option.id ? '' : `${option.id} · `}${levels}${list.source === 'live' ? '' : ` · ${m.hub_model_known_list()}`}`,
          selected: chosen?.model === option.id,
          disabled: Boolean(blocked),
          onClick: () => pick(option.id),
        }));
      }
      // A model chosen earlier that the CLI no longer lists stays visible, so the choice is clear.
      if (chosen?.model && !options.some((o) => o.id === chosen.model)) {
        menu.appendChild(this.menuItem({
          avatar: h('span', { class: 'hub-menu__avatar hub-menu__avatar--icon' }, icon('bx-chip')),
          name: chosen.model,
          sub: m.hub_model_not_listed({ cli: PROVIDER_LABEL[provider]! }),
          selected: true,
          onClick: () => pick(chosen.model),
        }));
      }
    }
    return menu;
  }

  /** ContentTrail's thinking levels as a stepped slider: drag or click a step; the menu stays open. */
  private effortSlider(steps: Array<string | null>): HTMLElement {
    const choice = this.cortexModel!;
    const fallback = this.currentOption()?.defaultEffort ?? null;
    const current = Math.max(0, steps.indexOf(choice.effort ?? fallback));
    const value = h('strong', { class: 'hub-effort__value' }, stepLabel(steps[current]!));
    const range = h('input', { type: 'range', class: 'hub-effort__range', min: 0, max: steps.length - 1, step: 1, value: current, 'aria-label': m.hub_effort_label(), 'aria-valuetext': stepLabel(steps[current]!) });
    const ticks = h('div', { class: 'hub-effort__ticks' });
    const show = (i: number) => {
      range.style.setProperty('--pos', `${(i / (steps.length - 1)) * 100}%`);
      range.setAttribute('aria-valuetext', stepLabel(steps[i]!));
      value.textContent = stepLabel(steps[i]!);
      ticks.querySelectorAll('button').forEach((b, j) => b.classList.toggle('is-active', j === i));
    };
    steps.forEach((step, i) => {
      const tick = h('button', { type: 'button', class: 'hub-effort__tick', title: step ? m.hub_effort_named({ effort: effortLabel(step) }) : m.hub_effort_cli_picks() }, stepLabel(step));
      tick.addEventListener('click', () => {
        range.value = String(i);
        show(i);
        this.setCortexEffort(steps[i]!);
      });
      ticks.appendChild(tick);
    });
    range.addEventListener('input', () => show(Number(range.value)));
    range.addEventListener('change', () => this.setCortexEffort(steps[Number(range.value)]!));
    show(current);
    return h('div', { class: 'hub-effort' }, h('div', { class: 'hub-effort__head' }, icon('bx-brain'), h('span', {}, m.hub_effort_label()), value), range, ticks);
  }

  private setCortexEffort(effort: string | null): void {
    if (!this.cortexModel) return;
    this.cortexModel = { ...this.cortexModel, effort };
    saveCortexModel(this.cortexModel);
    // The menu stays open; the button and the greeting follow the new level.
    this.renderToolbar();
    if (!this.messages.length) this.renderContent();
  }

  private async loadModels(provider: Provider): Promise<void> {
    this.models.set(provider, 'loading');
    try {
      this.models.set(provider, await this.o.client.providerModels(provider));
    } catch {
      this.models.set(provider, 'failed');
    }
    // The button and the greeting show the version's name once its list is here.
    this.renderToolbar();
    if (this.cortexModel?.provider === provider && !this.messages.length && this.projectId) this.renderContent();
  }

  private selectCortexModel(choice: CortexModel | null): void {
    this.cortexModel = choice;
    saveCortexModel(choice);
    this.setMenu(null);
    this.renderAll();
    this.input.focus({ preventScroll: true });
  }

  private agentMenu(): HTMLElement {
    const menu = h('div', { class: 'hub-menu', role: 'menu' }, h('div', { class: 'hub-menu__title' }, m.hub_composer_who_answers()));
    const cortexSub = this.cortexModel
      ? m.hub_agents_coordinator_on_model({ cli: PROVIDER_LABEL[this.cortexModel.provider]!, model: this.choiceLabel() })
      : !this.cortexLoaded ? m.hub_copy_checking() : this.cortex?.provider ? m.hub_agents_coordinator_on({ cli: String(this.cortex.label) }) : m.hub_model_no_cli();
    menu.appendChild(this.menuItem({
      avatar: h('span', { class: 'hub-menu__avatar hub-menu__avatar--cortex' }, h('span', { class: 'hub-cortex-mark' })),
      name: m.hub_agents_cortex_auto(),
      sub: cortexSub,
      selected: !this.agentId,
      onClick: () => this.selectAgent(null),
    }));
    const team = this.activeAgents();
    if (team.length) menu.appendChild(h('div', { class: 'hub-menu__title' }, m.hub_agents_ai_team()));
    const working = this.o.workingAgentIds();
    for (const agent of team) {
      menu.appendChild(this.menuItem({
        avatar: h('span', { class: 'hub-menu__avatar' }, portrait(agent), h('span', { class: 'hub-menu__status', style: working.has(agent.id) ? 'background:#a855f7' : null })),
        name: agent.name,
        sub: `${specialistRole(agent)} · ${PROVIDER_LABEL[agent.provider] ?? agent.provider}`,
        selected: this.agentId === agent.id,
        onClick: () => this.selectAgent(agent.id),
      }));
    }
    return menu;
  }

  private skillMenu(): HTMLElement {
    const search = h('input', { type: 'search', placeholder: m.hub_skills_search_placeholder(), 'aria-label': m.hub_skills_search_label(), value: this.skillSearch });
    const list = h('div', {});
    const fill = () => {
      const q = normalizeText(this.skillSearch);
      const usable = this.skills.filter((s) => s.usable && (!q || normalizeText(`${s.name} ${s.description}`).includes(q)));
      list.replaceChildren(this.menuItem({
        avatar: h('span', { class: 'hub-menu__avatar hub-menu__avatar--icon' }, icon('bx-block')),
        name: m.hub_skills_none(),
        sub: m.hub_skills_none_sub(),
        selected: !this.skillId,
        onClick: () => this.selectSkill(null),
      }));
      for (const skill of usable) {
        list.appendChild(this.menuItem({
          avatar: h('span', { class: 'hub-menu__avatar hub-menu__avatar--icon' }, icon('bx-extension')),
          name: skill.name,
          sub: skill.description || skill.origin,
          selected: this.skillId === skill.id,
          onClick: () => this.selectSkill(skill.id),
        }));
      }
      if (!usable.length) list.appendChild(h('div', { class: 'hub-menu__empty' }, this.skills.some((s) => s.usable) ? m.hub_skills_not_found() : m.hub_skills_none_trusted()));
    };
    search.addEventListener('input', () => {
      this.skillSearch = search.value;
      fill();
    });
    fill();
    queueMicrotask(() => search.focus());
    return h('div', { class: 'hub-menu', role: 'menu' }, h('div', { class: 'hub-menu__title' }, m.hub_skills_title()), h('label', { class: 'hub-menu__search' }, icon('bx-search'), search), list);
  }

  private menuItem(item: { avatar: HTMLElement; name: string; sub: string; selected: boolean; disabled?: boolean; onClick: () => void }): HTMLElement {
    const button = h('button', { type: 'button', class: `hub-menu__item${item.selected ? ' is-selected' : ''}`, role: 'menuitemradio', 'aria-checked': item.selected ? 'true' : 'false', disabled: item.disabled ?? false },
      item.avatar,
      h('span', { class: 'hub-menu__text' }, h('span', { class: 'hub-menu__name' }, item.name), h('span', { class: 'hub-menu__sub' }, item.sub)),
      item.selected ? icon('bx-check', 'hub-menu__check') : null);
    button.addEventListener('click', item.onClick);
    return button;
  }

  private selectSkill(skillId: string | null): void {
    this.skillId = skillId;
    this.setMenu(null);
    this.renderAll();
    this.input.focus({ preventScroll: true });
  }

  private setMenu(menu: Menu): void {
    if (this.menu === menu) return;
    const wasMore = this.menu === 'more' || menu === 'more';
    this.menu = menu;
    if (menu !== 'skill') this.skillSearch = '';
    this.renderToolbar();
    if (wasMore && !this.messages.length) this.renderContent();
  }

  private renderHistory(): void {
    const q = normalizeText(this.historySearch);
    const items = this.conversations.filter((c) => !q || normalizeText(`${c.title} ${c.lastMessage}`).includes(q));
    if (!this.conversations.length) {
      this.historyList.replaceChildren(h('div', { class: 'hub-history__empty' }, icon('bx-message-rounded-dots'), h('p', {}, m.hub_history_empty())));
      return;
    }
    if (!items.length) {
      this.historyList.replaceChildren(h('div', { class: 'hub-history__empty' }, icon('bx-search-alt'), h('p', {}, m.hub_history_no_results())));
      return;
    }
    this.historyList.replaceChildren(...items.map((conversation) => {
      const agent = this.agent(conversation.agentId);
      const row = h('div', { class: `hub-history-item${conversation.id === this.conversationId ? ' is-active' : ''}${conversation.waiting ? ' is-waiting' : ''}`, role: 'button', tabindex: 0, 'aria-current': conversation.id === this.conversationId ? 'true' : null },
        h('span', { class: 'hub-history-item__avatar' }, agent ? portrait(agent) : h('span', { class: 'hub-cortex-mark' })),
        h('span', { class: 'hub-history-item__body' },
          h('span', { class: 'hub-history-item__title', title: conversation.title }, conversation.title || m.hub_history_untitled()),
          h('span', { class: 'hub-history-item__meta' },
            h('span', { class: 'hub-history-item__agent' }, agent?.name ?? CORTEX),
            h('time', { class: 'hub-history-item__date', datetime: conversation.updatedAt, title: new Date(conversation.updatedAt).toLocaleString(getLocale()) }, relativeTime(conversation.updatedAt)),
            conversation.waiting ? null
              : conversation.working || conversation.running ? h('span', { class: 'hub-history-item__running', title: conversation.running ? m.hub_history_running() : m.hub_history_working() }) : null)),
        conversation.waiting ? h('span', { class: 'hub-history-item__waiting', title: m.hub_history_waiting(), 'aria-label': m.hub_history_waiting() }, icon('bx-error-circle')) : null);
      const open = async () => {
        if (this.confirmDelete) return;
        try {
          await this.load(conversation.id);
        } catch (error) {
          // A runtime restarting or an error: say so, and keep the list open for another try.
          this.toast(error instanceof ApiError ? error.message : String(error));
          return;
        }
        this.setHistory(false);
        this.renderAll();
        this.scrollToBottom(false);
      };
      row.addEventListener('click', () => void open());
      row.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          void open();
        }
      });
      if (this.confirmDelete === conversation.id) {
        const yes = h('button', { type: 'button', class: 'is-danger' }, m.common_delete());
        const no = h('button', { type: 'button', class: 'is-cancel' }, m.hub_history_keep());
        yes.addEventListener('click', (event) => {
          event.stopPropagation();
          void this.remove(conversation.id);
        });
        no.addEventListener('click', (event) => {
          event.stopPropagation();
          this.confirmDelete = null;
          this.renderHistory();
        });
        row.appendChild(h('span', { class: 'hub-history-item__confirm' }, yes, no));
      } else {
        const del = h('button', { type: 'button', class: 'hub-history-item__delete', title: m.common_delete(), 'aria-label': m.hub_history_delete_named({ title: conversation.title }) }, icon('bx-trash'));
        del.addEventListener('click', (event) => {
          event.stopPropagation();
          this.confirmDelete = conversation.id;
          this.renderHistory();
        });
        row.appendChild(del);
      }
      return row;
    }));
  }

  // ------------------------------------------------------------------ read aloud

  /** Reads finished replies aloud, each in one tab only where the hub is open in several. */
  private async autoplayReplies(replies: ChatMessage[], conversationId: string): Promise<void> {
    if (this.liveDialog) return;
    for (const reply of replies) {
      if (!(await claimReading(reply.id))) continue;
      if (this.liveDialog || !this.autoplay || !this.visible || this.conversationId !== conversationId) return;
      this.voice.enqueue(reply.id, speechText(renderChatMarkdown(reply.content)));
    }
  }

  private toggleAutoplay(): void {
    this.autoplay = !this.autoplay;
    try {
      localStorage.setItem(AUTOPLAY_KEY, this.autoplay ? '1' : '0');
    } catch {
      // private mode
    }
    // Only autoplay's own reading stops; a reply read from its button goes on.
    if (!this.autoplay) this.voice.stopAuto();
    this.renderAutoplay();
  }

  /**
   * While autoplay reads, the toggle pulses: a click on it stops that reading and turns autoplay
   * off. A reply read from its own button leaves the toggle alone.
   */
  private renderAutoplay(): void {
    const button = this.autoplayButton;
    if (!button) return;
    const reading = this.autoplay && this.voice.reading?.auto === true;
    const label = reading ? m.hub_read_autoplay_reading() : this.autoplay ? m.hub_read_autoplay_on() : m.hub_read_autoplay_off();
    button.classList.toggle('is-active', this.autoplay);
    button.classList.toggle('is-reading', reading);
    button.setAttribute('aria-pressed', String(this.autoplay));
    button.title = label;
    button.setAttribute('aria-label', label);
    button.replaceChildren(icon(this.autoplay ? 'bx-volume-full' : 'bx-volume-mute'));
  }

  /** The read-aloud buttons follow their own reading: the one a click started shows a red stop. */
  private renderSpeakState(): void {
    this.content.querySelectorAll<HTMLButtonElement>('.hub-speak-btn').forEach((button) => this.renderSpeakButton(button));
  }

  private renderSpeakButton(button: HTMLButtonElement): void {
    const reading = this.voice.reading;
    const speaking = reading !== null && !reading.auto && reading.id === button.dataset.speak;
    const label = speaking ? m.hub_read_stop() : m.hub_read_aloud();
    button.classList.toggle('is-speaking', speaking);
    button.title = label;
    button.setAttribute('aria-label', label);
    button.replaceChildren(icon(speaking ? 'bx-stop' : 'bx-volume-full'));
  }

  private setHistory(open: boolean): void {
    this.historyOpen = open;
    this.confirmDelete = null;
    this.el.classList.toggle('is-history-open', open);
    if (open) {
      this.renderHistory();
      this.refreshListSoon();
      this.historySearchInput.focus({ preventScroll: true });
    }
  }

  private renderSendState(): void {
    const busy = this.busy();
    // Files alone can be sent too, once every one of them is uploaded.
    const hasDraft = this.input.value.trim().length > 0 || this.files.count() > 0;
    const stop = busy && !hasDraft;
    const ready = !this.sending && (this.input.value.trim().length > 0 || this.files.count() > 0) && !this.files.blocking() && Boolean(this.projectId);
    this.sendButton.className = `hub-send${stop ? ' is-stop' : ready ? ' is-active' : ''}`;
    this.sendButton.replaceChildren(icon(stop ? 'bx-stop' : this.sending ? 'bx-loader-alt' : busy ? 'bx-list-plus' : 'bx-up-arrow-alt', this.sending ? 'bx-spin' : ''));
    this.sendButton.setAttribute('aria-label', stop ? m.hub_composer_stop_reply() : busy ? m.hub_composer_queue() : m.hub_composer_send());
    this.sendButton.disabled = this.sending || (!stop && !ready);
  }

  private autoGrow(): void {
    this.input.style.height = 'auto';
    this.input.style.height = `${Math.min(this.input.scrollHeight, 200)}px`;
  }

  private isNearBottom(): boolean {
    return this.main.scrollHeight - this.main.scrollTop - this.main.clientHeight < 150;
  }

  private scrollToBottom(smooth: boolean): void {
    requestAnimationFrame(() => {
      this.main.scrollTo({ top: this.main.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
      this.updateScrollButton();
    });
  }

  private updateScrollButton(): void {
    this.scrollButton.hidden = !this.messages.length || this.isNearBottom();
  }

  private toast(text: string, ok = false): void {
    this.el.querySelector('.hub-toast')?.remove();
    const toast = h('div', { class: `hub-toast${ok ? ' is-ok' : ''}`, role: ok ? 'status' : 'alert' }, icon(ok ? 'bx-check-circle' : 'bx-error-circle'), text);
    this.el.appendChild(toast);
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => toast.remove(), ok ? 3000 : 6000);
  }

  // ------------------------------------------------------------------ blob physics

  private kick(): void {
    if (!this.raf && this.visible) this.raf = requestAnimationFrame((t) => this.frame(t));
  }

  private frame(time: number): void {
    this.raf = 0;
    const busy = this.busy();
    this.typingTarget *= 0.94;
    this.typing += (this.typingTarget - this.typing) * 0.12;
    const target = this.typingTarget > 0.05 || busy ? 1 : 0;
    this.activeState += (target - this.activeState) * 0.08;
    const pulse = (Math.sin(time / 600) * 0.5 + 0.5) * this.activeState * 0.3;
    this.el.style.setProperty('--active-state', (this.activeState + pulse).toFixed(3));
    this.el.style.setProperty('--typing-intensity', this.typing.toFixed(3));
    // The agent portrait's border spins faster while the person types (ContentTrail's is-active).
    this.content.querySelector('.hub-agent-hero__img-wrap')?.classList.toggle('is-active', this.activeState > 0.3);
    const settled = !busy && this.typingTarget < 0.002 && this.typing < 0.002 && this.activeState < 0.002;
    if (settled) {
      this.el.style.setProperty('--active-state', '0');
      this.el.style.setProperty('--typing-intensity', '0');
      return;
    }
    if (this.visible && this.el.isConnected) this.raf = requestAnimationFrame((t) => this.frame(t));
  }
}

function loadCortexModel(): CortexModel | null {
  try {
    const raw = localStorage.getItem(CORTEX_MODEL_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<CortexModel>;
    if (!CORTEX_ORDER.includes(value.provider as Provider)) return null;
    return {
      provider: value.provider as Provider,
      model: typeof value.model === 'string' && value.model ? value.model : null,
      effort: typeof value.effort === 'string' && /^[a-z]+$/.test(value.effort) ? value.effort : null,
    };
  } catch {
    return null;
  }
}

function saveCortexModel(choice: CortexModel | null): void {
  try {
    if (choice) localStorage.setItem(CORTEX_MODEL_KEY, JSON.stringify(choice));
    else localStorage.removeItem(CORTEX_MODEL_KEY);
  } catch {
    // private mode: the choice lasts for this page
  }
}

function portrait(agent: ServerAgent): HTMLElement {
  if (!agent.avatarUrl) return h('span', {}, initial(agent.name));
  // Not lazy: the chat draws its portraits again on every change, and a lazy one blinks while it loads.
  const img = h('img', { src: agent.avatarUrl, alt: '' });
  img.addEventListener('error', () => img.replaceWith(document.createTextNode(initial(agent.name))), { once: true });
  return img;
}

function ekgBadge(): HTMLElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'M2 12h5l2-5 4 10 2-5h7');
  svg.appendChild(path);
  return h('span', { class: 'hub-head__ekg', 'aria-hidden': 'true' }, svg);
}


function cortexUnavailable(status: CortexStatus | null): string {
  if (!status || status.candidates.some((candidate) => candidate.state === 'check_failed')) return m.hub_copy_provider_check_failed();
  const connected = status.candidates.filter((candidate) => candidate.state !== 'logged_out' && candidate.state !== 'not_installed');
  if (connected.length && connected.every((candidate) => candidate.state === 'held')) {
    return connected.every((candidate) => candidate.hold?.kind === 'quota') ? m.hub_copy_quota_paused() : m.hub_copy_providers_paused();
  }
  if (status.candidates.some((candidate) => candidate.state === 'logged_out')) return m.hub_copy_no_cli();
  if (status.candidates.length && status.candidates.every((candidate) => candidate.state === 'not_installed')) return m.hub_copy_cli_not_installed();
  return m.hub_copy_no_provider();
}

function cortexHoldText(candidate: CortexStatus['candidates'][number]): string {
  const reason = candidate.hold?.kind === 'quota' ? m.hub_cli_quota_held()
    : candidate.hold?.kind === 'degraded' ? m.hub_cli_degraded() : m.hub_cli_held();
  const until = candidate.hold?.until ? new Date(candidate.hold.until) : null;
  if (!until || !Number.isFinite(until.getTime())) return reason;
  const time = new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(until);
  return m.hub_cli_held_until({ reason, time });
}

function cortexDetail(status: CortexStatus): string {
  const state: Record<string, () => string> = { ready: m.hub_cli_signed_in, unknown_auth: m.hub_cli_sign_in_unknown, check_failed: m.setup_auth_check_failed, held: m.hub_cli_held, logged_out: m.hub_cli_signed_out, not_installed: m.hub_cli_not_installed };
  return [m.hub_cli_detail_title(), ...status.candidates.map((c) => `${c.label}: ${c.state === 'held' ? cortexHoldText(c) : state[c.state]?.() ?? m.hub_cli_not_available()}`)].join('\n');
}
