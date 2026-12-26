import { isDeepStrictEqual } from 'node:util';
import { isPiSettings, modelRoles, type PiSettings } from '@jarvis/contracts';
import type { FastifyRequest } from 'fastify';
import {
  InternalSettingConflict, publishSettingsChanged, readSettings, settingsFieldsForCatalogue, settingsOptionsForCatalogue, settingsPatchRefusal,
  validateSettingsPatch, type SettingsPatch,
} from './settings.js';
import { readCatalogueWithCodex } from './model-catalog.js';
import { changesFactoryLabelColours } from '../factory/label-colours.js';
import { ToolFailure, ToolRefusal, type JarvisTool } from './tool-registry.js';
import { isRecord, receiptName, type ToolReceipt } from './tool-receipt.js';
import { hasCredentialMarker } from './memory-policy.js';
import { planWorkMirrorEmailChange } from '../google/calendar-mirror.js';
import { readDeviceLocation } from '../proactive/sources/location.js';
import { backdropPictureProblem, backdropPictureRemoved, pruneAfterBackdropSave } from './appearance-backdrop.js';
import { prepareChatAssignment } from './model-tools.js';
import { isPiWake } from './pi-authority.js';

const getSettingsSchema = {
  type: 'object',
  properties: {
    area: { type: 'string', enum: ['identity', 'aboutMe', 'roles', 'voice', 'memory', 'calendar', 'timeouts', 'appearance', 'personality', 'decisions', 'homeBrief', 'homeBriefing', 'location'] },
  },
  additionalProperties: false,
} as const;

const updateSettingsSchema = {
  type: 'object',
  properties: {
    settings: { type: 'object', minProperties: 1 },
  },
  required: ['settings'],
  additionalProperties: false,
} as const;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function touchesCodexSettings(value: unknown): boolean {
  if (!isObject(value)) return false;
  return Object.hasOwn(value, 'codex') || (isObject(value.roles) && Object.hasOwn(value.roles, 'codex'));
}

function confirmationSummary(patch: SettingsPatch): string | null {
  const changes: string[] = [];
  for (const role of modelRoles) {
    const change = patch.roles?.[role];
    if (change?.model !== undefined) changes.push(`${role} model: ${change.model}`);
    if (change?.reasoningEffort !== undefined) changes.push(`${role} reasoning: ${change.reasoningEffort}`);
  }
  if (patch.global?.visionDailyBudgetUsd !== undefined) changes.push(`vision budget: USD ${patch.global.visionDailyBudgetUsd} per day`);
  return changes.length ? `Change ${changes.join(' and ')} in Jarvis settings.` : null;
}

async function prepareSettingsPatch(
  request: FastifyRequest,
  value: unknown,
  signal: AbortSignal,
) {
  if (isObject(value) && isObject(value.memory) && Object.hasOwn(value.memory, 'captureHealthAndFinance') &&
      request.jarvisPi !== 'turn') {
    throw new ToolRefusal('Personal Memory preferences can be changed in Settings or by the owner in Chat or Voice.');
  }
  if (isObject(value) && isObject(value.calendar) &&
      (Object.hasOwn(value.calendar, 'workMirrorEmail') || Object.hasOwn(value.calendar, 'workMirrorPrivate')) &&
      request.jarvisPi !== 'turn') {
    throw new ToolRefusal('Work calendar mirror settings can be changed in Settings or by the owner in Chat or Voice.');
  }
  if (isObject(value) && Object.hasOwn(value, 'xWatchlist')) {
    throw new ToolRefusal('Use proactive_x_watch to add people or topics on X.');
  }
  if (isObject(value) && (Object.hasOwn(value, 'identity') || Object.hasOwn(value, 'aboutMe'))) {
    throw new ToolRefusal('Use update_profile to change Soul or About me, with the current Dan message as the source.');
  }
  const store = request.server.settingsStore;
  if (!store) throw new ToolRefusal('Settings are unavailable.');
  const catalogue = touchesCodexSettings(value)
    ? await readCatalogueWithCodex(request.server.modelCatalogue, request.server.codexModelCatalogue)
    : await request.server.modelCatalogue.read();
  const current = await readSettings(store, catalogue);
  const patch = validateSettingsPatch(value, catalogue, current);
  if (!patch) throw new ToolRefusal(settingsPatchRefusal(value, catalogue, current));

  const summary = confirmationSummary(patch);
  // A picture is only ever one the owner has stored; PI names it by its revision and never sends or reads its bytes.
  const namedPictureProblem = await backdropPictureProblem(request.server.appearanceBackdrop, patch.appearance?.['backdrop-image']);
  if (namedPictureProblem) throw new ToolRefusal(namedPictureProblem.error);
  // Removing or replacing the saved picture deletes the owner's stored copy, so it follows the existing DELETE rule:
  // never from a background check, and through the same owner interaction as any other PI delete.
  const removal = backdropPictureRemoved(current.appearance['backdrop-image'], patch.appearance);
  if (removal && isPiWake(request)) {
    throw new ToolRefusal('A background check never deletes Dan’s saved backdrop picture. Nothing was changed.');
  }
  const save = async () => {
    signal.throwIfAborted();
    const latest = await readSettings(store, catalogue);
    const acceptedPatch = validateSettingsPatch(value, catalogue, latest);
    if (!acceptedPatch) throw new ToolRefusal(settingsPatchRefusal(value, catalogue, latest));
    const pictureProblem = await backdropPictureProblem(request.server.appearanceBackdrop, acceptedPatch.appearance?.['backdrop-image']);
    if (pictureProblem) throw new ToolRefusal(pictureProblem.error);
    // A removal that was not the one authorised above, because the saved picture changed meanwhile, is not carried out.
    const removed = backdropPictureRemoved(latest.appearance['backdrop-image'], acceptedPatch.appearance);
    if (removed !== null && removed !== removal) throw new ToolRefusal('The saved backdrop picture changed. Nothing was changed.');
    const embeddingModelChanged = acceptedPatch.roles?.embedding?.model !== undefined &&
      acceptedPatch.roles.embedding.model !== latest.roles.embedding.model;
    let workMirrorChanged: boolean;
    for (let attempt = 0; ; attempt += 1) {
      const plan = acceptedPatch.calendar?.workMirrorEmail !== undefined
        ? await planWorkMirrorEmailChange(store, latest.calendar.workMirrorEmail, acceptedPatch.calendar.workMirrorEmail)
        : undefined;
      try {
        signal.throwIfAborted();
        await store.write(acceptedPatch, undefined, undefined, undefined, plan?.writes);
        workMirrorChanged = plan?.runBackground ?? false;
        break;
      } catch (error) {
        if (!(error instanceof InternalSettingConflict) || attempt >= 4) throw error;
      }
    }
    publishSettingsChanged(request.server);
    if (changesFactoryLabelColours(acceptedPatch.appearance)) request.server.onFactoryColoursChanged?.();
    if (embeddingModelChanged) await request.server.onEmbeddingModelChanged?.(request.server.backgroundJobs);
    if (workMirrorChanged) await request.server.onCalendarWorkMirrorChanged?.(request.server.backgroundJobs);
    const saved = await readSettings(store, catalogue);
    if (acceptedPatch.appearance && Object.keys(acceptedPatch.appearance).some((key) => key.startsWith('backdrop'))) {
      await pruneAfterBackdropSave(request.server.appearanceBackdrop, saved.appearance['backdrop-image'], removed,
        () => request.log.warn('appearance.backdrop_prune_failed'));
    }
    return saved;
  };

  const actionSummary = [summary, removal ? 'Remove your saved backdrop picture.' : null].filter(Boolean).join(' ');
  return { save, patch, removal, actionSummary, read: () => readSettings(store, catalogue) };
}

export async function applySettingsPatch(request: FastifyRequest, value: unknown, signal: AbortSignal) {
  const { save, removal, actionSummary } = await prepareSettingsPatch(request, value, signal);
  if (!actionSummary) return save();
  const notifications = request.server.ownerInteractions;
  if (!notifications) throw new ToolRefusal('Action execution is unavailable; no settings were changed.');
  return notifications.runRequested(removal ? 'delete' : 'other', actionSummary, save, signal);
}

export const getCurrentLocationTool: JarvisTool = {
  name: 'get_current_location',
  description: 'Answer an owner request for their current location using a fresh, precise fix from the connected iPhone. Give the returned street address when available, otherwise give the coordinates. Use accuracyMeters to express the uncertainty. If the phone cannot get a fix, explain the reported reason. For nearby places or directions, use apple_maps.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  sensitive: true,
  execution: { defaultEffect: 'read' },
  async execute(_input, request, signal) {
    if (request.jarvisPi !== 'turn') throw new ToolRefusal('Request your current location in chat or voice.');
    return request.server.workspaceCommands.currentLocation(request.server.ownerObjectId, signal);
  },
};

function maskEmailAddress(email: string): string {
  const clean = receiptName(email, 254);
  if (!clean) return '***';
  const at = clean.lastIndexOf('@');
  if (at <= 0 || at === clean.length - 1) return '***';
  const local = clean.slice(0, at);
  const domain = clean.slice(at + 1);
  const visible = local.length > 1 ? Array.from(local)[0] ?? '' : '';
  return `${visible}***@${domain}`;
}

const updateSettingsReceipt: ToolReceipt = {
  intent(input) {
    const patch = isRecord(input.settings) ? input.settings : undefined;
    const keys = patch ? Object.keys(patch) : [];
    const calendar = patch && isRecord(patch.calendar) ? patch.calendar : undefined;
    if (keys.length === 1 && keys[0] === 'calendar' && calendar) {
      const hasMirror = Object.hasOwn(calendar, 'workMirrorEmail') || Object.hasOwn(calendar, 'workMirrorPrivate');
      const hasAlerts = Object.hasOwn(calendar, 'eventAlerts');
      if (hasMirror && !hasAlerts) return 'update your work calendar mirror setting';
      if (hasAlerts && !hasMirror) return 'update your calendar event alerts setting';
      if (hasMirror && hasAlerts) return 'update your calendar mirror and event alert settings';
    }
    return 'update your Jarvis settings';
  },
  changed(result, input) {
    const saved = isRecord(result.settings) ? result.settings : undefined;
    const requested = isRecord(input.settings) ? input.settings : undefined;
    if (!saved || !requested) return undefined;

    const lines: string[] = [];
    const requestedCalendar = isRecord(requested.calendar) ? requested.calendar : undefined;
    const savedCalendar = isRecord(saved.calendar) ? saved.calendar : undefined;
    let calendarHandled = false;
    let otherRequested = Object.keys(requested).some((key) => key !== 'calendar' && Object.hasOwn(saved, key) && saved[key] !== undefined);

    if (requestedCalendar && savedCalendar) {
      if (Object.hasOwn(requestedCalendar, 'workMirrorEmail') && typeof requestedCalendar.workMirrorEmail === 'string' &&
          typeof savedCalendar.workMirrorEmail === 'string' &&
          savedCalendar.workMirrorEmail.trim().toLowerCase() === requestedCalendar.workMirrorEmail.trim().toLowerCase()) {
        calendarHandled = true;
        lines.push(savedCalendar.workMirrorEmail.trim()
          ? `Work calendar mirror is on for ${maskEmailAddress(savedCalendar.workMirrorEmail)}.`
          : 'Work calendar mirror is off.');
      }
      if (Object.hasOwn(requestedCalendar, 'workMirrorPrivate') && typeof requestedCalendar.workMirrorPrivate === 'boolean' &&
          savedCalendar.workMirrorPrivate === requestedCalendar.workMirrorPrivate) {
        calendarHandled = true;
        lines.push(`Work calendar mirror private visibility is ${savedCalendar.workMirrorPrivate ? 'on' : 'off'}.`);
      }
      if (Object.hasOwn(requestedCalendar, 'eventAlerts') && typeof requestedCalendar.eventAlerts === 'boolean' &&
          savedCalendar.eventAlerts === requestedCalendar.eventAlerts) {
        calendarHandled = true;
        lines.push(`Event alerts are ${savedCalendar.eventAlerts ? 'on' : 'off'}.`);
      }
      const hasOtherCalendarKey = Object.keys(requestedCalendar).some((key) =>
        key !== 'workMirrorEmail' && key !== 'workMirrorPrivate' && key !== 'eventAlerts' &&
        Object.hasOwn(savedCalendar, key) && savedCalendar[key] !== undefined);
      if (hasOtherCalendarKey) otherRequested = true;
    }

    if (calendarHandled) {
      return otherRequested ? `${lines.join(' ')} Other Jarvis settings were updated.` : lines.join(' ');
    }
    return otherRequested ? 'Updated your Jarvis settings.' : undefined;
  },
};

// A tool reads the same assignment it can change. Never present the Advanced
// runtime's saved values as a fallback for an unreadable serving assignment.
function chatView(settings: Awaited<ReturnType<typeof readSettings>>, assignment: Pick<PiSettings, 'model' | 'reasoningEffort'> | undefined) {
  const other = without(settings, 'jarvis');
  const roles = without(settings.roles, 'chat');
  if (!assignment) return { ...other, roles };
  const { model, reasoningEffort } = assignment;
  return { ...other, jarvis: { model, reasoning: reasoningEffort }, roles: { ...roles, chat: { model, reasoningEffort } } };
}

function without<T extends object, K extends keyof T>(value: T, key: K): Omit<T, K> {
  const copy: Partial<T> = { ...value };
  delete copy[key];
  return copy as Omit<T, K>;
}

export const getSettingsTool: JarvisTool = {
  name: 'get_settings',
  description: 'Read non-secret settings and valid options before updates. Use the calendar area for work calendar mirror (calendar.workMirrorEmail, calendar.workMirrorPrivate) and phone event alerts (calendar.eventAlerts). Use the aboutMe or identity area in an owner turn for recent profile changes and their sources. The location area reports only the last passive approximate observation and its time. The read-only Home briefing rules (options.homeBriefingFixed) come in full with the homeBriefing area; the all-areas read holds only a pointer to them and the notice about a withheld instruction. Use get_current_location for the current position.',
  inputSchema: getSettingsSchema,
  sensitive: true,
  async execute(input, request, signal) {
    const store = request.server.settingsStore;
    const area = isObject(input) ? input.area : undefined;
    if (area === 'location') return readDeviceLocation(store ?? undefined, new Date(), signal);
    if (!store) throw new ToolRefusal('Settings are unavailable.');
    const catalogue = area === undefined || area === 'roles'
      ? await readCatalogueWithCodex(request.server.modelCatalogue, request.server.codexModelCatalogue)
      : await request.server.modelCatalogue.read();
    const stored = await readSettings(store, catalogue);
    const options = settingsOptionsForCatalogue(catalogue, request.server.runtimeModelAssignments?.(), stored);
    let fields = settingsFieldsForCatalogue(catalogue, stored);
    const current = area === undefined || area === 'roles'
      ? await request.server.piSettings?.read(signal).catch(() => undefined) : undefined;
    signal.throwIfAborted();
    const chat = isPiSettings(current) ? current : undefined;
    const settings = chatView(stored, chat);
    options.jarvisModels = chat?.models ?? [];
    if (chat) options.roles.chat = { models: chat.models, reasoningEffortsByModel: chat.reasoningEffortsByModel };
    else delete options.roles.chat;
    fields = fields.filter(field => {
      if (!field.path.startsWith('jarvis.') && !field.path.startsWith('roles.chat.')) return true;
      if (!chat) return false;
      field.allowedValues = field.path.endsWith('.model') ? chat.models : chat.reasoningEffortsByModel[chat.model] ?? [];
      return true;
    });
    const optionKeys = {
      roles: ['roles', 'reasoningEfforts', 'jarvisModels', 'codexModels', 'codexReasoningEfforts', 'copilotModels', 'copilotReasoningEfforts', 'taskOnlyModels'],
      voice: [],
      memory: ['memorySettings'],
      calendar: [],
      timeouts: ['timeoutSettings'],
      appearance: ['themes', 'backgrounds', 'themeMotions', 'themeDensities'],
      personality: ['personalityResponseStyles'],
      identity: [],
      aboutMe: [],
      homeBrief: [],
      homeBriefing: ['homeBriefingFixed'],
      decisions: ['decisionProviders', 'decisionProviderModels'],
    } as const;
    if (area === undefined) {
      // The full Home briefing rules are long and come with area homeBriefing; a short pointer keeps the all-areas read under the call_tool size limit and still says where they are.
      const { homeBriefingFixed, ...rest } = options;
      const pointer = { read: 'Call get_settings with area homeBriefing for the fixed Home rules, what the code checks and how your instruction is sent.', notice: homeBriefingFixed.notice };
      return { settings, options: { ...rest, homeBriefingFixed: pointer }, fields };
    }
    if (typeof area !== 'string' || !Object.hasOwn(optionKeys, area)) {
      throw new ToolRefusal(`Invalid area. Valid values: ${Object.keys(optionKeys).join(', ')}.`);
    }
    const selectedArea = area as keyof typeof optionKeys;
    const profileField = selectedArea === 'aboutMe' ? 'about_me' : selectedArea === 'identity' ? 'soul' : undefined;
    const profileHistory = profileField && request.jarvisPi === 'turn' && store.readProfileHistory
      ? (await store.readProfileHistory()).filter(entry => entry.field === profileField)
        .slice(0, 3).map(entry => ({ ...entry, content: hasCredentialMarker(entry.content) ? '' : entry.content }))
      : undefined;
    return {
      settings: { [selectedArea]: settings[selectedArea] },
      ...(profileHistory ? { profileHistory } : {}),
      options: Object.fromEntries(optionKeys[selectedArea].map((key) => [key, options[key as keyof typeof options]])),
      fields: fields.filter((field) => field.path.startsWith(`${selectedArea}.`)),
    };
  },
};

// Split only the serving assignment. Keep every other role and field on the regular
// validation, DELETE, transaction and post-save path. Explicit roles override aliases.
function splitChat(patch: Record<string, unknown>) {
  const other = { ...patch };
  const chat: { model?: string; reasoning?: string } = {};
  function merge(pair: unknown, effort: 'reasoning' | 'reasoningEffort') {
    if (!isObject(pair) || !Object.keys(pair).length ||
        Object.keys(pair).some(key => (key !== 'model' && key !== effort) || typeof pair[key] !== 'string')) {
      throw new ToolRefusal('Provide a supported Chat model or reasoning level.');
    }
    if (typeof pair.model === 'string') chat.model = pair.model;
    if (typeof pair[effort] === 'string') chat.reasoning = pair[effort];
  }
  if (Object.hasOwn(other, 'jarvis')) {
    merge(other.jarvis, 'reasoning');
    delete other.jarvis;
  }
  if (isObject(other.roles) && Object.hasOwn(other.roles, 'chat')) {
    const { chat: pair, ...roles } = other.roles;
    merge(pair, 'reasoningEffort');
    if (Object.keys(roles).length) other.roles = roles;
    else delete other.roles;
  }
  return { chat, other };
}

type StoredSettings = Awaited<ReturnType<typeof readSettings>>;
type ChatPlan = Awaited<ReturnType<typeof prepareChatAssignment>>;

// Compare effective settings, including normalized aliases and cleared overrides.
// Only validated field names can appear in the error, never private values.
function verifyCombined(chat: ChatPlan, patch: SettingsPatch, serving: PiSettings | undefined,
  stored: StoredSettings | undefined, interrupted: boolean) {
  const matches: string[] = [], differs: string[] = [], unknown: string[] = [];
  function check(path: string, expected: unknown, actual: unknown, known: boolean) {
    if (isObject(expected) && (path.startsWith('roles.') || path === 'personality.modeInstructions')) {
      for (const [key, value] of Object.entries(expected)) {
        check(path + '.' + key, value, isObject(actual) ? actual[key] : undefined, known);
      }
      return;
    }
    if (!known) unknown.push(path);
    else if (isDeepStrictEqual(expected, actual) || (expected === null && actual === undefined)) matches.push(path);
    else differs.push(path);
  }
  check('Chat model', chat.model, serving?.model, !!serving);
  check('Chat reasoning', chat.reasoningEffort, serving?.reasoningEffort, !!serving);
  for (const [area, fields] of Object.entries(patch)) {
    const current: unknown = stored?.[area as keyof StoredSettings];
    for (const [key, value] of Object.entries(fields)) {
      check(area + '.' + key, value, isObject(current) ? current[key] : undefined, !!stored);
    }
  }
  if (!interrupted && !differs.length && !unknown.length) return;
  const detail = [
    differs.length && 'Different now: ' + differs.join(', '),
    unknown.length && 'Unverified: ' + unknown.join(', '),
    matches.length && 'Matches now: ' + matches.join(', '),
  ].filter(Boolean).join('. ');
  throw new ToolFailure('Combined save incomplete or unconfirmed. ' +
    (detail.length > 390 ? detail.slice(0, 387) + '…' : detail) + '. Review Settings before retrying.',
    { outcomeUnknown: true });
}

async function updateWithChat(request: FastifyRequest, patch: Record<string, unknown>, signal: AbortSignal) {
  const { chat: input, other } = splitChat(patch);
  const stored = Object.keys(other).length ? await prepareSettingsPatch(request, other, signal) : undefined;
  const chat = await prepareChatAssignment(request, input, signal);
  if (!stored) {
    const current = await readSettings(chat.settingsStore, await request.server.modelCatalogue.read());
    const saved = await chat.ownerInteractions.runRequested('other', chat.summary, chat.save, signal);
    return { settings: chatView(current, saved) };
  }

  // One owner interaction covers both writes. A stale assignment stops before any SQL
  // change. The SQL conflict loop cannot repeat the serving change.
  const summary = [chat.summary, stored.actionSummary].filter(Boolean).join(' ');
  return chat.ownerInteractions.runRequested(stored.removal ? 'delete' : 'other', summary, async () => {
    let serving: PiSettings | undefined;
    let settings: StoredSettings;
    try {
      serving = await chat.save();
      settings = await stored.save();
    } catch (error) {
      if (!serving && !(error instanceof ToolFailure && error.outcomeUnknown)) throw error;
      // Either write could have committed despite a lost response. Read only, never
      // compensate or replay. Stop also precludes starting new reads.
      const [live, current] = signal.aborted ? [] : await Promise.all([
        chat.read().catch(() => undefined),
        stored.read().catch(() => undefined),
      ]);
      verifyCombined(chat, stored.patch, isPiSettings(live) ? live : undefined, current, true);
      throw error;
    }
    verifyCombined(chat, stored.patch, serving, settings, false);
    return { settings: chatView(settings, serving) };
  }, signal);
}

export const updateSettingsTool: JarvisTool = {
  name: 'update_settings',
  description: 'Update supported non-secret Jarvis settings; read get_settings first when unsure of fields or values. Use calendar.workMirrorEmail for the owner’s work email address (empty string disables it): the work calendar mirror invites that address to eligible personal primary-calendar events so the work calendar shows him busy (calendar.workMirrorPrivate, default true, marks them private) and never reads the work calendar or work mail. When the owner gives a work email without saying what for, either set calendar.workMirrorEmail or ask one short question first before saving it anywhere, and never say the mirror is saved unless this tool wrote calendar.workMirrorEmail. First save or changing calendar.workMirrorEmail triggers a bounded backfill sending invitations for up to 100 upcoming eligible events per pass (and update mail to any other guests on those events), so tell the owner what will happen. Use calendar.eventAlerts (boolean, default false) to turn calendar event alerts on or off: event alerts are iPhone push notifications shortly before a calendar event, not email and unrelated to the work email address. Execute requested model-role and vision-budget changes directly.',
  inputSchema: updateSettingsSchema,
  sensitive: true,
  receipt: updateSettingsReceipt,
  async execute(input, request, signal) {
    if (!isObject(input) || !isObject(input.settings) || Object.keys(input).some((key) => key !== 'settings')) {
      throw new ToolRefusal('Provide a settings object with supported keys and values.');
    }
    const patch = input.settings;
    if (Object.hasOwn(patch, 'jarvis') || (isObject(patch.roles) && Object.hasOwn(patch.roles, 'chat'))) {
      return updateWithChat(request, patch, signal);
    }
    const settings = await applySettingsPatch(request, patch, signal);
    // Keep an unrelated save independent of live provider reads. Only include a previously verified assignment.
    const active = request.server.piSettings?.activeSelection();
    return { settings: chatView(settings, active?.version ? { model: active.model, reasoningEffort: active.effort } : undefined) };
  },
};

export const updateProfileTool: JarvisTool = {
  name: 'update_profile',
  description: 'Update Jarvis Soul and/or Dan About me during an interactive Dan turn. Preserve existing meaning and cite the current Dan message. Do not put the owner’s work email address in About me: use update_settings (calendar.workMirrorEmail) for the work calendar mirror instead. Set interview to false when Dan asks to stop morning profile questions, and true only if he asks to resume. Never call this from a background wake.',
  inputSchema: {
    type: 'object', minProperties: 1, additionalProperties: false,
    properties: {
      soul: { type: 'string', maxLength: 3_000 },
      aboutMe: { type: 'string', maxLength: 3_000 },
      interview: { type: 'boolean', description: 'Whether morning get-to-know-you questions are allowed.' },
    },
  },
  sensitive: true,
  execution: { defaultEffect: 'action' },
  async execute(input, request) {
    if (request.jarvisPi !== 'turn' || !isObject(input) ||
        !Object.keys(input).length || Object.entries(input).some(([key, value]) => {
          if (key === 'interview') return typeof value !== 'boolean';
          return (key !== 'soul' && key !== 'aboutMe') || typeof value !== 'string';
        })) {
      throw new ToolRefusal('Update Soul or About me only in a Dan chat or voice turn, using bounded text. Nothing changed.');
    }
    const header = request.headers['x-jarvis-message-id'];
    const sourceMessageId = typeof header === 'string' ? header : request.jarvisMemorySourceMessageId;
    if (typeof sourceMessageId !== 'string' || !/^[1-9][0-9]{0,18}$/u.test(sourceMessageId) || BigInt(sourceMessageId) > 9_223_372_036_854_775_807n) {
      throw new ToolRefusal('There is no stored Dan message to verify this profile change against. Nothing changed.');
    }
    const store = request.server.settingsStore;
    if (!store) throw new ToolRefusal('Settings are unavailable. Nothing changed.');
    const aboutMe = {
      ...(typeof input.aboutMe === 'string' ? { text: input.aboutMe } : {}),
      ...(typeof input.interview === 'boolean' ? { interview: input.interview } : {}),
    };
    const patch = validateSettingsPatch({
      ...(typeof input.soul === 'string' ? { identity: { description: input.soul } } : {}),
      ...(Object.keys(aboutMe).length ? { aboutMe } : {}),
    });
    if (!patch) throw new ToolRefusal('Use valid profile text or set the morning questions preference. Nothing changed.');
    await store.write(patch, undefined, undefined, { changedBy: 'pi_turn', sourceMessageId });
    publishSettingsChanged(request.server);
    const changed = [
      typeof input.soul === 'string' ? 'Soul' : '',
      typeof input.aboutMe === 'string' ? 'About me' : '',
      typeof input.interview === 'boolean' ? 'Morning questions' : '',
    ].filter(Boolean);
    return { updated: changed, sourceMessageId };
  },
};
