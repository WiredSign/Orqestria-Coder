import { BRIEF_TEXT_MAX } from '../../server/src/textLimits';
import { intakePlanText } from '../../server/src/projectIntakePlanText';
import type { IntakePlan } from '../../server/src/projectIntakePlan';
import { getLocale, m } from '@orqestria/i18n';
import { ApiError, type ReplyFailure, type OrqestriaClient, type ProjectIntakeSession, type SetupProjectInput, type SetupState, type ServerAgent } from '../src/client/api';
import { h, icon } from '../src/dom';
import { renderMarkdown } from '../src/markdown';
import { renderAvatar } from '../src/render/card';
import { specialistDescription, specialistRole } from '../src/specialistLabels';
import { openProjectDialog, type ProjectAdded } from './projectDialog';
import { createProjectTeamSelector } from './projectTeamPicker';
import { createProjectLeadCreation } from './projectLead';
import { createProjectFoundationPicker } from './projectFoundationPicker';
import { ComposerAttachments, renderMessageFiles } from './hubAttachments';
import { chooseProjectLocation } from './folderPicker';
import { newProjectNote, projectSlug } from './setup';
import { drawIntakeTeam } from './projectIntakeTeam';
import { projectIntakeIdeas } from './projectIntakeIdeas';
import { LiveVoiceDialog } from './liveVoice';
import { createLiveDocument } from './liveDocument';
import { renderAiCursorFace } from '../src/presence/ai-presence';
import '../src/presence.css';
import { hasLiveVoiceProvider } from './newAction';
import { replyFailureText } from './hubSignIn';
import '../src/agentHub.css';
import '../src/projectIntake.css';
import { templateName } from './projectSkills';

const SAVED = 'orqestria.project-intake';
const textOf = (e: unknown) => e instanceof Error ? e.message : String(e);
/** A turn no CLI answered says which CLI and why, in the page's language, like a failed reply in the Hub. */
const turnError = (e: unknown): string => {
  const said = e instanceof ApiError ? e.details as { cli?: string; failure?: ReplyFailure } | null : null;
  return said?.cli && said.failure ? `${replyFailureText(said.failure, said.cli)} ${m.intake_message_saved()}` : textOf(e);
};

export function openProjectIntake(client: OrqestriaClient, onAdded: (result: ProjectAdded) => void, onBack: () => void, options: { startVoice?: boolean } = {}): void {
  if (document.querySelector('#project-intake')) return;
  const previous = document.activeElement as HTMLElement | null;
  let autoVoice = !!options.startVoice, healthReady = false;
  let session: ProjectIntakeSession | null = null, context: SetupState | null = null;
  let closed = false, busy = false, turnSending = false, voice: LiveVoiceDialog | null = null, voiceAvailable = false;
  let poll: ReturnType<typeof setTimeout> | undefined, healthPoll: ReturnType<typeof setTimeout> | undefined;
  type PendingTurn = { id: string; message: string; locale: 'en' | 'hu' | 'de'; attachmentIds?: string[] };
  let pending: PendingTurn | null = null;
  let dirty = false, inPlace = false, locationDirty = false;
  let operationsDirty = false, instructionsDirty = false, launchDirty = false;
  let roster: ServerAgent[] = [];
  let agentNames: Record<string, string> = {};
  const dialog = h('dialog', { id: 'project-intake', class: 'project-intake-dialog', 'aria-labelledby': 'intake-heading' });
  const shell = h('section', { class: 'hub project-intake' });
  const main = h('div', { class: 'project-intake__main' });
  const body = h('div', { class: 'hub-content' }); main.append(body);
  const nearBottom = () => main.scrollHeight - main.scrollTop - main.clientHeight < 150;
  const updateScrollButton = () => { scrollButton.hidden = !shell.classList.contains('has-conversation') || nearBottom(); };
  const scrollToLatest = (smooth: boolean) => requestAnimationFrame(() => { main.scrollTo?.({ top: main.scrollHeight, behavior: smooth ? 'smooth' : 'auto' }); updateScrollButton(); });
  main.addEventListener('scroll', updateScrollButton, { passive: true });
  let folderIssue: string | null = null, recoveredFolder: string | null = null;
  const recovery = h('section', { class: 'project-intake__folder-recovery', 'aria-live': 'polite' });
  const error = h('p', { class: 'cai-error', role: 'alert' });
  const textarea = h('textarea', { class: 'hub-input__text', rows: 3, maxlength: 200000, 'aria-label': m.hub_composer_message(), placeholder: m.intake_placeholder() });
  const send = h('button', { type: 'submit', class: 'hub-send', 'aria-label': m.hub_composer_send(), disabled: true }, icon('bx-up-arrow-alt'));
  const voiceButton = h('button', { type: 'button', class: 'hub-icon-btn', disabled: true, 'aria-label': m.live_poc_connect_required(), title: m.live_poc_connect_required(), 'data-voice-open': '' }, icon('bx-microphone'));
  const folderName = h('span', {});
  const folderCheck = icon('bx-check', 'project-intake__folder-check');
  folderCheck.hidden = true;
  const folderButton = h('button', { type: 'button', class: 'project-intake__folder', 'data-intake-folder': '', 'aria-label': m.intake_choose_folder() }, icon('bx-folder'), folderCheck, folderName);
  // Files go with a message as in the Hub: picked, dropped or pasted, waiting above the text.
  const files = new ComposerAttachments({ client, intake: true, projectId: () => session?.id ?? null, onChange: () => { refresh(); form.scrollIntoView?.({ block: 'nearest' }); }, toast: text => { error.textContent = text; } });
  const form = h('form', { class: 'hub-input' }, files.overlay, files.strip, textarea, h('div', { class: 'hub-input__toolbar' }, folderButton, h('div', { class: 'hub-input__right' }, files.button, files.input, voiceButton, send)));
  textarea.addEventListener('paste', event => files.handlePaste(event));
  // As in the Hub: away from the newest message, an arrow above the composer brings it back.
  const scrollButton = h('button', { type: 'button', class: 'hub-scroll-bottom', 'aria-label': m.hub_composer_scroll_latest(), title: m.hub_composer_scroll_latest(), hidden: true, 'data-intake-scroll-latest': '' }, icon('bx-chevron-down'));
  const dock = h('div', { class: 'project-intake__composer' }, h('div', { class: 'hub-dock__inner' }, scrollButton, error, form));
  scrollButton.onclick = () => scrollToLatest(true);
  const status = h('p', { class: 'project-intake__status', role: 'status', 'aria-live': 'polite' });
  const closeButton = h('button', { type: 'button', class: 'project-intake__back' }, icon('bx-arrow-back'), m.setup_mode_new());
  const existing = h('button', { type: 'button', class: 'project-intake__back' }, m.setup_mode_existing());
  const restart = h('button', { type: 'button', class: 'project-intake__back', hidden: true }, m.intake_new_discussion());
  const top = h('div', { class: 'project-intake__bar' }, closeButton, h('div', {}, restart, existing));
  shell.append(h('div', { class: 'hub-ambient', 'aria-hidden': 'true' }, h('div', { class: 'hub-ambient__blob hub-ambient__blob--1' }), h('div', { class: 'hub-ambient__blob hub-ambient__blob--2' })), top, main);
  dialog.append(shell); document.body.append(dialog); dialog.showModal();

  const name = h('input', { maxlength: 80, 'aria-label': m.setup_name() });
  const description = h('textarea', { rows: 3, maxlength: BRIEF_TEXT_MAX, 'aria-label': m.setup_description_label() });
  const location = h('input', { value: '~/Projects', 'aria-label': m.setup_location() });
  location.value = '~/Projects';
  const kind = h('select', { 'aria-label': m.setup_kind() }, h('option', { value: '' }, m.setup_kind_unsure()));
  const browse = h('button', { type: 'button', class: 'cai-button' }, icon('bx-folder-open'), m.setup_choose());
  let team = createProjectTeamSelector({ client, variant: 'dialog' });
  let lead = createProjectLeadCreation(client);
  let foundation = createProjectFoundationPicker({ client, onChange: () => { if (!closed) refresh(); } });
  foundation.setActive(false);
  const planText = h('pre', { 'data-intake-plan': '', class: 'project-intake__plan' });
  // Cortex writes the plan with the same cursor agents use on the task board.
  const livePlan = createLiveDocument(planText, renderAiCursorFace({ name: 'Cortex', avatarUrl: '/brand/orqestria-mark.png' }).inner); // i18n-ignore: Cortex product identity
  // Where there is room, the plan is a page of its own beside the conversation, and Cortex is seen
  // writing each change into it; on a narrow screen it stays in the conversation as before.
  const wide = window.matchMedia?.('(min-width: 1024px)'); // i18n-ignore: media query
  const still = window.matchMedia?.('(prefers-reduced-motion: reduce)'); // i18n-ignore: media query
  const paperMode = () => !!wide?.matches;
  const paperState = h('span', { class: 'project-intake__paper-state', 'aria-hidden': 'true' }, h('span', { 'data-when': 'live' }, m.intake_document_live()), h('span', { 'data-when': 'writing' }, m.intake_document_editing()));
  const sheetScroll = h('div', { class: 'project-intake__sheet-scroll' });
  const sheet = h('article', { class: 'project-intake__sheet' }, sheetScroll);
  const paper = h('aside', { class: 'project-intake__paper', 'aria-label': m.intake_document_label(), 'data-intake-paper': '' },
    h('div', { class: 'project-intake__paper-head' }, h('span', { class: 'project-intake__paper-title' }, icon('bx-file'), m.intake_document_label()), paperState), sheet);
  const instructions = h('textarea', { rows: 5, maxlength: 16000, 'aria-label': m.intake_leader_instructions() });
  instructions.oninput = () => { instructionsDirty = true; save(); };
  const choice = (label: string, values: Array<[string, string]>) => h('select', { 'aria-label': label }, ...values.map(([value, text]) => h('option', { value }, text)));
  const target = choice(m.intake_target(), [['undecided', m.intake_undecided()], ['local', m.intake_local()], ['later', m.intake_production_later()], ['production', m.intake_production()]]);
  const repairChoices: Array<[string, string]> = [['undecided', m.intake_undecided()], ['off', m.intake_off()], ['investigate', m.intake_investigate()], ['fix', m.intake_fix()]];
  const debugging = choice(m.intake_debugging(), repairChoices), security = choice(m.intake_security(), repairChoices);
  const operations = (): IntakePlan['operations'] => ({ target: target.value as IntakePlan['operations']['target'], debugging: debugging.value as IntakePlan['operations']['debugging'], security: security.value as IntakePlan['operations']['security'] });
  for (const select of [target, debugging, security]) select.onchange = () => { operationsDirty = true; save(); refresh(); };
  const createTask = h('input', { type: 'checkbox', 'data-intake-task': '' });
  const startTask = h('input', { type: 'checkbox', disabled: true });
  createTask.onchange = () => { launchDirty = true; if (!createTask.checked) startTask.checked = false; save(); refresh(); };
  startTask.onchange = () => { launchDirty = true; save(); };
  const teamReview = h('section', { class: 'project-intake__team-review', 'data-intake-team-review': '' });
  // A long plan folds under its title in the conversation, so creating the project stays in reach; on the page
  // beside the conversation, which scrolls on its own, it opens once so Cortex is seen writing it.
  const planReview = h('details', { class: 'project-intake__plan-review' }, h('summary', {}, m.intake_plan_title()), livePlan.element);
  const execution = h('fieldset', {}, h('legend', {}, m.intake_operations()),
    h('label', { class: 'cai-field' }, m.intake_target(), target),
    h('label', { class: 'cai-field' }, m.intake_debugging(), debugging),
    h('label', { class: 'cai-field' }, m.intake_security(), security),
    h('p', { class: 'cai-field__hint' }, m.intake_operations_note()),
    h('label', {}, createTask, m.intake_create_task()), h('label', {}, startTask, m.intake_start_task()));
  const fields = h('fieldset', { class: 'project-creation-fields' },
    h('label', { class: 'cai-field' }, m.setup_name(), name),
    h('label', { class: 'cai-field' }, m.setup_description_label(), description),
    h('label', { class: 'cai-field' }, m.setup_kind(), kind),
    h('div', { class: 'cai-field' }, h('label', {}, m.setup_location(), location), browse),
    foundation.element, team.element, h('p', { class: 'cai-field__hint' }, m.foundations_required_reviewers()), lead.element, h('label', { class: 'cai-field' }, m.intake_leader_instructions(), instructions));
  const details = h('details', {}, h('summary', {}, m.intake_edit()), fields);
  const create = h('button', { type: 'button', class: 'cai-button cai-button--dark project-intake__create', 'data-intake-create': '' }, m.setup_create_project());
  // A creation that fails says so beside its own button, not only in the composer far away.
  const createError = h('p', { class: 'cai-error', role: 'alert', 'data-intake-create-error': '', hidden: true });
  let teamWorking: string | null = null;
  const note = h('p', { class: 'cai-field__hint' });
  const title = h('h2', {}), brief = h('p', {});
  const proposal = h('section', { class: 'project-intake__proposal', 'aria-label': m.intake_review() }, title, brief, planReview, details, execution, note, create, createError);
  // While Cortex still waits on a choice, the proposal is a draft folded under the question, so the
  // question stays next to the composer and nobody mistakes the draft for the step to take now.
  const draft = h('details', { class: 'project-intake__draft', 'data-intake-draft': '' }, h('summary', {}, m.intake_draft_summary()));
  // The answer on its way and Cortex at work show in the conversation itself, where the eye already is.
  let sending: string | null = null, shownReply: string | null = null;
  const echoText = h('div', { class: 'hub-bubble' });
  const echoFiles = h('div', {});
  const echo = h('div', { class: 'hub-msg hub-msg--user' }, h('div', { class: 'hub-msg__group' }, echoFiles, echoText));
  const thinkingText = h('span', { class: 'hub-typing__text' }, m.intake_thinking());
  const thinking = h('div', { class: 'hub-msg hub-msg--ai', 'data-intake-thinking': '' }, h('div', { class: 'hub-msg__avatar' }, h('span', { class: 'hub-cortex-mark' })),
    h('div', { class: 'hub-typing' }, h('span', { class: 'hub-typing__dots', 'aria-hidden': 'true' }, h('span', {}), h('span', {}), h('span', {})), thinkingText));

  function showFailure(err: unknown): void {
    if (err instanceof ApiError && ['forbidden_path', 'validation_error', 'conflict'].includes(err.code) && typeof err.details === 'object' && err.details !== null && 'path' in err.details) {
      folderIssue = err.message; recoveredFolder = null; error.textContent = ''; render();
    } else error.textContent = textOf(err);
  }
  function drawRecovery(): void {
    recovery.dataset.folderRecovery = recoveredFolder ? 'selected' : 'error';
    const choose = h('button', { type: 'button', class: 'cai-button', disabled: busy || !!voice }, icon('bx-folder-open'), m.intake_choose_folder());
    choose.onclick = () => void pickDestination();
    recovery.replaceChildren(h('div', { class: 'project-intake__folder-recovery-icon', 'aria-hidden': 'true' }, icon(recoveredFolder ? 'bx-check' : 'bx-folder')),
      h('div', {}, h('strong', {}, recoveredFolder ? m.intake_folder_selected_title() : m.intake_folder_error_title()),
        h('p', {}, recoveredFolder ? recoveredFolder.replace(/[\\/]+$/, '').split(/[\\/]/).pop()! : m.intake_folder_error_hint()),
        ...(!recoveredFolder ? [choose] : [])));
  }
  function save(): void {
    try { localStorage.setItem(SAVED, JSON.stringify({ id: session?.id, text: textarea.value, pending})); } catch { /* The server still keeps the conversation. */ }
  }
  const isLocked = () => busy || !!voice || !!session?.busy || (session !== null && session.state !== 'discussing');
  function refresh(): void {
    const locked = isLocked();
    drawIntakeTeam(teamReview, session, roster, locked, id => void removeMember(id), (text, action) => {
      textarea.value = textarea.value.trim() ? `${textarea.value}\n${text}` : text;
      pending = null; save(); refresh(); textarea.focus();
      if (text === m.intake_team_accept_message() || text === m.intake_team_expand_message()) { teamWorking = action; void submit(); }
    }, busy ? teamWorking : null);
    textarea.disabled = locked; send.disabled = locked || !(textarea.value.trim() || files.count()) || files.blocking() || !session;
    files.button.disabled = locked || !session; files.strip.hidden = turnSending || !files.count();
    for (const option of body.querySelectorAll<HTMLButtonElement>('.hub-ask__option')) option.disabled = locked;
    send.classList.toggle('is-active', !send.disabled);
    // Off, saying why, without a CLI that can speak (Codex or Antigravity), as the Hub's microphone.
    voiceButton.disabled = locked || !session || !voiceAvailable; voiceButton.title = voiceAvailable ? m.live_poc_open() : m.live_poc_connect_required(); voiceButton.setAttribute('aria-label', voiceButton.title);
    create.disabled = locked || !session?.proposal || !name.value.trim() || !location.value.trim() || foundation.pending();
    folderButton.disabled = locked;
    if (folderIssue) drawRecovery();
    const folderSelected = locationDirty && !!location.value.trim();
    folderButton.dataset.folderState = folderSelected ? 'selected' : 'missing';
    folderCheck.hidden = !folderSelected;
    folderName.textContent = !folderSelected ? m.intake_choose_folder() : location.value.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || location.value;
    folderButton.title = `${m.intake_choose_folder()}: ${location.value}`;
    execution.hidden = planReview.hidden = !session?.plan; execution.disabled = locked;
    startTask.disabled = locked || !createTask.checked;
    if (session?.plan) livePlan.set(intakePlanText({ ...session.plan, operations: operations() }, getLocale(), agentNames), paperMode() && paper.isConnected && !still?.matches);
    fields.disabled = locked; foundation.setBusy(locked);
    team.element.hidden = !!foundation.selection(); kind.disabled = locked || !!foundation.selection();
    closeButton.disabled = busy; existing.disabled = busy || !!voice; restart.disabled = busy || !!voice;
    title.textContent = name.value; brief.textContent = description.value;
    note.textContent = foundation.selection() ? m.foundations_clone_note({ path: location.value.replace(/\/$/, '') + '/' + projectSlug(name.value) }) : newProjectNote({ name: name.value, location: location.value, inPlace, description: description.value });
    // A turn waiting for a free CLI says so, in the hero line and in the conversation alike.
    const doing = session?.progress === 'waiting' ? m.intake_waiting_capacity() : m.intake_thinking();
    status.textContent = busy || session?.busy ? doing : '';
    thinkingText.textContent = doing;
    // The runtime keeps the message before Cortex answers: once a poll brings it back, it shows there, not twice.
    echoText.textContent = sending ?? ''; echoText.hidden = !sending; echo.hidden = sending === null || !!session?.messages.some(msg => msg.id === pending?.id);
    const working = busy || !!session?.busy;
    if (!working) thinking.remove();
    else if (thinking.dataset.shown !== 'yes' && thinking.isConnected) scrollToLatest(true);
    thinking.dataset.shown = working && thinking.isConnected ? 'yes' : 'no';
  }
  function adopt(next: ProjectIntakeSession): void {
    session = next;
    lead.exclude(next.excludedAgentIds ?? []);
    if (next.proposal && !dirty) { name.value = next.proposal.name; description.value = next.proposal.description; kind.value = next.proposal.templateId ?? ''; }
    if (next.plan) {
      if (!launchDirty) createTask.checked = startTask.checked = next.plan.executionIntent === 'build';
      if (!operationsDirty) { target.value = next.plan.operations.target; debugging.value = next.plan.operations.debugging; security.value = next.plan.operations.security; }
      if (next.plan.leader) {
        const suggested = next.plan.leader;
        const suggestedLead = lead;
        void suggestedLead.suggest(suggested).then(accepted => { if (accepted && !closed && lead === suggestedLead && !instructionsDirty) instructions.value = suggested.instructions; }).catch(err => { if (!closed && lead === suggestedLead) error.textContent = textOf(err); });
      }
    }
    const contextText = next.plan ? description.value + '\n' + intakePlanText(next.plan, getLocale(), agentNames) : description.value;
    team.updateContext({ name: name.value, description: contextText, templateIds: kind.value ? [kind.value] : [] });
    foundation.setActive(!!next.proposal && next.state === 'discussing' && next.plan?.foundation.strategy !== 'blank'); foundation.updateDescription(contextText);
    save(); render(); maybeStartVoice();
  }
  function render(): void {
    // The first message opens the conversation at once, so it never just vanishes from the composer.
    const conversation = !!session?.messages.length || sending !== null;
    body.replaceChildren(); shell.classList.toggle('has-conversation', conversation);
    restart.hidden = !session?.messages.length;
    if (!session || !conversation) {
      const entity = h('div', { class: 'hub-entity' }, h('div', { class: 'hub-entity__glow' }), h('div', { class: 'hub-blob' }, ...[1, 2, 3, 4].map(n => h('div', { class: `hub-blob__layer hub-blob__layer--${n}` })), h('div', { class: 'hub-blob__core' })));
      const pills = h('div', { class: 'hub-pills' });
      const extra = h('div', { class: 'project-intake__extra-ideas', id: 'intake-extra-ideas', hidden: true });
      projectIntakeIdeas().forEach((idea, index) => {
        const button = h('button', { type: 'button', class: 'hub-pill', 'data-intake-idea': idea.id }, icon(idea.icon), idea.label);
        button.onclick = () => {
          textarea.value = idea.prompt; pending = null; refresh(); save(); textarea.focus();
          textarea.setSelectionRange(idea.prompt.length, idea.prompt.length); textarea.scrollTop = textarea.scrollHeight;
        };
        (index < 8 ? pills : extra).append(button);
      });
      const more = h('button', { type: 'button', class: 'hub-pill', 'data-intake-more': '', 'aria-expanded': 'false', 'aria-controls': 'intake-extra-ideas' }, m.intake_ideas_more());
      more.onclick = () => { const expanded = extra.hidden; extra.hidden = !expanded; more.setAttribute('aria-expanded', String(expanded)); more.textContent = expanded ? m.intake_ideas_less() : m.intake_ideas_more(); };
      pills.append(extra, more);
      body.append(h('div', { class: 'hub-hero', 'aria-hidden': 'true' }, entity), h('div', { class: 'hub-copy' }, h('h1', { id: 'intake-heading', class: 'hub-copy__title' }, m.intake_title()), h('p', { class: 'hub-copy__subtitle' }, m.intake_subtitle())), pills, dock, status);
    } else {
      body.append(h('h1', { id: 'intake-heading', class: 'visually-hidden' }, m.intake_with_cortex()));
      const messages = h('div', { class: 'hub-messages' });
      let reply: HTMLElement | null = null;
      for (const msg of session.messages) {
        const group = h('div', { class: 'hub-msg__group' });
        if (msg.role === 'assistant') group.append(h('div', { class: 'hub-msg__meta' }, h('strong', {}, 'Cortex'))); // i18n-ignore: product identity
        // Cortex writes Markdown; a person's own words stay exactly as typed.
        if (msg.attachments?.length) group.append(renderMessageFiles(client, msg.attachments));
        if (msg.text) group.append(h('div', { class: 'hub-bubble' }, msg.role === 'assistant' ? renderMarkdown(msg.text) : msg.text));
        // The people a reply talks about, so a name in the text has a face, a role and a field.
        const named = (msg.agents ?? []).map(id => roster.find(a => a.id === id)).filter((a): a is ServerAgent => !!a);
        if (named.length) group.append(h('ul', { class: 'project-intake__agents', 'aria-label': m.intake_agents_label() }, ...named.map(agent => {
          const about = specialistDescription(agent);
          return h('li', { class: 'project-intake__agent', 'data-intake-agent': agent.id }, renderAvatar(agent, agent.name, 'project-intake__agent-avatar'),
            h('div', {}, h('strong', {}, agent.name), h('span', { class: 'project-intake__agent-role' }, specialistRole(agent)), about ? h('p', {}, about) : null));
        })));
        if (msg === session.messages.at(-1) && msg.options?.length) {
          const options = h('ol', { class: 'hub-ask__options' });
          msg.options.forEach((text, i) => {
            const b = h('button', { type: 'button', class: 'hub-ask__option', disabled: busy || !!voice || session?.state !== 'discussing' }, h('span', { class: 'hub-ask__num', 'aria-hidden': 'true' }, String(i + 1)), h('span', { class: 'hub-ask__label' }, text));
            b.onclick = () => { textarea.value = text; void submit(); }; options.append(h('li', {}, b));
          });
          group.append(h('section', { class: 'hub-ask' }, options));
        }
        const row = h('div', { class: `hub-msg hub-msg--${msg.role === 'user' ? 'user' : 'ai'}` }, msg.role === 'assistant' ? h('div', { class: 'hub-msg__avatar' }, h('span', { class: 'hub-cortex-mark' })) : null, group);
        if (msg === session.messages.at(-1) && msg.role === 'assistant') { row.dataset.intakeReply = ''; reply = row; }
        messages.append(row);
      }
      const last = session.messages.at(-1);
      const review = session.proposal && session.state === 'discussing' ? proposal : session.plan ? planReview : null;
      const onPaper = !!review && paperMode();
      shell.classList.toggle('has-paper', onPaper);
      const asking = session.state === 'discussing' && last?.role === 'assistant' && !!last.options?.length;
      // The team belongs to the plan: on the page beside the conversation where there is room; in the
      // conversation otherwise, above an open question, so the question stays next to the composer.
      if (onPaper && planReview.dataset.paperOpened !== 'yes') { planReview.open = true; planReview.dataset.paperOpened = 'yes'; }
      if (onPaper) { sheetScroll.replaceChildren(review!); if (session.plan) { if (review!.contains(planReview) && review !== planReview) planReview.after(teamReview); else sheetScroll.append(teamReview); } if (!paper.isConnected) shell.append(paper); }
      else {
        paper.remove();
        if (session.plan) { if (asking && reply) messages.insertBefore(teamReview, reply); else messages.append(teamReview); }
        if (review && asking) { draft.append(review); messages.append(draft); } else if (review) messages.append(review);
      }
      if (session.state === 'created' && session.projectId) {
        const open = h('button', { type: 'button', class: 'cai-button cai-button--dark' }, m.intake_created()); open.onclick = () => finish(session!.projectId!); messages.append(open);
      }
      if (session.state === 'creating' || session.state === 'uncertain') messages.append(h('p', { role: 'alert', class: 'cai-error' }, m.intake_uncertain()));
      if (folderIssue) messages.append(recovery);
      // The answer on its way and Cortex at work are the newest things, so they come last, below the cards.
      messages.append(echo, thinking);
      body.append(messages); dock.classList.add('hub-dock'); shell.append(dock);
      // A reply that just arrived opens at its start, so it is read from the top down to its question.
      if (reply && last && last.id !== shownReply) { shownReply = last.id; reply.scrollIntoView?.({ block: 'start', behavior: 'smooth' }); }
      requestAnimationFrame(updateScrollButton);
    }
    if (!conversation) { shell.classList.remove('has-paper'); paper.remove(); dock.classList.remove('hub-dock'); if (folderIssue) body.insertBefore(recovery, dock); }
    refresh();
  }
  async function removeMember(id: string): Promise<void> {
    if (!session || busy || voice || session.busy || session.state !== 'discussing') return;
    busy = true; error.textContent = ''; refresh();
    try { const next = await client.removeIntakeTeamMember(session.id, id); if (!closed) adopt(next); }
    catch (err) { if (!closed) error.textContent = textOf(err); }
    finally { busy = false; if (!closed) refresh(); }
  }
  async function submit(): Promise<void> {
    const text = textarea.value.trim();
    const attachmentIds = files.ids();
    if (!(text || attachmentIds.length) || files.blocking() || !session || busy || voice || session.state !== 'discussing') return;
    if (!pending || pending.message !== text || (pending.attachmentIds ?? []).join() !== attachmentIds.join()) pending = { id: crypto.randomUUID(), message: text, locale: getLocale(), ...(attachmentIds.length ? { attachmentIds } : {}) };
    echoFiles.replaceChildren(...(attachmentIds.length ? [renderMessageFiles(client, files.ready())] : []));
    busy = true; turnSending = true; error.textContent = ''; sending = text; textarea.value = ''; save(); render(); scrollToLatest(true);
    clearTimeout(poll); poll = setTimeout(() => void pollSession(), 1500);
    try {
      const next = await client.sendProjectIntake(session.id, pending);
      if (closed) return;
      pending = null; sending = null; files.sent(); adopt(next);
    } catch (err) { if (!closed) { sending = null; textarea.value = text; error.textContent = turnError(err); render(); try { session = await client.projectIntake(session.id); if (!closed) render(); } catch { /* Original actionable error stays visible. */ } } }
    finally { turnSending = false; busy = false; teamWorking = null; clearTimeout(poll); if (!closed) { refresh(); save(); textarea.focus(); } }
  }
  function finish(projectId: string, conversationId = session?.conversationId): void {
    const draft = createTask.checked || conversationId ? '' : description.value.trim() || name.value.trim();
    try { localStorage.removeItem(SAVED); } catch { /* Storage is optional. */ }
    dialog.close(); onAdded({ projectId, created: true, ...(conversationId ? { conversationId } : {}), draft: draft ? m.setup_draft_brief({ description: draft }) : null, ...(draft ? { sendDraft: true, draftFiles: [...new Set(session?.messages.flatMap(msg => msg.attachments ?? []).map(file => file.id))] } : {}) });
  }
  create.onclick = async () => {
    if (create.disabled || !session) return;
    busy = true; error.textContent = ''; createError.hidden = true; refresh();
    const label = create.textContent ?? '';
    create.setAttribute('aria-busy', 'true'); create.classList.add('is-working'); create.replaceChildren(icon('bx-loader-alt', 'bx-spin'), label);
    try {
      // Creation validates the destination on the server. setupFolder inspects an existing
      // repository and indexes its contents; the parent of a new project is not that repository.
      await lead.prepare(); if (closed) return;
      const selected = foundation.selection(), agentIds = team.selectedAgentIds() ?? (session.plan?.team.length ? session.plan.team.map(member => member.agentId) : undefined), projectLead = lead.value();
      if (projectLead && (instructionsDirty || session.plan?.leader)) projectLead.instructions = instructions.value;
      const project: SetupProjectInput = { mode: 'new', name: name.value.trim(), location: location.value.trim(), description: description.value.trim(),
        ...(!selected && inPlace ? { inPlace: true } : {}), ...(!selected && kind.value ? { templateId: kind.value } : {}), ...(agentIds ? { agentIds } : {}), ...(projectLead ? { projectLead } : {}) };
      const result = await client.createIntakeProject(session.id, { project, ...(session.plan ? { launch: { createTask: createTask.checked, startTask: startTask.checked, operations: operations() } } : {}), ...(selected ? { repositorySlug: selected.repository.slug, ...(selected.preview.previewId ? { previewId: selected.preview.previewId } : {}) } : {}) });
      if (!closed) finish(result.projectId, result.conversationId);
    } catch (err) {
      if (!closed) {
        showFailure(err);
        if (error.textContent) { createError.textContent = error.textContent; createError.hidden = false; }
        try { adopt(await client.projectIntake(session.id)); } catch { /* Keep the failure. */ }
      }
    }
    finally { create.removeAttribute('aria-busy'); create.classList.remove('is-working'); create.replaceChildren(label); busy = false; if (!closed) refresh(); }
  };
  for (const control of [name, description, kind]) control.addEventListener('input', () => { dirty = true; team.updateContext({ name: name.value, description: description.value, templateIds: kind.value ? [kind.value] : [] }); foundation.updateDescription(description.value); save(); refresh(); });
  location.oninput = () => { locationDirty = true; inPlace = false; save(); refresh(); };
  async function pickDestination(): Promise<void> {
    if (folderButton.disabled) return;
    try {
      const picked = await chooseProjectLocation(client, location.value, context?.platform === 'darwin');
      if (closed || !picked) return;
      location.value = picked.path; inPlace = picked.empty; locationDirty = true; if (folderIssue) recoveredFolder = picked.path; save(); refresh();
    } catch (err) { if (!closed) error.textContent = textOf(err); }
  }
  browse.onclick = () => void pickDestination();
  folderButton.onclick = () => void pickDestination();
  textarea.oninput = () => { refresh(); save(); };
  textarea.onfocus = () => form.classList.add('is-focused'); textarea.onblur = () => form.classList.remove('is-focused');
  form.onsubmit = e => { e.preventDefault(); void submit(); };
  textarea.onkeydown = e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void submit(); } };
  closeButton.onclick = () => { dialog.close(); dialog.remove(); onBack(); };
  existing.onclick = () => { dialog.close(); dialog.remove(); openProjectDialog(client, onAdded, 'existing'); };
  function resetChoices(): void {
    const previousTeam = team, previousLead = lead, previousFoundation = foundation;
    previousFoundation.dispose();
    team = createProjectTeamSelector({ client, variant: 'dialog' });
    lead = createProjectLeadCreation(client);
    foundation = createProjectFoundationPicker({ client, onChange: () => { if (!closed) refresh(); } });
    foundation.setActive(false);
    previousTeam.element.replaceWith(team.element);
    previousLead.element.replaceWith(lead.element);
    previousFoundation.element.replaceWith(foundation.element);
  }
  restart.onclick = async () => { if (busy || voice) return; busy = true; refresh(); try { const next = await client.startProjectIntake(); if (!closed) { resetChoices(); files.clear(); folderIssue = recoveredFolder = null; dirty = locationDirty = inPlace = false; location.value = context?.projectsDir || '~/Projects'; name.value = description.value = kind.value = ''; operationsDirty = instructionsDirty = launchDirty = false; target.value = debugging.value = security.value = 'undecided'; createTask.checked = startTask.checked = false; instructions.value = ''; pending = null; textarea.value = ''; adopt(next); } } catch (err) { if (!closed) error.textContent = textOf(err); } finally { busy = false; if (!closed) refresh(); } };
  async function pollSession(): Promise<void> {
    if (closed || !session || busy && !turnSending) return;
    const duringSend = turnSending, turnId = pending?.id;
    try { const next = await client.projectIntake(session.id); if (closed || duringSend && (!turnSending || pending?.id !== turnId)) return; if (JSON.stringify(next) !== JSON.stringify(session)) adopt(next); }
    catch (err) { if (!closed) error.textContent = textOf(err); }
    if (!closed && (voice || session?.busy || turnSending)) poll = setTimeout(() => void pollSession(), 1500);
  }
  voiceButton.onclick = () => {
    if (!session || voiceButton.disabled || !voiceAvailable) return;
    voice = new LiveVoiceDialog({ client, intakeId: session.id, agent: { id: 'cortex', name: 'Cortex', role: m.intake_voice_role(), avatarUrl: '/brand/orqestria-mark.png' }, onClose: () => { voice = null; if (!closed) { refresh(); void pollSession(); } } }); // i18n-ignore: Cortex product identity
    refresh(); void voice.open(); poll = setTimeout(() => void pollSession(), 1500);
  };
  function maybeStartVoice(): void {
    if (!autoVoice || closed || !session || !healthReady) return;
    if (session.state !== 'discussing') { autoVoice = false; return; }
    if (session.busy || busy) return;
    autoVoice = false;
    if (voiceAvailable) voiceButton.click();
    else error.textContent = m.intake_voice_unavailable();
  }
  async function health(): Promise<void> {
    try { const [state, providers] = await Promise.all([client.request<{ enabled: boolean }>('GET', '/api/live-voice'), client.providerHealth()]); voiceAvailable = state.enabled && hasLiveVoiceProvider(providers); }
    catch { voiceAvailable = false; }
    healthReady = true;
    if (!closed) { refresh(); maybeStartVoice(); healthPoll = setTimeout(() => void health(), 30000); }
  }
  files.attachTo(shell, () => !!session && !isLocked());
  dialog.addEventListener('cancel', e => { if (busy) e.preventDefault(); });
  const relayout = () => { if (!closed) render(); };
  wide?.addEventListener?.('change', relayout);
  dialog.addEventListener('close', () => { closed = true; files.clear(); wide?.removeEventListener?.('change', relayout); clearTimeout(poll); clearTimeout(healthPoll); voice?.close(); foundation.dispose(); dialog.remove(); previous?.focus(); });
  render(); textarea.focus(); void health();
  void client.team().then(agents => { roster = agents; agentNames = Object.fromEntries(agents.map(a => [a.id, a.name])); if (!closed) refresh(); }).catch(() => { /* The lead selector shows the load error. */ });
  void client.setupState().then(state => { if (closed) return; context = state; kind.append(...state.templates.map(t => h('option', { value: t.id }, templateName(t)))); if (!locationDirty) location.value = state.projectsDir || '~/Projects'; if (session?.proposal && !dirty) kind.value = session.proposal.templateId ?? ''; refresh(); }).catch(err => { if (!closed) error.textContent = textOf(err); });
  void (async () => {
    let request = 'POST /api/project-intakes'; // i18n-ignore: diagnostic API route
    try {
      let stored: { id?: string; text?: string; pending?: PendingTurn | null } = {};
      try { stored = JSON.parse(localStorage.getItem(SAVED) || '{}'); } catch { /* Start without a local pointer. */ }
      pending = stored.pending ?? null; textarea.value = stored.text ?? '';
      let next: ProjectIntakeSession;
      if (stored.id) request = 'GET /api/project-intakes/:intakeId'; // i18n-ignore: diagnostic API route
      try { next = stored.id ? await client.projectIntake(stored.id) : await client.startProjectIntake(); }
      catch (err) { if (stored.id && err instanceof ApiError && err.status === 404) { stored = {}; pending = null; request = 'POST /api/project-intakes'; next = await client.startProjectIntake(); } else throw err; } // i18n-ignore: diagnostic API route
      if (closed) return;
      // A new project is a clean page. Only a discussion caught mid-creation comes back, so the
      // person can open or recover what was being made.
      if (stored.id && next.state === 'discussing') { stored = {}; pending = null; textarea.value = ''; request = 'POST /api/project-intakes'; next = await client.startProjectIntake(); if (closed) return; } // i18n-ignore: diagnostic API route
      adopt(next); if (next.busy) void pollSession();
    } catch (err) {
      if (!closed) {
        const missingRoute = err instanceof ApiError && err.status === 404 && err.details !== null && typeof err.details === 'object'
          && 'reason' in err.details && err.details.reason === 'route_not_found';
        const cause = missingRoute ? m.intake_endpoint_missing() : m.intake_session_start_failed();
        const detail = err instanceof ApiError
          ? m.intake_request_failure({ request, status: String(err.status), code: err.code, message: err.message })
          : textOf(err);
        error.textContent = `${cause} ${detail}`;
      }
    }
  })();
}
