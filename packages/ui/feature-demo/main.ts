import { createIntakeDemo, createWorkflowDemo, createCapacityDemo } from './growthScenes';
import { createRepositoryDemo, createLaunchDemo } from './startScenes';
import '../src/styles.css';
import { createTeamDemo, createIntegrationsDemo, createErrorsDemo, createCatalogDemo } from './moreScenes';
import { createHubDemo, createSkillsDemo, createSecurityDemo, createPublishDemo, createStatusDemo } from './extraScenes';
import { getLocale, isLocale, m, overwriteGetLocale } from '@orqestria/i18n';
import shellHtml from '../app/index.html?raw';
import { localizeStatic } from '../src/i18nDom';
import { ProjectSwitcher } from '../src/render/projectSwitcher';
import { locales } from '../src/i18n';
import { GlobalSearch } from '../app/globalSearch';
import { createKnowledgeDemo } from './knowledgeScene';
import { createRoadmapDemo } from './roadmapScene';
import { createBoardDemo } from './boardScene';
import { createFeatureDemo } from './scene';
import { GALLERY } from '../app/agentSuggest';
// The profile editor also renders the built-in portrait gallery. Keep its URLs local
// to this standalone bundle, just like the two agents shown in the sample scenes.
const portraitAssets = import.meta.glob<string>('../assets/agents/**/*.{png,jpg,webp}', { eager: true, query: '?url', import: 'default' });
for (const portrait of GALLERY) {
  portrait.url = portraitAssets[`../assets${portrait.url}`] ?? portrait.url;
}
const feature = new URLSearchParams(location.search).get('feature');
const demos = {
  intake: { page: 'hub', key: 'shell_nav_hub', title: m.shell_nav_hub, create: createIntakeDemo },
  workflow: { page: 'workflows', key: 'workflow_page_title', title: m.workflow_page_title, create: createWorkflowDemo },
  capacity: { page: 'dashboard', key: 'shell_nav_dashboard', title: m.shell_nav_dashboard, create: createCapacityDemo },
  repository: { page: 'catalog', key: 'catalog_title', title: m.catalog_title, create: createRepositoryDemo },
  launch: { page: 'hub', key: 'shell_nav_hub', title: m.shell_nav_hub, create: createLaunchDemo },
  team: { page: 'team', key: 'shell_nav_team', title: m.shell_nav_team, create: createTeamDemo },
  integrations: { page: 'integrations', key: 'shell_nav_integrations', title: m.shell_nav_integrations, create: createIntegrationsDemo },
  errors: { page: 'errors', key: 'shell_nav_errors', title: m.shell_nav_errors, create: createErrorsDemo },
  catalog: { page: 'catalog', key: 'catalog_title', title: m.catalog_title, create: createCatalogDemo },
  hub: { page: 'hub', key: 'shell_nav_hub', title: m.shell_nav_hub, create: createHubDemo },
  skills: { page: 'skills', key: 'shell_nav_skills', title: m.shell_nav_skills, create: createSkillsDemo },
  security: { page: 'project-security', key: 'shell_nav_project_security', title: m.shell_nav_project_security, create: createSecurityDemo },
  publish: { page: 'publish', key: 'shell_nav_publish', title: m.shell_nav_publish, create: createPublishDemo },
  status: { page: 'project-status', key: 'status_title', title: m.status_title, create: createStatusDemo },
  git: { page: 'git', key: 'shell_nav_git', title: m.shell_nav_git, create: createFeatureDemo },
  board: { page: 'board', key: 'shell_nav_board', title: m.shell_nav_board, create: createBoardDemo },
  roadmap: { page: 'roadmap', key: 'shell_nav_roadmap', title: m.shell_nav_roadmap, create: createRoadmapDemo },
  knowledge: { page: 'knowledge', key: 'shell_nav_knowledge', title: m.shell_nav_knowledge, create: createKnowledgeDemo },
};
const demo = demos[feature as keyof typeof demos] ?? demos.git;
const lang = new URLSearchParams(location.search).get('lang');
// Each embedded preview follows its URL without changing the website's saved language.
if (isLocale(lang)) overwriteGetLocale(() => lang);
const template = new DOMParser().parseFromString(shellHtml, 'text/html');
const app = document.createElement('div');
app.className = 'cai-app';
const sidebar = template.querySelector<HTMLElement>('.cai-sidebar')!;
const main = document.createElement('main');
main.className = 'cai-main';
main.append(template.querySelector('.cai-topbar')!, template.querySelector('.cai-page-header')!);
main.querySelector('.cai-page-header__actions')!.replaceChildren();
main.querySelector('#page-title')!.setAttribute('data-i18n', demo.key);
sidebar.querySelector('[aria-current]')?.removeAttribute('aria-current');
sidebar.querySelector(`#nav-${demo.page}`)!.setAttribute('aria-current', 'page');
sidebar.querySelector('[aria-controls="nav-group-project"]')!.setAttribute('aria-expanded', 'true');
if (['skills', 'team', 'catalog', 'workflows', 'dashboard'].includes(demo.page)) sidebar.querySelector('[aria-controls="nav-group-settings"]')!.setAttribute('aria-expanded', 'true');
for (const img of sidebar.querySelectorAll('img')) img.src = `./brand/${img.getAttribute('src')!.split('/').pop()}`;
const host = document.createElement('div'); host.id = `${demo.page}-root`;
main.append(host); app.append(sidebar, main); document.body.append(app);
localizeStatic(app);
const search = new GlobalSearch({
  client: { search: async () => ({ query: '', workItems: [], conversations: [], documents: [], skills: [], agents: [] }),
    knowledgeGraph: async () => ({ projectId: 'website-feature-demo', documents: 0, nodes: [], edges: [] }) },
  messages: locales[getLocale()], projectId: () => 'website-feature-demo', menus: () => [], onOpen() {},
});
main.querySelector('#global-search')!.replaceWith(search.el);
document.title = demo.title();
const switcher = new ProjectSwitcher({ projects: [{ id: 'website-feature-demo', name: m.demo_feature_project() }],
  activeId: 'website-feature-demo', messages: locales[getLocale()], onSelect() {} });
sidebar.querySelector('#project-switcher')!.append(switcher.el);
// A narrated preview: only the parent playback controls can operate the scene.
app.inert = true;
// Native modal autofocus must not scroll the parent website as lazy frames load.
const showModal = HTMLDialogElement.prototype.showModal;
HTMLDialogElement.prototype.showModal = function () {
  this.inert = true;
  showModal.call(this);
};
const scene = await demo.create(host);
let sequence = Promise.resolve();
window.addEventListener('message', (event) => {
  if (event.source !== parent || event.origin !== location.origin || event.data?.type !== 'orqestria-demo-step') return;
  const phase = event.data.phase;
  if (!Number.isInteger(phase) || phase < 0 || phase > 3) return;
  sequence = sequence.then(() => scene.show(phase));
});
parent.postMessage({ type: 'orqestria-demo-ready' }, location.origin);
