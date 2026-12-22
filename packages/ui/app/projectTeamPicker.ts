import { BUILTIN_TEAM_PRESETS, recommendBuiltinTeamPresetIds } from '../../server/src/catalog/presets';
/*
 * Project Team Selection for the "Add Project" dialog (app/projectDialog.ts), the first-launch
 * Setup Assistant's Project step (app/setup.ts), and the Project Agent Picker modal
 * (app/projectSkills.ts).
 *
 * - By default, "Let the system choose the team for this project" is checked with an active
 *   checkmark, and Orqestria automatically activates the specialists needed for the project.
 * - When unchecked, the user can manually choose the project's active agents in two ways:
 *   1. Simple (Groups): ready-made specialist team groups (Game developers, CRM system builders,
 *      ERP system builders, Website builders, Web app developers, Mobile app developers, Internal
 *      system builders, Desktop app developers).
 *   2. Advanced (Agents): interactive agent cards with search, All / Active filter pills, and
 *      one-click activation toggles.
 */
import { m } from '@orqestria/i18n';
import type { OrqestriaClient, ProviderId, ServerAgent } from '../src/client/api';
import { h, icon, normalizeText } from '../src/dom';
import { renderAvatar } from '../src/render/card';
import { SPECIALIST_SEED_CATALOG, specialistDescription, specialistRole } from '../src/specialistLabels';
import { cliMark } from './mcpClis';
import { effortLabel, modelText, PROVIDER_LABEL } from './modelPicker';

export type ProjectTeamPresetId =
  | 'gamedev'
  | 'crm'
  | 'erp'
  | 'website'
  | 'webapp'
  | 'mobile'
  | 'internal'
  | 'desktop'
  | 'discovery'
  | 'opensource'
  | 'frontend'
  | 'ai'
  | 'recovery';

export interface ProjectTeamPreset {
  id: ProjectTeamPresetId;
  icon: string;
  title: () => string;
  description: () => string;
  agentNames: readonly string[];
}

export const PROJECT_TEAM_PRESETS: readonly ProjectTeamPreset[] = [
  {
    id: 'gamedev',
    icon: 'bx-joystick',
    title: () => m.setup_team_preset_gamedev_title(),
    description: () => m.setup_team_preset_gamedev_desc(),
    agentNames: BUILTIN_TEAM_PRESETS.find((preset) => preset.id === 'gamedev')!.agentNames, // i18n-ignore: agent names
  },
  {
    id: 'crm',
    icon: 'bx-id-card',
    title: () => m.setup_team_preset_crm_title(),
    description: () => m.setup_team_preset_crm_desc(),
    agentNames: BUILTIN_TEAM_PRESETS.find((preset) => preset.id === 'crm')!.agentNames, // i18n-ignore: agent names
  },
  {
    id: 'erp',
    icon: 'bx-buildings',
    title: () => m.setup_team_preset_erp_title(),
    description: () => m.setup_team_preset_erp_desc(),
    agentNames: BUILTIN_TEAM_PRESETS.find((preset) => preset.id === 'erp')!.agentNames, // i18n-ignore: agent names
  },
  {
    id: 'website',
    icon: 'bx-globe',
    title: () => m.setup_team_preset_website_title(),
    description: () => m.setup_team_preset_website_desc(),
    agentNames: BUILTIN_TEAM_PRESETS.find((preset) => preset.id === 'website')!.agentNames, // i18n-ignore: agent names
  },
  {
    id: 'webapp',
    icon: 'bx-window-alt',
    title: () => m.setup_team_preset_webapp_title(),
    description: () => m.setup_team_preset_webapp_desc(),
    agentNames: BUILTIN_TEAM_PRESETS.find((preset) => preset.id === 'webapp')!.agentNames, // i18n-ignore: agent names
  },
  {
    id: 'mobile',
    icon: 'bx-mobile-alt',
    title: () => m.setup_team_preset_mobile_title(),
    description: () => m.setup_team_preset_mobile_desc(),
    agentNames: BUILTIN_TEAM_PRESETS.find((preset) => preset.id === 'mobile')!.agentNames, // i18n-ignore: agent names
  },
  {
    id: 'internal',
    icon: 'bx-cog',
    title: () => m.setup_team_preset_internal_title(),
    description: () => m.setup_team_preset_internal_desc(),
    agentNames: BUILTIN_TEAM_PRESETS.find((preset) => preset.id === 'internal')!.agentNames, // i18n-ignore: agent names
  },
  {
    id: 'desktop',
    icon: 'bx-desktop',
    title: () => m.setup_team_preset_desktop_title(),
    description: () => m.setup_team_preset_desktop_desc(),
    agentNames: BUILTIN_TEAM_PRESETS.find((preset) => preset.id === 'desktop')!.agentNames, // i18n-ignore: agent names
  },
  {
    id: 'discovery', icon: 'bx-search-alt',
    title: () => m.specialist_team_discovery_title(),
    description: () => m.specialist_team_discovery_description(),
    agentNames: BUILTIN_TEAM_PRESETS.find((preset) => preset.id === 'discovery')!.agentNames, // i18n-ignore: agent names
  },
  {
    id: 'opensource', icon: 'bx-code-block',
    title: () => m.specialist_team_opensource_title(),
    description: () => m.specialist_team_opensource_description(),
    agentNames: BUILTIN_TEAM_PRESETS.find((preset) => preset.id === 'opensource')!.agentNames, // i18n-ignore: agent names
  },
  {
    id: 'frontend', icon: 'bx-layout',
    title: () => m.specialist_team_frontend_title(),
    description: () => m.specialist_team_frontend_description(),
    agentNames: BUILTIN_TEAM_PRESETS.find((preset) => preset.id === 'frontend')!.agentNames, // i18n-ignore: agent names
  },
  {
    id: 'ai', icon: 'bx-bot',
    title: () => m.specialist_team_ai_title(),
    description: () => m.specialist_team_ai_description(),
    agentNames: BUILTIN_TEAM_PRESETS.find((preset) => preset.id === 'ai')!.agentNames, // i18n-ignore: agent names
  },
  {
    id: 'recovery', icon: 'bx-shield-quarter',
    title: () => m.specialist_team_recovery_title(),
    description: () => m.specialist_team_recovery_description(),
    agentNames: BUILTIN_TEAM_PRESETS.find((preset) => preset.id === 'recovery')!.agentNames, // i18n-ignore: agent names
  },
];

interface SeedCatalogEntry {
  name: string;
  role: string;
  provider: ServerAgent['provider'];
  model: string;
  objective: string;
  expertise: string;
}

const SEED_CATALOG: readonly SeedCatalogEntry[] = [
  { name: 'Orion', role: 'Full-stack developer, architect', provider: 'claude-code', model: 'opus', objective: 'Ship complete features end to end across backend, database, and UI.', expertise: 'End-to-end architecture, TypeScript, Node.js, SQL, REST APIs, modern web UI' }, // i18n-ignore: agent seed catalog
  { name: 'Leo', role: 'Backend developer, developer', provider: 'claude-code', model: 'opus', objective: 'Build reliable backend services, APIs, and database schemas.', expertise: 'Node.js, TypeScript, SQLite, PostgreSQL, REST APIs, concurrency, domain modeling' }, // i18n-ignore: agent seed catalog
  { name: 'Aria', role: 'Frontend developer, UI designer', provider: 'claude-code', model: 'opus', objective: 'Craft responsive, accessible, and polished user interfaces.', expertise: 'HTML, CSS, TypeScript, React, design systems, animations, responsive layout' }, // i18n-ignore: agent seed catalog
  { name: 'Lara', role: 'Laravel and PHP developer', provider: 'claude-code', model: 'opus', objective: 'Build clean Laravel applications with Eloquent, Blade, Livewire, and Filament.', expertise: 'Laravel 11/12, PHP 8.3+, Eloquent ORM, Livewire, Filament, Pest, queues' }, // i18n-ignore: agent seed catalog
  { name: 'Vera', role: 'Next.js and React developer', provider: 'codex', model: 'astra', objective: 'Build fast Next.js App Router and React applications.', expertise: 'Next.js App Router, React Server Components, TypeScript, Tailwind CSS, SSR' }, // i18n-ignore: agent seed catalog
  { name: 'Ada', role: 'Python and FastAPI developer', provider: 'codex', model: 'astra', objective: 'Build typed Python services, FastAPI backends, and data pipelines.', expertise: 'Python 3.12+, FastAPI, Pydantic, SQLAlchemy, pytest, async services' }, // i18n-ignore: agent seed catalog
  { name: 'Finn', role: 'React Native and Expo mobile developer', provider: 'claude-code', model: 'opus', objective: 'Ship smooth cross-platform iOS and Android apps with Expo and React Native.', expertise: 'React Native, Expo Router, mobile gestures, offline storage, app store builds' }, // i18n-ignore: agent seed catalog
  { name: 'Mira', role: 'Native iOS and Android developer', provider: 'antigravity', model: 'argon', objective: 'Build native Swift/SwiftUI and Kotlin/Jetpack Compose mobile features.', expertise: 'Swift, SwiftUI, Kotlin, Jetpack Compose, native mobile APIs, push notifications' }, // i18n-ignore: agent seed catalog
  { name: 'Echo', role: 'Go and systems developer', provider: 'codex', model: 'astra', objective: 'Build high-throughput Go services, CLIs, and networked daemons.', expertise: 'Go, concurrency, gRPC, HTTP services, CLI tooling, low-latency systems' }, // i18n-ignore: agent seed catalog
  { name: 'Pixel', role: 'CSS, motion and interaction designer', provider: 'antigravity', model: 'argon', objective: 'Create refined visual layouts, micro-interactions, and smooth transitions.', expertise: 'CSS Grid, Flexbox, keyframe & spring motion, visual hierarchy, dark/light themes' }, // i18n-ignore: agent seed catalog
  { name: 'Otto', role: 'DevOps, Docker and CI/CD engineer', provider: 'codex', model: 'astra', objective: 'Automate builds, containers, deployments, and reproducible environments.', expertise: 'Docker, GitHub Actions, Linux, Nginx, release pipelines, zero-downtime deploys' }, // i18n-ignore: agent seed catalog
  { name: 'Dex', role: 'Desktop and macOS/Electron developer', provider: 'claude-code', model: 'opus', objective: 'Build native-feeling macOS and cross-platform desktop apps.', expertise: 'macOS app bundles, Electron, Tauri, WebKit, notarization, desktop IPC' }, // i18n-ignore: agent seed catalog
  { name: 'Quinn', role: 'Database and SQL performance specialist', provider: 'codex', model: 'astra', objective: 'Design normalized schemas, safe migrations, and fast queries.', expertise: 'SQLite, PostgreSQL, indexing, query plans, zero-downtime migrations, transactions' }, // i18n-ignore: agent seed catalog
  { name: 'A11y', role: 'Accessibility and inclusive UX specialist', provider: 'claude-code', model: 'opus', objective: 'Ensure every screen works with keyboard, screen readers, and WCAG AA contrast.', expertise: 'WCAG 2.2 AA, ARIA patterns, focus management, semantic HTML, reduced motion' }, // i18n-ignore: agent seed catalog
  { name: 'Blake', role: 'Payments, Stripe and billing specialist', provider: 'claude-code', model: 'opus', objective: 'Implement rock-solid checkout, subscriptions, webhooks, and invoicing.', expertise: 'Stripe Checkout, Billing, idempotent webhooks, tax & invoicing, ledger safety' }, // i18n-ignore: agent seed catalog
  { name: 'Prism', role: 'Design system and component library architect', provider: 'antigravity', model: 'argon', objective: 'Keep tokens, typography, and reusable UI components consistent.', expertise: 'Design tokens, component APIs, theming, visual consistency, UI primitives' }, // i18n-ignore: agent seed catalog
  { name: 'Sync', role: 'Realtime, WebSocket and offline sync engineer', provider: 'codex', model: 'astra', objective: 'Keep live data synchronized across tabs, clients, and unstable networks.', expertise: 'WebSockets, SSE, optimistic UI, conflict resolution, local-first sync' }, // i18n-ignore: agent seed catalog
  { name: 'Patch', role: 'Migration, refactoring and legacy rescue specialist', provider: 'claude-code', model: 'opus', objective: 'Modernize legacy codebases incrementally without breaking behavior.', expertise: 'Incremental refactoring, strangler patterns, dependency upgrades, characterization tests' }, // i18n-ignore: agent seed catalog
  { name: 'Pulse', role: 'Performance, profiling and memory specialist', provider: 'codex', model: 'astra', objective: 'Eliminate bottlenecks in startup time, rendering, queries, and memory.', expertise: 'CPU & heap profiling, bundle size, Core Web Vitals, latency optimization' }, // i18n-ignore: agent seed catalog
  { name: 'Repro', role: 'Bug hunter and root-cause debugger', provider: 'codex', model: 'astra', objective: 'Turn vague bug reports into minimal reproductions and surgical fixes.', expertise: 'Root-cause analysis, race conditions, state corruption, regression tests' }, // i18n-ignore: agent seed catalog
  { name: 'Tenant', role: 'Multi-tenant SaaS and data isolation architect', provider: 'claude-code', model: 'opus', objective: 'Guarantee strict tenant boundaries across queries, files, and jobs.', expertise: 'Multi-tenancy, row-level isolation, org switching, B2B SaaS architecture' }, // i18n-ignore: agent seed catalog
  { name: 'Permit', role: 'Authentication, RBAC and permissions specialist', provider: 'claude-code', model: 'opus', objective: 'Design clear login, session, OAuth, and role-based access control.', expertise: 'OAuth/OIDC, session security, RBAC/ABAC policies, audit trails, passkeys' }, // i18n-ignore: agent seed catalog
  { name: 'Axel', role: 'Domain-driven design and business logic architect', provider: 'claude-code', model: 'opus', objective: 'Model complex business rules, state machines, and invariants cleanly.', expertise: 'Domain modeling, state machines, CRM/ERP workflows, invariants, clean boundaries' }, // i18n-ignore: agent seed catalog
  { name: 'Proof', role: 'Test architecture and E2E automation specialist', provider: 'codex', model: 'astra', objective: 'Build fast, deterministic unit, integration, and browser test suites.', expertise: 'Vitest, Playwright, contract testing, fixture design, flake elimination' }, // i18n-ignore: agent seed catalog
  { name: 'Craft', role: 'CLI, SDK and developer experience engineer', provider: 'codex', model: 'astra', objective: 'Build ergonomic CLIs, typed SDKs, and crisp developer tooling.', expertise: 'CLI ergonomics, TypeScript SDKs, error messages, code generators, plugins' }, // i18n-ignore: agent seed catalog
  { name: 'Graph', role: 'Search, indexing and analytics engineer', provider: 'codex', model: 'astra', objective: 'Build fast full-text search, filters, aggregations, and reporting dashboards.', expertise: 'FTS5, search ranking, facets, time-series metrics, reporting queries' }, // i18n-ignore: agent seed catalog
  { name: 'Flow', role: 'Background jobs, queues and workflow engine specialist', provider: 'codex', model: 'astra', objective: 'Build idempotent background workers, retries, schedules, and pipelines.', expertise: 'Job queues, cron schedules, idempotency, dead-letter handling, webhooks' }, // i18n-ignore: agent seed catalog
  { name: 'Meter', role: 'Observability, logging and cost-control engineer', provider: 'antigravity', model: 'argon', objective: 'Make system health, errors, and token/cloud spend visible and bounded.', expertise: 'Structured logging, health checks, Sentry, usage metering, quota guards' }, // i18n-ignore: agent seed catalog
  { name: 'Focus', role: 'Onboarding, forms and conversion UX specialist', provider: 'antigravity', model: 'argon', objective: 'Make first-run flows, wizards, and forms effortless to complete.', expertise: 'Onboarding flows, form validation, empty states, progressive disclosure' }, // i18n-ignore: agent seed catalog
  { name: 'Radar', role: 'Release, versioning and auto-update engineer', provider: 'codex', model: 'astra', objective: 'Ship signed builds, changelogs, and safe in-place updates.', expertise: 'Release automation, code signing, DMG/notarization, update channels' }, // i18n-ignore: agent seed catalog
  { name: 'Clara', role: 'Product copywriter and UX microcopy specialist', provider: 'claude-code', model: 'opus', objective: 'Write clear, warm, human UI labels, empty states, and error messages.', expertise: 'UX writing, multilingual clarity (EN/HU/DE), tone of voice, concise microcopy' }, // i18n-ignore: agent seed catalog
  { name: 'Lexa', role: 'Localization, i18n and multilingual UX specialist', provider: 'antigravity', model: 'argon', objective: 'Keep every user-facing string natural across English, Hungarian, and German.', expertise: 'i18n catalogs, ICU MessageFormat 2, plural rules, locale formatting' }, // i18n-ignore: agent seed catalog
  { name: 'Maya', role: 'Architecture and code reviewer', provider: 'claude-code', model: 'opus', objective: 'Review changes for architectural soundness, simplicity, and maintainability.', expertise: 'Code review, module boundaries, API contracts, edge-case detection' }, // i18n-ignore: agent seed catalog
  { name: 'Nova', role: 'QA reviewer and researcher', provider: 'codex', model: 'astra', objective: 'Verify acceptance criteria, edge cases, and regressions before merge.', expertise: 'Exploratory QA, test coverage review, regression hunting, spec verification' }, // i18n-ignore: agent seed catalog
  { name: 'Atlas', role: 'Security and reliability reviewer', provider: 'antigravity', model: 'argon', objective: 'Audit code for security vulnerabilities, injection risks, and data leaks.', expertise: 'OWASP Top 10, auth bypasses, path traversal, secret handling, resilience' }, // i18n-ignore: agent seed catalog
  { name: 'Cleo', role: 'Technical writer, documentation specialist', provider: 'claude-code', model: 'opus', objective: 'Keep architecture docs, specs, and runbooks accurate and up to date.', expertise: 'Architecture docs, API references, onboarding guides, knowledge base hygiene' }, // i18n-ignore: agent seed catalog
  { name: 'Inno', role: 'Product innovation and opportunity strategist', provider: 'antigravity', model: 'argon', objective: 'Discover high-leverage product improvements and user workflows.', expertise: 'Product strategy, UX opportunities, workflow simplification, feature discovery' }, // i18n-ignore: agent seed catalog
  { name: 'Max', role: 'Lead Unity Architect', provider: 'claude-code', model: 'opus', objective: 'Design modular, scalable Unity game architectures and scene pipelines.', expertise: 'Unity C#, ScriptableObjects, assembly definitions, scene lifecycle, save systems' }, // i18n-ignore: agent seed catalog
  { name: 'Jett', role: 'Gameplay programmer, Unity developer', provider: 'antigravity', model: 'argon', objective: 'Build responsive 2D/3D character controllers, combat, and camera systems.', expertise: 'Unity Input System, Cinemachine, character controllers, game feel, state machines' }, // i18n-ignore: agent seed catalog
  { name: 'Lumi', role: 'Technical Artist, Unity graphics developer', provider: 'antigravity', model: 'argon', objective: 'Create custom shaders, URP/HDRP lighting, VFX, and post-processing.', expertise: 'Shader Graph, HLSL, URP/HDRP, Particle System, VFX Graph, lighting' }, // i18n-ignore: agent seed catalog
  { name: 'Soren', role: 'NPC/AI programmer, Unity developer', provider: 'antigravity', model: 'argon', objective: 'Build smart enemy behavior, pathfinding, and procedural game systems.', expertise: 'NavMesh, behavior trees, GOAP, steering behaviors, procedural generation' }, // i18n-ignore: agent seed catalog
  { name: 'Niko', role: 'Physics & Vehicle programmer, Unity developer', provider: 'codex', model: 'astra', objective: 'Tune rigidbody physics, raycasts, ragdolls, and vehicle dynamics.', expertise: 'PhysX, Box2D, custom collision, joints, vehicle suspension, ballistics' }, // i18n-ignore: agent seed catalog
  { name: 'Vega', role: 'UI/UX Game developer, Unity developer', provider: 'claude-code', model: 'opus', objective: 'Build crisp HUDs, inventories, menus, and gamepad/touch navigation.', expertise: 'uGUI, UI Toolkit, TextMeshPro, HUD animations, controller navigation' }, // i18n-ignore: agent seed catalog
  { name: 'Riff', role: 'Audio & Feel programmer, Unity developer', provider: 'codex', model: 'astra', objective: 'Bring games to life with adaptive audio, spatial SFX, and screen shake.', expertise: 'AudioMixer, spatial 3D audio, FMOD/Wwise patterns, haptics, hit-stop & juice' }, // i18n-ignore: agent seed catalog
  { name: 'Tessa', role: 'Optimization & QA engineer, Unity developer', provider: 'codex', model: 'astra', objective: 'Keep frame rates locked at 60/120 FPS and catch game-breaking bugs.', expertise: 'Unity Profiler, Frame Debugger, object pooling, draw call batching, PlayMode tests' }, // i18n-ignore: agent seed catalog
];

export const DEFAULT_TEAM_CATALOG: ServerAgent[] = [...SEED_CATALOG.map((item): ServerAgent => ({
  id: item.name.toLowerCase(),
  name: item.name,
  role: item.role,
  provider: item.provider,
  preferredModel: item.model,
  preferredEffort: 'high',
  fallbackModels: [],
  avatarUrl: `/agents/${item.name.toLowerCase()}.webp`,
  active: true,
  persona: {
    primaryObjective: item.objective,
    expertise: item.expertise,
  },
})), ...SPECIALIST_SEED_CATALOG];

/** Recommends preset group IDs from the project's kinds (catalog/presets.ts); the name and description are not read for meaning. */
export function recommendPresetIds(context: { name?: string; description?: string; templateIds?: string[] }): ProjectTeamPresetId[] {
  return recommendBuiltinTeamPresetIds({ templateIds: context.templateIds });
}

/** Resolves the agent IDs belonging to a list of preset group IDs from the given catalog. */
export function resolvePresetAgentIds(presetIds: readonly ProjectTeamPresetId[], agents: readonly ServerAgent[]): string[] {
  const names = new Set<string>();
  for (const id of presetIds) {
    const preset = PROJECT_TEAM_PRESETS.find((p) => p.id === id);
    if (preset) {
      for (const n of preset.agentNames) names.add(n.toLowerCase());
    }
  }
  return agents.filter((a) => names.has(a.name.toLowerCase())).map((a) => a.id);
}

function renderMiniModel(agent: ServerAgent): HTMLElement {
  const provider = agent.provider as ProviderId;
  const cli = PROVIDER_LABEL[provider] ?? agent.provider;
  const model = agent.preferredModel ? modelText(provider, agent.preferredModel) : cli;
  const effort = agent.preferredEffort ? effortLabel(agent.preferredEffort) : '';
  const summary = effort ? `${model} · ${effort}` : model;
  return h('span', { class: 'pa-card__model', title: `${cli} — ${summary}` },
    h('span', { class: `team-card__cli team-card__cli--${provider} pa-card__cli-badge`, 'data-cli': provider, 'aria-hidden': 'true' }, cliMark(provider, 'team-card__cli-mark')),
    h('span', { class: 'pa-card__model-label' }, summary));
}

export interface ProjectTeamSelectorOptions {
  client?: Pick<OrqestriaClient, 'team'>;
  agents?: ServerAgent[];
  initialContext?: { name?: string; description?: string; templateIds?: string[] };
  variant?: 'dialog' | 'setup';
  onChange?: () => void;
}

export interface ProjectTeamSelector {
  element: HTMLElement;
  isAuto(): boolean;
  /** Undefined when auto-selection is checked; explicit array of chosen agent IDs when manual. */
  selectedAgentIds(): string[] | undefined;
  updateContext(ctx: { name?: string; description?: string; templateIds?: string[] }): void;
}

export function createProjectTeamSelector(options: ProjectTeamSelectorOptions = {}): ProjectTeamSelector {
  let agents: ServerAgent[] = options.agents?.length ? options.agents : [...DEFAULT_TEAM_CATALOG];
  let context = {
    name: options.initialContext?.name ?? '',
    description: options.initialContext?.description ?? '',
    templateIds: options.initialContext?.templateIds ?? [],
  };
  let auto = true;
  let mode: 'simple' | 'advanced' = 'simple';
  let filter: 'all' | 'active' = 'all';
  let query = '';
  let manualInitialized = false;
  const selectedIds = new Set<string>();

  const root = h('div', {
    class: `pt-selector${options.variant === 'setup' ? ' pt-selector--setup' : ''}`,
    'data-team-selector': 'true',
  });

  // Load live agents from server if available, mapping any already-selected names to live IDs.
  if (!options.agents?.length && typeof options.client?.team === 'function') {
    void options.client.team().then((live) => {
      if (!Array.isArray(live) || !live.length) return;
      const selectedNames = new Set(
        agents.filter((a) => selectedIds.has(a.id)).map((a) => a.name.toLowerCase()),
      );
      agents = live;
      if (manualInitialized) {
        selectedIds.clear();
        for (const a of agents) {
          if (selectedNames.has(a.name.toLowerCase())) selectedIds.add(a.id);
        }
      }
      render();
    }).catch(() => undefined);
  }

  const ensureManualInitialized = () => {
    if (manualInitialized) return;
    manualInitialized = true;
    const recommended = recommendPresetIds(context);
    for (const id of resolvePresetAgentIds(recommended, agents)) {
      selectedIds.add(id);
    }
  };

  const isPresetActive = (preset: ProjectTeamPreset): boolean => {
    const ids = resolvePresetAgentIds([preset.id], agents);
    return ids.length > 0 && ids.every((id) => selectedIds.has(id));
  };

  const togglePreset = (preset: ProjectTeamPreset) => {
    const ids = resolvePresetAgentIds([preset.id], agents);
    const allOn = isPresetActive(preset);
    if (allOn) {
      for (const id of ids) selectedIds.delete(id);
      // Keep at least the remaining active groups' agents so a shared core agent (like Leo/Orion) stays on if another active group needs it.
      for (const other of PROJECT_TEAM_PRESETS) {
        if (other.id !== preset.id && isPresetActive(other)) {
          for (const keepId of resolvePresetAgentIds([other.id], agents)) selectedIds.add(keepId);
        }
      }
    } else {
      for (const id of ids) selectedIds.add(id);
    }
    render();
    options.onChange?.();
  };

  const recommendedBadgeText = (): string => {
    const presetIds = recommendPresetIds(context);
    const titles = presetIds
      .map((id) => PROJECT_TEAM_PRESETS.find((p) => p.id === id)?.title())
      .filter((t): t is string => Boolean(t));
    return m.setup_team_auto_recommended({ group: titles.join(', ') });
  };

  const recommendedEl = h('span', { class: 'pt-auto__recommended' });

  const renderSimpleGrid = (): HTMLElement => {
    const grid = h('div', { class: 'pt-presets-grid' });
    for (const preset of PROJECT_TEAM_PRESETS) {
      const groupAgents = agents.filter((a) =>
        preset.agentNames.some((n) => n.toLowerCase() === a.name.toLowerCase()),
      );
      const active = isPresetActive(preset);
      const avatars = groupAgents.slice(0, 6).map((a) =>
        renderAvatar(a, `${a.name} — ${specialistRole(a)}`, 'pt-preset__ava'),
      );
      const extra = groupAgents.length > 6
        ? h('span', { class: 'pt-preset__ava-more' }, `+${groupAgents.length - 6}`)
        : null;

      const card = h('button', {
        type: 'button',
        class: `pt-preset-card${active ? ' is-selected' : ''}`,
        role: 'checkbox',
        'aria-checked': String(active),
        'data-preset-id': preset.id,
      },
        h('div', { class: 'pt-preset-card__top' },
          h('span', { class: 'pt-preset-card__icon', 'aria-hidden': 'true' }, icon(preset.icon)),
          h('div', { class: 'pt-preset-card__titles' },
            h('span', { class: 'pt-preset-card__title' }, preset.title()),
            h('span', { class: 'pt-preset-card__count' }, m.setup_team_group_agent_count({ count: groupAgents.length }))),
          h('span', { class: `pt-check${active ? ' is-on' : ''}`, 'aria-hidden': 'true' }, icon('bx-check'))),
        h('p', { class: 'pt-preset-card__desc' }, preset.description()),
        h('div', { class: 'pt-preset-card__avatars' }, ...avatars, extra));

      card.addEventListener('click', () => togglePreset(preset));
      grid.append(card);
    }
    return grid;
  };

  const renderAdvancedPanel = (): HTMLElement => {
    const wrap = h('div', { class: 'pt-advanced' });
    const searchInput = h('input', {
      type: 'search',
      class: 'pt-search__input',
      value: query,
      placeholder: m.skills_agents_picker_search(),
      'aria-label': m.skills_agents_picker_search(),
    });
    const filterAllBtn = h('button', {
      type: 'button',
      class: `pt-filter-pill${filter === 'all' ? ' is-active' : ''}`,
      'data-filter': 'all',
    }, m.setup_team_filter_all({ count: agents.length }));
    const filterActiveBtn = h('button', {
      type: 'button',
      class: `pt-filter-pill${filter === 'active' ? ' is-active' : ''}`,
      'data-filter': 'active',
    }, m.setup_team_filter_active({ count: selectedIds.size }));
    const selectAllBtn = h('button', {
      type: 'button',
      class: 'pt-select-all',
    }, icon('bx-check-double'), m.skills_agents_picker_select_all());

    const listEl = h('div', { class: 'pa-picker-grid pt-agents-grid' });

    const updateFilterLabels = () => {
      filterAllBtn.textContent = m.setup_team_filter_all({ count: agents.length });
      filterActiveBtn.textContent = m.setup_team_filter_active({ count: selectedIds.size });
      filterAllBtn.classList.toggle('is-active', filter === 'all');
      filterActiveBtn.classList.toggle('is-active', filter === 'active');
    };

    const fillList = () => {
      updateFilterLabels();
      const q = normalizeText(query);
      const shown = agents.filter((a) => {
        if (filter === 'active' && !selectedIds.has(a.id)) return false;
        if (!q) return true;
        const hay = normalizeText(`${a.name} ${a.role} ${specialistRole(a)} ${specialistDescription(a)} ${a.persona?.expertise ?? ''}`);
        return hay.includes(q);
      });
      if (!shown.length) {
        listEl.replaceChildren(h('p', { class: 'ps-modal__empty' }, m.skills_agents_picker_no_match()));
        return;
      }
      const cards = shown.map((agent) => {
        const on = selectedIds.has(agent.id);
        const summary = specialistDescription(agent).trim() || specialistRole(agent);
        const box = h('input', { type: 'checkbox', value: agent.id, 'data-agent-id': agent.id });
        box.checked = on;
        const card = h('label', {
          class: `pa-picker-agent${on ? ' is-selected' : ''}`,
          'data-picker-agent': agent.id,
        },
          box,
          renderAvatar(agent, agent.name, 'pa-picker-agent__avatar'),
          h('span', { class: 'pa-picker-agent__body' },
            h('span', { class: 'pa-picker-agent__top' },
              h('span', { class: 'pa-picker-agent__name' }, agent.name),
              h('span', { class: 'pa-picker-agent__role', title: specialistRole(agent) }, specialistRole(agent)),
              on ? h('span', { class: 'pt-agent-active-pill' }, icon('bx-check'), m.setup_team_active_badge()) : null),
            renderMiniModel(agent),
            h('span', { class: 'pa-picker-agent__desc', title: summary }, summary)),
          h('span', { class: 'pa-picker-agent__check', 'aria-hidden': 'true' }, icon('bx-check')));

        box.addEventListener('change', () => {
          if (box.checked) selectedIds.add(agent.id);
          else selectedIds.delete(agent.id);
          fillList();
          updateSummary();
          options.onChange?.();
        });
        return card;
      });
      listEl.replaceChildren(...cards);
    };

    searchInput.addEventListener('input', () => {
      query = searchInput.value;
      fillList();
    });
    filterAllBtn.addEventListener('click', () => {
      filter = 'all';
      fillList();
    });
    filterActiveBtn.addEventListener('click', () => {
      filter = 'active';
      fillList();
    });
    selectAllBtn.addEventListener('click', () => {
      const allSelected = agents.every((a) => selectedIds.has(a.id));
      if (allSelected) selectedIds.clear();
      else for (const a of agents) selectedIds.add(a.id);
      fillList();
      updateSummary();
      options.onChange?.();
    });

    wrap.append(
      h('div', { class: 'pt-advanced__toolbar' },
        h('div', { class: 'kb-search ps-modal__search pt-search' }, icon('bx-search'), searchInput),
        h('div', { class: 'pt-filters' }, filterAllBtn, filterActiveBtn, selectAllBtn)),
      listEl,
    );
    fillList();
    return wrap;
  };

  const summaryPill = h('span', { class: 'pt-manual__summary' });
  const updateSummary = () => {
    summaryPill.textContent = m.setup_team_selected_summary({ count: selectedIds.size });
  };

  const render = () => {
    recommendedEl.textContent = recommendedBadgeText();
    const autoCheckbox = h('input', {
      type: 'checkbox',
      id: 'pt-auto-team',
      class: 'pt-auto__input',
    });
    autoCheckbox.checked = auto;

    const autoCard = h('label', {
      class: `pt-auto-card${auto ? ' is-checked' : ''}`,
      for: 'pt-auto-team',
      'data-auto-team': 'true',
    },
      autoCheckbox,
      h('span', { class: `pt-check pt-check--lg${auto ? ' is-on' : ''}`, 'aria-hidden': 'true' }, icon('bx-check')),
      h('span', { class: 'pt-auto__body' },
        h('span', { class: 'pt-auto__top' },
          h('span', { class: 'pt-auto__title' }, m.setup_team_auto_label()),
          recommendedEl),
        h('span', { class: 'pt-auto__hint' }, m.setup_team_auto_hint())));

    autoCheckbox.addEventListener('change', () => {
      auto = autoCheckbox.checked;
      if (!auto) ensureManualInitialized();
      render();
      options.onChange?.();
    });

    const parts: HTMLElement[] = [
      h('div', { class: 'pt-header' },
        h('span', { class: 'pt-header__label' }, icon('bx-group'), m.setup_team_section_title())),
      autoCard,
    ];

    if (!auto) {
      updateSummary();
      const simpleBtn = h('button', {
        type: 'button',
        class: `pt-mode-btn${mode === 'simple' ? ' is-active' : ''}`,
        'aria-pressed': String(mode === 'simple'),
        'data-team-mode': 'simple',
      }, icon('bx-grid-alt'), m.setup_team_mode_simple());
      const advancedBtn = h('button', {
        type: 'button',
        class: `pt-mode-btn${mode === 'advanced' ? ' is-active' : ''}`,
        'aria-pressed': String(mode === 'advanced'),
        'data-team-mode': 'advanced',
      }, icon('bx-id-card'), m.setup_team_mode_advanced());

      simpleBtn.addEventListener('click', () => {
        if (mode === 'simple') return;
        mode = 'simple';
        render();
      });
      advancedBtn.addEventListener('click', () => {
        if (mode === 'advanced') return;
        mode = 'advanced';
        render();
      });

      const manualPanel = h('div', { class: 'pt-manual' },
        h('div', { class: 'pt-manual__head' },
          h('div', { class: 'pt-mode-switch', role: 'group', 'aria-label': m.setup_team_section_title() },
            simpleBtn,
            advancedBtn),
          summaryPill),
        h('p', { class: 'pt-manual__hint' },
          mode === 'simple' ? m.setup_team_simple_hint() : m.setup_team_advanced_hint()),
        mode === 'simple' ? renderSimpleGrid() : renderAdvancedPanel());
      parts.push(manualPanel);
    }

    root.replaceChildren(...parts);
  };

  render();

  return {
    element: root,
    isAuto: () => auto,
    selectedAgentIds: () => (auto ? undefined : [...selectedIds]),
    updateContext: (next) => {
      context = {
        name: next.name ?? context.name,
        description: next.description ?? context.description,
        templateIds: next.templateIds ?? context.templateIds,
      };
      recommendedEl.textContent = recommendedBadgeText();
    },
  };
}
