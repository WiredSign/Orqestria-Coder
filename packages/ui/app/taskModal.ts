/**
 * Work item detail — ContentTrail's task detail modal, one to one
 * (resources/views/ads/task-board/index.blade.php 796–1260 markup, 1938–2700 behaviour): the parent
 * strip behind the header, the click-to-edit title with the type badge and priority dropdown, the
 * ClickUp-style status dropdown, the "…" menu, the two-column meta grid, subtasks, the Quill
 * description, the created row and the tabs with the round comment box.
 *
 * What the fields mean here:
 * - Assignee, reviewers and allocation follow MASTER-PRD "Allocation modes": Auto (default) lets
 *   the rules pick the lead by role and independent reviewers from other providers; Preferred AI
 *   names a lead the rules fall back from when it is unavailable; Manual fixes the lead (and,
 *   optionally, the reviewers) and waits for them instead of handing the work to someone else.
 *   A reviewer is never the lead.
 * - The status dropdown offers only the moves a person makes (backlog and ready, start, pause,
 *   resume, retry, cancel). The other columns belong to the agents and are shown disabled.
 * - ContentTrail's Attachments tab is here as it is (taskAttachments.ts): pictures, PDFs and documents
 *   the agents get with the work item. A picture pasted or dropped into the description or a comment
 *   is uploaded there too and shows inline (ContentTrail's uploadAndInsertImage). The Git tab shows
 *   the task branch, its commits and diffs, and integration into the default branch. Activity lists
 *   the phases, leads and blind reviews.
 * - "New task" opens the same modal on an unsaved draft (ContentTrail had a separate form
 *   modal): the same header, badges, status, meta grid and sections, every field editable, and a
 *   Create button instead of the tabs. Nothing reaches the runtime until Create.
 */
import { getLocale, m } from '@orqestria/i18n';
import { createAgentPicker, type AgentPicker } from '../src/agentPicker';
import {
  type Evidence,
  ApiError, type AllocationMode, type BrowserWait, type DocumentChangeProposal, type DynamicConsult, type Mode, type OrqestriaClient, type KnowledgeDocument, type RunDetail, type ServerAgent, type ServerCard, type ServerWorkflow, type SkillInfo, type StaleFlag, type Weight, type WeightRaise, type WorkItemDetail, type WorkItemPatch,
} from '../src/client/api';
import { renderUnifiedDiff } from '../src/diffView';
import { h, icon, initial } from '../src/dom';
import { renderWorkItemParts } from './roadmap/workItemParts';
import { renderBrowserWait } from './browserWait';
import { keyAskCard } from './projectKeys';
import { desktopAppsCard, testDatabaseCard } from './testDatabase';
import type { Messages } from '../src/i18n';
import { imageFiles, INLINE_IMAGE_TYPES, insertImageUploads } from '../src/imagePaste';
import { ATTACHMENT_IMAGE_CLASS, renderMarkdown, safeHref } from '../src/markdown';
import { phaseTitle } from '../src/phaseNames';
import { elapsedText, phaseStepStatuses, type StepStatus } from '../src/runSteps';
import { createPinPicker, type PinOption } from '../src/pinPicker';
import { renderAvatar } from '../src/render/card';
import { renderWorkItemLinks } from '../src/render/workItemLinks';
import { confirmAction } from '../src/render/confirmDialog';
import { createRichEditor, type RichEditor, type RichEditorImages } from '../src/richEditor';
import { workflowName, workflowNameByKey } from '../src/workflowNames';
import { attachmentImage, namePasted, showLightbox, trackFileDrag } from './attachments';
import { documentHref } from './appLinks';
import { timeAgo } from './dashboard';
import { gitItemHref } from './gitLinks';
import { DOC_FALLBACK_ICON, DOC_TYPES } from './knowledge';
import { blockParts, blockText, defaultRecoveryChoices, INTEGRATION_STATES } from './runText';
import { modelDecisionText, renderLeadAllocationResult } from './modelPicker';
import { TaskAttachments } from './taskAttachments';
import { TaskScreenshots } from './taskScreenshots';

type Tab = 'conversation' | 'attachments' | 'screenshots' | 'git' | 'activity';
type Attempt = RunDetail['attempts'][number];

/** What a screen reader hears after a step's name: its place in the run. */
const STEP_STATUS: Record<StepStatus, () => string> = {
  done: () => m.task_step_status_done(),
  passed: () => m.task_step_status_passed(),
  not_run: () => m.task_step_status_not_run(),
  failed: () => m.task_step_status_failed(),
  unverified: () => m.task_step_status_unverified(),
  active: () => m.task_step_status_active(),
  waiting: () => m.task_step_status_waiting(),
  paused: () => m.task_step_status_paused(),
  blocked: () => m.task_step_status_blocked(),
  stopped: () => m.task_step_status_stopped(),
  pending: () => m.task_step_status_pending(),
};
/** The mark in front of a step; the active step's spinner and the pending step's dashed ring are drawn by CSS. */
const STEP_ICON: Partial<Record<StepStatus, string>> = { done: 'bx-check', passed: 'bx-check', not_run: 'bx-minus-circle', failed: 'bx-x-circle', unverified: 'bx-question-mark', waiting: 'bx-time-five', paused: 'bx-pause', blocked: 'bx-error-circle', stopped: 'bx-stop' };

function recoveryAction(run: RunDetail | null): 'check' | 'instruct' | null {
  if (run?.state !== 'blocked' || budgetBlocked(run)) return null;
  switch (run.blockedDetail?.code) {
    case 'recovery_required': return 'check';
    case 'review_repeated':
    case 'review_rounds':
    case 'review_stagnation':
    case 'review_decision':
    case 'exchange_limit':
    case 'lead_question':
    case 'evidence_missing':
    case 'tests_rounds':
    case 'tryout_rounds':
    case 'verification_failed':
    case 'needs_brief':
    case 'block_unusable':
      return 'instruct';
    default:
      // A wait the runtime ends by itself asks nothing of the person; the banner says what it waits for.
      if (!run.unblockQuestion && run.recoveryActivity?.state === 'waiting' && !run.leadWaiting) return null;
      return run.unblockQuestion || run.recoveryActivity ? 'instruct' : null;
  }
}

export interface TaskModalDeps {
  openScheduled?: () => void;
  client: OrqestriaClient;
  messages: Messages;
  /** The board's card, kept current by the event stream. */
  card: (id: string) => ServerCard | undefined;
  /** Every card of the board: the ones that wait for a task are found among them. */
  cards?: () => ServerCard[];
  /** Opens a Knowledge Base document (a proposal of the work item's Knowledge update waits there). */
  openDocument?: (documentId: string) => void;
  /** Opens the Roadmap (at a part the work item builds). */
  openRoadmap?: (itemId: string) => void;
}

interface Loaded {
  card: ServerCard;
  item: WorkItemDetail;
  run: RunDetail | null;
  team: ServerAgent[];
  stale: StaleFlag[];
  /** Document changes of the run's Knowledge update that wait for a person on the Knowledge Base. */
  proposals: DocumentChangeProposal[];
  /** Agents of this run that wait for the person in the browser. */
  waits: BrowserWait[];
  /** Skills and documents to pin, loaded when something is pinned or a pin editor opens. */
  catalogs?: Catalogs;
  /** Every workflow, archived ones included, loaded once per open; missing when the runtime did not answer. */
  workflows?: ServerWorkflow[];
}

interface Catalogs {
  skills: SkillInfo[];
  documents: KnowledgeDocument[];
}

type PinKind = 'skills' | 'knowledge';
/** The context reason the runtime records for a pinned document (knowledge.ts). */
const PINNED_REASON = 'pinned to this work item'; // i18n-ignore
/** The context reason the runtime records for a document the run's Knowledge review found relevant (knowledge.ts REVIEW_RELEVANT). */
const REVIEW_RELEVANT_REASON = 'found relevant by the knowledge review'; // i18n-ignore
/** The context reason the runtime records for the work item's own documents. */
const OWN_REASON = 'this work item'; // i18n-ignore
/** The context reasons the runtime records in English (knowledge.ts, learning/experience.ts), in the reader's words. */
const CONTEXT_REASONS: Record<string, () => string> = {
  [PINNED_REASON]: m.task_knowledge_reason_pinned,
  [OWN_REASON]: m.task_knowledge_reason_own,
  'parent work item': m.task_knowledge_reason_parent, // i18n-ignore
  'project overview': m.task_knowledge_reason_overview, // i18n-ignore
  'accepted project design': m.task_knowledge_reason_design, // i18n-ignore
  'relevant observed decision consequences': m.task_knowledge_reason_experience, // i18n-ignore
  'read by this step': m.task_knowledge_reason_step, // i18n-ignore
  'project-wide document': m.task_knowledge_reason_project, // i18n-ignore
  'decisions of another work item': m.task_knowledge_reason_decisions, // i18n-ignore
};

/** Why a document was read, translated; null for a reason this interface does not know. */
function contextReasonText(reason: string | null | undefined): string | null {
  if (!reason) return null;
  const known = CONTEXT_REASONS[reason];
  if (known) return known();
  const related = /^related: matched "(.*)"$/.exec(reason);
  if (!related) return null;
  return related[1] === 'keywords' ? m.task_knowledge_reason_related_keywords() : m.task_knowledge_reason_related({ term: related[1]! });
}

/** The columns a work item is in before it starts; its workflow can be changed there. */
const UNSTARTED = ['backlog', 'ready'];
/** A run that is going or waiting for a person: packages/server/src/orchestrator.ts RunState without blocked, failed, cancelled and completed. */
const OPEN_RUN_STATES = ['active', 'waiting_approval', 'paused'];
/** How much of an image's prompt its timeline entry shows before it is opened. */
const PROMPT_PREVIEW_CHARS = 140;
/** The workflow that starts work of this type when nothing else is chosen (the runtime keeps one default per type). */
const defaultWorkflow = (workflows: ServerWorkflow[] | undefined, type: string) => workflows?.find((w) => !w.archivedAt && w.defaultFor.includes(type));
/** An automatic step (merge_resolution, preview) when the workflow puts a gate on it, else nothing. */
const automaticGate = (workflow: ServerWorkflow, type: 'merge_resolution' | 'preview'): string[] => (workflow.automatic?.[type]?.gate ? [type] : []);
/**
 * The step types of a workflow that stop for approval, in run order: the gates a work item starts
 * with (packages/server/src/workflow/store.ts gatedTypes). Merge resolution runs before the steps,
 * Preview after them.
 */
const gatedTypes = (workflow: ServerWorkflow | undefined): string[] => (workflow
  ? [...automaticGate(workflow, 'merge_resolution'), ...workflow.steps.filter((step) => step.gate).map((step) => step.type), ...automaticGate(workflow, 'preview')]
  : []);
/** The steps a work item's gate chips offer before it runs: the workflow's, and the automatic ones it gates. */
const gateChoices = (workflow: ServerWorkflow | undefined): string[] => (workflow
  ? [...automaticGate(workflow, 'merge_resolution'), ...workflow.steps.map((step) => step.type), ...automaticGate(workflow, 'preview')]
  : []);

/** Stands for an element inside a message ("Created {time}"); withNode puts the element there. */
const SLOT = '';
/** The message's text around SLOT, with the element in its place ("Created ", <time>). */
const withNode = (text: string, node: Node): Array<string | Node> =>
  text.split(SLOT).flatMap((part, i) => (i ? [node, part] : [part])).filter((part) => part !== '');

/** A state, verdict or other id from the runtime in words ("waiting_approval" → "waiting approval"); an unknown one reads as its id. */
const said = (words: Record<string, () => string>, id: string) => words[id]?.() ?? id.replace(/_/g, ' ');

/** A run blocked because its agent runs are used up: Retry gives it ten more. Older runs say it only in English. */
/** Each kind of proof of an acceptance criterion, as the card names it. */
const PROOF: Record<Evidence['kind'], () => string> = {
  test: () => m.task_evidence_test(),
  preview: () => m.task_evidence_preview(),
  review: () => m.task_evidence_review(),
  person: () => m.task_evidence_person(),
};


function consultContext(consult: DynamicConsult): HTMLElement {
  const levels = { question: m.dynamic_context_question, goals: m.dynamic_context_goals, run: m.dynamic_context_run };
  const context = h('div', { class: 'td-consult-context' });
  const snapshot = consult.contextSnapshot;
  if (consult.contextLevel && consult.contextLevel !== snapshot?.level) {
    context.append(h('p', {}, m.dynamic_context_requested({ level: levels[consult.contextLevel]() })));
  }
  if (!snapshot) {
    context.append(h('p', { class: 'td-muted' }, consult.contextLevel ? m.dynamic_context_unprepared() : m.dynamic_context_unavailable()));
    return context;
  }
  context.append(
    h('p', {}, m.dynamic_context_recorded({ level: levels[snapshot.level]() })),
    h('p', {}, snapshot.repository === 'read_only' ? m.dynamic_context_repository_read_only() : m.dynamic_context_repository_none()),
    h('p', { class: 'td-muted' }, snapshot.truncated ? m.dynamic_context_truncated() : m.dynamic_context_not_truncated()));
  if (snapshot.historyPath) {
    context.append(h('p', { class: 'td-muted' }, m.dynamic_context_history_file()),
      h('p', {}, h('code', { class: 'td-consult-context__history' }, snapshot.historyPath)));
  } else if (snapshot.truncated) {
    context.append(h('p', { class: 'td-muted' }, m.dynamic_context_no_history_file()));
  }
  const sources = m.dynamic_context_sources({ count: new Intl.NumberFormat(getLocale()).format(snapshot.sourceRefs.length) });
  context.append(
    h('details', { class: 'td-consult-context__prompt' }, h('summary', {}, m.dynamic_context_prompt()), h('pre', { tabindex: 0 }, snapshot.prompt)),
    snapshot.sourceRefs.length
      ? h('details', { class: 'td-consult-context__sources' }, h('summary', {}, sources), h('ul', {}, ...snapshot.sourceRefs.map(ref => h('li', {}, h('code', {}, ref)))))
      : h('p', { class: 'td-muted' }, sources));
  return context;
}

function budgetBlocked(run: RunDetail): boolean {
  // A run that spent its allowance cannot go on with a retry, whatever block it names (the server's budgetReason).
  if (run.budget && run.executionCount >= run.budget.maxExecutions) return true;
  if (run.blockedDetail) return run.blockedDetail.code === 'budget_used';
  const reason = run.blockedReason ?? '';
  return reason.includes('budget') || reason.includes('agent runs'); // i18n-ignore
}

/** packages/server/src/orchestrator.ts RunState. */
const RUN_STATES: Record<string, () => string> = {
  active: () => m.task_run_state_active(),
  waiting_approval: () => m.task_run_state_waiting_approval(),
  paused: () => m.task_run_state_paused(),
  blocked: () => m.task_run_state_blocked(),
  failed: () => m.task_run_state_failed(),
  cancelled: () => m.task_run_state_cancelled(),
  completed: () => m.task_run_state_completed(),
};

/** packages/server/src/orchestrator.ts AttemptState. */
const ATTEMPT_STATES: Record<string, () => string> = {
  queued: () => m.task_attempt_state_queued(),
  preparing: () => m.task_attempt_state_preparing(),
  executing: () => m.task_attempt_state_executing(),
  reviewing: () => m.task_attempt_state_reviewing(),
  revision_requested: () => m.task_attempt_state_revision_requested(),
  approved: () => m.task_attempt_state_approved(),
  waiting_approval: () => m.task_attempt_state_waiting_approval(),
  transitioning: () => m.task_attempt_state_transitioning(),
  complete: () => m.task_attempt_state_complete(),
  failed: () => m.task_attempt_state_failed(),
  cancelled: () => m.task_attempt_state_cancelled(),
};

/** packages/server/src/workflow/reviews.ts verdicts. */
const VERDICTS: Record<string, () => string> = {
  approved: () => m.task_verdict_approved(),
  changes_requested: () => m.task_verdict_changes_requested(),
  rejected: () => m.task_verdict_rejected(),
};

/** How an integration into the default branch ended (Integration['state']). */

/** Why a skill cannot reach a prompt (SkillInfo.usable is false), with what to do on the Skills page. */
function skillProblem(skill: SkillInfo): string {
  if (skill.trust === 'blocked') return m.task_pins_skill_inactive();
  if (skill.status === 'missing') return m.task_pins_skill_missing();
  if (skill.trust === 'untrusted') return m.task_pins_skill_untrusted();
  return m.task_pins_skill_changed();
}

/** ContentTrail's status colours (dot) with text darkened to 4.5:1 on the tinted trigger. */
export const STATUS: Record<string, { dot: string; text: string }> = {
  backlog: { dot: '#64748b', text: '#475569' },
  ready: { dot: '#3b82f6', text: '#1d4ed8' },
  running: { dot: '#f97316', text: '#c2410c' },
  paused: { dot: '#94a3b8', text: '#475569' },
  waiting_approval: { dot: '#f59e0b', text: '#b45309' },
  validating: { dot: '#8b5cf6', text: '#6d28d9' },
  blocked: { dot: '#ef4444', text: '#b91c1c' },
  failed: { dot: '#ef4444', text: '#b91c1c' },
  done: { dot: '#22c55e', text: '#047857' },
  cancelled: { dot: '#94a3b8', text: '#475569' },
};
const STATUS_ORDER = ['backlog', 'ready', 'running', 'paused', 'waiting_approval', 'validating', 'blocked', 'done', 'cancelled'];

/** ContentTrail's priority icons (prioIconsMap). */
const PRIORITY_ICONS: Record<string, string> = { low: 'bx-down-arrow-alt', medium: 'bx-minus', high: 'bx-up-arrow-alt', urgent: 'bx-chevrons-up' };

/** The weights in the order the editor lists them, with their labels. */
const WEIGHTS: Weight[] = ['light', 'normal', 'heavy'];
const WEIGHT_LABEL: Record<Weight, () => string> = { light: m.task_weight_light, normal: m.task_weight_normal, heavy: m.task_weight_heavy };
/** Why the runtime raised a weight to heavy, as the card says it. */
const WEIGHT_RAISED: Record<WeightRaise, (args: { detail: string }) => string> = {
  repeated_finding: m.task_weight_raised_repeated_finding, failed_attempt: m.task_weight_raised_failed_attempt, block: m.task_weight_raised_block, sensitive_path: m.task_weight_raised_sensitive_path, external_effect: m.task_weight_raised_external_effect,
};
/** A reviewer seat's mode, as the reviewer's tag says it. */
const MODE_LABEL: Record<Mode, () => string> = { verify: m.task_review_role_verify, challenge: m.task_review_role_challenge, ideate: m.task_review_role_ideate };

const ALLOCATION: Record<AllocationMode, { label: () => string; help: () => string }> = {
  auto: { label: () => m.task_alloc_auto(), help: () => m.task_alloc_auto_help() },
  preferred: { label: () => m.task_alloc_preferred(), help: () => m.task_alloc_preferred_help() },
  manual: { label: () => m.task_alloc_manual(), help: () => m.task_alloc_manual_help() },
};

/** Types offered for a new work item, with the workflow each one runs. */
const NEW_TYPES = ['task', 'subtask', 'bug', 'spike', 'epic'] as const;

interface Draft {
  projectId: string;
  /** The column the work starts in; agents move it from there. */
  state: 'backlog' | 'ready';
  /** The person chose the workflow, so a change of type leaves it alone instead of following the type's default. */
  workflowPicked: boolean;
}

interface Move {
  hint: string;
  act: (reason?: string) => Promise<unknown>;
  confirm?: string;
  /** The confirmation asks why, and `act` gets the answer: the lead reads it before the next plan. */
  asksWhy?: boolean;
}

export class TaskModal {
  private readonly d: TaskModalDeps;
  private readonly dialog: HTMLDialogElement;
  private id: string | null = null;
  private data: Loaded | null = null;
  private tab: Tab = 'conversation';
  private opener: HTMLElement | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private refreshLoading = false;
  private refreshPending = false;
  private loadToken = 0;
  /** Sections being edited are left alone by live refreshes. */
  private readonly editing = new Set<'title' | 'description' | 'acceptance' | 'allocation' | 'workflow' | 'weight' | PinKind>();
  private workflowsToken = 0;

  // Persistent parts: rebuilt section by section, so a refresh never drops what is being typed.
  private readonly parentStrip = h('div', { class: 'td-parent', hidden: true });
  /** "Roadmap: Ügyfelek › Ügyféladatlap": the parts the work item builds (roadmap/workItemParts.ts). */
  private readonly roadmapSlot = h('div', { class: 'td-roadmap-slot' });
  private readonly header = h('header', { class: 'td-header' });
  private readonly titleBox = h('div', { class: 'td-title-group' });
  private readonly badges = h('div', { class: 'td-badges' });
  private statusBox: HTMLElement = h('div', { class: 'td-dropdown' });
  private readonly banners = h('div', { class: 'td-banners' });
  /** The run's steps, each done, current or ahead, and a live line for the step at work. */
  private readonly steps = h('section', { class: 'td-steps' });
  private stepsTimer: ReturnType<typeof setInterval> | undefined;
  /** The live line's list of what the agents did is open; kept while the window shows the same task. */
  private trailOpen = false;
  private readonly meta = h('div', { class: 'td-meta' });
  private readonly subtasks = h('section', { class: 'td-subtasks', hidden: true });
  private readonly description = h('section', { class: 'td-section' });
  private readonly acceptance = h('section', { class: 'td-section' });
  private readonly created = h('div', { class: 'td-created' });
  private readonly tabs = h('div', { class: 'td-tabs', role: 'tablist', 'aria-label': m.task_tabs_label() });
  private readonly tabPanel = h('div', { class: 'td-tabpanel', role: 'tabpanel', id: 'td-tabpanel' });
  private readonly conversationList = h('div', { class: 'td-comments' });
  private composer: HTMLElement | null = null;
  private recoveryPanel: { key: string; element: HTMLElement } | null = null;
  private descriptionEditor: RichEditor | null = null;
  private readonly more: HTMLElement;
  /** Set while the modal shows a new, not yet created work item. */
  private draft: Draft | null = null;
  private draftAcceptance: HTMLTextAreaElement | null = null;
  private readonly createError = h('p', { class: 'cai-error td-create__error', role: 'alert' });
  private readonly createButton = h('button', { type: 'button', class: 'cai-button cai-button--dark' }, icon('bx-plus'), ` ${m.task_create_work_item()}`);
  private readonly footer = h('footer', { class: 'td-create', hidden: true });
  /** ContentTrail's Attachments tab; a new work item shows the same panel above its Create button. */
  private readonly attachments: TaskAttachments;
  private readonly attachmentBadge = h('span', { class: 'td-tab__badge', hidden: true });
  /** What the Preview phase photographed of the dev server; the tab shows for runs that take pictures. */
  private readonly screenshots: TaskScreenshots;
  private readonly screenshotBadge = h('span', { class: 'td-tab__badge', hidden: true });
  private readonly draftFiles = h('section', { class: 'td-section td-draft-files', hidden: true });
  private readonly dropOverlay = h('div', { class: 'td-drop', hidden: true, 'aria-hidden': 'true' },
    h('div', { class: 'td-drop__inner' }, icon('bx-cloud-upload'), h('span', {}, m.task_drop_files())));
  /**
   * ContentTrail's inline image upload: a picture pasted or dropped into the description or a
   * comment is uploaded to the work item (so the Attachments tab and the agents get it too).
   */
  private readonly editorImages: RichEditorImages = {
    upload: (file) => this.attachments.upload(namePasted(file)),
    url: (id) => this.d.client.attachmentUrl(id),
  };

  constructor(deps: TaskModalDeps) {
    this.d = deps;
    this.dialog = h('dialog', { class: 'task-modal', 'aria-labelledby': 'td-title' });
    const close = h('button', { type: 'button', class: 'td-close', 'aria-label': m.common_close() }, icon('bx-x'));
    close.addEventListener('click', () => this.requestClose());
    this.more = this.moreMenu();
    this.header.append(
      h('div', { class: 'td-header__main' }, this.titleBox, this.badges),
      this.statusBox,
      this.more,
      close);
    const cancelCreate = h('button', { type: 'button', class: 'cai-button' }, m.common_cancel());
    cancelCreate.addEventListener('click', () => this.requestClose());
    this.createButton.addEventListener('click', () => void this.create());
    this.footer.append(this.createError, h('div', { class: 'td-create__actions' }, cancelCreate, this.createButton));
    this.attachments = new TaskAttachments({
      client: deps.client,
      onCount: (count) => {
        this.attachmentBadge.hidden = count === 0;
        this.attachmentBadge.textContent = String(count);
      },
    });
    this.screenshots = new TaskScreenshots({
      client: deps.client,
      onCount: (count) => {
        this.screenshotBadge.hidden = !count;
        this.screenshotBadge.textContent = String(count ?? 0);
        this.renderTabs();
      },
    });
    for (const [key, label] of [['conversation', m.task_tab_conversation()], ['attachments', m.task_tab_attachments()], ['screenshots', m.task_tab_screenshots()], ['git', m.task_tab_git()], ['activity', m.task_tab_activity()]] as const) {
      const badge = key === 'attachments' ? this.attachmentBadge : key === 'screenshots' ? this.screenshotBadge : null;
      const t = h('button', { type: 'button', class: 'td-tab', role: 'tab', id: `td-tab-${key}`, 'aria-controls': 'td-tabpanel', 'aria-selected': 'false' }, label, badge);
      t.addEventListener('click', () => {
        this.tab = key;
        this.renderTabs();
        void this.renderTabPanel();
      });
      this.tabs.appendChild(t);
    }
    this.dialog.append(this.parentStrip, this.header, h('div', { class: 'td-body' },
      this.banners, this.steps, this.roadmapSlot, this.meta, this.subtasks, this.description, this.acceptance, this.draftFiles, this.created, this.tabs, this.tabPanel), this.footer, this.dropOverlay);
    this.meta.addEventListener('click', (event) => {
      if ((event.target as Element).closest('a')) this.close();
    });
    // Files dropped anywhere on the modal are attached (the description editor and the comment box
    // keep their own drop: a picture goes into the text there).
    trackFileDrag(this.dialog, {
      accept: (event) => Boolean(this.data) && !(event.target as Element | null)?.closest?.('.ql-editor, .td-attach__drop, .td-composer__input'),
      onDragging: (dragging) => {
        this.dropOverlay.hidden = !dragging;
      },
      onDrop: (files) => {
        if (!this.draft && this.tab !== 'attachments') {
          this.tab = 'attachments';
          this.renderTabs();
          void this.renderTabPanel();
        }
        void this.attachments.add(files);
      },
    });
    // Escape closes an open menu first, and the modal only then (asking when an edit is unsaved).
    this.dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      if (this.dialog.querySelector('.td-menu:not([hidden])')) this.closeMenus();
      else this.requestClose();
    });
    // A click on the backdrop closes, as in ContentTrail; a drag that only ends there does not.
    let downOnBackdrop = false;
    this.dialog.addEventListener('mousedown', (event) => {
      downOnBackdrop = event.target === this.dialog;
    });
    this.dialog.addEventListener('click', (event) => {
      if (event.target === this.dialog && downOnBackdrop) this.requestClose();
      if (!(event.target as Element).closest?.('.td-dropdown')) this.closeMenus();
    });
    document.body.appendChild(this.dialog);
  }

  get openId(): string | null {
    return this.id;
  }

  async open(id: string, tab?: Tab, section?: 'knowledge'): Promise<void> {
    if (!this.id && !this.draft) this.opener = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
    if (this.draft) {
      this.attachments.discardDraft();
      this.setDraft(null);
    }
    if (this.id !== id) {
      this.roadmapSlot.replaceChildren();
      this.editing.clear();
      this.descriptionEditor = null;
      this.composer = null;
      this.recoveryPanel = null;
      this.data = null;
      this.tab = 'conversation';
      this.trailOpen = false;
    }
    if (tab) this.tab = tab;
    this.id = id;
    await this.load();
    if (this.id !== id) return;
    if (!this.dialog.open) {
      this.dialog.showModal();
      this.dialog.querySelector<HTMLElement>('#td-title')?.focus();
    }
    if (section === 'knowledge') {
      const heading = this.meta.querySelector<HTMLElement>('#td-meta-knowledge');
      heading?.setAttribute('tabindex', '-1');
      heading?.focus({ preventScroll: true });
      heading?.scrollIntoView?.({ block: 'start' });
    }
  }

  /** Opens the modal on a new work item; it is created only when the person presses Create. */
  async openCreate(projectId: string): Promise<void> {
    if (this.id || this.draft) this.close();
    this.roadmapSlot.replaceChildren();
    this.opener = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
    this.editing.clear();
    this.composer = null;
    this.tab = 'conversation';
    const [team, workflows] = await Promise.all([this.d.client.team().catch(() => [] as ServerAgent[]), this.fetchWorkflows()]);
    // A new work item starts on its type's default workflow, with the gates that workflow sets.
    const start = defaultWorkflow(workflows, 'task');
    const now = new Date().toISOString();
    this.data = {
      card: {
        id: '', title: '', type: 'task', priority: 'medium', state: 'backlog', phase: null, parent: null, lead: null, reviewers: [], commentCount: 0,
        subtasks: [], workingAgent: null, reviewVerdict: null, dependsOn: [], runState: null, blockedReason: null, pendingApprovalId: null, progress: null,
      },
      item: {
        id: '', projectId, parentId: null, type: 'task', title: '', description: '', acceptance: [], priority: 'medium', state: 'backlog', template: start?.key ?? null,
        preferredLeadAgentId: null, allocationMode: 'auto', manualReviewerIds: [], approvalPhases: gatedTypes(start), pinnedSkillIds: [], pinnedDocumentIds: [],
        source: 'user', version: 0, createdAt: now, updatedAt: now, createdBy: 'user',
      },
      run: null,
      team,
      stale: [],
      proposals: [],
      waits: [],
      ...(workflows ? { workflows } : {}),
    };
    this.attachments.setTarget(projectId, null);
    this.setDraft({ projectId, state: 'backlog', workflowPicked: false });
    this.render();
    if (!this.dialog.open) this.dialog.showModal();
    this.dialog.querySelector<HTMLElement>('#td-title')?.focus();
  }

  /** Closes unless an edit would be lost and the person keeps it. */
  requestClose(): void {
    const unsaved = this.draft
      ? Boolean(this.data?.item.title.trim() || this.descriptionEditor?.dirty || this.draftAcceptance?.value.trim() || this.attachments.draftIds().length)
      : (this.editing.has('description') && this.descriptionEditor?.dirty) || this.editing.has('acceptance') || (this.metaEditing() && !this.editing.has('workflow'));
    if (unsaved && !confirm(this.draft ? m.task_discard_new() : m.task_discard_changes())) return;
    this.close();
  }

  close(): void {
    if (!this.id && !this.draft) return;
    // A new work item that was not created takes its uploads with it.
    if (this.draft) this.attachments.discardDraft();
    this.id = null;
    this.setDraft(null);
    this.data = null;
    this.editing.clear();
    clearTimeout(this.refreshTimer);
    this.refreshTimer = undefined;
    this.refreshPending = false;
    clearInterval(this.stepsTimer);
    if (this.dialog.open) this.dialog.close();
    if (this.opener?.isConnected) this.opener.focus();
    this.opener = null;
  }

  /** Coalesce events without waiting for the stream to go quiet or overlapping slow reads. */
  refreshSoon(): void {
    if (!this.id) return;
    if (this.refreshLoading) { this.refreshPending = true; return; }
    if (this.refreshTimer !== undefined) return;
    this.refreshTimer = setTimeout(async () => {
      this.refreshTimer = undefined;
      this.refreshLoading = true;
      try { await this.load(); }
      finally {
        this.refreshLoading = false;
        if (this.refreshPending) {
          this.refreshPending = false;
          this.refreshSoon();
        }
      }
    }, 400);
  }

  // ------------------------------------------------------------------ loading

  private async load(): Promise<void> {
    const id = this.id;
    if (!id) return;
    const card = this.d.card(id);
    if (!card) return;
    const token = ++this.loadToken;
    const { client } = this.d;
    try {
      const [item, run, team, stale, fetched] = await Promise.all([
        client.workItem(id),
        client.run(id).catch(() => null),
        this.data?.team ? Promise.resolve(this.data.team) : client.team().catch(() => [] as ServerAgent[]),
        card.staleDocuments ? client.stale(id).catch(() => [] as StaleFlag[]) : Promise.resolve([] as StaleFlag[]),
        this.data?.workflows ? Promise.resolve(undefined) : this.fetchWorkflows(),
      ]);
      if (token !== this.loadToken || this.id !== id) return;
      // A run with a Knowledge update may leave document changes for a person; it is only asked then.
      const proposals = run?.phases.includes('knowledge_update') ? await client.workItemProposals(id).catch(() => [] as DocumentChangeProposal[]) : [];
      if (token !== this.loadToken || this.id !== id) return;
      // Only a run that is going on can have an agent waiting in the browser.
      const waits = run?.state === 'active' ? (await client.browserWaits(item.projectId).catch(() => [] as BrowserWait[])).filter((w) => w.runId === run.id) : [];
      if (token !== this.loadToken || this.id !== id) return;
      // Pinned ids need the catalogs for their names; they are kept while the project stays the same.
      const pinned = Boolean(item.pinnedSkillIds?.length || item.pinnedDocumentIds?.length);
      const catalogs = this.data?.catalogs && this.data.item.projectId === item.projectId ? this.data.catalogs : pinned ? await this.fetchCatalogs(item.projectId) : undefined;
      if (token !== this.loadToken || this.id !== id) return;
      // A list that arrived while this load ran (onWorkflowsChanged) is newer than the one fetched here.
      const workflows = this.data?.workflows ?? fetched;
      const linked = await client.workItemLinks?.(item.projectId).catch(() => undefined);
      if (token !== this.loadToken || this.id !== id) return;
      const currentCard = this.d.card(id) ?? card;
      this.data = { card: linked?.[id] ? { ...currentCard, links: linked[id] } : currentCard, item, run, team, stale: stale.filter((f) => f.state === 'stale'), proposals, waits, ...(catalogs ? { catalogs } : {}), ...(workflows ? { workflows } : {}) };
      // The tab's badge counts the files before the tab is opened.
      this.attachments.setTarget(item.projectId, id);
      void this.attachments.load();
      this.screenshots.setTarget(id);
      void this.screenshots.load();
    } catch (error) {
      if (token !== this.loadToken || this.id !== id) return;
      this.banners.replaceChildren(h('div', { class: 'td-banner td-banner--danger', role: 'alert' }, error instanceof ApiError ? error.message : String(error)));
      return;
    }
    this.render();
    void this.renderRoadmap(id);
    await this.renderTabPanel(true);
  }

  private async fetchCatalogs(projectId: string): Promise<Catalogs> {
    const [skills, documents] = await Promise.all([
      this.d.client.skills(projectId).catch(() => [] as SkillInfo[]),
      this.d.client.knowledge(projectId).catch(() => [] as KnowledgeDocument[]),
    ]);
    return { skills, documents };
  }

  /** Every workflow, archived ones too: work and runs that used one keep its name. Undefined when the runtime does not answer. */
  private async fetchWorkflows(): Promise<ServerWorkflow[] | undefined> {
    try {
      return await this.d.client.workflows({ archived: true });
    } catch {
      return undefined;
    }
  }

  /**
   * A workflow was saved somewhere: loads the list again. It names the workflow, offers the
   * choices and sets the gate chips, so the meta cells are drawn anew, unless an editor is open.
   */
  onWorkflowsChanged(): void {
    if (!this.data) return;
    const token = ++this.workflowsToken;
    void this.fetchWorkflows().then((workflows) => {
      if (!workflows || token !== this.workflowsToken || !this.data) return;
      this.data.workflows = workflows;
      if (!this.metaEditing()) this.renderMeta();
    });
  }

  /** The allocation, workflow, weight and pin editors take over meta cells, which live refreshes then leave alone. */
  private metaEditing(): boolean {
    return this.editing.has('allocation') || this.editing.has('workflow') || this.editing.has('weight') || this.editing.has('skills') || this.editing.has('knowledge');
  }

  private render(): void {
    if (!this.data) return;
    this.renderParent();
    if (!this.editing.has('title')) this.renderTitle();
    this.renderBadges();
    this.renderStatus();
    this.renderBanners();
    this.renderSteps();
    if (!this.metaEditing()) this.renderMeta();
    this.renderSubtasks();
    if (!this.editing.has('description')) this.renderDescription();
    if (!this.editing.has('acceptance')) this.renderAcceptance();
    this.renderCreated();
    this.renderTabs();
  }

  private agent(id: string | null | undefined): ServerAgent | undefined {
    return id ? this.data?.team.find((a) => a.id === id) : undefined;
  }

  private async save(patch: WorkItemPatch): Promise<boolean> {
    if (this.draft && this.data) {
      this.applyToDraft(patch);
      return true;
    }
    if (!this.id || !this.data) return false;
    try {
      this.data.item = { ...this.data.item, ...(await this.d.client.updateWorkItem(this.id, patch)) };
      return true;
    } catch (error) {
      alert(error instanceof ApiError ? error.message : String(error));
      return false;
    }
  }

  // ------------------------------------------------------------------ new work item (draft)

  private setDraft(draft: Draft | null): void {
    this.draft = draft;
    const on = Boolean(draft);
    this.dialog.classList.toggle('task-modal--create', on);
    this.footer.hidden = !on;
    this.more.hidden = on;
    this.created.hidden = on;
    this.tabs.hidden = on;
    this.tabPanel.hidden = on;
    this.draftFiles.hidden = !on;
    if (on) this.draftFiles.replaceChildren(h('div', { class: 'td-meta__label td-section__label' }, icon('bx-paperclip'), m.task_tab_attachments()), this.attachments.el);
    this.createError.textContent = '';
    this.createButton.disabled = false;
    if (on) {
      this.dialog.removeAttribute('aria-labelledby');
      this.dialog.setAttribute('aria-label', m.task_new_task());
    } else {
      this.dialog.removeAttribute('aria-label');
      this.dialog.setAttribute('aria-labelledby', 'td-title');
      this.draftAcceptance = null;
      this.descriptionEditor = null;
    }
  }

  /** The draft takes edits the way the runtime would, so the same renderers show them. */
  private applyToDraft(patch: WorkItemPatch): void {
    const { item, card } = this.data!;
    const { allocation, ...fields } = patch;
    delete fields.expectedVersion;
    Object.assign(item, fields);
    // The runtime gives the work item the gates of the workflow it is moved to, unless the same patch sets them.
    if (patch.template !== undefined && patch.approvalPhases === undefined) item.approvalPhases = gatedTypes(this.workflow(patch.template));
    card.title = item.title;
    card.priority = item.priority;
    if (allocation) {
      item.allocationMode = allocation.mode;
      item.preferredLeadAgentId = allocation.leadAgentId ?? null;
      item.manualReviewerIds = allocation.reviewerAgentIds ?? [];
    }
  }

  private setDraftType(type: ServerCard['type']): void {
    const { item, card } = this.data!;
    card.type = type;
    item.type = type;
    // The type's default workflow, with its gates, unless the person picked one.
    if (!this.draft!.workflowPicked) {
      const start = defaultWorkflow(this.data!.workflows, type);
      item.template = start?.key ?? null;
      item.approvalPhases = gatedTypes(start);
    }
    this.renderBadges();
    if (!this.metaEditing()) this.renderMeta();
  }

  private draftMoves(): Record<string, Move> {
    const set = (state: Draft['state']) => async () => {
      this.draft!.state = state;
      this.data!.card.state = state;
      this.data!.item.state = state;
      this.renderStatus();
    };
    return { backlog: { hint: '', act: set('backlog') }, ready: { hint: '', act: set('ready') } };
  }

  /** Creates the drafted work item; the card then arrives on the board through the event stream. */
  private async create(): Promise<void> {
    const draft = this.draft;
    if (!draft || !this.data || this.createButton.disabled) return;
    const { item, workflows } = this.data;
    const title = item.title.trim();
    if (!title) {
      this.createError.textContent = m.task_create_need_title();
      this.dialog.querySelector<HTMLElement>('#td-title')?.focus();
      return;
    }
    const description = (this.descriptionEditor?.getMarkdown() ?? item.description).trim();
    const acceptance = (this.draftAcceptance?.value ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
    const { client } = this.d;
    if (this.attachments.busy()) {
      this.createError.textContent = m.task_create_wait_uploads();
      return;
    }
    this.createError.textContent = '';
    this.createButton.disabled = true;
    let created: { id: string };
    try {
      created = await client.createWorkItem(draft.projectId, {
        type: item.type,
        title,
        priority: item.priority,
        ...(description ? { description } : {}),
        ...(acceptance.length ? { acceptance } : {}),
        ...(item.template ? { template: item.template } : {}),
        // Sent whenever the workflows loaded: left out, the runtime gives the work item the gates of its workflow, also when
        // every chip is off. Without the list the modal knows no gates, so the runtime's are the ones to keep.
        ...(workflows ? { approvalPhases: item.approvalPhases } : {}),
        ...(item.allocationMode === 'preferred' && item.preferredLeadAgentId ? { preferredLeadAgentId: item.preferredLeadAgentId } : {}),
      });
    } catch (error) {
      this.createButton.disabled = false;
      this.createError.textContent = error instanceof Error ? error.message : String(error);
      return;
    }
    // Creation takes a preferred lead only; fixed agents, pins and the starting column follow it.
    const failed: string[] = [];
    const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));
    if (item.allocationMode === 'manual') {
      await client.updateWorkItem(created.id, { allocation: { mode: 'manual', leadAgentId: item.preferredLeadAgentId, reviewerAgentIds: item.manualReviewerIds } })
        .catch((error: unknown) => failed.push(m.task_create_failed_agents({ reason: reason(error) })));
    }
    const pinnedSkillIds = item.pinnedSkillIds ?? [];
    const pinnedDocumentIds = item.pinnedDocumentIds ?? [];
    if (pinnedSkillIds.length || pinnedDocumentIds.length) {
      await client.updateWorkItem(created.id, { pinnedSkillIds, pinnedDocumentIds })
        .catch((error: unknown) => failed.push(m.task_create_failed_pins({ reason: reason(error) })));
    }
    const files = this.attachments.draftIds();
    if (files.length) {
      await client.adoptAttachments(created.id, files).catch((error: unknown) => failed.push(m.task_create_failed_files({ reason: reason(error) })));
    }
    // The files are the work item's now: closing the draft must not delete them.
    this.attachments.setTarget(draft.projectId, created.id);
    if (draft.state === 'ready') {
      await client.transition(created.id, 'ready').catch((error: unknown) => failed.push(m.task_create_failed_ready({ reason: reason(error) })));
    }
    this.close();
    if (failed.length) alert(m.task_create_partial({ title, problems: failed.reduce((first, next) => m.task_create_partial_and({ first, next })) }));
  }

  /** A button that runs an API call, then reloads the modal. */
  /** Open work that depends on this task. */
  private waitedOnBy(): ServerCard[] {
    const id = this.data?.card.id;
    return id && this.d.cards ? this.d.cards().filter((c) => c.dependsOn.includes(id) && !['done', 'cancelled'].includes(c.state)) : [];
  }

  /** The awaited task is started when it stands idle, opened when it is stuck itself; otherwise the person may still continue now. */
  private startDependencyOr(run: RunDetail): HTMLButtonElement {
    const stuck = stuckDependency(run);
    if (stuck) return this.action(m.task_recovery_open_dependency(), 'bx-link-external', () => this.open(stuck), true);
    const idle = idleDependency(run);
    if (!idle) return this.action(m.task_recovery_continue_now(), 'bx-play', () => this.retry(run), true);
    return this.action(m.task_recovery_start_dependency(), 'bx-play', async () => {
      await (idle.state === 'paused' ? this.d.client.resume(idle.id) : this.d.client.start(idle.id));
      this.refreshSoon();
    }, true);
  }

  private action(label: string, iconName: string, onClick: () => Promise<unknown>, dark = false): HTMLButtonElement {
    const button = h('button', { type: 'button', class: `cai-button cai-button--small${dark ? ' cai-button--dark' : ''}` }, icon(iconName), ` ${label}`);
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        await onClick();
      } catch (error) {
        alert(error instanceof ApiError ? error.message : String(error));
      } finally {
        button.disabled = false;
        void this.load();
      }
    });
    return button;
  }

  // ------------------------------------------------------------------ header

  /** The Roadmap parts the work item builds; nothing when it builds none or the runtime does not say. */
  private async renderRoadmap(id: string): Promise<void> {
    const token = this.loadToken;
    let parts: Array<{ itemId: string; path: string[] }> = [];
    try {
      parts = (await this.d.client.workItemRoadmap(id)).parts;
    } catch {
      parts = this.data?.card.links?.roadmap.map(part => ({ itemId: part.id, path: [part.title] })) ?? [];
    }
    if (this.id !== id || token !== this.loadToken) return;
    const line = renderWorkItemParts(parts, (itemId) => {
      this.close();
      this.d.openRoadmap?.(itemId);
    });
    this.roadmapSlot.replaceChildren(...(line ? [line] : []));
  }

  private renderParent(): void {
    const parent = this.data!.card.parent;
    this.parentStrip.hidden = !parent;
    this.header.classList.toggle('td-header--stacked', Boolean(parent));
    if (!parent) return;
    const link = h('button', { type: 'button', class: 'td-parent__link' }, icon('bx-layer'), h('span', {}, parent.title));
    link.addEventListener('click', () => void this.open(parent.id));
    this.parentStrip.replaceChildren(link);
  }

  private renderTitle(): void {
    const { item, card } = this.data!;
    if (this.draft) {
      const input = h('input', { type: 'text', class: 'td-title__input', id: 'td-title', value: item.title, maxlength: 300, placeholder: m.task_title_placeholder(), 'aria-label': m.task_title_label(), 'aria-required': 'true' });
      input.addEventListener('input', () => {
        item.title = input.value;
        card.title = input.value;
        this.createError.textContent = '';
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault();
          void this.create();
        }
      });
      this.titleBox.replaceChildren(input);
      return;
    }
    const done = ['done', 'cancelled'].includes(item.state);
    const edit = h('button', { type: 'button', class: 'td-title__edit', 'aria-label': m.task_title_edit(), hidden: done }, icon('bx-pencil'));
    const title = h('h2', { class: 'td-title', id: 'td-title', tabindex: -1, title: done ? null : m.task_click_to_edit() }, h('span', { class: 'td-title__text' }, item.title), edit);
    const start = () => {
      if (done) return;
      this.editing.add('title');
      const input = h('input', { type: 'text', class: 'td-title__input', value: item.title, maxlength: 300, 'aria-label': m.task_title_label() });
      let finished = false;
      const finish = async (keep: boolean) => {
        if (finished) return;
        finished = true;
        const value = input.value.trim();
        if (keep && value && value !== item.title) await this.save({ title: value });
        this.editing.delete('title');
        this.renderTitle();
        this.dialog.querySelector<HTMLElement>('#td-title')?.focus();
      };
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          void finish(true);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          void finish(false);
        }
      });
      input.addEventListener('blur', () => void finish(true));
      this.titleBox.replaceChildren(input);
      input.focus();
      input.select();
    };
    title.addEventListener('click', start);
    this.titleBox.replaceChildren(title);
  }

  private renderBadges(): void {
    const { card, item, workflows } = this.data!;
    const { messages } = this.d;
    const defaultName = (type: string) => {
      const start = defaultWorkflow(workflows, type);
      return start ? workflowName(start) : undefined;
    };
    const done = ['done', 'cancelled'].includes(item.state);
    const items = (['low', 'medium', 'high', 'urgent'] as const).map((p) => ({
      key: p, label: messages.priorities[p], icon: PRIORITY_ICONS[p]!, checked: p === item.priority,
      select: async () => {
        if (p !== item.priority && (await this.save({ priority: p }))) this.renderBadges();
      },
    }));
    const prio = this.dropdown({
      triggerClass: `td-prio chip chip--${item.priority}`, // i18n-ignore
      trigger: [icon(PRIORITY_ICONS[item.priority] ?? 'bx-minus'), messages.priorities[item.priority]],
      label: m.task_priority_label({ priority: messages.priorities[item.priority] }),
      disabled: done,
      align: 'left',
      items: items.map((i) => ({ label: i.label, icon: i.icon, checked: i.checked, onSelect: i.select })),
    });
    const type = this.draft
      ? this.dropdown({
        triggerClass: `td-prio chip chip--${card.type}`, // i18n-ignore
        trigger: [messages.types[card.type], icon('bx-chevron-down')],
        label: m.task_type_label({ type: messages.types[card.type] }),
        align: 'left',
        items: [...NEW_TYPES.map((t) => ({ label: messages.types[t], hint: defaultName(t), checked: t === card.type, onSelect: () => this.setDraftType(t) })), ...(this.d.openScheduled ? [{ label: m.schedule_title(), hint: m.schedule_subtitle(), checked: false, onSelect: () => {
          this.requestClose();
          if (!this.dialog.open) this.d.openScheduled?.();
        } }] : [])],
      })
      : h('span', { class: `chip chip--${card.type}` }, messages.types[card.type]);
    this.badges.replaceChildren(type, prio);
    if (item.scheduledTaskId) this.badges.append(h('a', { class: 'chip', href: '#/scheduled', title: m.schedule_source() }, icon('bx-repost'), m.schedule_title()));
    if (item.dueAt) this.badges.append(h('span', { class: 'chip', title: m.schedule_deadline() }, icon('bx-time-five'), m.schedule_due({ date: new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(item.dueAt)) })));

    if (card.phase && !done) this.badges.appendChild(h('span', { class: 'td-phase-chip' }, icon('bx-git-commit'), card.phase));
    if (card.sentry) {
      const href = safeHref(card.sentry.permalink);
      const label = `${card.sentry.shortId ?? 'Sentry'}${card.sentry.recurrences ? ` · ${m.task_sentry_recurred({ count: card.sentry.recurrences })}` : ''}`;
      this.badges.appendChild(href
        ? h('a', { class: 'chip chip--bug td-sentry', href, target: '_blank', rel: 'noopener noreferrer', title: m.task_sentry_open() }, icon('bx-bug'), label) // i18n-ignore
        : h('span', { class: 'chip chip--bug' }, icon('bx-bug'), label));
    }
  }

  private moves(): Record<string, Move> {
    const { card, run } = this.data!;
    const { client } = this.d;
    const id = card.id;
    const moves: Record<string, Move> = {};
    const live = run && !['completed', 'cancelled'].includes(run.state) ? run : null;
    if (!live) {
      if (card.state === 'backlog') moves.ready = { hint: m.task_move_hint_move(), act: () => client.transition(id, 'ready') };
      if (card.state === 'ready') moves.backlog = { hint: m.task_move_hint_move(), act: () => client.transition(id, 'backlog') };
      if (['backlog', 'ready'].includes(card.state)) moves.running = { hint: m.task_move_hint_start(), act: () => client.start(id) };
      if (['blocked', 'failed'].includes(card.state)) moves.ready = { hint: m.task_move_hint_move(), act: () => client.transition(id, 'ready') };
      if (['backlog', 'ready', 'blocked', 'failed'].includes(card.state)) {
        moves.cancelled = { hint: m.task_move_hint_cancel(), act: () => client.transition(id, 'cancelled'), confirm: m.task_move_confirm_cancel({ title: card.title }) };
      }
    } else {
      if (live.state === 'active') moves.paused = { hint: m.task_move_hint_pause(), act: () => client.pause(id) };
      if (live.state === 'paused') moves.running = { hint: m.task_move_hint_resume(), act: () => client.resume(id) };
      if ((live.state === 'blocked' || live.state === 'failed') && !recoveryAction(live)) moves.running = { hint: m.task_move_hint_retry(), act: () => this.retry(live) };
      moves.cancelled = { hint: m.task_move_hint_cancel_run(), act: (reason) => client.cancel(id, reason), confirm: m.task_move_confirm_cancel_run({ title: card.title }), asksWhy: true };
    }
    return moves;
  }

  private retry(run: RunDetail): Promise<unknown> {
    // The person's restart of a run that used up its allowance starts it from a fresh one.
    return this.d.client.request('POST', `/api/work-items/${encodeURIComponent(this.id!)}/resume`, budgetBlocked(run) ? { restart: true } : {});
  }

  private renderStatus(): void {
    const { card } = this.data!;
    const { messages } = this.d;
    const state = card.state;
    const color = STATUS[state] ?? STATUS.backlog!;
    const moves = this.draft ? this.draftMoves() : this.moves();
    const states = STATUS_ORDER.includes(state) ? STATUS_ORDER : [...STATUS_ORDER, state];
    const label = messages.states[state as keyof typeof messages.states] ?? state;
    const dropdown = this.dropdown({
      triggerClass: 'td-status',
      triggerStyle: `--status-dot:${color.dot};--status-text:${color.text}`,
      trigger: [h('span', { class: 'td-status__dot', 'aria-hidden': 'true' }), h('span', {}, label), icon('bx-chevron-down')],
      label: m.task_status_label({ status: label }),
      align: 'right',
      footer: this.draft ? m.task_status_footer_draft() : m.task_status_footer(),
      items: states.map((s) => {
        const move = moves[s];
        const c = STATUS[s] ?? STATUS.backlog!;
        return {
          label: messages.states[s as keyof typeof messages.states] ?? s,
          dot: c.dot,
          checked: s === state,
          hint: move?.hint,
          disabled: s !== state && !move,
          onSelect: async () => {
            if (move) await this.perform(move);
          },
        };
      }),
    });
    this.statusBox.replaceWith(dropdown);
    this.statusBox = dropdown;
  }

  private moreMenu(): HTMLElement {
    return this.dropdown({
      triggerClass: 'td-more',
      trigger: [icon('bx-dots-horizontal-rounded')],
      label: m.task_more_label(),
      align: 'right',
      items: [
        { label: m.task_subtask_create(), icon: 'bx-subdirectory-right', onSelect: () => this.createSubtask() },
        { separator: true },
        { label: m.task_more_archive(), icon: 'bx-archive-in', onSelect: () => this.remove('archive') },
        { label: m.task_more_cancel(), icon: 'bx-x-circle', danger: true, onSelect: () => this.runMove('cancelled') },
        { label: m.task_more_delete(), icon: 'bx-trash', danger: true, onSelect: () => this.remove('delete') },
      ],
    });
  }

  /** Archive or delete, the same confirmation as the board's drop zones (keyboard path to them). */
  private async remove(kind: 'archive' | 'delete'): Promise<void> {
    if (!this.data || !this.id) return;
    const id = this.id;
    const { title } = this.data.item;
    const removal = this.d.messages.removal;
    const del = kind === 'delete';
    const result = await confirmAction({
      tone: kind,
      title: del ? removal.deleteTitle : removal.archiveTitle,
      body: del ? removal.deleteBody(title) : removal.archiveBody(title),
      confirmLabel: del ? removal.deleteYes : removal.archiveYes,
      busyLabel: del ? removal.deleting : removal.archiving,
      cancelLabel: removal.cancel,
      action: async () => {
        try {
          await (del ? this.d.client.deleteWorkItem(id) : this.d.client.archiveWorkItem(id));
          return { ok: true };
        } catch (error) {
          return { ok: false, reason: error instanceof Error ? error.message : String(error) };
        }
      },
    });
    if (result?.ok && this.id === id) this.close();
  }

  private async runMove(state: string): Promise<void> {
    if (!this.data) return;
    const move = this.moves()[state];
    if (!move) {
      alert(m.task_already_finished());
      return;
    }
    await this.perform(move);
  }

  private async perform(move: Move): Promise<void> {
    if (move.asksWhy) return this.stopWithReason(move);
    if (move.confirm && !confirm(move.confirm)) return;
    try {
      await move.act();
    } catch (error) {
      alert(error instanceof ApiError ? error.message : String(error));
    }
    void this.load();
  }

  private async stopWithReason(move: Move): Promise<void> {
    const why = h('textarea', { rows: 3, maxlength: 2000 });
    const result = await confirmAction({
      tone: 'delete',
      iconName: 'bx-stop-circle',
      title: m.task_stop_title(),
      body: move.confirm!,
      confirmLabel: m.task_stop_confirm(),
      busyLabel: m.task_stop_busy(),
      cancelLabel: m.task_stop_keep(),
      content: () => h('label', { class: 'dc-field' }, h('span', {}, m.task_stop_why_label()), why, h('small', {}, m.task_stop_why_hint())),
      action: async () => {
        await move.act(why.value.trim() || undefined);
        return { ok: true };
      },
    });
    if (result?.ok) void this.load();
  }

  private createSubtask(): void {
    if (!this.data) return;
    const { item } = this.data;
    const dialog = h('dialog', { class: 'cai-dialog', 'aria-labelledby': 'td-subtask-title' });
    const title = h('input', { name: 'title', required: true, maxlength: 300 });
    const type = h('select', { name: 'type' },
      ...(['subtask', 'bug'] as const).map((value) => h('option', { value }, this.d.messages.types[value])));
    const error = h('p', { class: 'cai-error', role: 'alert' });
    const cancel = h('button', { type: 'button', class: 'cai-button' }, m.common_cancel());
    const form = h('form', { method: 'dialog' },
      h('h2', { id: 'td-subtask-title' }, m.task_subtask_create()),
      h('p', { class: 'dash-muted' }, m.task_subtask_under({ title: item.title })),
      h('label', { class: 'cai-field' }, m.task_child_type_label(), type),
      h('label', { class: 'cai-field' }, `${m.task_title_label()} `, title),
      error,
      h('div', { class: 'cai-dialog__actions' }, cancel, h('button', { type: 'submit', class: 'cai-button cai-button--dark' }, m.common_create())));
    cancel.addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => dialog.remove());
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!title.value.trim()) return;
      try {
        await this.d.client.createWorkItem(item.projectId, { type: type.value as 'subtask' | 'bug', title: title.value.trim(), parentId: item.id });
        dialog.close();
        this.refreshSoon();
      } catch (err) {
        error.textContent = err instanceof ApiError ? err.message : String(err);
      }
    });
    dialog.appendChild(form);
    this.dialog.appendChild(dialog);
    dialog.showModal();
    title.focus();
  }

  /** ContentTrail's dropdowns (status, priority, "…"): a trigger and a floating list of items. */
  private dropdown(options: {
    triggerClass: string;
    triggerStyle?: string;
    trigger: Array<Node | string>;
    label: string;
    align: 'left' | 'right';
    disabled?: boolean;
    footer?: string;
    items: Array<{ label?: string; icon?: string; dot?: string; hint?: string | undefined; checked?: boolean; disabled?: boolean; danger?: boolean; separator?: boolean; onSelect?: () => unknown }>;
  }): HTMLElement {
    const radio = options.items.some((i) => i.checked !== undefined);
    const menu = h('div', { class: `td-menu td-menu--${options.align}`, role: 'menu', hidden: true, 'aria-label': options.label });
    const trigger = h('button', {
      type: 'button', class: options.triggerClass, style: options.triggerStyle, 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': options.label, disabled: options.disabled,
    }, ...options.trigger);
    for (const item of options.items) {
      if (item.separator) {
        menu.appendChild(h('div', { class: 'td-menu__separator', role: 'separator' }));
        continue;
      }
      const button = h('button', {
        type: 'button', role: radio ? 'menuitemradio' : 'menuitem', class: `td-menu__item${item.danger ? ' is-danger' : ''}`,
        'aria-checked': radio ? String(Boolean(item.checked)) : null, disabled: item.disabled, style: item.dot ? `--item-dot:${item.dot}` : null,
      },
      item.dot ? h('span', { class: 'td-menu__dot', 'aria-hidden': 'true' }) : null,
      item.icon ? icon(item.icon, 'td-menu__icon') : null,
      h('span', { class: 'td-menu__label' }, item.label ?? ''),
      item.hint && !item.checked ? h('span', { class: 'td-menu__hint' }, item.hint) : null,
      item.checked ? icon('bx-check', 'td-menu__check') : null);
      button.addEventListener('click', (event) => {
        event.stopPropagation();
        this.closeMenus();
        trigger.focus();
        void item.onSelect?.();
      });
      menu.appendChild(button);
    }
    if (options.footer) menu.appendChild(h('div', { class: 'td-menu__footer' }, options.footer));
    trigger.addEventListener('click', (event) => {
      event.stopPropagation();
      const open = menu.hidden;
      this.closeMenus();
      menu.hidden = !open;
      trigger.setAttribute('aria-expanded', String(open));
      if (open) menu.querySelector<HTMLButtonElement>('.td-menu__item:not([disabled])')?.focus();
    });
    menu.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      event.preventDefault();
      const items = [...menu.querySelectorAll<HTMLButtonElement>('.td-menu__item:not([disabled])')];
      const at = items.indexOf(document.activeElement as HTMLButtonElement);
      items[(at + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
    });
    return h('div', { class: 'td-dropdown' }, trigger, menu);
  }

  private closeMenus(): void {
    for (const menu of this.dialog.querySelectorAll<HTMLElement>('.td-menu')) menu.hidden = true;
    for (const t of this.dialog.querySelectorAll<HTMLElement>('[aria-haspopup="menu"]')) t.setAttribute('aria-expanded', 'false');
  }

  // ------------------------------------------------------------------ banners

  private renderBanners(): void {
    const { card, run, stale } = this.data!;
    const { client } = this.d;
    const out: HTMLElement[] = [];
    if ((card.blockedReason || run?.state === 'blocked') && !(run?.state === 'paused' && run.blockedDetail?.code === 'scheduled_followup')) {
      // The stored English, said in the page's language from its code when it has one.
      const stored = card.blockedReason ?? run?.blockedReason ?? null;
      const recovery = recoveryAction(run);
      const detail = (recovery || !card.blockedReason ? run?.blockedDetail : card.blockedDetail) ?? run?.blockedDetail ?? card.blockedDetail ?? null;
      const parts = stored || detail ? blockParts(stored ?? '', detail, run?.unblockQuestion?.why) : null;
      const automaticWait = run?.state === 'blocked' && run.recoveryActivity?.state === 'waiting';
      // A wait for providers says which one it waits for (blockParts); another automatic wait says only that it waits.
      const providerWait = detail?.code === 'waiting_providers';
      const reason = automaticWait && !providerWait ? m.task_recovery_waiting_title() : parts ? parts.headline : m.task_banner_blocked();
      const scheduled = detail?.code === 'scheduled_followup';
      const waiting = automaticWait || (detail ? detail.code === 'waiting_providers' || scheduled : (stored ?? '').startsWith('Waiting for providers')); // i18n-ignore
      const recoveryButton = recovery ? h('button', { type: 'button', class: 'cai-button cai-button--small cai-button--dark' },
        icon('bx-right-arrow-alt'), run?.recoveryActivity && run.recoveryActivity.state !== 'needs_input' ? m.task_recovery_details() : m.task_recovery_options()) : null;
      recoveryButton?.addEventListener('click', async () => {
        this.tab = 'conversation';
        this.renderTabs();
        await this.renderTabPanel();
        const panel = this.recoveryPanel?.element;
        panel?.focus({ preventScroll: true });
        panel?.scrollIntoView?.({ block: 'nearest' });
      });
      const collapsible = Boolean(!waiting && parts && parts.details.length);
      out.push(h('div', { class: `td-banner ${waiting ? 'td-banner--waiting' : 'td-banner--danger'}`, role: 'status' },
        icon(waiting ? 'bx-time-five' : 'bx-error-circle'),
        h('div', { class: 'td-banner__text' },
          collapsible ? h('strong', { class: 'td-banner__headline' }, reason) : reason,
          (run?.recoveryActivity && !waiting || collapsible) && parts ? h('p', { class: 'td-banner__summary' }, (run && recoveryActivityText(run)) || (run && !run.unblockQuestion && leadDecidingText(run)) || parts.summary) : null,
          collapsible && parts ? h('details', { class: 'td-banner__details td-recovery__details' },
            h('summary', {}, m.task_recovery_details_toggle({ count: parts.details.length })),
            h('ul', { class: 'td-recovery__details-list' }, ...parts.details.map((item) => h('li', {}, item)))) : null,
          // Another automatic wait has no recovery panel (recoveryAction): the banner says what it waits for and when it checks.
          waiting ? h('div', { class: 'td-banner__sub' }, automaticWait && !providerWait && run ? recoveryActivityText(run) : scheduled ? m.task_followup_hint() : m.task_banner_waiting_hint()) : null,
          scheduled && run?.state === 'blocked' ? h('div', { class: 'td-banner__actions' },
            this.action(m.task_followup_pause(), 'bx-pause', () => client.pause(card.id)),
            this.action(m.task_followup_now(), 'bx-play', () => client.resume(card.id), true)) : null,
          // The agent asked for project keys: they are stored here, and the runtime resumes the run.
          detail?.code === 'missing_project_key' ? keyAskCard(client, this.data!.item.projectId, detail.names, () => this.refreshSoon()) : null,
          // The tests empty the one database they name: the person approves it here, and the runtime resumes the run.
          detail?.code === 'tests_database' ? testDatabaseCard(client, this.data!.item.projectId, { connection: detail.connection, database: detail.database }, () => this.refreshSoon()) : null,
          // The tests needed a browser the project's protection does not allow: the person allows it for the project here.
          detail?.code === 'tests_desktop_apps' ? desktopAppsCard(client, this.data!.item.projectId, () => this.refreshSoon()) : null),
        scheduled ? null
          // Waiting on another task is the lead's choice: the person may overrule it. A machine condition (a provider, capacity, the licence) a retry cannot change.
          // An awaited task nothing starts: the person starts it here, as the wait cannot end otherwise.
          : automaticWait ? (run?.recoveryActivity?.condition === 'dependency' ? this.startDependencyOr(run) : null)
          : recoveryButton ?? (run && ['blocked', 'failed'].includes(run.state) ? this.action(budgetBlocked(run) ? m.task_restart() : m.common_retry(), 'bx-play', () => this.retry(run), true) : null)));
    }
    // Work that waits for this task while it stands idle: said here, with the one step that moves it.
    const waitedOn = this.waitedOnBy();
    if (waitedOn.length && IDLE_STATES.has(card.state) && !(run && !['completed', 'cancelled'].includes(run.state) && run.state !== 'paused')) {
      out.push(h('div', { class: 'td-banner td-banner--waiting', role: 'status' }, icon('bx-time-five'),
        h('div', { class: 'td-banner__text' }, m.task_waited_on_idle({ tasks: waitedOn.map((c) => c.title).join(', ') })),
        this.action(m.task_start_waited_on(), 'bx-play', async () => { await (card.state === 'paused' ? client.resume(card.id) : client.start(card.id)); this.refreshSoon(); }, true)));
    }
    // Rounds without progress (the runtime's progress record): said plainly, so the person sees a run going in circles.
    if (run?.progress && run.progress.stall >= 2 && !['completed', 'cancelled'].includes(run.state)) {
      out.push(h('div', { class: 'td-banner td-banner--waiting', role: 'status' }, icon('bx-trending-down'),
        h('div', { class: 'td-banner__text' }, m.task_progress_stalled({ rounds: run.progress.stall }))));
    }
    for (const wait of this.data!.waits) {
      const agent = this.data!.team.find((a) => a.id === wait.agentId);
      const waitCard = renderBrowserWait(wait, client, { avatarUrl: agent?.avatarUrl ?? null });
      // An answer ends the wait: the modal reads the run again.
      waitCard.addEventListener('click', (event) => { if ((event.target as HTMLElement).closest('button')) setTimeout(() => this.refreshSoon(), 50); });
      out.push(waitCard);
    }
    if (card.pendingApprovalId) {
      // The step that waits, named in the page's language from the run when the modal has it.
      const current = run?.phases[run.currentPhaseIndex];
      const waitingPhase = current ? phaseTitle(current) : card.phase;
      const comment = h('textarea', { class: 'td-banner__input', rows: 2, placeholder: m.task_approval_placeholder(), 'aria-label': m.task_approval_comment_label() });
      out.push(h('div', { class: 'td-banner td-banner--approval', role: 'status' },
        icon('bx-check-shield'),
        h('div', { class: 'td-banner__text' },
          h('strong', {}, waitingPhase ? m.task_approval_waiting_phase({ phase: waitingPhase }) : m.task_approval_waiting()),
          this.contradictionsView(),
          comment,
          h('div', { class: 'td-banner__actions' },
            this.action(m.task_approval_approve(), 'bx-check', () => client.decide(card.pendingApprovalId!, 'approve'), true),
            this.action(m.task_approval_request_changes(), 'bx-revision', async () => {
              if (!comment.value.trim()) throw new Error(m.task_approval_write_change());
              return client.decide(card.pendingApprovalId!, 'request_changes', comment.value);
            })))));
    }
    if (stale.length) {
      out.push(h('div', { class: 'td-banner td-banner--warning', role: 'status' },
        icon('bx-book-content'),
        h('div', { class: 'td-banner__text' },
          m.task_stale_text({ documents: stale.map((f) => `${f.title} v${f.usedVersion} → v${f.currentVersion}`).join(', ') })),
        this.action(m.task_stale_revalidate(), 'bx-check-double', () => client.revalidate(card.id))));
    }
    const { proposals } = this.data!;
    if (proposals.length) {
      const open = this.d.openDocument;
      out.push(h('div', { class: 'td-banner td-banner--warning', role: 'status' },
        icon('bx-git-pull-request'),
        h('div', { class: 'td-banner__text' },
          m.task_proposals_waiting({ count: proposals.length }),
          open ? h('div', { class: 'td-banner__actions' }, ...proposals.map((p) => {
            const b = h('button', { type: 'button', class: 'cai-button cai-button--small' }, icon('bx-book-open'), m.task_proposals_open({ document: p.documentTitle }));
            b.addEventListener('click', () => open(p.documentId));
            return b;
          })) : h('div', { class: 'td-banner__sub' }, proposals.map((p) => p.documentTitle).join(', ')))));
    }
    this.banners.replaceChildren(...out);
  }

  /**
   * The shown run's steps as a checklist (done, the current one in the run's state, still ahead),
   * with the revision round the current step is on, and under it a live line while the run works:
   * who works on which step and for how long. A run of one step keeps only the live line; the
   * line opens the Activity tab.
   */
  private renderSteps(): void {
    clearInterval(this.stepsTimer);
    const run = this.shownRun();
    if (!run || !run.phases.length) {
      this.steps.replaceChildren();
      return;
    }
    const statuses = phaseStepStatuses(run.phases, run.currentPhaseIndex, run.state, run.attempts);
    const at = Math.min(run.currentPhaseIndex, run.phases.length - 1);
    const currentPhase = run.phases[at]!;
    const currentAttempts = run.attempts.filter((a) => a.phase === currentPhase);
    const round = Math.max(0, ...currentAttempts.map((a) => a.attempt)) - 1;
    const out: HTMLElement[] = [];
    if (run.phases.length > 1 || run.attempts.some(a => a.checkResult)) {
      out.push(h('ol', { class: 'td-steps__list', 'aria-label': m.task_steps_label() }, ...run.phases.map((phase, i) => {
        const status = statuses[i]!;
        const iconName = STEP_ICON[status];
        const checkStatus = status === 'passed' || status === 'not_run' || status === 'failed' || status === 'unverified';
        const isCurrent = run.state !== 'completed' && i === at && status !== 'done' && status !== 'passed';
        return h('li', { class: 'td-step', 'data-step': status, ...(isCurrent ? { 'aria-current': 'step' } : {}) },
          h('span', { class: 'td-step__mark', 'aria-hidden': 'true' }, iconName ? icon(iconName) : null),
          h('span', { class: 'td-step__name' }, phaseTitle(phase)),
          isCurrent && round > 0 ? h('span', { class: 'td-step__round' }, m.task_step_round({ round })) : null,
          checkStatus ? h('span', { class: 'td-step__result' }, STEP_STATUS[status]())
            : h('span', { class: 'visually-hidden' }, `, ${STEP_STATUS[status]()}`)); // i18n-ignore: list separator before the translated status
      })));
    }
    if (run.state === 'active') {
      const agent = this.data!.card.workingAgent?.name;
      const phase = phaseTitle(currentPhase);
      const since = currentAttempts.map((a) => a.createdAt).filter((t): t is string => Boolean(t)).sort()[0];
      const time = h('span', { class: 'td-steps__live-time' }, elapsedText(since) ?? '');
      const live = h('button', { type: 'button', class: 'td-steps__live', 'aria-expanded': String(this.trailOpen), 'aria-controls': 'td-steps-trail',
        'aria-label': this.trailOpen ? m.task_steps_live_collapse() : m.task_steps_live_expand() },
        h('span', { class: 'td-steps__live-dots', 'aria-hidden': 'true' }, h('span', {}), h('span', {}), h('span', {})),
        h('span', { class: 'td-steps__live-text' }, agent ? m.task_steps_live_agent({ agent, phase }) : m.task_steps_live({ phase })),
        time,
        icon('bx-chevron-down', 'td-steps__live-chevron'));
      live.addEventListener('click', () => {
        this.trailOpen = !this.trailOpen;
        this.renderSteps();
        this.steps.querySelector<HTMLElement>('.td-steps__live')?.focus();
      });
      out.push(live);
      if (this.trailOpen) out.push(this.trail(run.liveSteps ?? []));
      if (since) this.stepsTimer = setInterval(() => { time.textContent = elapsedText(since) ?? ''; }, 1000);
    }
    this.steps.replaceChildren(...out);
  }

  /** What the run's agents reported doing, the current step last and spinning; named per agent. */
  private trail(steps: NonNullable<RunDetail['liveSteps']>): HTMLElement {
    if (!steps.length) return h('p', { class: 'td-steps__trail td-muted', id: 'td-steps-trail' }, m.task_steps_live_empty());
    const list = h('ol', { class: 'td-steps__trail', id: 'td-steps-trail', 'aria-label': m.task_steps_live_trail() },
      ...steps.map((step, i) => h('li', {},
        i === steps.length - 1 ? icon('bx-loader-alt', 'bx-spin') : icon('bx-check'),
        h('span', {}, `${step.agentName} · ${step.text}`)))); // i18n-ignore: separator between an agent's name and its own words
    requestAnimationFrame(() => { list.scrollTop = list.scrollHeight; });
    return list;
  }

  // ------------------------------------------------------------------ meta grid

  private latestAttempt(): Attempt | undefined {
    const attempts = this.data?.run?.attempts ?? [];
    return [...attempts].reverse().find((a) => a.leadAgentId) ?? attempts[attempts.length - 1];
  }

  private person(name: string, agent?: ServerAgent, tag?: string, iconName?: string): HTMLElement {
    return h('span', { class: 'td-person' },
      agent ? renderAvatar({ id: agent.id, name: agent.name, avatarUrl: agent.avatarUrl }, agent.name, 'td-avatar')
        : h('span', { class: `td-avatar td-avatar--person${iconName ? ' td-avatar--icon' : ''}`, 'aria-hidden': 'true' }, iconName ? icon(iconName) : initial(name)),
      h('span', { class: 'td-person__name' }, name),
      tag ? h('span', { class: 'td-tag' }, tag) : null);
  }

  /** `key` names the cell in every language: its label's id is td-meta-<key>. */
  private metaCell(key: string, label: string, value: Node, options: { span?: boolean; onEdit?: () => void; separateEdit?: boolean; id?: string } = {}): HTMLElement {
    const labelId = `td-meta-${key}`;
    const inlineEdit = options.onEdit && !options.separateEdit;
    const body = inlineEdit
      ? h('button', { type: 'button', class: 'td-meta__value is-editable', 'aria-describedby': labelId, title: m.task_click_to_edit() }, value)
      : h('div', { class: 'td-meta__value' }, value);
    if (inlineEdit) body.addEventListener('click', options.onEdit!);
    const edit = options.onEdit && options.separateEdit
      ? h('button', { type: 'button', class: 'td-meta__edit is-editable', 'aria-describedby': labelId }, icon('bx-pencil'), m.common_edit()) : null;
    if (edit) edit.addEventListener('click', options.onEdit!);
    return h('div', { class: `td-meta__cell${options.span ? ' td-meta__cell--span' : ''}${edit ? ' td-meta__cell--separate-edit' : ''}`, id: options.id },
      h('div', { class: 'td-meta__label', id: labelId }, label),
      edit,
      body);
  }

  private renderMeta(): void {
    const { card, item, team, workflows } = this.data!;
    // The workflow and weight editors live in the grid, which is drawn anew here.
    this.editing.delete('workflow');
    this.editing.delete('weight');
    const attempt = this.latestAttempt();
    const finished = ['done', 'cancelled'].includes(item.state);
    const editAllocation = finished ? undefined : () => this.editAllocation();
    const mode = item.allocationMode;

    // Assignee: the lead now working (or last), else the chosen one, else the rules.
    const actualLead = this.agent(attempt?.leadAgentId) ?? (card.lead ? team.find((a) => a.id === card.lead!.id) : undefined);
    const chosenLead = this.agent(item.preferredLeadAgentId);
    const lead = actualLead ?? (mode !== 'auto' ? chosenLead : undefined);
    const assignee = lead
      ? this.person(lead.name, lead, mode === 'auto' ? m.task_alloc_auto() : mode === 'manual' ? m.task_alloc_manual() : chosenLead && lead.id !== chosenLead.id ? m.task_assignee_preferred_unavailable({ name: chosenLead.name }) : m.task_assignee_preferred())
      : h('span', { class: 'td-muted' }, mode === 'auto' ? m.task_assignee_auto_hint() : '—');

    // Reviewers, each with its seat's mode when the attempt's selection names one.
    const reviewerIds = attempt?.reviewerAgentIds?.length ? attempt.reviewerAgentIds : mode === 'manual' ? item.manualReviewerIds : [];
    const reviewers = reviewerIds.map((id) => this.agent(id)).filter((a): a is ServerAgent => Boolean(a));
    const seatMode = (id: string): Mode | undefined => attempt?.selection?.reviewers?.find((seat) => seat.agentId === id)?.mode;
    const reviewerView = reviewers.length
      ? h('span', { class: 'td-people' }, ...reviewers.map((r) => {
        const seat = seatMode(r.id);
        return this.person(r.name, r, seat ? `${r.provider} · ${MODE_LABEL[seat]()}` : r.provider);
      }))
      : h('span', { class: 'td-muted' }, mode === 'manual' && !item.manualReviewerIds.length ? m.task_reviewers_manual_rules() : m.task_reviewers_auto_hint());

    // Weight: the chip, and why it is what it is (the runtime's raise, else the speaker's or the person's reason).
    const weight = item.runPolicy?.weight ?? 'normal';
    const raise = item.runPolicy?.weightRaise;
    const weightNote = raise ? WEIGHT_RAISED[raise.by]({ detail: raise.detail }) : item.runPolicy?.weightReason ?? '';
    const weightView = h('span', { class: 'td-inline' },
      h('span', { class: `td-mode td-mode--weight-${weight}` }, WEIGHT_LABEL[weight]()),
      weightNote ? h('span', { class: 'td-muted td-truncate' }, weightNote) : null);
    const editWeight = finished || this.draft ? undefined : () => this.editWeight();

    // Reporter
    const actor = item.createdBy === 'scheduler' ? m.schedule_creator() : item.createdBy;
    const reporter = item.source === 'sentry' || actor === 'sentry' ? this.person('Sentry', undefined, undefined, 'bx-bug')
      : !actor || actor === 'user' ? this.person(m.task_you())
        : this.person(actor, team.find((a) => a.name === actor), item.source === 'agent' ? m.task_ai_tag() : undefined);

    // Workflow: the shown run's, else the work item's own, else its type's default. A person can change it
    // while the work is in Backlog or Ready and no run is open, as that is what the next start runs.
    const key = this.workflowKey();
    const shown = this.shownRun();
    const editWorkflow = workflows?.length && UNSTARTED.includes(item.state) && !this.openRun() ? () => this.editWorkflow() : undefined;
    const workflow = h('span', { class: 'td-inline' },
      icon('bx-git-repo-forked'),
      key ? workflowNameByKey(workflows, key) : '—',
      card.phase ? h('span', { class: 'td-muted' }, ` · ${card.phase}${card.progress ? ` (${Math.min(card.progress.done + 1, card.progress.total)}/${card.progress.total})` : ''}`) : null);

    // Depends on
    const deps = card.dependsOn.map((id) => this.d.card(id)).filter((c): c is ServerCard => Boolean(c));
    const dependsOn = deps.length
      ? h('span', { class: 'td-people' }, ...deps.map((dep) => {
        const link = h('button', { type: 'button', class: 'td-link-chip', style: `--status-dot:${(STATUS[dep.state] ?? STATUS.backlog!).dot}` }, h('span', { class: 'td-status__dot', 'aria-hidden': 'true' }), dep.title);
        link.addEventListener('click', (e) => {
          e.stopPropagation();
          void this.open(dep.id);
        });
        return link;
      }))
      : h('span', { class: 'td-muted' }, '—');

    // Waited on by: the open work that depends on this task.
    const waitedOn = this.waitedOnBy();
    const waitedOnView = h('span', { class: 'td-people' }, ...waitedOn.map((other) => {
      const link = h('button', { type: 'button', class: 'td-link-chip', style: `--status-dot:${(STATUS[other.state] ?? STATUS.backlog!).dot}` }, h('span', { class: 'td-status__dot', 'aria-hidden': 'true' }), other.title);
      link.addEventListener('click', (e) => {
        e.stopPropagation();
        void this.open(other.id);
      });
      return link;
    }));

    // Approval gates
    const phases = shown?.phases?.filter((p) => p !== 'merge_resolution') ?? gateChoices(this.workflow(key));
    const gates = h('div', { class: 'td-gates', role: 'group', 'aria-label': m.task_meta_approval_gates() });
    for (const phase of phases) {
      const on = item.approvalPhases.includes(phase);
      const chip = h('button', { type: 'button', class: 'td-gate', 'aria-pressed': String(on), disabled: finished }, icon(on ? 'bx-check-shield' : 'bx-shield'), phaseTitle(phase));
      chip.addEventListener('click', async () => {
        const next = on ? item.approvalPhases.filter((p) => p !== phase) : [...item.approvalPhases, phase];
        if (await this.save({ approvalPhases: next })) this.renderMeta();
      });
      gates.appendChild(chip);
    }
    const gatesCell = h('div', {}, gates, h('div', { class: 'td-meta__hint' }, item.approvalPhases.length ? m.task_gates_on_hint() : m.task_gates_off_hint()));

    const editPins = (kind: PinKind) => (finished ? {} : { onEdit: () => void this.editPins(kind) });
    const links = !this.draft && card.links ? renderWorkItemLinks(item.id, { ...card.links, roadmap: [], documents: [] }) : [];

    this.meta.replaceChildren(
      this.metaCell('assignee', m.task_meta_assignee(), assignee, { ...(editAllocation ? { onEdit: editAllocation } : {}) }),
      this.metaCell('reporter', m.task_meta_reporter(), reporter),
      this.metaCell('reviewers', m.task_meta_reviewers(), reviewerView, { ...(editAllocation ? { onEdit: editAllocation } : {}) }),
      this.metaCell('allocation', m.task_meta_allocation(), h('span', { class: 'td-inline' }, h('span', { class: `td-mode td-mode--${mode}` }, ALLOCATION[mode].label()), h('span', { class: 'td-muted td-truncate' }, mode === 'auto' ? m.task_alloc_summary_auto() : mode === 'preferred' ? m.task_alloc_summary_preferred() : m.task_alloc_summary_manual())), { ...(editAllocation ? { onEdit: editAllocation } : {}) }),
      this.metaCell('weight', m.task_meta_weight(), weightView, { ...(editWeight ? { onEdit: editWeight } : {}) }),
      this.metaCell('workflow', m.task_meta_workflow(), workflow, { ...(editWorkflow ? { onEdit: editWorkflow } : {}) }),
      this.metaCell('depends-on', m.task_meta_depends_on(), dependsOn),
      ...(waitedOn.length ? [this.metaCell('waited-on-by', m.task_meta_waited_on_by(), waitedOnView)] : []),
      ...(card.tokens ? [this.metaCell('tokens', m.task_meta_tokens(), h('span', { class: 'td-inline' },
        new Intl.NumberFormat(getLocale()).format(card.tokens),
        h('span', { class: 'td-muted td-truncate' }, m.task_tokens_hint())))] : []),
      ...(links.length ? [this.metaCell('links', m.task_meta_links(), h('div', { class: 'td-people' }, ...links))] : []),
      this.metaCell('approval-gates', m.task_meta_approval_gates(), gatesCell, { span: true }),
      this.metaCell('skills', m.task_meta_skills(), this.skillsView(attempt), { span: true, ...editPins('skills') }),
      this.metaCell('knowledge', m.task_meta_knowledge(), this.knowledgeView(attempt), { span: true, separateEdit: true, ...editPins('knowledge') }),
    );
  }

  private workflow(key: string | null | undefined): ServerWorkflow | undefined {
    return key ? this.data?.workflows?.find((w) => w.key === key) : undefined;
  }

  /** The run a start would refuse because it is still going (the runtime answers 409 to a start then). */
  private openRun(): RunDetail | null {
    const { run } = this.data!;
    return run && OPEN_RUN_STATES.includes(run.state) ? run : null;
  }

  /**
   * The run whose workflow and steps the modal shows: an open one, or the latest once the work is past
   * Ready. A work item back in Backlog or Ready after a failed, blocked or finished run starts again on
   * its own workflow, so that old run does not speak for it.
   */
  private shownRun(): RunDetail | null {
    const { item, run } = this.data!;
    return run && (this.openRun() || !UNSTARTED.includes(item.state)) ? run : null;
  }

  /** The key of the workflow the work item runs: the shown run's, else its own, else its type's default. Null when none is known. */
  private workflowKey(): string | null {
    const { item, workflows } = this.data!;
    return this.shownRun()?.template ?? item.template ?? defaultWorkflow(workflows, item.type)?.key ?? null;
  }

  /**
   * The Weight editor replaces the cell with a choice of the three weights and what they mean. A
   * choice is saved at once as the person's own (no reason), which also ends a raise the runtime made.
   */
  private editWeight(): void {
    if (!this.data || this.metaEditing()) return;
    const { item } = this.data;
    const current = item.runPolicy?.weight ?? 'normal';
    this.editing.add('weight');
    const finish = () => {
      this.editing.delete('weight');
      this.renderMeta();
      this.meta.querySelector<HTMLElement>('.td-meta__value[aria-describedby="td-meta-weight"]')?.focus();
    };
    const select = h('select', { class: 'td-weight__select', 'aria-label': m.task_meta_weight() },
      ...WEIGHTS.map((w) => h('option', { value: w, selected: w === current }, WEIGHT_LABEL[w]())));
    select.value = current;
    select.addEventListener('change', async () => {
      const chosen = select.value as Weight;
      select.disabled = true;
      const ok = await this.save({ weight: { weight: chosen, reason: '' } });
      // The editor may be gone by now: the modal closed, or the grid was drawn anew.
      if (this.editing.has('weight') && this.data?.item.id === item.id) {
        if (ok) finish();
        else select.disabled = false;
      }
    });
    const cancel = h('button', { type: 'button', class: 'cai-button cai-button--small' }, m.common_cancel());
    cancel.addEventListener('click', finish);
    const editor = h('div', { class: 'td-meta__cell td-weight', role: 'group', 'aria-label': m.task_meta_weight() },
      h('div', { class: 'td-meta__label' }, m.task_meta_weight()),
      h('div', { class: 'td-workflow__row' }, select, cancel),
      h('div', { class: 'td-meta__hint' }, m.task_weight_help()));
    [...this.meta.children].find((c) => c.querySelector('.td-meta__label#td-meta-weight'))?.replaceWith(editor);
    this.lockMetaEdits();
    select.focus();
  }

  /**
   * The Workflow editor replaces the cell with a dropdown of the workflows, open until one is
   * chosen. The runtime moves the work item's gates to the new workflow, so the chips change with it.
   */
  private editWorkflow(): void {
    if (!this.data?.workflows || this.metaEditing()) return;
    const { item, workflows } = this.data;
    const current = this.workflowKey();
    const typeName = this.d.messages.types[item.type];
    this.editing.add('workflow');
    const finish = () => {
      this.renderMeta();
      this.meta.querySelector<HTMLElement>('.td-meta__value[aria-describedby="td-meta-workflow"]')?.focus();
    };
    const dropdown = this.dropdown({
      triggerClass: 'td-meta__value td-workflow__trigger',
      trigger: [icon('bx-git-repo-forked'), current ? workflowNameByKey(workflows, current) : '—', icon('bx-chevron-down')],
      label: m.task_workflow_label({ name: current ? workflowNameByKey(workflows, current) : '—' }),
      align: 'left',
      footer: m.task_workflow_menu_footer(),
      items: workflows.filter((w) => !w.archivedAt).map((w) => ({
        label: w.defaultFor.includes(item.type) ? m.task_workflow_default_for({ name: workflowName(w), type: typeName }) : workflowName(w),
        checked: w.key === current,
        onSelect: async () => {
          const ok = await this.chooseWorkflow(w.key, current);
          // The editor may be gone by now: the modal closed, or the grid was drawn anew.
          if (ok && this.editing.has('workflow') && this.data?.item.id === item.id) finish();
        },
      })),
    });
    const cancel = h('button', { type: 'button', class: 'cai-button cai-button--small' }, m.common_cancel());
    cancel.addEventListener('click', finish);
    const editor = h('div', { class: 'td-meta__cell td-workflow', role: 'group', 'aria-label': m.task_meta_workflow() },
      h('div', { class: 'td-meta__label' }, m.task_meta_workflow()),
      h('div', { class: 'td-workflow__row' }, dropdown, cancel));
    [...this.meta.children].find((c) => c.querySelector('.td-meta__label#td-meta-workflow'))?.replaceWith(editor);
    this.lockMetaEdits();
    // Opened once this click has bubbled: the dialog closes the menus on a click outside a dropdown, and the cell that was clicked is gone.
    setTimeout(() => {
      if (editor.isConnected) dropdown.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')?.click();
    }, 0);
  }

  /** Saves the chosen workflow: a draft takes it, a work item asks the runtime, unless it is the one it already has. */
  private async chooseWorkflow(key: string, current: string | null): Promise<boolean> {
    if (this.draft) this.draft.workflowPicked = true;
    return key === current ? true : this.save({ template: key });
  }

  /** The lead's skills in the latest phase, pinned ones marked; then the pins that phase did not use. */
  private skillsView(attempt: Attempt | undefined): HTMLElement {
    const { item, catalogs } = this.data!;
    const used = attempt?.leadAgentId ? attempt.selection?.skills?.[attempt.leadAgentId] : undefined;
    const chips = (used?.selected ?? []).map((s) => h('span', { class: 'td-chip', title: s.reason }, icon(s.mode === 'pinned' ? 'bx-pin' : 'bx-extension'), s.name,
      s.mode === 'pinned' ? h('span', { class: 'td-tag td-tag--pin' }, m.task_pins_tag()) : s.mode === 'mandatory' ? h('span', { class: 'td-tag' }, m.task_pins_mandatory()) : null));
    const notes: string[] = [];
    for (const id of item.pinnedSkillIds ?? []) {
      if (used?.selected.some((s) => s.skillId === id)) continue;
      const info = catalogs?.skills.find((s) => s.id === id);
      const skipped = used?.skipped.find((s) => s.skillId === id);
      const name = info?.name ?? skipped?.name ?? m.task_pins_removed_skill();
      const problem = skipped ? skipped.reason.replace(/^pinned to this work item, but /, '') : info && !info.usable ? skillProblem(info) : catalogs && !info ? m.task_pins_no_longer_available() : null;
      if (problem) notes.push(m.task_pins_left_out({ name, problem }));
      chips.push(h('span', { class: `td-chip ${problem ? 'td-chip--warning' : 'td-chip--pending'}`, title: problem ?? (attempt ? m.task_pins_skill_pending() : m.task_pins_skill_every_phase()) },
        icon(problem ? 'bx-error' : 'bx-pin'), name, h('span', { class: 'td-tag td-tag--pin' }, m.task_pins_tag())));
    }
    if (!chips.length) return h('span', { class: 'td-muted' }, attempt ? m.task_pins_skills_none() : m.task_pins_skills_auto());
    return h('div', {},
      h('span', { class: 'td-people' }, ...chips),
      notes.length ? h('ul', { class: 'td-pins__notes' }, ...notes.map((n) => h('li', {}, n))) : null,
      attempt ? null : h('div', { class: 'td-meta__hint' }, m.task_pins_skills_plus()));
  }

  /** What the run's Knowledge review found (its latest attempt that has a result). */
  private knowledgeReview(states?: string[]): NonNullable<NonNullable<Attempt['selection']>['knowledgeReview']> | undefined {
    const attempts = this.data?.run?.attempts ?? [];
    return [...attempts].reverse().find((a) => a.phase === 'knowledge_review' && a.selection?.knowledgeReview && (!states || states.includes(a.state)))?.selection?.knowledgeReview;
  }

  /** The contradictions a Knowledge review waits on, both sides quoted. */
  private contradictionsView(): HTMLElement | null {
    const review = this.knowledgeReview(['waiting_approval']);
    if (!review?.contradictions.length) return null;
    return h('div', { class: 'td-contradictions' },
      h('p', {}, m.task_contradictions_title()),
      h('ul', {}, ...review.contradictions.map((c) => h('li', {}, m.task_contradiction_line({ document: c.title, quote: c.document, item: c.workItem })))),
      h('p', { class: 'td-banner__sub' }, m.task_contradictions_hint()));
  }

  /** The documents the latest phase read, pinned and handed-on ones marked; then the pins it did not read. */
  private knowledgeView(attempt: Attempt | undefined): HTMLElement {
    const { card, item, catalogs } = this.data!;
    const refs = attempt?.contextRefs ?? [];
    const review = this.knowledgeReview();
    const linked = card.links?.documents ?? [];
    const seen = new Set<string>();
    const documentLink = (id: string, name: string, iconName: string, title: string, tags: HTMLElement[] = [], extraClass = '') =>
      h('a', { class: `td-chip td-document-link ${extraClass}`, href: documentHref(id), title }, icon(iconName), h('span', { class: 'td-document-link__title' }, name), ...tags);
    const chips: HTMLElement[] = [];
    for (const r of refs) {
      if (seen.has(r.documentId)) continue;
      seen.add(r.documentId);
      const pinned = r.reason === PINNED_REASON || item.pinnedDocumentIds?.includes(r.documentId);
      const handedOn = r.reason === REVIEW_RELEVANT_REASON ? review?.relevant.find((d) => d.documentId === r.documentId) ?? { title: undefined, why: '' } : null;
      const type = DOC_TYPES[r.docType ?? ''];
      const name = linked.find((d) => d.id === r.documentId)?.title ?? catalogs?.documents.find((d) => d.id === r.documentId)?.title ?? handedOn?.title ?? type?.label;
      const why = handedOn ? m.task_knowledge_review_hint({ why: handedOn.why }) : contextReasonText(r.reason);
      const title = [type?.label, why].filter(Boolean).join(' · ');
      chips.push(documentLink(r.documentId, `${name ?? r.canonicalKey.split(':')[0]} v${r.version}`, pinned ? 'bx-pin' : handedOn ? 'bx-book-reader' : type?.icon ?? DOC_FALLBACK_ICON, title, [
        ...(r.complete === false ? [h('span',{class:'td-tag'},m.task_knowledge_partial())] : []),
        ...(pinned ? [h('span', { class: 'td-tag td-tag--pin' }, m.task_pins_tag())] : []),
        ...(handedOn ? [h('span', { class: 'td-tag td-tag--review' }, m.task_knowledge_review_tag())] : []),
      ]));
    }
    for (const id of item.pinnedDocumentIds ?? []) {
      if (seen.has(id)) continue;
      seen.add(id);
      const doc = catalogs?.documents.find((d) => d.id === id);
      const problem = doc && doc.status !== 'approved' ? (doc.status === 'draft' ? m.task_pins_doc_draft() : m.task_pins_doc_superseded()) : catalogs && !doc ? m.task_pins_doc_removed() : null;
      const name = doc?.title ?? linked.find((d) => d.id === id)?.title;
      const title = problem ?? (attempt ? m.task_pins_doc_pending() : m.task_pins_doc_every_phase());
      const tag = h('span', { class: 'td-tag td-tag--pin' }, m.task_pins_tag());
      chips.push(name
        ? documentLink(id, name, problem ? 'bx-error' : 'bx-pin', title, [tag], problem ? 'td-chip--warning' : 'td-chip--pending')
        : h('span', { class: 'td-chip td-chip--warning', title }, icon('bx-error'), m.task_pins_removed_document(), tag));
    }
    for (const doc of linked) {
      if (seen.has(doc.id)) continue;
      seen.add(doc.id);
      chips.push(documentLink(doc.id, doc.title, DOC_TYPES[catalogs?.documents.find((d) => d.id === doc.id)?.docType ?? '']?.icon ?? DOC_FALLBACK_ICON, doc.title));
    }
    if (refs.length && card.staleDocuments) chips.push(h('span', { class: 'td-chip td-chip--warning' }, icon('bx-error'), m.task_pins_docs_changed({ count: card.staleDocuments })));
    if (!chips.length) return h('span', { class: 'td-muted' }, m.task_pins_docs_auto());
    return h('div', { class: 'td-documents' },
      h('div', { class: 'td-documents__list' }, ...chips),
      attempt ? null : h('div', { class: 'td-meta__hint' }, m.task_pins_docs_plus()));
  }

  /** Meta editors work one at a time: the other editable cells wait until this one closes. */
  private lockMetaEdits(): void {
    for (const button of this.meta.querySelectorAll<HTMLButtonElement>('button.is-editable')) button.disabled = true;
  }

  /**
   * A pin editor replaces the Skills or Knowledge row. Pinned skills and documents reach the lead
   * and the reviewers in every phase, on top of the automatic selection; the runtime refuses
   * untrusted skills and unapproved documents, and the picker shows them disabled with the reason.
   */
  private async editPins(kind: PinKind): Promise<void> {
    if (!this.data || this.metaEditing()) return;
    const itemId = this.data.item.id;
    this.editing.add(kind);
    this.lockMetaEdits();
    const catalogs = await this.fetchCatalogs(this.data.item.projectId);
    if (!this.data || this.data.item.id !== itemId || !this.editing.has(kind)) return;
    this.data.catalogs = catalogs;
    const { item, run } = this.data;
    const skills = kind === 'skills';
    const pinned = (skills ? item.pinnedSkillIds : item.pinnedDocumentIds) ?? [];
    const picker = createPinPicker({
      options: skills ? this.skillOptions(catalogs, pinned) : this.documentOptions(catalogs, pinned),
      selected: pinned,
      id: `td-pin-${kind}`,
      max: skills ? 8 : 10,
      emptyText: skills ? m.task_pins_skills_empty() : m.task_pins_docs_empty(),
      addLabel: skills ? m.task_pins_add_skill() : m.task_pins_add_document(),
      searchLabel: skills ? m.task_pins_search_skills() : m.task_pins_search_documents(),
      missingName: skills ? m.task_pins_removed_skill() : m.task_pins_removed_document(),
    });
    const cancel = h('button', { type: 'button', class: 'cai-button cai-button--small' }, m.common_cancel());
    const save = h('button', { type: 'button', class: 'cai-button cai-button--small cai-button--dark' }, m.common_save());
    const finish = () => {
      this.editing.delete(kind);
      this.renderMeta();
      this.meta.querySelector<HTMLElement>(`button[aria-describedby="td-meta-${kind}"]`)?.focus();
    };
    cancel.addEventListener('click', finish);
    save.addEventListener('click', async () => {
      save.disabled = true;
      const ids = picker.selected();
      const ok = await this.save(skills ? { pinnedSkillIds: ids } : { pinnedDocumentIds: ids });
      save.disabled = false;
      if (ok) finish();
    });
    const liveRun = run && !['completed', 'cancelled'].includes(run.state);
    const editor = h('div', { class: 'td-meta__cell td-meta__cell--span td-alloc', role: 'group', 'aria-label': skills ? m.task_pins_skills_label() : m.task_pins_docs_group() },
      h('div', { class: 'td-meta__label' }, skills ? m.task_pins_skills_label() : m.task_pins_docs_label()),
      h('p', { class: 'td-alloc__help' }, skills ? m.task_pins_skills_help() : m.task_pins_docs_help()),
      picker.el,
      liveRun ? h('p', { class: 'td-meta__hint' }, m.task_pins_next_phase()) : null,
      h('div', { class: 'td-alloc__actions' }, cancel, save));
    [...this.meta.children].find((c) => c.querySelector(`.td-meta__label#td-meta-${kind}`))?.replaceWith(editor);
    picker.setOpen(true);
  }

  private skillOptions(catalogs: Catalogs, pinned: string[]): PinOption[] {
    const { item } = this.data!;
    return catalogs.skills
      .filter((s) => (s.projectId === null || s.projectId === item.projectId) && (s.status === 'available' || pinned.includes(s.id)))
      .sort((a, b) => Number(b.usable) - Number(a.usable) || a.name.localeCompare(b.name))
      .map((s) => {
        const limits = [s.agentScope === 'assigned' ? m.task_pins_skill_only_assigned() : '', s.assignments?.some((a) => a.mode === 'disabled') ? m.task_pins_skill_disabled_some() : ''].filter(Boolean);
        const problem = skillProblem(s);
        return { id: s.id, name: s.name, icon: 'bx-extension', detail: [s.description || s.origin, ...limits].join(' · '), ...(s.usable ? {} : { unavailable: problem.charAt(0).toUpperCase() + problem.slice(1) }) };
      });
  }

  private documentOptions(catalogs: Catalogs, pinned: string[]): PinOption[] {
    const { item } = this.data!;
    return catalogs.documents
      .filter((d) => d.status === 'approved' || pinned.includes(d.id))
      .map((d) => {
        const type = DOC_TYPES[d.docType];
        const own = d.workItemId && (d.workItemId === item.id || d.workItemId === item.parentId) ? ` · ${m.task_pins_doc_read_anyway()}` : '';
        return {
          id: d.id, name: d.title, icon: type?.icon ?? DOC_FALLBACK_ICON, detail: `${type?.label ?? d.docType} · v${d.currentVersion}${own}`,
          ...(d.status === 'approved' ? {} : { unavailable: d.status === 'draft' ? m.task_pins_doc_draft_unpinnable() : m.task_pins_doc_superseded_unpinnable() }),
        };
      });
  }

  /** The allocation editor replaces the assignee row: mode, lead and (manual) reviewers. */
  private editAllocation(): void {
    if (!this.data || this.metaEditing()) return;
    const { item, team, run } = this.data;
    this.editing.add('allocation');
    let mode: AllocationMode = item.allocationMode;
    const help = h('p', { class: 'td-alloc__help' });
    const modeButtons = (Object.keys(ALLOCATION) as AllocationMode[]).map((key) => {
      const b = h('button', { type: 'button', class: 'td-segment', role: 'radio', 'aria-checked': String(key === mode) }, ALLOCATION[key].label());
      b.addEventListener('click', () => {
        mode = key;
        update();
      });
      return b;
    });
    const leadPicker: AgentPicker = createAgentPicker({
      agents: team, selected: item.preferredLeadAgentId ? [item.preferredLeadAgentId] : [], multiple: false, id: 'td-lead-picker',
      emptyText: m.task_alloc_no_lead(), addLabel: m.task_alloc_choose_lead(), onChange: (ids) => reviewerPicker.exclude(ids),
    });
    const reviewerPicker: AgentPicker = createAgentPicker({
      agents: team, selected: item.manualReviewerIds, multiple: true, id: 'td-reviewer-picker',
      emptyText: m.task_alloc_reviewers_empty(), addLabel: m.task_alloc_add_reviewer(),
    });
    reviewerPicker.exclude(leadPicker.selected());
    const leadField = h('div', { class: 'td-alloc__field' }, h('div', { class: 'td-meta__label' }, m.task_alloc_lead_agent()), leadPicker.el);
    const reviewerField = h('div', { class: 'td-alloc__field' }, h('div', { class: 'td-meta__label' }, m.task_meta_reviewers()), reviewerPicker.el);
    const error = h('p', { class: 'cai-error', role: 'alert' });
    const cancel = h('button', { type: 'button', class: 'cai-button cai-button--small' }, m.common_cancel());
    const save = h('button', { type: 'button', class: 'cai-button cai-button--small cai-button--dark' }, m.common_save());
    const update = () => {
      modeButtons.forEach((b, i) => b.setAttribute('aria-checked', String((Object.keys(ALLOCATION) as AllocationMode[])[i] === mode)));
      help.textContent = ALLOCATION[mode].help();
      leadField.hidden = mode === 'auto';
      reviewerField.hidden = mode !== 'manual';
    };
    const finish = () => {
      this.editing.delete('allocation');
      this.renderMeta();
      this.meta.querySelector<HTMLElement>('.td-meta__value.is-editable')?.focus();
    };
    cancel.addEventListener('click', finish);
    save.addEventListener('click', async () => {
      error.textContent = '';
      const lead = leadPicker.selected()[0] ?? null;
      if (mode !== 'auto' && !lead) {
        error.textContent = m.task_alloc_need_lead();
        return;
      }
      save.disabled = true;
      const ok = await this.save({ allocation: { mode, leadAgentId: mode === 'auto' ? null : lead, reviewerAgentIds: mode === 'manual' ? reviewerPicker.selected() : [] } });
      save.disabled = false;
      if (ok) finish();
    });
    update();
    const liveRun = run && !['completed', 'cancelled'].includes(run.state);
    const editor = h('div', { class: 'td-meta__cell td-meta__cell--span td-alloc', role: 'group', 'aria-label': m.task_alloc_group() },
      h('div', { class: 'td-meta__label' }, m.task_alloc_title()),
      h('div', { class: 'td-segmented', role: 'radiogroup', 'aria-label': m.task_meta_allocation() }, ...modeButtons),
      help, leadField, reviewerField,
      liveRun ? h('p', { class: 'td-meta__hint' }, m.task_alloc_next_phase()) : null,
      error,
      h('div', { class: 'td-alloc__actions' }, cancel, save));
    // The editor takes the place of the assignee, reviewers and allocation cells.
    const [assigneeCell, , reviewersCell, allocationCell] = [...this.meta.children];
    assigneeCell?.replaceWith(editor);
    reviewersCell?.remove();
    allocationCell?.remove();
    this.lockMetaEdits();
    modeButtons.find((b) => b.getAttribute('aria-checked') === 'true')?.focus();
  }

  // ------------------------------------------------------------------ subtasks, description, acceptance

  private renderSubtasks(): void {
    const { card } = this.data!;
    const { messages } = this.d;
    this.subtasks.hidden = !card.subtasks.length;
    if (!card.subtasks.length) return;
    const list = h('div', { class: 'td-subtasks__list' });
    for (const st of card.subtasks) {
      const c = STATUS[st.state] ?? STATUS.backlog!;
      const sub = this.d.card(st.id);
      const lead = sub?.lead ? this.agent(sub.lead.id) : undefined;
      const row = h('button', { type: 'button', class: 'td-subtask' },
        h('span', { class: 'td-subtask__title' }, icon('bx-subdirectory-right'), h('span', { class: 'td-truncate' }, st.title)),
        h('span', { class: 'td-subtask__meta' },
          lead ? renderAvatar({ id: lead.id, name: lead.name, avatarUrl: lead.avatarUrl }, m.task_subtasks_lead({ name: lead.name }), 'td-avatar td-avatar--small') : null,
          h('span', { class: 'td-subtask__status', style: `--status-dot:${c.dot};--status-text:${c.text}` }, messages.states[st.state as keyof typeof messages.states] ?? st.state)));
      row.addEventListener('click', () => void this.open(st.id));
      list.appendChild(row);
    }
    const done = card.subtasks.filter((s) => s.state === 'done').length;
    this.subtasks.replaceChildren(h('div', { class: 'td-meta__label td-section__label' }, icon('bx-list-ul'), m.task_subtasks_heading({ done, total: card.subtasks.length })), list);
  }

  /** Markdown with its attachment pictures shown; a click opens the picture in the lightbox. */
  private markdown(text: string): DocumentFragment {
    return renderMarkdown(text, document, {
      image: (id, alt) => {
        const img = attachmentImage(this.d.client, { id, name: alt }, ATTACHMENT_IMAGE_CLASS);
        // Copied into the description editor, it stays the same attachment.
        img.setAttribute('data-attachment-id', id);
        img.addEventListener('click', () => {
          const attachment = this.attachments.find(id);
          if (attachment) showLightbox(this.d.client, attachment, this.attachments.all());
        });
        return img;
      },
    });
  }

  private renderDescription(): void {
    const { item } = this.data!;
    if (this.draft) {
      const editor = createRichEditor({ placeholder: m.task_description_placeholder(), label: m.task_description_label(), markdown: item.description, minHeight: 120, images: this.editorImages });
      this.descriptionEditor = editor;
      this.description.replaceChildren(h('div', { class: 'td-section__head' }, h('div', { class: 'td-meta__label td-section__label' }, m.task_description_label()), editor.modes), editor.el);
      return;
    }
    const finished = ['done', 'cancelled'].includes(item.state);
    const content = h('div', { class: 'td-markdown' });
    if (item.description.trim()) content.appendChild(this.markdown(item.description));
    else content.appendChild(h('span', { class: 'td-muted' }, finished ? '—' : m.task_description_add()));
    const view = h('div', { class: `td-description${finished ? '' : ' is-editable'}`, title: finished ? null : m.task_click_to_edit() }, content);
    view.addEventListener('click', (event) => {
      // Links and pictures open, they do not edit; selecting text does not edit either.
      if (finished || (event.target as Element).closest(`a, img.${ATTACHMENT_IMAGE_CLASS}`) || String(window.getSelection?.() ?? '')) return;
      this.editDescription();
    });
    const edit = h('button', { type: 'button', class: 'td-section__edit', hidden: finished }, icon('bx-pencil'), ` ${m.common_edit()}`);
    edit.addEventListener('click', () => this.editDescription());
    this.description.replaceChildren(h('div', { class: 'td-section__head' }, h('div', { class: 'td-meta__label td-section__label' }, m.task_description_label()), edit), view);
  }

  private editDescription(): void {
    const { item } = this.data!;
    this.editing.add('description');
    const editor = createRichEditor({ placeholder: m.task_description_placeholder(), label: m.task_description_label(), markdown: item.description, minHeight: 120, images: this.editorImages });
    this.descriptionEditor = editor;
    const save = h('button', { type: 'button', class: 'cai-button cai-button--small cai-button--dark' }, m.common_save());
    const cancel = h('button', { type: 'button', class: 'cai-button cai-button--small' }, m.common_cancel());
    const error = h('p', { class: 'cai-error td-description-error', role: 'alert' });
    const finish = () => {
      this.editing.delete('description');
      this.descriptionEditor = null;
      this.renderDescription();
    };
    cancel.addEventListener('click', () => {
      if (editor.dirty && !confirm(m.task_description_discard())) return;
      finish();
    });
    save.addEventListener('click', async () => {
      // The placeholder of a picture still uploading would be saved without it.
      if (editor.uploading()) {
        error.textContent = m.task_wait_picture();
        return;
      }
      error.textContent = '';
      if (!editor.dirty) return finish();
      save.disabled = true;
      const ok = await this.save({ description: editor.getMarkdown() });
      save.disabled = false;
      if (ok) finish();
    });
    this.description.replaceChildren(
      h('div', { class: 'td-section__head' }, h('div', { class: 'td-meta__label td-section__label' }, m.task_description_label()), editor.modes),
      editor.el,
      h('div', { class: 'td-edit-actions' }, save, cancel),
      error);
    editor.focus();
  }

  private renderAcceptance(): void {
    const { item } = this.data!;
    if (this.draft) {
      const text = h('textarea', { class: 'td-textarea', rows: 3, placeholder: m.task_acceptance_placeholder(), 'aria-label': m.task_acceptance_input_label() });
      text.value = item.acceptance.join('\n');
      this.draftAcceptance = text;
      this.acceptance.replaceChildren(
        h('div', { class: 'td-meta__label td-section__label' }, m.task_acceptance_label()),
        h('div', { class: 'td-meta__hint' }, m.task_acceptance_hint()),
        text);
      return;
    }
    const finished = ['done', 'cancelled'].includes(item.state);
    const list = h('ul', { class: 'td-acceptance' });
    // What proves each criterion for the latest run, or the person's own check (the runtime's workflow/evidence.ts).
    const runId = this.data!.run?.id ?? null;
    const proofOf = (index: number) => (item.evidence ?? []).filter(e => !e.invalidatedByAttempt && (e.criterion === null || e.criterion === index)
      && (e.runId === runId || (e.runId === null && e.kind === 'person')));
    item.acceptance.forEach((a, index) => {
      const proof = proofOf(index);
      const checks = item.acceptanceChecks?.[index];
      // Where a criterion names several experts, one review proves only its own expert's check (workflow/evidence.ts).
      const roleKey = (role: string) => role.trim().replace(/\s+/g, ' ').toLowerCase();
      const several = new Set(checks?.flatMap(check => check.kind === 'review' && check.role ? [roleKey(check.role)] : [])).size > 1;
      const byRole = (entry: { by: string; roles?: string[] }, role?: string) => !several || !role || [entry.by, ...(entry.roles ?? [])].some(name => roleKey(name) === roleKey(role));
      const missing = checks?.filter(check => !proof.some(entry => entry.kind === check.kind && (check.kind !== 'review' || (entry.criterion === index && byRole(entry, check.role))))) ?? [];
      const kinds = [...new Set(proof.filter(entry => entry.kind !== 'review' || !checks?.some(check => check.kind === 'review') || entry.criterion === index).map(entry => entry.kind))];
      const complete = checks?.length ? missing.length === 0 : kinds.length > 0;
      const status = h('div', { class: 'td-acceptance__status' },
        h('span', { class: 'td-acceptance__proof' }, kinds.length ? kinds.map((kind) => PROOF[kind]()).join(' · ') : m.task_evidence_none()));
      const li = h('li', {}, icon(complete ? 'bx-check-circle' : 'bx-circle'),
        h('div', { class: 'td-acceptance__content' }, h('span', { class: 'td-acceptance__text' }, a), status));
      if (missing.length) status.append(h('span', { class: 'td-acceptance__missing' }, m.dynamic_evidence_missing({ checks: [...new Set(missing.map(check => several && check.kind === 'review' && check.role ? `${PROOF.review()}: ${check.role}` : PROOF[check.kind]()))].join(' · ') })));
      for (const check of checks ?? []) if (check.kind === 'review' && (check.role || check.confirm)) status.append(h('span', { class: 'td-acceptance__planned' }, m.dynamic_review_check({ role: check.role ?? PROOF.review(), confirm: check.confirm ?? a })));
      if (!finished && !complete && (!checks?.length || missing.some(check => check.kind === 'person')) && !this.draft) {
        const check = h('button', { type: 'button', class: 'td-acceptance__check' }, m.task_evidence_check());
        check.addEventListener('click', () => {
          const reason = h('input', { type: 'text', class: 'td-acceptance__reason', 'aria-label': m.task_evidence_reason_label(), placeholder: m.task_evidence_reason_label() });
          const save = h('button', { type: 'button', class: 'cai-button cai-button--small cai-button--dark' }, m.common_save());
          const cancel = h('button', { type: 'button', class: 'cai-button cai-button--small' }, m.common_cancel());
          check.replaceWith(h('span', { class: 'td-acceptance__form' }, reason, save, cancel));
          cancel.addEventListener('click', () => this.renderAcceptance());
          save.addEventListener('click', async () => {
            const why = reason.value.trim();
            if (!why || !this.id || !this.data) return;
            try {
              this.data.item = { ...this.data.item, ...(await this.d.client.addEvidence(this.id, index, why)) };
              this.renderAcceptance();
            } catch (error) {
              alert(error instanceof ApiError ? error.message : String(error));
            }
          });
          reason.focus();
        });
        status.appendChild(check);
      }
      list.appendChild(li);
    });
    const edit = h('button', { type: 'button', class: 'td-section__edit', hidden: finished }, icon('bx-pencil'), ` ${item.acceptance.length ? m.common_edit() : m.task_acceptance_add()}`);
    edit.addEventListener('click', () => {
      this.editing.add('acceptance');
      const text = h('textarea', { class: 'td-textarea', rows: Math.max(3, item.acceptance.length + 1), 'aria-label': m.task_acceptance_input_label() });
      text.value = item.acceptance.join('\n');
      const save = h('button', { type: 'button', class: 'cai-button cai-button--small cai-button--dark' }, m.common_save());
      const cancel = h('button', { type: 'button', class: 'cai-button cai-button--small' }, m.common_cancel());
      const finish = () => {
        this.editing.delete('acceptance');
        this.renderAcceptance();
      };
      cancel.addEventListener('click', finish);
      save.addEventListener('click', async () => {
        const acceptance = text.value.split('\n').map((l) => l.trim()).filter(Boolean);
        if (await this.save({ acceptance })) finish();
      });
      this.acceptance.replaceChildren(h('div', { class: 'td-meta__label td-section__label' }, m.task_acceptance_label()), h('div', { class: 'td-meta__hint' }, m.task_acceptance_hint()), text, h('div', { class: 'td-edit-actions' }, save, cancel));
      text.focus();
    });
    this.acceptance.replaceChildren(
      h('div', { class: 'td-section__head' }, h('div', { class: 'td-meta__label td-section__label' }, m.task_acceptance_label()), edit),
      item.acceptance.length ? list : h('span', { class: 'td-muted' }, '—'));
  }

  private renderCreated(): void {
    const { item } = this.data!;
    const by = item.source === 'sentry' ? m.task_created_by({ name: 'Sentry' }) : !item.createdBy || item.createdBy === 'user' ? m.task_created_by_you() : m.task_created_by({ name: item.createdBy === 'scheduler' ? m.schedule_creator() : item.createdBy });
    this.created.replaceChildren(
      h('span', {}, by),
      h('span', {}, ...withNode(m.task_created_ago({ time: SLOT }), timeAgo(item.createdAt))),
      h('span', {}, ...withNode(m.task_updated_ago({ time: SLOT }), timeAgo(item.updatedAt))));
  }

  // ------------------------------------------------------------------ tabs

  private renderTabs(): void {
    // Screenshots: for a run that has a Preview phase, or a work item an earlier run photographed.
    const shots = this.tabs.querySelector<HTMLElement>('#td-tab-screenshots');
    if (shots) shots.hidden = !(this.data?.run?.phases.includes('preview') || this.screenshots.any);
    if (shots?.hidden && this.tab === 'screenshots') this.tab = 'conversation';
    for (const t of this.tabs.querySelectorAll<HTMLElement>('.td-tab')) {
      const selected = t.id === `td-tab-${this.tab}`;
      t.setAttribute('aria-selected', String(selected));
      t.tabIndex = selected ? 0 : -1;
    }
    this.tabPanel.setAttribute('aria-labelledby', `td-tab-${this.tab}`);
  }

  private async renderTabPanel(fromRefresh = false): Promise<void> {
    const id = this.id;
    if (!id || !this.data) return;
    // A refresh keeps the Git tab as it is (an open diff stays open); switching tabs reloads it.
    if (fromRefresh && this.tab === 'git' && this.tabPanel.querySelector('.git-branch')) return;
    try {
      if (this.tab === 'conversation') await this.renderConversation();
      else if (this.tab === 'attachments') {
        this.tabPanel.replaceChildren(this.attachments.el);
        if (!fromRefresh) await this.attachments.load();
      } else if (this.tab === 'screenshots') {
        this.tabPanel.replaceChildren(this.screenshots.el);
        if (!fromRefresh) await this.screenshots.load();
      } else if (this.tab === 'git') this.tabPanel.replaceChildren(await this.git());
      else this.tabPanel.replaceChildren(this.activity());
    } catch (error) {
      if (this.id === id) this.tabPanel.replaceChildren(h('p', { class: 'cai-error' }, error instanceof Error ? error.message : String(error)));
    }
  }

  private async renderConversation(): Promise<void> {
    const { client } = this.d;
    const id = this.id!;
    const entries = await client.conversation(id);
    if (this.id !== id || this.tab !== 'conversation') return;
    const list = this.conversationList;
    list.replaceChildren();
    if (!entries.length) list.appendChild(h('p', { class: 'td-muted' }, m.task_comments_empty()));
    for (const e of entries) {
      const agent = e.agentId ? this.agent(e.agentId) : this.data?.team.find((a) => a.name === e.author);
      const isAgent = Boolean(agent) || ['lead', 'review', 'image'].includes(e.kind);
      const author = e.author === 'user' ? m.task_you() : e.author;
      const avatar = agent ? renderAvatar({ id: agent.id, name: agent.name, avatarUrl: agent.avatarUrl }, agent.name, 'td-avatar td-avatar--comment')
        : h('span', { class: `td-avatar td-avatar--comment td-avatar--person${e.kind === 'milestone' || e.kind === 'golive' ? ' td-avatar--icon' : ''}`, 'aria-hidden': 'true' },
          e.kind === 'milestone' ? icon('bx-cog') : e.kind === 'golive' ? icon('bx-rocket') : initial(author));
      const kind = e.kind === 'change_request' ? h('span', { class: 'td-tag td-tag--warning' }, m.task_comments_kind_change_request())
        : e.kind === 'stop' ? h('span', { class: 'td-tag td-tag--danger' }, m.task_comments_tag_stop()) : null;
      // A picture and its prompt show whole, without the box's own scrollbar.
      const body = h('div', { class: `td-comment__body${isAgent ? ' is-agent' : ''}${e.kind === 'image' ? ' td-comment__body--image' : ''}` });
      if (e.title && e.kind !== 'comment' && e.kind !== 'change_request' && e.kind !== 'stop') body.appendChild(h('div', { class: 'td-comment__title' }, e.title));
      // The opening paragraph is the plain summary; the rest folds away under Details.
      if (e.body) {
        const block = e.block || (e.kind === 'milestone' && (e.body.length > 140 || e.body.includes('; '))) ? blockParts(e.body, e.block) : null;
        const history = e.block?.code === 'no_engine' ? blockText(e.body, e.block, 'history') : null;
        const [summary, details] = history ? [history, ''] : e.kind === 'image'
          ? [e.body, '']
          : block && block.details.length
            ? [block.headline, block.details.map((item) => `- ${item}`).join('\n')]
            : splitSummary(e.block ? blockText(e.body, e.block) : e.body);
        body.appendChild(h('div', { class: 'td-markdown' }, this.markdown(summary)));
        if (details) {
          body.appendChild(h('details', { class: 'td-comment__details' },
            h('summary', {}, m.task_comment_details()),
            h('div', { class: 'td-markdown' }, this.markdown(details))));
        }
      }
      // A go-live entry's one place to go next: the published address, or the Publish page.
      if (e.link?.kind === 'url') body.appendChild(h('a', { class: 'cai-button td-golive__link', href: e.link.url, target: '_blank', rel: 'noopener noreferrer' }, icon('bx-link-external'), m.task_golive_open())); // i18n-ignore: a link attribute
      if (e.link?.kind === 'publish') body.appendChild(h('a', { class: 'cai-button td-golive__link', href: '#/publish' }, icon('bx-rocket'), m.task_golive_to_publish()));
      // The prompt shortened in the summary, the whole of it once opened.
      if (e.prompt) {
        const short = e.prompt.length > PROMPT_PREVIEW_CHARS ? `${e.prompt.slice(0, PROMPT_PREVIEW_CHARS).trimEnd()}…` : e.prompt;
        body.appendChild(h('details', { class: 'td-comment__prompt' },
          h('summary', {}, h('span', { class: 'td-comment__prompt-label' }, m.task_image_prompt()), ' ', h('span', { class: 'td-comment__prompt-short' }, short)),
          h('p', {}, e.prompt)));
      }
      list.appendChild(h('div', { class: `td-comment${isAgent ? ' is-agent' : ''}` },
        avatar,
        h('div', { class: 'td-comment__main' },
          h('div', { class: 'td-comment__head' }, h('span', { class: 'td-comment__author' }, author), isAgent ? h('span', { class: 'td-ai-pill' }, m.task_ai_tag()) : null, kind, h('span', { class: 'td-comment__time' }, timeAgo(e.at))),
          e.body || body.childElementCount ? body : null)));
    }
    if (!this.composer) this.composer = this.buildComposer();
    const recovery = this.conversationRecovery(id);
    // The list stays on the panel between openings, but each opening builds its own comment box.
    if (this.tabPanel.firstChild !== list || !this.tabPanel.contains(this.composer)) this.tabPanel.replaceChildren(list, ...(recovery ? [recovery] : []), this.composer);
    else {
      const previous = list.nextElementSibling;
      if (previous !== recovery && previous !== this.composer) previous?.remove();
      if (recovery && recovery !== previous) this.composer.before(recovery);
    }
  }

  private conversationRecovery(id: string): HTMLElement | null {
    const run = this.data?.run ?? null;
    const action = recoveryAction(run);
    if (!run || !action) {
      this.recoveryPanel = null;
      return null;
    }
    const key = JSON.stringify([run.id, run.attempts.at(-1)?.id, run.blockedDetail, run.unblockQuestion?.choices, run.leadDeciding, run.leadWaiting, run.recoveryActivity]);
    if (this.recoveryPanel?.key === key) return this.recoveryPanel.element;
    const check = action === 'check';
    const detail = run.blockedDetail;
    const parts = blockParts(run.blockedReason ?? '', detail, run.unblockQuestion?.why);
    const modelRejected = detail?.code === 'recovery_required' && detail.executions.some(e => e.errorClass === 'model_unsupported');
    // An interrupted step whose outcome is unclear is the person's call about a repeat, in plain words: nothing to inspect.
    const reviewRecovery = detail && ['review_repeated', 'review_rounds', 'review_stagnation', 'review_decision', 'exchange_limit'].includes(detail.code);
    const label = reviewRecovery ? m.task_recovery_instruction() : m.task_recovery_instruction_generic();
    const input = h('textarea', { class: 'td-banner__input', rows: 2, maxlength: 4000, placeholder: m.task_recovery_own_placeholder() });
    const resume = this.action(m.task_recovery_continue_with_instruction(), 'bx-play', () => this.d.client.resume(id, input.value.trim()), true);
    resume.disabled = true;
    input.addEventListener('input', () => { resume.disabled = !input.value.trim(); });
    const leadChoices = run.unblockQuestion?.choices.length
      ? run.unblockQuestion.choices.map((c) => ({ label: c.label, hint: c.reason ?? c.cost ?? '', instruction: c.instruction }))
      : [];
    const deciding = !check && !run.unblockQuestion ? leadDecidingText(run) : null;
    const activity = run.recoveryActivity;
    const observing = activity && activity.state !== 'needs_input' && activity.state !== 'stopped';
    // Preserve the explicit repeat decision for uncertain external outcomes. Automatic work and
    // technical exhaustion do not create generic approvals or offer competing recovery actions.
    const choices = observing || (deciding && !run.leadWaiting) ? [] : check
      ? [{ label: m.task_recovery_choice_rerun(), hint: m.task_recovery_choice_rerun_hint(), instruction: undefined as string | undefined }, ...leadChoices]
      : activity ? (activity.state === 'needs_input' ? leadChoices : []) : leadChoices.length ? leadChoices : defaultRecoveryChoices(detail);
    const choicesBox = choices.length
      ? h('div', { class: 'td-recovery__choices', role: 'group', 'aria-label': m.task_recovery_choices_label() },
        h('div', { class: 'td-recovery__choices-label' }, m.task_recovery_choices_label()),
        ...choices.map((c) => {
          const btn = h('button', { type: 'button', class: 'td-recovery__choice' },
            h('span', { class: 'td-recovery__choice-label' }, c.label),
            c.hint ? h('span', { class: 'td-recovery__choice-hint' }, c.hint) : null);
          btn.addEventListener('click', async () => {
            btn.disabled = true;
            try {
              await (c.instruction ? this.d.client.resume(id, c.instruction) : this.d.client.resume(id));
              if (this.id) await this.open(this.id, this.tab);
            } catch (error) {
              alert(error instanceof ApiError ? error.message : String(error));
            } finally {
              btn.disabled = false;
            }
          });
          return btn;
        }))
      : null;
    const detailsBox = parts.details.length
      ? h('details', { class: 'td-recovery__details' },
        h('summary', {}, m.task_recovery_details_toggle({ count: parts.details.length })),
        h('ul', { class: 'td-recovery__details-list' }, ...parts.details.map((item) => h('li', {}, item))))
      : null;
    const settings = modelRejected
      ? h('a', { class: 'cai-button cai-button--small', href: '#/team' }, icon('bx-cog'), m.task_recovery_model_settings())
      // No CLI can run the work: it is set up on the machine, and the run goes on by itself once one can.
      : detail?.code === 'no_engine'
        ? h('a', { class: 'cai-button cai-button--small', href: '#/system' }, icon('bx-cog'), m.task_recovery_setup_clis()) // i18n-ignore: a route
        : null;
    settings?.addEventListener('click', () => this.close());
    const stop = h('button', { type: 'button', class: 'cai-button cai-button--small' }, m.task_recovery_stop());
    stop.addEventListener('click', () => void this.runMove('cancelled'));
    const element = h('section', { class: 'td-banner td-banner--warning td-recovery', tabindex: -1, 'aria-labelledby': 'td-recovery-title' },
      icon('bx-error-circle'),
      h('div', { class: 'td-banner__text' },
        h('strong', { id: 'td-recovery-title' }, modelRejected ? m.task_recovery_model_unavailable() : activity && activity.state !== 'needs_input' ? m.task_recovery_details() : m.task_recovery_options()),
        modelRejected ? h('div', {}, m.task_recovery_model_hint()) : null,
        settings ? h('div', { class: 'td-banner__actions' }, settings) : null,
        h('p', { class: 'td-recovery__summary' }, check && !observing ? (run.unblockQuestion?.why || m.task_recovery_check_hint()) : recoveryActivityText(run) ?? deciding ?? parts.summary),
        detailsBox,
        choicesBox,
        check || observing ? null : h('label', { class: 'td-recovery__answer' }, label, input),
        h('div', { class: 'td-banner__actions' }, check || observing ? null : resume, stop)));
    this.recoveryPanel = { key, element };
    return element;
  }

  /** ContentTrail's round comment box with the send button. What a message asks for, the agent that answers it decides. */
  private buildComposer(): HTMLElement {
    const text = h('textarea', { class: 'td-composer__input', rows: 1, placeholder: m.task_comments_placeholder(), 'aria-label': m.task_comments_input_label() });
    const send = h('button', { type: 'submit', class: 'td-composer__send', 'aria-label': m.task_comments_send() }, icon('bx-send'));
    const result = h('p', { class: 'td-composer__result', role: 'status' });
    const form = h('form', { class: 'td-composer__form' }, text, send);
    const grow = () => {
      text.style.height = 'auto';
      text.style.height = `${Math.min(text.scrollHeight, 200)}px`;
    };
    text.addEventListener('input', grow);
    text.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        form.requestSubmit();
      }
    });
    // ContentTrail's comment box paste: a picture goes into the message as it uploads, and onto
    // the work item's attachments. A dropped picture does the same; other dropped files are attached.
    let uploads = 0;
    const insertPictures = (files: File[]) => {
      uploads++;
      void insertImageUploads(text, files, this.editorImages.upload, (message) => {
        result.textContent = message;
      }).finally(() => uploads--);
    };
    text.addEventListener('paste', (event) => {
      const files = imageFiles(event.clipboardData);
      if (!files.length) return;
      event.preventDefault();
      insertPictures(files);
    });
    trackFileDrag(text, {
      onDragging: (dragging) => text.classList.toggle('is-dragging', dragging),
      onDrop: (files) => {
        const pictures = files.filter((file) => INLINE_IMAGE_TYPES.includes(file.type));
        const others = files.filter((file) => !pictures.includes(file));
        if (pictures.length) insertPictures(pictures);
        if (others.length) void this.attachments.add(others);
      },
    });
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (uploads) {
        result.textContent = m.task_wait_picture();
        return;
      }
      if (!text.value.trim() || !this.id) return;
      send.disabled = true;
      try {
        const res = await this.d.client.postComment(this.id, 'comment', text.value);
        result.textContent = res.effect;
        text.value = '';
        grow();
        await this.renderConversation();
      } catch (error) {
        result.textContent = error instanceof ApiError ? error.message : String(error);
      } finally {
        send.disabled = false;
      }
    });
    return h('div', { class: 'td-composer' }, form, result);
  }

  private activity(): HTMLElement {
    const { run } = this.data!;
    const body = h('div', { class: 'td-activity' });
    if (!run) {
      body.appendChild(h('p', { class: 'td-muted' }, m.task_activity_none({ column: this.d.messages.states.running })));
      return body;
    }
    body.appendChild(h('div', { class: 'td-activity__summary' },
      icon('bx-run'),
      `${workflowNameByKey(this.data!.workflows, run.template)} · ${m.task_activity_run_state({ state: said(RUN_STATES, run.state) })} · ${m.task_activity_agent_runs({ count: run.executionCount })}`));
    for (const attempt of [...run.attempts].reverse()) {
      const lead = this.agent(attempt.leadAgentId);
      const box = h('div', { class: 'td-activity__item attempt' },
        icon('bx-history', 'td-activity__icon'),
        h('div', { class: 'td-activity__main' },
          h('div', { class: 'attempt__head' },
            h('span', {}, m.task_activity_attempt({ phase: phaseTitle(attempt.phase), number: attempt.attempt })),
            h('span', { class: 'attempt__state' }, said(ATTEMPT_STATES, attempt.state))),
          h('div', { class: 'attempt__outcome' },
            lead ? h('span', { class: 'td-ai-badge' }, icon('bx-bot'), lead.name) : m.task_activity_no_lead(),
            attempt.selection?.lead?.reason ? ` · ${attempt.selection.lead.reason}` : '',
            attempt.outcome ? ` — ${attempt.outcome}` : '')));
      const main = box.querySelector('.td-activity__main')!;
      const consults = attempt.selection?.dynamicConsults ?? [];
      if (consults.length) {
        const roles = { draft: m.dynamic_role_draft, spec: m.dynamic_role_spec, opinion: m.dynamic_role_opinion, unblock: m.dynamic_role_unblock };
        const outcomes = { running: m.dynamic_outcome_running, answered: m.dynamic_outcome_answered, failed: m.dynamic_outcome_failed, timed_out: m.dynamic_outcome_timed_out, cancelled: m.dynamic_outcome_cancelled, interrupted: m.dynamic_outcome_interrupted, deferred: m.dynamic_outcome_deferred };
        const format = new Intl.NumberFormat(getLocale(), { maximumFractionDigits: 1 });
        main.append(h('div', { class: 'td-consults' }, h('b', {}, m.dynamic_consults()), ...consults.map(consult => h('details', { class: 'td-consult', 'data-outcome': consult.outcome },
          h('summary', {}, m.dynamic_consult_detail({ agent: this.agent(consult.expertAgentId)?.name ?? consult.agent, role: roles[consult.role](), round: format.format(consult.round), duration: format.format(consult.durationMs / 1000), outcome: outcomes[consult.outcome]() })),
          h('p', {}, consult.question), consultContext(consult), consult.outcome === 'answered' && consult.answer ? h('p', {}, consult.answer) : null,
          consult.error ? h('p', { class: 'td-muted' }, consult.error) : null))));
      }
      for (const [agentId, decision] of Object.entries(attempt.selection?.modelSelections ?? {})) {
        const name = this.agent(agentId)?.name;
        main.appendChild(h('div', { class: 'attempt__outcome' }, icon('bx-brain'),
          `${name ? `${name} · ` : ''}${modelDecisionText(decision, decision.leadAllocation?.leadAgentId ? this.agent(decision.leadAllocation.leadAgentId)?.name : undefined)}`));
      }
      for (const [agentId, result] of Object.entries(attempt.selection?.leadAllocationResults ?? {})) {
        main.appendChild(renderLeadAllocationResult(result, this.agent(agentId)?.name ?? agentId));
      }
      const used = attempt.contextRefs ?? [];
      if (used.length) {
        const documents = used.map((r) => `${DOC_TYPES[r.docType ?? '']?.label ?? r.canonicalKey.split(':')[0]} v${r.version}${r.complete === false ? ` · ${m.task_knowledge_partial()}` : ''}${r.reason && r.reason !== OWN_REASON ? ` (${r.reason})` : ''}`).join(', ');
        main.appendChild(h('div', { class: 'attempt__outcome' }, icon('bx-book-content'), ` ${m.task_activity_knowledge_used({ documents })}`));
      }
      const pages=(attempt.knowledgeReads ?? []).filter(r=>r.documentId && r.deliveredChars);
      if(pages.length) main.appendChild(h('details',{},h('summary',{},m.task_knowledge_reads({count:pages.length})),h('ul',{},...pages.map(page=>h('li',{},
        h('a',{href:documentHref(page.documentId!,page.decisionId ? page.documentVersion : page.version)},`${page.documentId} · ${m.task_knowledge_read_page({version:(page.decisionId ? page.documentVersion : page.version) ?? 0,count:page.deliveredChars ?? 0,offset:page.offset ?? 0})}`),
        page.agentId ? ` · ${this.agent(page.agentId)?.name ?? page.agentId}` : '')))));
      const leadSkills = attempt.leadAgentId ? attempt.selection?.skills?.[attempt.leadAgentId] : undefined;
      if (leadSkills?.selected.length || leadSkills?.skipped.length) {
        const skills = leadSkills.selected.map((s) => `${s.name} (${s.mode === 'mandatory' ? m.task_pins_mandatory() : s.reason})`).join(', ') || m.task_activity_skills_none();
        main.appendChild(h('div', { class: 'attempt__outcome' }, icon('bx-extension'),
          ` ${m.task_activity_skills({ skills })}`,
          leadSkills.skipped.length ? ` · ${m.task_activity_left_out({ skills: leadSkills.skipped.map((s) => `${s.name} — ${s.reason}`).join('; ') })}` : ''));
      }
      for (const review of attempt.reviews) {
        const findings = h('ul', {});
        for (const f of review.findings.slice(0, 5)) findings.appendChild(h('li', {}, `[${f.severity}] ${f.location} ${f.evidence}`));
        const reviewer = this.agent(review.reviewerAgentId);
        main.appendChild(h('div', { class: 'review' },
          h('span', { class: `review__verdict review__verdict--${review.verdict}` }, `${reviewer?.name ?? review.reviewerAgentId.slice(0, 8)} (${review.provider}): ${said(VERDICTS, review.verdict)}`),
          review.summary ? h('div', {}, review.summary) : null,
          review.findings.length ? findings : null,
          review.missingSkills?.length ? h('div', { class: 'dash-muted' }, m.task_activity_missing_skills({ skills: review.missingSkills.join(', ') })) : null));
      }
      body.appendChild(box);
    }
    return body;
  }

  private async git(): Promise<HTMLElement> {
    const { client } = this.d;
    const card = this.data!.card;
    const body = h('div', { class: 'td-git' });
    const status = await client.worktree(card.id);
    if (!status) {
      body.appendChild(h('p', { class: 'td-muted' }, m.task_git_no_worktree()));
      return body;
    }
    const wt = status.worktree;
    body.appendChild(h('section', { class: 'td-git__section' },
      h('div', { class: 'td-meta__label' }, m.task_git_branch()),
      h('div', { class: 'git-branch' }, icon('bx-git-branch'), h('code', {}, wt.branch)),
      h('div', { class: 'dash-muted' }, m.task_git_status({ ahead: status.ahead, unmerged: status.unmerged, behind: status.behindDefault, changes: status.changes.length })),
      // The Git page with this task's development selected and expanded (main.ts switches pages on the hash).
      h('a', { class: 'cai-button cai-button--small td-git__open', href: gitItemHref(card.id) }, icon('bx-git-branch'), m.task_git_open_in_git_view())));

    const integrations = await client.integrations(card.id);
    const integrateBox = h('section', { class: 'td-git__section' }, h('div', { class: 'td-meta__label' }, m.task_git_integration()));
    if (card.state === 'done' && status.unmerged > 0) {
      integrateBox.appendChild(h('p', { class: 'dash-muted' }, m.task_git_integrate_help()));
      integrateBox.appendChild(this.action(m.task_git_integrate(), 'bx-git-merge', async () => {
        await client.integrate(card.id);
        this.tabPanel.replaceChildren(await this.git());
      }, true));
    } else if (card.state !== 'done') {
      integrateBox.appendChild(h('p', { class: 'dash-muted' }, m.task_git_integrate_unavailable()));
    }
    for (const i of [...integrations].reverse()) {
      const detail = i.state === 'conflict' ? m.task_git_conflict_files({ files: (i.details.files as string[] | undefined)?.join(', ') ?? '' })
        : i.state === 'checkout_dirty' ? m.task_git_checkout_dirty({ reason: String(i.details.reason ?? ''), branch: String(i.details.keptOnBranch ?? '') })
          : i.state === 'tests_failed' ? m.task_git_tests_failed()
            : i.state === 'completed' ? m.task_git_merged_as({ sha: String(i.mergeSha?.slice(0, 8)), method: String(i.details.method ?? '') }) : m.task_git_nothing();
      integrateBox.appendChild(h('div', { class: `integration integration--${i.state}` }, h('strong', {}, said(INTEGRATION_STATES, i.state)), ` — ${detail} · `, timeAgo(i.createdAt)));
    }
    body.appendChild(integrateBox);

    const commits = await client.commits(wt.id);
    const timeline = h('section', { class: 'td-git__section' }, h('div', { class: 'td-meta__label' }, m.task_git_commits()));
    let diffView: HTMLElement = h('pre', { class: 'diff', hidden: true });
    const showDiff = (patch: string, truncated: boolean) => {
      const shown = renderUnifiedDiff(patch, truncated);
      diffView.replaceWith(shown);
      diffView = shown;
    };
    const all = h('button', { type: 'button', class: 'cai-button cai-button--small' }, icon('bx-file'), ` ${m.task_git_whole_diff()}`);
    all.addEventListener('click', async () => {
      const d = await client.branchDiff(wt.id);
      showDiff(d.patch || m.task_git_no_changes(), d.truncated);
    });
    timeline.appendChild(h('div', { class: 'td-edit-actions' }, all));
    const list = h('ul', { class: 'commit-list' });
    for (const c of commits) {
      const row = h('li', { class: 'commit', tabindex: 0, role: 'button', 'aria-label': m.task_git_show_diff({ sha: c.sha.slice(0, 8), subject: c.subject }) },
        h('code', {}, c.sha.slice(0, 8)),
        h('div', {},
          h('div', {}, c.subject),
          h('div', { class: 'dash-muted' }, `${c.actor ?? c.author} · `, timeAgo(c.date), ` · ${m.task_git_files({ count: c.files })} `, h('span', { class: 'diff__add' }, `+${c.insertions}`), ' ', h('span', { class: 'diff__del' }, `−${c.deletions}`))));
      const show = async () => {
        const d = await client.commitDiff(wt.id, c.sha);
        showDiff(d.patch, d.truncated);
      };
      row.addEventListener('click', () => void show());
      row.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          void show();
        }
      });
      list.appendChild(row);
    }
    if (!commits.length) list.appendChild(h('li', { class: 'dash-empty' }, m.task_git_no_commits()));
    timeline.append(list, diffView);
    body.appendChild(timeline);
    return body;
  }
}

/** Maximum length of an unsplit opening paragraph before its remaining sentences fold under Details. */
const PLAIN_SUMMARY_MAX_CHARS = 320;

/** A message's first paragraph and the rest; a blank line inside a code fence does not end it. */
export function splitSummary(text: string): [string, string] {
  const trimmed = text.replace(/<!--\s*GOAL_[A-Z_]*\s*(?:-->|$)/g, '').trim();
  const blank = /\n[ \t]*\n/g;
  let head = trimmed;
  let tail = '';
  for (let match = blank.exec(trimmed); match; match = blank.exec(trimmed)) {
    const candidate = trimmed.slice(0, match.index);
    if ((candidate.match(/^```/gm) ?? []).length % 2 === 0) {
      head = candidate;
      tail = trimmed.slice(match.index).trim();
      break;
    }
  }
  if (head.length > PLAIN_SUMMARY_MAX_CHARS && !head.includes('```')) {
    const sentenceEnd = /[.!?]\s+(?=\p{Lu})/gu;
    let cut = 0;
    for (let match = sentenceEnd.exec(head); match; match = sentenceEnd.exec(head)) {
      const end = match.index + 1;
      if (cut === 0 || end <= PLAIN_SUMMARY_MAX_CHARS) cut = end;
      if (end > PLAIN_SUMMARY_MAX_CHARS) break;
    }
    if (cut > 0 && cut < head.length) {
      const rest = head.slice(cut).trim();
      return [head.slice(0, cut).trim(), [rest, tail].filter(Boolean).join('\n\n')];
    }
  }
  return [head, tail];
}

/** Task states nothing moves on by itself: a person starts or resumes them. */
const IDLE_STATES = new Set(['backlog', 'paused']);

/** The task a wait names, when it stands where nothing starts it. */
function idleDependency(run: RunDetail | null | undefined): { id: string; state: string } | null {
  const activity = run?.recoveryActivity;
  return activity?.state === 'waiting' && activity.condition === 'dependency' && activity.subjectId && activity.subjectState && IDLE_STATES.has(activity.subjectState)
    ? { id: activity.subjectId, state: activity.subjectState } : null;
}

/** The task a wait names, when it is stuck itself: the wait cannot end until that task moves. */
function stuckDependency(run: RunDetail | null | undefined): string | null {
  const activity = run?.recoveryActivity;
  return activity?.state === 'waiting' && activity.condition === 'dependency' && activity.subjectId && activity.subjectState === 'blocked' ? activity.subjectId : null;
}

/** What the card says while the project lead decides how a blocked run goes on; null when it does not. */
function recoveryActivityText(run: RunDetail): string | null {
  const activity = run.recoveryActivity;
  if (!activity) return null;
  const agent = activity.agent ?? m.task_recovery_team();
  switch (activity.state) {
    case 'diagnosing': return m.task_recovery_diagnosing({ agent });
    case 'consulting': return m.task_recovery_consulting({ agent });
    case 'planning': return m.task_recovery_planning({ agent });
    case 'needs_input': return run.unblockQuestion?.why || run.unblockQuestion?.text || m.task_recovery_decision_pending();
    case 'stopped': return m.task_recovery_technical_stop();
    case 'waiting': {
      const until = activity.until ? new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(activity.until)) : null;
      let message: string;
      switch (activity.condition) {
        case 'dependency': message = stuckDependency(run) ? m.task_recovery_wait_dependency_stuck({ task: activity.subject ?? '' })
          : idleDependency(run) ? m.task_recovery_wait_dependency_idle({ task: activity.subject ?? '' }) : m.task_recovery_wait_dependency({ task: activity.subject ?? '' }); break;
        case 'licence': message = m.task_recovery_wait_licence(); break;
        case 'capacity': message = m.task_recovery_wait_capacity(); break;
        default: message = m.task_recovery_wait_provider();
      }
      return until ? `${message} ${m.task_recovery_next_check({ time: until })}` : message;
    }
  }
}

function leadDecidingText(run: RunDetail): string | null {
  if (!run.leadDeciding) return null;
  if (!run.leadWaiting) return m.task_recovery_lead_deciding({ agent: run.leadDeciding });
  const until = run.leadWaiting.until;
  return until
    ? m.task_recovery_lead_waiting({ agent: run.leadDeciding, time: new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(until)) })
    : m.task_recovery_lead_waiting_unknown({ agent: run.leadDeciding });
}
