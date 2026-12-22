/**
 * Adding an MCP server from Orqestria: the "Add MCP server" tile of the Integrations page and its
 * dialog (the "+ Add server" button of a CLI's Details page opens the same dialog).
 *
 * The dialog fills its form from the MCP registry or a GitHub README (they only fill the form), shows
 * the exact command each ticked CLI will run, from the runtime's preview, and installs only on the
 * Install click, with one result line per CLI. Nothing runs that the preview did not show: Install
 * waits for the preview of the form as it is, and needs a command for every ticked CLI.
 *
 * Secrets (header values, environment values, arguments marked secret) live only in this dialog's
 * password inputs. A preview gets MCP_SECRET_PLACEHOLDER in place of each filled one and '' for one
 * left unset (the runtime drops those rows, as the install does), and the URL with its query and
 * fragment (which can hold tokens) as the placeholder; the install gets them once; closing the dialog clears them, and a
 * new dialog starts empty. Find sends a GitHub repository's link without anything after the repository, and of anything
 * else only the plain word the public registry may get (registrySearchWord); for an install line it sends nothing.
 *
 * The Tools dialog (the "Tools" action of a server's row on a Details page) sets which of the
 * server's tools agents' runs may call: All tools, Read-only tools or Choose, the last two from a
 * listing of the server's tools that "Load tools" asks the runtime for.
 */
import { m } from '@orqestria/i18n';
import {
  MCP_SECRET_PLACEHOLDER,
  type McpInstall, type McpInstallResult, type McpInstallSource, type McpListedTool, type McpLoadToolsError, type McpPreview, type McpReadmeFillError,
  type McpRegistryHit, type McpRegistryOption, type McpServerSpec, type McpSpecProblem, type McpToolMode, type McpToolPolicyView,
  type OrqestriaClient, type ProviderId,
  type McpPreset, type McpPresetView,
} from '../src/client/api';
import { h, icon } from '../src/dom';
import { textAround, timeAgo } from './dashboard';
import { CLI_NAME, errorMessage, MCP_CLIS } from './mcpClis';

/** How long the preview waits after the last change, so a burst of typing asks once. */
const PREVIEW_DELAY_MS = 250;
/** The runtime's limits (packages/server/src/http.ts): values up to 2000 characters, 50 rows a list, a description up to 500. */
const MAX_VALUE = 2000;
const MAX_ROWS = 50;
const MAX_DESCRIPTION = 500;
/** The registry answers at most 5 servers; more are not shown. */
const MAX_HITS = 5;
const MAX_QUERY = 500;

/** `github.com/<owner>/<repo>`, as the runtime's README fill takes it (packages/server/src/mcpReadme.ts). */
const GITHUB_LINK = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/?#\s]+)\/([^/?#\s]+)(?:[/?#].*)?$/i;
/** What the URL check (packages/providers/src/mcpInstall.ts) refuses in a URL: whitespace and a backslash, and control characters. */
const URL_REFUSED = /[\s\\]/;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

// ---- What Find may send: the rules of the runtime's registrySearchWord (packages/server/src/mcpRegistry.ts), mirrored ----

const REGISTRY_GITHUB = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?(?:[/?#].*)?$/i;
const PHRASE = /^[A-Za-z0-9 ._-]+$/;
const MAX_PHRASE = 100;
const SCHEME_LINK = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/\S+$/;
const BARE_LINK = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?::\d{1,5})?\/\S*$/;
const SEGMENT_WORD = /^[A-Za-z][A-Za-z0-9._-]{1,40}$/;
const HOST_LABEL = /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/;
const SECOND_LEVEL = new Set(['ac', 'co', 'com', 'edu', 'go', 'gob', 'gov', 'mil', 'ne', 'net', 'or', 'org']);

/** A run of 16 or more letters and digits that has both, or 12 or more hex digits and nothing else: it could be a key. */
function tokenLike(word: string): boolean {
  if (/^[0-9a-f]{12,}$/i.test(word)) return true;
  return (word.match(/[A-Za-z0-9]{16,}/g) ?? []).some((run) => /[A-Za-z]/.test(run) && /[0-9]/.test(run));
}

/** The label of a host before its public suffix; null for localhost, an IP, or a label that could be a token. */
function mainLabel(hostname: string): string | null {
  if (hostname.startsWith('[') || /^[0-9.]+$/.test(hostname)) return null;
  const labels = hostname.toLowerCase().split('.').filter((label) => label !== '');
  if (labels.length < 2) return null;
  const tld = labels.at(-1)!;
  const second = labels.at(-2)!;
  const main = labels.length >= 3 && tld.length === 2 && SECOND_LEVEL.has(second) ? labels.at(-3)! : second;
  return HOST_LABEL.test(main) && !tokenLike(main) ? main : null;
}

/** A link's last path segment (without `.git`) when it can be a name and is no token, else its host's main label. */
function linkWord(text: string): string | null {
  let url: URL;
  try {
    url = new URL(SCHEME_LINK.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  const segment = url.pathname.split('/').filter((part) => part !== '').at(-1)?.replace(/\.git$/i, '');
  if (segment && SEGMENT_WORD.test(segment) && !tokenLike(segment)) return segment;
  return mainLabel(url.hostname);
}

/**
 * What the public registry may get for what the person typed, as the runtime decides it: a GitHub
 * repository's name, a name or short phrase (no flag or token in it), one plain word of any other
 * link, or null for anything else (an install line, a value with `?`, `#`, `=`, `@` or quotes).
 */
export function registrySearchWord(input: string): string | null {
  const text = input.trim();
  if (!text) return null;
  const repo = REGISTRY_GITHUB.exec(text);
  if (repo) return repo[2]!;
  if (PHRASE.test(text)) {
    if (text.length > MAX_PHRASE) return null;
    return text.split(/\s+/).some((word) => word.startsWith('-') || tokenLike(word)) ? null : text;
  }
  return SCHEME_LINK.test(text) || BARE_LINK.test(text) ? linkWord(text) : null;
}

/**
 * What Find sends: a GitHub repository's link, without what follows the repository (the runtime asks
 * the registry for it by name, and the README is read from it); for anything else the word
 * registrySearchWord gives; null when nothing may be sent.
 */
function findText(typed: string): { text: string; github: boolean } | null {
  const repo = GITHUB_LINK.exec(typed);
  if (repo) return { text: `https://github.com/${repo[1]}/${repo[2]!.replace(/\.git$/i, '')}`, github: true };
  const word = registrySearchWord(typed);
  return word === null ? null : { text: word, github: false };
}

/**
 * The URL as a preview gets it: its query and its fragment each as the placeholder, since they can
 * hold tokens, and a user name and password (which the check refuses anyway) as the placeholder too.
 * The scheme, host and path stay, so the runtime still checks them, and the shown command keeps the
 * URL's shape (the runtime masks the same parts). `hidden` is the query and fragment left out.
 */
function previewUrl(typed: string): { url: string; hidden: string } {
  const url = typed.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i, `$1${MCP_SECRET_PLACEHOLDER}@`);
  const hash = url.indexOf('#');
  const beforeHash = hash === -1 ? url : url.slice(0, hash);
  const query = beforeHash.indexOf('?');
  const shown = query === -1 ? beforeHash : `${beforeHash.slice(0, query + 1)}${MCP_SECRET_PLACEHOLDER}`;
  return {
    url: hash === -1 ? shown : `${shown}#${MCP_SECRET_PLACEHOLDER}`,
    hidden: `${query === -1 ? '' : beforeHash.slice(query + 1)}${hash === -1 ? '' : url.slice(hash + 1)}`,
  };
}

// ---- The tile ----

export interface AddTileDeps {
  /** Servers installed from Orqestria that this project sees; null when they could not be loaded. */
  installed: number | null;
  onOpen: () => void;
}

/** Installs this project sees: the shared ones (no project) and Claude Code's local-scope ones of this project. */
export const installedCount = (installs: readonly McpInstall[], projectId: string): number =>
  installs.filter((install) => install.projectId === null || install.projectId === projectId).length;

/** The tile after the CLI tiles: the CLI tiles' structure, no status pill, and a count of what Orqestria installed. */
export function renderAddTile(deps: AddTileDeps): HTMLElement {
  const open = h('button', { type: 'button', class: 'int-tile__configure int-mcpi-tile__open' }, m.integrations_mcp_install_tile_button());
  open.addEventListener('click', () => deps.onOpen());
  return h('article', { class: 'int-tile int-mcpi-tile', 'aria-label': m.integrations_mcp_install_tile_title() },
    h('div', { class: 'int-tile__head' },
      h('div', { class: 'int-tile__logo int-mcpi-tile__logo', 'aria-hidden': 'true' }, '+'),
      h('div', { class: 'int-tile__title' }, h('h3', {}, m.integrations_mcp_install_tile_title()), h('span', {}, m.integrations_mcp_install_tile_kind()))),
    h('p', { class: 'int-tile__description' }, m.integrations_mcp_install_tile_description()),
    deps.installed === null ? null : h('p', { class: 'int-tile__detail' }, icon('bx-plug'), m.integrations_mcp_install_tile_count({ count: deps.installed })),
    open);
}

// ---- The dialog ----

export interface AddDialogDeps {
  client: OrqestriaClient;
  projectId: string;
  /** Opened from a CLI's Details page: only that CLI is ticked. */
  preselect?: ProviderId;
  /** Public values from an owner-reviewed proposal. No install, credentials or assignment is implied. */
  initialSpec?: { name: string; url: string };
  /** A publishing entry point can select a recipe without preparing or installing it. */
  initialPreset?: McpPreset['id'];
  /** The CLIs that can take a server now: installed and signed in. */
  providersOk: readonly ProviderId[];
  /** Why each other CLI cannot, as its MCP snapshot says. */
  unavailable?: Partial<Record<ProviderId, 'not_installed' | 'not_signed_in' | 'check_failed'>>;
  /**
   * Called once the dialog closed (after the install answered, when one was running). `installed`:
   * a CLI's list may have changed (a result other than skipped, or an install call that failed with
   * nobody knowing what ran), so the page reloads its lists; otherwise nothing changed.
   */
  onDone: (installed: boolean) => void;
}

/** Where a problem is worded: next to its field, or under the form for one about every value. */
type FieldKey = 'name' | 'description' | 'url' | 'headers' | 'command' | 'args' | 'env' | 'values';

const PROBLEM_FIELD: Record<McpSpecProblem, FieldKey> = {
  name: 'name',
  description_too_long: 'description',
  url: 'url',
  missing_url: 'url',
  header_name: 'headers',
  command: 'command',
  missing_command: 'command',
  env_name: 'env',
  control_chars: 'values',
};

const PROBLEM_TEXT: Record<McpSpecProblem, () => string> = {
  name: m.integrations_mcp_install_problem_name,
  url: m.integrations_mcp_install_problem_url,
  missing_url: m.integrations_mcp_install_problem_missing_url,
  command: m.integrations_mcp_install_problem_command,
  missing_command: m.integrations_mcp_install_problem_missing_command,
  header_name: m.integrations_mcp_install_problem_header_name,
  env_name: m.integrations_mcp_install_problem_env_name,
  description_too_long: m.integrations_mcp_install_problem_description_too_long,
  control_chars: m.integrations_mcp_install_problem_control_chars,
};

const README_ERROR: Record<McpReadmeFillError, () => string> = {
  not_github: m.integrations_mcp_install_readme_not_github,
  not_found: m.integrations_mcp_install_readme_not_found,
  too_large: m.integrations_mcp_install_readme_too_large,
  unreachable: m.integrations_mcp_install_readme_unreachable,
  no_cli: m.integrations_mcp_install_readme_no_cli,
  unreadable: m.integrations_mcp_install_readme_unreadable,
};

const OPTION_KIND: Record<McpRegistryOption['kind'], () => string> = {
  remote: m.integrations_mcp_install_option_remote,
  npm: m.integrations_mcp_install_option_npm,
  pypi: m.integrations_mcp_install_option_pypi,
  oci: m.integrations_mcp_install_option_oci,
};

const OUTCOME: Record<McpInstallResult['outcome'], { mark: string; tone: 'green' | 'red' | 'gray'; text: () => string }> = {
  installed: { mark: '✓', tone: 'green', text: m.integrations_mcp_install_outcome_installed },
  failed: { mark: '✗', tone: 'red', text: m.integrations_mcp_install_outcome_failed },
  skipped: { mark: '–', tone: 'gray', text: m.integrations_mcp_install_outcome_skipped },
  removed: { mark: '–', tone: 'gray', text: m.integrations_mcp_install_outcome_removed },
};

/** The option a hit fills the form with first: its remote, else its first package. */
const preferredOption = (hit: McpRegistryHit): number => Math.max(0, hit.options.findIndex((option) => option.kind === 'remote'));

/** What an option runs, as a person reads it: the URL, or the command and its arguments. */
const optionDetail = ({ spec }: McpRegistryOption): string =>
  spec.kind === 'remote' ? spec.url ?? '' : [spec.command ?? '', ...(spec.args ?? []).map((arg) => (arg.secret ? MCP_SECRET_PLACEHOLDER : arg.value))].join(' ');

interface PairRow { el: HTMLElement; name: HTMLInputElement; value: HTMLInputElement }
interface ArgRow { el: HTMLElement; value: HTMLInputElement; lock: HTMLButtonElement; secret: boolean }

let dialogs = 0;

/**
 * Opens the add dialog. The registry search can take up to 45 s and the README fill up to 2 min:
 * the form stays usable meanwhile, and a newer Find (or README) answer wins over an older one.
 */
export function openAddDialog(deps: AddDialogDeps): HTMLDialogElement {
  const { client, projectId } = deps;
  const prefix = `int-mcpi-${++dialogs}`;
  const id = (part: string) => `${prefix}-${part}`;
  const usable = MCP_CLIS.filter((provider) => deps.providersOk.includes(provider));
  // The focus goes back here when the dialog closes, if the page did not draw it away.
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  // What the person chose (ticked boxes), apart from what the CLIs allow (disabled boxes), so a CLI
  // that the preview turned away comes back ticked once the form suits it again.
  const chosen = new Set<ProviderId>(deps.preselect ? [deps.preselect] : usable);
  const unsupported = new Map<ProviderId, string>();
  let problems: McpSpecProblem[] = [];
  let commands: McpPreview['commands'] = [];
  let previewError: string | null = null;
  let pending = false;
  let previewSeq = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Fields the person changed (or a fill set): only their problems show next to them. */
  const touched = new Set<FieldKey>();
  /** Where the form came from; it belongs to the fill that set it (hand edits after it keep it). */
  let source: McpInstallSource = 'form';
  let registryId: string | undefined;
  let installing = false;
  /** Every change to the form or the ticks; Install compares it with the install's. */
  let version = 0;
  /** The version a server was installed from: until the form changes, Install stays off, so it runs once. */
  let installedVersion: number | null = null;
  /**
   * An install in this dialog may have changed a CLI's list (a result other than skipped, or an
   * install call that failed, so nobody knows what ran): the page reloads its lists once it closes.
   */
  let changedAny = false;
  /** Changes the person made to the server's fields: a fill that answers after one leaves the form alone. */
  let edits = 0;
  let closed = false;
  let fillSeq = 0;
  let preset: McpPreset | null = null;
  let presetView: McpPresetView | null = null;
  let checkingUnity = false;
  let checkSeq = 0;
  let loadingPresets = false;
  let presetSeq = 0;
  let supabaseSeq = 0;
  let preparingSupabase = false;

  const dialog = h('dialog', { class: 'cai-dialog cai-dialog--wide int-mcpi', 'aria-labelledby': id('title') });
  const section = (title: string, ...children: Array<Node | null>) =>
    h('section', { class: 'int-mcpi__section' }, h('h3', { class: 'int-mcpi__sec' }, title), ...children);
  const fieldRow = (label: HTMLElement, ...control: Array<Node | null>) =>
    h('div', { class: 'int-mcpi__field' }, label, h('div', { class: 'int-mcpi__control' }, ...control));
  const labelFor = (forId: string, text: string) => h('label', { class: 'int-mcpi__label', for: forId }, text);
  const groupLabel = (labelId: string, text: string) => h('span', { class: 'int-mcpi__label', id: labelId }, text);
  const problemEls = new Map<FieldKey, HTMLElement>();
  const problemEl = (key: FieldKey) => {
    const el = h('p', { class: 'int-mcpi__problem', 'data-for': key, id: id(`${key}-problem`) });
    problemEls.set(key, el);
    return el;
  };
  const textInput = (key: FieldKey, attrs: Record<string, string | number> = {}) =>
    h('input', { type: 'text', id: id(key), 'data-field': key, maxlength: MAX_VALUE, autocomplete: 'off', spellcheck: 'false', 'aria-describedby': id(`${key}-problem`), ...attrs });

  // 1. Fill from a link or a name.
  const query = h('input', { type: 'text', class: 'int-mcpi__query', maxlength: MAX_QUERY, autocomplete: 'off', spellcheck: 'false', 'aria-label': m.integrations_mcp_install_query_label(), placeholder: m.integrations_mcp_install_query_placeholder() });
  const presetSelect = h('select', { class: 'int-mcpi__preset-select', id: id('preset'), disabled: true }, h('option', { value: '' }, m.integrations_mcp_preset_manual()));
  const presetStatus = h('p', { class: 'int-mcpi__note', role: 'status' }, m.integrations_mcp_preset_loading());
  const presetDetails = h('div', { class: 'int-mcpi__preset-details', hidden: true });
  const presetRefresh = h('button', { type: 'button', class: 'cai-button' }, m.integrations_mcp_preset_refresh());
  const unityCheck = h('button', { type: 'button', class: 'cai-button int-mcpi__verify', hidden: true }, m.integrations_mcp_preset_verify());
  const unityResult = h('p', { class: 'int-mcpi__note', role: 'status' });
  const supabaseRef = h('input', { type: 'text', class: 'int-mcpi__supabase-ref', id: id('supabase-ref'), maxlength: 100, autocomplete: 'off', spellcheck: 'false', 'aria-describedby': `${id('supabase-hint')} ${id('supabase-error')}` });
  const supabaseError = h('p', { class: 'int-mcpi__problem', id: id('supabase-error'), role: 'alert' });
  const supabasePrepare = h('button', { type: 'button', class: 'cai-button int-mcpi__supabase-prepare' }, m.integrations_mcp_supabase_prepare());
  const supabaseFields = h('div', { class: 'int-mcpi__supabase', hidden: true },
    fieldRow(labelFor(id('supabase-ref'), m.integrations_mcp_supabase_ref()), supabaseRef),
    h('p', { class: 'int-mcpi__note', id: id('supabase-hint') }, m.integrations_mcp_supabase_ref_hint()), supabaseError, supabasePrepare);
  const find = h('button', { type: 'button', class: 'cai-button' }, m.integrations_mcp_install_find());
  const fillStatus = h('p', { class: 'int-mcpi__status', role: 'status', 'aria-live': 'polite' });
  const hitList = h('ul', { class: 'int-mcpi__hits', 'aria-label': m.integrations_mcp_install_hits_label(), hidden: true });
  const readmeButton = h('button', { type: 'button', class: 'int-mcpi__readme', hidden: true }, m.integrations_mcp_install_readme());

  // 2. The form.
  const nameInput = textInput('name');
  const descriptionInput = textInput('description', { maxlength: MAX_DESCRIPTION, placeholder: m.integrations_mcp_install_optional(), spellcheck: 'true' });
  const radio = (name: string, value: string, text: string, className: string, checked: boolean) => {
    const input = h('input', { type: 'radio', name, value, class: className, checked });
    return { input, label: h('label', { class: 'int-mcpi__seg-option' }, input, h('span', {}, text)) };
  };
  const remote = radio(id('kind'), 'remote', m.integrations_mcp_install_kind_remote(), 'int-mcpi__kind', true);
  const local = radio(id('kind'), 'local', m.integrations_mcp_install_kind_local(), 'int-mcpi__kind', false);
  const urlInput = textInput('url', { placeholder: 'https://' }); // i18n-ignore: a URL scheme
  const commandInput = textInput('command', { placeholder: 'npx' }); // i18n-ignore: a command

  const headerRows: PairRow[] = [];
  const envRows: PairRow[] = [];
  const argRows: ArgRow[] = [];
  const headerList = h('div', { class: 'int-mcpi__rows', 'data-rows': 'headers', role: 'group', 'aria-labelledby': id('headers-label') });
  const argList = h('div', { class: 'int-mcpi__rows', 'data-rows': 'args', role: 'group', 'aria-labelledby': id('args-label') });
  const envList = h('div', { class: 'int-mcpi__rows', 'data-rows': 'env', role: 'group', 'aria-labelledby': id('env-label') });
  const addHeader = h('button', { type: 'button', class: 'int-mcpi__add-row' }, m.integrations_mcp_install_add_header());
  const addArg = h('button', { type: 'button', class: 'int-mcpi__add-row' }, m.integrations_mcp_install_add_arg());
  const addEnv = h('button', { type: 'button', class: 'int-mcpi__add-row' }, m.integrations_mcp_install_add_env());

  const remoteGroup = h('div', { class: 'int-mcpi__group' },
    fieldRow(labelFor(id('url'), m.integrations_mcp_install_field_url()), urlInput, problemEl('url')),
    fieldRow(groupLabel(id('headers-label'), m.integrations_mcp_install_field_headers()), headerList, addHeader, problemEl('headers')));
  const localGroup = h('div', { class: 'int-mcpi__group', hidden: true },
    fieldRow(labelFor(id('command'), m.integrations_mcp_install_field_command()), commandInput, problemEl('command')),
    fieldRow(groupLabel(id('args-label'), m.integrations_mcp_install_field_args()), argList, addArg),
    fieldRow(groupLabel(id('env-label'), m.integrations_mcp_install_field_env()), envList, addEnv, problemEl('env')));

  const cliBoxes = new Map<ProviderId, { input: HTMLInputElement; reason: HTMLElement }>();
  const checks = h('div', { class: 'int-mcpi__checks', role: 'group', 'aria-labelledby': id('into-label') }, ...MCP_CLIS.map((provider) => {
    const input = h('input', { type: 'checkbox', class: 'int-mcpi__cli', value: provider });
    const reason = h('span', { class: 'int-mcpi__cli-reason' });
    cliBoxes.set(provider, { input, reason });
    input.addEventListener('change', () => {
      if (input.checked) chosen.add(provider);
      else chosen.delete(provider);
      // Every usable CLI is previewed already, so a tick only changes what is shown and installed.
      version++;
      render();
    });
    return h('label', { class: 'int-mcpi__check' }, input, h('span', {}, CLI_NAME[provider]), reason);
  }));
  const scopeUser = radio(id('scope'), 'user', m.integrations_mcp_install_scope_user(), 'int-mcpi__scope-input', true);
  const scopeLocal = radio(id('scope'), 'local', m.integrations_mcp_install_scope_local(), 'int-mcpi__scope-input', false);
  const scopeField = h('div', { class: 'int-mcpi__field int-mcpi__scope' },
    groupLabel(id('scope-label'), m.integrations_mcp_install_field_scope()),
    h('div', { class: 'int-mcpi__control' }, h('div', { class: 'int-mcpi__seg', role: 'radiogroup', 'aria-labelledby': id('scope-label') }, scopeUser.label, scopeLocal.label)));
  // codex 0.155.0 starts a browser sign-in for a remote server that offers OAuth, and its add waits for it.
  const codexSignInNote = h('p', { class: 'int-mcpi__note int-mcpi__codex-signin', hidden: true }, m.integrations_mcp_install_codex_signin_note());

  // 3. The preview, and 4. the result.
  const previewBox = h('div', { class: 'int-mcpi__preview' });
  const resultTitle = h('h3', { class: 'int-mcpi__sec', hidden: true }, m.integrations_mcp_install_section_result());
  const results = h('div', { class: 'int-mcpi__results', role: 'status', 'aria-live': 'polite' });

  const cancel = h('button', { type: 'button', class: 'cai-button' }, m.common_cancel());
  const installButton = h('button', { type: 'button', class: 'cai-button cai-button--dark' }, m.integrations_mcp_install_button());
  installButton.disabled = true;

  dialog.append(
    h('h2', { id: id('title') }, m.integrations_mcp_install_title()),
    section(m.integrations_mcp_preset_title(),
      h('p', { class: 'int-mcpi__note' }, m.integrations_mcp_preset_note()),
      fieldRow(labelFor(id('preset'), m.integrations_mcp_preset_select()), presetSelect),
      presetStatus, presetDetails, supabaseFields, h('div', { class: 'int-mcpi__preset-actions' }, presetRefresh, unityCheck), unityResult),
    section(m.integrations_mcp_install_section_fill(),
      h('div', { class: 'int-mcpi__find' }, query, find),
      fillStatus,
      hitList,
      readmeButton),
    section(m.integrations_mcp_install_section_server(),
      fieldRow(labelFor(id('name'), m.integrations_mcp_install_field_name()), nameInput, problemEl('name')),
      fieldRow(labelFor(id('description'), m.integrations_mcp_install_field_description()), descriptionInput, problemEl('description')),
      fieldRow(groupLabel(id('kind-label'), m.integrations_mcp_install_field_kind()),
        h('div', { class: 'int-mcpi__seg', role: 'radiogroup', 'aria-labelledby': id('kind-label') }, remote.label, local.label)),
      remoteGroup,
      localGroup,
      h('p', { class: 'int-mcpi__note' }, m.integrations_mcp_install_secret_note()),
      fieldRow(groupLabel(id('into-label'), m.integrations_mcp_install_field_into()), checks),
      scopeField,
      codexSignInNote,
      problemEl('values')),
    section(m.integrations_mcp_install_section_preview(), previewBox, h('p', { class: 'int-mcpi__note' }, m.integrations_mcp_install_preview_note())),
    h('section', { class: 'int-mcpi__section int-mcpi__result' }, resultTitle, results),
    h('div', { class: 'cai-dialog__actions int-mcpi__actions' }, cancel, installButton));

  // ---- Rows ----

  const removeButton = (onRemove: () => void) => {
    const button = h('button', { type: 'button', class: 'int-mcpi__remove', 'aria-label': m.integrations_mcp_install_remove_row(), title: m.integrations_mcp_install_remove_row() }, icon('bx-x'));
    button.addEventListener('click', onRemove);
    return button;
  };
  const syncAddButtons = () => {
    addHeader.disabled = headerRows.length >= MAX_ROWS;
    addArg.disabled = argRows.length >= MAX_ROWS;
    addEnv.disabled = envRows.length >= MAX_ROWS;
  };

  /** A header or environment row: a name, and a value that is always a secret. */
  const addPair = (list: 'headers' | 'env', name = '', value = ''): PairRow => {
    const rows = list === 'headers' ? headerRows : envRows;
    const nameLabel = list === 'headers' ? m.integrations_mcp_install_header_name() : m.integrations_mcp_install_env_name();
    const nameEl = h('input', { type: 'text', class: 'int-mcpi__row-name', maxlength: MAX_VALUE, autocomplete: 'off', spellcheck: 'false', 'aria-label': nameLabel, placeholder: nameLabel });
    const valueEl = h('input', { type: 'password', class: 'int-mcpi__row-value', maxlength: MAX_VALUE, autocomplete: 'off', 'aria-label': m.integrations_mcp_install_value(), placeholder: m.integrations_mcp_install_value() });
    nameEl.value = name;
    valueEl.value = value;
    const row: PairRow = { el: h('div', { class: 'int-mcpi__row' }), name: nameEl, value: valueEl };
    row.el.append(nameEl, valueEl, removeButton(() => {
      rows.splice(rows.indexOf(row), 1);
      row.el.remove();
      syncAddButtons();
      edited(list);
      (list === 'headers' ? addHeader : addEnv).focus();
    }));
    for (const input of [nameEl, valueEl]) input.addEventListener('input', () => edited(list));
    rows.push(row);
    (list === 'headers' ? headerList : envList).appendChild(row.el);
    syncAddButtons();
    return row;
  };

  /** An argument row, with a lock that makes it a secret (a password input, masked in the preview). */
  const addArgument = (value = '', secret = false): ArgRow => {
    const valueEl = h('input', { type: secret ? 'password' : 'text', class: 'int-mcpi__row-value', maxlength: MAX_VALUE, autocomplete: 'off', spellcheck: 'false', 'aria-label': m.integrations_mcp_install_argument(), placeholder: m.integrations_mcp_install_argument() });
    valueEl.value = value;
    const lock = h('button', { type: 'button', class: 'int-mcpi__lock', 'aria-label': m.integrations_mcp_install_secret_argument(), title: m.integrations_mcp_install_secret_argument() });
    const row: ArgRow = { el: h('div', { class: 'int-mcpi__row' }), value: valueEl, lock, secret };
    const showLock = () => {
      lock.setAttribute('aria-pressed', String(row.secret));
      lock.replaceChildren(icon(row.secret ? 'bx-lock-alt' : 'bx-lock-open-alt'));
      valueEl.type = row.secret ? 'password' : 'text';
    };
    lock.addEventListener('click', () => {
      row.secret = !row.secret;
      // A secret is never shown again once typed: unlocking it starts the argument empty.
      if (!row.secret) valueEl.value = '';
      showLock();
      edited('args');
    });
    showLock();
    row.el.append(valueEl, lock, removeButton(() => {
      argRows.splice(argRows.indexOf(row), 1);
      row.el.remove();
      syncAddButtons();
      edited('args');
      addArg.focus();
    }));
    valueEl.addEventListener('input', () => edited('args'));
    argRows.push(row);
    argList.appendChild(row.el);
    syncAddButtons();
    return row;
  };

  // A new row is an edit too: a late fill would take it away.
  addHeader.addEventListener('click', () => {
    edits++;
    addPair('headers').name.focus();
  });
  addEnv.addEventListener('click', () => {
    edits++;
    addPair('env').name.focus();
  });
  addArg.addEventListener('click', () => {
    edits++;
    addArgument().value.focus();
  });

  // ---- The spec ----

  const kind = (): McpServerSpec['kind'] => (local.input.checked ? 'local' : 'remote');
  const claudeScope = (): 'user' | 'local' => (scopeLocal.input.checked ? 'local' : 'user');
  const blank = (row: PairRow) => row.name.value.trim() === '' && row.value.value === '';

  /**
   * The spec as the form says it. For a preview, every filled secret is the placeholder and an unset
   * one stays '' (R25); rows left wholly empty and empty arguments are left out of both.
   */
  const readSpec = (forPreview: boolean): McpServerSpec => {
    const secret = (value: string) => (forPreview && value !== '' ? MCP_SECRET_PLACEHOLDER : value);
    const pairs = (rows: PairRow[]) => rows.filter((row) => !blank(row)).map((row) => ({ name: row.name.value.trim(), value: secret(row.value.value) }));
    const description = descriptionInput.value.trim();
    const spec: McpServerSpec = { name: nameInput.value.trim(), ...(description ? { description } : {}), kind: kind() };
    if (spec.kind === 'remote') {
      const url = urlInput.value.trim();
      spec.url = forPreview ? previewUrl(url).url : url;
      spec.headers = pairs(headerRows);
    } else {
      spec.command = commandInput.value.trim();
      spec.args = argRows.filter((row) => row.value.value !== '').map((row) => (row.secret ? { value: secret(row.value.value), secret: true } : { value: row.value.value }));
      spec.env = pairs(envRows);
    }
    return spec;
  };

  /** The CLIs the install goes to: ticked, ready, and able to take this server. */
  const ticked = (): ProviderId[] => MCP_CLIS.filter((provider) => chosen.has(provider) && usable.includes(provider) && !unsupported.has(provider) && (!preset || preset.providers.includes(provider)));
  const commandOf = (provider: ProviderId) => commands.find((command) => command.provider === provider);

  const canInstall = () => {
    const into = ticked();
    return !pending && !installing && !preparingSupabase && (!preset || (!loadingPresets && preset.spec !== null)) && installedVersion !== version && previewError === null && problems.length === 0
      && into.length > 0 && into.every((provider) => Boolean(commandOf(provider)?.command));
  };

  const unavailableText = (provider: ProviderId): string => {
    const state = deps.unavailable?.[provider];
    return state === 'check_failed' ? m.setup_auth_check_failed() : state === 'not_signed_in' ? m.integrations_mcp_not_signed_in() : state === 'not_installed' ? m.integrations_mcp_not_installed() : m.integrations_mcp_install_cli_unavailable();
  };

  const fieldInputs: Partial<Record<FieldKey, HTMLInputElement>> = { name: nameInput, description: descriptionInput, url: urlInput, command: commandInput };

  /** What else a CLI's install changes, shown under its command: Antigravity's grant (mcpInstall.ts on the server), Codex's config file. */
  const sideEffect = (provider: ProviderId): string | null =>
    provider === 'antigravity' ? m.integrations_mcp_install_preview_agy_grant({ name: nameInput.value.trim() })
      : provider === 'codex' ? m.integrations_mcp_install_preview_codex_config()
        : null;

  /** Draws everything that follows from the state: the boxes, the problems, the preview lines and Install. */
  const render = () => {
    // While it installs, the dialog stays: its results are the only word on what ran.
    cancel.disabled = installing;
    presetSelect.disabled = installing || loadingPresets || presetSelect.options.length < 2;
    presetRefresh.disabled = installing || loadingPresets;
    unityCheck.disabled = installing || loadingPresets || checkingUnity || presetView?.unity.status !== 'available';
    supabaseRef.disabled = installing;
    supabasePrepare.disabled = installing || loadingPresets || preparingSupabase || !supabaseRef.value.trim();
    supabasePrepare.textContent = preparingSupabase ? m.integrations_mcp_supabase_preparing() : m.integrations_mcp_supabase_prepare();
    for (const provider of MCP_CLIS) {
      const { input, reason } = cliBoxes.get(provider)!;
      const why = usable.includes(provider) ? preset && !preset.providers.includes(provider) ? m.integrations_mcp_preset_client_unsupported() : unsupported.get(provider) ?? '' : unavailableText(provider);
      input.disabled = why !== '';
      input.checked = why === '' && chosen.has(provider);
      reason.textContent = why;
    }
    const into = ticked();
    scopeField.hidden = !into.includes('claude-code');
    codexSignInNote.hidden = !(kind() === 'remote' && into.includes('codex'));

    for (const [key, el] of problemEls) {
      const shown = key === 'values' ? touched.size > 0 : touched.has(key);
      const texts = shown ? problems.filter((problem) => PROBLEM_FIELD[problem] === key).map((problem) => PROBLEM_TEXT[problem]()) : [];
      el.textContent = texts.join(' ');
      const control = fieldInputs[key];
      if (texts.length) control?.setAttribute('aria-invalid', 'true');
      else control?.removeAttribute('aria-invalid');
    }

    previewBox.classList.toggle('is-pending', pending);
    previewBox.setAttribute('aria-busy', String(pending));
    if (!into.length) previewBox.replaceChildren(h('p', { class: 'int-mcpi__empty' }, m.integrations_mcp_install_preview_none()));
    else if (!touched.size) previewBox.replaceChildren(h('p', { class: 'int-mcpi__empty' }, m.integrations_mcp_install_preview_fill()));
    else if (previewError !== null) previewBox.replaceChildren(h('p', { class: 'int-mcpi__why' }, previewError));
    else {
      const why = problems.map((problem) => PROBLEM_TEXT[problem]()).join(' · ');
      previewBox.replaceChildren(...into.map((provider) => {
        const command = commandOf(provider)?.command;
        const note = command ? sideEffect(provider) : null;
        return h('div', { class: `int-mcpi__line${command ? '' : ' is-blocked'}` },
          h('span', { class: 'int-mcpi__line-cli' }, CLI_NAME[provider]),
          command ? h('code', {}, command) : h('span', { class: 'int-mcpi__why' }, why),
          note ? h('span', { class: 'int-mcpi__line-note' }, note) : null);
      }));
    }
    installButton.disabled = !canInstall();
  };

  const runPreview = async (mine: number) => {
    if (!usable.length) {
      problems = [];
      commands = [];
      pending = false;
      render();
      return;
    }
    // Every usable CLI, ticked or not, so a CLI that cannot take this server is known before it is ticked.
    // A description over the runtime's limit would be refused whole; it is worded here instead.
    const { description, ...rest } = readSpec(true);
    const tooLong = (description?.length ?? 0) > MAX_DESCRIPTION;
    const spec: McpServerSpec = { ...rest, ...(description && !tooLong ? { description } : {}), claudeScope: claudeScope() };
    // The part of the URL the preview does not get is checked here, as the install's check would.
    const { hidden } = rest.kind === 'remote' ? previewUrl(urlInput.value.trim()) : { hidden: '' };
    const local = new Set<McpSpecProblem>(tooLong ? ['description_too_long'] : []);
    if (URL_REFUSED.test(hidden)) local.add('url');
    if (CONTROL_CHARS.test(hidden)) local.add('control_chars');
    try {
      const answer = await client.previewMcpInstall(spec, usable);
      if (mine !== previewSeq || closed) return;
      problems = [...new Set([...answer.problems, ...local])];
      commands = answer.commands;
      previewError = null;
      unsupported.clear();
      for (const command of answer.commands) if (!command.support.ok) unsupported.set(command.provider, command.support.message);
    } catch (err) {
      if (mine !== previewSeq || closed) return;
      problems = [];
      commands = [];
      previewError = errorMessage(err);
    }
    pending = false;
    render();
  };

  /** A change to the form: the preview is out of date until its new answer, and Install waits for it. */
  const schedulePreview = () => {
    clearTimeout(timer);
    const mine = ++previewSeq;
    pending = true;
    render();
    timer = setTimeout(() => void runPreview(mine), PREVIEW_DELAY_MS);
  };
  function changed(key: FieldKey | null): void {
    if (key) touched.add(key);
    version++;
    schedulePreview();
  }
  /** A change the person made to the server's fields. A form they emptied is theirs again: no fill made it. */
  function edited(key: FieldKey | null): void {
    edits++;
    // An edited server is a custom connection; it must not keep the read-only recipe's claims.
    if (preset?.id === 'supabase') clearPreset();
    if ([nameInput, descriptionInput, urlInput, commandInput].every((input) => input.value.trim() === '')) forgetSource();
    changed(key);
  }
  const forgetSource = () => {
    source = 'form';
    registryId = undefined;
  };

  nameInput.addEventListener('input', () => edited('name'));
  descriptionInput.addEventListener('input', () => edited('description'));
  urlInput.addEventListener('input', () => edited('url'));
  commandInput.addEventListener('input', () => edited('command'));
  const showKind = () => {
    remoteGroup.hidden = kind() !== 'remote';
    localGroup.hidden = kind() !== 'local';
  };
  for (const input of [remote.input, local.input]) {
    input.addEventListener('change', () => {
      showKind();
      edited(null);
    });
  }
  for (const input of [scopeUser.input, scopeLocal.input]) input.addEventListener('change', () => changed(null));

  // ---- Filling ----

  /** Puts a spec into the form for review; what it does not say is emptied. Secrets come empty. */
  const fillForm = (spec: McpServerSpec) => {
    nameInput.value = spec.name ?? '';
    descriptionInput.value = spec.description ?? '';
    (spec.kind === 'local' ? local : remote).input.checked = true;
    urlInput.value = spec.url ?? '';
    commandInput.value = spec.command ?? '';
    if (spec.claudeScope) (spec.claudeScope === 'local' ? scopeLocal : scopeUser).input.checked = true;
    for (const rows of [headerRows, envRows, argRows]) rows.splice(0).forEach((row) => row.el.remove());
    for (const header of spec.headers ?? []) addPair('headers', header.name, header.value);
    for (const arg of spec.args ?? []) addArgument(arg.value, arg.secret ?? false);
    for (const variable of spec.env ?? []) addPair('env', variable.name, variable.value);
    showKind();
    // Every field was set: its problems show at once.
    for (const key of ['name', 'description', 'url', 'headers', 'command', 'args', 'env'] as const) touched.add(key);
    changed(null);
  };

  const presetDescriptions = {
    unity: m.integrations_mcp_preset_unity,
    'unity-coplay': m.integrations_mcp_preset_coplay,
    blender: m.integrations_mcp_preset_blender,
    figma: m.integrations_mcp_preset_figma,
    sentry: m.integrations_mcp_preset_sentry,
    github: m.integrations_mcp_preset_github,
    supabase: m.integrations_mcp_preset_supabase,
    cloudflare: m.integrations_mcp_preset_cloudflare,
  };
  const unitySetupText = {
    not_unity: m.integrations_mcp_preset_not_unity,
    unsupported: m.integrations_mcp_preset_unsupported,
    unreadable: m.integrations_mcp_preset_unreadable,
    cli_missing: m.integrations_mcp_preset_cli_missing,
    pipeline_missing: m.integrations_mcp_preset_pipeline_missing,
    available: m.integrations_mcp_preset_available,
  };
  const drawPreset = () => {
    presetDetails.hidden = !preset;
    unityCheck.hidden = preset?.id !== 'unity';
    supabaseFields.hidden = preset?.id !== 'supabase';
    presetDetails.replaceChildren();
    if (!preset || !presetView) return;
    presetDetails.append(h('p', {}, presetDescriptions[preset.id]()),
      h('p', { class: 'int-mcpi__note' }, m.integrations_mcp_preset_project({ path: presetView.projectPath })),
      h('a', { href: preset.docsUrl, target: '_blank', rel: 'noopener noreferrer' }, m.integrations_mcp_preset_docs())); // i18n-ignore: link relationship tokens
    if (preset.id === 'unity') {
      if (presetView.unity.version) presetDetails.append(h('p', {}, m.integrations_mcp_preset_version({ version: presetView.unity.version })));
      presetDetails.append(h('p', {}, unitySetupText[presetView.unity.status]()));
    }
    if (preset.id === 'blender' && !preset.spec) presetDetails.append(h('p', {}, m.integrations_mcp_preset_uvx_missing()));
    if (preset.id === 'github' && !preset.spec) presetDetails.append(h('p', {}, m.integrations_mcp_preset_github_missing()));
  };
  const clearPreset = () => {
    supabaseSeq++; preparingSupabase = false; supabaseError.textContent = '';
    preset = null; presetSelect.value = ''; checkSeq++; unityResult.textContent = ''; drawPreset();
  };
  const selectPreset = () => {
    if (installing) return;
    supabaseSeq++; preparingSupabase = false; supabaseError.textContent = '';
    fillSeq++; edits++; checkSeq++; unityResult.textContent = ''; forgetSource();
    preset = presetView?.presets.find(item => item.id === presetSelect.value) ?? null;
    // Blender's add-on expects one connected client at a time. Keep an existing CLI choice.
    if (preset?.id === 'blender') {
      const first = usable.find(provider => chosen.has(provider)) ?? usable[0];
      chosen.clear();
      if (first) chosen.add(first);
    }
    if (preset) {
      fillForm(preset.spec ?? { name: '', kind: 'remote', claudeScope: 'local' });
      // A missing prerequisite has its own explanation; blank fields are not user input errors.
      if (!preset.spec) { touched.clear(); render(); }
    } else changed(null);
    drawPreset();
  };
  presetSelect.addEventListener('change', selectPreset);
  supabaseRef.addEventListener('input', () => {
    supabaseSeq++; preparingSupabase = false; supabaseError.textContent = ''; edits++;
    if (preset?.id !== 'supabase') return;
    preset = { ...preset, spec: null };
    fillForm({ name: '', kind: 'remote', claudeScope: 'local' }); touched.clear(); render();
  });
  supabasePrepare.addEventListener('click', async () => {
    if (installing || preparingSupabase || loadingPresets || preset?.id !== 'supabase') return;
    const mine = ++supabaseSeq;
    const ref = supabaseRef.value.trim();
    preset = { ...preset, spec: null };
    preparingSupabase = true; supabaseError.textContent = ''; render();
    try {
      const spec = await client.prepareSupabaseMcp(projectId, ref);
      if (closed || mine !== supabaseSeq || preset?.id !== 'supabase') return;
      preset = { ...preset, spec }; fillForm(spec);
    } catch (error) {
      if (!closed && mine === supabaseSeq) supabaseError.textContent = errorMessage(error);
    } finally {
      if (!closed && mine === supabaseSeq) { preparingSupabase = false; render(); }
    }
  });
  const loadPresets = async () => {
    const mine = ++presetSeq;
    const before = edits;
    const wasBlocked = preset !== null && preset.spec === null;
    loadingPresets = true; checkSeq++; unityResult.textContent = ''; render();
    supabaseSeq++; preparingSupabase = false;
    presetStatus.textContent = m.integrations_mcp_preset_loading();
    try {
      const view = await client.mcpPresets(projectId);
      if (closed || mine !== presetSeq) return;
      presetView = view;
      presetSelect.replaceChildren(h('option', { value: '' }, m.integrations_mcp_preset_manual()), ...view.presets.map(item => h('option', { value: item.id }, item.name)));
      if (!preset && deps.initialPreset && !deps.initialSpec && edits === 0 && before === 0) {
        presetSelect.value = deps.initialPreset; selectPreset();
      }
      if (preset) {
        preset = view.presets.find(item => item.id === preset!.id) ?? null;
        presetSelect.value = preset?.id ?? '';
        if (wasBlocked && preset?.spec && edits === before) fillForm(preset.spec);
      }
      presetStatus.textContent = '';
      drawPreset();
    } catch {
      if (!closed && mine === presetSeq) {
        presetView = null;
        if (preset) preset = { ...preset, spec: null };
        presetSelect.replaceChildren(h('option', { value: '' }, m.integrations_mcp_preset_manual()), ...(preset ? [h('option', { value: preset.id, selected: true }, preset.name)] : []));
        presetDetails.replaceChildren();
        presetStatus.textContent = m.integrations_mcp_preset_failed();
      }
    } finally { if (!closed && mine === presetSeq) { loadingPresets = false; render(); } }
  };
  presetRefresh.addEventListener('click', () => { if (!installing) void loadPresets(); });
  unityCheck.addEventListener('click', async () => {
    if (checkingUnity || installing || preset?.id !== 'unity') return;
    const mine = ++checkSeq;
    checkingUnity = true; render(); unityResult.textContent = m.integrations_mcp_preset_checking();
    const messages = { editor_detected: m.integrations_mcp_preset_editor_detected, not_running: m.integrations_mcp_preset_not_running, unavailable: m.integrations_mcp_preset_check_unavailable, failed: m.integrations_mcp_preset_check_failed };
    try {
      const result = await client.checkUnityEditor(projectId);
      if (!closed && mine === checkSeq) unityResult.textContent = messages[result.status]();
    } catch { if (!closed && mine === checkSeq) unityResult.textContent = m.integrations_mcp_preset_check_failed(); }
    finally { checkingUnity = false; if (!closed) render(); }
  });

  const say = (text: string, tone: 'info' | 'error' = 'info') => {
    fillStatus.textContent = text;
    fillStatus.classList.toggle('is-error', tone === 'error');
  };

  let hits: McpRegistryHit[] = [];
  let selectedHit = -1;
  let selectedOption = 0;
  let hitViews: Array<{ button: HTMLButtonElement; options: HTMLElement; optionButtons: HTMLButtonElement[] }> = [];
  /** The text the last Find searched for: the README button reads that link. */
  let lastQuery = '';

  /** Marks the picked hit and option in place, so the button the person used keeps the focus. */
  const showSelection = () => hitViews.forEach((view, index) => {
    view.button.setAttribute('aria-pressed', String(index === selectedHit));
    view.options.hidden = index !== selectedHit || view.optionButtons.length < 2;
    view.optionButtons.forEach((button, option) => button.setAttribute('aria-pressed', String(index === selectedHit && option === selectedOption)));
  });

  /** Fills the form from a hit. It is the newest fill: an older Find or README answer is dropped. */
  const pick = (index: number, option = preferredOption(hits[index]!)) => {
    clearPreset();
    const hit = hits[index]!;
    fillSeq++;
    readmeButton.disabled = false;
    selectedHit = index;
    selectedOption = option;
    fillForm(hit.options[option]?.spec ?? { name: hit.name, description: hit.description, kind: kind() });
    source = 'registry';
    registryId = hit.id;
    showSelection();
    say(m.integrations_mcp_install_filled());
  };

  const renderHits = () => {
    hitViews = hits.map((hit, index) => {
      const kinds = [...new Set(hit.options.map((option) => OPTION_KIND[option.kind]()))].join(' · ');
      // A single option shows what it runs here; several show it on their own buttons.
      const only = hit.options.length === 1 ? optionDetail(hit.options[0]!) : '';
      const button = h('button', { type: 'button', class: 'int-mcpi__hit' },
        h('span', { class: 'int-mcpi__hit-name' }, hit.name),
        kinds ? h('span', { class: 'int-mcpi__hit-kinds' }, kinds) : null,
        hit.description ? h('span', { class: 'int-mcpi__hit-description' }, hit.description) : null,
        only ? h('span', { class: 'int-mcpi__hit-detail' }, only) : null);
      button.addEventListener('click', () => pick(index));
      const optionButtons = hit.options.length < 2 ? [] : hit.options.map((option, optionIndex) => {
        const optionButton = h('button', { type: 'button', class: 'int-mcpi__option' },
          h('span', { class: 'int-mcpi__option-kind' }, OPTION_KIND[option.kind]()),
          h('span', { class: 'int-mcpi__option-detail' }, optionDetail(option)));
        optionButton.addEventListener('click', () => pick(index, optionIndex));
        return optionButton;
      });
      const options = h('div', { class: 'int-mcpi__options', role: 'group', 'aria-label': m.integrations_mcp_install_options_label(), hidden: true }, ...optionButtons);
      return { button, options, optionButtons };
    });
    hitList.replaceChildren(...hitViews.map((view) => h('li', {}, view.button, view.options)));
    hitList.hidden = !hits.length;
    showSelection();
  };

  const clearHits = () => {
    hits = [];
    selectedHit = -1;
    renderHits();
  };

  /** A Find that fills nothing (no hits, no answer, or an answer after the person's edits): the form is no longer the registry's. */
  const runFind = async () => {
    clearPreset();
    const typed = query.value.trim();
    if (!typed) {
      query.focus();
      return;
    }
    const found = findText(typed);
    const mine = ++fillSeq;
    clearHits();
    readmeButton.hidden = true;
    readmeButton.disabled = false;
    if (!found) {
      // An install line (or anything holding a secret) goes nowhere: the form takes it.
      lastQuery = '';
      forgetSource();
      say(m.integrations_mcp_install_find_unsearchable());
      return;
    }
    const { text, github } = found;
    const editsBefore = edits;
    lastQuery = text;
    say(m.integrations_mcp_install_searching());
    try {
      const answer = await client.searchMcpRegistry(text);
      if (mine !== fillSeq || closed) return;
      readmeButton.hidden = !github;
      if ('error' in answer) {
        forgetSource();
        // Only a GitHub repository has a README to read instead.
        say(github ? m.integrations_mcp_install_registry_down() : m.integrations_mcp_install_registry_down_form(), 'error');
        return;
      }
      hits = answer.hits.slice(0, MAX_HITS);
      renderHits();
      if (!hits.length) {
        forgetSource();
        // A GitHub link has the README to try; anything else has only the form.
        say(github ? '' : m.integrations_mcp_install_nothing_found());
        return;
      }
      if (edits !== editsBefore) {
        // The person changed the form while it searched: their fields stay, and a hit fills only when picked.
        forgetSource();
        say(m.integrations_mcp_install_late_find());
        return;
      }
      pick(0);
    } catch (err) {
      if (mine === fillSeq && !closed) say(errorMessage(err), 'error');
    }
  };

  const runReadme = async () => {
    clearPreset();
    if (!lastQuery) return;
    const mine = ++fillSeq;
    const editsBefore = edits;
    readmeButton.disabled = true;
    say(m.integrations_mcp_install_reading_readme());
    try {
      const answer = await client.readmeFillMcp(projectId, lastQuery);
      if (mine !== fillSeq || closed) return;
      if ('error' in answer) {
        say(README_ERROR[answer.error]?.() ?? answer.error, 'error');
        return;
      }
      if (edits !== editsBefore) {
        say(m.integrations_mcp_install_late_readme());
        return;
      }
      clearHits();
      fillForm(answer.spec);
      source = 'readme';
      registryId = undefined;
      say(m.integrations_mcp_install_filled());
    } catch (err) {
      if (mine === fillSeq && !closed) say(errorMessage(err), 'error');
    } finally {
      if (mine === fillSeq) readmeButton.disabled = false;
    }
  };

  find.addEventListener('click', () => void runFind());
  query.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    void runFind();
  });
  readmeButton.addEventListener('click', () => void runReadme());

  // ---- Installing ----

  const showResults = (answer: McpInstallResult[], spec: McpServerSpec) => {
    const lines = answer.map((result) => {
      const outcome = OUTCOME[result.outcome] ?? OUTCOME.skipped;
      return h('li', { class: 'int-mcpi__result-line' },
        h('span', { class: `kb-pill kb-pill--${outcome.tone}` }, h('span', { 'aria-hidden': 'true' }, `${outcome.mark} `), CLI_NAME[result.provider] ?? result.provider),
        h('span', { class: 'int-mcpi__outcome' }, outcome.text()),
        result.reason ? h('span', { class: 'int-mcpi__reason' }, result.reason) : null);
    });
    // A remote server may want a sign-in, which only the CLI itself can do.
    const signIns = spec.kind !== 'remote' ? [] : answer.filter((result) => result.outcome === 'installed').flatMap((result) =>
      result.provider === 'claude-code' ? [m.integrations_mcp_signin_claude()] : result.provider === 'codex' ? [m.integrations_mcp_signin_codex({ name: spec.name })] : []);
    results.replaceChildren(
      h('ul', {}, ...lines),
      ...(signIns.length ? [h('div', { class: 'int-mcpi__signin' }, h('p', {}, m.integrations_mcp_install_signin_lead()), ...signIns.map((text) => h('p', {}, text)))] : []));
    for (const result of answer.filter(item => item.outcome === 'installed')) {
      const next = h('button', { type: 'button', class: 'cai-button int-mcpi__finish' }, m.integrations_mcp_preset_finish({ cli: CLI_NAME[result.provider] }));
      next.addEventListener('click', () => {
        const destination = `#/integrations/mcp-${result.provider}`;
        // Navigation reloads the listings; when already here, the close callback must refresh them.
        if (location.hash !== destination) changedAny = false;
        dialog.close(); location.hash = destination;
      });
      results.append(next);
    }
  };

  const runInstall = async () => {
    if (!canInstall()) return;
    const providers = ticked();
    const spec = readSpec(false);
    if (providers.includes('claude-code')) spec.claudeScope = claudeScope();
    const from = version;
    installing = true;
    render();
    resultTitle.hidden = false;
    // One request installs into every CLI in turn, each listing its servers first: no CLI's progress is known before the answer.
    results.replaceChildren(
      h('p', { class: 'int-mcpi__installing' }, m.integrations_mcp_install_installing()),
      h('p', { class: 'int-mcpi__installing' }, m.integrations_mcp_install_installing_slow()));
    try {
      const answer = await client.installMcp(projectId, { spec, providers, source, ...(registryId ? { registryId } : {}) });
      const installed = answer.some((result) => result.outcome === 'installed');
      changedAny ||= answer.some((result) => result.outcome !== 'skipped');
      // Once something is installed, Install waits for a change since the install began (one made while
      // it ran counts); when nothing was, it can be tried again as it is.
      installedVersion = installed ? from : null;
      if (!closed) {
        cancel.textContent = m.common_close();
        showResults(answer, spec);
      }
    } catch (err) {
      changedAny = true;
      if (!closed) results.replaceChildren(h('p', { class: 'cai-error' }, errorMessage(err)));
    } finally {
      installing = false;
      // A dialog closed while it ran (Escape the browser did not hold back) tells the page now.
      if (closed) deps.onDone(changedAny);
      else render();
    }
  };
  installButton.addEventListener('click', () => void runInstall());

  // ---- Closing ----

  cancel.addEventListener('click', () => {
    if (!installing) dialog.close();
  });
  dialog.addEventListener('cancel', (event) => {
    if (installing) event.preventDefault();
  });
  dialog.addEventListener('close', () => {
    closed = true;
    clearTimeout(timer);
    for (const input of dialog.querySelectorAll<HTMLInputElement>('input[type="password"]')) input.value = '';
    dialog.remove();
    if (opener?.isConnected) opener.focus();
    if (!installing) deps.onDone(changedAny);
  });

  document.body.appendChild(dialog);
  dialog.showModal();
  if (deps.initialSpec) fillForm({ kind: 'remote', name: deps.initialSpec.name, url: deps.initialSpec.url });
  query.focus();
  schedulePreview();
  void loadPresets();
  return dialog;
}

// ---- The Tools dialog ----

export interface ToolsDialogDeps {
  client: OrqestriaClient;
  projectId: string;
  provider: ProviderId;
  /** The server's name as its CLI lists it; one the tool routes take (TOOL_POLICY_NAME). */
  server: string;
  /** The row's Tools button: the focus goes back to it when the dialog closes. */
  opener?: HTMLElement;
  /** Called once the dialog closed. */
  onClose?: () => void;
}

const TOOL_MODES: ReadonlyArray<{ mode: McpToolMode; text: () => string }> = [
  { mode: 'all', text: m.integrations_mcp_tools_mode_all },
  { mode: 'read_only', text: m.integrations_mcp_tools_mode_read_only },
  { mode: 'choose', text: m.integrations_mcp_tools_mode_choose },
];

/** The reasons the failure note gives; a switched-off server has a note of its own. */
const LOAD_ERROR: Record<Exclude<McpLoadToolsError, 'switched_off'>, () => string> = {
  timeout: m.integrations_mcp_tools_error_timeout,
  auth: m.integrations_mcp_tools_error_auth,
  failed: m.integrations_mcp_tools_error_failed,
  not_supported: m.integrations_mcp_tools_error_not_supported,
  not_approved: m.integrations_mcp_tools_error_not_approved,
};

const readOnlyText = ({ readOnly }: McpListedTool): string =>
  readOnly === true ? m.integrations_mcp_tools_read_only_yes() : readOnly === false ? m.integrations_mcp_tools_read_only_no() : m.integrations_mcp_tools_read_only_unknown();

const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => a.size === b.size && [...a].every((item) => b.has(item));

let toolDialogs = 0;

/**
 * Opens the Tools dialog of one server of a CLI in this project. It reads the server's policy first;
 * "Load tools" lists the tools (a listing has 20 s, after up to 30 s for the definition of a Codex
 * server, so up to a minute) and keeps the listing.
 * Read-only tools needs a listing in which some tool says it is read-only, Choose any listing; a
 * listing that failed leaves only All tools (or the earlier listing, which stays), and why is read
 * out (an alert region). Save sends the mode, and in Choose exactly the tools switched on; the
 * dialog then says Saved and shows what the runtime answered, with its notes (an Antigravity grant
 * of the person's own that allows more).
 * An answer that comes after the dialog closed changes nothing.
 *
 * Codex limits a server's tools per run only for a name that is a bare TOML key. Every name this
 * dialog opens for is one (TOOL_POLICY_NAME), so there is no note for the other case.
 */
export function openToolsDialog(deps: ToolsDialogDeps): HTMLDialogElement {
  const { client, projectId, provider, server } = deps;
  const prefix = `int-mcpi-tools-${++toolDialogs}`;
  const opener = deps.opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);

  /** What the runtime said last; null before its first answer, and while the policy could not be read. */
  let view: McpToolPolicyView | null = null;
  /** The mode the person picked; the saved one until they pick another. */
  let mode: McpToolMode = 'all';
  /** The switches of Choose; null until Choose is shown, which starts from what the mode before allowed. */
  let chosen: Set<string> | null = null;
  let busy: 'view' | 'load' | 'save' | null = 'view';
  /** Why the last Load listed nothing. */
  let loadError: McpLoadToolsError | null = null;
  /** What the dialog shows was just saved. */
  let saved = false;
  let closed = false;

  const dialog = h('dialog', { class: 'cai-dialog int-mcpi-tools', 'aria-labelledby': `${prefix}-title` });
  // The focus waits on the title until the policy is read.
  const title = h('h2', { id: `${prefix}-title`, tabindex: '-1' }, m.integrations_mcp_tools_title({ name: server, cli: CLI_NAME[provider] }));
  const modeInputs = TOOL_MODES.map(({ mode: value, text }) => {
    const input = h('input', { type: 'radio', name: `${prefix}-mode`, value, class: 'int-mcpi-tools__mode' });
    input.addEventListener('change', () => {
      if (input.checked) pickMode(value);
    });
    return { value, input, label: h('label', { class: 'int-mcpi__seg-option' }, input, h('span', {}, text())) };
  });
  const modes = h('div', { class: 'int-mcpi__seg', role: 'radiogroup', 'aria-label': m.integrations_mcp_tools_mode_label(), 'aria-describedby': `${prefix}-why` }, ...modeInputs.map((option) => option.label));
  const why = h('p', { class: 'int-mcpi-tools__why', id: `${prefix}-why` });
  const listed = h('span', { class: 'int-mcpi-tools__listed' });
  const load = h('button', { type: 'button', class: 'cai-button int-mcpi-tools__load' }, m.integrations_mcp_tools_load());
  const status = h('p', { class: 'int-mcpi-tools__status', role: 'status', 'aria-live': 'polite' });
  const error = h('p', { class: 'cai-error int-mcpi-tools__error', role: 'alert' });
  const body = h('div', { class: 'int-mcpi-tools__body' });
  /** The notes about Antigravity's grants, drawn again with every change. */
  const grantNotes = h('div', { class: 'int-mcpi-tools__grants' });
  // A failed listing is read out as it comes: its sentence goes into a live region that is always there,
  // and is put in only when it changes, so drawing again does not read it out again.
  const failureBox = h('div', { class: 'int-mcpi-tools__alert', role: 'alert' });
  let failureShown = '';
  const cancel = h('button', { type: 'button', class: 'cai-button' }, m.common_cancel());
  const save = h('button', { type: 'button', class: 'cai-button cai-button--dark' }, m.common_save());

  dialog.append(
    title,
    h('div', { class: 'int-mcpi-tools__bar' }, modes, h('div', { class: 'int-mcpi-tools__listing' }, listed, load)),
    why,
    status,
    error,
    body,
    h('div', { class: 'int-mcpi-tools__notes' },
      grantNotes,
      failureBox,
      h('p', { class: 'int-mcpi-tools__note int-mcpi-tools__note--foot' }, m.integrations_mcp_tools_footnote())),
    h('div', { class: 'cai-dialog__actions int-mcpi-tools__actions' }, cancel, save));

  // ---- What the runtime's answers give ----

  const tools = (): McpListedTool[] => view?.policy?.tools ?? [];
  const hasListing = (): boolean => Boolean(view?.policy?.listedAt);
  const readOnlyAvailable = (): boolean => hasListing() && tools().some((tool) => tool.readOnly === true);
  const available = (value: McpToolMode): boolean => view !== null && (value === 'all' || (value === 'read_only' ? readOnlyAvailable() : hasListing()));
  const savedMode = (): McpToolMode => view?.policy?.mode ?? 'all';
  /** The saved choice, as far as the listing still has its tools (the runtime counts no others). */
  const savedChoice = (): Set<string> => {
    const names = new Set(tools().map((tool) => tool.name));
    return new Set(view?.policy?.mode === 'choose' ? view.policy.allowed.filter((name) => names.has(name)) : []);
  };
  /** Whether a mode lets a tool run: All every tool, Read-only those that say so, Choose those switched on. */
  const allows = (value: McpToolMode, tool: McpListedTool): boolean =>
    value === 'all' || (value === 'read_only' ? tool.readOnly === true : Boolean(chosen?.has(tool.name)));
  const changed = (): boolean => mode !== savedMode() || (mode === 'choose' && !sameSet(chosen ?? new Set(), savedChoice()));

  /**
   * Takes an answer of the runtime. `keep` (after Load): the person's mode and switches stay where
   * the new listing allows them; otherwise the dialog shows what is saved.
   */
  const take = (next: McpToolPolicyView, keep: boolean) => {
    view = next;
    const names = new Set(tools().map((tool) => tool.name));
    if (keep && available(mode)) {
      if (chosen) chosen = new Set([...chosen].filter((name) => names.has(name)));
    } else {
      mode = savedMode();
      chosen = mode === 'choose' ? savedChoice() : null;
    }
    drawTable();
  };

  const pickMode = (value: McpToolMode) => {
    if (value === 'choose' && chosen === null) chosen = new Set(tools().filter((tool) => allows(mode, tool)).map((tool) => tool.name));
    mode = value;
    saved = false;
    render();
  };

  // ---- Drawing ----

  /** Each listed tool's switch; the table is drawn again only when an answer comes. */
  let switches = new Map<string, HTMLInputElement>();
  const drawTable = () => {
    switches = new Map();
    if (!hasListing()) {
      body.replaceChildren();
      return;
    }
    if (!tools().length) {
      body.replaceChildren(h('p', { class: 'int-mcpi-tools__empty' }, m.integrations_mcp_tools_empty()));
      return;
    }
    const rows = tools().map((tool) => {
      const input = h('input', { type: 'checkbox', role: 'switch', class: 'int-switch int-mcpi-tools__allow', 'aria-label': m.integrations_mcp_tools_allow({ tool: tool.name }) });
      input.addEventListener('change', () => {
        if (mode !== 'choose' || !chosen) return;
        if (input.checked) chosen.add(tool.name);
        else chosen.delete(tool.name);
        saved = false;
        render();
      });
      switches.set(tool.name, input);
      return h('tr', { 'data-tool': tool.name },
        h('td', {}, h('div', { class: 'int-mcpi-tools__name' }, tool.name), tool.description ? h('div', { class: 'int-mcpi-tools__description' }, tool.description) : null),
        h('td', {}, readOnlyText(tool)),
        h('td', {}, input));
    });
    const columns = [m.integrations_mcp_tools_col_tool(), m.integrations_mcp_tools_col_read_only(), m.integrations_mcp_tools_col_allowed()];
    body.replaceChildren(h('div', { class: 'int-mcpi-tools__scroll' },
      h('table', { class: 'int-mcpi-tools__table' },
        h('thead', {}, h('tr', {}, ...columns.map((column) => h('th', { scope: 'col' }, column)))),
        h('tbody', {}, ...rows))));
  };

  /** Why Read-only tools or Choose cannot be picked; empty when they can, or when a note says it. */
  const whyText = (): string => {
    if (!view) return '';
    if (!hasListing()) return loadError ? '' : m.integrations_mcp_tools_never_listed();
    if (!tools().length || readOnlyAvailable()) return '';
    return tools().every((tool) => tool.readOnly === null) ? m.integrations_mcp_tools_no_read_only_flag() : m.integrations_mcp_tools_no_read_only();
  };

  const grantTexts = (): string[] => [
    // A server the person made by hand: Orqestria writes no grants for it, so only the person's grants count.
    provider === 'antigravity' && view !== null && !view.installed ? m.integrations_mcp_tools_note_antigravity_own() : null,
    view?.ownGrantWider ? m.integrations_mcp_tools_note_grant_wider() : null,
  ].filter((text) => text !== null);

  /** Why the last Load listed nothing; empty when it did, or before one. */
  const failureText = (): string => {
    if (!loadError) return '';
    // Nothing went wrong: the person switched the server off in its CLI, where it can be switched on again.
    if (loadError === 'switched_off') return m.integrations_mcp_tools_note_switched_off({ cli: CLI_NAME[provider] });
    const reason = Object.hasOwn(LOAD_ERROR, loadError) ? LOAD_ERROR[loadError]() : loadError;
    return (hasListing() ? m.integrations_mcp_tools_note_failed_again : m.integrations_mcp_tools_note_failed)({ reason });
  };

  const render = () => {
    const ready = view !== null && busy === null;
    for (const { value, input } of modeInputs) {
      input.checked = value === mode;
      input.disabled = !ready || !available(value);
    }
    why.textContent = whyText();
    const at = view?.policy?.listedAt;
    listed.replaceChildren(...(at ? textAround((ago) => m.integrations_mcp_tools_listed({ ago }), timeAgo(at)) : []));
    load.textContent = hasListing() ? m.integrations_mcp_tools_load_again() : m.integrations_mcp_tools_load();
    load.disabled = busy !== null;
    status.textContent = busy === 'load' ? m.integrations_mcp_tools_loading()
      : busy === 'view' ? m.common_loading()
        : busy === 'save' ? m.common_saving()
          : saved ? m.integrations_mcp_tools_saved() : '';
    body.setAttribute('aria-busy', String(busy !== null));
    for (const tool of tools()) {
      const input = switches.get(tool.name);
      if (!input) continue;
      input.checked = allows(mode, tool);
      input.disabled = mode !== 'choose' || busy !== null;
    }
    grantNotes.replaceChildren(...grantTexts().map((text) => h('p', { class: 'int-mcpi-tools__note' }, text)));
    const failure = failureText();
    if (failure !== failureShown) {
      failureShown = failure;
      failureBox.replaceChildren(...(failure ? [h('p', { class: 'int-mcpi-tools__note' }, failure)] : []));
    }
    save.disabled = !ready || !changed();
    cancel.textContent = saved ? m.common_close() : m.common_cancel();
  };

  // ---- Reading, listing and saving ----

  const readView = async () => {
    try {
      const answer = await client.mcpToolPolicy(projectId, provider, server);
      if (closed) return;
      take(answer, false);
    } catch (err) {
      if (closed) return;
      error.textContent = errorMessage(err);
    }
    busy = null;
    render();
    if (document.activeElement === title || !dialog.contains(document.activeElement)) {
      const picked = modeInputs.find((option) => option.input.checked && !option.input.disabled)?.input;
      (hasListing() && picked ? picked : load).focus();
    }
  };

  const runLoad = async () => {
    if (busy) return;
    busy = 'load';
    loadError = null;
    saved = false;
    error.textContent = '';
    render();
    try {
      const answer = await client.loadMcpTools(projectId, provider, server);
      if (closed) return;
      if ('error' in answer) loadError = answer.error;
      else take(answer, view !== null);
    } catch (err) {
      if (closed) return;
      error.textContent = errorMessage(err);
    }
    busy = null;
    render();
    // Load was off while it listed, which took the focus away from it.
    if (!dialog.contains(document.activeElement)) load.focus();
  };

  const runSave = async () => {
    if (busy || !view || !changed()) return;
    const input: { mode: McpToolMode; allowed?: string[] } = mode === 'choose'
      ? { mode, allowed: tools().filter((tool) => chosen?.has(tool.name)).map((tool) => tool.name) }
      : { mode };
    busy = 'save';
    error.textContent = '';
    render();
    try {
      const answer = await client.saveMcpToolPolicy(projectId, provider, server, input);
      if (closed) return;
      take(answer, false);
      saved = true;
      busy = null;
      render();
      // Nothing is left to save: Close is what comes next.
      cancel.focus();
      return;
    } catch (err) {
      if (closed) return;
      error.textContent = errorMessage(err);
    }
    busy = null;
    render();
    if (!dialog.contains(document.activeElement)) save.focus();
  };

  load.addEventListener('click', () => void runLoad());
  save.addEventListener('click', () => void runSave());
  cancel.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    closed = true;
    dialog.remove();
    if (opener?.isConnected) opener.focus();
    deps.onClose?.();
  });

  render();
  document.body.appendChild(dialog);
  dialog.showModal();
  title.focus();
  void readView();
  return dialog;
}
