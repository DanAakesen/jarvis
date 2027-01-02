/**
 * What a write is called when no reply was written. Two outcomes are only told apart when each is named, so every write tool has
 * a name here (the conformance suite fails for one without). A name is made of fixed words, enum values and the short name
 * fields that receipts already quote: never a body, a note, a message, a goal or anything from a result.
 */
import { hasCredentialMarker } from '../core/memory-policy.js';
import { readoutText } from '../core/list-readout.js';

export interface ActionLabel { readonly en: string; readonly da: string }

type Args = Record<string, unknown>;
interface Named extends ActionLabel { readonly detail?: (args: Args) => unknown }

const isRecord = (value: unknown): value is Args => value !== null && typeof value === 'object' && !Array.isArray(value);
const field = (key: string) => (args: Args): unknown => args[key];
/** An enum value such as `play_pause`, said as words. */
const word = (key: string) => (args: Args): unknown => typeof args[key] === 'string' ? args[key].replace(/_/gu, ' ') : undefined;
const value = (key: string) => (args: Args): unknown => isRecord(args.values) ? args.values[key] : undefined;
const numbered = (key: string, prefix: string) => (args: Args): unknown =>
  (typeof args[key] === 'number' || typeof args[key] === 'string') && /^\d{1,19}$/u.test(String(args[key]))
    ? `${prefix}${String(args[key])}` : undefined;

const named = (en: string, da: string, detail?: Named['detail']): Named => ({ en, da, ...(detail ? { detail } : {}) });
const by = (key: string, variants: Readonly<Record<string, Named>>, otherwise: Named) => (args: Args): Named => {
  const chosen = args[key];
  return typeof chosen === 'string' && Object.hasOwn(variants, chosen) ? variants[chosen]! : otherwise;
};

const task = (en: string, da: string): Named => named(en, da, numbered('taskId', '#'));
const savedItem = by('action', {
  rename: named('Saved item rename', 'Omdøbning af gemt element'), pin: named('Pinning a saved item', 'Fastgørelse af gemt element'),
  unpin: named('Unpinning a saved item', 'Frigørelse af gemt element'), delete: named('Saved item removal', 'Fjernelse af gemt element'),
}, named('Saved item change', 'Ændring af gemt element'));

const training = (args: Args): unknown => {
  const values = isRecord(args.values) ? args.values : {};
  return Array.isArray(values.muscleGroups) ? values.muscleGroups.filter(group => typeof group === 'string').join(', ')
    : typeof values.sessionType === 'string' ? values.sessionType.replace(/_/gu, ' ') : undefined;
};

const labels: Readonly<Record<string, Named | ((args: Args) => Named)>> = {
  add_windows_passage_to_draft: named('Adding text to the draft', 'Indsættelse i kladden'),
  archive_project: named('Project archiving', 'Arkivering af projekt'),
  azure_storage_queue_create: named('New queue', 'Ny kø', field('queue')),
  azure_storage_queue_delete: named('Queue deletion', 'Sletning af kø', field('queue')),
  azure_storage_queue_delete_message: named('Queue message deletion', 'Sletning af kø-besked', field('queue')),
  azure_storage_queue_receive: named('Queue receive', 'Hentning fra kø', field('queue')),
  azure_storage_queue_send: named('Queue message', 'Kø-besked', field('queue')),
  backend_sleep: by('operation', { sleep: named('Backend sleep', 'Backend i dvale') }, named('Backend wake-up', 'Vækning af backend')),
  browser_do: named('Chrome task', 'Opgave i Chrome'),
  browser_do_shared: named('Shared tab task', 'Opgave i delt fane'),
  calendar_add_travel_buffer: named('Travel block', 'Transportblok', field('summary')),
  calendar_confirm_change: named('Confirmed calendar change', 'Bekræftet kalenderændring'),
  calendar_create_event: named('New calendar event', 'Ny kalenderaftale', field('subject')),
  calendar_create_events: named('New calendar events', 'Nye kalenderaftaler'),
  calendar_delete_event: named('Calendar deletion', 'Sletning af aftale'),
  calendar_move_event: named('Calendar move', 'Flytning af aftale'),
  calendar_update_event: named('Calendar change', 'Kalenderændring', field('title')),
  cancel_job: named('Job cancellation', 'Annullering af job'),
  cancel_task: task('Task cancellation', 'Annullering af opgave'),
  codex_prompt: named('Codex prompt', 'Codex-prompt'),
  confirm_create_issue: named('GitHub issue', 'GitHub-issue'),
  confirm_project_archive: named('Project archiving', 'Arkivering af projekt'),
  control_windows: named('PC control', 'PC-styring'),
  create_html_view: named('New page', 'Ny side', field('title')),
  create_issue: named('GitHub issue', 'GitHub-issue', field('title')),
  create_project: named('New project', 'Nyt projekt', field('name')),
  create_task: named('Factory task', 'Factory-opgave'),
  draft_message: by('action', {
    revise: named('Messages draft change', 'Ændring af beskedkladde'), approve: named('Messages composer', 'Beskedvindue'),
    cancel: named('Messages draft cancellation', 'Annullering af beskedkladde'),
  }, named('Messages draft', 'Beskedkladde')),
  drive_save_attachment: named('Save to Drive', 'Gem i Drive'),
  folio_manage: savedItem,
  get_system_health: named('Confirmation test', 'Bekræftelsestest'),
  github_write: named('GitHub change', 'GitHub-ændring', word('operation')),
  grocery_list: by('operation', {
    add: named('Grocery addition', 'Tilføjelse til indkøbslisten'), complete: named('Grocery check-off', 'Afkrydsning på indkøbslisten'),
    reopen: named('Grocery reopening', 'Genåbning på indkøbslisten'), rename: named('Grocery rename', 'Omdøbning på indkøbslisten'),
  }, named('Grocery list change', 'Ændring af indkøbslisten')),
  gym_lifts: by('operation', {
    create: named('Lift log', 'Registrering af løft', value('exerciseName')),
    update: named('Lift change', 'Rettelse af løft', value('exerciseName')), delete: named('Lift deletion', 'Sletning af løft'),
  }, named('Lift log', 'Registrering af løft')),
  gym_sessions: by('operation', {
    create: named('Training log', 'Træningslog', training),
    update: named('Training change', 'Rettelse af træning', training), delete: named('Training deletion', 'Sletning af træning'),
  }, named('Training log', 'Træningslog')),
  health_coach_status: by('operation', {
    set_recovery_period: named('Recovery period', 'Restitutionsperiode'),
  }, named('Coach profile', 'Trænerprofil')),
  health_food: named('Food log', 'Madregistrering', field('favoriteName')),
  health_food_review: named('Food log correction', 'Rettelse af madlog'),
  health_nutrition_history: named('Meal preference', 'Måltidspræference'),
  health_nutrition_targets: named('Nutrition targets', 'Ernæringsmål'),
  health_saved_food: by('operation', {
    save_favorite: named('Saving a favourite', 'Gem favorit', field('name')), save_plan: named('Saving a meal plan', 'Gem madplan', field('name')),
    delete_plan: named('Meal plan deletion', 'Sletning af madplan'), set_feedback: named('Food preference', 'Madpræference'),
  }, named('Saved food change', 'Ændring af gemt mad')),
  image_generation: named('Image', 'Billede'),
  inbox_capture: named('Inbox capture', 'Tilføjelse til indbakken', field('title')),
  inbox_close: named('Closing an inbox item', 'Lukning af indbakkepunkt'),
  issue_comment: named('Issue comment', 'Kommentar på issue', numbered('issueNumber', '#')),
  mail_archive: named('Email archiving', 'Arkivering af mail'),
  mail_confirm_action: named('Confirmed email action', 'Bekræftet mailhandling'),
  mail_delete_draft: named('Draft deletion', 'Sletning af kladde'),
  mail_draft_reply: named('Reply draft', 'Svarkladde'),
  mail_label: named('Email labelling', 'Mærkning af mail'),
  mail_send: named('Sending email', 'Afsendelse af mail', field('subject')),
  mail_update_draft: named('Draft change', 'Ændring af kladde', field('subject')),
  manage_foundry_agent: named('Foundry agent change', 'Ændring af Foundry-agent', field('agent')),
  manage_model_deployment: by('action', {
    delete: named('Model deployment removal', 'Sletning af modeludrulning', field('name')),
  }, named('Model deployment', 'Modeludrulning', field('name'))),
  manage_repository: named('Repository change', 'Ændring af repository', field('repository')),
  memory_correct: named('Memory correction', 'Rettelse i hukommelsen'),
  memory_forget: named('Memory removal', 'Sletning fra hukommelsen'),
  memory_remember: named('Memory save', 'Gem i hukommelsen'),
  navigate_jarvis_ui: named('Screen command', 'Skærmkommando'),
  owner_reminders: by('operation', {
    create: named('New reminder', 'Ny påmindelse'), update: named('Reminder change', 'Ændring af påmindelse'),
    snooze: named('Reminder snooze', 'Udskydelse af påmindelse'), cancel: named('Reminder cancellation', 'Annullering af påmindelse'),
  }, named('Reminder change', 'Ændring af påmindelse')),
  pause_task: task('Task pause', 'Pause af opgave'),
  pc_act: named('PC action', 'PC-handling'),
  pc_browser_act: named('Browser action', 'Browserhandling', word('action')),
  pc_clipboard_write: named('Clipboard write', 'Skrivning til udklipsholderen'),
  pc_close: named('Closing on the PC', 'Lukning på pc\'en'),
  pc_media: named('Media control', 'Mediestyring', word('action')),
  pc_open: named('Opening on the PC', 'Åbning på pc\'en', word('target')),
  proactive_item_feedback: named('Item feedback', 'Feedback på punkt'),
  proactive_message_feedback: named('Message feedback', 'Feedback på besked'),
  proactive_preferences: named('Suggestion settings', 'Forslagsindstillinger'),
  proactive_x_watch: named('X watch', 'X-overvågning', field('handle')),
  renew_credential: named('Codex login renewal', 'Fornyelse af Codex-login'),
  resume_task: task('Task resume', 'Genoptagelse af opgave'),
  retry_task: task('Task retry', 'Nyt forsøg på opgave'),
  set_jarvis_model: named('Chat model change', 'Skift af chatmodel'),
  set_task_model: task('Task model change', 'Skift af opgavemodel'),
  set_theme: named('Theme change', 'Temaændring'),
  start_issue: named('Starting an issue', 'Start af issue', numbered('issue', '#')),
  steer_task: task('Task instruction', 'Besked til opgave'),
  stop_watching_for: named('Stopping a watch', 'Stop af overvågning', field('source')),
  update_html_view: named('Page change', 'Ændring af side', field('title')),
  update_profile: named('Profile update', 'Opdatering af profil'),
  update_project: named('Project change', 'Projektændring', field('name')),
  update_settings: named('Settings change', 'Indstillingsændring'),
  vault_delete: named('Note deletion', 'Sletning af note'),
  vault_task_complete: named('Task completion', 'Afslutning af opgave'),
  vault_task_create: named('New task', 'Ny opgave'),
  vault_task_edit: named('Task change', 'Ændring af opgave'),
  vault_write: named('Note save', 'Gemning af note'),
  watch_create: named('New watch', 'Ny overvågning', field('title')),
  watch_for: named('Starting a watch', 'Start af overvågning', field('source')),
  watch_stop: named('Ending a watch', 'Afslutning af overvågning', field('name')),
  watch_update: named('Watch change', 'Ændring af overvågning', field('name')),
  weather: named('Weather report', 'Vejrrapport', field('location')),
  workspace_command: by('operation', {
    navigate: named('Opening a page', 'Åbning af en side', field('page')),
    close: named('Closing a window', 'Lukning af et vindue'), 'close-all': named('Closing all windows', 'Lukning af alle vinduer'),
    pin: named('Pinning a window', 'Fastgørelse af et vindue'), unpin: named('Unpinning a window', 'Frigørelse af et vindue'),
    session: named('Voice or camera change', 'Ændring af tale eller kamera'),
  }, named('Screen command', 'Skærmkommando', field('operation'))),
  workspaces_manage: savedItem,
};

/** A short name field, cleaned like a readout. A link or a credential is left out rather than said. */
function safeDetail(value: unknown): string {
  const text = readoutText(value, '', 40);
  return !text || /:\/\/|www\./iu.test(text) || hasCredentialMarker(String(value)) ? '' : text;
}

/** The name of one write, or undefined for a tool this table does not know. */
export function actionLabel(tool: string, args: Record<string, unknown>): ActionLabel | undefined {
  const entry = Object.hasOwn(labels, tool) ? labels[tool]! : undefined;
  if (!entry) return undefined;
  const chosen = typeof entry === 'function' ? entry(args) : entry;
  const detail = chosen.detail ? safeDetail(chosen.detail(args)) : '';
  const suffix = detail ? ` (${detail})` : '';
  return { en: `${chosen.en}${suffix}`, da: `${chosen.da}${suffix}` };
}
