// Orqestria — https://orqestria.com/ | AGPL-3.0-only. See LICENSING.md for section 7 terms.
import { usePackageStore } from './testPackages.ts';
import { useLocalPackages } from './launch/localPackages.ts';
import { meterSessionUsage } from './sessionUsage.ts';
import { ScheduledTaskService } from './scheduledTasks.ts';
import { ScheduledTaskAgentBroker } from './scheduledTaskAgentMcp.ts';
import { proposalApplicationOperations } from './application/proposals.ts';
import { ApplicationAgentBroker } from './application/agentMcp.ts';
import { errorApplicationOperation } from './application/errorQueries.ts';
import { gitApplicationOperation } from './application/gitQueries.ts';
import { securityApplicationOperation } from './application/securityQueries.ts';
import { workflowApplicationOperation } from './application/workflowQueries.ts';
import { knowledgeApplicationOperations } from './application/knowledge.ts';
import { WorkStatusAgentBroker } from './workStatusAgentMcp.ts';
import { projectIntakeContext } from './projectIntakeContext.ts';
import { intakeStartup } from './projectIntakeStartup.ts';
import { ProjectIntake } from './projectIntake.ts';
import { intakeCompletion } from './projectIntakeAi.ts';
import { RuntimePower } from './power.ts';
import { ExpertAgentBroker } from './workflow/expertMcp.ts';
import { DynamicWorkflowService } from './workflow/dynamicSettings.ts';
import { DynamicConfigBroker } from './workflow/dynamicConfigMcp.ts';
import { PhaseResultBroker } from './workflow/resultMcp.ts';
import { AppPresence } from './catalog/presence.ts';
import { RepositoryDirectory } from './catalog/repositoryDirectory.ts';
import { MoodboardAi } from './moodboard/ai.ts';
import { referencePicture } from './moodboard/pagePicture.ts';
import { MoodboardStore } from './moodboard/store.ts';
import { CatalogService } from './catalog/service.ts';
import { RepositoryRecommendations } from './catalog/repositoryRecommendations.ts';
import { ensureFoundationExperts } from './catalog/foundationExperts.ts';
import { RepositoryProjects } from './catalog/repositoryProjects.ts';
import { chmodSync, mkdirSync, existsSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { m, verbatim } from '@orqestria/i18n';
import { rotateOwnerToken } from './auth.ts';
import { DomainError } from './errors.ts';
import { managedSshAgentGate } from './execution/sshIsolation.ts';
import type { SshTransport } from './publish/ssh/transport.ts';
import { adapters, cheapModelOf, contractSnapshot, familiesOf, listMcp, listModels, probe, probeQuota, runProcess, type ProviderId } from '@orqestria/providers';
import { AgentRegistry } from './agents.ts';
import { AgyGrantWriter } from './agyGrants.ts';
import { AttachmentStore } from './attachments.ts';
import { AvatarStore } from './avatars.ts';
import { BoardSettingsService, boardOptions } from './boardSettings.ts';
import { ChatService } from './chat.ts';
import { ConversationService } from './conversation.ts';
import { TaskReplyService } from './taskReply.ts';
import { Context7Service } from './context7.ts';
import { TelegramService, type TelegramFetch } from './telegram.ts';
import { DBHubService } from './dbhub.ts';
import { unaskedSyncAllowed } from './context7Startup.ts';
import { DevelopmentLog } from './devlog.ts';
import { git, useHooksFolderOf } from './git.ts';
import { GitAttribution } from './gitAttribution.ts';
import { GitViewService } from './gitView.ts';
import { GitHosting } from './gitHosting.ts';
import { GitConnections } from './gitConnections.ts';
import { watchProjectDiscovery } from './projectDiscovery.ts';
import { HubSuggestionService } from './hubSuggestions.ts';
import { ProjectReviewService } from './projectReview/service.ts';
import { HostMcpBroker } from './hostMcp.ts';
import { IntegrationService } from './integration.ts';
import { StandaloneCompletionService } from './standaloneCompletion.ts';
import { BACKUPS_FOLDER, DENIED_FOLDERS, resolveConfig, type RuntimeConfig } from './config.ts';
import { openDatabase, type Db } from './db.ts';
import { ProjectKeys } from './projectKeys.ts';
import { EngineGate, withDefaultModelStandIn } from './engines.ts';
import { EventStore } from './events.ts';
import { CliExecutionBackend, ScriptedBackend, sweepMcpConfigs, sweepRunPrompts, type CliExecutionBackendServices, type ExecutionBackend } from './execution/backend.ts';
import { ProviderProbeRunner } from './execution/providerProbe.ts';
import { openInFileManager, openSystemSettings } from './folderAccess.ts';
import { ImagesAntigravity } from './images/agy.ts';
import { CodexImageEngine, type ImageEngine } from './images/engine.ts';
import { ImageService } from './images/service.ts';
import { MediaService } from './media/service.ts';
import { FlowController } from './media/flow.ts';
import { MediaAccess } from './media/access.ts';
import { DocumentService } from './documents/service.ts';
import { portraitDataUrl } from './agentPortrait.ts';
import { ChromeDriver, tunnelLaunch } from './browser/chrome.ts';
import { BrowserTunnel } from './browser/tunnel.ts';
import type { BrowserDriver } from './browser/driver.ts';
import { BrowserSecrets } from './browser/secrets.ts';
import { BrowserService } from './browser/service.ts';
import { BrowserWaits } from './browser/waits.ts';
import { layout } from './layout.ts';
import { KnowledgeStore } from './knowledge.ts';
import { RoadmapAi } from './roadmap/ai.ts';
import { RoadmapEvidence } from './roadmap/evidence.ts';
import { RoadmapVerifier, type CheckLaunch } from './roadmap/verifier.ts';
import { confinedRun } from './roadmap/confinedRun.ts';
import { CheckLogin, type Login } from './roadmap/login.ts';
import { RoadmapLeftovers } from './roadmap/leftovers.ts';
import { discardSetAsideLeftovers } from './roadmap/discardLeftovers.ts';
import { RoadmapStore } from './roadmap/store.ts';
import { RoadmapClassificationService } from './roadmap/classification.ts';
import { RoadmapMaintenance } from './roadmap/maintenance.ts';
import { RoadmapAgentBroker } from './roadmap/agentMcp.ts';
import { CatalogAgentBroker } from './catalog/agentMcp.ts';
import { LaunchService } from './launch/service.ts';
import { createAndroidDevices, type AndroidDevices } from './launch/androidDevice.ts';
import { createInstalledPrograms, showProgram } from './launch/installedPrograms.ts';
import { macProgramDialog } from './nativeFolder.ts';
import { createNativeApps } from './launch/nativeApp.ts';
import { followReviewLimits } from './learning/knownLimits.ts';
import { LearningShare, learningUrlFor, type LearningFetch } from './learning/share.ts';
import type { MacNotifier } from './macNotifier.ts';
import { backupFileName, MaintenanceService } from './maintenance.ts';
import { McpService } from './mcp.ts';
import { McpInstallService, type CliRunner } from './mcpInstall.ts';
import { readmeFill, type ReadmeFill } from './mcpReadme.ts';
import { searchRegistry, type FetchLike as McpFetch, type RegistrySearch } from './mcpRegistry.ts';
import { McpToolLoader } from './mcpToolLoad.ts';
import { McpToolPolicies, type CliRunnerStream } from './mcpTools.ts';
import { DiskWatch } from './diskWatch.ts';
import { SignInWatch } from './signInWatch.ts';
import { askCli, enginesNamed, familyTitle, ModelSuccessorService } from './modelSuccessors.ts';
import { NoticeService } from './notices.ts';
import { GoLiveService } from './golive/service.ts';
import { ProviderMonitor, PROVIDERS } from './providerMonitor.ts';
import { QuotaPoller } from './quotaPoller.ts';
import { fetchReleases, releasesUrlFor, UpdateService, updateUrlFor, type UpdateFetch } from './updates.ts';
import { gateBackend } from './licence/gate.ts';
import type { TrustedKey } from './licence/key.ts';
import { LicenceAccount, type AccountFetch } from './licence/account.ts';
import { HostingClient, type HostingFetch } from './publish/hosting/client.ts';
import { HostingDevice } from './publish/hosting/identity.ts';
import { hostingKeyStore, type HostingKeyStore } from './publish/hosting/keyStore.ts';
import { HostingReleases, runnerUrl } from './publish/hosting/release.ts';
import { HostingService } from './publish/hosting/service.ts';
import { remoteKeyStore, type RemoteKeyStore } from './remote/keyStore.ts';
import { RemoteControlService, type RemoteAccountFetch } from './remote/service.ts';
import { PhoneAccess } from './remote/phone/access.ts';
import { describeDevice, loadDevice, takeHostDeviceEnv, type Device, type DeviceDescription } from './licence/device.ts';
import { LicenceService, licenceRequired, licenceUrls, type StatusFetch } from './licence/service.ts';
import { ProtectionService } from './licence/protection.ts';
import { TRUSTED_KEYS } from './licence/trusted.ts';
import { runtimeVersion, type RuntimeVersion } from './version.ts';
import { mkdir } from 'node:fs/promises';
import { providerLabel } from './workflow/steps.ts';
import { checkCli } from './cliUpdate/check.ts';
import { restorableLayout, restoreSnapshot, updatesOn } from './cliUpdate/layout.ts';
import { latestVersion } from './cliUpdate/latest.ts';
import { CliUpdateService, type CliUpdateDeps, type CliUpdateStatus } from './cliUpdate/service.ts';
import { SettingsStore } from './settings.ts';
import { SystemLoadMonitor, type LoadSampler } from './systemLoad.ts';
import { resolveTestCommand } from './testCommand.ts';
import { KeyedMutex } from './locks.ts';
import { Orchestrator } from './orchestrator.ts';
import { answers, PreviewService, type Capturer } from './preview.ts';
import { TryoutService, type CheckRunners } from './tryout.ts';
import type { AdapterRegistry } from './publish/adapters/contract.ts';
import { PublishService } from './publish/service.ts';
import type { PublishTools } from './publish/tools.ts';
import type { DomainChecks } from './publish/service/domains.ts';
import { assertAllowedLocation } from './paths.ts';
import { ProjectRegistry } from './projects.ts';
import { ProjectLeadService } from './projectLead.ts';
import { ProjectRunService } from './projectRun.ts';
import { ProviderHealthService } from './providerHealth.ts';
import { defaultSecretKeys, type KeySource, SecretCipher } from './secretCipher.ts';
import { SecretStore } from './secrets.ts';
import { SecurityService, type SecurityFetch } from './security.ts';
import { SentryService, type FetchLike } from './sentry.ts';
import { ErrorTrackingService } from './errorTracking.ts';
import { ProjectStatusService } from './projectStatus/service.ts';
import { SetupService, type SetupOverrides } from './setup.ts';
import { resolveRecipe } from './launch/recipe.ts';
import { projectEnvironment, testDatabaseAccess } from './launch/programs.ts';
import { HostSource, hostDirs } from './environment/hostSource.ts';
import { agentToolPath, environmentFolders, folderOwner } from './environment/agentPath.ts';
import { jobView } from './environment/agentTools.ts';
import { followOwners } from './environment/lifecycle.ts';
import { LaunchTries, snapshotWorktree, tryView } from './launch/agentTry.ts';
import { EnvironmentManager } from './environment/manager.ts';
import { EnvironmentServices, externalRedisHost } from './environment/services.ts';
import { nixForPlatform } from './environment/nixForPlatform.ts';
import { NixSource } from './environment/nixSource.ts';
import { EnvironmentService } from './environment/service.ts';
import { EnvironmentStore } from './environment/store.ts';
import { ensureLocalBinOnPath } from './setupInstall.ts';
import { ensureToolDirsOnPath, missingPrograms, onPath, ToolInstalls, type ToolInstallsDeps } from './launch/tools.ts';
import { SkillRegistry } from './skills.ts';
import { WorkItemStore } from './workItems.ts';
import { WorkflowStore } from './workflow/store.ts';
import { WorktreeManager } from './worktrees.ts';

export interface Runtime {
  power: RuntimePower;
  dynamicWorkflow: DynamicWorkflowService;
  dynamicConfig: DynamicConfigBroker;
  phaseResult: PhaseResultBroker;
  expert: ExpertAgentBroker;
  catalog: CatalogService;
  presence: AppPresence;
  repositoryProjects: RepositoryProjects;
  repositoryRecommendations: RepositoryRecommendations;
  projectIntake: ProjectIntake;
  repositoryDirectory: RepositoryDirectory;
  catalogAgent: CatalogAgentBroker;
  hostMcp: HostMcpBroker;
  config: RuntimeConfig;
  db: Db;
  events: EventStore;
  projects: ProjectRegistry;
  projectLead: ProjectLeadService;
  projectRun: ProjectRunService;
  agents: AgentRegistry;
  workItems: WorkItemStore;
  /** The stored workflows and the model levels (built-ins are seeded when the runtime starts). */
  workflows: WorkflowStore;
  /** Files attached in the Agent Hub and to work items (swept by the server, not by commands). */
  attachments: AttachmentStore;
  /** Agent pictures uploaded in the agent editor, served at /avatars/. */
  avatars: AvatarStore;
  /** Screenshots of the dev server a run takes after its tests. */
  previews: PreviewService;
  worktrees: WorktreeManager;
  knowledge: KnowledgeStore;
  moodboard: MoodboardStore;
  moodboardAi: MoodboardAi;
  /** The project's plan as a tree (roadmap/store.ts). */
  roadmap: RoadmapStore;
  roadmapClassification: RoadmapClassificationService;
  roadmapMaintenance: RoadmapMaintenance;
  roadmapAgent: RoadmapAgentBroker;
  /** Unmerged branches and uncommitted changes of a project's repository, with their owners (roadmap/leftovers.ts). */
  roadmapLeftovers: RoadmapLeftovers;
  /** The Roadmap's AI passes: composing a plan, elaborating a part (roadmap/ai.ts). */
  roadmapAi: RoadmapAi;
  /** What proves the Roadmap's criteria: checks and verifications (roadmap/evidence.ts). */
  roadmapEvidence: RoadmapEvidence;
  /** Roadmap checks on the default branch: after a merge, and "Ellenőrizzük most" (roadmap/verifier.ts). */
  roadmapVerifier: RoadmapVerifier;
  skills: SkillRegistry;
  secrets: SecretStore;
  settings: SettingsStore;
  monitor: ProviderMonitor;
  /** CPU and memory of this machine; sampling is started by the server. */
  load: SystemLoadMonitor;
  /** Asks Codex and Antigravity for their usage limits (started by the server, not by commands). */
  quota: QuotaPoller;
  /** Newer Orqestria versions on orqestria.com (updates.ts). */
  updates: UpdateService;
  /** Keeps the agent CLIs current and checked (cliUpdate/service.ts); runs only with the real CLIs. */
  cliUpdates: CliUpdateService;
  /** Hourly disk sweep and low-space notice (diskWatch.ts); runs only with the real CLIs. */
  diskWatch: DiskWatch;
  /** GET /api/cli-updates: the switch, whether this runtime is one that updates (the installed app), and each CLI. */
  cliUpdatesState(): { enabled: boolean; mayUpdate: boolean; clis: CliUpdateStatus[] };
  /** The structural run record sent to orqestria.com when a run ends, while the person has it on (learning/share.ts). */
  learning: LearningShare;
  /** Whether this Orqestria may start agents: the licence key and its state (licence/service.ts). */
  licence: LicenceService;
  /** The account server: activating codes, moving licences, the offer (licence/account.ts). */
  licenceAccount: LicenceAccount;
  /** Licence-protection incidents: integrity, licence anomalies, canary (licence/protection.ts). */
  protection: ProtectionService;
  maintenance: MaintenanceService;
  sentry: SentryService;
  errorTracking: ErrorTrackingService;
  projectStatus: ProjectStatusService;
  security: SecurityService;
  orchestrator: Orchestrator;
  conversation: ConversationService;
  /** A person's message in a task's thread gets an answer there at once (taskReply.ts). */
  taskReplies: TaskReplyService;
  chat: ChatService;
  /** Cortex on Telegram: tasks in, Hub news out (Settings › Telegram). */
  telegram: TelegramService;
  /** End-to-end encrypted Remote Control over orqestria.com (Settings › Remote Control). */
  remote: RemoteControlService;
  /** Phone access on the computer's own hostname (remote/phone). */
  phone: PhoneAccess;
  /** The ideas prepared for each agent's start screen and the project overview (the 30-minute tick is started by the server). */
  hubSuggestions: HubSuggestionService;
  /** The project lead's periodic review of the whole project, and its grades of the team's ideas. */
  projectReview: ProjectReviewService;
  integration: IntegrationService;
  standaloneCompletion: StandaloneCompletionService;
  /** The Git page: commit graph, uncommitted changes, commit details and diffs of a project. */
  git: GitViewService;
  gitHosting: GitHosting;
  gitConnections: GitConnections;
  /** The built-in Context7 server: its switch, the CLIs it is on for and its optional API key. */
  context7: Context7Service;
  dbhub: DBHubService;
  /** The built-in Images: its switch, and whether Codex can make pictures through the person's ChatGPT plan. */
  images: ImageService;
  documents: DocumentService;
  media: MediaService;
  mediaAccess: MediaAccess;
  /** The agents' visible browser: its tools in each run, the person's waits and stored site passwords. */
  browser: BrowserService;
  projectKeys: ProjectKeys;
  /** The MCP servers each CLI lists per project (Integrations). */
  mcp: McpService;
  /** Installs MCP servers through each CLI and removes the ones Orqestria installed. */
  mcpInstall: McpInstallService;
  /** Each MCP server's listed tools and the tool policy runs follow. */
  mcpTools: McpToolPolicies;
  /** The Tools dialog per project: a server's policy row, "Load tools" from the CLI's own definition, and saving the policy. */
  mcpToolLoader: McpToolLoader;
  /** Filling the add-MCP-server form: from the official registry, or from a GitHub README read by a CLI run in `cwd`. */
  mcpFill: { registry(query: string): Promise<RegistrySearch>; readme(input: string, cwd: string): Promise<ReadmeFill> };
  /** Board settings guardrails per project, and the auto-archive of done work (started by the server). */
  boardSettings: BoardSettingsService;
  scheduledTasks: ScheduledTaskService;
  scheduledTaskAgent: ScheduledTaskAgentBroker;
  /** A Hub reply's view of the project's work, and its board actions on the person's request (started by the server). */
  workStatusAgent: WorkStatusAgentBroker;
  applicationAgent: ApplicationAgentBroker;
  /** "Open project": runs a finished task's branch or the project's checkout (recovered by the server). */
  launch: LaunchService;
  /** The environments' managed services (Valkey); the server stops what a crashed runtime left running. */
  environmentServices: EnvironmentServices;
  /** The server's upkeep of environments: collects now, and lets a task's environment go with the task. */
  keepEnvironmentsTidy(): void;
  /** Publish: the wizard, plans, runs, the provider CLIs and domains (runs left unfinished are recovered, and the domain check loop started, by the server). */
  publish: PublishService;
  /** Orqestria servers: this computer's confirmed key, the licence's VPS places and a project's VPS (publish/hosting/service.ts). */
  hosting: HostingService;
  /** A release to an Orqestria server: prepared, approved and handed to the shared runner (publish/hosting/release.ts). */
  hostingReleases: HostingReleases;
  /** Merged work going live by the project's rules (golive/service.ts); main.ts starts it. */
  goLive: GoLiveService;
  backend: ExecutionBackend;
  providers: ProviderHealthService;
  /** Which of an agent's engines can run now: the probe results and the provider monitor's holds. */
  engines: EngineGate;
  /** Tells the person when an agent waits for a quota and when it continues: in the app, and on a Mac in the Notification Center. */
  notices: NoticeService;
  setup: SetupService;
  /** Installs the missing programs "Open project" names, outside the agent sandbox (launch/tools.ts). */
  tools: ToolInstalls;
  /** The person shows where a program installed as an app is (launch/installedPrograms.ts); null when they cancel. */
  showProgram(name: string, path?: string): Promise<string | null>;
  /** Opens a System Settings pane (folderAccess.ts); tests replace it. */
  openSystemSettings(url: string): Promise<void>;
  /** Opens a folder in Finder, File Explorer or the desktop file manager (folderAccess.ts); tests replace it. */
  openFolder(path: string): Promise<void>;
  close(): void;
}

export interface RuntimeDeps {
  providers?: ProviderHealthService;
  /** Virtual phones (launch/androidDevice.ts); tests pass their own. */
  androidDevices?: AndroidDevices;
  /** Where the key of encrypted secrets comes from (secretCipher.ts); tests pass a key file so the Keychain stays untouched. */
  secretKeys?: KeySource[];
  /** The development environment (environment/); on a Mac Nix by default. Tests pass their own. */
  environment?: EnvironmentService;
  /** Preparing a project's declared tools (environment/manager.ts); null leaves them unprepared (tests). */
  environments?: (Pick<EnvironmentManager, 'resolve' | 'prepare'> & Partial<Pick<EnvironmentManager, 'start' | 'job' | 'binForCwd' | 'binOf'>>) | null;
  /** Tests: how Roadmap checks start the app, run, and find the project's packages (roadmap/verifier.ts). */
  roadmapChecks?: { launch?: () => CheckLaunch | null; runners?: CheckRunners; prepareTests?: (repoPath: string, cwd: string) => Promise<void>; loginRun?: typeof runProcess };
  /** Defaults to ORQESTRIA_BACKEND: "cli" (real agent CLIs, default) or "scripted" (no model calls). */
  backend?: ExecutionBackend;
  maxConcurrency?: number;
  testTimeoutMs?: number;
  /** Whether the machine is busy (tests replace it); by default the load monitor's reading. */
  machineBusy?: () => boolean;
  /** How long a provider is held after a rate-limit error that reported no reset time. */
  cooldownMs?: number;
  /** Reads CPU and memory (tests replace it). */
  loadSampler?: LoadSampler;
  /** Clock for the provider monitor (tests). */
  now?: () => number;
  /** Home directory whose CLI skill folders are scanned (tests point it at a fixture). */
  skillHomeDir?: string;
  /** The shipped skills and templates; defaults to packages/server/skills, null for none. */
  builtinSkillDir?: string | null;
  /** HTTP client for the Sentry API (tests replace it). */
  sentryFetch?: FetchLike;
  /** The Telegram Bot API (tests answer it themselves). */
  telegramFetch?: TelegramFetch;
  /** HTTP client for Security Intelligence feeds (tests replace it). */
  securityFetch?: SecurityFetch;
  /** The update check's fetch; tests answer it themselves. */
  updateFetch?: UpdateFetch;
  /**
   * The CLI updater's outside world (tests replace it, so none probes, looks up or updates a real CLI); `source`
   * stands in for this runtime's version source, which decides with the shell whether it is the installed app.
   */
  cliUpdates?: Partial<Pick<CliUpdateDeps, 'providers' | 'probe' | 'layout' | 'restore' | 'latest' | 'check' | 'run'>> & { source?: RuntimeVersion['source']; platform?: NodeJS.Platform };
  /** Where the run records go and their fetch; tests answer it themselves (a checkout sends nowhere by itself). */
  learning?: { url?: string | null; fetch?: LearningFetch };
  repositoryFetch?: typeof fetch;
  /** The licence status file's fetch; tests answer it themselves. */
  licenceFetch?: StatusFetch;
  /** The account server's fetch; tests answer it themselves. */
  accountFetch?: AccountFetch;
  /** The hosting API's fetch and device key store, for tests (publish/hosting/client.ts, keyStore.ts). */
  hostingFetch?: HostingFetch;
  hostingKeyStore?: HostingKeyStore;
  /** Remote Control's account fetch, key store, account URL, and poll interval, for tests (remote/service.ts). */
  remoteFetch?: RemoteAccountFetch;
  remoteKeyStore?: RemoteKeyStore;
  remoteAccountUrl?: string;
  remotePollMs?: number;
  /** Descriptive device probes at the send boundary; fixtures provide synthetic reports. */
  licenceDeviceDescription?: (device: Device) => DeviceDescription;
  /** Whether a key is asked for and whose keys count; defaults to the release's own rule and issuers (tests set them). */
  licence?: { required: boolean; trusted: TrustedKey[] };
  /** Takes the preview screenshots; the default drives the installed Chrome (tests replace it). */
  previewCapture?: Capturer;
  /** Lists a CLI's MCP servers (tests replace it, so none starts a real CLI). */
  mcpList?: typeof listMcp;
  /** Whose CLI config files the MCP servers are read from; defaults to the user's home (tests point it at a fixture). */
  mcpHome?: string;
  /** Runs a CLI's `mcp add`, `mcp remove` and `codex mcp get` (tests replace it, so none starts a real CLI). */
  mcpRun?: CliRunner;
  /** Runs Claude Code to list the tools of a server that wants a sign-in (tests replace it). */
  mcpRunStream?: CliRunnerStream;
  /** Makes the pictures of the built-in Images; defaults to isolated `codex exec` jobs (tests replace it, so none starts Codex). */
  imageEngine?: ImageEngine;
  mediaFetch?: typeof fetch;
  /** The agents' browser; defaults to the installed Chrome, and to none in tests (they pass a fake) and inside WSL. */
  browserDriver?: BrowserDriver;
  /** How long an agent's browser wait lasts; 30 minutes unless a test makes it short. */
  browserWaitLimitMs?: number;
  /**
   * Whether this Orqestria takes over an image bridge another one added to agy (images/agy.ts); defaults to
   * unaskedSyncAllowed: the default data folder, agents on the real CLIs (tests set it).
   */
  imagesAgyPrimary?: boolean;
  /** HTTP client for the MCP registry and GitHub READMEs (tests replace it, so none reaches the network). */
  mcpFetch?: McpFetch;
  /** The setup assistant's process and OS calls (tests replace them). */
  setup?: SetupOverrides;
  /** The missing-programs installer's runner and checks (tests replace them). */
  tools?: Partial<ToolInstallsDeps>;
  /** Publish's CLI runner (tests pass one on the fake CLI, so no test runs the real vercel). */
  publishTools?: PublishTools;
  /** Publish's hosts (tests pass FakeAdapter). */
  publishAdapters?: AdapterRegistry;
  publishSshTransport?: SshTransport;
  publishFileTransport?: import('./publish/fileHosting/types.ts').FileTransport;
  publishFileFetch?: typeof fetch;
  publishDoApi?: import('./publish/digitalOcean/types.ts').DoApi;
  publishDoImages?: import('./publish/digitalOcean/types.ts').DoImageBuilder;
  publishDoOAuth?: import('./publish/digitalOcean/types.ts').DoOAuthService;
  publishDoFetch?: typeof fetch;
  enableManagedSsh?: () => Promise<boolean>;
  /** How Publish looks domains up and checks them (tests pass their own, so none asks DNS, RDAP or a web server). */
  publishDomainChecks?: Partial<DomainChecks>;
  /** Publish's clock (tests). */
  publishNow?: () => Date;
  /** How long go-live waits after the last merge before it publishes (tests: short). */
  goLiveQuietMs?: number;
  /**
   * Makes the notifier of the macOS Notification Center in the data folder (main.ts, on a Mac). It is
   * asked only when agents run on the real CLIs; without it (tests, one-off commands) notices stay in the app.
   */
  macNotifier?: (home: string) => MacNotifier | null;
  /** Getting to know a project added with its own code (projectDiscovery.ts); test helpers switch it off unless a test is about it. */
  discovery?: boolean;
  /** Opens a System Settings pane with `open` (tests pass their own, so none opens System Settings). */
  openSystemSettings?: (url: string) => Promise<void>;
  /** Opens a folder in the OS file manager (tests pass their own, so none opens Finder or Explorer). */
  openFolder?: (path: string) => Promise<void>;
  /** The platform the orchestrator's run guard acts on (runGuard.ts); defaults to the running one. */
  guardPlatform?: NodeJS.Platform;
  /** When the OS says a process started, for crash recovery; defaults to the real lookup (tests replace it: on Windows it starts PowerShell). */
  processStartTime?: (pid: number) => Date | null;
}

/** A test command is an argv: a non-empty list of non-empty strings. */
const isCommand = (value: unknown): boolean => Array.isArray(value) && value.length > 0 && value.every((part) => typeof part === 'string' && part !== '');

/** Error classes of the tiny call that say nothing about the CLI itself: the licence, a quota, a provider outage. */
const NO_VERDICT: ReadonlySet<string> = new Set(['licence', 'rate_limited', 'quota_exhausted', 'provider_unavailable']);

export function createRuntime(overrides: Partial<RuntimeConfig> = {}, deps: RuntimeDeps = {}): Runtime {
  // CLIs installed by the setup assistant land in ~/.local/bin; find them without a restart.
  ensureLocalBinOnPath();
  // So do the programs "Open project" installs (launch/tools.ts).
  ensureToolDirsOnPath();
  const config = resolveConfig(process.env, overrides);
  assertAllowedLocation(config.home, config.forbiddenRoots, m.srv_core_location_data_directory());
  assertAllowedLocation(config.worktreeRoot, config.forbiddenRoots, m.srv_core_location_worktree_root());
  mkdirSync(config.home, { recursive: true, mode: 0o700 });
  // Windows has no /dev/null folder: every git call names the empty hooks folder of the data folder there.
  useHooksFolderOf(config.home);
  // Installs kept per project and lock file, cloned into later task copies (testPackages.ts).
  usePackageStore(join(config.home, 'package-store'));
  useLocalPackages(join(config.home, 'package-store', 'local'));
  // The folders an agent run is denied exist from the start, so a run that began before a value was saved, a sign-in made or a backup taken is denied them too (Ruling 105).
  for (const name of DENIED_FOLDERS) mkdirSync(join(config.home, name), { recursive: true, mode: 0o700 });
  // A new version is about to change the person's existing data: a copy first, listed and pruned
  // with the daily backups, so a bad release can be rolled back by hand (Mac app design, "Installing").
  const db = openDatabase(config.dbPath, {
    beforeMigrate: (target, pending) => {
      const dir = join(config.home, BACKUPS_FOLDER);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = join(dir, backupFileName(new Date()));
      // VACUUM INTO takes a literal; the path is built from the data folder, never from input.
      target.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
      chmodSync(file, 0o600);
      console.log(`backed up the database before ${pending.length} migration(s)`);
    },
  });
  const events = new EventStore(db);
  const projects = new ProjectRegistry(db, events, config);
  // Before the work items, which read it. Its context is only read on a check or a save, so it can
  // refer to the registries built below.
  const workflows = new WorkflowStore({
    db,
    events,
    context: () => {
      const active = projects.list();
      return {
        agents: agents.list().map((agent) => ({ id: agent.id, name: agent.name, provider: agent.provider, active: agent.active })),
        // Read on every edit in the builder and inside a save's transaction: not the whole catalog.
        skills: skills.usableGlobal(),
        // A model the CLI takes: one of its full names, or a family it resolves to the newest version (Claude Code's aliases among them, which the seeded levels use).
        knownModels: Object.fromEntries(Object.entries(adapters).map(([id, adapter]) => [id, [...adapter.knownModels, ...familiesOf(adapter.id, adapter.knownModels)]])),
        // Tests that run: the project's own command, or one its main checkout's files give (testCommand.ts).
        projectsWithoutTests: active.filter((project) => resolveTestCommand(project.settings, project.repoPath).kind !== 'command').map((project) => project.name),
        projectsWithoutAffected: active.filter((project) => !isCommand(project.settings.testCommandAffected)).map((project) => project.name),
      };
    },
  });
  workflows.ensureBuiltIns();
  const workItems = new WorkItemStore(db, events, workflows);
  const agents = new AgentRegistry(db, events);
  const projectLead = new ProjectLeadService({ db, events, projects, agents });
  const dynamicWorkflow = new DynamicWorkflowService({db,events,projects});
  const dynamicConfig = new DynamicConfigBroker({db,settings:dynamicWorkflow,projectLead,boardSettings:()=>boardSettings});
  const phaseResult = new PhaseResultBroker({ db });
  const attachments = new AttachmentStore({ db, events, projects, root: join(config.home, 'attachments') });
  const avatars = new AvatarStore(join(config.home, 'avatars'));
  const locks = new KeyedMutex();
  const worktrees = new WorktreeManager({ db, events, config, projects, workItems, locks });
  const knowledge = new KnowledgeStore(db, events);
  const expert = new ExpertAgentBroker({db,knowledge,executeExpert: input => orchestrator.executeExpert(input)});
  const moodboard = new MoodboardStore({ db, events, knowledge, attachments, root: join(config.home, 'design') });
  const roadmap = new RoadmapStore(db, events);
  const roadmapLeftovers = new RoadmapLeftovers({ db, projects, roadmap });
  const roadmapEvidence = new RoadmapEvidence(db, events, roadmap);
  const projectRun = new ProjectRunService({ db, events, projects, projectLead, roadmap, roadmapEvidence });
  const roadmapClassification = new RoadmapClassificationService(db, events, roadmap);
  workItems.setRoadmapClassifier((item, decision, actor) => {
    if (decision) roadmapClassification.classifyWorkItem(item.id, decision, actor);
    else if (item.parentId) roadmapClassification.inherit(item.id, item.parentId, actor);
  });
  const lateVerifier: { verifier: RoadmapVerifier | null } = { verifier: null };
  let roadmapRecovery: Promise<void> = Promise.resolve();
  const roadmapMaintenance = new RoadmapMaintenance({ db, events, roadmap, projects,
    invalidate: (projectId, itemIds) => lateVerifier.verifier?.invalidateParts(projectId, itemIds),
  });
  const repositoryDirectory = new RepositoryDirectory(deps.repositoryFetch ? { fetch: deps.repositoryFetch } : {});
  // The environment manager is made further down; a run asks it for its folder's tools when it starts.
  let toolsFor: ((cwd: string) => string | null) | null = null;
  let servicesFor: CliExecutionBackendServices | null = null;
  let environmentsLate: RuntimeDeps['environments'] = null;
  const roadmapAgent = new RoadmapAgentBroker({ db, roadmap, moodboard, referencePicture: async (url) => (backend.name === 'cli' ? referencePicture(url) : undefined), knowledge,
    onReference: ({ projectId, workItemId, agentId }, { id, title, sourceUrl, attachmentId }) => events.append({ projectId, type: 'design.reference_found', payload: { workItemId, agentId, referenceId: id, title, sourceUrl, attachmentId }, actor: `agent:${agentId}` }),
    classification: roadmapClassification, maintenance: roadmapMaintenance,
    scheduleFollowup: (context, input) => orchestrator.scheduleFollowup(context, input),
    environment: {
      // The needs come from the task folder's own recipe; the agent passes nothing but the call.
      prepare: (context, cwd) => {
        // Only the folder's own file: the project's settings are not this task's declaration.
        const needs = resolveRecipe({ dir: cwd, settings: {}, defaultBranchFile: null, detect: () => null })?.recipe.environment;
        if (!needs) return { state: 'none', reason: 'No "environment" section in .orqestria/launch.json in your folder.' }; // i18n-ignore: model input
        if (!environmentsLate?.start) throw new DomainError('conflict', m.srv_setup_environment_not_now());
        return jobView(environmentsLate.start(`task:${context.workItemId}`, needs, cwd));
      },
      status: (context, jobId) => {
        const job = environmentsLate?.job?.(jobId);
        if (!job || job.owner !== `task:${context.workItemId}`) throw new DomainError('not_found', m.srv_core_no_such_route());
        return jobView(job);
      },
    },
    // The agent's own try of Open project; the launch service is made further down.
    launchTry: {
      start: (context) => tryView(launchTries().start(context.projectId, context.workItemId, context.runId)),
      status: async (context, tryId) => {
        const found = await launchTries().settled(tryId);
        if (!found || found.workItemId !== context.workItemId) throw new DomainError('not_found', m.srv_core_no_such_route());
        return tryView(found);
      },
    },
  });
  let launchTriesLate: LaunchTries | null = null;
  let chatLate: ChatService | null = null;
  const launchTries = (): LaunchTries => {
    if (!launchTriesLate) throw new DomainError('conflict', m.srv_launch_shutting_down());
    return launchTriesLate;
  };
  const skills = new SkillRegistry({ db, events, projects, ...(deps.skillHomeDir ? { homeDir: deps.skillHomeDir } : {}), ...(deps.builtinSkillDir !== undefined ? { builtinDir: deps.builtinSkillDir } : {}) });
  const catalog = new CatalogService({config, db, skills, agents, projects, workflows, avatars, events, projectLead});
  const catalogAgent = new CatalogAgentBroker({ db, catalog, agents, skills, projects, events, projectLead, directory: repositoryDirectory });
  const secrets = new SecretStore(join(config.home, 'secrets'));
  const projectKeys = new ProjectKeys({ db, store: secrets });
  const licenceRequiredHere = deps.licence?.required ?? licenceRequired(runtimeVersion(), process.env);
  const licenceAt = licenceUrls(runtimeVersion().source, process.env, licenceRequiredHere);
  const hostDeviceProbe = takeHostDeviceEnv(process.env);
  const presence = new AppPresence(projects, () => hostDeviceProbe.computerName());
  const releasesUrl = releasesUrlFor(process.env, deps.setup?.shell ?? null);
  // This Mac (or Windows host), looked up once and only when a licence tied to a machine needs it.
  let thisMac: Device | null = null;
  const device = () => (thisMac ??= loadDevice(join(config.home, 'secrets'), hostDeviceProbe));
  const licenceAccount = new LicenceAccount({
    base: licenceAt.account,
    device,
    describeDevice: deps.licenceDeviceDescription ?? ((d) => describeDevice(d, hostDeviceProbe)),
    appVersion: runtimeVersion().version,
    offerFile: join(config.home, 'licence-offer.json'),
    ...(deps.accountFetch ? { fetch: deps.accountFetch } : {}),
  });
  const licence = new LicenceService({
    secretsDir: join(config.home, 'secrets'),
    required: licenceRequiredHere,
    trusted: deps.licence?.trusted ?? TRUSTED_KEYS,
    // A perpetual licence covers the builds up to its support date; this Mac is the one it was activated on.
    buildDate: runtimeVersion().date,
    device,
    statusUrl: licenceAt.status,
    refresh: (text) => licenceAccount.refresh(text),
    // A licence past its support links the newest release it covers (scripts/publish.ts keeps one a month).
    releases: () => fetchReleases(releasesUrl),
    ...(deps.licenceFetch ? { fetch: deps.licenceFetch } : {}),
  });
  const hostingDevice = new HostingDevice({ file: join(config.home, 'hosting-device.json'), store: deps.hostingKeyStore ?? hostingKeyStore(config.home, join(config.home, 'secrets')) });
  const hostingClient = new HostingClient({ base: licenceAt.account, device: hostingDevice, ...(deps.hostingFetch ? { fetch: deps.hostingFetch } : {}) });
  const hostingReleases = new HostingReleases({
    client: hostingClient,
    licenceId: () => licence.serialNumber(),
    projects: { get: (id) => projects.get(id), list: () => projects.list() },
    store: join(config.home, 'hosting', 'releases'),
    runnerBase: runnerUrl(runtimeVersion().source, process.env),
    ...(deps.hostingFetch ? { fetch: deps.hostingFetch } : {}),
  });
  const hosting = new HostingService({
    device: hostingDevice,
    client: hostingClient,
    licenceId: () => licence.serialNumber(),
    licenceText: () => licence.licenceText(),
    deviceName: () => hostDeviceProbe.computerName(),
    projects: { get: (id) => projects.get(id), list: () => projects.list() },
  });
  const settings = new SettingsStore(db, events);
  const remote = new RemoteControlService({
    file: join(config.home, 'remote-control.json'),
    store: deps.remoteKeyStore ?? remoteKeyStore(config.home, join(config.home, 'secrets')),
    settings,
    events,
    licence,
    accountUrl: deps.remoteAccountUrl ?? licenceAt.account ?? 'https://orqestria.com',
    defaultDeviceName: () => hostDeviceProbe.computerName(),
    ...(deps.remoteFetch ? { fetch: deps.remoteFetch } : {}),
    ...(deps.remotePollMs !== undefined ? { pollMs: deps.remotePollMs } : {}),
  });
  const power = new RuntimePower(() => settings.get('runtime.enabled'), enabled => {
    settings.update({ 'runtime.enabled': enabled }, 'user');
    events.append({ projectId: null, type: 'runtime.power_changed', payload: { enabled }, actor: 'user' });
  });
  const enabled = () => power.state().enabled;
  const load = new SystemLoadMonitor({ settings, ...(deps.loadSampler ? { sampler: deps.loadSampler } : {}) });
  const monitor = new ProviderMonitor({ db, events, settings, load, ...(deps.now ? { now: deps.now } : {}), ...(deps.cooldownMs ? { cooldownMs: deps.cooldownMs } : {}) });
  const providerProbes = new ProviderProbeRunner({ home: config.home, tokenPath: config.tokenPath, dbPath: config.dbPath,
    originalHome: deps.mcpHome ?? homedir(), runtimePort: () => config.port }, { run: (binary, args, options) => power.run(options.signal, signal => runProcess(binary, args, { ...options, signal })),
    // Listings, quota checks, image jobs and MCP setup wait while their CLI is held for its update.
    // The wait belongs to the power switch: turning the runtime off lets it go as a cancel.
    use: (provider, signal) => power.run(signal, (owned) => monitor.use(provider, owned)) });
  const previews = new PreviewService({ db, attachments, settings, dataDir: config.home, programs: providerProbes, ...(deps.previewCapture ? { capture: deps.previewCapture } : {}) });
  const mcpList: typeof listMcp = deps.mcpList ?? ((adapter, cwd, options) => listMcp(adapter, cwd, { ...options, run: providerProbes.forProvider(adapter.id) }));
  const mcpRun = deps.mcpRun ?? providerProbes.cli;
  const mcpRunStream = deps.mcpRunStream ?? providerProbes.forProvider('claude-code');
  const quota = new QuotaPoller({ monitor, agents, cwd: config.home, models: async (provider) => (await providers.models(provider)).models,
    probe: (provider, models) => probeQuota(provider, { cwd: config.home, models, run: providerProbes.forProvider(provider) }) });
  const updates = new UpdateService({
    current: runtimeVersion(),
    url: updateUrlFor(runtimeVersion(), process.env, deps.setup?.shell ?? null),
    // A perpetual licence's updates end on a day: a version after it is offered with renewal (perpetual licence design).
    coverage: () => ({ supportUntil: licenceRequiredHere ? licence.state().supportUntil : null, renewUrl: licenceAccount.cachedOffer()?.renewUrl ?? 'https://orqestria.com/price' }),
    ...(deps.updateFetch ? { fetch: deps.updateFetch } : {}),
  });
  // Follows the run ends from the start: the record is read from the database after the run's own transaction committed.
  const learning = new LearningShare({ db, events, settings,
    url: deps.learning?.url !== undefined ? deps.learning.url : learningUrlFor(runtimeVersion(), process.env),
    ...(deps.learning?.fetch ? { fetch: deps.learning.fetch } : {}),
  });
  learning.start();
  // Licence-protection incidents: a broken signature, a withdrawn or other-Mac licence, a canary
  // (licence/protection.ts). Logged locally and reported over the account channel, which alerts the admin.
  const protection = new ProtectionService({
    dir: join(config.home, 'secrets'),
    version: runtimeVersion(),
    runtimeDir: import.meta.dirname,
    send: (report) => report.licence || licenceRequiredHere ? licenceAccount.incident(report) : Promise.resolve(false),
    licenceText: () => licence.licenceText(),
    describe: () => {
      const d = device();
      const description = describeDevice(d, hostDeviceProbe);
      const os = [description.deviceMetadata?.osName, description.deviceMetadata?.osVersion].filter(Boolean).join(' ');
      return { id: d.id, name: description.name, os, appVersion: runtimeVersion().version };
    },
    notice: () => m.srv_core_security_notice(),
  });
  licence.onChange((state) => protection.onLicenceState(state));
  if (licenceRequiredHere || runtimeVersion().source === 'release') protection.start();
  const maintenance = new MaintenanceService({ db, events, config, settings });
  // Owner-only modes as soon as the database exists, for the server and for one-off commands alike.
  maintenance.secureFiles();
  // Without a valid licence key no agent execution starts, whatever asks for one (licence/gate.ts).
  const execution = meterSessionUsage(db, deps.backend ?? defaultBackend(config, (cwd) => toolsFor?.(cwd) ?? null, async (cwd) => (servicesFor ? servicesFor(cwd) : null)));
  const gated = power.backend(gateBackend(monitor.backend(execution), licence));
  // A CLI held for its update keeps its last health entry: its program may be half replaced (ProviderHealthService).
  const providers = deps.providers ?? new ProviderHealthService({ cwd: config.home, paused: () => !power.state().enabled, held: (provider) => monitor.heldForUpdate(provider),
    probeFn: (adapter, cwd, options) => probe(adapter, cwd, { ...options, run: providerProbes.forProvider(adapter.id) }),
    listModelsFn: (adapter, cwd, options) => listModels(adapter, cwd, { ...options, run: providerProbes.forProvider(adapter.id) }),
  });
  const backend = withDefaultModelStandIn(gated, providers);
  const engines = new EngineGate({ providers, monitor });
  const available = (provider: ProviderId) => monitor.isAvailable(provider);
  // Picture jobs hold a person's references and pictures in folders of their own, and so do the runs that get the tool;
  // see defaultImageEngine for who sweeps them. Its setup in Antigravity needs the installs: built below, reached later.
  const imagesInAgy: NonNullable<ConstructorParameters<typeof ImageService>[0]['antigravity']> = {
    view: () => imagesAgy.view(),
    ready: () => imagesAgy.ready(),
    needsSync: () => imagesAgy.needsSync(),
    sync: (actor) => imagesAgy.sync(actor),
  };
  // One engine for the runtime, built now: its sweep of leftover job folders runs at the start, and it knows which folders are its live jobs'.
  const imageEngine = deps.imageEngine ?? defaultImageEngine(config.home, !deps.backend, providerProbes);
  const images = new ImageService({ db, events, settings, attachments, workItems, providers, engines, engine: { generate: job => power.run(job.signal, signal => imageEngine.generate({ ...job, signal })) }, runsDir: join(config.home, 'images', 'runs'), antigravity: imagesInAgy });
  if (!deps.backend) void images.sweep().catch(() => undefined);
  const notices = new NoticeService({ db, events, settings, mac: backend.name === 'cli' ? deps.macNotifier?.(config.home) ?? null : null });
  // What a stored review found the project's environment cannot do joins the project's known limits.
  const stopReviewLimits = followReviewLimits({ db, knowledge, events, notices, projectName: (id) => projects.get(id).name });
  // Free space for the work, watched before it runs out: leftovers removed, the person told when it stays short.
  const diskWatch = new DiskWatch({ home: config.home, worktreeRoot: config.worktreeRoot, db, events, worktrees, notices });
  const signInWatch = new SignInWatch({ health: () => providers.get(), notices });
  // A model family a CLI stopped offering runs on the one that took over (modelSuccessors.ts).
  if (backend.name === 'cli') {
    const successors = new ModelSuccessorService({
      stateFile: join(config.home, 'model-successors.json'),
      named: (provider) => enginesNamed(provider, agents.list(), workflows.modelLevels()),
      ask: askCli({ backend, monitor, cwd: join(config.home, 'model-successors') }),
      apply: (provider, known) => providers.setSuccessors(provider, known),
      notify: (provider, from, to) => notices.notify({ type: 'model_successor', from: familyTitle(from), to: familyTitle(to), subject: { kind: 'cli', projectId: null, provider, title: providerLabel(provider) } }),
    });
    providers.onModels((catalog) => void successors.observe(catalog));
  }
  // The agent CLIs, kept current and checked (cliUpdate/service.ts). Only the installed app, a release inside its desktop
  // shell, runs a vendor's update; any other runtime on the real CLIs still checks a version change it sees.
  const installedApp = (deps.cliUpdates?.source ?? runtimeVersion().source) === 'release' && (deps.setup?.shell ?? null) !== null;
  const cliHome = deps.setup?.home ?? homedir();
  const cliDir = join(config.home, 'cli-updates');
  const outside = deps.cliUpdates ?? {};
  const cliPlatform = outside.platform ?? process.platform;
  const cliLayout = outside.layout ?? ((provider: ProviderId, binary: string) => restorableLayout(provider, binary, { home: cliHome, keepDir: join(cliDir, 'keep'), platform: cliPlatform }));
  // The updater's own calls run under the hold it takes, so none of them waits on it: a probe runner without `use`,
  // and the execution backend without the monitor's wrapper. The power switch still owns them.
  const powered: typeof runProcess = (binary, args, options) => power.run(options.signal, (signal) => runProcess(binary, args, { ...options, signal }));
  const unheld = new ProviderProbeRunner({ home: config.home, tokenPath: config.tokenPath, dbPath: config.dbPath,
    originalHome: deps.mcpHome ?? homedir(), runtimePort: () => config.port }, { run: powered });
  const unheldProbe = (provider: ProviderId) => probe(adapters[provider], config.home, { run: unheld.forProvider(provider) });
  const checkBackend = power.backend(gateBackend(execution, licence));
  /** Counts the power switch's turns: a check it cut off is no verdict on the CLI. */
  let powerTurns = 0;
  const defaultCheck = async (provider: ProviderId, baseline: string[] | null) => {
    const scratchDir = join(cliDir, 'checks');
    await mkdir(scratchDir, { recursive: true, mode: 0o700 });
    return checkCli(provider, baseline, {
      probe: unheldProbe,
      contract: (id, binary) => contractSnapshot(id, { cwd: config.home, binary, run: powered }),
      model: (id) => cheapModelOf(adapters[id], config.home, { run: unheld.forProvider(id) }),
      backend: checkBackend,
      scratchDir,
    });
  };
  const cliUpdates = new CliUpdateService({
    providers: outside.providers ?? PROVIDERS,
    probe: outside.probe ?? unheldProbe,
    monitor,
    // Only a CLI and platform whose update was verified is updated; any other is checked and shown as not managed.
    layout: (provider, binary) => (updatesOn(provider, cliPlatform) ? cliLayout(provider, binary) : Promise.resolve(null)),
    restore: outside.restore ?? restoreSnapshot,
    latest: outside.latest ?? ((provider) => latestVersion(provider, { home: cliHome, platform: process.platform, arch: process.arch })),
    check: async (provider, baseline) => {
      // No verdict is thrown, not returned: the service keeps its state (an open update stays open, nothing is put
      // back or marked bad) and runs the step again on a later tick. A switch, licence, pause or quota is not the CLI.
      const noVerdict = (why: string) => new Error(`no verdict: ${why}`); // i18n-ignore: machine detail
      if (!licence.allowsAgents()) throw noVerdict('licence');
      const turn = powerTurns;
      const result = await (outside.check ?? defaultCheck)(provider, baseline);
      if (turn !== powerTurns || !power.state().enabled) throw noVerdict('the runtime was turned off during the check');
      if (!licence.allowsAgents()) throw noVerdict('licence');
      if (!monitor.isAvailable(provider)) throw noVerdict('the CLI is paused, held for its quota or degraded');
      if (result.failed === 'live' && result.error && NO_VERDICT.has(result.error)) throw noVerdict(result.error);
      return result;
    },
    // Fail-closed: whatever the service decides, a runtime that is not the installed app never runs a vendor's update.
    run: (binary, args, options) => (installedApp ? (outside.run ?? runProcess)(binary, args, options)
      : Promise.reject(new Error('only the installed app updates a CLI'))), // i18n-ignore: machine detail
    notify: (notice) => notices.notify({ type: 'cli', what: notice.what, version: notice.version, missing: notice.missing,
      subject: { kind: 'cli', projectId: null, provider: notice.provider, title: providerLabel(notice.provider) } }),
    stateFile: join(cliDir, 'state.json'),
    cwd: config.home,
    mayUpdate: () => installedApp && settings.get('cli.autoUpdate') && power.state().enabled && licence.allowsAgents(),
    // Its models are read again once the hold has ended: a listing under it would wait for itself.
    changed: (provider) => void monitor.use(provider).then((done) => { done(); return providers.probeOne(provider); }).catch(() => undefined),
  });
  // An update a crash or quit left open is finished before recovery can start work on that CLI (its first tick uses the
  // hold); only where the ticks run, and let go by stop() or within minutes when none comes.
  if (backend.name === 'cli' && power.state().enabled) cliUpdates.holdOpenUpdates();
  const dbhub = new DBHubService({ db, projects, secrets, events, home: config.home });
  // On Windows the runtime is in WSL and the app runs Chrome; it reaches it through the tunnel.
  const browserTunnel = new BrowserTunnel();
  const documents = new DocumentService({ db, events, settings, attachments, images, knowledge, root: join(config.home, 'documents'),
    previewAvailable: () => browserTunnel.connected(), previewEndpoint: () => browserTunnel.endpoint() });
  const windowsBrowser = () => new ChromeDriver({
    home: config.home,
    ...(process.env.ORQESTRIA_BROWSER_PROFILE_DIR ? { profileDir: process.env.ORQESTRIA_BROWSER_PROFILE_DIR } : {}),
    findChrome: () => (browserTunnel.connected() ? 'chrome on the Windows side' : null), // i18n-ignore: a marker, not shown
    launch: tunnelLaunch(browserTunnel),
  });
  // The try-out and the browser start the app through Open project, which is built after the orchestrator: they get it once it exists.
  const late: { launch: LaunchService | null } = { launch: null };
  const nativeApps = createNativeApps({ home: config.home });
  const androidDevices = deps.androidDevices ?? createAndroidDevices({ home: homedir() });
  const installedPrograms = createInstalledPrograms({ db, home: homedir() });
  const browser = new BrowserService({
    tunnel: browserTunnel,
    attachments,
    personLocale: () => notices.locale(),
    // A work item of an autonomous lead or an autonomous chat task: nobody is there to do a step for the agent.
    unattended: (ctx) => {
      if (ctx.owner.type !== 'work_item') return false;
      const lead = projectLead.get(ctx.projectId);
      return (lead?.configured === true && lead.policy.autonomy === 'autonomous') || chatLate?.tasks.forWorkItem(ctx.owner.workItemId)?.autonomy === 'autonomous';
    },
    driver: deps.browserDriver ?? (deps.backend ? noBrowser(config.home) : process.env.ORQESTRIA_SHELL === 'windows' ? windowsBrowser() : new ChromeDriver({ home: config.home })),
    waits: new BrowserWaits({ events, notices, ...(deps.browserWaitLimitMs ? { limitMs: deps.browserWaitLimitMs } : {}) }),
    events,
    // Site passwords and authenticator keys are encrypted at rest (secretCipher.ts); older plain ones stay readable.
    secrets: new BrowserSecrets({
      file: join(config.home, 'browser', 'passwords.json'),
      store: new SecretStore(join(config.home, 'secrets'), { cipher: new SecretCipher(deps.secretKeys ?? defaultSecretKeys(config.home)) }),
    }),
    portrait: (avatarUrl) => portraitDataUrl(avatarUrl, { avatars, uiDir: layout.uiDir, root: layout.root }),
    titleOf: (workItemId) => workItems.get(workItemId).title,
    chatTitleOf: (conversationId) => chatLate?.conversation(conversationId).title ?? null,
    recipeGap: (ctx) => {
      if (!late.launch || ctx.owner.type !== 'work_item') return false;
      const tree = worktrees.forWorkItem(ctx.owner.workItemId);
      return tree?.status === 'active' && !late.launch.hasRecipe(projects.get(ctx.projectId), tree.path);
    },
    nativeApps,
    androidDevices,
    offersApp: (ctx) => {
      if (!late.launch) return false;
      const tree = ctx.owner.type === 'work_item' ? worktrees.forWorkItem(ctx.owner.workItemId) : null;
      const project = projects.get(ctx.projectId);
      return late.launch.hasAppService(project, ctx.verification?.cwd ?? (tree?.status === 'active' ? tree.path : project.repoPath));
    },
    localApp: async (ctx, signal) => {
      if (!late.launch) throw new DomainError('conflict', m.srv_roadmap_check_launch_unavailable());
      const launch = late.launch;
      const workItemId = ctx.owner.type === 'work_item' ? ctx.owner.workItemId : null;
      const repoPath = projects.get(ctx.projectId).repoPath;
      const tree = workItemId ? worktrees.forWorkItem(workItemId) : null;
      const folder = ctx.verification?.cwd ?? (tree?.status === 'active' ? tree.path : repoPath);
      const copy = await snapshotWorktree(repoPath, folder, join(config.worktreeRoot, ctx.projectId, `_app-try-${randomUUID().slice(0, 8)}`));
      let start: Awaited<ReturnType<LaunchService['startForPreview']>> | null = null;
      const giveBack = async () => {
        if (start && 'environmentId' in start && start.environmentId) await launch.release(start.environmentId, start.token).catch(() => undefined);
        await copy.dispose().catch(() => undefined);
      };
      try {
        start = await launch.startForPreview(ctx.projectId, tree?.status === 'active' ? workItemId : null, signal ?? new AbortController().signal, { cwd: copy.cwd });
      } catch (error) {
        await giveBack();
        throw error;
      }
      if (start.state === 'window') return { pgid: start.pgid, release: giveBack };
      if (start.state === 'device') return { pgid: start.pgid, device: start.device, release: giveBack };
      await giveBack();
      throw new DomainError('conflict', start.state === 'failed' ? verbatim(start.report) : start.state === 'not_started' ? verbatim(start.reason) : m.srv_launch_tryout_no_app());
    },
    localServer: async (ctx, signal) => {
      if (!late.launch) return null;
      const workItemId = ctx.owner.type === 'work_item' ? ctx.owner.workItemId : null;
      const repoPath = projects.get(ctx.projectId).repoPath;
      const tree = workItemId ? worktrees.forWorkItem(workItemId) : null;
      const folder = ctx.verification?.cwd ?? (tree?.status === 'active' ? tree.path : repoPath);
      const targetWorkItemId = tree?.status === 'active' ? workItemId : null;
      const overview = await late.launch.overview(ctx.projectId).catch(() => null);
      // An answering main or sibling app is not evidence about this task's worktree.
      const running = overview?.environments.find((e) => e.workItemId === targetWorkItemId && e.state === 'running' && e.url);
      if (!ctx.verification && running?.url && await answers(running.url)) {
        return { url: running.url, release: async () => undefined };
      }
      const copy = await snapshotWorktree(repoPath, folder, join(config.worktreeRoot, ctx.projectId, `_browser-try-${randomUUID().slice(0, 8)}`));
      const project = projects.get(ctx.projectId);
      // A verifying run signs in with a test sign-in: one the app keeps in its settings is made before the start,
      // and only a task's start writes settings into its copy (launch/plan.ts).
      const early = ctx.verification && targetWorkItemId
        ? await checkLogin.beforeStart(project, { cwd: copy.cwd, signal: signal ?? new AbortController().signal, allowAuthoring: false }).catch(() => null) : null;
      let start: Awaited<ReturnType<LaunchService['startForPreview']>> | null = null;
      try {
        start = await late.launch.startForPreview(ctx.projectId, targetWorkItemId, signal ?? new AbortController().signal, { cwd: copy.cwd, ...(early && Object.keys(early.env).length > 0 ? { signIn: early.env } : {}) });
        if (start.state === 'running') {
          const envId = start.environmentId;
          const token = start.token;
          const { dbCopy, env } = start;
          const login = async (callSignal: AbortSignal): Promise<Login> => {
            if (early) return early.login;
            const fresh = await checkLogin.beforeStart(project, { cwd: copy.cwd, signal: callSignal });
            if (fresh) return !('before' in fresh.login) ? fresh.login : targetWorkItemId ? { reason: m.srv_roadmap_login_restart(), restart: true } : { reason: m.srv_roadmap_login_environment() };
            return checkLogin.prepare(project, { cwd: copy.cwd, throwaway: true, dbCopy, env, signal: callSignal });
          };
          let made: Promise<Login> | null = null;
          return {
            url: start.url,
            release: async () => {
              if (envId) await late.launch?.release(envId, token).catch(() => undefined);
              await copy.dispose().catch(() => undefined);
            },
            // Made on first use, once: a cancelled call leaves it to the next one.
            ...(ctx.verification ? { signIn: (callSignal?: AbortSignal) => made ??= login(callSignal ?? new AbortController().signal).catch((error: unknown) => { made = null; throw error; }) } : {}),
          };
        }
      } catch (error) {
        if (start && 'environmentId' in start && start.environmentId) await late.launch.release(start.environmentId, start.token).catch(() => undefined);
        await copy.dispose().catch(() => undefined);
        throw error;
      }
      if ('environmentId' in start && start.environmentId) await late.launch.release(start.environmentId, start.token).catch(() => undefined);
      await copy.dispose().catch(() => undefined);
      // A reviewer who cannot open the app learns why, instead of an address nothing answers at.
      if (ctx.verification) throw new DomainError('conflict', start.state === 'failed' ? verbatim(start.report) : start.state === 'not_started' ? verbatim(start.reason) : m.srv_launch_tryout_no_app());
      return null;
    },
  });
  const media = new MediaService({ home: config.home, secrets, events, projects, ...(deps.mediaFetch ? { fetch: deps.mediaFetch } : {}) });
  const mediaAccess = new MediaAccess({ db, service: media, browser, flow: new FlowController(browser, (projectId, provider) => provider === 'music' ? media.view(projectId).flowMusic.enabled : media.view(projectId).flow.enabled) });
  // A run gets only the tools each server's policy allows. The policies need the installs, which need this
  // service: they are built below and reached only when a run starts.
  const policies: Pick<McpToolPolicies, 'get' | 'allowedTools'> = {
    get: (provider, serverName, projectId) => mcpTools.get(provider, serverName, projectId),
    allowedTools: (policy) => mcpTools.allowedTools(policy),
  };
  // A complete listing tells the installs which servers the person removed by hand (built below, reached only on a refresh).
  const onListing: NonNullable<ConstructorParameters<typeof McpService>[0]['onListing']> = (projectId, provider, listing, startedAt) => mcpInstall.forgetMissing(projectId, provider, listing, startedAt);
  // Every agent run gets the built-in Context7 on the CLIs it is on for, and the image tool (built above) while it is
  // available. The Context7 service needs the installs, which need this one: it is built below and reached only when a run starts.
  const builtinContext7: NonNullable<ConstructorParameters<typeof McpService>[0]['context7']> = {
    activeFor: (provider) => context7.activeFor(provider),
    apiKey: () => context7.apiKey(),
    view: () => context7.view(),
  };
  const scheduledTaskAgent = new ScheduledTaskAgentBroker({ db, service: () => scheduledTasks, assertEnabled: () => power.assertEnabled() });
  // The orchestrator and the chat are built below; the broker reaches them only when a reply calls it.
  const workStatusAgent = new WorkStatusAgentBroker({ db, privateRoot: config.home, workItems: () => workItems, orchestrator: () => orchestrator, chat: () => chatLate!, agents: () => agents, attachments: () => attachments, conversation: () => conversation, assertEnabled: () => power.assertEnabled(), boardSettings: () => boardSettings });
  const applicationAgent = new ApplicationAgentBroker({ db, agents: () => agents, workItems: () => workItems, skills: () => skills, mcp: () => mcp, load: () => load, monitor: () => monitor, providers: () => providers,
    assertEnabled: () => power.assertEnabled(), operations: [...knowledgeApplicationOperations(knowledge), ...proposalApplicationOperations(() => chatLate!)] });
  const mcp = new McpService({ projectRun, expert, dynamicConfig, phaseResult, scheduledTasks: scheduledTaskAgent, workStatus: workStatusAgent, application: applicationAgent, dbhub, db, events, projects, agents, providers, locks, home: deps.mcpHome ?? homedir(), policies, onListing, context7: builtinContext7, images, documents, media: mediaAccess, browser, roadmap: roadmapAgent, catalog: catalogAgent,
    publishAgent: {availableFor:(...args)=>publish.hostingAgent.availableFor(...args),runAccess:(...args)=>publish.hostingAgent.runAccess(...args)},
    ssh: {
      availableFor: (...args) => publish.agent.availableFor(...args),
      runAccess: (...args) => publish.agent.runAccess(...args),
    },
    list: mcpList });
  // Antigravity's grants live in the same home as the CLI configs: a test's fixture home never reaches the real one.
  // One writer for the installs and the tool policies, which both keep their own rules in grants_written.
  const agyGrants = new AgyGrantWriter(deps.mcpHome ?? homedir());
  const mcpInstall = new McpInstallService({
    db, events, projects, providers, mcp,
    home: deps.mcpHome ?? homedir(),
    dataDir: config.home,
    grants: agyGrants,
    run: mcpRun,
    list: mcpList,
  });
  const mcpTools = new McpToolPolicies({ db, events, home: deps.mcpHome ?? homedir(), grants: agyGrants, installs: () => mcpInstall.installs() });
  // Context7 in Antigravity is set up through the installs' queue, CLI runner and grant writer, in the same data folder.
  // Nothing runs here: the server starts the sync once it listens (main.ts), so a test runtime never does.
  const context7 = new Context7Service({
    db, events, settings, secrets,
    agy: { install: mcpInstall, grants: agyGrants, dataDir: config.home, providers, list: mcpList },
  });
  // The image tool's bridge in Antigravity, the same way and with the same parts (main.ts starts its sync too).
  const imagesAgy = new ImagesAntigravity({
    db, events, settings, install: mcpInstall, grants: agyGrants, dataDir: config.home, home: deps.mcpHome ?? homedir(), providers,
    primary: deps.imagesAgyPrimary ?? unaskedSyncAllowed({ backend, config }),
    list: mcpList,
  });
  const mcpToolLoader = new McpToolLoader({
    projects,
    policies: mcpTools,
    home: deps.mcpHome ?? homedir(),
    dataDir: config.home,
    mcpDir: runMcpDir(config.home),
    run: mcpRun,
    stream: mcpRunStream,
    prepareStdio: providerProbes.prepareMcpStdio,
  });
  const mcpFill: Runtime['mcpFill'] = {
    registry: (query) => searchRegistry(query, deps.mcpFetch),
    readme: (input, cwd) => readmeFill({ backend, providers, available, cwd, home: deps.mcpHome ?? homedir(), ...(deps.mcpFetch ? { fetch: deps.mcpFetch } : {}), list: mcpList }, input),
  };
  // A Roadmap check that needs a signed-in user gets a test user in the launch's database copy.
  const checkLogin = new CheckLogin({
    evidence: roadmapEvidence,
    agent: { backend, providers, available, home: deps.mcpHome ?? homedir(), cwd: join(config.home, 'agent-work'), list: mcpList },
    run: deps.roadmapChecks?.loginRun ?? runProcess,
    confined: confinedRun(config.home),
  });
  const tryout = new TryoutService({ previews, launch: () => late.launch, login: checkLogin,
    copy: (project, cwd) => snapshotWorktree(project.repoPath, cwd, join(config.worktreeRoot, project.id, `_preview-try-${randomUUID().slice(0, 8)}`)),
    runProgram: providerProbes.runProgram, ...(deps.roadmapChecks?.runners ? { checkRunners: deps.roadmapChecks.runners } : {}) });
  const orchestrator = new Orchestrator({
    dynamicWorkflow, projectLead, expert,
    ensureDynamicBinding: (id, actor) => { chat.ensureDynamicBinding(id,actor); },
    applyDynamicProposals: (id, answer, actor, authorId) => { chat.applyDynamicProposalsFromAnswer(id,answer,actor,authorId); },
    tryout,
    roadmap,
    roadmapClassification,
    roadmapMaintenance,
    beforeStart: () => roadmapRecovery,
    roadmapEvidence,
    projectRun,
    db,
    events,
    config,
    projects,
    agents,
    workItems,
    workflows,
    worktrees,
    knowledge,
    moodboard,
    skills,
    monitor,
    providers,
    engines,
    licence,
    notices,
    backend,
    attachments,
    images,
    browser,
    projectKeys,
    mcp,
    phaseResult,
    previews,
    runProgram: providerProbes.runProgram,
    // `launch` is made further down; a test run on an approved database reaches the server the application's own settings name.
    testDatabaseAccess: (projectId, database) => testDatabaseAccess(database, launch.sharedDbConfig(projectId)),
    ...(deps.maxConcurrency ? { maxConcurrency: deps.maxConcurrency } : {}),
    settings,
    ...(deps.testTimeoutMs ? { testTimeoutMs: deps.testTimeoutMs } : {}),
    machineBusy: deps.machineBusy ?? (() => load.overloaded().length > 0),
    ...(deps.guardPlatform ? { guardPlatform: deps.guardPlatform } : {}),
    ...(deps.processStartTime ? { processStartTime: deps.processStartTime } : {}),
  });
  const conversation = new ConversationService({ db, events, workItems, orchestrator, agents });
  // `launch` is made further down; the approval of a test database reads the application's own database through it.
  const boardSettings = new BoardSettingsService({ db, events, workItems, ownDatabase: (projectId) => launch.sharedDbConfig(projectId) });
  const sentry = new SentryService({ db, events, projects, workItems, orchestrator, secrets, ...(deps.sentryFetch ? { fetch: deps.sentryFetch } : {}) });
  const errorTracking = new ErrorTrackingService({ db, events, projects, workItems, orchestrator, sentry, notices });
  const scheduledTasks = new ScheduledTaskService({ db, events, projects, agents, workItems, workflows, enabled });
  const security = new SecurityService({
    db, events, projects, workItems, orchestrator, notices, ...(deps.securityFetch ? { fetch: deps.securityFetch } : {}),
    // Asked on each scan, after startup: publish is created further down.
    production: (projectId) => publish.productionServers(projectId),
  });
  // A completed integration writes its development log into the Knowledge Base.
  const devlog = new DevelopmentLog({ db, knowledge, projects, workItems, attribution: new GitAttribution({ db, workItems, agents }) });

  const integration = new IntegrationService({ enabled,
    db, events, config, projects, workItems, worktrees, locks, devlog, runProgram: providerProbes.runProgram,
    testDatabaseAccess: (projectId, database) => testDatabaseAccess(database, launch.sharedDbConfig(projectId)),
    announceMove: (move) => orchestrator.allowBranchMove(move),
    afterMerge: async (completed) => {
      await roadmapMaintenance.afterMerge(completed);
      lateVerifier.verifier?.afterMerge(completed);
      const run = orchestrator.latestRun(completed.workItemId);
      const status = run ? roadmapMaintenance.status(completed.workItemId, run.id) : null;
      if (status?.state === 'applied' && Array.isArray(status.result?.itemIds)) lateVerifier.verifier?.afterMaintenanceMerge(completed.projectId, status.result.itemIds as string[], status.id);
      if (completed.mergeSha) {
        const repoPath = projects.get(completed.projectId).repoPath;
        const diff = await git(repoPath, ['diff', '--name-only', completed.baseSha, completed.mergeSha], { allowFailure: true, timeoutMs: 3_000 }).catch(() => null);
        if (diff && diff.exitCode === 0 && db.isOpen) {
          const changedFiles = diff.stdout.split('\n').map((s: string) => s.trim()).filter(Boolean);
          knowledge.flagCodeDriftOnMerge(completed.projectId, {
            changedFiles,
            workItemId: completed.workItemId,
            runId: run?.id ?? null,
            mergeSha: completed.mergeSha,
          }, 'runtime');
        }
      }
    },
    ...(deps.testTimeoutMs ? { testTimeoutMs: deps.testTimeoutMs } : {}),
  });
  const standaloneCompletion = new StandaloneCompletionService({ enabled, db, events, workItems, worktrees, orchestrator, integration });
  standaloneCompletion.start();
  // Untracked files are diffed from a folder in no repository (gitLog.ts workingFilePatch).
  const noRepoDir = join(config.home, 'git-no-repo');
  mkdirSync(noRepoDir, { recursive: true, mode: 0o700 });
  const gitHosting = new GitHosting({ dataDir: config.home });
  const gitConnections = new GitConnections({ projects, locks, events, hosting: gitHosting });
  const gitView = new GitViewService({ db, events, projects, workItems, worktrees, agents, locks, noRepoDir,
    remoteOperation: (projectId, operation, run) => gitConnections.sync(projectId, operation, run),
  });
  applicationAgent.register(securityApplicationOperation(security, config.home));
  applicationAgent.register(errorApplicationOperation(errorTracking, sentry, config.home));
  applicationAgent.register(gitApplicationOperation({ git: gitView, worktrees, integration, knowledge, privateRoot: config.home }));
  applicationAgent.register(workflowApplicationOperation(workflows, workItems, config.home));
  // Nix on macOS and on Linux (the Windows app's own WSL distribution); native Windows has no provider.
  const nix = nixForPlatform(process.platform, join(config.home, 'environment'));
  const environment = deps.environment ?? new EnvironmentService(nix?.provider ?? null);
  // Checked on every start: the log says how the machine looks, nothing is changed without approval.
  // A machine without a provider (tests, platforms without one yet) starts as quietly as before.
  void environment.status().then((status) => {
    if (status.provider) console.log(`development environment: ${status.provider} ${status.phase}${status.reason ? ` (${status.reason})` : ''}${status.version ? ` ${status.version}` : ''}`); // i18n-ignore: runtime log line
  }, () => undefined);
  // The machine first, then Nix for the gap (environment/): nothing installs until a project's declared needs leave one.
  const environmentStore = new EnvironmentStore(environmentFolders(config.home).environments);
  const environments = deps.environments === undefined
    ? new EnvironmentManager({
      sources: [
        new HostSource({ dirs: hostDirs(process.env, [environmentFolders(config.home).environments]) }),
        ...(nix ? [new NixSource({ provider: environment, nixBin: nix.nixBin, store: environmentFolders(config.home).builds })] : []),
      ],
      store: environmentStore, provider: environment,
    })
    : deps.environments;
  environmentsLate = environments;
  const environmentServices = new EnvironmentServices({ root: join(config.home, 'environment', 'services') });
  // A writing agent run reaches its folder's own managed services (spec 6.5): the folder's recipe names
  // them, the folder's prepared environment has their program, and the project does not point elsewhere.
  servicesFor = async (cwd) => {
    if (!(environments instanceof EnvironmentManager)) return null;
    const folder = folderOwner(cwd, { projects: projects.list(), worktreesOf: (projectId) => worktrees.list(projectId) });
    if (!folder) return null;
    const recipe = resolveRecipe({ dir: cwd, settings: folder.settings, defaultBranchFile: null, detect: () => null })?.recipe;
    const needs = recipe?.environment?.services ?? [];
    // The same .env Open reads: the main checkout's, also for a task's worktree (which has none of its own).
    if (!needs.length || externalRedisHost(projectEnvironment(folder.repoPath)) !== null) return null;
    const { connections, release } = await environmentServices.acquire(folder.owner, needs, environments.binOf(folder.owner));
    return { env: Object.assign({}, ...connections.map((c) => c.env)) as Record<string, string>, ports: connections.map((c) => c.port), release };
  };
  // A task's environment goes with the task; what nobody uses is collected (links only, never programs or data).
  // Only the server does it (main.ts): a one-off command next to it must not collect under its prepares.
  let stopEnvironmentOwners: () => void = () => undefined;
  // A task's own environment, else the project's main one: a worktree starts with what the project needs.
  // The stable folders, prepared or not: tools prepared during a run appear for its next command.
  toolsFor = (cwd) => {
    const binOf = environments?.binOf;
    if (!binOf) return environments?.binForCwd?.(cwd) ?? null;
    return agentToolPath(cwd, { projects: projects.list(), worktreesOf: (projectId) => worktrees.list(projectId), binOf: (owner) => binOf.call(environments, owner) });
  };
  // errorTracking is declared further down; app output reaches it only once an app runs.
  const launch = new LaunchService({ enabled,
    db, events, config, projects, workItems, worktrees, conversation, programs: providerProbes, ...(environments ? { environment: environments } : {}), services: environmentServices,
    nativeApps, devices: androidDevices, installedPrograms, desktopApps: (projectId) => boardOptions(db, projectId).desktopApps,
    onAppLine: (projectId, line) => { void errorTracking.reportLine(projectId, line).catch(() => undefined); },
    onMainRunning: (projectId) => { void errorTracking.appRunning(projectId).catch(() => undefined); },
    // The Agent Hub is made further down; until then nothing can be handed to an agent.
    setup: () => chatLate && {
      open: (projectId) => chatLate!.openLaunchTask(projectId),
      start: (projectId, input, actor) => chatLate!.startLaunchTask(projectId, input, actor),
    },
  });
  const phone = new PhoneAccess({
    file: join(config.home, 'phone-access.json'),
    team: {
      events,
      owner: () => licence.state().name ?? m.srv_remote_workspace_owner(),
      createTask: (projectId, text, actor) => workItems.create({
        projectId, type: 'task', title: text.slice(0, 120), description: text, source: 'user',
      }, actor).id,
    },
    db: () => db,
    now: () => new Date(),
    accountCall: (method, path, payload) => remote.accountCall(method, path, payload),
    upstream: () => remote.localUpstream(),
    phoneUiDir: () => layout.phoneUiDir,
    uiDir: () => layout.uiDir,
    apps: () => projects.list().flatMap((project) => launch.running(project.id).map((env) => ({
      id: env.id,
      projectId: project.id,
      projectName: project.name,
      workItemId: env.workItemId,
      state: 'running',
      port: loopbackPort(env.url),
    }))),
    log: (msg) => console.warn(msg),
  });
  launchTriesLate = new LaunchTries({ launch,
    answered: ({ workItemId, runId, report }) => orchestrator.recordLaunchTry(runId, workItemId, report),
    snapshot: async (projectId, workItemId) => {
      const tree = worktrees.forWorkItem(workItemId);
      if (!tree || tree.status !== 'active') throw new DomainError('not_found', m.srv_launch_no_worktree(), { workItemId });
      return snapshotWorktree(projects.get(projectId).repoPath, tree.path, join(config.worktreeRoot, projectId, `_agent-try-${randomUUID().slice(0, 8)}`));
    },
  });
  // A try never outlives the run that asked for it.
  const stopTriesWithRuns = events.subscribe((event) => {
    if (!['run.completed', 'run.cancelled', 'run.blocked', 'run.paused'].includes(event.type)) return;
    const workItemId = event.payload.workItemId;
    if (typeof workItemId === 'string') launchTriesLate?.cancel(workItemId);
  });
  late.launch = launch;
  // Its agent passes (analysis, failure explanations) choose a CLI as the README fill does: the person's CLI configs, never the data folder.
  const publish = new PublishService({ enabled,
    runProcess: (binary, args, options) => power.run(options.signal, signal => runProcess(binary, args, { ...options, signal })),
    db, events, projects, secrets, locks, home: config.home,
    agent: { backend, providers, available, home: deps.mcpHome ?? homedir(), list: mcpList },
    // Confirming the Vercel account limits the Vercel MCP server's tools for agents (D2, D28).
    mcp: { servers: (host) => mcp.serversAtHost(host), policies: mcpTools },
    ...(deps.publishTools ? { tools: deps.publishTools } : {}),
    ...(deps.publishAdapters ? { adapters: deps.publishAdapters } : {}),
    ...(deps.publishSshTransport ? { sshTransport: deps.publishSshTransport } : {}),
    ...(deps.publishFileTransport ? { fileTransport: deps.publishFileTransport } : {}),
    ...(deps.publishDoApi ? { doApi: deps.publishDoApi } : {}),
    ...(deps.publishDoImages ? { doImages: deps.publishDoImages } : {}),
    ...(deps.publishDoOAuth ? { doOAuth: deps.publishDoOAuth } : {}),
    ...(deps.publishDoFetch ? { doFetch: deps.publishDoFetch } : {}),
    ...(deps.publishFileFetch ? { fileFetch: deps.publishFileFetch } : {}),
    enableManagedSsh: deps.enableManagedSsh ?? (async () => {
      const enabled = await managedSshAgentGate(config.home).enableManaged();
      if (!enabled.ok) throw new DomainError('conflict', enabled.reason === 'active_agents' ? m.srv_ssh_agents_running() : m.srv_ssh_isolation_required(), { reason: enabled.reason });
      const marker = join(config.home, '.managed-ssh-owner-auth');
      if (existsSync(marker)) return false;
      rotateOwnerToken(config.tokenPath);
      writeFileSync(marker, '1\n', { mode: 0o600, flag: 'wx' });
      return true;
    }),
    ...(deps.publishDomainChecks ? { domainChecks: deps.publishDomainChecks } : {}),
    ...(deps.publishNow ? { now: deps.publishNow } : {}),
  });
  const projectStatus = new ProjectStatusService({db,secrets,projects,publish,workItems,host:publish.collectStatus});
  // Go-live is built after the chat, which asks it at a merge and is told by it what went live.
  const lateGoLive: { goLive: GoLiveService | null; review: ProjectReviewService | null } = { goLive: null, review: null };
  const roadmapAi = new RoadmapAi({ moodboard, db, events, roadmap, projects, workItems, knowledge, backend, providers, available, home: deps.mcpHome ?? homedir(), cwd: join(config.home, 'agent-work'), list: mcpList });
  chatLate = new ChatService({ discardLeftovers: (projectId, ids, actor) => discardSetAsideLeftovers(gitView, projectId, ids, actor), projectRun, enabled, errorTracking, expert, dynamicWorkflow, boardSettings, repositoryDirectory, moodboard, roadmapAgent, roadmapAi, db, events, worktrees, projects, projectLead, agents, workItems, workflows, skills, providers, monitor, engines, licence, notices, backend, orchestrator, integration, attachments, mcp, catalogAgent, launch, knowledge, roadmap, roadmapClassification, roadmapEvidence, roadmapLeftovers, supervisionIntervalMs: config.supervisionIntervalMs, goLive: () => lateGoLive.goLive, review: () => lateGoLive.review });
  const chat = chatLate;
  const taskReplies = new TaskReplyService({ db, events, projects, projectLead, agents, workItems, backend, engines, providers, monitor, mcp,
    timeline: (workItemId) => conversation.timeline(workItemId), waits: (projectId) => browser.waits.list(projectId),
    apply: (...args) => conversation.apply(...args) });
  conversation.replies = taskReplies;
  const telegram = new TelegramService({ db, events, secrets, projects, chat, notices, ...(deps.telegramFetch ? { fetch: deps.telegramFetch } : {}),
    // A project's bot takes its lead's name and portrait, and speaks to the lead in the Hub.
    lead: (projectId) => {
      const agentId = projectLead.get(projectId).policy.agentId;
      if (!agentId) return null;
      try {
        const agent = agents.get(agentId);
        return { id: agent.id, name: agent.name, avatarUrl: agent.avatarUrl, role: agent.role };
      } catch {
        return null;
      }
    },
    // The lead writes the held news as one report, on the Light level of its own engines.
    write: (projectId, prompt) => chat.leadMemory.lightAnswer(projectId, prompt) });
  // Its decision run chooses a CLI as Publish's agent passes do, in the same folder of their own.
  const goLive = new GoLiveService({ enabled,
    db, events, projects, knowledge, publish, boardSettings, notices,
    agent: { backend, providers, available, home: deps.mcpHome ?? homedir(), cwd: join(config.home, 'agent-work'), list: mcpList },
    locale: () => notices.locale(),
    ...(deps.goLiveQuietMs !== undefined ? { quietMs: deps.goLiveQuietMs } : {}),
    chat: () => chat,
    ...(deps.publishNow ? { now: deps.publishNow } : {}),
  });
  lateGoLive.goLive = goLive;
  // Codex's plugin files are read from the person's home, never the data folder (a test's fixture home stays a fixture).
  const hubSuggestions = new HubSuggestionService({
    db, events, projects, agents, workItems, skills, knowledge, settings, monitor, providers, backend, roadmap, roadmapEvidence,
    levels: () => workflows.modelLevels(),
    home: config.home,
    mcpHome: deps.mcpHome ?? homedir(),
    mcpList,
  });
  const stopDiscovery = deps.discovery === false ? () => undefined : watchProjectDiscovery({
    events,
    scanNow: (projectId, locale) => hubSuggestions.scanNow(projectId, locale),
    startTask: (projectId) => { chat.startLaunchTask(projectId, {}, 'system', 'discovery'); },
    planParts: (projectId) => roadmap.items(projectId).length,
    openProposals: (projectId) => roadmapAi.open(projectId).filter((proposal) => proposal.status === 'running' || proposal.status === 'pending').length,
    compose: (projectId) => { roadmapAi.compose(projectId, {}, 'system'); },
    active: () => settings.get('runtime.enabled') !== false,
  });
  // Its passes choose a CLI as Publish's agent passes do; they read the project's repository, never write.
  const roadmapVerifier = new RoadmapVerifier({ enabled,
    db, events, config, projects, workItems, roadmap, evidence: roadmapEvidence, attachments, login: checkLogin,
    onChecked: (workItemId) => chat.noteRoadmapChecked(workItemId),
    launch: deps.roadmapChecks?.launch ?? (() => launch),
    agent: { backend, providers, available, home: deps.mcpHome ?? homedir(), cwd: join(config.home, 'agent-work'), list: mcpList },
    ...(deps.roadmapChecks?.runners ? { checkRunners: deps.roadmapChecks.runners } : {}),
    ...(deps.roadmapChecks?.prepareTests ? { prepareTests: deps.roadmapChecks.prepareTests } : {}),
  });
  lateVerifier.verifier = roadmapVerifier;
  const projectReview = new ProjectReviewService({
    db, events, projects, agents, knowledge, roadmap, roadmapEvidence, roadmapLeftovers, projectLead, monitor, engines, providers, backend, notices, chat, enabled,
    levels: () => workflows.modelLevels(), verifier: roadmapVerifier,
  });
  lateGoLive.review = projectReview;
  const stopRoadmapEvents = events.subscribe((event) => {
    if (!event.projectId) return;
    if (['roadmap.item_restored', 'roadmap.undone', 'roadmap.criterion_changed', 'roadmap.elaborate_applied'].includes(event.type)
      || event.type === 'roadmap.item_changed' && ['description', 'kind', 'route'].some(key => (event.payload.before as Record<string, unknown>)?.[key] !== (event.payload.after as Record<string, unknown>)?.[key])) {
      const ids = Array.isArray(event.payload.itemIds) ? event.payload.itemIds.filter((id): id is string => typeof id === 'string') : typeof event.payload.itemId === 'string' ? [event.payload.itemId] : [];
      roadmapVerifier.invalidateParts(event.projectId, ids);
    }
    if (['roadmap.proof_invalidated', 'roadmap.verification_recorded', 'roadmap.check_finished', 'roadmap.item_archived', 'roadmap.item_restored', 'roadmap.undone'].includes(event.type)) {
      const criteria = Array.isArray(event.payload.criterionIds) ? event.payload.criterionIds.filter((id): id is string => typeof id === 'string') : typeof event.payload.criterionId === 'string' ? [event.payload.criterionId] : [];
      const itemIds = new Set(Array.isArray(event.payload.itemIds) ? event.payload.itemIds.filter((id): id is string => typeof id === 'string') : typeof event.payload.itemId === 'string' ? [event.payload.itemId] : []);
      for (const id of criteria) {
        const criterion = db.prepare('SELECT item_id FROM roadmap_criteria WHERE project_id = ? AND id = ?').get(event.projectId, id) as {item_id:string}|undefined;
        if (criterion) itemIds.add(criterion.item_id);
      }
      // A link to a group serves its descendants too. Historical links still identify archived work.
      for (const id of [...itemIds]) {
        let parent = db.prepare('SELECT parent_id FROM roadmap_items WHERE project_id = ? AND id = ?').get(event.projectId, id) as {parent_id:string|null}|undefined;
        while (parent?.parent_id && !itemIds.has(parent.parent_id)) {
          itemIds.add(parent.parent_id);
          parent = db.prepare('SELECT parent_id FROM roadmap_items WHERE project_id = ? AND id = ?').get(event.projectId, parent.parent_id) as {parent_id:string|null}|undefined;
        }
      }
      const work = db.prepare('SELECT item_id, work_item_id FROM roadmap_links WHERE project_id = ?').all(event.projectId) as Array<{item_id:string;work_item_id:string}>;
      for (const id of new Set(work.filter(link => !itemIds.size || itemIds.has(link.item_id)).map(link => link.work_item_id))) chat.noteRoadmapChecked(id);
    }
  });
  for (const project of projects.list()) roadmapVerifier.refresh(project.id);
  roadmapRecovery = roadmapMaintenance.recover().then(() => {
    if (db.isOpen) roadmapVerifier.resumeMaintenanceChecks();
  });
  const moodboardAi = new MoodboardAi({ db, events, store: moodboard, attachments, projects, projectLead, agents, backend, engines, providers, monitor, mcp, licence, roadmap, notices, ...(backend.name === 'cli' ? { picture: referencePicture } : {}) });
  const setup = new SetupService({ config, db, events, projects, projectLead, agents, knowledge, skills, workflows, settings, providers, environment, cortex: () => chat.cortex(), ...deps.setup });
  const repositoryProjects = new RepositoryProjects({config, db, skills, agents, projects, workflows, knowledge, projectLead}, undefined, { home: deps.setup?.home ?? homedir(), directory: repositoryDirectory, catalog });
  const repositoryRecommendations = new RepositoryRecommendations({ backend, monitor, licence, agents, engines, providers, cortex: () => chat.cortex(), mcp, directory: repositoryDirectory,
    preview: slug => repositoryProjects.preview(slug), ensureExperts: actor => ensureFoundationExperts({ db, skills, agents, projects, workflows }, actor),
    workRoot: join(config.home, 'agent-work', 'repository-recommendations'),
  });
  const hostMcp = new HostMcpBroker({
    ...(process.env.ORQESTRIA_HOST_MCP_CHANNEL_TOKEN ? { hostChannelToken: process.env.ORQESTRIA_HOST_MCP_CHANNEL_TOKEN } : {}),
  });
  const projectIntake = new ProjectIntake({ db, attachments,
    agentIds: () => agents.list().filter(a => a.active !== false).map(a => a.id),
    initialize: intakeStartup({ db, projects, agents, errorTracking, startTask: (projectId, input, actor) => chat.startIntakeTask(projectId, input, actor) }),
    templates: () => skills.catalog().templates.map(t => t.id),
    complete: intakeCompletion({ backend, monitor, mcp, attachments, cortex: () => chat.cortex(),
      context: (session, locale) => projectIntakeContext(agents, repositoryDirectory, session, locale),
      templates: () => skills.catalog().templates.map(t => ({ id: t.id, name: t.name })), workRoot: join(config.home, 'agent-work') }),
    create: async (input, actor) => {
      if (input.repositorySlug) return repositoryProjects.create(input.repositorySlug, { name: input.name, parentPath: input.location, description: input.description, projectLead: input.projectLead, previewId: input.previewId }, actor);
      const { repositorySlug: _repository, previewId: _preview, launch: _launch, ...selection } = input;
      return { projectId: (await setup.createProject(selection, actor)).project.id };
    },
  });
  power.onChange = async on => {
    powerTurns += 1;
    if (on) {
      projectStatus.resumePower(); sentry.startPolling(); security.startPolling(); telegram.start();
      chat.recover();
      chat.resumeQueued();
      if (backend.name === 'cli') { quota.start(); cliUpdates.start(); diskWatch.start(); signInWatch.start(); }
      publish.resumePower();
      goLive.resumePower();
      return; // Admission opens; cancelled work never replays.
    }
    projectStatus.close(); sentry.stop(); security.stop(); quota.stop(); cliUpdates.stop(); telegram.stop(); diskWatch.stop(); signInWatch.stop();
    hostMcp.suspendPower();
    goLive.suspendPower();
    chat.suspendPower();
    projectReview.pause();
    const active = db.prepare("SELECT work_item_id FROM runs WHERE state = 'active'").all() as { work_item_id: string }[];
    for (const run of active) orchestrator.pause(run.work_item_id, 'user');
    const launchesStopped = launch.suspendPower();
    roadmapVerifier.suspendPower();
    await Promise.all([publish.suspendPower(), browser.close(), chat.idle(), launchesStopped, launch.idle(), orchestrator.waitForIdle(), roadmapVerifier.idle(), projectReview.idle(), standaloneCompletion.waitForIdle()]);
  };
  return {
    power,
    dynamicWorkflow, dynamicConfig, phaseResult, expert,
    catalog,
    presence,
    repositoryProjects,
    repositoryRecommendations,
    projectIntake,
    repositoryDirectory,
    catalogAgent,
    hostMcp,
    config,
    db,
    events,
    projects,
    projectLead,
    projectRun,
    agents,
    workItems,
    workflows,
    attachments,
    avatars,
    previews,
    worktrees,
    knowledge,
    moodboard,
    roadmap,
    roadmapClassification,
    roadmapMaintenance,
    roadmapAgent,
    roadmapLeftovers,
    roadmapAi,
    moodboardAi,
    roadmapEvidence,
    roadmapVerifier,
    skills,
    secrets,
    settings,
    monitor,
    load,
    quota,
    updates,
    cliUpdates,
    diskWatch,
    cliUpdatesState: () => ({ enabled: settings.get('cli.autoUpdate'), mayUpdate: installedApp, clis: cliUpdates.status() }),
    learning,
    licence,
    licenceAccount,
    protection,
    maintenance,
    sentry,
    errorTracking,
    projectStatus,
    security,
    orchestrator,
    conversation,
    taskReplies,
    chat,
    telegram,
    remote,
    phone,
    hubSuggestions,
    projectReview,
    integration,
    standaloneCompletion,
    git: gitView,
    gitHosting,
    gitConnections,
    context7,
    dbhub,
    images,
    documents,
    media,
    mediaAccess,
    browser,
    projectKeys,
    mcp,
    mcpInstall,
    mcpTools,
    mcpToolLoader,
    mcpFill,
    boardSettings,
    scheduledTasks,
    scheduledTaskAgent,
    workStatusAgent,
    applicationAgent,
    launch,
    environmentServices,
    keepEnvironmentsTidy: () => {
      stopEnvironmentOwners();
      if (environments instanceof EnvironmentManager) stopEnvironmentOwners = followOwners(events, environments);
    },
    publish,
    hosting,
    hostingReleases,
    goLive,
    backend,
    providers,
    engines,
    notices,
    setup,
    showProgram: (name, path) => showProgram(installedPrograms, name, path, { platform: process.platform, dialog: macProgramDialog }),
    tools: new ToolInstalls({
      options: { platform: process.platform, arch: process.arch, nodeVersion: process.versions.node, home: homedir(), node: process.execPath },
      missing: (binaries) => missingPrograms(binaries),
      nodeFound: () => onPath('node', process.env.PATH ?? ''),
      ...deps.tools,
    }),
    openSystemSettings: deps.openSystemSettings ?? openSystemSettings,
    openFolder: deps.openFolder ?? ((path) => openInFileManager(path)),
    close: () => {
      // First, and synchronously: the services it started get SIGTERM before the process exits.
      launch.stop();
      setup.close();
      environmentServices.kill();
      // Sign-ins still going are stopped, the domain check loop with them; a publish run in progress is left for recovery at the next start.
      projectStatus.close();
      publish.close();
      gitHosting.close();
      void browser.close().catch(() => undefined);
      dbhub.close();
      goLive.stop();
      orchestrator.stop();
      diskWatch.stop();
      signInWatch.stop();
      standaloneCompletion.stop();
      chat.stop();
      taskReplies.stop();
      telegram.close();
      remote.close();
      void phone.close().catch(() => undefined);
      repositoryRecommendations.stop();
      projectIntake.stop();
      hubSuggestions.stop();
      projectReview.stop();
      roadmapAi.stop();
      moodboardAi.stop();
      roadmapVerifier.stop();
      roadmapAgent.close();
      catalogAgent.close();
      dynamicConfig.close();
      phaseResult.close();
      expert.close();
      hostMcp.close();
      roadmapMaintenance.stop();
      stopRoadmapEvents();
      stopEnvironmentOwners();
      stopTriesWithRuns();
      stopReviewLimits();
      stopDiscovery();
      sentry.close();
      security.stop();
      quota.stop();
      cliUpdates.stop();
      updates.stop();
      learning.stop();
      licence.stop();
      protection.stop();
      load.stop();
      monitor.stop();
      maintenance.stop();
      boardSettings.stop();
      scheduledTasks.stop();
      scheduledTaskAgent.close();
      workStatusAgent.close();
      applicationAgent.close();
      attachments.stop();
      documents.close();
      mediaAccess.close();
      // The serialized merge may still be recording its outcome; retain its DB until it drains.
      if (standaloneCompletion.isIdle()) { if (db.isOpen) db.close(); }
      else void standaloneCompletion.waitForIdle().then(() => { if (db.isOpen) db.close(); });
    },
  };
}

/**
 * The private folder (0700) of the per-run Claude config files, under the Orqestria data folder: the
 * runs' and the Claude init listing's (listToolsViaClaudeInit). The real backend sweeps it at start.
 */
export function runMcpDir(home: string): string {
  return join(home, 'run-mcp');
}

/**
 * The image engine of a server or command that was not given one: isolated `codex exec` jobs under the
 * data folder. A job folder an earlier process left behind goes now, in the background (a folder that
 * cannot be removed is left for the next start). Only a runtime that picked its own backend sweeps, as
 * defaultBackend does for the Claude config files: a command such as `orqestria backup` builds a runtime
 * next to a running server, and must not delete the folder of a job that is still going.
 */
function defaultImageEngine(home: string, sweep: boolean, programs: ProviderProbeRunner): ImageEngine {
  const engine = new CodexImageEngine({ jobsDir: join(home, 'images', 'jobs'), run: programs.forImageGeneration() });
  if (sweep) void engine.sweep().catch(() => undefined);
  return engine;
}

/** The backend of a server or command that was not given one: the real CLIs, or the scripted demo. */
function defaultBackend(config: Pick<RuntimeConfig, 'home' | 'tokenPath' | 'dbPath' | 'port'>, toolPath?: (cwd: string) => string | null, services?: CliExecutionBackendServices): ExecutionBackend {
  if (process.env.ORQESTRIA_BACKEND === 'scripted') return new ScriptedBackend({ delayMs: 2500 });
  // The Claude config files of runs that a crash left behind go now. Only the real backend sweeps:
  // a command such as `orqestria backup` builds a runtime next to a running server, and must not
  // delete the file of a run that is still going.
  const mcpDir = runMcpDir(config.home);
  sweepMcpConfigs(mcpDir);
  // The same for the prompt files that Windows runs of Antigravity leave behind (it sweeps on Windows only).
  const runsDir = join(config.home, 'runs');
  sweepRunPrompts(runsDir);
  const folders = environmentFolders(config.home);
  return new CliExecutionBackend({ mcpDir, runsDir, home: config.home, tokenPath: config.tokenPath, dbPath: config.dbPath, runtimePort: config.port,
    ...(toolPath ? { toolPath, toolReads: [folders.environments, folders.builds] } : {}), ...(services ? { services } : {}) });
}

/** No browser: tests pass their own driver. */
function noBrowser(home: string): BrowserDriver {
  return {
    available: () => false,
    profileDir: () => join(home, 'browser', 'profile'),
    open: () => Promise.reject(new Error('no browser')), // i18n-ignore: never reached, available() is false
    close: async () => {},
  };
}

/** The port of a dev server URL on this computer (`http://127.0.0.1:5173/`), or null for any other URL. */
export function loopbackPort(url: string | null): number | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) return null;
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
  } catch {
    return null;
  }
}
