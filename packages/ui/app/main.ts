// Orqestria — https://orqestria.com/ | AGPL-3.0-only. See LICENSING.md for section 7 terms.
import { updateMediaConnectionCards } from './mediaConnections';
import type { ProjectMediaView } from '../src/client/api';
import { ScheduledTasksPage } from './scheduledTasks';
/**
 * Orqestria app: the ContentTrail-derived board, dashboard and AI team connected to the runtime.
 * Board: snapshot first (GET /api/projects/:id/board), then the event stream from the snapshot's
 * lastEventId, so the board never misses or double-applies an event.
 */
import '../src/styles.css';
import { leaveCatalogPage, renderCatalogPage } from './catalog';
import { m } from '@orqestria/i18n';
import { answerKnownLimit } from '../src/client/notices';
import { ApiError, OrqestriaClient, readToken, type InboxNotice, type LicenceState, type Notice, type ServerProject, type SetupState, type SetupWelcome, type UpdateState } from '../src/client/api';
import { EventMapper, NO_EXTRA_COLUMNS, toBoardCard, type ColumnOptions } from '../src/client/mapping';
import { openEventStream } from '../src/client/stream';
import { h } from '../src/dom';
import { localizeStatic } from '../src/i18nDom';
import { BoardController, ProjectSwitcher, boardMessages, type AgentRef, type ArchiveColumnResult, type BoardColumn, type MoveRequest, type MoveResult } from '../src/index';
import { AgentHub, forwardHubEvent } from './agentHub';
import { renderArchivePage } from './archive';
import { BoardAgentFilter, cardInvolvesAgent } from './boardAgentFilter';
import { changesBoardColumns, openBoardSettings } from './boardSettings';
import { renderDashboard } from './dashboard';
import { ProjectOverviewPage } from './projectOverview';
import { showFolderAccess } from './folderAccess';
import { GitPage } from './gitPage';
import { GitStatusButton } from './gitStatusButton';
import { shellFocus, taskHref, chatFocus, chatHref, chatMessageFocus, documentFocus, documentVersionFocus, taskFocus, roadmapHref, roadmapFocus, errorTicketFocus, securityFindingFocus } from './appLinks';
import { gitFocus, gitItemHref } from './gitLinks';
import { GlobalSearch, readMenus, type SearchTarget } from './globalSearch';
import { QuotaStrip } from './quotaStrip';
import { cliSignIns } from './cliSignIn';
import { LoadChip } from './loadChip';
import { integrationName, renderIntegrationsPage } from './integrations';
import { openDocument, renderKnowledgePage, showDocumentInGraph } from './knowledge';
import { renderRoadmapPage, roadmapOnEvent } from './roadmap';
import { openLaunchDialog } from './launchDialog';
import { followMacWindow } from './macWindow';
import { OpenProjectButton } from './openProject';
import { presenceButtons } from './presenceStrip';
import { PublishButton } from './publishButton';
import { type ProjectAdded } from './projectDialog';
import { openProjectStart as showProjectDialog } from './projectStart';
import { noticeActionLabel, noticeTarget, noticeText, showNotice, type NoticeTarget } from './noticeToast';
import { NoticeCenter } from './noticeCenter';
import { BrowserPreview } from './browserPreview';
import { keepTopbarFitting } from './topbarFit';
import { openRecipeEditor } from './recipeEditor';
import { initSidebarToggle, setNavBadge, setNavPercent } from './sidebar';
import { applyPhoneSurface, onRemoteAddress, signInAgainOnRemote } from './phoneSurface';
import { initNewAction, isLiveVoiceAvailable } from './newAction';
import { openAllFunctions, initPowerButton } from './allFunctions';
import { openSkillTemplates, openTemplateGallery, renderProjectSkillsPage, templateName } from './projectSkills';
import { revealSkill, renderSkillsPage } from './skills';
import { openSetup, type SetupFinish } from './setup';
import { envName } from './publish/overview';
import { PublishPage, publishRoute } from './publish/page';
import { renderSystemPage } from './system';
import { TaskModal } from './taskModal';
import { installTooltips } from './tooltips';
import { asUpdateProgress, shellBridge, updateAction } from './updateActions';
import { UpdateBanner } from './updateBanner';
import { LicenceBanner } from './licenceBanner';
import { followLicence, LicenceWindow } from './licenceWindow';
import { isCommunityEdition, mountPlanBadge } from './planBadge';
import { followUpdates } from './updateFollow';
import { openAgentEditor, openNewAgent, renderTeamPage, setTeamProject } from './team';
import { renderSecurityPage, renderSecuritySettingsPage } from './security';
import { renderTelegramSettings } from './telegramSettings';
import { renderExternalAgents } from './externalAgents';
import { renderRemoteSettings } from './remoteSettings';
import { renderErrorsPage } from './errorTracking';
import { ProblemWatch } from './problemReport';
import { ProjectStatusPage } from './projectStatus/page';
import { leaveWorkflows, notifyWorkflowChanged, renderWorkflowsPage } from './workflows';

/** Settings this browser saved before the rename to Orqestria (codersai.* keys) carry over once. */
function carryOverSavedSettings(): void {
  try {
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith('codersai.')) continue; // i18n-ignore: a storage key prefix
      const renamed = `orqestria.${key.slice('codersai.'.length)}`; // i18n-ignore
      const value = localStorage.getItem(key);
      if (value !== null && localStorage.getItem(renamed) === null) localStorage.setItem(renamed, value);
      localStorage.removeItem(key);
    }
  } catch {
    // Storage is blocked: nothing to carry over.
  }
}
carryOverSavedSettings();
localizeStatic();
applyPhoneSurface();
// Inside the Mac app without a title bar: room for the window's buttons (macWindow.ts).
followMacWindow(shellBridge());

const messages = boardMessages();
const desktop = shellBridge();
const client = new OrqestriaClient({ token: readToken(), ...(desktop?.recoverRuntime ? { recoverRuntime: () => desktop.recoverRuntime!() } : {}) });
// A folder macOS keeps from Orqestria: one explanation, with the way to System Settings.
client.onFolderAccessDenied = (path) => showFolderAccess(client, path);
if (onRemoteAddress()) signInAgainOnRemote(client);
// Something went wrong: the desktop app notes it and offers Report a Problem (problemReport.ts).
// While the person lets errors be reported automatically, the shell has sent the problem already: no notice asks.
// A failed reply's report says where it ran: the runtime, its own system (WSL on Windows) and the CLIs' versions.
const replyEnvironment = async (): Promise<string> => {
  const system = await client.system();
  const clis = Object.entries(system.host?.clis ?? {}).map(([cli, version]) => `${cli} ${version ?? '?'}`);
  return [`Runtime ${system.versionLabel}`, system.platform, system.host?.os, `node ${system.node}`, ...clis].filter(Boolean).join(' · '); // i18n-ignore: the report
};
const problemWatch = new ProblemWatch({ bridge: desktop, target: window, autoReported: async () => (await client.settings())['errors.report'] === true, environment: replyEnvironment });
client.onFailure = (error, method, path) => problemWatch.apiFailure(error, method, path);
client.onProviderHealth = (list) => problemWatch.providerHealth(list);
client.onChatMessages = (messages) => void problemWatch.replies(messages);
document.body.append(problemWatch.el);

// A newer Orqestria on orqestria.com: a bar above every page, following the runtime's state
// (updateFollow.ts) and what Check for updates on the System page finds.
function safeLocalStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}
const updateBanner = new UpdateBanner({
  action: updateAction(shellBridge()),
  storage: safeLocalStorage(),
  restart: () => shellBridge()?.restartToUpdate?.(),
  retry: () => shellBridge()?.installUpdate(),
});
// The signed Mac app tells how far its own update got; the bar follows it.
shellBridge()?.onUpdateProgress?.((value) => {
  const progress = asUpdateProgress(value);
  if (progress) updateBanner.progress(progress);
});
// Above the topbar, in the masthead that stays in view while the page scrolls.
document.querySelector('.cai-masthead')?.prepend(updateBanner.el);

// Solo never needs activation. Older runtimes can still request a key before setup.
let licenceState: LicenceState | null = null;
let updateState: UpdateState | null = null;
// Avoid overlapping dialogs on those older runtimes.
let licenceClear: () => void = () => undefined;
const licenceCleared = new Promise<void>((resolve) => { licenceClear = resolve; });
const licenceWindow = new LicenceWindow({
  activate: (input) => client.activateLicence(input),
  move: (input) => client.moveLicence(input),
  // An older runtime without the offer, or one that cannot answer: the window offers Buy without prices.
  offer: () => client.licenceOffer().catch(() => null),
  action: updateAction(shellBridge()),
  onActivated: (state) => applyLicence(state),
  onClose: () => licenceClear(),
  // Asked only inside the desktop app: there the shell sends the reports (packages/mac/src/errorReports.ts).
  ...(shellBridge()?.recordProblem ? {
    errorReports: {
      current: async () => (await client.settings())['errors.report'] === true,
      set: async (on: boolean) => { await client.updateSettings({ 'errors.report': on }); },
    },
  } : {}),
});
const licenceBanner = new LicenceBanner({ storage: safeLocalStorage(), onEnterKey: () => licenceWindow.openChange() });
document.querySelector('.cai-masthead')?.prepend(licenceBanner.el);
document.body.append(licenceWindow.el);
const updatePlanBadge = mountPlanBadge(document.getElementById('plan-badge')!, () => licenceWindow.openChange());
function applyLicence(state: LicenceState): void {
  licenceState = state;
  licenceBanner.update(state);
  updatePlanBadge(state);
  licenceWindow.update(state, updateState);
  if (!licenceWindow.isOpen()) licenceClear();
}
// A runtime that cannot say (an older one, without /api/licence) leaves the setup assistant free.
followLicence({ load: () => client.licence().catch((error: unknown) => { licenceClear(); throw error; }), apply: applyLicence });
followUpdates({
  load: () => client.updates(),
  apply: (state) => {
    updateState = state;
    updateBanner.update(state);
    if (licenceState) licenceWindow.update(licenceState, state);
  },
});

/** The board's columns; Review (before Done) and Deploy (after it) are Board settings switches. */
function boardColumns(extra: ColumnOptions): BoardColumn[] {
  return [
    { id: 'backlog', title: messages.states.backlog, color: '#64748b', states: ['backlog'], quickAdd: true },
    { id: 'ready', title: messages.states.ready, color: '#3b82f6', states: ['ready'], quickAdd: true },
    { id: 'running', title: messages.states.running, color: '#f97316', states: ['running', 'waiting_approval', 'paused'] },
    { id: 'blocked', title: messages.states.blocked, color: '#ef4444', states: ['blocked', 'failed'] },
    { id: 'validating', title: messages.states.validating, color: '#8b5cf6', states: ['validating'] },
    ...(extra.review ? [{ id: 'review', title: messages.states.review, color: '#0ea5e9', states: ['review'] } satisfies BoardColumn] : []),
    { id: 'done', title: messages.states.done, color: '#22c55e', states: ['done'], archiveAll: true },
    // With automatic go-live on, the last column holds what is live, and says so.
    ...(extra.deploy ? [{ id: 'deploy', title: extra.live ? m.board_state_live() : messages.states.deployed, color: '#14b8a6', states: ['deployed'] } satisfies BoardColumn] : []),
  ];
}

type Page = 'projects' | 'catalog' | 'board' | 'scheduled' | 'archive' | 'dashboard' | 'security' | 'project-security' | 'project-status' | 'errors' | 'hub' | 'git' | 'roadmap' | 'team' | 'knowledge' | 'project-skills' | 'skills' | 'workflows' | 'integrations' | 'publish' | 'telegram' | 'project-telegram' | 'remote' | 'external-agents' | 'system' | 'notifications';
const PAGES: readonly Page[] = ['projects', 'catalog', 'board', 'scheduled', 'archive', 'dashboard', 'security', 'project-security', 'project-status', 'errors', 'hub', 'git', 'roadmap', 'team', 'knowledge', 'project-skills', 'skills', 'workflows', 'integrations', 'publish', 'telegram', 'project-telegram', 'remote', 'external-agents', 'system', 'notifications'];

const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
initSidebarToggle(document.querySelector<HTMLElement>('.cai-app')!);
const powerButton = initPowerButton(document.querySelector<HTMLElement>('.cai-app')!, client);
document.getElementById('all-functions')!.addEventListener('click', () => openAllFunctions(document.querySelector('.cai-nav')!));
void powerButton.refresh();
window.addEventListener('focus', () => { void powerButton.refresh(); });
const boardRoot = el<HTMLDivElement>('board-root');
const archiveRoot = el<HTMLDivElement>('archive-root');
const scheduledRoot = el<HTMLDivElement>('scheduled-root');
const dashboardRoot = el<HTMLDivElement>('dashboard-root');
const projectsRoot = el<HTMLDivElement>('projects-root');
const securityRoot = el<HTMLDivElement>('security-root');
const projectSecurityRoot = el<HTMLDivElement>('project-security-root');
const errorsRoot = el<HTMLDivElement>('errors-root');
const projectStatusRoot = el<HTMLDivElement>('project-status-root');
const hubRoot = el<HTMLDivElement>('hub-root');
const gitRoot = el<HTMLDivElement>('git-root');
const pageHeader = document.querySelector<HTMLElement>('.cai-page-header')!;
const teamRoot = el<HTMLDivElement>('team-root');
const knowledgeRoot = el<HTMLDivElement>('knowledge-root');
const catalogRoot = el<HTMLDivElement>('catalog-root');
const roadmapRoot = el<HTMLDivElement>('roadmap-root');
const skillsRoot = el<HTMLDivElement>('skills-root');
const projectSkillsRoot = el<HTMLDivElement>('project-skills-root');
const workflowsRoot = el<HTMLDivElement>('workflows-root');
const integrationsRoot = el<HTMLDivElement>('integrations-root');
const publishRoot = el<HTMLDivElement>('publish-root');
const telegramRoot = el<HTMLDivElement>('telegram-root');
const projectTelegramRoot = el<HTMLDivElement>('project-telegram-root');
const externalAgentsRoot = el<HTMLDivElement>('external-agents-root');
const remoteRoot = el<HTMLDivElement>('remote-root');
const systemRoot = el<HTMLDivElement>('system-root');
const notificationsRoot = el<HTMLDivElement>('notifications-root');
const presenceStrip = el<HTMLDivElement>('presence-strip');
const recoveryStatus = h('span', { class: 'cai-runtime-recovery', role: 'status', hidden: true });
presenceStrip.after(recoveryStatus);
client.onRuntimeRecovery = (recovering) => {
  recoveryStatus.textContent = recovering ? m.shell_runtime_reconnecting() : '';
  recoveryStatus.hidden = !recovering;
};
const newItemButton = el<HTMLButtonElement>('new-item');
const openScheduledButton = el<HTMLAnchorElement>('open-scheduled');
const openArchiveButton = el<HTMLAnchorElement>('open-archive');
const boardSettingsButton = el<HTMLButtonElement>('board-settings');
const archiveBackButton = el<HTMLAnchorElement>('archive-back');
const seedButton = el<HTMLButtonElement>('seed-team');
const newAgentButton = el<HTMLButtonElement>('new-agent');
const teamCatalogButton = el<HTMLAnchorElement>('team-catalog');
const skillTemplatesButton = el<HTMLButtonElement>('skill-templates');
// The Workflows page's own actions and its unsaved-changes marker (workflows.ts).
const workflowsHeader = {
  dirty: el<HTMLSpanElement>('workflow-dirty'),
  duplicate: el<HTMLButtonElement>('workflow-duplicate'),
  discard: el<HTMLButtonElement>('workflow-discard'),
  save: el<HTMLButtonElement>('workflow-save'),
};
const pageTitle = el<HTMLHeadingElement>('page-title');
const pageSubtitle = el<HTMLParagraphElement>('page-subtitle');
const pageBack = el<HTMLAnchorElement>('page-back');

let projects: ServerProject[] = [];
let activeProjectId: string | null = null;
let controller: BoardController | null = null;
let mapper: EventMapper | null = null;
/** The board's optional columns as loaded: a drop on Live merges and publishes while go-live is on. */
let boardExtra: ColumnOptions = NO_EXTRA_COLUMNS;
let streamAbort: AbortController | null = null;
let localSequence = 0;
let page: Page = 'hub';
const working = new Map<string, { agent: AgentRef; cardId: string }>();
const boardAgentFilter = new BoardAgentFilter((agentId) => {
  controller?.setCardFilter(agentId ? (card) => cardInvolvesAgent(card, agentId) : null);
});
pageTitle.parentElement!.after(boardAgentFilter.el);
// Beside the page title: the project security page puts its security agents here.
const pageTitleAside = document.createElement('div');
pageTitle.parentElement!.after(pageTitleAside);

function refreshBoardAgentFilter(): void {
  if (!activeProjectId || !mapper) return;
  boardAgentFilter.update(activeProjectId, [...mapper.cards.values()].map((card) => toBoardCard(card, boardExtra)));
}

// "Open project" at the right end of the topbar, after the live-updates dot. It opens the launch dialog, keeps
// the tabs its Start opens, and passes both the stream's events. "Edit recipe" opens the recipe editor; once a
// recipe is saved the dialog plans again, and the button asks again which targets there are (a project that had
// no recipe has one now).
const openProject = new OpenProjectButton({
  client,
  projectId: () => activeProjectId,
  openDialog: (target, overview, pendingTabs) => {
    const projectId = activeProjectId;
    if (!projectId) return undefined;
    return openLaunchDialog({
      client,
      projectId,
      target,
      overview,
      pendingTabs,
      onEditRecipe: (saved) => {
        openRecipeEditor({
          client,
          projectId,
          onSaved: () => {
            saved();
            void openProject.refresh();
          },
        });
      },
      onFixWithAgent: (prompt) => {
        hub.ask(prompt);
        void go('hub');
      },
      // A main start's failure that already went to the agent making the project openable: its conversation.
      onShowConversation: (conversationId) => {
        hub.openConversation(conversationId);
        void go('hub');
      },
    });
  },
  // No recipe: an agent makes the project openable in an Agent Hub task, or the person writes the recipe in the editor.
  onSetUp: (conversationId) => {
    hub.openConversation(conversationId);
    void go('hub');
  },
  onEditRecipe: () => {
    const projectId = activeProjectId;
    if (projectId) openRecipeEditor({ client, projectId, onSaved: () => void openProject.refresh() });
  },
});
presenceStrip.after(openProject.el);

// Publish, before Open once an environment of the project is set up: a new version from a small dialog that follows its run.
const publishButton = new PublishButton({
  client,
  projectId: () => activeProjectId,
  go: (hash) => {
    if (location.hash === hash) void showPage('publish');
    else location.hash = hash;
  },
});
openProject.el.before(publishButton.el);

// The notification center at the right end of the topbar: every project's notices, the unread ones
// counted on the bell. The project's stream brings its own notices live; the others' are asked for
// every minute and when the window comes back.
const noticeCenter = new NoticeCenter({
  client,
  answerLimit: (projectId, limitId, answer) => answerKnownLimit(client, projectId, limitId, answer),
  open: (item) => void openNotice(item.notice),
  projectName: (projectId) => (projects.length > 1 ? projects.find((p) => p.id === projectId)?.name ?? null : null),
});
openProject.el.after(noticeCenter.bell);
const gitStatus = new GitStatusButton({
  client,
  nav: el('nav-git'),
  open: (workItemId) => {
    if (workItemId) {
      const hash = gitItemHref(workItemId);
      if (location.hash === hash) void showPage('git');
      else location.hash = hash;
    } else void go('git');
  },
});
noticeCenter.bell.before(gitStatus.el);
setInterval(() => { if (!document.hidden) void gitStatus.refresh(); }, 30_000);
window.addEventListener('focus', () => void gitStatus.refresh());
document.addEventListener('visibilitychange', () => { if (!document.hidden) void gitStatus.refresh(); });
void noticeCenter.refresh();
setInterval(() => void noticeCenter.refresh(), 60_000);
window.addEventListener('focus', () => void noticeCenter.refresh());

const browserPreview = new BrowserPreview({ client, onOpen: (session) => openNoticeTarget(
  session.owner.type === 'work_item'
    ? { kind: 'task', projectId: session.projectId, workItemId: session.owner.workItemId }
    : { kind: 'chat', conversationId: session.owner.conversationId, messageId: session.owner.messageId },
  session.projectId,
) });
document.body.append(browserPreview.el);
browserPreview.start();

const scheduledPage = new ScheduledTasksPage(scheduledRoot, client,
  id => { if (activeProjectId) void openItem(activeProjectId, id); },
  agentId => void go('team').then(() => openAgentEditor(teamRoot, client, agentId)));
const panel = new TaskModal({
  openScheduled: () => { panel.close(); location.hash = '#/scheduled/new'; },
  client,
  messages,
  // The Roadmap page of the project, from a part the work item builds.
  openRoadmap: (itemId) => {
    panel.close();
    location.hash = roadmapHref(itemId);
  },
  card: (id) => mapper?.cards.get(id),
  cards: () => [...(mapper?.cards.values() ?? [])],
  // A document change of the item's Knowledge update waits on the Knowledge Base.
  openDocument: (documentId) => {
    if (!activeProjectId) return;
    openDocument(activeProjectId, documentId);
    panel.close();
    void go('knowledge');
  },
});

// The agent editor gives MCP servers in the project that is open.
setTeamProject(() => activeProjectId);

const hub = new AgentHub({
  client,
  openWorkItem: (workItemId) => void openItem(activeProjectId!, workItemId),
  // A proposed agent once created: its editor, over the AI team page.
  openAgent: (agentId) => void go('team').then(() => openAgentEditor(teamRoot, client, agentId)),
  openLaunchModal: (target) => void openProject.openModal(target),
  addProject: () => openProjectDialog(),
  workingAgentIds: () => new Set(working.keys()),
});
hubRoot.appendChild(hub.el);

// A count on the Agent Hub menu item opens the conversation list, where the conversations it counts are marked.
el('nav-hub').addEventListener('click', (event) => {
  if (!(event.target as HTMLElement).closest('.cai-nav__badge')) return;
  event.preventDefault();
  hub.showConversations();
  void go('hub');
});

const gitPage = new GitPage({
  client,
  openWorkItem: (workItemId) => void openItem(activeProjectId!, workItemId),
  openConversation: (conversationId) => {
    hub.openConversation(conversationId);
    void go('hub');
  },
  openDocument: (documentId) => {
    if (!activeProjectId) return;
    openDocument(activeProjectId, documentId);
    void go('knowledge');
  },
  // An agent on a development's card: its profile, over the AI team page.
  openAgent: (agentId) => void go('team').then(() => openAgentEditor(teamRoot, client, agentId)),
});
gitRoot.appendChild(gitPage.el);

// The Publish page: its own hashes (#/publish/setup/<env>, #/publish/runs/<id>) show it again.
const projectStatusPage = new ProjectStatusPage(projectStatusRoot, client, { openTask: (id) => { if (activeProjectId) void openItem(activeProjectId, id); } });
const publishPage = new PublishPage(publishRoot, {
  client,
  go: (hash) => {
    if (location.hash === hash) void showPage('publish');
    else location.hash = hash;
  },
  // A failed publish goes to the Agent Hub, as the launch dialog's "Fix with agent" does.
  onFixWithTeam: (prompt) => {
    hub.ask(prompt);
    void go('hub');
  },
  // A run's subtitle: "Publish run" or "Domain change", once the run is read.
  setSubtitle: (text) => {
    if (!pageSubtitle.hidden) pageSubtitle.textContent = text;
  },
  openLicence: (after) => licenceWindow.openChange(after),
});

const switcher = new ProjectSwitcher({
  projects: [],
  activeId: '',
  messages,
  onSelect: (id) => void selectProject(id),
  onCreate: () => openProjectDialog(),
});
el('project-switcher').appendChild(switcher.el);

function savedProjectId(): string | null {
  try {
    return localStorage.getItem('orqestria.project');
  } catch {
    return null;
  }
}

function switcherProjects() {
  return projects.map((p) => ({ id: p.id, name: p.name, repoPath: p.repoPath, runningCount: p.stats?.runningCount ?? 0, blockedCount: p.stats?.blockedCount ?? 0 }));
}

const projectOverviewPage = new ProjectOverviewPage(projectsRoot, {
  load: () => client.projectOverview(),
  onSelect: async (id) => { await selectProject(id); await go('hub'); },
  onCreate: () => openProjectDialog(),
  setPaused: (id, paused) => client.setProjectPaused(id, paused),
  openFolder: (id) => client.openProjectFolder(id),
});

// ---------------------------------------------------------------- navigation

/** The Agent Hub is the start page: an empty or unknown hash opens it. The logo opens Projects. */
function route(): Page {
  const hash = location.hash.replace(/^#\/?/, '').split(/[/?]/)[0] as Page;
  return PAGES.includes(hash) ? hash : 'hub';
}

/** What follows the page in the hash: #/integrations/sentry opens the Sentry settings. */
function subRoute(): string | null {
  return location.hash.replace(/^#\/?/, '').split('/')[1] || null;
}

/** Everything after the page in the hash: `setup/live` for #/publish/setup/live. */
function subPath(): string | null {
  return location.hash.replace(/^#\/?/, '').split('/').slice(1).join('/') || null;
}

/** Shows a page; false when the person stays on the Workflows page to keep unsaved changes. */
async function showPage(next: Page): Promise<boolean> {
  if (page === 'workflows' && next !== 'workflows' && !(await leaveWorkflows())) return false;
  page = next;
  void refreshNewVoice();
  const desktopTarget = shellFocus(location.hash);
  if (desktopTarget) {
    history.replaceState(null, '', desktopTarget.kind === 'task' ? taskHref(desktopTarget.taskId) : '#/hub');
    // Projects may have been archived or removed since the menu snapshot.
    if (!projects.some(project => project.id === desktopTarget.projectId)) {
      history.replaceState(null, '', '#/projects');
      return showPage('projects');
    }
    if (activeProjectId !== desktopTarget.projectId) await selectProject(desktopTarget.projectId);
    else await showPage(next);
    if (desktopTarget.kind === 'voice') await hub.openLiveVoice();
    return true;
  }
  // Task lists belong to Task Manager, as in ContentTrail.
  const navPage = next === 'archive' || next === 'scheduled' ? 'board' : next;
  for (const p of PAGES) {
    const link = document.getElementById(`nav-${p}`);
    if (!link) continue;
    if (p === navPage) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  document.querySelector('.cai-app')?.classList.toggle('cai-app--projects', next === 'projects');
  projectsRoot.hidden = next !== 'projects';
  if (next !== 'projects') projectOverviewPage.hide();
  boardRoot.hidden = next !== 'board';
  boardAgentFilter.setVisible(next === 'board');
  if (next !== 'project-security') pageTitleAside.replaceChildren();
  archiveRoot.hidden = next !== 'archive';
  scheduledRoot.hidden = next !== 'scheduled';
  if (next !== 'scheduled') scheduledPage.hide();
  dashboardRoot.hidden = next !== 'dashboard';
  securityRoot.hidden = next !== 'security';
  projectSecurityRoot.hidden = next !== 'project-security';
  errorsRoot.hidden = next !== 'errors';
  projectStatusRoot.hidden = next !== 'project-status';
  if (next !== 'project-status') projectStatusPage.hide();
  hubRoot.hidden = next !== 'hub';
  // The Agent Hub fills the page under the topbar; its greeting is the title.
  pageHeader.hidden = next === 'hub' || next === 'projects';
  if (next !== 'hub') hub.hide();
  gitRoot.hidden = next !== 'git';
  if (next !== 'git') gitPage.hide();
  teamRoot.hidden = next !== 'team';
  knowledgeRoot.hidden = next !== 'knowledge';
  catalogRoot.hidden = next !== 'catalog';
  if (next !== 'catalog') leaveCatalogPage();
  roadmapRoot.hidden = next !== 'roadmap';
  skillsRoot.hidden = next !== 'skills';
  projectSkillsRoot.hidden = next !== 'project-skills';
  workflowsRoot.hidden = next !== 'workflows';
  integrationsRoot.hidden = next !== 'integrations';
  publishRoot.hidden = next !== 'publish';
  if (next !== 'publish') publishPage.hide();
  telegramRoot.hidden = next !== 'telegram';
  projectTelegramRoot.hidden = next !== 'project-telegram';
  externalAgentsRoot.hidden = next !== 'external-agents';
  remoteRoot.hidden = next !== 'remote';
  systemRoot.hidden = next !== 'system';
  notificationsRoot.hidden = next !== 'notifications';
  if (next !== 'notifications') noticeCenter.hidePage();
  const projectName = projects.find((p) => p.id === activeProjectId)?.name;
  const openWorkItem = (workItemId: string) => void openItem(activeProjectId!, workItemId);
  newItemButton.hidden = next !== 'board';
  newAgentButton.hidden = next !== 'team';
  teamCatalogButton.hidden = next !== 'team';
  skillTemplatesButton.hidden = next !== 'project-skills' || !activeProjectId;
  for (const button of [workflowsHeader.duplicate, workflowsHeader.discard, workflowsHeader.save]) button.hidden = next !== 'workflows';
  // On the Workflows page the page itself shows the marker while there are unsaved changes.
  if (next !== 'workflows') workflowsHeader.dirty.hidden = true;
  openArchiveButton.hidden = next !== 'board' || !activeProjectId;
  openScheduledButton.hidden = next !== 'board' || !activeProjectId;
  boardSettingsButton.hidden = next !== 'board' || !activeProjectId;
  archiveBackButton.hidden = next !== 'archive';
  if (next !== 'board') panel.close();
  pageBack.hidden = true;
  pageSubtitle.hidden = true;
  if (next === 'projects') {
    pageTitle.textContent = m.projects_title();
    await projectOverviewPage.show();
  } else if (next === 'scheduled') {
    pageTitle.textContent = m.schedule_title();
    const create = subRoute() === 'new';
    if (create) history.replaceState(null, '', '#/scheduled');
    await scheduledPage.show(activeProjectId, create);
  } else if (next === 'archive') {
    pageTitle.textContent = projectName ? m.shell_title_archive_project({ project: projectName }) : m.shell_title_archive();
    await renderArchivePage(archiveRoot, { client, projectId: activeProjectId, messages });
  } else if (next === 'dashboard') {
    pageTitle.textContent = m.shell_nav_dashboard();
    await renderDashboard(dashboardRoot, client, (projectId, workItemId) => void openItem(projectId, workItemId));
  } else if (next === 'errors') {
    pageTitle.textContent = projectName ? m.shell_title_errors_project({ project: projectName }) : m.shell_nav_errors();
    const ticketId = errorTicketFocus(location.hash);
    if (ticketId) history.replaceState(null, '', '#/errors');
    await renderErrorsPage(errorsRoot, { client, projectId: activeProjectId, ticketId, openWorkItem: (workItemId) => void openItem(activeProjectId!, workItemId) });
  } else if (next === 'project-status') {
    pageTitle.textContent = projectName ? m.status_title_project({ project: projectName }) : m.status_title();
    let targetId = subRoute();
    try { if (targetId) targetId = decodeURIComponent(targetId); } catch { targetId = null; }
    await projectStatusPage.show(activeProjectId, targetId);
  } else if (next === 'notifications') {
    pageTitle.textContent = m.shell_notices_title();
    await noticeCenter.showPage(notificationsRoot);
  } else if (next === 'telegram') {
    pageTitle.textContent = m.telegram_nav();
    await renderTelegramSettings(telegramRoot, client);
  } else if (next === 'project-telegram') {
    pageTitle.textContent = projectName ? `${m.telegram_nav()} · ${projectName}` : m.telegram_nav(); // i18n-ignore: joins two texts
    if (activeProjectId && projectName) await renderTelegramSettings(projectTelegramRoot, client, { projectId: activeProjectId, projectName });
    else projectTelegramRoot.replaceChildren(h('p', { class: 'dash-muted' }, m.telegram_project_none_selected()));
  } else if (next === 'external-agents') {
    pageTitle.textContent = m.external_nav();
    await renderExternalAgents(externalAgentsRoot, client);
  } else if (next === 'remote') {
    pageTitle.textContent = m.remote_nav();
    await renderRemoteSettings(remoteRoot, client, (after) => licenceWindow.openChange(after));
  } else if (next === 'security') {
    pageTitle.textContent = m.security_settings_title();
    await renderSecuritySettingsPage(securityRoot, { client });
  } else if (next === 'project-security') {
    const findingId = securityFindingFocus(location.hash);
    if (findingId) history.replaceState(null, '', '#/project-security');
    pageTitle.textContent = projectName ? m.shell_title_security_project({ project: projectName }) : m.shell_nav_project_security();
    await renderSecurityPage(projectSecurityRoot, {
      findingId,
      client,
      projectId: activeProjectId,
      openWorkItem: (projectId, workItemId) => void openItem(projectId, workItemId),
      openAgent: (agentId) => void go('team').then(() => openAgentEditor(teamRoot, client, agentId)),
      titleAside: pageTitleAside,
    });
  } else if (next === 'hub') {
    pageTitle.textContent = m.shell_nav_hub();
    // A link to a conversation (appLinks.ts) opens it; the hash is the page's again, so the same link works twice.
    const conversationId = chatFocus(location.hash);
    if (conversationId) {
      const messageId = chatMessageFocus(location.hash);
      history.replaceState(null, '', '#/hub');
      hub.openConversation(conversationId, messageId);
    }
    await hub.show(activeProjectId, projectName ?? '');
  } else if (next === 'git') {
    pageTitle.textContent = m.shell_nav_git();
    await gitPage.show(activeProjectId, gitFocus(location.hash));
  } else if (next === 'team') {
    pageTitle.textContent = m.shell_nav_team();
    await renderTeamPage(teamRoot, client);
  } else if (next === 'roadmap') {
    const itemId = roadmapFocus(location.hash);
    if (itemId) history.replaceState(null, '', '#/roadmap');
    pageTitle.textContent = projectName ? m.shell_title_roadmap_project({ project: projectName }) : m.shell_nav_roadmap();
    await renderRoadmapPage(roadmapRoot, {
      itemId,
      client,
      projectId: activeProjectId,
      openWorkItem,
      openConversation: (conversationId) => {
        hub.openConversation(conversationId);
        void go('hub');
      },
      openGit: () => void go('git'),
      onProgress: (percent) => setNavPercent(el('nav-roadmap'), percent, m.projects_progress()),
    });
  } else if (next === 'knowledge') {
    pageTitle.textContent = projectName ? m.shell_title_knowledge_project({ project: projectName }) : m.shell_nav_knowledge();
    // A link to a document (a development log's decisions) opens it, in the project that is open.
    const documentId = documentFocus(location.hash);
    if (documentId) {
      const version=documentVersionFocus(location.hash);
      history.replaceState(null, '', '#/knowledge');
      if (activeProjectId) openDocument(activeProjectId, documentId, version);
    }
    await renderKnowledgePage(knowledgeRoot, {
      client,
      projectId: activeProjectId,
      openWorkItem,
      // A revision's chat and lead agent, as the Git page opens them.
      openConversation: (conversationId) => {
        hub.openConversation(conversationId);
        void go('hub');
      },
      openAgent: (agentId) => void go('team').then(() => openAgentEditor(teamRoot, client, agentId)),
    });
  } else if (next === 'project-skills') {
    pageTitle.textContent = projectName ? m.shell_title_project_skills_project({ project: projectName }) : m.shell_nav_project_skills();
    await renderProjectSkillsPage(projectSkillsRoot, { client, projectId: activeProjectId, projectName: projectName ?? '' });
  } else if (next === 'catalog') {
    pageTitle.textContent = m.catalog_title();
    await renderCatalogPage(catalogRoot, {client, route: location.hash, activeProjectId, onProjectCreated: async (projectId, isCurrent) => {
      // Cloning may seed the first agents. Refresh both before switching; a failed read
      // leaves the completed preview available to retry opening without cloning again.
      const [nextProjects, nextAgents] = await Promise.all([client.projects(), client.agents()]);
      if (!isCurrent()) return;
      projects = nextProjects;
      seedButton.hidden = nextAgents.length > 0;
      page = 'board';
      history.replaceState(null, '', '#/board');
      await selectProject(projectId);
    }});

  } else if (next === 'skills') {
    pageTitle.textContent = m.shell_nav_skills();
    await renderSkillsPage(skillsRoot, { client, projectId: activeProjectId });
  } else if (next === 'workflows') {
    pageTitle.textContent = m.workflow_page_title();
    await renderWorkflowsPage(workflowsRoot, { client, route: subRoute(), projectId: activeProjectId, header: workflowsHeader });
  } else if (next === 'system') {
    pageTitle.textContent = m.shell_nav_system();
    await renderSystemPage(systemRoot, client, () => void startSetup(), (state) => updateBanner.update(state), (after) => licenceWindow.openChange(after), () => void refreshQuota());
  } else if (next === 'publish') {
    pageTitle.textContent = projectName ? m.shell_title_publish_project({ project: projectName }) : m.shell_nav_publish();
    const sub = subPath();
    const where = publishRoute(sub);
    if (activeProjectId && where.kind === 'setup') showBack('#/publish', m.shell_back_to_publish(), envName(where.env));
    // The run says what it is once it is read (a publish or a domain change, never one for the other): until then, no kind is named.
    if (activeProjectId && (where.kind === 'run' || where.kind === 'plan')) showBack('#/publish', m.shell_back_to_publish(), m.common_loading());
    if (activeProjectId && (where.kind === 'domain-new' || where.kind === 'domain-setup' || where.kind === 'domain' || where.kind === 'domains')) showBack('#/publish', m.shell_back_to_publish(), m.publish_card_domain());
    await publishPage.show(activeProjectId, sub);
  } else if (next === 'integrations') {
    pageTitle.textContent = projectName ? m.shell_title_integrations_project({ project: projectName }) : m.shell_nav_integrations();
    const integration = subRoute();
    if (integration && activeProjectId) showBack('#/integrations', m.shell_back_to_integrations(), integrationName(integration));
    await renderIntegrationsPage(integrationsRoot, { client, projectId: activeProjectId, openWorkItem, integration });
  } else {
    pageTitle.textContent = projects.find((p) => p.id === activeProjectId)?.name ?? m.shell_nav_board();
    // A link to a task opens it over the board, as a click on its card would.
    const workItemId = taskFocus(location.hash);
    if (workItemId) {
      history.replaceState(null, '', '#/board');
      if (activeProjectId) await panel.open(workItemId);
    }
  }
  return true;
}

/** ContentTrail's back button left of the title, with what is open shown under the title. */
function showBack(href: string, label: string, subtitle: string): void {
  pageBack.href = href;
  pageBack.title = label;
  el('page-back-label').textContent = label;
  pageBack.hidden = false;
  pageSubtitle.textContent = subtitle;
  pageSubtitle.hidden = false;
}

/**
 * A runtime notice as a toast: its agent's portrait (looked up by name) and a link to its task, chat
 * or page. Following the link reads the notice in the notification center too.
 */
async function announce(item: InboxNotice): Promise<void> {
  const { notice } = item;
  const name = 'agent' in notice ? notice.agent : null;
  const roster = name ? await client.agents().catch(() => []) : [];
  const agent = name ? roster.find((a) => a.name.toLowerCase() === name.toLowerCase()) ?? { id: name, name, avatarUrl: null } : null;
  const target = noticeTarget(notice);
  showNotice(noticeText(notice), {
    agent,
    action: target ? {
      label: noticeActionLabel(target),
      onClick: () => {
        void noticeCenter.read(item.id);
        void openNotice(notice);
      },
    } : undefined,
  });
}

/** Opens what a notice is about, in its own project: its task, its Agent Hub reply, or its page. */
async function openNotice(notice: Notice): Promise<void> {
  await openNoticeTarget(noticeTarget(notice), notice.subject.projectId);
}

/**
 * Shared project-aware navigation for notifications and the live browser's agent portraits. A notice of
 * no project (projectId null) opens its page and keeps the current project.
 */
async function openNoticeTarget(target: NoticeTarget | null, projectId: string | null): Promise<void> {
  if (!target) return;
  if (projectId === null) {
    if (target.kind === 'hash') location.hash = target.hash;
    return;
  }
  // A notice of a project that is no longer listed (archived) has nothing to open.
  if (!projects.some((p) => p.id === projectId)) return;
  if (target.kind === 'task') return openItem(target.projectId, target.workItemId);
  location.hash = target.kind === 'hash' ? target.hash : chatHref(target.conversationId, target.messageId);
  if (projectId !== activeProjectId) await selectProject(projectId);
}

async function openItem(projectId: string, workItemId?: string): Promise<void> {
  location.hash = '#/board';
  if (projectId !== activeProjectId) await selectProject(projectId);
  else if (!(await showPage('board'))) return;
  if (workItemId) await panel.open(workItemId);
}

window.addEventListener('hashchange', () => void showPage(route()));

/** Shows a page; the same page again is shown afresh, which a hash change alone would not do. */
async function go(next: Page): Promise<void> {
  if (route() === next) await showPage(next);
  else location.hash = `#/${next}`;
}

// ---------------------------------------------------------------- topbar search

const nav = document.querySelector<HTMLElement>('.cai-nav')!;
const search = new GlobalSearch({
  client,
  messages,
  projectId: () => activeProjectId,
  // The sidebar's pages, and the archive, which hangs off the board.
  menus: () => readMenus(nav),
  onOpen: (target) => void openSearchResult(target),
});
el('global-search').replaceWith(search.el);
search.bindShortcut();

async function openSearchResult(target: SearchTarget): Promise<void> {
  switch (target.kind) {
    case 'menu':
      location.hash = target.href;
      return;
    case 'work_item':
      if (activeProjectId) await openItem(activeProjectId, target.id);
      return;
    case 'conversation':
      hub.openConversation(target.id);
      return go('hub');
    case 'document':
      if (!activeProjectId) return;
      if (target.graph) showDocumentInGraph(activeProjectId, target.id);
      else openDocument(activeProjectId, target.id);
      return go('knowledge');
    case 'skill':
      revealSkill(target.id, target.edit);
      return go('skills');
    case 'agent':
      if (target.edit) {
        await go('team');
        return openAgentEditor(teamRoot, client, target.id);
      }
      hub.chatWith(target.id);
      return go('hub');
  }
}

// ---------------------------------------------------------------- board

async function boot(): Promise<void> {
  if (!client.token) {
    boardRoot.replaceChildren(emptyState(m.shell_no_token_title(), m.shell_no_token_text()));
    return;
  }
  // First launch: the setup assistant opens over the app (an older runtime has no /api/setup).
  const setup = await client.setupWelcome().catch(() => null);
  if (setup && !setup.completedAt && !setup.hasProjects) void licenceCleared.then(() => openSetupAssistant(setup));
  const agents = await client.agents();
  seedButton.hidden = agents.length > 0;
  projects = await client.projects();
  page = route();
  if (!projects.length) {
    switcher.update({ projects: [], activeId: '' });
    updateBoardBadge();
    const continueSetup = setup && !setup.completedAt ? h('button', { type: 'button', class: 'cai-button', id: 'empty-setup' }, m.setup_continue_setup()) : null;
    boardRoot.replaceChildren(emptyState(m.shell_no_projects_title(), m.shell_no_projects_text(), h('button', { type: 'button', class: 'cai-button cai-button--dark', id: 'empty-register' }, m.shell_register_project()), ...(continueSetup ? [continueSetup] : [])));
    el('empty-register').addEventListener('click', openProjectDialog);
    continueSetup?.addEventListener('click', () => void startSetup());
    await showPage(page);
    return;
  }
  const saved = savedProjectId();
  await selectProject(projects.some((p) => p.id === saved) ? saved! : projects[0]!.id);
}

// ---------------------------------------------------------------- setup assistant

let setupOpen = false;

function openSetupAssistant(state: SetupState | SetupWelcome): void {
  if (setupOpen) return;
  setupOpen = true;
  openSetup({
    client,
    state,
    community: isCommunityEdition(licenceState),
    onLater: () => { setupOpen = false; },
    onProjectStart: () => {
      setupOpen = false;
      seedButton.hidden = true;
      openProjectDialog();
    },
    onFinish: (result) => {
      setupOpen = false;
      void finishSetup(result);
    },
  });
}

/** Run Setup Again (System page) and Continue Setup (empty state). */
async function startSetup(): Promise<void> {
  const state = await client.setupWelcome().catch(() => null);
  if (state) openSetupAssistant(state);
}

/** The assistant's last step: the new project selected, the Agent Hub open, the first message drafted. */
async function finishSetup(result: SetupFinish): Promise<void> {
  seedButton.hidden = true;
  projects = await client.projects();
  page = 'hub';
  if (location.hash !== '#/hub') history.replaceState(null, '', '#/hub');
  if (result.projectId) await selectProject(result.projectId);
  else await showPage('hub');
  if (result.draft) hub.draft(result.draft);
}

async function selectProject(projectId: string): Promise<void> {
  // A link into the Git page belongs to the project it was followed in: another project opens the page without it.
  if (activeProjectId !== null && projectId !== activeProjectId && gitFocus(location.hash)) history.replaceState(null, '', '#/git');
  if (activeProjectId !== projectId) boardAgentFilter.update(projectId, []);
  activeProjectId = projectId;
  void gitStatus.setProject(projectId, projects.find((p) => p.id === projectId)?.name ?? '');
  try {
    localStorage.setItem('orqestria.project', projectId);
  } catch {
    // private mode
  }
  switcher.update({ projects: switcherProjects(), activeId: projectId });
  updateBoardBadge();
  void client.projectOpened(projectId).catch(() => {});
  void openProject.refresh();
  void publishButton.refresh();
  newItemButton.disabled = false;
  panel.close();
  await loadBoard();
  await showPage(page);
}

async function refreshProjectStats(): Promise<void> {
  projects = await client.projects();
  switcher.update({ projects: switcherProjects(), activeId: activeProjectId ?? '' });
  updateBoardBadge();
  void openProject.refresh();
}

/**
 * The Task Manager menu item counts the active project's blocked and failed work items in red; the
 * Agent Hub's, its conversations an agent works in (blue) and those that wait for the person (red).
 */
function updateBoardBadge(): void {
  const stats = projects.find((p) => p.id === activeProjectId)?.stats;
  setNavBadge(el('nav-board'), stats?.blockedCount ?? 0, m.shell_nav_badge_blocked());
  setNavBadge(el('nav-hub'), stats?.hubWorkingCount ?? 0, m.shell_nav_badge_hub_working(), 'blue');
  setNavBadge(el('nav-hub'), stats?.hubWaitingCount ?? 0, m.shell_nav_badge_hub_waiting());
  setNavPercent(el('nav-roadmap'), stats?.progressPercent ?? null, m.projects_progress());
}

async function loadBoard(): Promise<void> {
  if (!activeProjectId) return;
  streamAbort?.abort();
  controller?.destroy();
  working.clear();
  renderPresence();
  const [snapshot, settings] = await Promise.all([client.board(activeProjectId), client.boardSettings(activeProjectId).catch(() => null)]);
  const extra: ColumnOptions = { review: settings?.options.reviewColumn ?? false, deploy: settings?.options.deployColumn ?? false, live: snapshot.goLive ?? false };
  boardExtra = extra;
  mapper = new EventMapper(snapshot.cards, snapshot.agents, extra);
  localSequence = 0;
  boardRoot.replaceChildren();
  controller = new BoardController({
    root: boardRoot,
    columns: boardColumns(extra),
    cards: snapshot.cards.map((card) => toBoardCard(card, extra, mapper!.cards)),
    messages,
    onOpenCard: (id, section) => void panel.open(id, undefined, section),
    onMoveRequest: handleMove,
    onQuickAdd: handleQuickAdd,
    onArchiveRequest: (id) => removal(() => client.archiveWorkItem(id)),
    onDeleteRequest: (id) => removal(() => client.deleteWorkItem(id)),
    onArchiveColumn: archiveDone,
    onContinueTask: continueStoppedTask,
    canMove: (card, column) => {
      // A drop into Done approves what waits in Review; a drop into Deploy merges done work.
      if (card.state === 'review') return column.id === 'done';
      if (card.state === 'done' && column.id === 'deploy') return true;
      const server = mapper?.cards.get(card.id);
      if (server?.runState && ['active', 'waiting_approval', 'paused'].includes(server.runState)) return false;
      return ['backlog', 'ready', 'running'].includes(column.id);
    },
  });
  refreshBoardAgentFilter();
  const selectedAgent = boardAgentFilter.selectedAgentId;
  controller.setCardFilter(selectedAgent ? (card) => cardInvolvesAgent(card, selectedAgent) : null);
  for (const card of snapshot.cards) if (card.workingAgent) working.set(card.workingAgent.id, { agent: toBoardCard(card).workingAgent!, cardId: card.id });
  renderPresence();

  let statsTimer: ReturnType<typeof setTimeout> | undefined;
  let linksTimer: ReturnType<typeof setTimeout> | undefined;
  let linksVersion = 0;
  const linksMapper = mapper;
  const linksController = controller;
  streamAbort = new AbortController();
  streamAbort.signal.addEventListener('abort', () => { clearTimeout(linksTimer); linksVersion++; }, { once: true });
  void openEventStream({
    url: `/api/events/stream?projectId=${encodeURIComponent(activeProjectId)}`,
    token: client.token,
    after: snapshot.lastEventId,
    signal: streamAbort.signal,
    onStatus: (status) => {
      powerButton.setConnection(status);
      // While the stream reconnects, a publish run on screen is read every 10 s (D27).
      publishPage.setStreamStatus(status);
    },
    onEvent: (event) => {
      // Linking is often recorded just after task creation. Refresh the relationship projection
      // without rebuilding the board or replacing a newer project's cards.
      if (/^(work_item|roadmap|worktree|knowledge|errors|security|phase_attempt)\./.test(event.type)) {
        const version = ++linksVersion;
        clearTimeout(linksTimer);
        linksTimer = setTimeout(() => {
          void client.workItemLinks(snapshot.projectId).then(links => {
            if (mapper !== linksMapper || controller !== linksController || activeProjectId !== snapshot.projectId || version !== linksVersion) return;
            const updates = linksMapper.replaceLinks(links);
            for (const update of updates) void linksController.apply({ ...update, sequence: ++localSequence } as Parameters<BoardController['apply']>[0]);
            if (panel.openId && updates.some(update => update.type === 'task.updated' && update.card.id === panel.openId)) panel.refreshSoon();
          }).catch(() => { /* Keep the last confirmed relationships until the next event or snapshot. */ });
        }, 300);
      }
      if (event.type === 'runtime.power_changed') void powerButton.refresh();
      if (event.type === 'media.connection_changed' && event.projectId && event.payload.gemini && event.payload.flow && event.payload.flowMusic) updateMediaConnectionCards(event.projectId, event.payload as unknown as ProjectMediaView);
      openProject.onEvent(event);
      gitStatus.onEvent(event);
      publishButton.onEvent(event);
      if (event.type.startsWith('provider.') || event.type.startsWith('execution.')) refreshQuotaSoon(); // i18n-ignore: event types
      // An agent waits for a quota, continues, or cannot run (the runtime also tells the macOS Notification Center).
      if (event.type === 'notice.posted' && event.payload.notice && event.id !== undefined) {
        const notice = event.payload.notice as Notice;
        const item: InboxNotice = { id: event.id, projectId: notice.subject.projectId, notice, createdAt: event.createdAt, readAt: null };
        noticeCenter.posted(item);
        void announce(item);
      }
      // An agent opened, updated, or closed a browser tab, or started/stopped waiting for the person in the browser.
      if (event.type === 'browser.activity') { // i18n-ignore: event types
        browserPreview.notify();
        return;
      }
      if (event.type === 'browser.wait_started' || event.type === 'browser.wait_ended' || event.type === 'browser.login_requested' || event.type === 'browser.login_saved') { // i18n-ignore: event types
        browserPreview.notify();
        if (panel.openId) panel.refreshSoon();
        hub.onEvent(event);
        return;
      }
      if (forwardHubEvent(hub, event)) {
        // A task's question or a reply changes what the Agent Hub menu item counts.
        if (event.type === 'chat.task_updated' || event.type === 'chat.message_posted' || event.type === 'chat.message_completed') {
          clearTimeout(statsTimer);
          statsTimer = setTimeout(() => void refreshProjectStats(), 800);
        }
        return;
      }
      // A workflow was saved: the Workflows page and an open work item reload the list. A save of the
      // model levels (payload.modelLevels) has the Workflows page load those again.
      if (event.type === 'project.dynamic_workflow_changed') {
        notifyWorkflowChanged({ dynamicProjectId: event.projectId });
        return;
      }
      if (event.type === 'workflow.changed') {
        notifyWorkflowChanged(event.payload);
        panel.onWorkflowsChanged();
        return;
      }
      if (page === 'scheduled' && event.type.startsWith('scheduled_task.')) scheduledPage.refreshSoon();
      if (page === 'git') gitPage.onEvent(event);
      if (page === 'roadmap') roadmapOnEvent(event.type);
      if (page === 'publish') publishPage.onEvent(event);
      // Switched or saved elsewhere (the Publish page, another window): the board loads its columns again.
      if (changesBoardColumns(event.type)) {
        void loadBoard();
        return;
      }
      if (!mapper || !controller) return;
      const mappedEvents = mapper.map(event);
      for (const mapped of mappedEvents) {
        if (mapped.type === 'work.state') {
          if (mapped.working) working.set(mapped.agent.id, { agent: mapped.agent, cardId: mapped.cardId });
          else working.delete(mapped.agent.id);
          renderPresence();
        }
        void controller.apply({ ...mapped, sequence: ++localSequence } as Parameters<BoardController['apply']>[0]);
      }
      if (mappedEvents.length) refreshBoardAgentFilter();
      const touched = typeof event.payload.workItemId === 'string' ? event.payload.workItemId : null;
      const created = event.type === 'work_item.created' ? (event.payload.workItem as { parentId?: string | null } | undefined)?.parentId : null;
      if (panel.openId && (touched === panel.openId || created === panel.openId)) panel.refreshSoon();
      if (event.type === 'work_item.state_changed' || event.type.startsWith('roadmap.')) { // i18n-ignore: event types
        clearTimeout(statsTimer);
        statsTimer = setTimeout(() => void refreshProjectStats(), 800);
      }
      // Archive changes move the project counts, and the archive view if it is open.
      if (event.type === 'work_item.archived' || event.type === 'work_item.restored' || event.type === 'work_item.deleted') {
        clearTimeout(statsTimer);
        statsTimer = setTimeout(() => void refreshProjectStats().then(() => (page === 'archive' ? showPage('archive') : undefined)), 300);
      }
      if (page === 'dashboard' && event.id) {
        clearTimeout(statsTimer);
        statsTimer = setTimeout(() => void showPage('dashboard'), 800);
      }
    },
  });
}

/** A drop is a request: start a run, or a simple backlog/ready move. Agents move everything else. */
async function handleMove(request: MoveRequest): Promise<MoveResult> {
  if (request.fromColumnId === request.toColumnId) return { ok: true };
  try {
    if (request.fromColumnId === 'review' && request.toColumnId === 'done') {
      const card = mapper?.cards.get(request.cardId);
      if (!card?.pendingApprovalId) return { ok: false, reason: m.shell_move_no_review() };
      // Read before the decision's events clear it: after a mid-run approval the card leaves Done again.
      const goesOn = !card.reviewPending;
      await client.decide(card.pendingApprovalId, 'approve');
      if (goesOn) showNotice(m.shell_move_approved_goes_on());
    } else if (request.toColumnId === 'deploy') {
      // With go-live on, dropping on Live is the person's "merge and publish".
      const result = await client.integrate(request.cardId, { publish: boardExtra.live === true });
      if (result.state !== 'completed') return { ok: false, reason: m.shell_move_not_merged({ state: result.state.replace(/_/g, ' ') }) };
    } else if (request.toColumnId === 'running') {
      // At the "tasks at once" limit the card waits in Ready; it moves there with the event.
      await client.start(request.cardId, { queue: true });
    } else if (request.toColumnId === 'ready' || request.toColumnId === 'backlog') await client.transition(request.cardId, request.targetState);
    else return { ok: false, reason: m.shell_move_agents_only() };
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: error instanceof ApiError ? error.message : m.shell_runtime_no_answer() };
  }
}

/**
 * Quick-add creates a task (work items always start in the backlog) and, for Ready, moves it on.
 * The card arrives through the event stream.
 */
async function handleQuickAdd(columnId: string, title: string): Promise<MoveResult> {
  if (!activeProjectId) return { ok: false };
  let created: { id: string };
  try {
    created = await client.createWorkItem(activeProjectId, { type: 'task', title });
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof ApiError ? error.message : m.shell_runtime_no_answer(),
      outcomeUnknown: error instanceof ApiError && (error.details as { outcomeUnknown?: boolean } | null)?.outcomeUnknown === true,
    };
  }
  // The task exists either way; if the move is refused it simply stays in the backlog.
  if (columnId === 'ready') await client.transition(created.id, 'ready').catch(() => undefined);
  return { ok: true };
}

/** Archive or delete from the board's drop zones; the card leaves when the event arrives. */
async function removal(call: () => Promise<unknown>): Promise<MoveResult> {
  try {
    await call();
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: error instanceof ApiError ? error.message : m.shell_runtime_no_answer() };
  }
}

/** "Archive all items" on the Done column; the cards leave when the events arrive. */
/** Continue on a stopped task's card: the task runs again and the board reloads without the Stopped marks. */
async function continueStoppedTask(taskId: string): Promise<void> {
  try {
    await client.continueTask(taskId);
    await loadBoard();
  } catch (error) {
    showNotice(m.board_card_continue_failed({ error: error instanceof ApiError ? error.message : m.shell_runtime_no_answer() }));
  }
}

async function archiveDone(): Promise<ArchiveColumnResult> {
  if (!activeProjectId) return { ok: false };
  try {
    const { archived, kept } = await client.archiveDone(activeProjectId);
    if (!archived.length && kept.length) return { ok: false, reason: messages.removal.archiveAllKept(kept.length) };
    return { ok: true, archived: archived.length, kept: kept.length };
  } catch (error) {
    return { ok: false, reason: error instanceof ApiError ? error.message : m.shell_runtime_no_answer() };
  }
}

function renderPresence(): void {
  const entries = [...working.values()].map(({ agent, cardId }) => ({ agent, cardId, title: mapper?.cards.get(cardId)?.title ?? null }));
  presenceStrip.replaceChildren(...presenceButtons(entries, (cardId) => { if (activeProjectId) void openItem(activeProjectId, cardId); }));
}

// CLI usage limits in the topbar, from the dashboard data: refreshed after agent runs and quota
// reports, and every minute so resets and ended holds show without a run.
const quotaStrip = new QuotaStrip({
  onOpenDashboard: () => { location.hash = '#/dashboard'; },
  onRefresh: async (provider) => {
    await client.refreshProviderQuota(provider);
    await refreshQuota();
  },
  signIns: cliSignIns(client),
  onSignedIn: () => void refreshQuota(),
  onPause: async (provider, paused) => {
    await client.pauseProvider(provider, paused);
    await refreshQuota();
  },
});
presenceStrip.before(quotaStrip.el);
let quotaTimer: ReturnType<typeof setTimeout> | undefined;
async function refreshQuota(): Promise<void> {
  try {
    quotaStrip.update(await client.dashboard());
  } catch {
    // Keep the last figures; the next refresh tries again.
  }
}
function refreshQuotaSoon(): void {
  clearTimeout(quotaTimer);
  quotaTimer = setTimeout(() => void refreshQuota(), 1000);
}
setInterval(() => void refreshQuota(), 60_000);
void refreshQuota();

// Machine load next to the search, every 2 seconds while the page is visible; a click opens System.
const loadChip = new LoadChip({ onOpen: () => { location.hash = '#/system'; } });
search.el.after(loadChip.el);
// Every topbar item is in place now: from here on the least needed give way when the row is full.
keepTopbarFitting(presenceStrip.parentElement!);
installTooltips(document);
let loadInFlight = false;
function refreshLoad(): void {
  if (loadInFlight || document.hidden || !client.token) return;
  loadInFlight = true;
  client.systemLoad()
    .then((load) => loadChip.update(load), () => undefined)
    .finally(() => { loadInFlight = false; });
}
setInterval(refreshLoad, 2000);
refreshLoad();

// ---------------------------------------------------------------- dialogs

function emptyState(title: string, text: string, ...extra: Node[]): HTMLElement {
  return h('div', { class: 'cai-empty-state' }, h('h2', {}, title), h('p', {}, text), ...extra);
}

// ContentTrail's board "Settings" button: the project's guardrail thresholds.
boardSettingsButton.addEventListener('click', () => {
  if (activeProjectId) openBoardSettings({ client, projectId: activeProjectId, onSaved: () => void loadBoard() });
});

// A new work item opens the work item modal on a draft, the same modal as an existing one.
newItemButton.addEventListener('click', () => {
  if (activeProjectId) void panel.openCreate(activeProjectId);
});

// ContentTrail's "Create content" button under the project menu: a new work item from any page,
// opened on the board, or, picked behind its chevron, a new chat in the Agent Hub; without a
// project it registers one first.
async function newTask(): Promise<void> {
  if (!activeProjectId) return openProjectDialog();
  if (page !== 'board') {
    location.hash = '#/board';
    if (!(await showPage('board'))) return;
  }
  void panel.openCreate(activeProjectId);
}
async function newVoice(): Promise<void> {
  if (!activeProjectId) return openProjectDialog();
  hub.freshChat();
  if (location.hash.startsWith('#/hub/')) history.replaceState(null, '', '#/hub');
  if (!(await showPage('hub'))) return;
  if (location.hash !== '#/hub') history.pushState(null, '', '#/hub');
  await hub.openLiveVoice();
}
let voiceActionRevision = 0;
const newAction = initNewAction(
  el<HTMLButtonElement>('sidebar-new-task').closest<HTMLElement>('.cai-cta')!,
  {
    task: () => void newTask(),
    chat: () => {
      if (!activeProjectId) return openProjectDialog();
      hub.freshChat();
      void go('hub');
    },
    voice: () => void newVoice(),
    dashboard: () => void go('dashboard'),
    projects: () => void go('projects'),
  },
  { onOpen: () => void refreshNewVoice() },
);
newAction.setEnabled('voice', false, m.live_poc_connect_required());
async function refreshNewVoice(): Promise<void> {
  const revision = ++voiceActionRevision;
  const available = await isLiveVoiceAvailable(client);
  if (revision === voiceActionRevision) {
    newAction.setEnabled('voice', available, m.live_poc_connect_required());
  }
}
window.addEventListener('focus', () => void refreshNewVoice());
void refreshNewVoice();

// Add a project from anywhere: a new one or a folder that is already there.
function openProjectDialog(): void {
  showProjectDialog(client, (result) => void projectAdded(result));
}

/** The added project is selected; a description written for it waits in the Agent Hub composer, an agreed brief is sent. */
async function projectAdded(result: ProjectAdded): Promise<void> {
  const [nextProjects, nextAgents] = await Promise.all([client.projects(), client.agents()]);
  projects = nextProjects;
  seedButton.hidden = nextAgents.length > 0;
  if (result.conversationId) hub.openConversation(result.conversationId);
  if (result.draft || result.conversationId) {
    page = 'hub';
    if (location.hash !== '#/hub') history.replaceState(null, '', '#/hub');
  }
  await selectProject(result.projectId);
  if (result.draft && result.sendDraft) hub.sendDraft(result.draft, result.draftFiles);
  else if (result.draft) hub.draft(result.draft);
  const project = projects.find((p) => p.id === result.projectId);
  if (result.created && project) void offerProjectTemplates(project.id, project.name);
}

/** A new project that looks like a Laravel app, a mobile app …: its template's skills are offered. */
async function offerProjectTemplates(projectId: string, projectName: string): Promise<void> {
  try {
    const { templates } = await client.projectSkills(projectId);
    const detected = templates.filter((t) => t.detected.length && t.skills.some((s) => s.skillId && !s.on));
    if (!detected.length) return;
    openSkillTemplates({
      client,
      projectId,
      templates: detected,
      lead: m.shell_templates_lead({ project: projectName, kinds: detected.map(templateName).reduce((first, second) => m.shell_list_and({ first, second })) }),
      onInstalled: () => {
        if (page === 'project-skills') void showPage('project-skills');
      },
    });
  } catch {
    // An older runtime has no skills per project.
  }
}

newAgentButton.addEventListener('click', () => openNewAgent(teamRoot, client));

skillTemplatesButton.addEventListener('click', async () => {
  const projectId = activeProjectId;
  if (!projectId) return;
  skillTemplatesButton.disabled = true;
  try {
    const { templates } = await client.projectSkills(projectId);
    openTemplateGallery({ client, projectId, templates, onInstalled: () => void showPage('project-skills') });
  } finally {
    skillTemplatesButton.disabled = false;
  }
});

seedButton.addEventListener('click', async () => {
  await client.seedAgents();
  seedButton.hidden = true;
  if (page === 'team') await renderTeamPage(teamRoot, client);
  else await loadBoard();
});

/** The start screen (assets/splash.css) fades out once the first page is drawn, or why it cannot be. */
function hideSplash(): void {
  const splash = document.getElementById('cai-splash');
  splash?.classList.add('is-done');
  setTimeout(() => splash?.remove(), 400);
}

void boot().catch((error: unknown) => {
  boardRoot.replaceChildren(emptyState(m.shell_runtime_unreachable_title(), error instanceof Error ? error.message : String(error)));
}).finally(hideSplash);
