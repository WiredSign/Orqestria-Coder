/**
 * The Git page's bottom panel (ai-dev-spec/GIT-VIEW-DESIGN.md "Bottom panel"). Left, the
 * development card, written for people who do not read git: what was built, from which chat, by
 * which agents with which CLI and model, how many tokens it took, and the Knowledge Base documents
 * it wrote and built on. Right, for programmers: the changed files and the diff of the chosen one
 * (gitFiles.ts); for uncommitted changes, the commit form (gitCommitForm.ts). A row's hover card
 * (gitHoverCard.ts) shows a short form of its card, made here.
 *
 * Figures are only what the CLIs reported: a run without a report is counted ("2 of 3 runs
 * reported"), a figure no run reported is n/a, nothing is filled in, and a cost shows only where
 * one was reported, saying how many of the runs reported one.
 */
import { getLocale, m } from '@orqestria/i18n';
import {
  ApiError, type GitAgentHead, type GitCommitAttribution, type GitCommitDetail, type GitDevelopmentBase, type GitDevelopmentCard,
  type GitDevelopmentSummary, type GitDocRef, type GitExecutionSummary, type GitFileChange, type GitFilePatch, type GitGraphPage,
  type GitLogCommit, type GitTokenTotals, type GitWorkingChanges, type OrqestriaClient, type PreviewShot,
} from '../src/client/api';
import { h, icon } from '../src/dom';
import { boardMessages } from '../src/i18n';
import { renderAvatar } from '../src/render/card';
import { attachmentImage, errorText, showLightbox } from './attachments';
import { formatTokens, timeAgo } from './dashboard';
import { renderCommitForm, taskEnded, type CommitFormControls } from './gitCommitForm';
import { renderFilesAndDiff } from './gitFiles';
import { developmentColor, type GitRow } from './gitRows';
import { PROVIDER_LABEL } from './modelPicker';

// ---------------------------------------------------------------- wording and lookups the page shares

let boardStates: Record<string, string> | null = null;

/** A work item's board state in the reader's language; read once, as a language change reloads the page. */
export function stateLabel(state: string | null): string | null {
  if (state === null) return null;
  boardStates ??= boardMessages().states;
  return Object.hasOwn(boardStates, state) ? boardStates[state] ?? state : state.replace(/_/g, ' ');
}

/** "Epic › Subtask" for a subtask, else its title. */
export const developmentTitle = (development: { title: string; parentTitle: string | null }): string =>
  development.parentTitle ? `${development.parentTitle} › ${development.title}` : development.title;

/** The page's development of a work item; trailers are free text, so own keys only. */
export const developmentOf = (graph: GitGraphPage, workItemId: string): GitDevelopmentSummary | null =>
  Object.hasOwn(graph.developments, workItemId) ? graph.developments[workItemId] ?? null : null;

// ---------------------------------------------------------------- figures

/** Token figures as reported; undefined where nothing was reported. */
interface Figures {
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  cacheReadTokens?: number | undefined;
  cacheWriteTokens?: number | undefined;
}

/** The figures of totals, a figure no run reported left out. */
const totalFigures = (totals: GitTokenTotals): Figures => ({
  inputTokens: totals.inputReported ? totals.inputTokens : undefined,
  outputTokens: totals.outputReported ? totals.outputTokens : undefined,
  cacheReadTokens: totals.cacheReadReported ? totals.cacheReadTokens : undefined,
  cacheWriteTokens: totals.cacheWriteReported ? totals.cacheWriteTokens : undefined,
});

const figure = (value: number | undefined) => (value === undefined ? m.git_not_available() : formatTokens(value));

/** "1.2k in · 200 out · 5.0k cache read · n/a cache write". */
const breakdown = (figures: Figures) => m.git_tokens_breakdown({
  input: figure(figures.inputTokens),
  output: figure(figures.outputTokens),
  cacheRead: figure(figures.cacheReadTokens),
  cacheWrite: figure(figures.cacheWriteTokens),
});

/** Input + output as reported, the Tokens column's (and the dashboard's) figure; n/a when none was reported. */
function inOut(figures: Figures): string {
  if (figures.inputTokens === undefined && figures.outputTokens === undefined) return m.git_not_available();
  return formatTokens((figures.inputTokens ?? 0) + (figures.outputTokens ?? 0));
}

const tokenFigure = (totals: GitTokenTotals | null) => (totals && totals.reported > 0 ? inOut(totalFigures(totals)) : m.git_not_available());

/** "2 of 3 runs reported" when a run reported nothing; null when every run did. */
const reportedNote = (totals: GitTokenTotals) =>
  (totals.reported < totals.runs ? m.git_tokens_runs_reported({ reported: totals.reported, count: totals.runs }) : null);

/** The figure, with "2 of 3 runs reported" when a run reported nothing. */
function totalText(totals: GitTokenTotals | null): string {
  const note = totals ? reportedNote(totals) : null;
  return note ? `${tokenFigure(totals)} · ${note}` : tokenFigure(totals);
}

/** A reported cost in US dollars; amounts under a dollar keep up to four decimals. */
const money = (usd: number) =>
  new Intl.NumberFormat(getLocale(), { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: usd < 1 ? 4 : 2 }).format(usd);

/**
 * The cost the runs reported, with "1 of 3 runs reported a cost" when not all did (Codex reports
 * none, so its runs add nothing); null when no run reported one.
 */
function costText(totals: GitTokenTotals): string | null {
  if (totals.costReported === 0) return null;
  const cost = money(totals.costUsd);
  return totals.costReported < totals.runs ? `${cost} · ${m.git_tokens_cost_reported({ reported: totals.costReported, count: totals.runs })}` : cost;
}

const costLine = (totals: GitTokenTotals | null) => {
  const cost = totals ? costText(totals) : null;
  return cost ? h('p', { class: 'git-card__cost' }, m.git_card_cost({ cost })) : null;
};

const roleLabel = (role: 'lead' | 'reviewer') => (role === 'lead' ? m.board_lead() : m.board_reviewer());
const cliLabel = (provider: string) => (Object.hasOwn(PROVIDER_LABEL, provider) ? PROVIDER_LABEL[provider as keyof typeof PROVIDER_LABEL] : provider);

// ---------------------------------------------------------------- the development card

export interface CardDeps {
  client?: OrqestriaClient;
  openWorkItem: (workItemId: string) => void;
  openConversation: (conversationId: string) => void;
  openDocument: (documentId: string) => void;
  /** Opens an agent's profile (the AI team page's editor). */
  openAgent: (agentId: string) => void;
}

/**
 * The commit a card is opened on: what its attempt ran, the documents it wrote or was built on, and
 * for a merge whether it brought in a dependency rather than integrating the development.
 */
export type CardFocus = GitCommitAttribution & { knowledge?: GitCommitDetail['knowledge']; dependency?: boolean };

/** A label and its value in a card's description list; `className` names the pair. */
function fact(label: string, value: string | Node, className: string | null = null): HTMLElement {
  return h('div', { class: className }, h('dt', {}, label), h('dd', {}, value));
}

/** The plain-language summary: the description's first paragraph. */
const firstParagraph = (description: string) => description.trim().split(/\n\s*\n/)[0]?.trim() ?? '';

interface AgentLine {
  agent: GitAgentHead;
  role: 'lead' | 'reviewer';
  provider: string;
  model: string | null;
}

/**
 * One agent's line: who, as what, on which CLI and model, and the tokens as reported with what
 * qualifies them. Its name (and its head, for the pointer) opens the agent's profile.
 */
function agentItem(line: AgentLine, usage: { figure: string; details: Array<string | null> }, inCommit: boolean, deps: CardDeps): HTMLElement {
  const { agent } = line;
  const avatar = renderAvatar(agent, agent.name, 'git-card__head-link');
  const name = h('button', { type: 'button', class: 'git-card__name git-card__agent-link', title: m.git_card_open_agent({ name: agent.name }) }, agent.name);
  for (const el of [avatar, name]) el.addEventListener('click', () => deps.openAgent(agent.id));
  return h('li', { class: `git-card__agent${inCommit ? ' is-focus' : ''}` },
    avatar,
    h('div', { class: 'git-card__who' },
      name,
      inCommit ? h('span', { class: 'git-card__badge' }, m.git_card_in_commit()) : null,
      h('span', { class: 'git-card__muted' }, [roleLabel(line.role), cliLabel(line.provider), line.model ?? m.dashboard_panel_default_model()].join(' · '))),
    h('div', { class: 'git-card__usage' },
      h('span', { class: 'git-card__figure' }, usage.figure),
      ...usage.details.map((detail) => (detail ? h('span', { class: 'git-card__breakdown' }, detail) : null))));
}

const sameLine = (a: AgentLine, b: AgentLine) => a.agent.id === b.agent.id && a.role === b.role && a.provider === b.provider && a.model === b.model;

/** One execution: what its CLI reported, a figure it did not report n/a. */
function executionItem(execution: GitExecutionSummary, deps: CardDeps): HTMLElement {
  const usage = execution.usage;
  if (!usage) return agentItem(execution, { figure: m.git_not_available(), details: [] }, false, deps);
  return agentItem(execution, {
    figure: inOut(usage),
    details: [breakdown(usage), usage.costUsd === undefined ? null : money(usage.costUsd)],
  }, false, deps);
}

/** "This commit": the executions of the attempt that made it, or who made it when no agent did. */
function commitSection(focus: CardFocus, deps: CardDeps): HTMLElement {
  const section = h('section', { class: 'git-card__commit' }, h('h3', { class: 'git-card__heading' }, m.git_card_this_commit()));
  const noTokens = () => h('dl', { class: 'git-card__facts' }, fact(m.git_card_tokens(), m.git_not_available()));
  switch (focus.kind) {
    case 'checkpoint': {
      const cost = costLine(focus.tokens);
      section.append(
        h('ul', { class: 'git-card__agents' }, ...focus.executions.map((execution) => executionItem(execution, deps))),
        h('dl', { class: 'git-card__facts' }, fact(m.git_card_total(), totalText(focus.tokens))));
      if (cost) section.append(cost);
      break;
    }
    case 'merge':
      section.append(h('p', {}, focus.dependency ? m.git_card_merged_by() : m.git_card_integrated_by()));
      break;
    case 'manual':
      section.append(h('p', {}, m.git_card_by_person()), noTokens());
      break;
    case 'foreign':
      section.append(h('p', {}, m.git_card_foreign()), noTokens());
      break;
  }
  return section;
}

function documentItem(doc: GitDocRef, inCommit: boolean, deps: CardDeps): HTMLElement {
  const open = h('button', { type: 'button', class: 'git-card__link' }, icon('bx-file'), doc.title);
  open.addEventListener('click', () => deps.openDocument(doc.documentId));
  return h('li', { class: inCommit ? 'is-focus' : null },
    open,
    doc.version !== null ? h('span', { class: 'git-card__muted' }, m.git_card_doc_version({ version: doc.version })) : null,
    doc.stale ? h('span', { class: 'git-card__stale' }, m.git_card_doc_stale()) : null,
    inCommit ? h('span', { class: 'git-card__badge' }, m.git_card_in_commit()) : null);
}

const MAX_SHOT_THUMBS = 3;

function shotImage(client: OrqestriaClient | undefined, shot: PreviewShot, className: string): HTMLImageElement {
  if (client?.attachmentUrl) return attachmentImage(client, shot.attachment, className);
  return h('img', { class: className, alt: shot.attachment.name, src: shot.url, loading: 'lazy', decoding: 'async' });
}

function openShotModal(client: OrqestriaClient | undefined, shot: PreviewShot, shots: readonly PreviewShot[]): void {
  const urls = new Map(shots.map((item) => [item.attachment.id, item.url]));
  const effective = client?.attachmentUrl
    ? client
    : ({ attachmentUrl: async (id: string) => urls.get(id) ?? shot.url } as unknown as OrqestriaClient);
  showLightbox(effective, shot.attachment, shots.map((item) => item.attachment));
}

function screenshotsSection(shots: PreviewShot[] | undefined, deps: CardDeps): HTMLElement | null {
  if (!shots?.length) return null;
  const makeThumb = (shot: PreviewShot) => {
    const size = shot.viewport === 'mobile' ? m.task_shots_phone_inline() : m.task_shots_desktop_inline();
    const btn = h('button', {
      type: 'button',
      class: 'git-card__shot',
      title: shot.title,
      'aria-label': m.task_shots_show({ title: shot.title, size }),
    }, shotImage(deps.client, shot, 'git-card__shot-img'));
    btn.addEventListener('click', () => openShotModal(deps.client, shot, shots));
    return btn;
  };
  const shown = shots.slice(0, MAX_SHOT_THUMBS).map(makeThumb);
  const rest = shots.slice(MAX_SHOT_THUMBS);
  const list = h('div', { class: 'git-card__shot-list' }, ...shown);
  if (rest.length > 0) {
    const more = h('button', {
      type: 'button',
      class: 'git-card__shot git-card__shot--more',
      title: rest.map((shot) => shot.title).join(', '),
    }, `+${rest.length}`);
    more.addEventListener('click', () => {
      more.replaceWith(...rest.map(makeThumb));
      openShotModal(deps.client, rest[0]!, shots);
    });
    list.append(more);
  }
  return h('section', { class: 'git-card__shots' },
    h('h3', { class: 'git-card__heading' }, m.system_screenshots()),
    list);
}

/** "Wrote or updated" and "Built on"; the documents of the commit in focus are marked. */
function documentsSection(knowledge: GitDevelopmentCard['knowledge'], focus: CardFocus['knowledge'] | null, deps: CardDeps): HTMLElement {
  const section = h('section', { class: 'git-card__docs' }, h('h3', { class: 'git-card__heading' }, m.git_card_knowledge()));
  const group = (label: string, docs: GitDocRef[], marked: GitDocRef[]) => {
    if (!docs.length) return;
    const ids = new Set(marked.map((doc) => doc.documentId));
    section.append(h('h4', { class: 'git-card__subheading' }, label), h('ul', { class: 'git-card__doc-list' }, ...docs.map((doc) => documentItem(doc, ids.has(doc.documentId), deps))));
  };
  group(m.git_card_wrote(), knowledge.wrote, focus?.wrote ?? []);
  group(m.git_card_built_on(), knowledge.builtOn, focus?.builtOn ?? []);
  if (!knowledge.wrote.length && !knowledge.builtOn.length) section.append(h('p', { class: 'git-card__muted' }, m.git_card_no_documents()));
  return section;
}

/**
 * A development's card. With `focus`, the card is opened on one of its commits: that commit's
 * executions and tokens show under "This commit", and its agents and documents are marked.
 */
export function renderDevelopmentCard(card: GitDevelopmentCard, focus: CardFocus | null, deps: CardDeps): HTMLElement {
  const state = stateLabel(card.state);
  const article = h('article', { class: 'git-card', style: `--git-color: ${developmentColor(card.workItemId)}` },
    h('header', { class: 'git-card__head' },
      h('h2', { class: 'git-card__title' }, developmentTitle(card)),
      state ? h('span', { class: 'git-card__state' }, state) : null,
      card.live ? h('span', { class: 'git-card__state' }, m.git_live()) : null));
  if (!card.known) {
    article.append(
      h('p', { class: 'git-card__note' }, m.git_card_foreign()),
      h('dl', { class: 'git-card__facts' }, fact(m.git_card_agents(), m.git_not_available()), fact(m.git_card_total(), m.git_not_available(), 'git-card__total')));
    return article;
  }

  const summary = firstParagraph(card.description);
  if (summary) article.append(h('p', { class: 'git-card__summary' }, summary));
  if (card.chat) {
    const { conversationId, title } = card.chat;
    const chat = h('button', { type: 'button', class: 'git-card__link', title: m.git_card_open_chat() }, title);
    chat.addEventListener('click', () => deps.openConversation(conversationId));
    article.append(h('p', { class: 'git-card__chat' }, icon('bx-message-rounded-dots'), chat));
  }
  if (focus) article.append(commitSection(focus, deps));

  const inCommit = focus?.kind === 'checkpoint' ? focus.executions : [];
  const chatTokens = card.chatTokens
    ? fact(card.chatShared ? m.git_card_chat_tokens_shared() : m.git_card_chat_tokens(),
      h('span', {}, totalText(card.chatTokens), card.chatShared ? ' ' : null, card.chatShared ? h('span', { class: 'git-card__hint' }, m.git_card_chat_shared_hint()) : null),
      'git-card__chat-tokens')
    : null;
  article.append(
    h('section', { class: 'git-card__people' },
      h('h3', { class: 'git-card__heading' }, m.git_card_agents()),
      card.byAgent.length
        ? h('ul', { class: 'git-card__agents' }, ...card.byAgent.map((entry) => agentItem(entry, {
          figure: tokenFigure(entry.tokens),
          details: [
            reportedNote(entry.tokens),
            entry.tokens.reported > 0 ? breakdown(totalFigures(entry.tokens)) : null,
            costText(entry.tokens),
          ],
        }, inCommit.some((execution) => sameLine(execution, entry)), deps)))
        : h('p', { class: 'git-card__muted' }, m.git_card_no_agents())),
    h('dl', { class: 'git-card__facts git-card__totals' }, fact(m.git_card_total(), totalText(card.tokens), 'git-card__total'), chatTokens));
  const cost = costLine(card.tokens);
  if (cost) article.append(cost);
  const openTask = h('button', { type: 'button', class: 'cai-button cai-button--small' }, icon('bx-task'), m.git_card_open_task());
  openTask.addEventListener('click', () => deps.openWorkItem(card.workItemId));
  article.append(h('p', { class: 'git-card__muted git-card__cache-note' }, m.git_card_cache_note()));
  const shots = screenshotsSection(card.screenshots, deps);
  if (shots) article.append(shots);
  article.append(
    documentsSection(card.knowledge, focus?.knowledge ?? null, deps),
    h('div', { class: 'git-card__actions' }, openTask));
  return article;
}

/**
 * Who made a person's commit. One from the Git page names the person as its actor (and, in a task
 * worktree, its work item); any other was made outside Orqestria.
 */
const manualNote = (commit: GitLogCommit) => (commit.actor !== null || commit.workItemId !== null ? m.git_card_by_person() : m.git_card_made_outside());

/** A person's commit: author, co-authors, date and message, and who made it. */
export function renderManualCommitCard(commit: GitLogCommit): HTMLElement {
  return h('article', { class: 'git-card git-card--manual' },
    h('header', { class: 'git-card__head' }, h('h2', { class: 'git-card__title' }, commit.subject)),
    h('p', { class: 'git-card__note' }, manualNote(commit)),
    h('dl', { class: 'git-card__facts' },
      fact(m.git_card_author(), commit.author),
      commit.coAuthors.length ? fact(m.git_card_co_authors(), commit.coAuthors.join(', ')) : null,
      fact(m.git_card_date(), h('time', { datetime: commit.date, 'data-time': '' }, new Date(commit.date).toLocaleString(getLocale()))),
      fact(m.git_card_tokens(), m.git_not_available()),
      fact(m.git_card_commit(), h('code', { 'data-volatile': '', title: commit.sha }, commit.sha.slice(0, 7)))));
}

const NO_TOKENS: GitTokenTotals = {
  inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, runs: 0, reported: 0,
  inputReported: 0, outputReported: 0, cacheReadReported: 0, cacheWriteReported: 0, costReported: 0,
};

/** The card of a development made in another Orqestria: only what its commits say. */
function foreignCard(development: Pick<GitDevelopmentBase, 'workItemId' | 'title' | 'parentTitle'>): GitDevelopmentCard {
  return {
    workItemId: development.workItemId, known: false, title: development.title, parentTitle: development.parentTitle, type: null, state: null,
    agents: [], tokens: NO_TOKENS, chatConversationId: null,
    description: '', chat: null, byAgent: [], chatTokens: null, chatShared: false, knowledge: { wrote: [], builtOn: [] },
  };
}

// ---------------------------------------------------------------- a development's commits

/** A development's loaded commits; choosing one selects its row. */
function commitList(commits: GitLogCommit[], select: (sha: string) => void): HTMLElement {
  return h('section', { class: 'git-panel__commits' },
    h('h3', { class: 'git-card__heading' }, m.git_development_commits()),
    h('ul', { class: 'git-commit-list' }, ...commits.map((commit) => {
      const button = h('button', { type: 'button', class: 'git-commit-link' },
        h('code', { 'data-volatile': '' }, commit.sha.slice(0, 7)),
        h('span', { class: 'git-commit-link__subject' }, commit.subject),
        timeAgo(commit.date));
      button.addEventListener('click', () => select(commit.sha));
      return h('li', {}, button);
    })));
}

// ---------------------------------------------------------------- hover card content

const hoverLine = (text: string) => h('div', { class: 'git-hover__line' }, text);

function hoverShots(shots: PreviewShot[] | undefined, client?: OrqestriaClient): HTMLElement | null {
  if (!shots?.length) return null;
  const makeThumb = (shot: PreviewShot) => {
    const size = shot.viewport === 'mobile' ? m.task_shots_phone_inline() : m.task_shots_desktop_inline();
    const btn = h('button', {
      type: 'button',
      class: 'git-hover__shot',
      title: shot.title,
      'aria-label': m.task_shots_show({ title: shot.title, size }),
    }, shotImage(client, shot, 'git-hover__shot-img'));
    btn.addEventListener('click', () => openShotModal(client, shot, shots));
    return btn;
  };
  const shown = shots.slice(0, MAX_SHOT_THUMBS).map(makeThumb);
  const rest = shots.slice(MAX_SHOT_THUMBS);
  if (rest.length > 0) {
    const more = h('button', {
      type: 'button',
      class: 'git-hover__shot git-hover__shot--more',
      title: rest.map((shot) => shot.title).join(', '),
    }, `+${rest.length}`);
    more.addEventListener('click', () => openShotModal(client, rest[0]!, shots));
    shown.push(more);
  }
  return h('div', { class: 'git-hover__shots' }, ...shown);
}

/** The short form of a development's card; with `focus`, of the card opened on that commit. */
function shortCard(card: GitDevelopmentCard, focus: CardFocus | null, client?: OrqestriaClient): HTMLElement {
  const state = stateLabel(card.state);
  const title = h('div', { class: 'git-hover__title', style: `--git-color: ${developmentColor(card.workItemId)}` },
    h('strong', {}, developmentTitle(card)), state ? h('span', { class: 'git-hover__state' }, state) : null,
    card.live ? h('span', { class: 'git-hover__state' }, m.git_live()) : null);
  const noTokens = m.git_hover_tokens({ tokens: m.git_not_available() });
  if (!card.known) {
    return h('div', { class: 'git-hover__body' }, title, hoverLine(m.git_card_foreign()), hoverLine(m.git_hover_agents({ names: m.git_not_available() })), hoverLine(noTokens));
  }
  const knowledge = focus?.knowledge ?? card.knowledge;
  const docs = new Set([...knowledge.wrote, ...knowledge.builtOn].map((doc) => doc.documentId)).size;
  const lines: string[] = [];
  switch (focus?.kind) {
    case undefined:
      lines.push(card.agents.length ? m.git_hover_agents({ names: card.agents.map((agent) => agent.name).join(', ') }) : m.git_card_no_agents(), m.git_hover_tokens({ tokens: totalText(card.tokens) }));
      break;
    case 'checkpoint':
      lines.push(m.git_hover_agents({ names: focus.executions.map((e) => `${e.agent.name} (${roleLabel(e.role)})`).join(', ') }), m.git_hover_tokens({ tokens: totalText(focus.tokens) }));
      break;
    case 'merge':
      lines.push(focus.dependency ? m.git_card_merged_by() : m.git_card_integrated_by());
      break;
    case 'manual':
      lines.push(m.git_card_by_person(), noTokens);
      break;
    case 'foreign':
      lines.push(m.git_card_foreign(), noTokens);
      break;
  }
  if (card.chat) lines.push(m.git_hover_chat({ title: card.chat.title }));
  lines.push(m.git_hover_documents({ count: docs }));
  return h('div', { class: 'git-hover__body' }, title, ...lines.map(hoverLine), hoverShots(card.screenshots, client));
}

function shortManual(commit: GitLogCommit): HTMLElement {
  return h('div', { class: 'git-hover__body' },
    h('div', { class: 'git-hover__title' }, h('strong', {}, commit.subject)),
    hoverLine(manualNote(commit)),
    hoverLine(m.git_hover_author({ names: [commit.author, ...commit.coAuthors].join(', ') })),
    hoverLine(m.git_hover_tokens({ tokens: m.git_not_available() })));
}

// ---------------------------------------------------------------- the panel

export interface GitPanelDeps extends CardDeps {
  client: OrqestriaClient;
  /** Selects a commit's row, opening the development it is folded into. */
  selectCommit: (sha: string) => void;
  /** A person committed from the commit form: the page reads everything again and selects `sha`. */
  onCommitted: (sha: string) => void;
  /** Reads the uncommitted changes again now, not at the next status read. */
  rereadChanges: () => void;
}

/** What the panel reads of the page. */
export interface PanelContext {
  projectId: string;
  graph: GitGraphPage;
}

/** Answers kept for the panel and the hover cards; the page asks again once this many piled up. */
const MAX_CACHED = 200;

/** What the page knows of a row; when it changes (a checkpoint, another file), the row is read again. */
function signature(row: GitRow, graph: GitGraphPage): string {
  if (row.kind === 'wip') return JSON.stringify(row.changes);
  if (row.kind === 'development') return JSON.stringify([row.development, row.commits.map((commit) => commit.sha)]);
  const development = row.commit.workItemId === null ? null : developmentOf(graph, row.commit.workItemId);
  return JSON.stringify([graph.attribution[row.commit.sha] ?? null, development]);
}

/**
 * The development a commit belongs to: its card; for a merge or a commit of a work item this
 * Orqestria does not know, what the page knows of it, else its subject. A person's commit without
 * a development of this Orqestria has none.
 */
function commitDevelopment(detail: GitCommitDetail, graph: GitGraphPage): GitDevelopmentCard | null {
  if (detail.development) return detail.development;
  const { commit, attribution } = detail;
  if (commit.workItemId === null || attribution.kind === 'manual') return null;
  return foreignCard(developmentOf(graph, commit.workItemId) ?? { workItemId: commit.workItemId, title: commit.subject, parentTitle: null });
}

/** A dependency merge's subject, as worktrees.ts writes it. */
const DEPENDENCY_MERGE = 'Bring in dependency'; // i18n-ignore: commit subject written by the server

const commitFocus = (detail: GitCommitDetail): CardFocus =>
  ({ ...detail.attribution, knowledge: detail.knowledge, dependency: detail.commit.subject.startsWith(DEPENDENCY_MERGE) });

/**
 * Left, a commit's cards. A person's commit has its own card, which says who made it and that it
 * has no tokens; the card of its development (a commit in a task worktree) then says it no more.
 */
function commitCards(detail: GitCommitDetail, graph: GitGraphPage, deps: CardDeps): Array<HTMLElement | null> {
  const development = commitDevelopment(detail, graph);
  const manual = detail.attribution.kind === 'manual';
  return [
    manual ? renderManualCommitCard(detail.commit) : null,
    development ? renderDevelopmentCard(development, manual ? null : commitFocus(detail), deps) : null,
  ];
}

/**
 * What a development's uncommitted row says on the left over its card: that nobody works on them
 * any more. What is happening with them (an agent at work) the commit form says, as the reason it
 * is read-only.
 */
function changesNote(changes: GitWorkingChanges): HTMLElement | null {
  if (changes.forgotten) return h('p', { class: 'git-card__note git-card__note--warning' }, icon('bx-error'), taskEnded(changes) ? m.git_leftover_hint() : m.git_forgotten_hint());
  return null;
}

/** "Project folder · main · 2 files": the project folder's changes have no card, only this line. */
const checkoutLine = (changes: GitWorkingChanges) => m.git_wip_checkout_heading({ branch: changes.branch ?? m.git_detached(), count: changes.files.length });

interface Content {
  /** The left side; null for the whole width to the right side (the project folder's changes), under `heading`. */
  card: Array<HTMLElement | null> | null;
  side: HTMLElement;
  heading?: string;
  /** Reads the chosen file's diff again (uncommitted changes only). */
  reread?: () => void;
}

/** The commit form of an uncommitted row, with what the panel does with it. */
interface MountedForm {
  row: string;
  el: HTMLElement;
  controls: CommitFormControls;
}

/**
 * The bottom panel. `show` draws the selected row's details, and leaves them as they are (the
 * chosen file, the scroll) while the page knows nothing new of that row. An uncommitted row's
 * commit form is made once while the row stays selected; a newer status read updates it in place.
 */
export class GitPanel {
  private readonly el: HTMLElement;
  private readonly d: GitPanelDeps;
  /** The row shown, with what the page knew of it then. */
  private shown: string | null = null;
  private shownRow: string | null = null;
  /** The file chosen in the row shown: drawing the same row again shows it again. */
  private chosen: string | null = null;
  /** Numbers the drawings, so an answer for a row no longer selected is dropped. */
  private turn = 0;
  private reread: (() => void) | null = null;
  private form: MountedForm | null = null;
  /** The toolbar's Commit was pressed before the form showed: its message box takes the focus once it does. */
  private focusWanted = false;
  private readonly cache = new Map<string, Promise<unknown>>();

  constructor(el: HTMLElement, deps: GitPanelDeps) {
    this.el = el;
    this.d = deps;
  }

  /** Forgets every answer: another project shows. */
  reset(): void {
    this.cache.clear();
    this.show(null, null);
  }

  show(row: GitRow | null, context: PanelContext | null): void {
    const key = row && context ? `${context.projectId}\n${row.id}\n${signature(row, context.graph)}` : null;
    if (key === this.shown) return;
    const again = row !== null && row.id === this.shownRow;
    const turn = this.take(key, row?.id ?? null);
    if (!row || !context) {
      this.el.replaceChildren();
      this.el.classList.remove('git-panel--wide');
      this.el.removeAttribute('aria-busy');
      return;
    }
    // Not around a commit form updated in place: a screen reader would hold back what its live
    // regions say (a lock, new files) while the panel is busy.
    if (!(again && row.kind === 'wip')) this.el.setAttribute('aria-busy', 'true');
    // Another row: its details replace the last row's at once. The same row keeps them until the new answer.
    if (!again) this.el.replaceChildren(h('p', { class: 'git-panel__loading' }, m.common_loading()));
    this.content(row, context).then(({ card, side, heading, reread }) => {
      if (turn !== this.turn) return;
      this.place(card, side, heading ?? null);
      this.reread = reread ?? null;
      if (this.focusWanted && this.form?.el === side) {
        this.focusWanted = false;
        this.form.controls.focusMessage();
      }
    }, (error: unknown) => {
      if (turn !== this.turn) return;
      this.el.classList.remove('git-panel--wide');
      this.el.replaceChildren(h('p', { class: 'git-panel__error', role: 'alert' }, m.git_panel_failed({ message: errorText(error) })));
      // No form showed for the Commit pressed meanwhile: a later drawing must not take the focus for it.
      this.focusWanted = false;
    }).finally(() => {
      if (turn === this.turn) this.el.removeAttribute('aria-busy');
    });
  }

  /**
   * A line in place of a row's details, saying why nothing is selected (a link to what the page does
   * not show). The same notice again changes nothing, so a screen reader announces it once.
   */
  notice(text: string): void {
    const key = `notice\n${text}`;
    if (key === this.shown) return;
    this.take(key, null);
    this.el.removeAttribute('aria-busy');
    this.el.classList.remove('git-panel--wide');
    this.el.replaceChildren(h('p', { class: 'git-panel__notice', role: 'status' }, text));
  }

  /**
   * What the panel shows from now on (`key`, the row's id when it shows a row): what was chosen in
   * another row goes, and an answer still on its way for what showed before is dropped.
   */
  private take(key: string | null, rowId: string | null): number {
    if (rowId === null || rowId !== this.shownRow) {
      this.chosen = null;
      this.form = null;
      this.focusWanted = false;
    }
    this.shown = key;
    this.shownRow = rowId;
    this.reread = null;
    return ++this.turn;
  }

  /**
   * Reads the chosen uncommitted file's diff again, after every read of the status: an agent that
   * edits a file it changed already leaves the status as it was.
   */
  rereadDiff(): void {
    this.reread?.();
  }

  /** Moves the focus to the commit form's message box (the toolbar's Commit button), at once or once it shows. */
  focusCommitMessage(): void {
    if (this.form && this.el.contains(this.form.el)) this.form.controls.focusMessage();
    else this.focusWanted = true;
  }

  /**
   * Puts a row's details in: the card on the left and the side on the right, or with no card the
   * side over the whole width under `heading`. A side that shows already (the commit form, updated
   * in place) stays where it is: taking it out, even for a moment, would take the focus and the
   * cursor from it.
   */
  private place(card: Array<HTMLElement | null> | null, side: HTMLElement, heading: string | null): void {
    this.el.classList.toggle('git-panel--wide', card === null);
    const cardEl = card === null ? null : h('div', { class: 'git-panel__card' }, ...card);
    const headingEl = heading === null ? null : h('h2', { class: 'git-panel__heading' }, heading);
    const shown = side.parentElement?.parentElement === this.el ? side.parentElement : null;
    if (!shown) {
      this.el.replaceChildren(...(cardEl ? [cardEl] : []), h('div', { class: 'git-panel__side' }, headingEl, side));
      return;
    }
    for (const child of [...shown.children]) if (child.classList.contains('git-panel__heading')) child.remove();
    if (headingEl) shown.prepend(headingEl);
    const shownCard = shown.previousElementSibling;
    if (cardEl && shownCard) shownCard.replaceWith(cardEl);
    else if (cardEl) shown.before(cardEl);
    else shownCard?.remove();
  }

  /** The short form of a row's card, for its hover card. */
  async hoverCard(row: GitRow, context: PanelContext): Promise<HTMLElement> {
    const key = signature(row, context.graph);
    if (row.kind === 'development') return shortCard(await this.card(context, row.development.workItemId, key), null, this.d.client);
    if (row.kind === 'wip') {
      const { workItemId } = row.changes;
      if (workItemId === null) return h('div', { class: 'git-hover__body' }, hoverLine(checkoutLine(row.changes)));
      return shortCard(await this.card(context, workItemId, key), null, this.d.client);
    }
    const detail = await this.commit(context, row.commit.sha, key);
    const development = commitDevelopment(detail, context.graph);
    return development ? shortCard(development, commitFocus(detail), this.d.client) : shortManual(detail.commit);
  }

  private cached<T>(key: string, load: () => Promise<T>): Promise<T> {
    const kept = this.cache.get(key) as Promise<T> | undefined;
    if (kept) return kept;
    if (this.cache.size >= MAX_CACHED) this.cache.clear();
    const answer = load();
    this.cache.set(key, answer);
    // A failed answer is asked for again next time.
    answer.catch(() => {
      if (this.cache.get(key) === answer) this.cache.delete(key);
    });
    return answer;
  }

  private shots(workItemId: string): Promise<PreviewShot[]> {
    const load = (this.d.client as { previews?: (id: string) => Promise<Array<{ shots: PreviewShot[] }>> }).previews;
    if (typeof load !== 'function') return Promise.resolve([]);
    return this.cached(`shots\n${workItemId}`, () => load.call(this.d.client, workItemId).then((previews) => previews[0]?.shots ?? []).catch(() => []));
  }

  private commit(context: PanelContext, sha: string, key: string): Promise<GitCommitDetail> {
    return this.cached(`commit\n${context.projectId}\n${sha}\n${key}`, async () => {
      const detail = await this.d.client.gitCommit(context.projectId, sha);
      if (!detail.development || detail.development.screenshots) return detail;
      const screenshots = await this.shots(detail.development.workItemId);
      return screenshots.length ? { ...detail, development: { ...detail.development, screenshots } } : detail;
    });
  }

  /** A development's card: read from the server, or made from the page for one of another Orqestria. */
  private card(context: PanelContext, workItemId: string, key: string): Promise<GitDevelopmentCard> {
    const summary = developmentOf(context.graph, workItemId);
    if (summary && !summary.known) return Promise.resolve(foreignCard(summary));
    return this.cached(`card\n${context.projectId}\n${workItemId}\n${key}`, async () => {
      const [card, screenshots] = await Promise.all([
        this.d.client.gitDevelopment(context.projectId, workItemId),
        this.shots(workItemId),
      ]);
      return card.screenshots || !screenshots.length ? card : { ...card, screenshots };
    });
  }

  /** The commit form of an uncommitted row: made when the row is selected, then brought up to date by every status read. */
  private commitForm(row: string, changes: GitWorkingChanges, projectId: string): MountedForm {
    if (this.form?.row === row) {
      this.form.controls.update(changes);
      return this.form;
    }
    const { scope } = changes;
    let controls!: CommitFormControls;
    const el = renderCommitForm(changes, {
      loadDiff: (path) => this.d.client.gitChangesDiff(projectId, scope, path),
      commit: async (request) => {
        try {
          return await this.d.client.gitCommitFiles(projectId, { scope, ...request });
        } catch (error) {
          // Refused for something that changed here (a run started, the files moved on): the form
          // shows what is there now at once, not at the next status read.
          if (error instanceof ApiError && error.code === 'conflict') this.d.rereadChanges();
          throw error;
        }
      },
      onCommitted: (sha) => this.d.onCommitted(sha),
      discard: (seen) => this.d.client.request('POST', `/api/projects/${encodeURIComponent(projectId)}/git/discard`, { scope, seen }),
      onDiscarded: () => this.d.rereadChanges(),
      onControls: (given) => { controls = given; },
    });
    this.form = { row, el, controls };
    return this.form;
  }

  private async content(row: GitRow, context: PanelContext): Promise<Content> {
    const { projectId, graph } = context;
    const key = signature(row, graph);
    const files = (list: GitFileChange[], loadDiff: (path: string) => Promise<GitFilePatch>) =>
      renderFilesAndDiff(list, loadDiff, { chosen: this.chosen, onChoose: (path) => { this.chosen = path; } });

    if (row.kind === 'commit') {
      const detail = await this.commit(context, row.commit.sha, key);
      const { sha } = detail.commit;
      return { card: commitCards(detail, graph, this.d), side: files(detail.files, (path) => this.d.client.gitCommitDiff(projectId, sha, path)) };
    }
    if (row.kind === 'development') {
      const card = await this.card(context, row.development.workItemId, key);
      return { card: [renderDevelopmentCard(card, null, this.d)], side: commitList(row.commits, this.d.selectCommit) };
    }
    const { changes } = row;
    // Updated at once, before the card is read: the person sees the files the status read found.
    const form = this.commitForm(row.id, changes, projectId);
    // The project folder's changes belong to no development: the files and the form take the whole width.
    if (changes.scope === 'checkout') return { card: null, heading: checkoutLine(changes), side: form.el, reread: form.controls.reread };
    // The files show even when the development's card cannot be read; the card's place says why.
    let card: HTMLElement | null = null;
    if (changes.workItemId !== null) {
      try {
        card = renderDevelopmentCard(await this.card(context, changes.workItemId, key), null, this.d);
      } catch (error) {
        card = h('p', { class: 'git-card__note' }, m.git_card_failed({ message: errorText(error) }));
      }
    }
    return { card: [changesNote(changes), card], side: form.el, reread: form.controls.reread };
  }
}
