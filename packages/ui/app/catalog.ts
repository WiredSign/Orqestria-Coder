import { formatPackageVersion } from '../src/packageVersion';
import {
  getLocale, m
} from '@orqestria/i18n';
import {
  ApiError
} from '../src/client/api';
import type {
  CatalogKind, CatalogPreview, OrqestriaClient
} from '../src/client/api';
import {
  h, icon
} from '../src/dom';
import '../src/catalog.css';
import {
  openLocationPicker
} from './folderPicker';
import { renderRepositoryProjectPage } from './newRepositoryProject';
import { createCatalogBrowser } from './catalogBrowser';
let exportUrl: string | null = null;
let pageGeneration = 0;
let disposeBrowser: (() => void) | null = null;
let closeApproval: (() => void) | null = null;
interface Approval {
  dialog: HTMLDialogElement;
  body: HTMLDivElement;
  title: HTMLHeadingElement;
  status: HTMLParagraphElement;
  dismiss: HTMLButtonElement;
  installing: boolean;
}
function revokeExport() {
  if (exportUrl) URL.revokeObjectURL(exportUrl);
  exportUrl = null;
}
export function leaveCatalogPage() {
  pageGeneration++;
  disposeBrowser?.();
  disposeBrowser = null;
  closeApproval?.();
  revokeExport();
}
const kinds: CatalogKind[] = ['skill', 'agent', 'team', 'workflow', 'project'];
const kindName = (kind: CatalogKind) => ({
  skill: m.catalog_skill, agent: m.catalog_agent, team: m.catalog_team, workflow: m.catalog_workflow,
  project: m.catalog_project
})[kind]();
let fieldSequence = 0;
function field(label: string, control: HTMLElement) {
  const id = `catalog-field-${++fieldSequence}`;
  control.id = id;
  return h('div', {class: 'catalog-field'}, h('label', {for: id}, label), control);
}
function input(required = false) {
  return h('input', {
    type: 'text', required
  });
}
function choices(rows: Array<{
  id: string;
  name: string
}>) {
  return h('select', {
    required: true
  }, ...rows.map(row => h('option', {
    value: row.id
  }, row.name)));
}
function checks(rows: Array<{
  id: string;
  name: string
}>, label: string) {
  const node = h('fieldset', {}, h('legend', {}, label));
  for (const row of rows) node.append(h('label', {
    class: 'catalog-check'
  }, h('input', {
    type: 'checkbox', value: row.id
  }), row.name));
  return {
    node, values: () => Array.from(node.querySelectorAll<HTMLInputElement>('input:checked')).map(el => el.value)
  };
}
export async function renderCatalogPage(root: HTMLElement, deps: {
  client: OrqestriaClient;
  route?: string;
  onProjectCreated?: (projectId: string, isCurrent: () => boolean) => Promise<void>;
  activeProjectId?: string | null;
}) {
  leaveCatalogPage();
  const generation = pageGeneration;
  const {
    client
  } = deps;
  const query = new URLSearchParams((deps.route ?? location.hash).split('?')[1] ?? '');
  if (query.has('repository')) {
    await renderRepositoryProjectPage(root, {
      client, query, isCurrent: () => generation === pageGeneration, onProjectCreated: deps.onProjectCreated,
    });
    return;
  }
  const requestedKind = query.get('kind');
  const browser = createCatalogBrowser({client, ...(requestedKind && [...kinds, 'repository'].includes(requestedKind as CatalogKind) ? {initialKind: requestedKind as CatalogKind | 'repository'} : {})});
  disposeBrowser = browser.dispose;
  const status = h('p', {
    role: 'status', 'aria-live': 'polite', class: 'catalog-status'
  });
  let busy = false;
  const run = async (operation: () => Promise<void>, errorStatus = status) => {
    if (busy) return;
    busy = true;
    root.setAttribute('aria-busy', 'true');
    const buttons = [...root.querySelectorAll<HTMLButtonElement>('button[type=submit]')].map(button => ({
      button, disabled: button.disabled
    }));
    buttons.forEach(({
      button
    }) => {
      button.disabled = true;
    });
    try {
      await operation();
    } catch (error) {
      errorStatus.textContent = error instanceof ApiError ? error.message : m.catalog_error();
    } finally {
      busy = false;
      root.removeAttribute('aria-busy');
      buttons.forEach(({
        button, disabled
      }) => {
        button.disabled = button.dataset.locked === 'true' || disabled;
      });
    }
  };
    const heading = h('p', {
      class: 'catalog-intro'
    }, m.catalog_intro());
    type View = 'browse' | 'install' | 'library' | 'export';
    const views: View[] = ['browse', 'install', 'library', 'export'];
    const panels = Object.fromEntries(views.map(view => [view, h('div', {
      id: `catalog-panel-${view}`, role: 'tabpanel', class: `catalog-view catalog-view--${view}`,
      'aria-labelledby': `catalog-tab-${view}`, tabindex: '0', hidden: view !== 'browse'
    })])) as Record<View, HTMLDivElement>;
    const tabs = h('div', {class: 'catalog-tabs', role: 'tablist', 'aria-label': m.catalog_title()});
    const labels = {browse: m.catalog_tab_browse(), install: m.catalog_tab_install(), library: m.catalog_tab_library(), export: m.catalog_tab_export()};
    const tabButtons = views.map(view => {
      const button = h('button', {
        type: 'button', class: 'cai-button catalog-tab', role: 'tab', id: `catalog-tab-${view}`,
        'aria-controls': panels[view].id, 'data-catalog-view': view
      }, labels[view]);
      button.addEventListener('click', () => selectView(view));
      tabs.append(button);
      return button;
    });
    function selectView(view: View) {
      for (const [index, candidate] of views.entries()) {
        const selected = candidate === view;
        panels[candidate].hidden = !selected;
        tabButtons[index]!.setAttribute('aria-selected', String(selected));
        tabButtons[index]!.tabIndex = selected ? 0 : -1;
      }
    }
    tabs.addEventListener('keydown', event => {
      const index = tabButtons.findIndex(button => button === event.target);
      if (index < 0) return;
      const next = ({ArrowRight: (index + 1) % views.length, ArrowLeft: (index + views.length - 1) % views.length,
        Home: 0, End: views.length - 1} as Record<string, number>)[event.key];
      if (next === undefined) return;
      event.preventDefault();
      selectView(views[next]!);
      tabButtons[next]!.focus();
    });
    panels.browse.append(browser.element);
    selectView('browse');
    root.replaceChildren(h('div', {class: 'catalog-workspace'}, heading, tabs, status, ...views.map(view => panels[view])));
  try {
    const [library, agents, skills, workflows, projects] = await Promise.all([client.catalogLibrary(),
    client.agents(), client.skills(), client.workflows(), client.projects()]);
    if (generation !== pageGeneration) return;
    library.templates ??= [];
    const section = (title: string, view: View, note?: string) => {
      const node = h('section', {
        class: 'catalog-panel'
      }, h('h2', {}, title), note ? h('p', {class: 'catalog-note'}, note) : null);
      panels[view].append(node);
      return node;
    };
    const exportPanel = section(m.catalog_export(), 'export', m.catalog_export_note());
    const kind = h('select', {}, ...kinds.map(k => h('option', {
      value: k
    }, kindName(k))));
    const source = choices([]);
    const sources = {
      skill: skills, agent: agents, team: library.teams, workflow: workflows.map(w => ({
        id: w.key, name: w.name
      })), project: projects
    };
    const updateSources = () => {
      source.replaceChildren(...sources[kind.value as CatalogKind].map(row => h('option', {
        value: row.id
      }, row.name)));
      projectOptions.hidden = kind.value !== 'project';
    };
    const packageId = input(true), version = input(true), name = input(true), description = h('textarea'),
    readme = h('textarea'), requirements = h('textarea');
    packageId.pattern = '[a-z0-9][a-z0-9-]{0,79}';
    version.value = '1.0.0';
    // i18n-ignore: semver
    const selectedAgents = checks(agents, m.catalog_agents()), selectedWorkflows = checks(workflows.map(w => ({
      id: w.key, name: w.name
    })), m.catalog_workflows());
    const projectOptions = h('div', {}, selectedAgents.node, selectedWorkflows.node);
    kind.addEventListener('change', updateSources);
    updateSources();
    const exportForm = h('form', {class: 'catalog-export-form'}, field(m.catalog_kind(), kind), field(m.catalog_source(), source), field(m.catalog_slug(),
    packageId), field(m.catalog_version(), version), field(m.catalog_name(), name), field(m.catalog_description(),
    description), h('details', {class: 'catalog-disclosure catalog-export-details'}, h('summary', {}, m.catalog_export_details()),
    h('div', {class: 'catalog-disclosure-body'}, field(m.catalog_readme(), readme), field(m.catalog_requirements(), requirements))),
    projectOptions, h('p', {class: 'catalog-note'}, m.catalog_manifest_note()), h('button', {
      type: 'submit', class: 'cai-button cai-button--dark'
    }, m.catalog_prepare_export()));
    let exportRevision = 0;
    const invalidateExport = () => {
      exportRevision++;
      revokeExport();
      previewRoot.querySelector('a[download]')?.remove();
    };
    exportForm.addEventListener('input', invalidateExport);
    exportForm.addEventListener('change', invalidateExport);
    exportForm.addEventListener('submit', e => {
      e.preventDefault();
      invalidateExport();
      const revision = exportRevision;
      const downloadName = `${packageId.value.trim()}.orqestria.json`;
      void run(async () => {
        const bundle = await client.catalogExport({
          kind: kind.value as CatalogKind, id: source.value, package: {
            id: packageId.value.trim(), version: version.value.trim(), name: name.value.trim(), description: description.value,
            readme: readme.value, requirements: requirements.value.split('\n').map(s => s.trim()).filter(Boolean)
          }, ...(kind.value === 'project' ? {
            agentIds: selectedAgents.values(), workflowIds: selectedWorkflows.values()
          } : {})
        });
        if (generation !== pageGeneration || revision !== exportRevision) return;
        const downloadedPreview = await client.catalogPreview({
          bundle
        });
        if (generation !== pageGeneration || revision !== exportRevision) return;
        await showPreview(downloadedPreview);
        exportUrl = URL.createObjectURL(new Blob([JSON.stringify(bundle)], {
          type: 'application/json'
        }));
        const a = h('a', {
          href: exportUrl, download: downloadName, class: 'cai-button'
        }, m.catalog_download());
        previewRoot.prepend(a);
      });
    });
    const previewRoot = h('div', {class: 'catalog-export-preview'});
    exportPanel.append(exportForm, previewRoot);
    const importPanel = section(m.catalog_import(), 'install', m.catalog_install_note());
    const file = h('input', {
      type: 'file', accept: '.orqestria.json,application/json', 'aria-describedby': 'catalog-file-hint'
    });
    const slug = input(true), remoteVersion = input(true);
    const remoteForm = h('form', {class: 'catalog-remote-form'}, field(m.catalog_remote(), slug), field(m.catalog_version(), remoteVersion), h('button', {
      type: 'submit', class: 'cai-button'
    }, m.catalog_preview()));
    const remoteDetails = h('details', {class: 'catalog-disclosure catalog-remote-details'},
      h('summary', {}, m.catalog_remote_details()), h('div', {class: 'catalog-disclosure-body'},
      h('p', {class: 'catalog-note'}, m.catalog_remote_note()), remoteForm));
    importPanel.append(h('div', {class: 'catalog-file-picker'}, icon('bx-package'),
      h('div', {}, field(m.catalog_file(), file), h('p', {id: 'catalog-file-hint', class: 'catalog-note'}, m.catalog_file_hint()))), remoteDetails);
    file.addEventListener('change', () => {
      void run(async () => {
        const selected = file.files?.[0];
        if (!selected) return;
        if (selected.size > 64 * 1024 * 1024) throw new Error();
        await requestPreview(async () => client.catalogPreview({
          bundle: JSON.parse(await selected.text())
        }));
      });
    });
    remoteForm.addEventListener('submit', e => {
      e.preventDefault();
      void run(async () => requestPreview(() => client.catalogPreview({
        slug: slug.value.trim(), version: remoteVersion.value.trim()
      })));
    });
    browser.element.addEventListener('click', event => {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const card = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a.catalog-browser-card') : null;
      if (!card) return;
      const params = new URLSearchParams(card.hash.split('?')[1] ?? '');
      const packageSlug = params.get('package'), version = params.get('version');
      if (!packageSlug || !version) return;
      event.preventDefault();
      void run(() => requestPreview(() => client.catalogPreview({slug: packageSlug, version})));
    });
    async function requestPreview(load: () => Promise<CatalogPreview>) {
      if (generation !== pageGeneration) return;
      closeApproval?.();
      const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const titleId = `catalog-approval-${++fieldSequence}`;
      const title = h('h2', {id: titleId, tabindex: '-1'}, m.catalog_review_title());
      const dismiss = h('button', {type: 'button', class: 'cai-button', 'data-catalog-dismiss': ''}, m.catalog_cancel());
      const approval: Approval = {
        dialog: h('dialog', {class: 'cai-dialog catalog-install-dialog', 'aria-labelledby': titleId}),
        body: h('div', {class: 'catalog-approval-body'}),
        status: h('p', {role: 'alert', class: 'catalog-approval-status'}),
        title, dismiss, installing: false
      };
      let cancelled!: () => void;
      const cancellation = new Promise<void>(resolve => { cancelled = resolve; });
      const finish = () => {
        cancelled();
        if (closeApproval === finish) closeApproval = null;
        if (approval.dialog.open) approval.dialog.close();
        approval.dialog.remove();
        if (opener?.isConnected) opener.focus();
      };
      closeApproval = finish;
      dismiss.addEventListener('click', () => { if (!approval.installing) finish(); });
      approval.dialog.addEventListener('cancel', event => {
        event.preventDefault();
        if (!approval.installing) finish();
      });
      approval.dialog.addEventListener('close', finish, {once: true});
      approval.dialog.append(h('header', {class: 'catalog-approval-header'}, title, dismiss), approval.status, approval.body);
      root.append(approval.dialog);
      approval.dialog.showModal();
      title.focus();
      const valid = () => generation === pageGeneration && approval.dialog.isConnected && approval.dialog.open;
      const fetchPreview = async () => {
        approval.status.textContent = '';
        approval.body.replaceChildren(h('p', {role: 'status'}, m.catalog_loading()));
        try {
          const preview = await load();
          if (valid()) await showPreview(preview, approval.body, approval);
        } catch (error) {
          if (!valid()) return;
          approval.status.textContent = error instanceof ApiError ? error.message : m.catalog_error();
          const retry = h('button', {type: 'button', class: 'cai-button', 'data-catalog-retry': ''}, m.catalog_retry());
          retry.addEventListener('click', () => { void run(() => Promise.race([fetchPreview(), cancellation]), approval.status); });
          approval.body.replaceChildren(retry);
        }
      };
      // Closing the dialog releases the page immediately, even if the request is still pending.
      // The validity check above ignores any late response from that request.
      await Promise.race([fetchPreview(), cancellation]);
    }
    async function showPreview(preview: CatalogPreview, target = previewRoot, approval?: Approval) {
      if (generation !== pageGeneration) return;
      revokeExport();
      const pkg = preview.package;
      const alreadyInstalled = preview.installed && pkg.kind !== 'project';
      const hasProjectContent = (preview.counts.agents ?? 0) > 0 || (preview.counts.skills ?? 0) > 0;
      const canAddToProject = alreadyInstalled && hasProjectContent && projects.length > 0;
      if (canAddToProject && approval) approval.title.textContent = m.catalog_add_to_project();
      const existingNote = preview.existing && preview.existing.installed > 0
        ? m.catalog_existing_partial({ installed: new Intl.NumberFormat(getLocale()).format(preview.existing.installed), total: new Intl.NumberFormat(getLocale()).format(preview.existing.total) })
        : null;
      let completed = false;
      const notify = (message: string) => {
        status.textContent = message;
        if (approval) approval.status.textContent = message;
      };
      const manifest = h('ul', {
        class: 'catalog-manifest'
      }, ...preview.files.map(f => h('li', {}, h('strong', {}, `${f.entityId}: ${f.path}`), h('span', {}, ` · ${new Intl.NumberFormat(getLocale()).format(f.bytes)} ${m.catalog_bytes()} · ${f.executable ? m.catalog_executable() : m.catalog_not_executable()}`))));
      const assets = h('div', {
        class: 'catalog-assets'
      });
      for (const asset of preview.assets ?? []) {
        if (!['image/png', 'image/jpeg', 'image/webp'].includes(asset.mediaType) || asset.base64.length > 12 * 1024 * 1024 || asset.base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(asset.base64)) continue;
        assets.append(h('figure', {}, h('img', {
          src: `data:${asset.mediaType};base64,${asset.base64}`, alt: asset.entityId
        }), h('figcaption', {}, asset.entityId)));
      }
      const entityLabels: Partial<Record<string, () => string>> = {
        skills: m.catalog_skills, agents: m.catalog_agents, teams: m.catalog_count_teams,
        workflows: m.catalog_workflows, projects: m.catalog_projects
      };
      const counts = h('dl', {class: 'catalog-counts', 'aria-label': m.catalog_counts()},
        ...Object.entries(preview.counts).flatMap(([key, value]) => {
          const label = entityLabels[key];
          return label && value > 0 ? [h('div', {}, h('dt', {}, label()), h('dd', {}, new Intl.NumberFormat(getLocale()).format(value)))] : [];
        }));
      const details = h('details', {class: 'catalog-package-details'}, h('summary', {}, m.catalog_details()),
        h('dl', {class: 'catalog-package-identifiers'}, h('dt', {}, m.catalog_slug()), h('dd', {}, pkg.id),
          h('dt', {}, m.catalog_version()), h('dd', {}, pkg.version)),
        ...(pkg.readme ? [h('pre', {class: 'catalog-readme'}, pkg.readme)] : []),
        ...(preview.files.length ? [h('h4', {}, m.catalog_files()), manifest] : []),
        ...(assets.childElementCount ? [h('h4', {}, m.catalog_assets()), assets] : []));
      const summary = [h('h3', {}, pkg.name),
        h('p', {class: 'catalog-package-meta'}, `${kindName(pkg.kind)} · `, h('span', {title: pkg.version}, formatPackageVersion(pkg.version))),
        ...(pkg.description ? [h('p', {class: 'catalog-package-description'}, pkg.description)] : [])];
      const attention = preview.existing?.attention ? [h('p', {role: 'note'}, m.catalog_existing_attention())] : [];
      if (alreadyInstalled && !canAddToProject) {
        if (approval) {
          approval.title.textContent = m.catalog_package_status();
          approval.dismiss.textContent = m.common_close();
        }
        target.replaceChildren(...summary,
          h('div', {class: 'catalog-installed-state', role: 'status'}, icon('bx-check-circle'),
            h('div', {}, h('strong', {}, m.catalog_installed()), h('p', {}, m.catalog_existing_all()))),
          counts, ...attention, details);
        return;
      }
      const refresh = h('button', {
        type: 'button', class: 'cai-button', hidden: true
      }, m.catalog_refresh());
      refresh.addEventListener('click', () => {
        void run(async () => {
          await refreshLibrary();
          renderReceipts();
          refresh.hidden = true;
          notify(m.catalog_success());
        });
      });
      const confirm = preview.source === 'catalog' || alreadyInstalled ? null : h('input', {
        type: 'checkbox', required: true
      });
      const projectName = input(true), parentPath = input(true);
      const destination = choices([{id: '', name: canAddToProject ? m.catalog_select_project() : m.catalog_destination_library()}, ...projects]);
      destination.required = canAddToProject;
      destination.value = projects.some(project => project.id === deps.activeProjectId) ? deps.activeProjectId! : '';
      const destinationNote = h('p', {class: 'catalog-destination-note'});
      const updateDestination = () => {
        destinationNote.textContent = destination.value ? m.catalog_destination_project_note() : m.catalog_destination_library_note();
      };
      updateDestination();
      projectName.value = pkg.name;
      const browse = h('button', {
        type: 'button', class: 'cai-button'
      }, m.catalog_choose_folder());
      browse.addEventListener('click', () => {
        void run(async () => {
          const picked = await openLocationPicker(client, parentPath.value || undefined);
          if (picked) parentPath.value = picked.path;
        });
      });
      const install = h('button', {
        type: 'submit', class: 'cai-button cai-button--dark', disabled: true
      }, m.catalog_install());
      const updateInstall = () => {
        install.disabled = (confirm !== null && !confirm.checked) || completed || (canAddToProject && !destination.value);
        install.textContent = completed ? (canAddToProject ? m.catalog_project_added() : m.catalog_installed()) : (canAddToProject ? m.catalog_add_to_project() : m.catalog_install());
      };
      confirm?.addEventListener('change', updateInstall);
      destination.addEventListener('change', () => {
        // Local imports require review again when the target changes.
        if (confirm) confirm.checked = false;
        updateDestination();
        updateInstall();
      });
      updateInstall();
      const form = h('form', {class: 'catalog-install-form'}, ...(alreadyInstalled ? [h('p', {class:'catalog-existing', role:'note'}, m.catalog_existing_add_project())] : existingNote ? [h('p', { class: 'catalog-existing', role: 'note' }, existingNote)] : []), ...attention, ...(pkg.kind === 'project' ? [h('p', {}, m.catalog_destination_new_project()), field(m.catalog_project_name(),
      projectName), field(m.catalog_folder(), parentPath), browse] : hasProjectContent ? [field(m.catalog_destination(), destination), destinationNote] : []), ...(confirm ? [h('label', {
        class: 'catalog-check'
      }, confirm, m.catalog_confirm())] : []), install);
      form.addEventListener('submit', e => {
        e.preventDefault();
        if (busy || (confirm && !confirm.checked) || completed || !form.reportValidity()) return;
        install.disabled = true;
        destination.disabled = true;
        if (confirm) confirm.disabled = true;
        if (approval) { approval.installing = true; approval.dismiss.disabled = true; approval.status.textContent = ''; }
        void run(async () => {
          const receipt = await client.catalogInstall({
            previewId: preview.previewId, confirm: true, ...(pkg.kind === 'project' ? {
              project: {
                name: projectName.value.trim(), parentPath: parentPath.value.trim()
              }
            } : hasProjectContent && destination.value ? {projectId: destination.value} : {})
          });
          preview.installed = true;
          completed = true;
          install.dataset.locked = 'true';
          install.textContent = m.catalog_installed();
          if (!library.installations.some(row => row.id === receipt.id)) library.installations.push(receipt);
          renderReceipts();
          notify(canAddToProject ? m.catalog_project_added() : m.catalog_success());
          if (approval) {
            approval.installing = false;
            approval.dismiss.disabled = false;
            approval.dismiss.textContent = m.common_close();
          }
          try {
            await refreshLibrary();
            renderReceipts();
          } catch {
            notify(m.catalog_refresh_failed());
            refresh.hidden = false;
          }
        }, approval?.status).finally(() => {
          if (approval) { approval.installing = false; approval.dismiss.disabled = false; }
          destination.disabled = completed;
          if (confirm) confirm.disabled = completed;
          updateInstall();
        });
      });
      // The server's generic skill warning does not apply to packages without skills.
      const warnings = preview.warnings.filter(warning => (preview.counts.skills ?? 0) > 0 || warning !== m.srv_catalog_untrusted());
      target.replaceChildren(...summary, counts, ...warnings.map(warning => h('p', {role: 'note'}, warning)), form, refresh, details);
    }
    panels.library.append(h('p', {class: 'catalog-note catalog-library-intro'}, m.catalog_library_note()));
    const teamsPanel = section(m.catalog_teams(), 'library');
    const teamName = input(true), teamDescription = h('textarea'), members = checks(agents, m.catalog_agents());
    const teamList = h('div');
    function renderTeams() {
      teamList.replaceChildren(...library.teams.map(team => {
        const project = choices(projects);
        const form = h('form', {
          class: 'catalog-team'
        }, h('h3', {}, team.name), h('p', {}, team.description), h('p', {}, team.agentIds.map(id => agents.find(a => a.id === id)?.name ?? id).join(', ')), field(m.catalog_project(),
        project), h('button', {
          type: 'submit', class: 'cai-button'
        }, m.catalog_assign()));
        form.addEventListener('submit', e => {
          e.preventDefault();
          void run(async () => {
            await client.catalogAssignTeam(team.id, project.value);
            status.textContent = m.catalog_success();
          });
        });
        return form;
      }));
      if (!library.teams.length) teamList.append(h('p', {}, m.catalog_empty()));
    }
const teamForm = h('form', {}, field(m.catalog_name(), teamName), field(m.catalog_description(), teamDescription), members.node,
    h('button', {
      type: 'submit', class: 'cai-button'
    }, m.catalog_save_team()));
    teamForm.addEventListener('submit', e => {
      e.preventDefault();
      void run(async () => {
        if (!members.values().length) {
          status.textContent = m.catalog_error();
          return;
        } library.teams.push(await client.catalogTeam({
          name: teamName.value.trim(), description: teamDescription.value, agentIds: members.values()
        }));
        renderTeams();
        updateSources();
        teamForm.reset();
        status.textContent = m.catalog_success();
      });
    });
    teamsPanel.append(h('details', {class: 'catalog-disclosure catalog-team-create'},
      h('summary', {}, m.catalog_create_team()), h('div', {class: 'catalog-disclosure-body'}, teamForm)), teamList);
    renderTeams();
    const templates = section(m.catalog_templates(), 'library');
    function renderTemplates() {
      templates.replaceChildren(h('h2', {}, m.catalog_templates()), h('p', {}, m.catalog_templates_note()), ...library.templates.map(template => {
        const previewButton = h('button', {
          type: 'button', class: 'cai-button'
        }, m.catalog_template_preview());
        previewButton.addEventListener('click', () => {
          void run(async () => {
            await requestPreview(() => client.catalogPreview({templateId: template.id}));
          });
        });
        return h('article', {class: 'catalog-team'}, h('h3', {}, template.package.name),
          h('p', {}, `${template.package.id} · `, h('span', {title: template.package.version}, formatPackageVersion(template.package.version))), h('p', {}, template.package.description), previewButton);
      }));
      if (!library.templates.length) templates.append(h('p', {}, m.catalog_empty()));
    }
    renderTemplates();
    const receipts = section(m.catalog_receipts(), 'library');
    function renderReceipts() {
      receipts.replaceChildren(h('h2', {}, m.catalog_receipts()), ...library.installations.map(row => h('article', {
        class: 'catalog-team'
      }, h('h3', {}, row.origin), h('p', {}, `${kindName(row.kind)} · `, h('span', {title: row.version}, formatPackageVersion(row.version))), h('time', {
        datetime: row.installedAt
      }, new Intl.DateTimeFormat(getLocale(), {
        dateStyle: 'medium', timeStyle: 'short'
      }).format(new Date(row.installedAt))))));
      if (!library.installations.length) receipts.append(h('p', {}, m.catalog_empty()));
    }
async function refreshLibrary() {
      const [fresh, nextAgents, nextSkills, nextWorkflows, nextProjects] = await Promise.all([client.catalogLibrary(),
      client.agents(), client.skills(), client.workflows(), client.projects(), browser.refresh()]);
      library.teams.splice(0, library.teams.length, ...fresh.teams);
      library.installations.splice(0, library.installations.length, ...fresh.installations);
      library.templates.splice(0, library.templates.length, ...(fresh.templates ?? []));
      agents.splice(0, agents.length, ...nextAgents);
      skills.splice(0, skills.length, ...nextSkills);
      workflows.splice(0, workflows.length, ...nextWorkflows);
      projects.splice(0, projects.length, ...nextProjects);
      selectedAgents.node.replaceChildren(...checks(agents, m.catalog_agents()).node.childNodes);
      selectedWorkflows.node.replaceChildren(...checks(workflows.map(w => ({
        id: w.key, name: w.name
      })), m.catalog_workflows()).node.childNodes);
      members.node.replaceChildren(...checks(agents, m.catalog_agents()).node.childNodes);
      sources.workflow = workflows.map(w => ({
        id: w.key, name: w.name
      }));
      updateSources();
      renderTeams();
      renderTemplates();
    } renderReceipts();
    if (query.has('package') && query.has('version')) {
      remoteDetails.open = true;
      slug.value = query.get('package')!;
      remoteVersion.value = query.get('version')!;
      await run(async () => requestPreview(() => client.catalogPreview({
        slug: slug.value, version: remoteVersion.value
      })));
    }
  } catch {
    if (generation !== pageGeneration) return;
    status.textContent = m.catalog_error();
  }
}
