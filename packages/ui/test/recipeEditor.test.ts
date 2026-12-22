import { overwriteGetLocale } from '@orqestria/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { joinCommand, openRecipeEditor, splitCommand } from '../app/recipeEditor';
import { ApiError, type LaunchRecipeState, type OrqestriaClient, type Recipe } from '../src/client/api';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async () => {
  for (let i = 0; i < 5; i++) await tick();
};

const RECIPE: Recipe = {
  url: 'http://localhost:{port}',
  mainPort: 8000,
  env: { APP_URL: 'http://localhost:{port}', VITE_PORT: '{port:vite}' },
  steps: [
    { id: 'composer', run: ['composer', 'install'], when: 'changed:composer.lock' },
    { id: 'migrate', label: 'Run migrations', run: ['php', 'artisan', 'migrate', '--force'], when: 'migrations' },
    { id: 'hello', run: ['php', '-r', 'echo 1;'] },
  ],
  services: [
    { id: 'serve', label: 'Web server', run: ['php', 'artisan', 'serve', '--port={port}'], kind: 'web', ready: { http: '/up' } },
    { id: 'queue', run: ['php', 'artisan', 'queue:work'], kind: 'queue' },
  ],
  database: { migrations: 'database/migrations', connection: 'mysql' },
  taskMode: { blankEnv: ['STRIPE_SECRET'] },
  targets: [{ name: 'Admin', url: 'http://localhost:{port}/admin' }],
  readyTimeoutSeconds: 120,
};

const DETECTED: Recipe = {
  url: 'http://localhost:{port}',
  env: {},
  steps: [{ id: 'npm', run: ['npm', 'install'], when: 'changed:package-lock.json' }],
  services: [{ id: 'dev', run: ['npm', 'run', 'dev', '--', '--port', '{port}'], kind: 'web', ready: { port: true } }],
  targets: [],
};

const clone = <T,>(value: T): T => structuredClone(value);

interface Options {
  state?: LaunchRecipeState;
  save?: (projectId: string, recipe: unknown) => Promise<Recipe>;
  detected?: Recipe | null;
}

async function open(o: Options = {}) {
  const client = {
    launchRecipe: vi.fn(async () => o.state ?? { recipe: clone(RECIPE), source: 'settings', editable: true }),
    saveLaunchRecipe: vi.fn(o.save ?? (async (_id: string, recipe: unknown) => recipe as Recipe)),
    detectLaunchRecipe: vi.fn(async () => ({ recipe: o.detected === undefined ? clone(DETECTED) : o.detected })),
  };
  const onSaved = vi.fn();
  const el = openRecipeEditor({ client: client as unknown as OrqestriaClient, projectId: 'p1', onSaved });
  await settle();
  return { client, onSaved, el };
}

afterEach(() => {
  document.querySelectorAll('dialog').forEach((d) => d.remove());
  overwriteGetLocale(() => 'en');
});

const dialog = () => document.querySelector<HTMLDialogElement>('dialog.recipe-editor');
const section = (name: string) => dialog()!.querySelector<HTMLElement>(`[data-section="${name}"]`)!;
const rows = (name: string) => [...section(name).querySelectorAll<HTMLElement>('.recipe-editor__row')];
const field = <T extends HTMLElement = HTMLInputElement>(root: ParentNode, name: string) => root.querySelector<T>(`[data-field="${name}"]`)!;
const column = (name: string, key: string) => rows(name).map((row) => field(row, key).value);
const type = (el: HTMLInputElement, value: string) => {
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
};
const choose = (el: HTMLSelectElement, value: string) => {
  el.value = value;
  el.dispatchEvent(new Event('change', { bubbles: true }));
};
const submit = () => dialog()!.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
/** A field is hidden when it, or the label around it, has the hidden attribute. */
const hidden = (el: HTMLElement) => el.closest('[hidden]') !== null;
const action = (name: string) => dialog()!.querySelector<HTMLButtonElement>(`[data-action="${name}"]`);
const saved = (client: { saveLaunchRecipe: ReturnType<typeof vi.fn> }) => client.saveLaunchRecipe.mock.calls[0]![1] as Recipe;
const errorArea = () => dialog()!.querySelector<HTMLElement>('.recipe-editor__error')!;
const issuesOf = (row: HTMLElement) => [...row.querySelectorAll('.recipe-editor__issue')].map((p) => p.textContent);

describe('splitCommand and joinCommand', () => {
  it('splits on whitespace and keeps quoted parts together, without the quotes', () => {
    expect(splitCommand('php artisan serve')).toEqual(['php', 'artisan', 'serve']);
    expect(splitCommand('  npm   run  dev ')).toEqual(['npm', 'run', 'dev']);
    expect(splitCommand(`a "b c" 'd e' f"g h"i`)).toEqual(['a', 'b c', 'd e', 'fg hi']);
    expect(splitCommand(`php -r "echo 'hi there';"`)).toEqual(['php', '-r', "echo 'hi there';"]);
    expect(splitCommand('--name="a b"')).toEqual(['--name=a b']);
    expect(splitCommand('echo ""')).toEqual(['echo', '']);
    expect(splitCommand('   ')).toEqual([]);
  });

  it('refuses a quote that is never closed', () => {
    expect(splitCommand('php -r "echo')).toBeNull();
    expect(splitCommand("it's")).toBeNull();
  });

  it('quotes the tokens that need it, so a command reads back as the same argv', () => {
    expect(joinCommand(['composer', 'install'])).toBe('composer install');
    expect(joinCommand(['php', '-r', 'echo 1;'])).toBe('php -r "echo 1;"');
    expect(joinCommand(['say', ''])).toBe('say ""');
    for (const argv of [['a', 'b c', "it's", 'say "hi" there', `both ' and " and space`, '', 'C:\\Program Files\\x']]) {
      expect(splitCommand(joinCommand(argv))).toEqual(argv);
    }
  });
});

describe('recipe editor', () => {
  it('loads the recipe into the lists', async () => {
    const { client } = await open();
    expect(client.launchRecipe).toHaveBeenCalledWith('p1');
    const d = dialog()!;
    expect(d.open).toBe(true);
    expect(d.classList.contains('cai-dialog')).toBe(true);
    expect(d.classList.contains('cai-dialog--wide')).toBe(true);
    expect(d.querySelector('h2')!.textContent).toBe('Edit recipe');
    expect(d.getAttribute('aria-labelledby')).toBe(d.querySelector('h2')!.id);
    expect(d.querySelector('.recipe-editor__note')).toBeNull();

    // The app address and the main-mode port.
    expect(field(section('general'), 'url').value).toBe('http://localhost:{port}');
    expect(field(section('general'), 'mainPort').value).toBe('8000');

    // Steps: id, label, command, when (with the lockfile only for "changed").
    expect(rows('steps').map((row) => row.getAttribute('aria-label'))).toEqual(['Step 1', 'Step 2', 'Step 3']);
    expect(column('steps', 'id')).toEqual(['composer', 'migrate', 'hello']);
    expect(column('steps', 'label')).toEqual(['', 'Run migrations', '']);
    expect(column('steps', 'command')).toEqual(['composer install', 'php artisan migrate --force', 'php -r "echo 1;"']);
    expect(column('steps', 'when')).toEqual(['changed', 'migrations', 'always']);
    const when = field<HTMLSelectElement>(rows('steps')[0]!, 'when');
    expect([...when.options].map((o) => [o.value, o.textContent])).toEqual([
      ['always', 'Always'], ['migrations', 'When there are migrations'], ['changed', 'When a lockfile changed'],
    ]);
    expect(field(rows('steps')[0]!, 'lockfile').value).toBe('composer.lock');
    expect(hidden(field(rows('steps')[0]!, 'lockfile'))).toBe(false);
    expect(hidden(field(rows('steps')[1]!, 'lockfile'))).toBe(true);

    // Services: id, label, command, kind and the readiness check.
    expect(column('services', 'id')).toEqual(['serve', 'queue']);
    expect(column('services', 'label')).toEqual(['Web server', '']);
    expect(column('services', 'command')).toEqual(['php artisan serve --port={port}', 'php artisan queue:work']);
    expect(column('services', 'kind')).toEqual(['web', 'queue']);
    expect([...field<HTMLSelectElement>(rows('services')[0]!, 'kind').options].map((o) => [o.value, o.textContent])).toEqual([
      ['web', 'Web'], ['queue', 'Queue'], ['scheduler', 'Scheduler'], ['other', 'Other'],
    ]);
    expect(column('services', 'ready')).toEqual(['http', 'none']);
    expect([...field<HTMLSelectElement>(rows('services')[0]!, 'ready').options].map((o) => [o.value, o.textContent])).toEqual([
      ['none', 'No check'], ['http', 'HTTP path'], ['port', 'Port answers'], ['log', 'Log pattern'],
    ]);
    expect(field(rows('services')[0]!, 'readyValue').value).toBe('/up');
    expect(hidden(field(rows('services')[0]!, 'readyValue'))).toBe(false);
    expect(hidden(field(rows('services')[1]!, 'readyValue'))).toBe(true);

    // Targets, the task-mode .env overrides and the blanked keys.
    expect(column('targets', 'name')).toEqual(['Admin']);
    expect(column('targets', 'url')).toEqual(['http://localhost:{port}/admin']);
    expect(column('env', 'key')).toEqual(['APP_URL', 'VITE_PORT']);
    expect(column('env', 'value')).toEqual(['http://localhost:{port}', '{port:vite}']);
    expect(column('blank', 'key')).toEqual(['STRIPE_SECRET']);

    expect(action('save')!.disabled).toBe(false);
    expect(action('redetect')).not.toBeNull();
    expect(errorArea().textContent).toBe('');
  });

  it('starts empty when the project has no recipe', async () => {
    await open({ state: { recipe: null, source: null, editable: true } });
    expect(rows('steps')).toHaveLength(0);
    expect(rows('services')).toHaveLength(0);
    expect(action('save')!.disabled).toBe(false);
  });

  it('splits a quoted command into argv on save and keeps what the form does not edit', async () => {
    const { client, onSaved, el } = await open();
    type(field(rows('steps')[0]!, 'command'), `composer install --no-interaction --optimize-autoloader="a b"`);
    type(field(rows('steps')[2]!, 'command'), `php -r 'echo "hi there";'`);
    type(field(rows('services')[1]!, 'command'), 'php artisan queue:work --queue="high priority,default"');
    submit();
    await settle();

    expect(client.saveLaunchRecipe).toHaveBeenCalledTimes(1);
    expect(client.saveLaunchRecipe.mock.calls[0]![0]).toBe('p1');
    const sent = saved(client);
    expect(sent.steps[0]).toEqual({ id: 'composer', run: ['composer', 'install', '--no-interaction', '--optimize-autoloader=a b'], when: 'changed:composer.lock' });
    expect(sent.steps[1]).toEqual({ id: 'migrate', label: 'Run migrations', run: ['php', 'artisan', 'migrate', '--force'], when: 'migrations' });
    expect(sent.steps[2]).toEqual({ id: 'hello', run: ['php', '-r', 'echo "hi there";'] });
    expect(sent.services[0]).toEqual({ id: 'serve', label: 'Web server', run: ['php', 'artisan', 'serve', '--port={port}'], kind: 'web', ready: { http: '/up' } });
    expect(sent.services[1]).toEqual({ id: 'queue', run: ['php', 'artisan', 'queue:work', '--queue=high priority,default'], kind: 'queue' });
    // The rest comes through as loaded.
    expect(sent.url).toBe('http://localhost:{port}');
    expect(sent.mainPort).toBe(8000);
    expect(sent.env).toEqual({ APP_URL: 'http://localhost:{port}', VITE_PORT: '{port:vite}' });
    expect(sent.targets).toEqual([{ name: 'Admin', url: 'http://localhost:{port}/admin' }]);
    expect(sent.taskMode).toEqual({ blankEnv: ['STRIPE_SECRET'] });
    expect(sent.database).toEqual({ migrations: 'database/migrations', connection: 'mysql' });
    expect(sent.readyTimeoutSeconds).toBe(120);

    // What the server answers goes to onSaved, and the dialog closes.
    expect(onSaved).toHaveBeenCalledWith(sent);
    expect(el.isConnected).toBe(false);
  });

  it('sends what was edited: when, kind, readiness, targets, overrides, blanked keys and the ports', async () => {
    const { client } = await open();
    choose(field<HTMLSelectElement>(rows('steps')[1]!, 'when'), 'changed');
    expect(hidden(field(rows('steps')[1]!, 'lockfile'))).toBe(false);
    type(field(rows('steps')[1]!, 'lockfile'), 'database/schema.sql');
    choose(field<HTMLSelectElement>(rows('steps')[0]!, 'when'), 'always');
    expect(hidden(field(rows('steps')[0]!, 'lockfile'))).toBe(true);
    choose(field<HTMLSelectElement>(rows('steps')[2]!, 'when'), 'migrations');
    choose(field<HTMLSelectElement>(rows('services')[1]!, 'kind'), 'scheduler');
    choose(field<HTMLSelectElement>(rows('services')[1]!, 'ready'), 'log');
    expect(hidden(field(rows('services')[1]!, 'readyValue'))).toBe(false);
    type(field(rows('services')[1]!, 'readyValue'), 'Processing jobs');
    choose(field<HTMLSelectElement>(rows('services')[0]!, 'ready'), 'port');
    expect(hidden(field(rows('services')[0]!, 'readyValue'))).toBe(true);
    type(field(rows('targets')[0]!, 'name'), 'Admin panel');
    type(field(section('general'), 'url'), 'http://localhost:{port}/home');
    type(field(section('general'), 'mainPort'), '');
    type(field(rows('env')[1]!, 'key'), 'VITE_DEV_PORT');
    type(field(rows('blank')[0]!, 'key'), 'STRIPE_KEY');
    submit();
    await settle();

    const sent = saved(client);
    expect(sent.steps.map((s) => s.when)).toEqual([undefined, 'changed:database/schema.sql', 'migrations']);
    expect(sent.services[1]).toEqual({ id: 'queue', run: ['php', 'artisan', 'queue:work'], kind: 'scheduler', ready: { log: 'Processing jobs' } });
    expect(sent.services[0]!.ready).toEqual({ port: true });
    expect(sent.targets[0]).toEqual({ name: 'Admin panel', url: 'http://localhost:{port}/admin' });
    expect(sent.url).toBe('http://localhost:{port}/home');
    expect('mainPort' in sent).toBe(false);
    expect(sent.env).toEqual({ APP_URL: 'http://localhost:{port}', VITE_DEV_PORT: '{port:vite}' });
    expect(sent.taskMode).toEqual({ blankEnv: ['STRIPE_KEY'] });
  });

  it('keeps readiness checks the select cannot show next to the one it edits', async () => {
    const both: Recipe = { ...clone(DETECTED), services: [{ id: 'dev', run: ['npm', 'run', 'dev'], kind: 'web', ready: { http: '/up', log: 'ready in' } }] };
    const { client } = await open({ state: { recipe: both, source: 'settings', editable: true } });
    type(field(rows('services')[0]!, 'readyValue'), '/health');
    submit();
    await settle();
    expect(saved(client).services[0]!.ready).toEqual({ http: '/health', log: 'ready in' });
  });

  it('adds, removes and reorders rows', async () => {
    const { client } = await open();
    const stepRows = () => rows('steps').map((row) => field(row, 'id').value);
    (section('steps').querySelector('[data-action="add"]') as HTMLButtonElement).click();
    expect(stepRows()).toEqual(['composer', 'migrate', 'hello', '']);
    expect(rows('steps')[3]!.getAttribute('aria-label')).toBe('Step 4');
    type(field(rows('steps')[3]!, 'id'), 'build');
    type(field(rows('steps')[3]!, 'command'), 'npm run build');

    const buttons = (index: number, name: string) => rows('steps')[index]!.querySelector<HTMLButtonElement>(`[data-action="${name}"]`)!;
    expect(buttons(0, 'up').disabled).toBe(true);
    expect(buttons(3, 'down').disabled).toBe(true);
    buttons(3, 'up').click();
    expect(stepRows()).toEqual(['composer', 'migrate', 'build', 'hello']);
    buttons(0, 'down').click();
    expect(stepRows()).toEqual(['migrate', 'composer', 'build', 'hello']);
    expect(rows('steps').map((row) => row.getAttribute('aria-label'))).toEqual(['Step 1', 'Step 2', 'Step 3', 'Step 4']);
    buttons(1, 'remove').click();
    expect(stepRows()).toEqual(['migrate', 'build', 'hello']);
    expect(buttons(0, 'remove').getAttribute('aria-label')).toBe('Remove Step 1');

    (section('env').querySelector('[data-action="add"]') as HTMLButtonElement).click();
    type(field(rows('env')[2]!, 'key'), 'EXTRA');
    type(field(rows('env')[2]!, 'value'), '1');
    rows('env')[0]!.querySelector<HTMLButtonElement>('[data-action="remove"]')!.click();
    // A row left empty is not sent.
    (section('blank').querySelector('[data-action="add"]') as HTMLButtonElement).click();
    submit();
    await settle();
    const sent = saved(client);
    expect(sent.steps.map((s) => s.id)).toEqual(['migrate', 'build', 'hello']);
    expect(sent.env).toEqual({ VITE_PORT: '{port:vite}', EXTRA: '1' });
    expect(sent.taskMode).toEqual({ blankEnv: ['STRIPE_SECRET'] });
  });

  it('does not send a recipe with a quote that is never closed', async () => {
    const { client, el } = await open();
    type(field(rows('services')[0]!, 'command'), 'php artisan serve --name="my app');
    submit();
    await settle();
    expect(client.saveLaunchRecipe).not.toHaveBeenCalled();
    expect(el.isConnected).toBe(true);
    expect(issuesOf(rows('services')[0]!)).toEqual(['This command has a quote that is never closed.']);
    expect(field(rows('services')[0]!, 'command').getAttribute('aria-invalid')).toBe('true');
    expect(action('save')!.disabled).toBe(false);
    // Closing the quote and saving again clears the message.
    type(field(rows('services')[0]!, 'command'), 'php artisan serve --name="my app"');
    submit();
    await settle();
    expect(client.saveLaunchRecipe).toHaveBeenCalledTimes(1);
  });

  it('Re-detect fills the form without saving', async () => {
    const { client, onSaved } = await open();
    type(field(rows('steps')[0]!, 'id'), 'edited');
    action('redetect')!.click();
    await settle();

    expect(client.detectLaunchRecipe).toHaveBeenCalledWith('p1');
    expect(client.saveLaunchRecipe).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
    expect(dialog()!.open).toBe(true);
    expect(field(section('general'), 'mainPort').value).toBe('');
    expect(column('steps', 'id')).toEqual(['npm']);
    expect(column('steps', 'command')).toEqual(['npm install']);
    expect(column('steps', 'when')).toEqual(['changed']);
    expect(field(rows('steps')[0]!, 'lockfile').value).toBe('package-lock.json');
    expect(column('services', 'command')).toEqual(['npm run dev -- --port {port}']);
    expect(column('services', 'ready')).toEqual(['port']);
    expect(rows('targets')).toHaveLength(0);
    expect(rows('env')).toHaveLength(0);
    expect(rows('blank')).toHaveLength(0);
    expect(dialog()!.querySelector('.recipe-editor__status')!.textContent).toBe('Filled in from what was detected. Nothing is saved until you save the recipe.');

    // The detected recipe is the new base: what it has and the form does not edit is saved with it.
    submit();
    await settle();
    expect(saved(client)).toEqual({ url: 'http://localhost:{port}', env: {}, steps: [{ id: 'npm', run: ['npm', 'install'], when: 'changed:package-lock.json' }], services: [{ id: 'dev', run: ['npm', 'run', 'dev', '--', '--port', '{port}'], kind: 'web', ready: { port: true } }], targets: [] });
    expect(saved(client)).not.toHaveProperty('database');
    expect(saved(client)).not.toHaveProperty('readyTimeoutSeconds');
  });

  it('Re-detect leaves the form alone when nothing is detected', async () => {
    const { client } = await open({ detected: null });
    action('redetect')!.click();
    await settle();
    expect(client.saveLaunchRecipe).not.toHaveBeenCalled();
    expect(column('steps', 'id')).toEqual(['composer', 'migrate', 'hello']);
    expect(dialog()!.querySelector('.recipe-editor__status')!.textContent).toBe("Nothing could be detected in the project's folder. The form is as it was.");
    expect(action('redetect')!.disabled).toBe(false);
  });

  it('shows server issues inline', async () => {
    const refusal = new ApiError(400, 'validation_error', 'The recipe is not valid: services.0.run: …', {
      issues: [
        { path: 'services.0.run', message: 'The command "php artisan migrate:fresh" is refused: it wipes the database.' },
        { path: 'steps.1.id', message: 'Use lowercase letters, digits and dashes.' },
        { path: 'steps.1.when', message: 'Name a file inside the folder.' },
        { path: 'targets.0.url', message: 'Use an http or https address.' },
        { path: 'url', message: 'Use an http or https address.' },
        { path: 'env.VITE_PORT', message: 'A value must be one line.' },
        { path: 'taskMode.blankEnv.0', message: 'Use letters, digits and underscores.' },
        { path: 'readyTimeoutSeconds', message: 'Expected a number.' },
        { path: '', message: 'The recipe has too many things in it.' },
      ],
    });
    const save = vi.fn()
      .mockRejectedValueOnce(refusal)
      .mockImplementation(async (_id: string, recipe: unknown) => recipe as Recipe);
    const { client, onSaved, el } = await open({ save });
    submit();
    await settle();

    expect(el.isConnected).toBe(true);
    expect(onSaved).not.toHaveBeenCalled();
    expect(issuesOf(rows('services')[0]!)).toEqual(['The command "php artisan migrate:fresh" is refused: it wipes the database.']);
    expect(field(rows('services')[0]!, 'command').getAttribute('aria-invalid')).toBe('true');
    expect(issuesOf(rows('steps')[1]!)).toEqual(['Use lowercase letters, digits and dashes.', 'Name a file inside the folder.']);
    expect(field(rows('steps')[1]!, 'id').getAttribute('aria-invalid')).toBe('true');
    expect(issuesOf(rows('steps')[0]!)).toEqual([]);
    expect(issuesOf(rows('targets')[0]!)).toEqual(['Use an http or https address.']);
    expect(issuesOf(rows('env')[1]!)).toEqual(['A value must be one line.']);
    expect(issuesOf(rows('blank')[0]!)).toEqual(['Use letters, digits and underscores.']);
    expect(field(section('general'), 'url').getAttribute('aria-invalid')).toBe('true');
    expect(section('general').querySelector('.recipe-editor__issue')!.textContent).toBe('Use an http or https address.');
    // What does not belong to a row or field is in the error area, as the server worded it.
    expect(errorArea().textContent).toContain('readyTimeoutSeconds: Expected a number.');
    expect(errorArea().textContent).toContain('The recipe has too many things in it.');
    expect(errorArea().textContent).not.toContain('refused');
    expect(action('save')!.disabled).toBe(false);
    // The first field with an issue, top to bottom, has the focus.
    expect(document.activeElement).toBe(field(section('general'), 'url'));

    // Saving again starts clean.
    submit();
    await settle();
    expect(client.saveLaunchRecipe).toHaveBeenCalledTimes(2);
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it('shows an issue about an env key on the key, and one about its value on the value', async () => {
    const refusal = new ApiError(400, 'validation_error', 'The recipe is not valid: env.VITE_PORT: …', {
      issues: [
        { path: 'env.APP_URL', message: 'must be a single line' },
        { path: 'env.VITE_PORT', message: 'must be a plain environment variable name', on: 'key' },
      ],
    });
    const { el } = await open({ save: vi.fn().mockRejectedValueOnce(refusal) });
    submit();
    await settle();

    expect(el.isConnected).toBe(true);
    const [url, port] = [rows('env')[0]!, rows('env')[1]!];
    expect(field(url, 'value').getAttribute('aria-invalid')).toBe('true');
    expect(field(url, 'key').hasAttribute('aria-invalid')).toBe(false);
    expect(field(port, 'key').getAttribute('aria-invalid')).toBe('true');
    expect(field(port, 'value').hasAttribute('aria-invalid')).toBe(false);
    expect(issuesOf(port)).toEqual(['must be a plain environment variable name']);
  });

  it('shows any other failure in the error area and keeps the form', async () => {
    const save = vi.fn().mockRejectedValue(new ApiError(500, 'error', 'The project could not be saved.', undefined));
    const { client, el } = await open({ save });
    submit();
    await settle();
    expect(client.saveLaunchRecipe).toHaveBeenCalledTimes(1);
    expect(errorArea().textContent).toBe('The project could not be saved.');
    expect(el.isConnected).toBe(true);
    expect(column('steps', 'id')).toEqual(['composer', 'migrate', 'hello']);
  });

  it('says why when the recipe cannot be loaded', async () => {
    const client = { launchRecipe: vi.fn(async () => { throw new ApiError(404, 'not_found', 'Project not found.', undefined); }), saveLaunchRecipe: vi.fn(), detectLaunchRecipe: vi.fn() };
    openRecipeEditor({ client: client as unknown as OrqestriaClient, projectId: 'p1' });
    await settle();
    expect(errorArea().textContent).toBe('Project not found.');
    expect(action('save')!.disabled).toBe(true);
  });

  it('is read-only when a repo file is in charge', async () => {
    const { client, el } = await open({ state: { recipe: clone(RECIPE), source: 'repo', editable: false } });
    const note = dialog()!.querySelector('.recipe-editor__note')!;
    expect(note.textContent).toBe("This project's .orqestria/launch.json is in charge; edit it in the repository.");
    // The lists are still there to read.
    expect(column('steps', 'id')).toEqual(['composer', 'migrate', 'hello']);
    expect(column('services', 'command')).toEqual(['php artisan serve --port={port}', 'php artisan queue:work']);
    expect(field(section('general'), 'url').value).toBe('http://localhost:{port}');
    const controls = [...dialog()!.querySelectorAll<HTMLInputElement | HTMLSelectElement>('input, select, textarea')];
    expect(controls.length).toBeGreaterThan(20);
    for (const control of controls) {
      const fixed = control.tagName === 'SELECT' ? control.disabled : (control as HTMLInputElement).readOnly || control.disabled;
      expect(fixed, control.getAttribute('data-field') ?? control.outerHTML).toBe(true);
    }
    // Nothing to change the lists or save with.
    for (const name of ['add', 'up', 'down', 'remove', 'redetect', 'save']) expect(dialog()!.querySelector(`[data-action="${name}"]`), name).toBeNull();
    const submitEvent = new Event('submit', { cancelable: true });
    dialog()!.querySelector('form')!.dispatchEvent(submitEvent);
    await settle();
    expect(client.saveLaunchRecipe).not.toHaveBeenCalled();
    action('cancel')!.click();
    expect(el.isConnected).toBe(false);
  });

  it('closes on Cancel, the close button and Escape without saving', async () => {
    const first = await open();
    action('cancel')!.click();
    expect(first.el.isConnected).toBe(false);
    const second = await open();
    dialog()!.querySelector<HTMLButtonElement>('.recipe-editor__close')!.click();
    expect(second.el.isConnected).toBe(false);
    const third = await open();
    dialog()!.dispatchEvent(new Event('cancel', { cancelable: true }));
    expect(third.el.isConnected).toBe(false);
    for (const { client } of [first, second, third]) expect(client.saveLaunchRecipe).not.toHaveBeenCalled();
  });

  it('reads in the language of the page', async () => {
    overwriteGetLocale(() => 'hu');
    await open();
    expect(dialog()!.querySelector('h2')!.textContent).toBe('Recept szerkesztése');
    expect(action('save')!.textContent).toContain('Recept mentése');
    expect(rows('steps')[0]!.getAttribute('aria-label')).toBe('1. lépés');
    overwriteGetLocale(() => 'de');
    document.querySelectorAll('dialog').forEach((d) => d.remove());
    await open();
    expect(dialog()!.querySelector('h2')!.textContent).toBe('Rezept bearbeiten');
  });
});
