import { modelRoles } from '@jarvis/contracts';
import type { FastifyRequest } from 'fastify';
import {
  publishSettingsChanged, readSettings, settingsFieldsForCatalogue, settingsOptionsForCatalogue, settingsPatchRefusal,
  validateSettingsPatch, type SettingsPatch,
} from './settings.js';
import { ToolRefusal, type JarvisTool } from './tool-registry.js';
import { readDeviceLocation } from '../proactive/sources/location.js';

const getSettingsSchema = {
  type: 'object',
  properties: {
    area: { type: 'string', enum: ['identity', 'aboutMe', 'roles', 'voice', 'research', 'memory', 'timeouts', 'appearance', 'personality', 'decisions', 'homeBrief', 'location'] },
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
  if (isObject(value) && Object.hasOwn(value, 'xWatchlist')) {
    throw new ToolRefusal('Use proactive_x_watch to add people or topics on X.');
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
    publishSettingsChanged(request.server);
    if (embeddingModelChanged) await request.server.onEmbeddingModelChanged?.(request.server.backgroundJobs);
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
  description: 'Read non-secret settings and valid options before updates. The location area reports only the last passive approximate observation and its time. Use get_current_location for the current position.',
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
      timeouts: ['timeoutSettings'],
      appearance: ['themes', 'backgrounds', 'themeMotions', 'themeDensities'],
      personality: ['personalityTones', 'personalityResponseStyles'],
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
    return {
      settings: { [selectedArea]: settings[selectedArea] },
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
