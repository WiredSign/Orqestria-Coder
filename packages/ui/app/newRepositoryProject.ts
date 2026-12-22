import { m } from '@orqestria/i18n';
import { ApiError, type OrqestriaClient } from '../src/client/api';
import { h } from '../src/dom';
import { chooseProjectLocation } from './folderPicker';

export interface RepositoryProjectPageDeps {
  client: OrqestriaClient;
  query: URLSearchParams;
  isCurrent: () => boolean;
  onProjectCreated?: (projectId: string, isCurrent: () => boolean) => Promise<void>;
}

/** The OS link and browser hash select a preview only; the runtime resolves URL and team. */
export async function renderRepositoryProjectPage(root: HTMLElement, deps: RepositoryProjectPageDeps): Promise<void> {
  const { client, query, isCurrent, onProjectCreated } = deps;
  const slug = query.get('repository') ?? '';
  const keys = [...query.keys()];
  const back = () => h('a', { href: '#/catalog', class: 'catalog-repository-back' }, m.catalog_repositories_back());
  if (keys.length !== 1 || keys[0] !== 'repository' || !/^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/.test(slug)) {
    root.replaceChildren(back(), h('p', { role: 'alert' }, m.catalog_repositories_invalid_link()));
    return;
  }

  async function load(): Promise<void> {
    if (!isCurrent()) return;
    root.replaceChildren(back(), h('p', { role: 'status' }, m.catalog_loading()));
    try {
      const preview = await client.repositoryProjectPreview(slug);
      if (!isCurrent()) return;
      const repository = preview.repository;
      const source = new URL(repository.repoUrl);
      if (repository.id !== slug || source.protocol !== 'https:' || source.hostname !== 'github.com' || source.username || source.password || source.port || source.hash || source.search) throw new Error();
      const sourceLink = h('a', { href: source.href, target: '_blank', rel: 'noopener noreferrer', class: 'catalog-repository-source' }, repository.repoUrl); // i18n-ignore: link security attributes
      const team = h('ul', { class: 'catalog-repository-team' }, ...preview.agents.map(agent => h('li', {},
        h('strong', {}, agent.name), h('span', {}, agent.role),
        !agent.available ? h('small', {}, m.catalog_repositories_agent_added())
          : agent.enabled === false ? h('small', {}, m.catalog_repositories_agent_disabled()) : null,
      )));
      const name = h('input', { id: 'catalog-repository-name', type: 'text', required: true, maxlength: 120, autocomplete: 'off' });
      name.value = repository.name;
      const parentPath = h('input', { id: 'catalog-repository-parent', type: 'text', required: true, autocomplete: 'off', spellcheck: 'false', 'aria-describedby': 'catalog-repository-parent-hint' });
      const browse = h('button', { type: 'button', class: 'cai-button' }, m.catalog_choose_folder());
      const submit = h('button', { type: 'submit', class: 'cai-button cai-button--dark' }, m.catalog_repositories_create());
      const status = h('p', { role: 'status', 'aria-live': 'polite', class: 'catalog-repository-status' });
      const open = h('button', { type: 'button', class: 'cai-button', hidden: true }, m.catalog_repositories_open());
      const form = h('form', { class: 'catalog-repository-form' },
        h('div', { class: 'catalog-field' }, h('label', { for: name.id }, m.catalog_project_name()), name),
        h('div', { class: 'catalog-field' }, h('label', { for: parentPath.id }, m.catalog_folder()),
          h('div', { class: 'catalog-repository-folder' }, parentPath, browse),
          h('p', { id: 'catalog-repository-parent-hint', class: 'catalog-repository-hint' }, m.catalog_repositories_parent_hint())),
        h('p', { class: 'catalog-repository-hint' }, m.catalog_repositories_scope()), submit, status, open,
      );
      let busy = false;
      let picking = false;
      let completedProjectId: string | null = null;
      // Keep the same key after an ambiguous network failure; changing the destination is a new intent.
      let intent: { payload: string; key: string } | null = null;
      function setBusy(value: boolean) {
        busy = value;
        form.setAttribute('aria-busy', String(value));
        name.disabled = parentPath.disabled = browse.disabled = value || completedProjectId !== null;
        submit.disabled = value || picking || completedProjectId !== null;
        open.disabled = value;
      }
      async function openCreated() {
        if (!isCurrent() || !completedProjectId || !onProjectCreated || busy) return;
        setBusy(true);
        try {
          await onProjectCreated(completedProjectId, isCurrent);
        } catch {
          if (isCurrent()) status.textContent = m.catalog_repositories_open_failed();
        } finally {
          if (isCurrent()) setBusy(false);
        }
      }
      open.addEventListener('click', () => void openCreated());
      browse.addEventListener('click', () => {
        if (busy || picking || completedProjectId || !isCurrent()) return;
        picking = true;
        browse.disabled = submit.disabled = true;
        void (async () => {
          try {
            const mac = await client.setupState().then(state => state.platform === 'darwin').catch(() => false);
            if (!isCurrent()) return;
            const picked = await chooseProjectLocation(client, parentPath.value.trim() || undefined, mac);
            if (picked && isCurrent()) parentPath.value = picked.path;
          } catch (error) {
            if (isCurrent()) status.textContent = error instanceof ApiError ? error.message : m.catalog_repositories_create_failed();
          } finally {
            picking = false;
            if (isCurrent()) setBusy(false);
          }
        })();
      });
      form.addEventListener('submit', event => {
        event.preventDefault();
        if (busy || picking || completedProjectId || !isCurrent() || !form.reportValidity()) return;
        const input = { name: name.value.trim(), parentPath: parentPath.value.trim(), ...(preview.previewId ? {previewId: preview.previewId} : {}) };
        if (!input.name || !input.parentPath) return;
        const payload = JSON.stringify(input);
        if (!intent || intent.payload !== payload) intent = { payload, key: crypto.randomUUID() };
        const key = intent.key;
        setBusy(true);
        status.textContent = m.catalog_repositories_creating();
        void (async () => {
          try {
            const result = await client.createRepositoryProject(slug, input, key);
            if (!isCurrent()) return;
            completedProjectId = result.projectId;
            submit.textContent = m.catalog_repositories_created();
            status.textContent = m.catalog_repositories_created_note();
            open.hidden = !onProjectCreated;
          } catch (error) {
            if (isCurrent()) status.textContent = error instanceof ApiError ? error.message : m.catalog_repositories_create_failed();
          } finally {
            if (isCurrent()) setBusy(false);
          }
          if (isCurrent() && completedProjectId) await openCreated();
        })();
      });
      root.replaceChildren(back(), h('header', { class: 'catalog-repository-heading' },
        h('p', { class: 'catalog-repository-eyebrow' }, m.catalog_repositories_title()),
        h('h2', {}, repository.name), h('p', { class: 'catalog-intro' }, m.catalog_repositories_intro())),
        h('div', { class: 'catalog-grid catalog-repository-grid' },
          h('section', { class: 'catalog-panel' }, h('h3', {}, m.catalog_repositories_source()), sourceLink,
            repository.kind === 'generator' ? h('p', { class: 'catalog-repository-hint' }, m.catalog_repositories_generator_note())
              : repository.kind === 'reference' ? h('p', { class: 'catalog-repository-hint' }, m.catalog_repositories_reference_note()) : null,
            h('h3', {}, m.catalog_repositories_team()), team, h('p', { class: 'catalog-repository-hint' }, m.catalog_repositories_team_note())),
          h('section', { class: 'catalog-panel' }, h('h3', {}, m.catalog_repositories_create()), form)));
    } catch (error) {
      if (!isCurrent()) return;
      const retry = h('button', { type: 'button', class: 'cai-button' }, m.catalog_repositories_retry());
      retry.addEventListener('click', () => { retry.disabled = true; void load(); });
      root.replaceChildren(back(), h('p', { role: 'alert' }, error instanceof ApiError ? error.message : m.catalog_repositories_load_failed()), retry);
    }
  }
  await load();
}
