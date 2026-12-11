import { modelRoles } from '@jarvis/contracts';
import type { FastifyRequest } from 'fastify';
import {
  publishSettingsChanged, readSettings, settingsFieldsForCatalogue, settingsOptionsForCatalogue, settingsPatchRefusal,
  validateSettingsPatch, type SettingsPatch,
} from './settings.js';
import { ToolRefusal, type JarvisTool } from './tool-registry.js';
import { hasCredentialMarker } from './memory-policy.js';
import { recordWorkMirrorEmailChange } from '../google/calendar-mirror.js';
import { readDeviceLocation } from '../proactive/sources/location.js';

const getSettingsSchema = {
  type: 'object',
  properties: {
    area: { type: 'string', enum: ['identity', 'aboutMe', 'roles', 'voice', 'research', 'memory', 'calendar', 'timeouts', 'appearance', 'personality', 'decisions', 'homeBrief', 'location'] },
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

export async function applySettingsPatch(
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
  const catalogue = await request.server.modelCatalogue.read();
  const current = await readSettings(store, catalogue);
  const patch = validateSettingsPatch(value, catalogue, current);
  if (!patch) throw new ToolRefusal(settingsPatchRefusal(value, catalogue, current));

  const summary = confirmationSummary(patch);
  const save = async () => {
    signal.throwIfAborted();
    const latest = await readSettings(store, catalogue);
    const acceptedPatch = validateSettingsPatch(value, catalogue, latest);
    if (!acceptedPatch) throw new ToolRefusal(settingsPatchRefusal(value, catalogue, latest));
    const embeddingModelChanged = acceptedPatch.roles?.embedding?.model !== undefined &&
      acceptedPatch.roles.embedding.model !== latest.roles.embedding.model;
    await store.write(acceptedPatch);
    const workMirrorChanged = acceptedPatch.calendar?.workMirrorEmail !== undefined
      ? await recordWorkMirrorEmailChange(store, latest.calendar.workMirrorEmail, acceptedPatch.calendar.workMirrorEmail)
      : false;
    publishSettingsChanged(request.server);
    if (embeddingModelChanged) await request.server.onEmbeddingModelChanged?.(request.server.backgroundJobs);
    if (workMirrorChanged) await request.server.onCalendarWorkMirrorChanged?.(request.server.backgroundJobs);
    return readSettings(store, catalogue);
  };

  if (!summary) return save();
  const notifications = request.server.ownerInteractions;
  if (!notifications) throw new ToolRefusal('Action execution is unavailable; no settings were changed.');
  return notifications.runRequested('other', summary, save, signal);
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

export const getSettingsTool: JarvisTool = {
  name: 'get_settings',
  description: 'Read non-secret settings and valid options before updates. Use the aboutMe or identity area in an owner turn for recent profile changes and their sources. The location area reports only the last passive approximate observation and its time. Use get_current_location for the current position.',
  inputSchema: getSettingsSchema,
  sensitive: true,
  async execute(input, request, signal) {
    const store = request.server.settingsStore;
    const area = isObject(input) ? input.area : undefined;
    if (area === 'location') return readDeviceLocation(store ?? undefined, new Date(), signal);
    if (!store) throw new ToolRefusal('Settings are unavailable.');
    const catalogue = await request.server.modelCatalogue.read();
    const settings = await readSettings(store, catalogue);
    const options = settingsOptionsForCatalogue(catalogue);
    const fields = settingsFieldsForCatalogue(catalogue, settings);
    const optionKeys = {
      roles: ['roles', 'reasoningEfforts', 'jarvisModels', 'codexModels', 'codexReasoningEfforts', 'copilotModels', 'copilotReasoningEfforts'],
      voice: [],
      research: ['researchDepths', 'researchSettings'],
      memory: ['memorySettings'],
      calendar: [],
      timeouts: ['timeoutSettings'],
      appearance: ['themes', 'backgrounds', 'themeMotions', 'themeDensities'],
      personality: ['personalityResponseStyles'],
      identity: [],
      aboutMe: [],
      homeBrief: [],
      decisions: ['decisionProviders'],
    } as const;
    if (area === undefined) return { settings, options, fields };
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

export const updateSettingsTool: JarvisTool = {
  name: 'update_settings',
  description: 'Update supported non-secret Jarvis settings; read get_settings first when unsure of fields or values. Execute requested model-role and vision-budget changes directly.',
  inputSchema: updateSettingsSchema,
  sensitive: true,
  async execute(input, request, signal) {
    if (!isObject(input) || !isObject(input.settings) || Object.keys(input).some((key) => key !== 'settings')) {
      throw new ToolRefusal('Provide a settings object with supported keys and values.');
    }
    const settings = await applySettingsPatch(request, input.settings, signal);
    return { settings };
  },
};

export const updateProfileTool: JarvisTool = {
  name: 'update_profile',
  description: 'Update Jarvis Soul and/or Dan About me during an interactive Dan turn. Preserve existing meaning and cite the current Dan message. Set interview to false when Dan asks to stop morning profile questions, and true only if he asks to resume. Never call this from a background wake.',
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
