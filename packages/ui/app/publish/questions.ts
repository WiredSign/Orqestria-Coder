/**
 * One screen per wizard question (design §9.3): its title and one grey sentence (Orqestria's
 * question), the decision, and the footer it needs; its line icon stands for an option that has none
 * of its own. One renderer per QuestionKind; the question's id picks the words. The server decides
 * which question comes and what it offers; a screen only shows it and sends the answer.
 *
 * - **choice / pick**: radio options as the person's replies, each with its line icon and one grey
 *   line on what it means; the chosen one is filled and checked. A disabled option says why, cannot be
 *   chosen and sits after the others under its own heading; a recommended one says why it is
 *   recommended and is preselected when nothing was answered. Back preselects the stored answer.
 *   The package question names each part in plain words (a website, a
 *   web app, a server app), then says what it does (the agent's sentence as the server sends it, else
 *   the name the part gives itself, else what its kind is), with its folder small. Under the list, one
 *   muted line says the descriptions were read from the project's files (only when an agent sentence is
 *   shown), and one says which kinds it did not list; with no part to offer, the screen says so instead
 *   of a list.
 * - **working**: a status line in a `role=status` region, and no button but Back; an analysis that
 *   failed or could not start says why instead, with Try Again (Ruling 99, M1).
 * - **login**: the code in a copy field and **Open Vercel**, which opens the page only on a click;
 *   the sign-in is followed every 2 s and the status changes in place (the question is not asked
 *   again). **Get a New Code** replaces a code that did not work (Ruling 110). An expired code
 *   offers **Start Again**; the earlier answers stay on the server.
 * - **secret / values**: masked fields, saved one at a time (`setPublishSecret`); after saving a
 *   value only "Set" is shown, never the value. Generated values read "Will be created"; optional
 *   ones sit under a disclosure; on Test the values can come from the local `.env`. Continue with a
 *   required value left empty says which one (Ruling 94). A target with no wizard of its own
 *   (`valuesOnly`) goes back to the overview once its values are saved.
 * - **review**: the plan summary (planSummary.ts), with **Approve and Publish** on Live and
 *   **Publish to Test** on Test: a click, never Return (Ruling 90). A plan that cannot be read offers
 *   Try Again.
 *
 * A button that calls the server ignores a second click while the first call runs (Ruling 91b).
 *
 * While a domain change runs for the target (M2, `domainBusy`), the sign-in and the values wait: the
 * screen says so in a polite line and starts or saves nothing (the server would refuse it anyway).
 * The domain question's own name (`domain.name`) is a text the server normalizes, so it takes a pasted
 * address.
 */
import { getLocale, m } from '@orqestria/i18n';
import { ApiError, type OrqestriaClient } from '../../src/client/api';
import { h, icon } from '../../src/dom';
import { copyField } from './copyField';
import { renderPlanSummary } from './planSummary';
import { renderSshSetup } from './sshSetup';
import { renderFileSetup } from './fileSetup';
import { renderDigitalOceanSetup } from './digitalOceanSetup';
import { renderSshPlanRecovery, sshPlanFixPrompt } from './sshPlanRecovery';
import {
  compatText, compatTexts, fieldText, leftOutText, noticeText, partText, providerAbout, providerName, reasonText, recommendationText, summaryLines,
  type SummaryCode,
} from './texts';
import type { DeploymentPlan, DraftView, InstallJob, LoginSession, Option, ProviderKind, PublishAnswer, QuestionId, ToolId } from './types';

export interface Primary { label: string; disabled?: boolean; onClick: () => void }

/** What a question shows, and the footer it needs. */
export interface Screen {
  glyph: string;
  title: string;
  sentence: string;
  body: Node[];
  primary?: Primary | null;
  /** A second way on, left of the primary (Use Another Account…). */
  secondary?: { label: string; onClick: () => void } | null;
  /** Save and Continue Later is offered (default). */
  later?: boolean;
  /** An embedded setup can go back within its own saved steps before leaving this question. */
  back?: () => void;
  backDisabled?: boolean;
  /** Persist the current setup fields before leaving. */
  saveLater?: () => void;
}

export interface QuestionContext {
  view: DraftView;
  client: OrqestriaClient;
  projectId: string;
  /** Sends the answer to the question on screen. */
  answer: (value: PublishAnswer) => Promise<void>;
  /** Reads the draft again and shows it; resolves once the newest read has, an event's included (Ruling 112). */
  reload: () => Promise<void>;
  /** Lets the server make the plan again (it asks the host again), and shows the draft as it answers (Ruling 103). */
  renewPlan: () => Promise<void>;
  /** The draft as the wizard shows it now (after a reload, the new one). */
  current: () => DraftView | null;
  /**
   * Whether this screen is still the one on screen (Ruling 91a). The wizard's own calls (redraw,
   * reload, later, answer…) already do nothing once it is not; a screen checks it after an await.
   */
  live: () => boolean;
  /** setTimeout that ends with the screen. */
  later: (ms: number, fn: () => void) => void;
  /** A polite announcement; `alert` an assertive one, shown on the screen. */
  announce: (text: string) => void;
  alert: (text: string) => void;
  /** Draws the same question again, in place: the focus stays where it is. */
  redraw: () => void;
  go: (hash: string) => void;
  onFixWithTeam?: (prompt: string) => void;
  /** Turns the footer's primary on or off without drawing again. */
  setPrimaryDisabled: (disabled: boolean) => void;
  /** Save and Continue Later. */
  saveLater: () => void;
  /** This question's own state while it is on screen; a new question starts with an empty one. */
  memo: Record<string, unknown>;
  /** A domain change runs for the target: sign-in and values wait until it ends (M2). */
  domainBusy?: boolean;
  /**
   * The host picker's Orqestria server row (plan step A3): the licence's places, and the way to the
   * server's own release, which is not a host the wizard sets up.
   */
  orqestria?: { available: number; entitled: number; connected: boolean; hasLicence?: boolean; open: () => void };
}

/** The host picker's row for an Orqestria server: its value, never a provider of the wizard. */
const ORQESTRIA = 'orqestria'; // i18n-ignore: an option value

/** The start of the only sign-in page Open Vercel opens. */
export const VERCEL_LOGIN = 'https://vercel.com/'; // i18n-ignore: an address

/** How often a sign-in and an install are looked at. */
export const LOGIN_POLL_MS = 2000;
export const INSTALL_POLL_MS = 1000;

const errorText = (error: unknown): string => (error instanceof ApiError || error instanceof Error ? error.message : String(error));
const listText = (items: string[]): string => new Intl.ListFormat(getLocale(), { type: 'conjunction' }).format(items);

// ------------------------------------------------------------------ words per question

interface Words { glyph: string; title: () => string; sentence: () => string }

const WORDS: Partial<Record<QuestionId, Words>> = {
  'project.analyzing': { glyph: 'bx-search-alt', title: m.publish_q_analyzing_title, sentence: m.publish_q_analyzing_body },
  'project.component': { glyph: 'bx-package', title: m.publish_q_component_title, sentence: m.publish_q_component_body },
  'project.summary': { glyph: 'bx-list-check', title: m.publish_q_summary_title, sentence: m.publish_q_summary_body },
  'hosting.has': { glyph: 'bx-server', title: m.publish_q_hosting_has_title, sentence: m.publish_q_hosting_has_body },
  'hosting.unavailable': { glyph: 'bx-error-circle', title: m.publish_q_unavailable_title, sentence: m.publish_q_unavailable_body },
  'hosting.kind': { glyph: 'bx-server', title: m.publish_q_kind_title, sentence: m.publish_q_kind_body },
  'hosting.provider': { glyph: 'bx-cloud', title: m.publish_q_provider_title, sentence: m.publish_q_provider_body },
  'hosting.recommend': { glyph: 'bx-cloud', title: m.publish_q_recommend_title, sentence: m.publish_q_recommend_body },
  'hosting.business': { glyph: 'bx-briefcase', title: m.publish_q_business_title, sentence: m.publish_q_business_body },
  'connect.login': { glyph: 'bx-key', title: m.publish_q_login_title, sentence: m.publish_q_login_body },
  'connect.scope': { glyph: 'bx-group', title: m.publish_q_scope_title, sentence: m.publish_q_scope_body },
  'connect.project': { glyph: 'bx-rename', title: m.publish_q_project_title, sentence: m.publish_q_project_body },
  'domain.choice': { glyph: 'bx-globe', title: m.publish_q_domain_title, sentence: m.publish_q_domain_body },
  'domain.name': { glyph: 'bx-globe', title: m.publish_domain_name_title, sentence: m.publish_q_domain_name_body },
  'review.values': { glyph: 'bx-lock-alt', title: m.publish_q_values_title, sentence: m.publish_q_values_body },
  'review.plan': { glyph: 'bx-check-shield', title: m.publish_q_plan_title, sentence: m.publish_q_plan_body },
};

/** The words of an option offered as a code. A `pick` option has its own label (a team, a folder). */
const OPTION_WORDS: Partial<Record<QuestionId, Record<string, () => string>>> = {
  'hosting.has': { yes: m.publish_q_hosting_has_yes, no: m.publish_q_hosting_has_no },
  'hosting.kind': { provider_account: m.publish_q_kind_provider_account, own_server: m.publish_q_kind_own_server, file_hosting: m.publish_q_kind_file_hosting },
  'hosting.business': { personal: m.publish_q_business_personal, business: m.publish_q_business_business },
  'domain.choice': { test_address: m.publish_q_domain_test_address, have_domain: m.publish_q_domain_have_domain, new_domain: m.publish_q_domain_new_domain },
};

/** The grey line under an option offered as a code, when it is neither recommended nor ruled out. */
const OPTION_ABOUT: Partial<Record<QuestionId, Record<string, () => string>>> = {
  'hosting.has': { yes: m.publish_q_hosting_has_yes_about, no: m.publish_q_hosting_has_no_about },
  'hosting.kind': {
    provider_account: m.publish_q_kind_provider_account_about, own_server: m.publish_q_kind_own_server_about, file_hosting: m.publish_q_kind_file_hosting_about,
  },
  'hosting.business': { personal: m.publish_q_business_personal_about, business: m.publish_q_business_business_about },
  'domain.choice': { test_address: m.publish_q_domain_test_address_about, have_domain: m.publish_q_domain_have_domain_about },
};

/** The line icon of an option; one this table does not name takes its question's. */
const OPTION_ICONS: Partial<Record<QuestionId, Record<string, string>>> = {
  'hosting.has': { yes: 'bx-plug', no: 'bx-bulb' },
  'hosting.kind': { provider_account: 'bx-cloud', own_server: 'bx-server', file_hosting: 'bx-folder' },
  'hosting.business': { personal: 'bx-user', business: 'bx-briefcase' },
  'domain.choice': { test_address: 'bx-link', have_domain: 'bx-globe', new_domain: 'bx-cart' },
};
const PROVIDER_ICONS: Record<string, string> = { vercel: 'bx-cloud', do_app: 'bx-cube', ssh_docker: 'bx-terminal', sftp: 'bx-folder' };
const PART_ICONS: Record<string, string> = { website: 'bx-globe', web_app: 'bx-window-alt', server: 'bx-server' };

const lookup = <T>(table: Readonly<Record<string, T>> | undefined, key: string | undefined): T | undefined =>
  table && key !== undefined && Object.hasOwn(table, key) ? table[key] : undefined;
const isHost = (id: QuestionId): boolean => id === 'hosting.provider' || id === 'hosting.recommend';

function optionIcon(id: QuestionId, option: Option): string {
  if (id === 'project.component') return lookup(PART_ICONS, option.about?.code) ?? 'bx-package';
  if (isHost(id)) return lookup(PROVIDER_ICONS, option.value) ?? 'bx-cloud';
  return lookup(OPTION_ICONS[id], option.value) ?? WORDS[id]?.glyph ?? 'bx-radio-circle';
}

function optionAbout(id: QuestionId, option: Option): string | null {
  if (isHost(id)) return providerAbout(option.value);
  return lookup(OPTION_ABOUT[id], option.value)?.() ?? null;
}

/**
 * What a package option is, in words, when the server says it (`about`): its kind, and what it does, the agent's sentence
 * (`summary`, sent only in the page's language) or else the name it gives itself (`title`) or else the kind's sentence. Its
 * folder is then shown small, with a label.
 */
function partOf(id: QuestionId, option: Option): { name: string; about: string } | null {
  const kind = id === 'project.component' && option.about ? partText(option.about.code) : null;
  if (kind === null) return null;
  return { name: kind.name, about: option.summary || (option.title ? m.publish_part_named({ title: option.title }) : kind.about) };
}

function optionLabel(id: QuestionId, option: Option): string {
  if (option.label) return option.label;
  if (id === 'project.component') return partOf(id, option)?.name ?? option.value;
  if (id === 'hosting.provider' || id === 'hosting.recommend') return providerName(option.value);
  const words = OPTION_WORDS[id];
  const say = words && Object.hasOwn(words, option.value) ? words[option.value] : undefined;
  return say ? say() : m.publish_option_other();
}

const continueButton = (onClick: () => void, disabled = false): Primary => ({ label: m.publish_wizard_continue(), onClick, disabled });

/** The polite line of a screen that waits for a domain change to end (M2). */
const domainHold = (): HTMLElement => h('p', { class: 'pub-domain-hold', role: 'status' }, icon('bx-time-five'), h('span', {}, m.publish_domain_run_blocks_changes()));

// ------------------------------------------------------------------ the renderers

export function renderQuestion(ctx: QuestionContext): Screen {
  const q = ctx.view.question;
  const words = WORDS[q.id];
  const base = (glyph: string, title: string, sentence: string, body: Node[], footer: Pick<Screen, 'primary' | 'secondary' | 'later'> = {}): Screen => ({ glyph, title, sentence, body, ...footer });
  const said = (body: Node[], footer: Pick<Screen, 'primary' | 'secondary' | 'later'> = {}): Screen =>
    base(words?.glyph ?? 'bx-help-circle', (words?.title ?? m.publish_q_unknown_title)(),
      q.id === 'domain.choice' && q.params?.provider === 'ssh_docker'
        ? ctx.view.environment === 'test' ? m.publish_ssh_domain_test_body() : m.publish_ssh_domain_live_body()
        : (words?.sentence ?? m.publish_q_unknown_body)(), body, footer);

  // The plan approved: what follows is the run.
  if (q.id === 'review.plan' && ctx.view.answer !== null && ctx.view.runId) return started(ctx);
  if (q.id === 'project.component' && (q.options ?? []).length === 0) return nothingToPublish(ctx);
  switch (q.kind) {
    case 'do_setup':
      return renderDigitalOceanSetup(ctx);
    case 'file_setup':
      return renderFileSetup(ctx);
    case 'ssh_setup':
      return renderSshSetup(ctx);
    case 'working':
      return said(...working(ctx));
    case 'choice':
    case 'pick':
      return said(...choice(ctx));
    case 'info':
      return said(...info(ctx));
    case 'text':
      return said(...text(ctx));
    case 'secret':
      return secret(ctx);
    case 'values':
      return said(...values(ctx));
    case 'tool_install':
      return toolInstall(ctx);
    case 'login': {
      const [body, footer, sentence] = login(ctx);
      // Already connected: no code to confirm, so the sentence says what the choice is (Ruling 113).
      return sentence ? base(words?.glyph ?? 'bx-key', (words?.title ?? m.publish_q_unknown_title)(), sentence, body, footer) : said(body, footer);
    }
    case 'review':
      return said(...review(ctx));
    default:
      return said([]);
  }
}

type Parts = [Node[], Pick<Screen, 'primary' | 'secondary' | 'later'>];

/** After the approval: the run has started. */
function started(ctx: QuestionContext): Screen {
  const runId = ctx.view.runId!;
  return {
    glyph: 'bx-rocket', title: m.publish_wizard_started_title(), sentence: m.publish_wizard_started_body(), body: [],
    primary: { label: m.publish_card_view_run(), onClick: () => ctx.go(`#/publish/runs/${encodeURIComponent(runId)}`) },
  };
}

/**
 * The analysis running, or, when it failed or could not start, why, with Try Again (Ruling 99, M1):
 * the person starts it again (`POST …/analysis`); nothing does by itself.
 */
function working(ctx: QuestionContext): Parts {
  const failed = ctx.view.notices.find((item) => item.code === 'analysis_failed');
  if (!failed) return [[h('p', { class: 'pub-working', role: 'status' }, h('span', { class: 'pub-spinner', 'aria-hidden': 'true' }), m.publish_q_analyzing_status())], { later: false }];
  const again = async () => {
    if (ctx.memo.starting === true) return;
    ctx.memo.starting = true;
    ctx.setPrimaryDisabled(true);
    try {
      await ctx.client.startPublishAnalysis(ctx.projectId);
      await ctx.reload();
    } catch (error) {
      ctx.alert(errorText(error));
      ctx.setPrimaryDisabled(false);
    } finally {
      ctx.memo.starting = false;
    }
  };
  return [[h('p', { class: 'pub-problem' }, noticeText(failed.code, failed.params ?? {}))], { primary: { label: m.publish_action_try_again(), onClick: () => void again() } }];
}

/** What the Orqestria server row says under its name: the free places, or the way to one. */
function orqestriaNote(places: NonNullable<QuestionContext['orqestria']>): string {
  if (places.hasLicence === false) return m.publish_hosting_option_no_licence();
  if (!places.connected) return m.publish_hosting_option_connect();
  if (places.available === 0) return m.publish_hosting_option_buy();
  const count = (value: number): string => new Intl.NumberFormat(getLocale()).format(value);
  return m.publish_hosting_option_free({ available: count(places.available), entitled: count(places.entitled) });
}

function choice(ctx: QuestionContext): Parts {
  const q = ctx.view.question;
  const orqestria = q.id === 'hosting.recommend' ? ctx.orqestria : undefined;
  // A free place on the licence makes an Orqestria server the recommendation: one at a time.
  const free = orqestria !== undefined && orqestria.connected && orqestria.available > 0;
  const options: Option[] = orqestria === undefined ? q.options ?? []
    : [{ value: ORQESTRIA, ...(free ? { recommended: { code: ORQESTRIA } } : {}) },
      ...(q.options ?? []).map((option) => (free && option.recommended ? (({ recommended: _taken, ...rest }) => rest)(option) : option))];
  const usable = (value: unknown) => options.some((option) => option.value === value && !option.disabled);
  const stored = typeof ctx.view.answer === 'string' ? ctx.view.answer : undefined;
  const recommended = options.find((option) => option.recommended && !option.disabled)?.value;
  const chosen = ctx.memo.selected ?? (usable(stored) ? stored : recommended);
  if (chosen !== undefined) ctx.memo.selected = chosen;
  const row = (option: Option, index: number): HTMLElement => {
    const id = `publish-option-${index}`;
    const noteId = `${id}-note`;
    const folderId = `${id}-folder`;
    const part = partOf(q.id, option);
    const sshDomain = q.id === 'domain.choice' && q.params?.provider === 'ssh_docker';
    const ours = orqestria !== undefined && option.value === ORQESTRIA;
    const note = ours ? orqestriaNote(orqestria)
      : sshDomain && ctx.view.environment === 'test' && option.value === 'have_domain' && option.disabled ? m.publish_ssh_domain_live_later()
      : sshDomain && option.value === 'test_address' && !option.disabled ? m.publish_ssh_domain_server_address_about()
      : option.disabled ? compatText(option.disabled.code)
      : option.recommended ? recommendationText(option.recommended.code)
        : part?.about ?? optionAbout(q.id, option);
    const describedBy = [note ? noteId : null, part ? folderId : null].filter((ref) => ref !== null).join(' ');
    const input = h('input', { type: 'radio', name: 'publish-option', id, value: option.value, 'aria-describedby': describedBy || null });
    input.checked = option.value === ctx.memo.selected;
    input.disabled = option.disabled !== undefined;
    input.addEventListener('change', () => {
      if (input.disabled) return;
      ctx.memo.selected = option.value;
      ctx.memo.picked = true;
      ctx.setPrimaryDisabled(false);
    });
    return h('label', { class: 'pub-option', for: id, 'data-disabled': option.disabled ? 'true' : null },
      h('span', { class: 'pub-option__icon', 'aria-hidden': 'true' }, icon(ours ? 'bx-server' : optionIcon(q.id, option))),
      h('span', { class: 'pub-option__text' },
        h('span', { class: 'pub-option__label' }, ours ? m.publish_hosting_option() : sshDomain && option.value === 'test_address' ? m.publish_ssh_domain_server_address() : optionLabel(q.id, option),
          option.recommended && !option.disabled ? h('span', { class: 'pub-option__badge' }, m.publish_option_recommended()) : null),
        note ? h('span', { class: 'pub-option__note', id: noteId }, note) : null,
        part ? h('span', { class: 'pub-option__folder', id: folderId }, m.publish_part_folder({ path: option.value })) : null),
      input,
      h('span', { class: option.disabled ? 'pub-option__lock' : 'pub-option__check', 'aria-hidden': 'true' }, icon(option.disabled ? 'bx-lock-alt' : 'bx-check')));
  };
  // The options that can be chosen come first, in the server's order; the ones that cannot follow under their own heading.
  const open = options.flatMap((option, index) => (option.disabled ? [] : [row(option, index)]));
  const off = options.flatMap((option, index) => (option.disabled ? [row(option, index)] : []));
  const group = h('div', { class: 'pub-options', role: 'radiogroup', 'aria-labelledby': 'publish-q-title' },
    open.length ? h('div', { class: 'pub-options__list' }, ...open) : null,
    off.length ? h('p', { class: 'pub-options__off-title' }, m.publish_options_unavailable()) : null,
    off.length ? h('div', { class: 'pub-options__list pub-options__list--off' }, ...off) : null);
  const send = () => {
    const value = ctx.memo.selected;
    if (orqestria !== undefined && value === ORQESTRIA) orqestria.open();
    else if (typeof value === 'string' && usable(value)) void ctx.answer(value);
  };
  // The agent's sentences on the parts are its reading of the files, not something Orqestria knows: one line says so, once.
  const reading = q.id === 'project.component' && options.some((option) => option.summary)
    ? h('p', { class: 'pub-options-reading' }, m.publish_q_component_agent_read())
    : null;
  // The package question names the kinds it did not list: a person looking for their desktop app learns why it is not there.
  const leftOut = q.id === 'project.component' ? leftOutText(String(q.params?.leftOut ?? '')) : '';
  const aside = leftOut ? h('p', { class: 'pub-options-aside' }, m.publish_q_component_left_out({ parts: leftOut })) : null;
  const body: Node[] = [group];
  if (reading) body.push(reading);
  if (aside) body.push(aside);
  return [body, { primary: continueButton(send, !usable(ctx.memo.selected)) }];
}

/** A monorepo with no part the web can serve: what it has instead, and no list; the way out is Back or Save and Continue Later. */
function nothingToPublish(ctx: QuestionContext): Screen {
  const found = leftOutText(String(ctx.view.question.params?.leftOut ?? ''));
  const body = found ? [h('p', { class: 'pub-options-aside' }, m.publish_q_component_found({ parts: found }))] : [];
  return { glyph: 'bx-error-circle', title: m.publish_q_component_none_title(), sentence: m.publish_q_component_none_body(), body, primary: null };
}

function info(ctx: QuestionContext): Parts {
  const q = ctx.view.question;
  if (q.id === 'hosting.unavailable') {
    const reasons = compatTexts(String(q.params?.reasons ?? ''));
    return [[h('ul', { class: 'pub-reasons' }, ...reasons.map((reason) => h('li', {}, reason)))], { primary: null }];
  }
  if (q.id === 'project.summary') return [summary(ctx), { primary: continueButton(() => void ctx.answer(true)) }];
  return [[], { primary: continueButton(() => void ctx.answer(true)) }];
}

/** The project summary (Ruling 87): one sentence per code, and the fields to check. */
function summary(ctx: QuestionContext): Node[] {
  const params = ctx.view.question.params ?? {};
  let codes: SummaryCode[] = [];
  try {
    const parsed: unknown = JSON.parse(String(params.summary ?? '[]'));
    if (Array.isArray(parsed)) codes = parsed.filter((item): item is SummaryCode => typeof item === 'object' && item !== null && typeof (item as SummaryCode).code === 'string');
  } catch {
    codes = [];
  }
  const body: Node[] = [h('ul', { class: 'pub-summary' }, ...summaryLines(codes).map((line) => h('li', {}, line)))];
  // Fields to check are worth saying once the app is known; a field the summary already says it did not find is not said twice.
  const knownApp = codes.some((item) => item.code.startsWith('app_') && item.code !== 'app_unknown');
  const missing = new Set(codes.filter((item) => item.code === 'not_found').map((item) => (item.params?.field === 'output_dir' ? 'outputDir' : item.params?.field)));
  const unsure = String(params.unsure ?? '').split(',').map((field) => field.trim()).filter((field) => field !== '' && !missing.has(field));
  if (knownApp && unsure.length) body.push(h('p', { class: 'pub-summary__unsure' }, m.publish_summary_unsure({ fields: listText(unsure.map(fieldText)) })));
  return body;
}

/** The text questions' labels and lengths: a project name, or a domain the person may paste as a whole address. */
const TEXTS: Partial<Record<QuestionId, { label: () => string; maxlength: string; inputmode?: string }>> = {
  'connect.project': { label: m.publish_q_project_label, maxlength: '100' },
  'domain.name': { label: m.publish_domain_name_label, maxlength: '2048', inputmode: 'url' },
};

function text(ctx: QuestionContext): Parts {
  const id = 'publish-text';
  const kind = TEXTS[ctx.view.question.id] ?? TEXTS['connect.project']!;
  const input = h('input', { id, class: 'pub-input', type: 'text', maxlength: kind.maxlength, inputmode: kind.inputmode ?? null, autocomplete: 'off', spellcheck: 'false' });
  // What the person typed, else their earlier answer, else the name the server suggests (Ruling 111).
  const suggested = ctx.view.question.params?.suggested;
  input.value = typeof ctx.memo.text === 'string' ? ctx.memo.text : typeof ctx.view.answer === 'string' ? ctx.view.answer : typeof suggested === 'string' ? suggested : '';
  input.addEventListener('input', () => {
    ctx.memo.text = input.value;
    ctx.setPrimaryDisabled(input.value.trim() === '');
  });
  const send = () => {
    const value = input.value.trim();
    if (value !== '') void ctx.answer(value);
  };
  return [[h('div', { class: 'pub-field' }, h('label', { for: id }, kind.label()), input)], { primary: continueButton(send, input.value.trim() === '') }];
}

/** One value of the person's (a question of its own kind): masked, saved, then only "Set". */
function secret(ctx: QuestionContext): Screen {
  const name = String(ctx.view.question.params?.name ?? '');
  const id = 'publish-secret';
  const input = h('input', { id, class: 'pub-input', type: 'password', autocomplete: 'off', spellcheck: 'false' });
  const isSet = ctx.memo.saved === true || ctx.view.secrets.some((entry) => entry.name === name && entry.set);
  const body: Node[] = isSet
    ? [h('p', { class: 'pub-value pub-value--set' }, h('span', { class: 'pub-value__name' }, name), h('span', { class: 'pub-value__state' }, m.publish_values_set()))]
    : [h('div', { class: 'pub-field' }, h('label', { for: id }, name), input)];
  if (ctx.domainBusy) body.unshift(domainHold());
  const save = async () => {
    const value = input.value;
    if (isSet) return void ctx.reload();
    if (value === '' || ctx.domainBusy) return;
    try {
      await ctx.client.setPublishSecret(ctx.projectId, ctx.view.environment, ctx.view.component, name, value);
      input.value = '';
      ctx.memo.saved = true;
      await ctx.reload();
    } catch (error) {
      ctx.alert(errorText(error));
    }
  };
  return {
    glyph: 'bx-lock-alt', title: m.publish_q_secret_title({ name }), sentence: m.publish_q_secret_body(), body,
    primary: { label: isSet ? m.publish_wizard_continue() : m.common_save(), onClick: () => void save(), disabled: ctx.domainBusy === true && !isSet },
  };
}

function values(ctx: QuestionContext): Parts {
  const view = ctx.view;
  const fields = view.question.fields ?? [];
  const saved = (ctx.memo.saved as Set<string> | undefined) ?? new Set<string>();
  ctx.memo.saved = saved;
  const inputs = new Map<string, HTMLInputElement>();
  const row = (name: string, state: 'input' | 'set' | 'generated'): HTMLElement => {
    if (state !== 'input') {
      return h('div', { class: 'pub-value', 'data-state': state },
        h('span', { class: 'pub-value__name' }, name),
        h('span', { class: 'pub-value__state' }, state === 'set' ? m.publish_values_set() : m.publish_values_generated()));
    }
    const id = `publish-value-${name}`;
    const input = h('input', { id, class: 'pub-input', type: 'password', autocomplete: 'off', spellcheck: 'false' });
    inputs.set(name, input);
    return h('div', { class: 'pub-value pub-field', 'data-state': 'input' }, h('label', { for: id }, name), input, h('span', { class: 'pub-value__state pub-muted' }, m.publish_values_not_set()));
  };
  const person = fields.filter((field) => field.class !== 'generated');
  const generated = fields.filter((field) => field.class === 'generated');
  const listed = new Set(fields.map((field) => field.name));
  const setAlready = view.secrets.filter((entry) => entry.set && !listed.has(entry.name)).map((entry) => entry.name);
  const required = person.filter((field) => field.required);
  const optional = person.filter((field) => !field.required);
  const state = (name: string) => (saved.has(name) ? 'set' : 'input');

  const body: Node[] = [];
  if (ctx.domainBusy) body.push(domainHold());
  body.push(h('div', { class: 'pub-values' },
    ...required.map((field) => row(field.name, state(field.name))),
    ...setAlready.map((name) => row(name, 'set')),
    ...generated.map((field) => row(field.name, 'generated'))));
  if (optional.length) {
    const open = ctx.memo.optionalOpen === true;
    const panel = h('div', { class: 'pub-values pub-values--optional', id: 'publish-optional-values', hidden: !open }, ...optional.map((field) => row(field.name, state(field.name))));
    const toggle = h('button', { type: 'button', class: 'pub-disclosure', 'aria-expanded': open ? 'true' : 'false', 'aria-controls': 'publish-optional-values' }, icon(open ? 'bx-chevron-down' : 'bx-chevron-right'), m.publish_values_optional());
    toggle.addEventListener('click', () => {
      const next = panel.hidden;
      panel.hidden = !next;
      ctx.memo.optionalOpen = next;
      toggle.setAttribute('aria-expanded', next ? 'true' : 'false');
    });
    body.push(h('div', { class: 'pub-optional' }, toggle, panel));
  }
  if (view.environment === 'test' && person.length) {
    const local = h('button', { type: 'button', class: 'cai-button pub-local-env' }, icon('bx-import'), m.publish_values_local_env());
    local.disabled = ctx.domainBusy === true;
    local.addEventListener('click', async () => {
      local.disabled = true;
      try {
        const { set } = await ctx.client.publishValuesFromLocalEnv(ctx.projectId, view.environment, view.component);
        for (const name of set) saved.add(name);
        ctx.announce(set.length ? m.publish_values_local_env_done({ names: listText(set) }) : m.publish_values_local_env_none());
        await ctx.reload();
      } catch (error) {
        ctx.alert(errorText(error));
      } finally {
        local.disabled = false;
      }
    });
    body.push(local);
  }
  const send = async () => {
    if (ctx.memo.sending === true || ctx.domainBusy) return;
    // A required value with nothing typed and nothing saved: the server would keep this screen (Ruling 94).
    const empty = required.filter((field) => !saved.has(field.name) && (inputs.get(field.name)?.value ?? '') === '').map((field) => field.name);
    if (empty.length) {
      ctx.alert(m.publish_values_required_missing({ names: listText(empty) }));
      return;
    }
    ctx.memo.sending = true;
    ctx.setPrimaryDisabled(true);
    try {
      // One at a time; a value leaves its field the moment it is saved, and is never shown again.
      for (const [name, input] of inputs) {
        const value = input.value;
        if (value === '') continue;
        try {
          await ctx.client.setPublishSecret(ctx.projectId, view.environment, view.component, name, value);
        } catch (error) {
          ctx.alert(errorText(error));
          return;
        }
        input.value = '';
        saved.add(name);
        input.closest('.pub-value')?.replaceWith(row(name, 'set'));
      }
      // A target with no wizard of its own has nothing after its values: back to the overview (Ruling 94).
      if (view.valuesOnly) return ctx.go('#/publish');
      // The draft as the server has it now, after any read still out (Ruling 112): with every value given it may
      // have moved on (the screen no longer applies, the plan was made), and then that is shown, not answered.
      await ctx.reload();
      if (ctx.current()?.question.id !== 'review.values') return;
      await ctx.answer(true);
    } finally {
      ctx.memo.sending = false;
      ctx.setPrimaryDisabled(false);
    }
  };
  return [body, { primary: continueButton(() => void send(), ctx.domainBusy === true) }];
}

function toolInstall(ctx: QuestionContext): Screen {
  const params = ctx.view.question.params ?? {};
  const tool = String(params.tool ?? 'vercel') as ToolId;
  const name = providerName(tool);
  const job = ctx.memo.job as InstallJob | undefined;
  const showLog = ctx.memo.showLog === true;
  const body: Node[] = [];
  const running = job?.state === 'running';
  if (running) body.push(h('p', { class: 'pub-working', role: 'status' }, h('span', { class: 'pub-spinner', 'aria-hidden': 'true' }), m.publish_q_tool_installing()));
  if (job?.state === 'failed') body.push(h('p', { class: 'pub-problem', role: 'alert' }, job.error ? reasonText(job.error.reason, job.error.params).text : m.publish_q_tool_failed()));
  if (job) {
    const toggle = h('button', { type: 'button', class: 'pub-disclosure', 'aria-expanded': showLog ? 'true' : 'false' }, icon(showLog ? 'bx-chevron-down' : 'bx-chevron-right'), showLog ? m.publish_hide_details() : m.publish_action_show_details());
    toggle.addEventListener('click', () => {
      ctx.memo.showLog = !showLog;
      ctx.redraw();
    });
    body.push(toggle);
    if (showLog) body.push(h('pre', { class: 'pub-log', id: 'publish-install-log' }, job.log.join('\n')));
  }
  const follow = (id: string) => ctx.later(INSTALL_POLL_MS, async () => {
    const next = await ctx.client.publishInstallJob(id).catch(() => null);
    // A late answer for a screen that is gone does nothing (Ruling 91a).
    if (!ctx.live()) return;
    if (next === null) return follow(id);
    ctx.memo.job = next;
    if (next.state === 'done') return void ctx.reload();
    if (next.state === 'running') {
      const log = document.getElementById('publish-install-log');
      if (log) log.textContent = next.log.join('\n');
      return follow(id);
    }
    ctx.redraw();
  });
  const install = async () => {
    if (ctx.memo.installing === true) return;
    ctx.memo.installing = true;
    ctx.setPrimaryDisabled(true);
    try {
      const started = await ctx.client.installPublishTool(tool);
      if (!ctx.live()) return;
      ctx.memo.job = started;
      if (started.state === 'done') return void ctx.reload();
      // Drawn again: a running job is followed from there.
      ctx.redraw();
    } catch (error) {
      ctx.alert(errorText(error));
      ctx.setPrimaryDisabled(false);
    } finally {
      ctx.memo.installing = false;
    }
  };
  if (running && ctx.memo.following !== job.id) {
    ctx.memo.following = job.id;
    follow(job.id);
  }
  const title = params.state === 'outdated' ? m.publish_q_tool_update_title({ tool: name }) : m.publish_q_tool_title({ tool: name });
  return {
    glyph: 'bx-download', title, sentence: m.publish_q_tool_body(), body,
    primary: running ? { label: m.publish_q_tool_installing(), disabled: true, onClick: () => undefined }
      : { label: job?.state === 'failed' ? m.publish_action_try_again() : m.publish_q_tool_install(), onClick: () => void install() },
  };
}

/** The sign-in's screen; with a sentence of its own when it is connected already (there is no code to confirm then). */
function login(ctx: QuestionContext): [...Parts, string?] {
  const q = ctx.view.question;
  const params = q.params ?? {};
  // A domain change runs: no sign-in starts (it would rewrite the CLI's folder under the run); the person checks again when it ended.
  if (ctx.domainBusy) return [[domainHold()], { primary: { label: m.publish_action_check_again(), onClick: () => void ctx.reload() } }];
  // A folder that was signed in already: the person confirms the account once, or signs in again.
  if (params.state === 'done' && (q.options ?? []).length) {
    const account = typeof params.account === 'string' && params.account !== '' ? params.account : null;
    return [[h('p', { class: 'pub-login__connected', role: 'status' }, icon('bx-check-circle'), ' ', account ? m.publish_q_login_connected({ account }) : m.publish_q_login_connected_unnamed())], {
      primary: { label: m.publish_q_login_use_this(), onClick: () => void ctx.answer('use_this') },
      secondary: { label: m.publish_q_login_use_another(), onClick: () => void ctx.answer('use_another') },
    }, m.publish_q_login_connected_body()];
  }
  const tool = String(params.tool ?? 'vercel') as ToolId;
  const session = ctx.memo.session as LoginSession | undefined;
  const failure = ctx.memo.failure as string | undefined;

  // Only the sign-in on screen is followed: one that a new code replaced is let go (Ruling 110).
  const follow = (id: string, wait: number) => {
    ctx.memo.following = id;
    ctx.later(wait, async () => {
      if (ctx.memo.following !== id) return;
      const next = await ctx.client.publishLogin(id).catch(() => null);
      // A late answer for a screen that is gone does nothing: no redraw, no following again (Ruling 91a).
      if (!ctx.live() || ctx.memo.following !== id) return;
      if (next === null) return follow(id, LOGIN_POLL_MS);
      const before = (ctx.memo.session as LoginSession | undefined)?.state;
      ctx.memo.session = next;
      if (next.state === 'done') return void ctx.reload();
      if (next.state !== before) ctx.redraw();
      if (next.state === 'starting' || next.state === 'waiting') follow(id, LOGIN_POLL_MS);
    });
  };
  /** Start Again (a new sign-in) and Get a New Code (`replacing` the one on screen): the session the server answers is followed. */
  const start = async (replacing?: LoginSession) => {
    if (ctx.memo.starting === true) return;
    ctx.memo.starting = true;
    ctx.setPrimaryDisabled(true);
    ctx.memo.failure = undefined;
    ctx.memo.following = undefined;
    if (!replacing) ctx.memo.session = undefined;
    try {
      const fresh = replacing ? await ctx.client.restartPublishLogin(replacing.id) : await ctx.client.startPublishLogin(tool);
      if (!ctx.live()) return;
      ctx.memo.session = fresh;
      if (fresh.state === 'done') return void ctx.reload();
      ctx.redraw();
      follow(fresh.id, LOGIN_POLL_MS);
    } catch (error) {
      if (!ctx.live()) return;
      // A run that publishes through this CLI refuses a new sign-in (run_active): its words are the server's.
      ctx.memo.failure = errorText(error);
      ctx.redraw();
    } finally {
      ctx.memo.starting = false;
    }
  };
  if (ctx.memo.begun !== true) {
    ctx.memo.begun = true;
    if (ctx.view.loginId) follow(ctx.view.loginId, 0);
    else void start();
  }

  const again = { label: m.publish_q_login_start_again(), onClick: () => void start() };
  if (failure) return [[h('p', { class: 'pub-problem', role: 'alert' }, failure)], { primary: again }];
  if (!session || session.state === 'starting') {
    return [[h('p', { class: 'pub-working', role: 'status' }, h('span', { class: 'pub-spinner', 'aria-hidden': 'true' }), m.publish_q_login_starting())], { primary: null }];
  }
  if (session.state === 'expired') return [[h('p', { class: 'pub-problem', role: 'alert' }, m.publish_q_login_expired())], { primary: again }];
  if (session.state === 'failed') {
    return [[h('p', { class: 'pub-problem', role: 'alert' }, session.error ? reasonText(session.error.reason, session.error.params).text : m.publish_q_login_expired())], { primary: again }];
  }
  // Waiting: the person's step, the code, and Orqestria's own work as a separate status line.
  // Only Vercel's own page is opened (Ruling 91g); any other link is not offered, the code still is.
  const link = typeof session.link === 'string' && session.link.startsWith(VERCEL_LOGIN) ? session.link : null;
  const body: Node[] = [h('p', { class: 'pub-login__step' }, m.publish_q_login_waiting())];
  if (session.code) body.push(copyField(m.publish_q_login_code(), session.code));
  body.push(h('p', { class: 'pub-working pub-login__status', role: 'status' }, h('span', { class: 'pub-spinner', 'aria-hidden': 'true' }), m.publish_q_login_checking()));
  return [body, {
    primary: link ? { label: m.publish_q_login_open(), onClick: () => { window.open(link, '_blank', 'noopener'); } } : null,
    // The code did not work, or its tab was closed: a new one, without waiting for this one to run out (Ruling 110).
    secondary: { label: m.publish_q_login_new_code(), onClick: () => void start(session) },
  }];
}

function review(ctx: QuestionContext): Parts {
  const view = ctx.view;
  const params = view.question.params ?? {};
  const planId = typeof params.planId === 'string' ? params.planId : null;
  const planHash = typeof params.planHash === 'string' ? params.planHash : null;
  const plan = ctx.memo.plan as DeploymentPlan | undefined;
  if (!planId || !planHash) return [[h('p', { class: 'pub-problem', role: 'alert' }, m.publish_load_failed())], { primary: null }];
  if (ctx.memo.loading !== planId) {
    ctx.memo.loading = planId;
    ctx.memo.loadFailed = undefined;
    void Promise.all([ctx.client.publishPlan(planId), ctx.client.publishOverview(ctx.projectId).catch(() => null)]).then(([loaded, overview]) => {
      ctx.memo.plan = loaded;
      const target = overview?.targets.find((target) => target.id === view.targetId);
      ctx.memo.account = target?.account?.name ?? null;
      ctx.memo.provider = target?.provider;
      ctx.redraw();
    }, (error: unknown) => {
      // Not left on "Loading…": the reason, and Try Again (Ruling 91e).
      ctx.memo.loadFailed = errorText(error);
      ctx.redraw();
    });
  }
  if (typeof ctx.memo.loadFailed === 'string') {
    return [[h('p', { class: 'pub-problem', role: 'alert' }, ctx.memo.loadFailed)], {
      primary: {
        label: m.publish_action_try_again(),
        onClick: () => {
          ctx.memo.loading = undefined;
          ctx.memo.loadFailed = undefined;
          ctx.redraw();
        },
      },
    }];
  }
  if (!plan || plan.id !== planId) return [[h('p', { class: 'pub-working', role: 'status' }, h('span', { class: 'pub-spinner', 'aria-hidden': 'true' }), m.common_loading())], { primary: null }];
  const summary = renderPlanSummary(plan, {
    primaryLabel: view.environment === 'live' ? m.publish_approve_live() : m.publish_approve_test(),
    // The hash the screen showed: only that plan is approved (Ruling 74).
    onApprove: () => ctx.answer({ approve: true, planHash }),
    onCancel: () => ctx.saveLater(),
    cancelLabel: m.publish_wizard_later(),
    account: (ctx.memo.account as string | null | undefined) ?? null,
    ...(ctx.memo.provider ? { provider: ctx.memo.provider as ProviderKind } : {}),
    environment: view.environment,
    notice: typeof ctx.memo.notice === 'string' ? ctx.memo.notice : null,
    // Already in the setup: the draft is read again, which shows the question the blocker needs (Ruling 94). The plan
    // is made again too, or a blocker the answers do not explain (the host could not be asked) would stay (Ruling 103).
    onBlockerAction: () => void ctx.renewPlan(),
    ...(ctx.onFixWithTeam ? { onFixWithTeam: (code: string) => ctx.onFixWithTeam!(sshPlanFixPrompt(plan, code, view.environment)) } : {}),
  });
  const recovery = renderSshPlanRecovery(ctx, plan);
  return [[summary, ...(recovery ? [recovery] : [])], { primary: null, later: false }];
}
