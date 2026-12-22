/**
 * The recipe editor behind "Edit recipe" in the Open project dialog (spec "The recipe"): the steps,
 * services and targets as lists to edit, a few fields (the app URL, the main-mode port, the task-mode
 * `.env` overrides and the keys blanked there), and Re-detect. It is not raw JSON. It edits
 * `settings.launch`, so the server saves it; while the repo's own `.orqestria/launch.json` is in
 * charge, everything is shown read-only with a note saying so.
 *
 * - A command is one text field. On save it is split on whitespace, with single- or double-quoted
 *   parts kept together (the quotes go); on load the argv is joined with spaces and a token that
 *   needs it is quoted. A quote that is never closed stops the save, before anything is sent.
 * - Fields the form does not edit (the database section, `readyTimeoutSeconds`) are kept: the
 *   recipe saved is the one loaded (or the detected one), with what the form edits written over it.
 * - The server's `validation_error` issues (`{ path, message }`, already in the person's language)
 *   are shown next to the row or field their path names (`services.0.run`); the rest go to the
 *   message strip above the buttons.
 * - Re-detect replaces the form with what detection finds. It saves nothing.
 */
import { m } from '@orqestria/i18n';
import {
  ApiError,
  type LaunchRecipeState,
  type OrqestriaClient,
  type ReadyCheck,
  type Recipe,
  type RecipeService,
  type RecipeStep,
  type RecipeTarget,
} from '../src/client/api';
import { append, h, icon } from '../src/dom';

export interface RecipeEditorOptions {
  client: Pick<OrqestriaClient, 'launchRecipe' | 'saveLaunchRecipe' | 'detectLaunchRecipe'>;
  projectId: string;
  /** Called with the recipe the server stored, after the editor closed. */
  onSaved?: (recipe: Recipe) => void;
}

// ---------------------------------------------------------------------------------- commands

/**
 * A command line as argv: split on whitespace, parts in single or double quotes kept together
 * (the quotes are removed, and a quoted part may touch unquoted text: `--name="a b"`). There are no
 * escapes. Null when a quote is never closed.
 */
export function splitCommand(text: string): string[] | null {
  const argv: string[] = [];
  let token = '';
  let started = false;
  let quote: string | null = null;
  for (const char of text) {
    if (quote !== null) {
      if (char === quote) quote = null;
      else token += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) argv.push(token);
      token = '';
      started = false;
    } else {
      token += char;
      started = true;
    }
  }
  if (quote !== null) return null;
  if (started) argv.push(token);
  return argv;
}

/** A token as it must be written for `splitCommand` to read it back: quoted when it is empty, holds whitespace or a quote. */
function quoteToken(token: string): string {
  if (token !== '' && !/[\s'"]/.test(token)) return token;
  if (!token.includes('"')) return `"${token}"`;
  if (!token.includes("'")) return `'${token}'`;
  return `'${token.replaceAll("'", `'"'"'`)}'`;
}

/** The argv as one line for the command field. */
export function joinCommand(argv: string[]): string {
  return argv.map(quoteToken).join(' ');
}

// ---------------------------------------------------------------------------------- pieces

type Control = HTMLInputElement | HTMLSelectElement;
type ListName = 'steps' | 'services' | 'targets' | 'env' | 'blank';
type Report = (field: string, message: string) => void;
/** A server issue; `on: 'key'` says it is about an env key rather than its value, which has the same path. */
interface Issue { path: string; message: string; on?: 'key' }
interface EnvEntry { key: string; value: string }

/** What the lists need from the editor that holds them. */
interface Build {
  editable: boolean;
  /** Unique within the page, for ids. */
  id: string;
  /** The id of the paragraph that explains how a command is written. */
  hintId: string;
}

let opened = 0;
let rowCount = 0;

/** The messages of one row (or of the app fields) and the aria marks on the fields they are about. */
class Issues {
  readonly el: HTMLElement = h('div', { class: 'recipe-editor__issues' });
  private readonly d: { controls: Record<string, Control>; id: string };
  /** `aria-describedby` of a marked field before the message was added to it. */
  private readonly described = new Map<Control, string | null>();
  private count = 0;

  constructor(controls: Record<string, Control>, id: string) {
    this.d = { controls, id };
  }

  add(field: string, message: string): void {
    const id = `${this.d.id}-issue-${++this.count}`;
    this.el.appendChild(h('p', { class: 'recipe-editor__issue', id, 'data-for': field }, message));
    const control = this.d.controls[field];
    if (!control) return;
    if (!this.described.has(control)) this.described.set(control, control.getAttribute('aria-describedby'));
    control.setAttribute('aria-invalid', 'true');
    control.setAttribute('aria-describedby', [control.getAttribute('aria-describedby'), id].filter(Boolean).join(' '));
  }

  /** The messages about one field, or all of them. */
  clear(field?: string): void {
    for (const message of [...this.el.children]) {
      if (field === undefined || (message as HTMLElement).dataset.for === field) message.remove();
    }
    for (const [control, before] of [...this.described]) {
      if (field !== undefined && this.d.controls[field] !== control) continue;
      control.removeAttribute('aria-invalid');
      if (before === null) control.removeAttribute('aria-describedby');
      else control.setAttribute('aria-describedby', before);
      this.described.delete(control);
    }
  }
}

interface FieldOptions {
  value?: string;
  placeholder?: string;
  readOnly: boolean;
  describedBy?: string;
  mono?: boolean;
}

function textInput(name: string, o: FieldOptions): HTMLInputElement {
  return h('input', {
    type: 'text',
    class: o.mono ? 'recipe-editor__input recipe-editor__input--mono' : 'recipe-editor__input',
    'data-field': name,
    value: o.value ?? '',
    placeholder: o.placeholder,
    readonly: o.readOnly,
    'aria-describedby': o.describedBy,
    autocomplete: 'off',
    spellcheck: 'false',
  });
}

function selectInput(name: string, options: Array<[value: string, text: string]>, value: string, readOnly: boolean): HTMLSelectElement {
  const select = h('select', { class: 'recipe-editor__input', 'data-field': name, disabled: readOnly },
    ...options.map(([optionValue, text]) => h('option', { value: optionValue }, text)));
  select.value = value;
  return select;
}

/** A control under its caption; the caption is the control's label. */
function labelled(caption: string, control: Control, ...modifiers: string[]): HTMLElement {
  return h('label', { class: ['recipe-editor__field', ...modifiers.map((name) => `recipe-editor__field--${name}`)].join(' ') },
    h('span', { class: 'recipe-editor__caption' }, caption), control);
}

/** Only an editable form shows the paragraph about quotes. */
const hintOf = (b: Build): string | undefined => (b.editable ? b.hintId : undefined);

interface Actions {
  move(delta: -1 | 1): void;
  remove(): void;
}

interface Row<T> {
  readonly el: HTMLElement;
  /** The data of the row, or null when a field cannot be read (the reason is shown on it). */
  read(): T | null;
  /** Shows a server issue on the field it is about (`path` names of the server, like `run`). */
  report(field: string, message: string): void;
  clearIssues(): void;
  /** Where the row stands now: its name, and which of its tools can still be used. */
  position(index: number, count: number): void;
  focus(): void;
  focusTool(preferred: 'up' | 'down'): void;
}

interface RowSpec<T> {
  id: string;
  editable: boolean;
  /** The row's name for screen readers, from its number. */
  name: (number: number) => string;
  movable: boolean;
  /** A single line of fields with the tools after them, and no visible name. */
  compact?: boolean;
  controls: Record<string, Control>;
  content: HTMLElement[];
  /** The control a server field (`run`, `ready`…) is shown on. */
  alias?: (field: string) => string;
  read: (report: Report) => T | null;
  actions: Actions;
}

function makeRow<T>(o: RowSpec<T>): Row<T> {
  const issues = new Issues(o.controls, o.id);
  const title = h('span', { class: 'recipe-editor__row-name' });
  const tool = (action: 'up' | 'down' | 'remove', glyph: string, run: () => void): HTMLButtonElement => {
    const button = h('button', { type: 'button', class: 'recipe-editor__tool', 'data-action': action }, icon(glyph));
    button.addEventListener('click', run);
    return button;
  };
  const up = o.editable && o.movable ? tool('up', 'bx-up-arrow-alt', () => o.actions.move(-1)) : null;
  const down = o.editable && o.movable ? tool('down', 'bx-down-arrow-alt', () => o.actions.move(1)) : null;
  const remove = o.editable ? tool('remove', 'bx-trash', () => o.actions.remove()) : null;
  const tools = o.editable ? h('span', { class: 'recipe-editor__tools' }, up, down, remove) : null;
  const fields = h('div', { class: 'recipe-editor__fields' }, ...o.content);
  const el = o.compact
    ? h('div', { class: 'recipe-editor__row recipe-editor__row--compact', role: 'group' }, h('div', { class: 'recipe-editor__line' }, fields, tools), issues.el)
    : h('div', { class: 'recipe-editor__row', role: 'group' }, h('div', { class: 'recipe-editor__row-head' }, title, tools), fields, issues.el);
  for (const [name, control] of Object.entries(o.controls)) {
    const settled = () => issues.clear(name);
    control.addEventListener('input', settled);
    control.addEventListener('change', settled);
  }
  return {
    el,
    read: () => o.read((field, message) => issues.add(field, message)),
    report: (field, message) => issues.add(o.alias ? o.alias(field) : field, message),
    clearIssues: () => issues.clear(),
    position(index, count) {
      const name = o.name(index + 1);
      el.setAttribute('aria-label', name);
      title.textContent = name;
      const label = (button: HTMLButtonElement | null, text: string) => {
        button?.setAttribute('aria-label', text);
        button?.setAttribute('title', text);
      };
      label(up, m.launch_recipe_move_up_aria({ row: name }));
      label(down, m.launch_recipe_move_down_aria({ row: name }));
      label(remove, m.launch_recipe_remove_aria({ row: name }));
      if (up) up.disabled = index === 0;
      if (down) down.disabled = index === count - 1;
    },
    focus: () => Object.values(o.controls)[0]?.focus(),
    focusTool(preferred) {
      const order = preferred === 'up' ? [up, down, remove] : [down, up, remove];
      order.find((button) => button && !button.disabled)?.focus();
    },
  };
}

/** One titled list of rows with an "add" button; the editor reads and fills it through `rows` and `set`. */
class RowList<T> {
  readonly el: HTMLElement;
  readonly rows: Row<T>[] = [];
  private readonly d: { make: (value: T | undefined, actions: Actions) => Row<T> };
  private readonly holder: HTMLElement = h('div', { class: 'recipe-editor__rows' });
  private readonly addButton: HTMLButtonElement | null;

  constructor(o: { list: ListName; id: string; title: string; hint?: string; addLabel: string; editable: boolean; make: (value: T | undefined, actions: Actions) => Row<T> }) {
    this.d = { make: o.make };
    this.addButton = o.editable ? h('button', { type: 'button', class: 'recipe-editor__add', 'data-action': 'add' }, icon('bx-plus'), o.addLabel) : null;
    this.addButton?.addEventListener('click', () => this.append());
    this.el = h('section', { class: 'recipe-editor__section', 'data-section': o.list, 'aria-labelledby': `${o.id}-title` },
      h('h3', { class: 'recipe-editor__section-title', id: `${o.id}-title` }, o.title),
      o.hint ? h('p', { class: 'recipe-editor__hint' }, o.hint) : null,
      this.holder,
      this.addButton);
  }

  set(values: T[]): void {
    this.rows.splice(0, this.rows.length, ...values.map((value) => this.build(value)));
    this.refresh();
  }

  private build(value?: T): Row<T> {
    const row: Row<T> = this.d.make(value, { move: (delta) => this.move(row, delta), remove: () => this.remove(row) });
    return row;
  }

  private append(): void {
    const row = this.build();
    this.rows.push(row);
    this.refresh();
    row.focus();
  }

  private remove(row: Row<T>): void {
    this.rows.splice(this.rows.indexOf(row), 1);
    this.refresh();
    this.addButton?.focus();
  }

  private move(row: Row<T>, delta: -1 | 1): void {
    const from = this.rows.indexOf(row);
    const to = from + delta;
    if (to < 0 || to >= this.rows.length) return;
    this.rows.splice(to, 0, ...this.rows.splice(from, 1));
    this.refresh();
    row.focusTool(delta < 0 ? 'up' : 'down');
  }

  private refresh(): void {
    this.holder.replaceChildren(...this.rows.map((row) => row.el));
    this.rows.forEach((row, index) => row.position(index, this.rows.length));
  }
}

// ---------------------------------------------------------------------------------- the rows

function stepRow(b: Build, step: RecipeStep | undefined, actions: Actions): Row<RecipeStep> {
  const readOnly = !b.editable;
  const changed = step?.when?.startsWith('changed:') ? step.when.slice('changed:'.length) : null;
  const controls = {
    id: textInput('id', { value: step?.id, readOnly }),
    label: textInput('label', { value: step?.label, readOnly }),
    command: textInput('command', { value: joinCommand(step?.run ?? []), placeholder: m.launch_recipe_placeholder_command(), readOnly, describedBy: hintOf(b), mono: true }),
    when: selectInput('when', [
      ['always', m.launch_recipe_when_always()],
      ['migrations', m.launch_recipe_when_migrations()],
      ['changed', m.launch_recipe_when_changed()],
    ], changed !== null ? 'changed' : (step?.when ?? 'always'), readOnly),
    lockfile: textInput('lockfile', { value: changed ?? '', placeholder: m.launch_recipe_placeholder_lockfile(), readOnly, mono: true }),
  };
  // The command as it was loaded: left alone, it is sent as it came, whatever the round trip through the field would do.
  const loaded = controls.command.value;
  const lockfile = labelled(m.launch_recipe_field_lockfile(), controls.lockfile, 'lockfile');
  const sync = () => {
    lockfile.hidden = controls.when.value !== 'changed';
  };
  controls.when.addEventListener('change', sync);
  sync();
  const whenOf = (): RecipeStep['when'] => {
    if (controls.when.value === 'migrations') return 'migrations';
    if (controls.when.value === 'changed') return `changed:${controls.lockfile.value.trim()}`;
    return step?.when === 'always' ? 'always' : undefined;
  };
  return makeRow({
    id: `${b.id}-${++rowCount}`,
    editable: b.editable,
    name: (number) => m.launch_recipe_row_step({ number }),
    movable: true,
    controls,
    content: [
      labelled(m.launch_recipe_field_id(), controls.id, 'id'),
      labelled(m.launch_recipe_field_label(), controls.label, 'label'),
      labelled(m.launch_recipe_field_when(), controls.when, 'when'),
      lockfile,
      labelled(m.launch_recipe_field_command(), controls.command, 'command'),
    ],
    alias: (field) => (field === 'run' ? 'command' : field === 'when' && controls.when.value === 'changed' ? 'lockfile' : field),
    read: (report) => {
      const run = step && controls.command.value === loaded ? [...step.run] : splitCommand(controls.command.value);
      if (run === null) {
        report('command', m.launch_recipe_quote_unterminated());
        return null;
      }
      const label = controls.label.value.trim();
      const when = whenOf();
      return { id: controls.id.value.trim(), ...(label ? { label } : {}), run, ...(when ? { when } : {}) };
    },
    actions,
  });
}

type ReadyKind = 'none' | 'http' | 'port' | 'log';

function readyKindOf(ready: ReadyCheck | undefined): ReadyKind {
  if (ready?.http !== undefined) return 'http';
  if (ready?.port) return 'port';
  if (ready?.log !== undefined) return 'log';
  return 'none';
}

function serviceRow(b: Build, service: RecipeService | undefined, actions: Actions): Row<RecipeService> {
  const readOnly = !b.editable;
  const ready = service?.ready;
  const first = readyKindOf(ready);
  // A hand-written recipe may combine checks. The select edits the first one; the others are kept as they are.
  const kept: ReadyCheck = { ...ready };
  if (first !== 'none') delete kept[first];
  const valueOf = (kind: string): string => (kind === 'http' ? ready?.http : kind === 'log' ? ready?.log : undefined) ?? '';
  const controls = {
    id: textInput('id', { value: service?.id, readOnly }),
    label: textInput('label', { value: service?.label, readOnly }),
    command: textInput('command', { value: joinCommand(service?.run ?? []), placeholder: m.launch_recipe_placeholder_command(), readOnly, describedBy: hintOf(b), mono: true }),
    kind: selectInput('kind', [
      ['web', m.launch_recipe_kind_web()],
      ['queue', m.launch_recipe_kind_queue()],
      ['scheduler', m.launch_recipe_kind_scheduler()],
      ['other', m.launch_recipe_kind_other()],
    ], service?.kind ?? 'other', readOnly),
    ready: selectInput('ready', [
      ['none', m.launch_recipe_ready_none()],
      ['http', m.launch_recipe_ready_http()],
      ['port', m.launch_recipe_ready_port()],
      ['log', m.launch_recipe_ready_log()],
    ], first, readOnly),
    readyValue: textInput('readyValue', { value: valueOf(first), readOnly, mono: true }),
  };
  const loaded = controls.command.value;
  const readyValue = h('div', { class: 'recipe-editor__field recipe-editor__field--ready-value' }, controls.readyValue);
  const sync = (reset: boolean) => {
    const kind = controls.ready.value;
    if (reset) controls.readyValue.value = valueOf(kind);
    readyValue.hidden = kind !== 'http' && kind !== 'log';
    controls.readyValue.setAttribute('aria-label', [...controls.ready.options].find((option) => option.value === kind)?.textContent ?? '');
    if (kind === 'http') controls.readyValue.setAttribute('placeholder', m.launch_recipe_placeholder_http());
    else controls.readyValue.removeAttribute('placeholder');
  };
  controls.ready.addEventListener('change', () => sync(true));
  sync(false);
  return makeRow({
    id: `${b.id}-${++rowCount}`,
    editable: b.editable,
    name: (number) => m.launch_recipe_row_service({ number }),
    movable: true,
    controls,
    content: [
      labelled(m.launch_recipe_field_id(), controls.id, 'id'),
      labelled(m.launch_recipe_field_label(), controls.label, 'label'),
      labelled(m.launch_recipe_field_kind(), controls.kind, 'kind'),
      labelled(m.launch_recipe_field_command(), controls.command, 'command'),
      labelled(m.launch_recipe_field_ready(), controls.ready, 'ready'),
      readyValue,
    ],
    alias: (field) => (field === 'run' ? 'command' : field === 'ready' && !readyValue.hidden ? 'readyValue' : field),
    read: (report) => {
      const run = service && controls.command.value === loaded ? [...service.run] : splitCommand(controls.command.value);
      if (run === null) {
        report('command', m.launch_recipe_quote_unterminated());
        return null;
      }
      const label = controls.label.value.trim();
      const check: ReadyCheck = { ...kept };
      const kind = controls.ready.value;
      if (kind === 'http') check.http = controls.readyValue.value.trim();
      else if (kind === 'log') check.log = controls.readyValue.value.trim();
      else if (kind === 'port') check.port = true;
      return {
        id: controls.id.value.trim(),
        ...(label ? { label } : {}),
        run,
        kind: controls.kind.value as NonNullable<RecipeService['kind']>,
        ...(Object.keys(check).length > 0 ? { ready: check } : {}),
      };
    },
    actions,
  });
}

function targetRow(b: Build, target: RecipeTarget | undefined, actions: Actions): Row<RecipeTarget> {
  const readOnly = !b.editable;
  const controls = {
    name: textInput('name', { value: target?.name, readOnly }),
    url: textInput('url', { value: target?.url, readOnly, mono: true }),
  };
  return makeRow({
    id: `${b.id}-${++rowCount}`,
    editable: b.editable,
    name: (number) => m.launch_recipe_row_target({ number }),
    movable: true,
    controls,
    content: [labelled(m.launch_recipe_field_name(), controls.name, 'name'), labelled(m.launch_recipe_field_url(), controls.url, 'grow')],
    read: () => ({ name: controls.name.value.trim(), url: controls.url.value.trim() }),
    actions,
  });
}

function envRow(b: Build, entry: EnvEntry | undefined, actions: Actions): Row<EnvEntry> {
  const readOnly = !b.editable;
  const controls = {
    key: textInput('key', { value: entry?.key, readOnly, mono: true }),
    value: textInput('value', { value: entry?.value, readOnly, mono: true }),
  };
  return makeRow({
    id: `${b.id}-${++rowCount}`,
    editable: b.editable,
    name: (number) => m.launch_recipe_row_env({ number }),
    movable: false,
    compact: true,
    controls,
    content: [labelled(m.launch_recipe_field_key(), controls.key, 'key'), labelled(m.launch_recipe_field_value(), controls.value, 'grow')],
    alias: (field) => (field === 'key' ? 'key' : 'value'),
    read: () => ({ key: controls.key.value.trim(), value: controls.value.value }),
    actions,
  });
}

function blankRow(b: Build, key: string | undefined, actions: Actions): Row<string> {
  const controls = { key: textInput('key', { value: key, readOnly: !b.editable, mono: true }) };
  return makeRow({
    id: `${b.id}-${++rowCount}`,
    editable: b.editable,
    name: (number) => m.launch_recipe_row_blank({ number }),
    movable: false,
    compact: true,
    controls,
    content: [labelled(m.launch_recipe_field_key(), controls.key, 'grow')],
    alias: () => 'key',
    read: () => controls.key.value.trim(),
    actions,
  });
}

// ---------------------------------------------------------------------------------- the dialog

interface Lists {
  steps: RowList<RecipeStep>;
  services: RowList<RecipeService>;
  targets: RowList<RecipeTarget>;
  env: RowList<EnvEntry>;
  blank: RowList<string>;
}

/** The app URL and the main-mode port: not rows, but fields with messages of their own. */
interface AppFields {
  url: HTMLInputElement;
  mainPort: HTMLInputElement;
  issues: Issues;
}

const emptyRecipe = (): Recipe => ({ env: {}, steps: [], services: [], targets: [] });

/** The issues the server listed with a `validation_error`, whatever else its details hold. */
function issuesOf(details: unknown): Issue[] {
  const list = details && typeof details === 'object' ? (details as { issues?: unknown }).issues : undefined;
  if (!Array.isArray(list)) return [];
  return list.flatMap((item): Issue[] => {
    const { path, message, on } = (item ?? {}) as Partial<Issue>;
    if (typeof path !== 'string' || typeof message !== 'string') return [];
    return [on === 'key' ? { path, message, on } : { path, message }];
  });
}

const messageOf = (failure: unknown): string => (failure instanceof ApiError ? failure.message : String(failure));

type Mode = 'idle' | 'saving' | 'detecting';

class RecipeEditor {
  readonly el: HTMLDialogElement;
  private readonly d: { client: RecipeEditorOptions['client']; projectId: string; onSaved: RecipeEditorOptions['onSaved'] };
  private readonly id: string;
  private readonly body: HTMLElement;
  private readonly status: HTMLElement;
  private readonly error: HTMLElement;
  private readonly cancel: HTMLButtonElement;
  private readonly save: HTMLButtonElement;
  private readonly saveLabel: HTMLElement;
  private readonly redetect: HTMLButtonElement;
  /** The recipe the form was filled from: what the form does not edit is saved as it is there. */
  private base: Recipe = emptyRecipe();
  private editable = true;
  private mode: Mode = 'idle';
  private lists: Lists | null = null;
  private app: AppFields | null = null;
  /** The blank-key rows that were sent, in the order the server counts them. */
  private sentBlank: Row<string>[] = [];

  constructor(o: RecipeEditorOptions) {
    this.d = { client: o.client, projectId: o.projectId, onSaved: o.onSaved };
    this.id = `recipe-editor-${++opened}`;
    const close = h('button', { type: 'button', class: 'recipe-editor__close', 'aria-label': m.launch_dialog_close() }, icon('bx-x'));
    this.body = h('div', { class: 'recipe-editor__body' }, h('p', { class: 'recipe-editor__loading', role: 'status' }, m.common_loading()));
    this.status = h('p', { class: 'recipe-editor__status', role: 'status' });
    this.error = h('div', { class: 'recipe-editor__error', role: 'alert' });
    this.cancel = h('button', { type: 'button', class: 'recipe-editor__btn', 'data-action': 'cancel' }, m.launch_cancel());
    this.saveLabel = h('span', {}, m.launch_recipe_save());
    this.save = h('button', { type: 'submit', class: 'recipe-editor__btn recipe-editor__btn--dark', 'data-action': 'save', disabled: true }, icon('bx-save'), this.saveLabel);
    this.redetect = h('button', { type: 'button', class: 'recipe-editor__btn recipe-editor__btn--ghost', 'data-action': 'redetect', disabled: true }, icon('bx-refresh'), m.launch_recipe_redetect());

    const form = h('form', { method: 'dialog', novalidate: true },
      h('header', { class: 'recipe-editor__header' }, h('h2', { id: `${this.id}-title` }, m.launch_edit_recipe()), close),
      this.body,
      h('div', { class: 'recipe-editor__notes' }, this.status, this.error),
      h('footer', { class: 'recipe-editor__footer' }, this.redetect, h('span', { class: 'recipe-editor__spacer' }), this.cancel, this.save));
    this.el = h('dialog', { class: 'cai-dialog cai-dialog--wide recipe-editor', 'aria-labelledby': `${this.id}-title` }, form);
    document.body.appendChild(this.el);

    close.addEventListener('click', () => this.dismiss());
    this.cancel.addEventListener('click', () => this.dismiss());
    this.el.addEventListener('cancel', (event) => {
      event.preventDefault();
      this.dismiss();
    });
    this.redetect.addEventListener('click', () => void this.detect());
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.submit();
    });

    this.el.showModal();
    o.client.launchRecipe(o.projectId).then((state) => this.render(state), (failure: unknown) => {
      if (!this.el.isConnected) return;
      this.body.replaceChildren();
      this.error.replaceChildren(h('p', {}, messageOf(failure)));
    });
  }

  private dismiss(): void {
    this.el.close();
    this.el.remove();
  }

  // ------------------------------------------------------------------ building the form

  /** The recipe has arrived: build the lists (read-only when a repo file is in charge) and fill them. */
  private render(state: LaunchRecipeState): void {
    if (!this.el.isConnected) return;
    this.editable = state.editable;
    const readOnly = !state.editable;
    const hintId = `${this.id}-hint`;
    const list = <T,>(name: ListName, title: string, addLabel: string, make: (b: Build, value: T | undefined, actions: Actions) => Row<T>, hint?: string): RowList<T> => {
      const id = `${this.id}-${name}`;
      return new RowList({ list: name, id, title, hint, addLabel, editable: state.editable, make: (value, actions) => make({ editable: state.editable, id, hintId }, value, actions) });
    };
    const lists: Lists = {
      steps: list('steps', m.launch_section_steps(), m.launch_recipe_add_step(), stepRow),
      services: list('services', m.launch_section_services(), m.launch_recipe_add_service(), serviceRow),
      targets: list('targets', m.launch_recipe_section_targets(), m.launch_recipe_add_target(), targetRow),
      env: list('env', m.launch_recipe_section_env(), m.launch_recipe_add_env(), envRow, m.launch_recipe_env_hint()),
      blank: list('blank', m.launch_recipe_section_blank(), m.launch_recipe_add_blank(), blankRow, m.launch_recipe_blank_hint()),
    };
    this.lists = lists;

    const url = textInput('url', { readOnly, mono: true });
    const mainPort = h('input', { type: 'number', class: 'recipe-editor__input', 'data-field': 'mainPort', min: 1, max: 65535, inputmode: 'numeric', readonly: readOnly });
    const issues = new Issues({ url, mainPort }, `${this.id}-app`);
    this.app = { url, mainPort, issues };

    this.body.replaceChildren();
    append(this.body,
      readOnly ? h('p', { class: 'recipe-editor__note' }, m.launch_recipe_readonly()) : h('p', { class: 'recipe-editor__hint', id: hintId }, m.launch_recipe_command_hint()),
      h('section', { class: 'recipe-editor__section', 'data-section': 'general', 'aria-labelledby': `${this.id}-app-title` },
        h('h3', { class: 'recipe-editor__section-title', id: `${this.id}-app-title` }, m.launch_recipe_section_app()),
        h('div', { class: 'recipe-editor__fields' }, labelled(m.launch_recipe_url(), url, 'grow'), labelled(m.launch_recipe_main_port(), mainPort, 'port')),
        issues.el),
      lists.steps.el, lists.services.el, lists.targets.el, lists.env.el, lists.blank.el);

    if (readOnly) {
      this.cancel.textContent = m.launch_dialog_close();
      this.save.remove();
      this.redetect.remove();
    }
    this.fill(state.recipe ?? emptyRecipe());
    this.setMode('idle');
  }

  /** Puts a recipe into the form; it is also the new base of what the form does not edit. */
  private fill(recipe: Recipe): void {
    const { lists, app } = this;
    if (!lists || !app) return;
    this.base = recipe;
    app.url.value = recipe.url ?? '';
    app.mainPort.value = recipe.mainPort === undefined ? '' : String(recipe.mainPort);
    lists.steps.set(recipe.steps);
    lists.services.set(recipe.services);
    lists.targets.set(recipe.targets);
    lists.env.set(Object.entries(recipe.env).map(([key, value]) => ({ key, value })));
    lists.blank.set(recipe.taskMode?.blankEnv ?? []);
    this.clearFeedback();
  }

  private setMode(mode: Mode): void {
    this.mode = mode;
    this.save.disabled = mode !== 'idle' || this.lists === null;
    this.redetect.disabled = mode !== 'idle' || this.lists === null;
    this.saveLabel.textContent = mode === 'saving' ? m.launch_recipe_saving() : m.launch_recipe_save();
  }

  // ------------------------------------------------------------------ feedback

  private clearFeedback(): void {
    this.status.textContent = '';
    this.error.replaceChildren();
    this.app?.issues.clear();
    if (!this.lists) return;
    const { steps, services, targets, env, blank } = this.lists;
    const rows: Array<Row<unknown>> = [...steps.rows, ...services.rows, ...targets.rows, ...env.rows, ...blank.rows];
    for (const row of rows) row.clearIssues();
  }

  private focusFirstInvalid(): void {
    this.el.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }

  /** Shows a failed save: each issue on its row or field when its path names one, the rest above the buttons. */
  private showFailure(failure: unknown): void {
    const issues = failure instanceof ApiError ? issuesOf(failure.details) : [];
    const loose = issues.filter((issue) => !this.place(issue)).map((issue) => (issue.path ? `${issue.path}: ${issue.message}` : issue.message));
    if (issues.length === 0) loose.push(messageOf(failure));
    this.error.replaceChildren(...loose.map((line) => h('p', {}, line)));
    this.focusFirstInvalid();
  }

  /** Shows an issue on the row or field its path (`services.0.run`) is about. False when the path names none. */
  private place(issue: Issue): boolean {
    const { lists, app } = this;
    if (!lists || !app) return false;
    const [head = '', ...rest] = issue.path.split('.');
    if ((head === 'url' || head === 'mainPort') && rest.length === 0) {
      app.issues.add(head, issue.message);
      return true;
    }
    let row: Row<unknown> | undefined;
    let field = '';
    if (head === 'steps' || head === 'services' || head === 'targets') {
      row = (lists[head].rows as Array<Row<unknown>>)[Number(rest[0])];
      field = rest[1] ?? '';
    } else if (head === 'env' && rest.length > 0) {
      const key = rest.join('.');
      row = lists.env.rows.find((candidate) => candidate.read()?.key === key);
      field = issue.on === 'key' ? 'key' : 'value';
    } else if (head === 'taskMode' && rest[0] === 'blankEnv') {
      row = this.sentBlank[Number(rest[1])];
    }
    row?.report(field, issue.message);
    return row !== undefined;
  }

  // ------------------------------------------------------------------ re-detect and save

  private async detect(): Promise<void> {
    if (this.mode !== 'idle') return;
    this.clearFeedback();
    this.setMode('detecting');
    try {
      const { recipe } = await this.d.client.detectLaunchRecipe(this.d.projectId);
      if (!this.el.isConnected) return;
      if (recipe) {
        this.fill(recipe);
        this.status.textContent = m.launch_recipe_redetected();
      } else {
        this.status.textContent = m.launch_recipe_nothing_detected();
      }
    } catch (failure) {
      if (!this.el.isConnected) return;
      this.error.replaceChildren(h('p', {}, messageOf(failure)));
    }
    this.setMode('idle');
  }

  /** The recipe the form describes, or null when a field cannot be read (its message is shown). */
  private collect(): Recipe | null {
    const { lists, app } = this;
    if (!lists || !app) return null;
    const read = <T,>(list: RowList<T>): T[] | null => {
      const values = list.rows.map((row) => row.read());
      return values.some((value) => value === null) ? null : (values as T[]);
    };
    // Every list is read, so every closed quote is marked, not only the first.
    const steps = read(lists.steps);
    const services = read(lists.services);
    const targets = read(lists.targets);
    if (!steps || !services || !targets) {
      this.focusFirstInvalid();
      return null;
    }
    const env: Record<string, string> = {};
    for (const entry of read(lists.env) ?? []) if (entry.key !== '' || entry.value !== '') env[entry.key] = entry.value;
    // An unfilled row is not sent, and the server counts the ones that are.
    this.sentBlank = lists.blank.rows.filter((row) => row.read() !== '');
    const blankEnv = this.sentBlank.map((row) => row.read() ?? '');

    const recipe: Recipe = { ...this.base, env, steps, services, targets };
    const url = app.url.value.trim();
    if (url) recipe.url = url;
    else delete recipe.url;
    const port = app.mainPort.value.trim();
    if (port) recipe.mainPort = Number(port);
    else delete recipe.mainPort;
    if (blankEnv.length > 0 || this.base.taskMode) recipe.taskMode = { ...this.base.taskMode, blankEnv };
    else delete recipe.taskMode;
    return recipe;
  }

  private async submit(): Promise<void> {
    if (!this.editable || this.mode !== 'idle') return;
    this.clearFeedback();
    const recipe = this.collect();
    if (!recipe) return;
    this.setMode('saving');
    try {
      const saved = await this.d.client.saveLaunchRecipe(this.d.projectId, recipe);
      this.dismiss();
      this.d.onSaved?.(saved);
    } catch (failure) {
      this.setMode('idle');
      this.showFailure(failure);
    }
  }
}

/** Opens the editor at once and fills it when the project's recipe arrives. */
export function openRecipeEditor(options: RecipeEditorOptions): HTMLDialogElement {
  return new RecipeEditor(options).el;
}
