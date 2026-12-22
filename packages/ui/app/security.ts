import { getLocale, m } from '@orqestria/i18n';
import type {
  OrqestriaClient,
  ProjectAgent,
  SecurityEnvironment,
  SecurityFindingStatus,
  SecurityFindingView,
  SecurityMode,
  SecurityProductionServer,
  SecurityRuntime,
  SecuritySeverity,
  SecuritySourceView,
} from '../src/client/api';
import { h, icon, normalizeText } from '../src/dom';
import { renderAvatar } from '../src/render/card';
import { specialistRole } from '../src/specialistLabels';
import { errorText } from './attachments';
import { renderSecurityMap } from './securityMap';
import { focusLinkedRecord } from './linkedRecord';

export interface SecurityPageOptions {
  findingId?: string | undefined;
  client: OrqestriaClient;
  openWorkItem: (projectId: string, workItemId: string) => void;
  /** Opens an agent's profile in the AI team. */
  openAgent: (agentId: string) => void;
  /** The open project; the page shows its security only. */
  projectId: string | null;
  /** The place beside the page title; the project's security agents show there. */
  titleAside: HTMLElement;
}

/** An agent whose role is security or dependency upgrades, the work a security fix is (persona prose mentions both in passing). */
const SECURITY_AGENT = /secur|vulnerab|dependenc|biztons|sérülék|függőség|sicherheit|schwachstell|abhängigkeit/i;
/** The orqestria.com catalog agent for security fixes: it upgrades dependencies and checks the application still works. */
const SUGGESTED_SECURITY_AGENT = 'orqestria-agent-patch';

type SecurityAgentGap =
  | { kind: 'activate'; agentId: string; name: string }
  | { kind: 'install'; name: string; description: string; href: string }
  | { kind: 'browse'; href: string }
  | null;

/** The AI team and the agents a security fix in this project goes to first; null when they cannot be read. */
async function loadSecurityAgents(client: OrqestriaClient, projectId: string): Promise<{ team: ProjectAgent[]; ids: string[] } | null> {
  try {
    const [team, { agentIds }] = await Promise.all([client.projectAgents(projectId), client.securityAgents(projectId)]);
    return { team: team.filter((agent) => agent.active), ids: agentIds };
  } catch {
    return null;
  }
}

/**
 * Null when the project has security agents (or its team cannot be read). Else a security agent of the
 * AI team, dependency upgraders first; else the catalog agent to install.
 */
async function securityAgentGap(client: OrqestriaClient, agents: { team: ProjectAgent[]; ids: string[] } | null): Promise<SecurityAgentGap> {
  if (!agents || agents.ids.length) return null;
  const security = agents.team.filter((agent) => SECURITY_AGENT.test(agent.role));
  const pick = security.find((agent) => /dependenc|függőség|abhängigkeit/i.test(agent.role)) ?? security[0];
  if (pick) return { kind: 'activate', agentId: pick.id, name: pick.name };
  try {
    const locale = getLocale() as 'en' | 'hu' | 'de';
    const listing = await client.catalogPackages({ locale, kind: 'agent', q: 'Patch' }); // i18n-ignore: catalog search term
    const pkg = listing.packages.find((p) => p.slug === SUGGESTED_SECURITY_AGENT);
    if (pkg) return { kind: 'install', name: pkg.name, description: pkg.description, href: `#/catalog?${new URLSearchParams({ package: pkg.slug, version: pkg.version })}` };
  } catch {
    // Offline catalog: the person can still search it.
  }
  return { kind: 'browse', href: CATALOG_AGENTS };
}

const CATALOG_AGENTS = '#/catalog?kind=agent'; // i18n-ignore

function renderAgentGap(gap: NonNullable<SecurityAgentGap>, onActivate: (agentId: string) => Promise<void>, onChoose: () => void): HTMLElement {
  let action: HTMLElement;
  if (gap.kind === 'activate') {
    action = h(
      'button',
      { type: 'button', class: 'cai-button cai-button--dark', 'data-testid': 'security-agent-suggest' }, // i18n-ignore
      icon('bx-power-off'), // i18n-ignore
      h('span', {}, m.security_agent_activate({ name: gap.name })),
    );
    action.addEventListener('click', () => {
      (action as HTMLButtonElement).disabled = true;
      void onActivate(gap.agentId).finally(() => { (action as HTMLButtonElement).disabled = false; });
    });
  } else {
    action = h(
      'a',
      { class: 'cai-button cai-button--dark', href: gap.href, 'data-testid': 'security-agent-suggest' }, // i18n-ignore
      icon('bx-download'), // i18n-ignore
      h('span', {}, gap.kind === 'install' ? m.security_agent_suggest({ name: gap.name }) : m.security_agent_browse()),
    );
  }
  const choose = h('button', { type: 'button', class: 'cai-button', 'data-testid': 'security-agents-choose' }, m.security_agents_add()); // i18n-ignore
  choose.addEventListener('click', onChoose);
  return h(
    'div',
    { class: 'sec-agent-gap', role: 'note', 'data-testid': 'security-agent-gap' }, // i18n-ignore
    icon('bx-shield-x'), // i18n-ignore
    h(
      'div',
      { class: 'sec-agent-gap__body' },
      h('p', { class: 'sec-agent-gap__text' }, m.security_agent_gap()),
      gap.kind === 'install' ? h('p', { class: 'sec-agent-gap__desc' }, gap.description) : null,
    ),
    h('div', { class: 'sec-agent-gap__actions' }, action, choose),
  );
}

/** The security agents as overlapping avatars beside the page title: a click opens one, its red x takes it off, the dashed circle adds more. */
function renderSecurityAgents(
  agents: ProjectAgent[],
  handlers: { open: (agentId: string) => void; remove: (agentId: string) => void; add: () => void },
): HTMLElement {
  const items = agents.map((agent) => {
    const label = `${agent.name} — ${specialistRole(agent)}`;
    const open = h('button', { type: 'button', class: 'sec-agents__open', 'aria-label': m.security_agents_open({ name: agent.name }) }, renderAvatar(agent, label, 'sec-agents__avatar'));
    const remove = h(
      'button',
      { type: 'button', class: 'sec-agents__remove', title: m.security_agents_remove({ name: agent.name }), 'aria-label': m.security_agents_remove({ name: agent.name }), 'data-testid': 'security-agent-remove' }, // i18n-ignore
      icon('bx-x'), // i18n-ignore
    );
    open.addEventListener('click', () => handlers.open(agent.id));
    remove.addEventListener('click', () => {
      remove.disabled = true;
      handlers.remove(agent.id);
    });
    return h('span', { class: 'sec-agents__item', 'data-testid': 'security-agent', 'data-agent-id': agent.id }, open, remove); // i18n-ignore
  });
  const add = h(
    'button',
    { type: 'button', class: 'sec-agents__add', title: m.security_agents_add(), 'aria-label': m.security_agents_add(), 'data-testid': 'security-agents-add' }, // i18n-ignore
    icon('bx-plus'), // i18n-ignore
  );
  add.addEventListener('click', handlers.add);
  return h('div', { class: 'sec-agents', role: 'group', 'aria-label': m.security_agents_label(), title: m.security_agents_label(), 'data-testid': 'security-agents' }, ...items, add); // i18n-ignore
}

/** A list of the other AI team agents, security roles first, to add as this project's security agents. */
function openSecurityAgentPicker(team: ProjectAgent[], ids: string[], save: (ids: string[]) => Promise<void>): HTMLDialogElement {
  const others = team
    .filter((agent) => !ids.includes(agent.id))
    .sort((a, b) => Number(SECURITY_AGENT.test(b.role)) - Number(SECURITY_AGENT.test(a.role)) || a.name.localeCompare(b.name));
  const chosen = new Set<string>();
  let securityOnly = true;
  const dialog = h('dialog', { class: 'cai-dialog cai-dialog--wide ps-modal pa-modal sec-agents-modal', 'aria-labelledby': 'sec-agents-picker-title' }); // i18n-ignore
  const search = h('input', { type: 'search', placeholder: m.skills_agents_picker_search(), 'aria-label': m.skills_agents_picker_search() });
  const filter = h('button', {
    type: 'button', class: 'cai-button sec-agents-modal__filter',
    'aria-label': m.security_agents_filter_remove(), 'data-testid': 'security-agents-filter',
  }, m.security_agents_filter(), icon('bx-x')); // i18n-ignore
  const list = h('div', { class: 'pa-picker-grid' });
  const error = h('p', { class: 'cai-error', role: 'alert' });
  const cancel = h('button', { type: 'button', class: 'cai-button' }, m.common_cancel());
  const submit = h('button', { type: 'submit', class: 'cai-button cai-button--dark' }, m.security_agents_picker_submit());
  const sync = () => {
    submit.textContent = chosen.size ? m.security_agents_picker_submit_count({ count: chosen.size }) : m.security_agents_picker_submit();
    submit.disabled = !chosen.size;
  };
  const fill = () => {
    const q = normalizeText(search.value);
    const shown = others.filter((agent) => (!securityOnly || SECURITY_AGENT.test(agent.role)) && (!q || normalizeText(`${agent.name} ${agent.role} ${specialistRole(agent)}`).includes(q)));
    if (!others.length) return list.replaceChildren(h('p', { class: 'ps-modal__empty' }, m.security_agents_picker_none()));
    if (!shown.length) return list.replaceChildren(h('p', { class: 'ps-modal__empty' }, m.skills_agents_picker_no_match()));
    list.replaceChildren(...shown.map((agent) => {
      const box = h('input', { type: 'checkbox', value: agent.id });
      box.checked = chosen.has(agent.id);
      const row = h(
        'label',
        { class: `pa-picker-agent${box.checked ? ' is-selected' : ''}` },
        box,
        renderAvatar(agent, agent.name, 'pa-picker-agent__avatar'),
        h(
          'span',
          { class: 'pa-picker-agent__body' },
          h('span', { class: 'pa-picker-agent__name' }, agent.name),
          h('span', { class: 'pa-picker-agent__role', title: specialistRole(agent) }, specialistRole(agent)),
        ),
        h('span', { class: 'pa-picker-agent__check', 'aria-hidden': 'true' }, icon('bx-check')), // i18n-ignore
      );
      box.addEventListener('change', () => {
        if (box.checked) chosen.add(agent.id);
        else chosen.delete(agent.id);
        row.classList.toggle('is-selected', box.checked);
        sync();
      });
      return row;
    }));
  };
  filter.addEventListener('click', () => {
    securityOnly = false;
    filter.remove();
    fill();
    search.focus();
  });
  search.addEventListener('input', fill);
  const form = h(
    'form',
    { method: 'dialog' },
    h('div', { class: 'pa-modal__head' },
      h('span', { class: 'pa-modal__icon', 'aria-hidden': 'true' }, icon('bx-shield-quarter')), // i18n-ignore
      h('div', { class: 'pa-modal__titles' },
        h('h2', { id: 'sec-agents-picker-title' }, m.security_agents_picker_title()), // i18n-ignore
        h('p', { class: 'cai-field__hint' }, m.security_agents_picker_hint()))),
    h('div', { class: 'pa-modal__toolbar' }, h('div', { class: 'kb-search ps-modal__search pa-modal__search' }, icon('bx-search'), search), filter), // i18n-ignore
    list,
    error,
    h('div', { class: 'cai-dialog__actions' },
      h('a', { class: 'sec-agents-modal__catalog', href: CATALOG_AGENTS }, icon('bx-download'), m.security_agent_browse()), // i18n-ignore
      cancel,
      submit),
  );
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!chosen.size) return;
    submit.disabled = true;
    error.textContent = '';
    try {
      await save([...ids, ...chosen]);
      dialog.close();
    } catch (err) {
      error.textContent = errorText(err);
      sync();
    }
  });
  cancel.addEventListener('click', () => dialog.close());
  form.querySelector('.sec-agents-modal__catalog')!.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  dialog.replaceChildren(form);
  fill();
  sync();
  document.body.appendChild(dialog);
  dialog.showModal();
  search.focus();
  return dialog;
}

function severityLabel(severity: SecuritySeverity): string {
  switch (severity) {
    case 'critical':
      return m.security_severity_critical();
    case 'high':
      return m.security_severity_high();
    case 'medium':
      return m.security_severity_medium();
    case 'low':
      return m.security_severity_low();
  }
}

function statusLabel(status: SecurityFindingStatus): string {
  switch (status) {
    case 'waiting_approval':
      return m.security_state_waiting_approval();
    case 'investigating':
      return m.security_state_investigating();
    case 'fixing':
      return m.security_state_fixing();
    case 'resolved':
      return m.security_state_resolved();
    case 'dismissed':
      return m.security_state_dismissed();
    case 'open':
      return m.security_state_open();
  }
}

function statusStepText(finding: SecurityFindingView): string {
  const prefix = finding.leadAgentName ? `${finding.leadAgentName} · ` : ''; // i18n-ignore: agent name separator
  switch (finding.status) {
    case 'waiting_approval':
      return `${prefix}${m.security_step_waiting_approval()}`;
    case 'investigating':
      return `${prefix}${m.security_step_investigating()}`;
    case 'fixing':
      return `${prefix}${m.security_step_fixing()}`;
    case 'resolved':
      return `${prefix}${m.security_step_resolved()}`;
    case 'dismissed':
      return m.security_step_dismissed();
    case 'open':
      return m.security_step_open();
  }
}

function statusBadgeClass(status: SecurityFindingStatus): string {
  if (status === 'waiting_approval' || status === 'open') return 'sec-badge sec-badge--status-waiting'; // i18n-ignore
  if (status === 'resolved' || status === 'dismissed') return 'sec-badge sec-badge--status-resolved'; // i18n-ignore
  return 'sec-badge sec-badge--status-active'; // i18n-ignore
}

function formatTime(iso: string | null): string {
  if (!iso) return m.security_source_never();
  try {
    const formatted = new Intl.DateTimeFormat(getLocale(), {
      dateStyle: 'short', // i18n-ignore
      timeStyle: 'short', // i18n-ignore
    }).format(new Date(iso));
    return `${m.security_source_synced()}: ${formatted}`;
  } catch {
    return iso;
  }
}

/** The open project's security: its status, application structure map and findings. */
export async function renderSecurityPage(root: HTMLElement, options: SecurityPageOptions): Promise<void> {
  const { projectId } = options;
  if (!projectId) {
    options.titleAside.replaceChildren();
    root.replaceChildren(h('div', { class: 'sec-page' }, h('div', { class: 'sec-empty' }, m.security_project_none())));
    return;
  }
  let overview = await options.client.security();
  let agents = await loadSecurityAgents(options.client, projectId);
  let agentGap = await securityAgentGap(options.client, agents);
  const setSecurityAgents = async (ids: string[]) => {
    await options.client.setSecurityAgents(projectId, ids);
    agents = await loadSecurityAgents(options.client, projectId);
    agentGap = await securityAgentGap(options.client, agents);
    draw();
  };
  let scanning = false;
  const linked = overview.findings.find(finding => finding.id === options.findingId && finding.projectId === projectId);
  let selectedStatus: SecurityFindingStatus | null = linked && ['resolved', 'dismissed'].includes(linked.status) ? linked.status : null;
  const openGroups = new Set<string>();

  const draw = (): void => {
    const projectFindings = overview.findings.filter((f) => f.projectId === projectId);
    const activeFindings = selectedStatus
      ? projectFindings.filter((f) => f.status === selectedStatus)
      : projectFindings.filter((f) => f.status !== 'resolved' && f.status !== 'dismissed');
    const resolvedFindings = selectedStatus ? [] : projectFindings.filter((f) => f.status === 'resolved');
    const notices = activeFindings.filter((f) => !f.urgent);
    const reload = async () => {
      overview = await options.client.security();
      draw();
    };

    const syncBtn = h(
      'button',
      {
        type: 'button',
        class: 'cai-button cai-button--dark',
        id: 'security-sync-btn',
        disabled: scanning,
      },
      icon(scanning ? 'bx-loader-alt bx-spin' : 'bx-refresh'), // i18n-ignore
      h('span', {}, scanning ? m.security_scanning() : m.security_scan_now()),
    );
    syncBtn.addEventListener('click', async () => {
      if (scanning) return;
      scanning = true;
      draw();
      try {
        overview = await options.client.syncSecurity();
      } finally {
        scanning = false;
        draw();
      }
    });

    const hero = h(
      'section',
      { class: 'sec-hero', 'data-testid': 'security-hero' }, // i18n-ignore
      h(
        'div',
        { class: 'sec-hero__top' },
        h(
          'div',
          {},
          h(
            'div',
            { class: 'sec-hero__title-row' },
            h('h2', { class: 'sec-hero__title' }, m.security_title()),
            renderStatusPill(overview.active),
          ),
          h('p', { class: 'sec-hero__subtitle' }, m.security_lead()),
        ),
        h(
          'div',
          { class: 'sec-hero__actions' },
          h(
            'a',
            { class: 'cai-button', href: '#/security', 'data-testid': 'security-settings-link' }, // i18n-ignore
            icon('bx-cog'), // i18n-ignore
            h('span', {}, m.security_settings_link()),
          ),
          h('div', { class: 'sec-hero__sync' },
            syncBtn,
            h('p', { class: 'sec-hero__sync-meta', 'aria-live': 'polite' },
              overview.lastSyncedAt
                ? h('time', { datetime: overview.lastSyncedAt }, m.security_last_sync({ time: formatStamp(overview.lastSyncedAt) }))
                : m.security_source_never())),

        ),
      ),
      agentGap
        ? renderAgentGap(agentGap, (agentId) => setSecurityAgents([agentId]), () => openSecurityAgentPicker(agents!.team, agents!.ids, setSecurityAgents))
        : null,
      renderStatusBlock(projectFindings.filter((f) => f.urgent), overview.inventory.find((p) => p.projectId === projectId)?.scannedAt ?? null, {
        selectedStatus,
        onSelectStatus: (status) => {
          selectedStatus = selectedStatus === status ? null : status;
          draw();
        },
      }),
    );

    const findingsSection = h(
      'section',
      { class: 'sec-section', 'data-testid': 'security-findings-section' }, // i18n-ignore
      h(
        'div',
        { class: 'sec-section__header' },
        h('h3', { class: 'sec-section__title' }, m.security_findings_title()),
      ),
      activeFindings.some((f) => f.urgent)
        ? renderFindingList(activeFindings.filter((f) => f.urgent), options, openGroups, reload)
        : h('div', { class: 'sec-empty' }, m.security_findings_empty()),
      notices.length > 0 ? renderNotices(notices, options, openGroups, reload) : null,
    );

    const resolvedSection =
      resolvedFindings.length > 0
        ? h(
            'section',
            { class: 'sec-section', 'data-testid': 'security-resolved-section' }, // i18n-ignore
            h(
              'div',
              { class: 'sec-section__header' },
              h('h3', { class: 'sec-section__title' }, m.security_resolved_title()),
            ),
            renderFindingList(resolvedFindings.slice(0, 6), options, openGroups, reload),
          )
        : null;

    const mapSection = renderSecurityMap({
      surfaces: (overview.attackSurface ?? []).filter((s) => s.projectId === projectId),
      findings: projectFindings,
      projectId,
      onSelectProject: () => undefined,
      renderFinding: (finding) => renderFindingCard(finding, options, reload),
      severityLabel,
    });

    options.titleAside.replaceChildren(
      ...(agents
        ? [renderSecurityAgents(
            agents.ids.map((id) => agents!.team.find((agent) => agent.id === id)).filter((agent): agent is ProjectAgent => Boolean(agent)),
            {
              open: options.openAgent,
              remove: (agentId) => void setSecurityAgents(agents!.ids.filter((id) => id !== agentId)),
              add: () => openSecurityAgentPicker(agents!.team, agents!.ids, setSecurityAgents),
            },
          )]
        : []),
    );
    root.replaceChildren(
      h(
        'div',
        { class: 'sec-page' },
        hero,
        renderModeSection(overview.projectModes?.[projectId] ?? overview.mode, async (mode) => {
          overview = await options.client.setProjectSecurityMode(projectId, mode);
          draw();
        }),
        renderEnvironmentSection(overview.environments?.find((entry) => entry.projectId === projectId)),
        ...(mapSection ? [mapSection] : []),
        findingsSection,
        ...(resolvedSection ? [resolvedSection] : []),
      ),
    );
  };

  draw();
  if (linked) focusLinkedRecord(root.querySelector<HTMLElement>(`[data-finding-id="${CSS.escape(linked.id)}"]`));
}

/** Settings for every project: how far the agents may act on their own and which advisory sources are checked. */
export async function renderSecuritySettingsPage(root: HTMLElement, options: { client: OrqestriaClient }): Promise<void> {
  let overview = await options.client.security();
  const reload = async () => {
    overview = await options.client.security();
    draw();
  };

  const draw = (): void => {
    const hero = h(
      'section',
      { class: 'sec-hero', 'data-testid': 'security-hero' }, // i18n-ignore
      h(
        'div',
        { class: 'sec-hero__top' },
        h(
          'div',
          {},
          h(
            'div',
            { class: 'sec-hero__title-row' },
            h('h2', { class: 'sec-hero__title' }, m.security_settings_title()),
            renderStatusPill(overview.active),
          ),
          h('p', { class: 'sec-hero__subtitle' }, m.security_settings_lead()),
        ),
      ),
    );

    const modeSection = renderModeSection(overview.mode, async (mode) => {
      overview = await options.client.setSecurityMode(mode);
      draw();
    });

    const sourcesSection = renderSourcesSection(overview.sources, {
      onToggle: async (id, enabled) => {
        await options.client.toggleSecuritySource(id, enabled);
        await reload();
      },
      onAdd: async (name, url) => {
        await options.client.addSecuritySource({ name, url });
        await reload();
      },
      onRemove: async (id) => {
        await options.client.removeSecuritySource(id);
        await reload();
      },
    });

    root.replaceChildren(h('div', { class: 'sec-page' }, hero, h('div', { class: 'sec-grid' }, modeSection, sourcesSection)));
  };

  draw();
}

const RUNTIME_LABEL: Record<SecurityRuntime, string> = { php: 'PHP', node: 'Node.js', python: 'Python' }; // i18n-ignore
const OS_LABEL: Record<string, string> = { ubuntu: 'Ubuntu', debian: 'Debian' }; // i18n-ignore

/** What runs on the project's live servers beside what its code declares; hidden when neither is known. */
function renderEnvironmentSection(environment: SecurityEnvironment | undefined): HTMLElement | null {
  if (!environment || (!environment.servers.length && !environment.declared.length)) return null;
  const chip = (text: string, tone?: 'warn' | 'muted') =>
    h('span', { class: tone ? `sec-env__chip sec-env__chip--${tone}` : 'sec-env__chip' }, text);
  const server = (entry: SecurityProductionServer) => {
    const env = entry.environment;
    const facts: HTMLElement[] = [];
    if (entry.os) facts.push(chip(`${OS_LABEL[entry.os.id] ?? entry.os.id} ${entry.os.version}`));
    if (!entry.reachable) facts.push(chip(m.security_env_unreachable(), 'muted'));
    else if (!env) facts.push(chip(m.security_env_runner_old(), 'muted'));
    else {
      for (const [runtime, version] of Object.entries(env.runtimes) as Array<[SecurityRuntime, string]>) facts.push(chip(`${RUNTIME_LABEL[runtime]} ${version}`));
      const updates = env.securityUpdates;
      facts.push(updates === null
        ? chip(m.security_env_updates_unknown(), 'muted')
        : updates.length
          ? chip(m.security_env_updates({ count: updates.length.toLocaleString(getLocale()) }), 'warn')
          : chip(m.security_env_updates_none()));
      if (env.rebootRequired) facts.push(chip(m.security_env_reboot(), 'warn'));
    }
    return h('div', { class: 'sec-env__server', 'data-testid': 'security-environment-server' }, // i18n-ignore
      icon('bx-server'), // i18n-ignore
      h('strong', { class: 'sec-env__host' }, entry.host),
      h('div', { class: 'sec-env__facts' }, ...facts));
  };
  return h(
    'section',
    { class: 'sec-section sec-env', 'data-testid': 'security-environment' }, // i18n-ignore
    h('div', { class: 'sec-section__header' },
      h('div', {},
        h('h3', { class: 'sec-section__title' }, m.security_env_title()),
        h('p', { class: 'sec-section__subtitle' }, m.security_env_subtitle()))),
    environment.servers.length
      ? h('div', { class: 'sec-env__servers' }, ...environment.servers.map(server))
      : h('p', { class: 'sec-env__note' }, m.security_env_no_server()),
    environment.declared.length
      ? h('p', { class: 'sec-env__declared', 'data-testid': 'security-environment-declared' }, // i18n-ignore
          h('span', { class: 'sec-env__declared-label' }, m.security_env_declared()),
          ...environment.declared.map((entry) => chip(`${RUNTIME_LABEL[entry.runtime]} ${entry.version} (${entry.sourceFile})`))) // i18n-ignore
      : null,
  );
}

function renderStatusPill(active: boolean): HTMLElement {
  return h(
    'span',
    {
      class: active ? 'sec-status-pill' : 'sec-status-pill sec-status-pill--paused', // i18n-ignore
      'data-testid': 'security-status-pill', // i18n-ignore
    },
    h('span', { class: 'sec-status-pill__dot' }),
    active ? m.security_status_active() : m.security_status_paused(),
  );
}

const SEVERITY_ORDER: readonly SecuritySeverity[] = ['critical', 'high', 'medium', 'low'];

/** One package version in one project: the unit a person updates. */
function packageKey(finding: SecurityFindingView): string {
  return [finding.projectId, finding.packageName, finding.installedVersion].join('\u0000'); // i18n-ignore
}

function packageCount(findings: SecurityFindingView[]): number {
  return new Set(findings.map(packageKey)).size;
}

/** Medium, low and development-only findings: folded away, nothing to do right now. */
function renderNotices(
  findings: SecurityFindingView[],
  options: SecurityPageOptions,
  openGroups: Set<string>,
  reload: () => Promise<void>,
): HTMLElement {
  const notices = h(
    'details',
    { class: 'sec-notices', 'data-testid': 'security-notices' }, // i18n-ignore
    h('summary', { class: 'sec-notices__summary' }, icon('bx-chevron-right', 'sec-notices__chevron'), m.security_notices_title({ count: packageCount(findings) })), // i18n-ignore
    h('p', { class: 'sec-notices__hint' }, m.security_notices_hint()),
    renderFindingList(findings, options, openGroups, reload),
  ) as HTMLDetailsElement;
  notices.open = openGroups.has('notices'); // i18n-ignore
  notices.addEventListener('toggle', () => {
    if (notices.open) openGroups.add('notices'); // i18n-ignore
    else openGroups.delete('notices'); // i18n-ignore
  });
  return notices;
}

/** Findings of one package version in one project share a row that opens to the single findings. */
function renderFindingList(
  findings: SecurityFindingView[],
  options: SecurityPageOptions,
  openGroups: Set<string>,
  reload: () => Promise<void>,
): HTMLElement {
  const groups = new Map<string, SecurityFindingView[]>();
  for (const finding of findings) {
    const key = packageKey(finding);
    groups.set(key, [...(groups.get(key) ?? []), finding]);
  }
  return h(
    'div',
    { class: 'sec-findings' },
    ...[...groups].map(([key, items]) =>
      items.length === 1 ? renderFindingCard(items[0]!, options, reload) : renderFindingGroup(key, items, options, openGroups, reload),
    ),
  );
}

function renderFindingGroup(
  key: string,
  items: SecurityFindingView[],
  options: SecurityPageOptions,
  openGroups: Set<string>,
  reload: () => Promise<void>,
): HTMLElement {
  const first = items[0]!;
  const severity = SEVERITY_ORDER.find((level) => items.some((f) => f.severity === level)) ?? first.severity;
  const status = (['open', 'waiting_approval', 'investigating', 'fixing', 'resolved', 'dismissed'] as const).find((st) =>
    items.some((f) => f.status === st),
  ) ?? first.status;
  const fixed = items
    .map((f) => f.fixedVersion)
    .filter((v): v is string => Boolean(v))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .at(-1);
  const packageLine = fixed
    ? `${first.packageName} ${first.installedVersion} → ${fixed}` // i18n-ignore
    : `${first.packageName} ${first.installedVersion}`; // i18n-ignore

  const group = h(
    'details',
    {
      class: 'sec-finding-group',
      'data-severity': severity,
      'data-status': status,
      'data-testid': 'security-finding-group', // i18n-ignore
    },
    h(
      'summary',
      { class: 'sec-finding-card' },
      h('span', { class: 'sec-finding-card__dot', 'aria-hidden': 'true' }),
      h(
        'div',
        { class: 'sec-finding-card__body' },
        h(
          'div',
          { class: 'sec-finding-card__top' },
          h('strong', { class: 'sec-finding-card__title' }, packageLine),
          items.some((f) => f.exploitedKev) ? h('span', { class: 'sec-badge sec-badge--kev' }, m.security_badge_kev()) : null,
          h('span', { class: statusBadgeClass(status) }, statusLabel(status)),
          icon('bx-chevron-right', 'sec-finding-group__chevron'), // i18n-ignore
        ),
        h(
          'div',
          { class: 'sec-finding-card__meta' },
          h('span', { class: 'sec-finding-card__project' }, first.projectName),
          h('span', { class: 'sec-finding-card__severity' }, severityLabel(severity)),
          first.devOnly ? h('span', { class: 'sec-badge sec-badge--dev' }, m.security_badge_dev()) : null,
          h('span', {}, m.security_group_count({ count: items.length })),
        ),
        h(
          'p',
          { class: 'sec-finding-card__plain' },
          m.security_layman_affected({ pkg: first.packageName, version: first.installedVersion }),
          fixed ? ` ${m.security_layman_fix_available({ fixed })}` : null, // i18n-ignore
        ),
      ),
    ),
    h('div', { class: 'sec-finding-group__items' }, ...items.map((finding) => renderFindingCard(finding, options, reload, true))),
  ) as HTMLDetailsElement;
  group.open = openGroups.has(key);
  group.addEventListener('toggle', () => {
    if (group.open) openGroups.add(key);
    else openGroups.delete(key);
  });
  return group;
}

/** Inside a package group the project, package and plain sentence are already on the group row. */
function renderFindingCard(
  finding: SecurityFindingView,
  options: SecurityPageOptions,
  reload: () => Promise<void>,
  inGroup = false,
): HTMLElement {
  // An environment finding is about a runtime or the server, not a library: its own summary explains it.
  const laymanText = finding.ecosystem === 'environment' // i18n-ignore
    ? finding.summary
    : [
        m.security_layman_affected({ pkg: finding.packageName, version: finding.installedVersion }),
        finding.fixedVersion ? m.security_layman_fix_available({ fixed: finding.fixedVersion }) : '',
      ]
        .filter(Boolean)
        .join(' ');

  const actions = h('div', { class: 'sec-finding-card__actions' });

  if (finding.status === 'waiting_approval' || finding.status === 'open') {
    const approveBtn = h(
      'button',
      {
        type: 'button',
        class: 'cai-button cai-button--dark',
        'data-testid': `security-approve-${finding.id}`, // i18n-ignore
      },
      icon('bx-check-shield'), // i18n-ignore
      h('span', {}, m.security_action_approve()),
    );
    approveBtn.addEventListener('click', async () => {
      approveBtn.disabled = true;
      await options.client.approveSecurityFinding(finding.id);
      await reload();
    });
    actions.appendChild(approveBtn);
  }

  if (finding.status === 'open' && !finding.workItemId) {
    const prepBtn = h(
      'button',
      {
        type: 'button',
        class: 'cai-button',
        'data-testid': `security-investigate-${finding.id}`, // i18n-ignore
      },
      icon('bx-bot'), // i18n-ignore
      h('span', {}, m.security_action_investigate()),
    );
    prepBtn.addEventListener('click', async () => {
      prepBtn.disabled = true;
      await options.client.investigateSecurityFinding(finding.id);
      await reload();
    });
    actions.appendChild(prepBtn);
  }

  if (finding.workItemId) {
    const openTaskBtn = h(
      'button',
      {
        type: 'button',
        class: 'cai-button',
        'data-testid': `security-open-task-${finding.id}`, // i18n-ignore
      },
      icon('bx-link-external'), // i18n-ignore
      h('span', {}, m.security_action_open_task()),
    );
    openTaskBtn.addEventListener('click', () => {
      options.openWorkItem(finding.projectId, finding.workItemId!);
    });
    actions.appendChild(openTaskBtn);
  }

  if (finding.status !== 'resolved' && finding.status !== 'dismissed') {
    const dismissBtn = h(
      'button',
      {
        type: 'button',
        class: 'cai-button',
        'data-testid': `security-dismiss-${finding.id}`, // i18n-ignore
      },
      h('span', {}, m.security_action_dismiss()),
    );
    dismissBtn.addEventListener('click', async () => {
      dismissBtn.disabled = true;
      await options.client.dismissSecurityFinding(finding.id);
      await reload();
    });
    actions.appendChild(dismissBtn);
  }

  const packageLine = finding.fixedVersion
    ? `${finding.packageName} ${finding.installedVersion} → ${finding.fixedVersion}` // i18n-ignore
    : `${finding.packageName} ${finding.installedVersion}`; // i18n-ignore

  return h(
    'article',
    {
      class: 'sec-finding-card',
      'data-severity': finding.severity,
      'data-status': finding.status,
      'data-testid': 'security-finding-card', // i18n-ignore
      'data-finding-id': finding.id,
    },
    h('span', { class: 'sec-finding-card__dot', 'aria-hidden': 'true' }),
    h(
      'div',
      { class: 'sec-finding-card__body' },
      h(
        'div',
        { class: 'sec-finding-card__top' },
        h('strong', { class: 'sec-finding-card__title' }, finding.title),
        finding.exploitedKev ? h('span', { class: 'sec-badge sec-badge--kev' }, m.security_badge_kev()) : null,
        h('span', { class: statusBadgeClass(finding.status), title: statusStepText(finding) }, statusLabel(finding.status)),
      ),
      h(
        'div',
        { class: 'sec-finding-card__meta' },
        inGroup ? null : h('span', { class: 'sec-finding-card__project' }, finding.projectName),
        h('span', { class: 'sec-finding-card__severity' }, severityLabel(finding.severity)),
        finding.devOnly && !inGroup ? h('span', { class: 'sec-badge sec-badge--dev' }, m.security_badge_dev()) : null,
        inGroup ? null : h('code', {}, packageLine),
        h('code', {}, finding.advisoryId),
      ),
      inGroup ? null : h('p', { class: 'sec-finding-card__plain' }, laymanText),
      actions.childNodes.length > 0 ? actions : null,
    ),
  );
}

function renderModeSection(current: SecurityMode, onSelect: (mode: SecurityMode) => Promise<void>): HTMLElement {
  const modes: Array<{ id: SecurityMode; title: string; desc: string }> = [
    { id: 'monitor', title: m.security_mode_monitor(), desc: m.security_mode_monitor_desc() },
    { id: 'auto_investigate', title: m.security_mode_investigate(), desc: m.security_mode_investigate_desc() },
    { id: 'auto_fix', title: m.security_mode_autofix(), desc: m.security_mode_autofix_desc() },
  ];

  return h(
    'section',
    { class: 'sec-section', 'data-testid': 'security-mode-section' }, // i18n-ignore
    h('div', { class: 'sec-section__header' }, h('h3', { class: 'sec-section__title' }, m.security_mode_title())),
    h(
      'div',
      { class: 'sec-modes' },
      ...modes.map((entry) => {
        const radio = h('input', {
          type: 'radio',
          name: 'security-mode', // i18n-ignore
          value: entry.id,
          checked: current === entry.id,
        }) as HTMLInputElement;
        const label = h(
          'label',
          {
            class: 'sec-mode-option',
            'data-selected': current === entry.id ? 'true' : 'false', // i18n-ignore
            'data-testid': `security-mode-${entry.id}`, // i18n-ignore
          },
          radio,
          h(
            'div',
            {},
            h('div', { class: 'sec-mode-option__title' }, entry.title),
            h('div', { class: 'sec-mode-option__desc' }, entry.desc),
          ),
        );
        radio.addEventListener('change', () => {
          if (radio.checked && current !== entry.id) void onSelect(entry.id);
        });
        return label;
      }),
    ),
  );
}

const STATUS_STAGES: readonly SecurityFindingStatus[] = ['open', 'investigating', 'waiting_approval', 'fixing', 'resolved'];

function formatStamp(iso: string): string {
  try {
    return new Intl.DateTimeFormat(getLocale(), { dateStyle: 'short', timeStyle: 'short' }).format(new Date(iso)); // i18n-ignore
  } catch {
    return iso;
  }
}

/** One-line verdict and real counts per status for the open project; the stages filter the list below. */
function renderStatusBlock(
  findings: SecurityFindingView[],
  scannedAt: string | null,
  filter: {
    selectedStatus: SecurityFindingStatus | null;
    onSelectStatus: (status: SecurityFindingStatus) => void;
  },
): HTMLElement {
  const open = findings.filter((f) => f.status !== 'resolved' && f.status !== 'dismissed');
  const exploited = packageCount(open.filter((f) => f.exploitedKev));
  const tone = exploited > 0 ? 'critical' : open.length > 0 ? 'action' : 'clear'; // i18n-ignore
  const headline = [
    open.length > 0 ? m.security_verdict_action({ count: packageCount(open) }) : m.security_verdict_clear(),
    exploited > 0 ? m.security_verdict_kev({ count: exploited }) : '',
  ].filter(Boolean).join(' · '); // i18n-ignore
  const meta = scannedAt ? m.security_verdict_last_scan({ time: formatStamp(scannedAt) }) : m.security_inventory_never();

  const verdict = h(
    'div',
    { class: 'sec-verdict', 'data-tone': tone, 'data-testid': 'security-verdict' }, // i18n-ignore
    h('span', { class: 'sec-verdict__dot' }),
    h('strong', { class: 'sec-verdict__headline' }, headline),
    h('span', { class: 'sec-verdict__meta' }, meta),
  );

  const dismissed = packageCount(findings.filter((f) => f.status === 'dismissed'));
  const stages = dismissed > 0 ? [...STATUS_STAGES, 'dismissed' as const] : STATUS_STAGES;
  const stageRow = h(
    'div',
    { class: 'sec-stages', role: 'group', 'aria-label': m.security_status_filter_label() }, // i18n-ignore
    ...stages.map((status) => {
      const count = packageCount(findings.filter((f) => f.status === status));
      const button = h(
        'button',
        {
          type: 'button',
          class: 'sec-stage',
          'data-status': status,
          'data-empty': String(count === 0),
          'aria-pressed': String(filter.selectedStatus === status),
          'data-testid': `security-status-${status}`, // i18n-ignore
        },
        h('span', { class: 'sec-stage__label' }, statusLabel(status)),
        h('span', { class: 'sec-stage__count' }, String(count)),
      );
      button.addEventListener('click', () => filter.onSelectStatus(status));
      return button;
    }),
  );

  return h('div', { class: 'sec-status', 'data-testid': 'security-status-block' }, verdict, stageRow); // i18n-ignore
}

function renderSourcesSection(
  sources: SecuritySourceView[],
  handlers: {
    onToggle: (id: string, enabled: boolean) => Promise<void>;
    onAdd: (name: string, url: string) => Promise<void>;
    onRemove: (id: string) => Promise<void>;
  },
): HTMLElement {
  const nameInput = h('input', {
    type: 'text',
    placeholder: m.security_source_add_name(),
    'aria-label': m.security_source_add_name(),
    id: 'security-source-name',
  }) as HTMLInputElement;
  const urlInput = h('input', {
    type: 'url',
    placeholder: m.security_source_add_url(),
    'aria-label': m.security_source_add_url(),
    id: 'security-source-url',
  }) as HTMLInputElement;
  const addBtn = h(
    'button',
    { type: 'submit', class: 'cai-button', id: 'security-source-add' },
    icon('bx-plus'), // i18n-ignore
    h('span', {}, m.security_source_add_button()),
  );

  const form = h('form', { class: 'sec-source-form' }, nameInput, urlInput, addBtn);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = nameInput.value.trim();
    const url = urlInput.value.trim();
    if (!name || !url) return;
    addBtn.disabled = true;
    try {
      await handlers.onAdd(name, url);
      nameInput.value = '';
      urlInput.value = '';
    } finally {
      addBtn.disabled = false;
    }
  });

  return h(
    'section',
    { class: 'sec-section', 'data-testid': 'security-sources-section' }, // i18n-ignore
    h(
      'div',
      { class: 'sec-section__header' },
      h(
        'div',
        {},
        h('h3', { class: 'sec-section__title' }, m.security_sources_title()),
        h('p', { class: 'sec-section__subtitle' }, m.security_sources_subtitle()),
      ),
      h(
        'a',
        {
          href: '/api/security/feed.json', // i18n-ignore
          target: '_blank', // i18n-ignore
          rel: 'noopener noreferrer', // i18n-ignore
          class: 'sec-chip',
        },
        icon('bx-rss'), // i18n-ignore
        h('span', {}, m.security_feed_link()),
      ),
    ),
    h(
      'div',
      { class: 'sec-sources' },
      ...sources.map((src) => {
        const toggle = h('input', {
          type: 'checkbox',
          checked: src.enabled,
          'aria-label': `${m.security_source_enabled()}: ${src.name}`,
          'data-testid': `security-source-toggle-${src.id}`, // i18n-ignore
        }) as HTMLInputElement;
        toggle.addEventListener('change', () => {
          void handlers.onToggle(src.id, toggle.checked);
        });

        let removeBtn: HTMLButtonElement | null = null;
        if (!src.builtin) {
          removeBtn = h(
            'button',
            {
              type: 'button',
              class: 'cai-button',
              'aria-label': m.security_source_remove(),
              title: m.security_source_remove(),
              'data-testid': `security-source-remove-${src.id}`, // i18n-ignore
            },
            icon('bx-trash'), // i18n-ignore
          );
          removeBtn.addEventListener('click', () => {
            void handlers.onRemove(src.id);
          });
        }

        return h(
          'div',
          { class: 'sec-source-row', 'data-testid': `security-source-${src.id}` }, // i18n-ignore
          h(
            'div',
            { class: 'sec-source-row__info' },
            h('div', { class: 'sec-source-row__title' }, src.name),
            h('div', { class: 'sec-source-row__url' }, src.url),
            h(
              'div',
              { class: 'sec-source-row__meta' },
              h('span', {}, m.security_source_advisories({ count: src.advisoryCount })),
              h('span', {}, formatTime(src.lastSyncedAt)),
              src.lastError ? h('span', { class: 'sec-source-row__error' }, m.security_source_unreachable()) : null,
            ),
          ),
          h('div', { class: 'sec-source-row__controls' }, toggle, removeBtn),
        );
      }),
    ),
    form,
  );
}
