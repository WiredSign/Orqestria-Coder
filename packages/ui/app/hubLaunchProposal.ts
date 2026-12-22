/**
 * The card for an "Open project" launch recipe proposed in the Agent Hub. It says in plain words who
 * suggests the start-up and which page opens; the commands, ports and settings sit folded under
 * "Technical details". "Save & open" saves the recipe and opens the launch dialog, which starts
 * nothing on its own, so a separate "save only" is not offered. Once saved: "Open project".
 */
import { m } from '@orqestria/i18n';
import type { ChatMessage, OrqestriaClient } from '../src/client/api';
import { h, icon } from '../src/dom';

export interface LaunchProposalDeps {
  client: OrqestriaClient;
  onChange: (message: ChatMessage, openModal: boolean) => void;
  openLaunchModal: () => void;
  toast: (text: string) => void;
}

/** The host and port part of an address on this computer, whose port the launch fills in. */
const LOCAL_ORIGIN = /^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::[^/?#]*)?/i; // i18n-ignore

/**
 * The page the recipe opens, as a person reads it: on this computer only the path (its port is
 * chosen when the project starts), elsewhere the whole address; null for the home page.
 */
function pageOf(url: string | undefined): string | null {
  if (!url) return null;
  if (!LOCAL_ORIGIN.test(url)) return url;
  const page = url.replace(LOCAL_ORIGIN, '').replace(/^\/+/, '');
  return page === '' ? null : page;
}

export function renderLaunchRecipeProposal(message: ChatMessage, deps: LaunchProposalDeps): HTMLElement {
  const proposal = message.launchRecipeProposal!;
  if (proposal.dismissed) {
    return h('div', { class: 'hub-agent hub-launch-recipe is-dismissed', role: 'status' }, icon('bx-x-circle'), m.launch_recipe_proposal_dismissed());
  }

  const { recipe } = proposal;
  const header = h('div', { class: 'hub-agent__id' },
    h('div', { class: 'hub-agent__title' },
      h('div', { class: 'hub-agent__name-row' }, h('strong', { class: 'hub-agent__name' }, m.launch_recipe_proposal_title()))));

  if (proposal.applied) {
    const open = h('button', { type: 'button', class: 'cai-button cai-button--small hub-agent__open hub-launch-recipe__open' }, icon('bx-play-circle'), m.launch_button_label());
    open.addEventListener('click', () => deps.openLaunchModal());
    return h('div', { class: 'hub-agent hub-launch-recipe is-created' },
      header,
      h('div', { class: 'hub-agent__done', role: 'status' }, icon('bxs-check-circle'), h('span', {}, m.launch_recipe_proposal_applied()), open));
  }

  const page = pageOf(recipe.url);
  const section = (title: string, lines: string[]) => (
    lines.length ? h('div', { class: 'hub-agent__section' }, h('div', { class: 'hub-agent__label' }, title), ...lines.map((line) => h('p', {}, line))) : null
  );
  const envKeys = Object.entries(recipe.env);
  const chips = [
    ...(recipe.url ? [h('span', { class: 'hub-agent__chip' }, icon('bx-link'), recipe.url)] : []),
    ...(recipe.mainPort !== undefined ? [h('span', { class: 'hub-agent__chip' }, icon('bx-server'), m.launch_meta_port({ port: String(recipe.mainPort) }))] : []),
  ];
  const details = h('details', { class: 'hub-launch-recipe__details' },
    h('summary', {}, m.launch_recipe_proposal_details()),
    chips.length ? h('div', { class: 'hub-launch-recipe__chips' }, ...chips) : null,
    section(m.launch_section_steps(), recipe.steps.map((s) => `${s.label ?? s.id}: ${s.run.join(' ')}`)),
    section(m.launch_section_services(), recipe.services.map((s) => `${s.label ?? s.id}: ${s.run.join(' ')}`)),
    section(m.launch_recipe_section_env(), envKeys.length ? [envKeys.map(([k, v]) => `${k}=${v}`).join(' · ')] : []),
    section(m.launch_section_database(), recipe.database ? [[recipe.database.connection, recipe.database.migrations].filter(Boolean).join(' · ')] : []));

  const fail = (error: unknown) => deps.toast(error instanceof Error ? error.message : String(error));
  const dismiss = h('button', { type: 'button', class: 'cai-button hub-agent__dismiss hub-launch-recipe__dismiss' }, m.hub_agent_dismiss());
  const saveAndOpen = h('button', { type: 'button', class: 'cai-button cai-button--dark hub-agent__create hub-launch-recipe__save-open' }, icon('bx-play-circle'), m.launch_recipe_save_and_open());

  saveAndOpen.addEventListener('click', async () => {
    saveAndOpen.disabled = true;
    dismiss.disabled = true;
    try {
      const result = await deps.client.applyLaunchRecipeProposal(message.id);
      deps.onChange(result.message, true);
    } catch (error) {
      saveAndOpen.disabled = false;
      dismiss.disabled = false;
      fail(error);
    }
  });
  dismiss.addEventListener('click', async () => {
    dismiss.disabled = true;
    try {
      deps.onChange(await deps.client.dismissLaunchRecipeProposal(message.id), false);
    } catch (error) {
      dismiss.disabled = false;
      fail(error);
    }
  });

  return h('div', { class: 'hub-agent hub-launch-recipe' },
    h('div', { class: 'hub-agent__band' }, h('span', { class: 'hub-agent__kicker' }, icon('bx-play-circle'), m.launch_button_label())),
    header,
    h('p', { class: 'hub-launch-recipe__lead' }, m.launch_recipe_proposal_lead({ author: message.author })),
    page ? h('p', { class: 'hub-launch-recipe__page' }, icon('bx-link-external'), m.launch_recipe_proposal_opens({ page })) : null,
    details,
    h('div', { class: 'hub-agent__actions' }, dismiss, saveAndOpen));
}
