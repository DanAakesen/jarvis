import { isPiSettings, isPiSettingsUpdate, type PiSettings } from '@jarvis/contracts';
import type { FastifyRequest } from 'fastify';
import { readBrainRoute } from '../pi/brain/route.js';
import { PiSettingsError } from '../pi/settings.js';
import { isPiCall } from './pi-authority.js';
import { ToolFailure, ToolRefusal, type JarvisTool } from './tool-registry.js';

interface SetJarvisModelInput {
  model?: string;
  reasoning?: string;
}

// The normal conversation uses the serving agent. The generic Settings endpoint keeps
// the older agent's role for the explicit Advanced controls on existing clients.
export async function prepareChatAssignment(request: FastifyRequest, input: SetJarvisModelInput, signal: AbortSignal) {
  const { piSettings, ownerInteractions, settingsStore, ownerObjectId } = request.server;
  const owner = request.principal?.objectId.toLowerCase() === ownerObjectId.toLowerCase();
  if (request.jarvisPi === 'wake' || (!owner && !isPiCall(request))) {
    throw new ToolRefusal('Change the Chat model in an owner Chat or Voice turn.');
  }
  if (!settingsStore || !piSettings || !ownerInteractions) throw new ToolRefusal('Chat settings are unavailable.');
  signal.throwIfAborted();
  const route = await readBrainRoute(settingsStore);
  if (!route) throw new ToolRefusal('Could not verify which assignment handles proactive checks.');
  const current = await piSettings.read({ fresh: true, signal }).catch(() => undefined);
  signal.throwIfAborted();
  if (!isPiSettings(current)) throw new ToolRefusal('The serving Chat assignment could not be verified.');
  const model = input.model === undefined ? current.model : input.model;
  const reasoningEffort = input.reasoning === undefined ? current.reasoningEffort : input.reasoning;
  const change = { model, reasoningEffort, expectedVersion: current.version };
  if (!isPiSettingsUpdate(change) || !current.models.includes(model) ||
      !current.reasoningEffortsByModel[model]?.includes(reasoningEffort)) {
    throw new ToolRefusal('Choose a model and reasoning level offered together in Settings > Models.');
  }
  const scope = route.route === 'legacy' ? 'Chat, Voice handoffs and proactive checks' : 'Chat and Voice handoffs';
  const summary = 'Change ' + scope + ' to ' + model + ' with ' + reasoningEffort + ' reasoning.';
  const save = async () => {
    const latest = await readBrainRoute(settingsStore);
    signal.throwIfAborted();
    if (!latest || latest.epoch !== route.epoch || latest.route !== route.route) {
      throw new ToolRefusal('The assignment changed. Refresh Settings before trying again.');
    }
    // Same version check, pin and serving-definition readback as PATCH /settings/pi.
    // Never replay an uncertain write. A saved pair must match both requested fields.
    let saved: PiSettings | undefined;
    try {
      saved = await piSettings.update(change, signal);
    } catch (error) {
      if (error instanceof PiSettingsError && (error.statusCode === 400 || error.statusCode === 409)) {
        throw new ToolRefusal(error.message);
      }
    }
    if (!isPiSettings(saved) || saved.model !== model || saved.reasoningEffort !== reasoningEffort) {
      throw new ToolFailure('Could not verify the Chat model change. Check Settings > Models before trying again.',
        { outcomeUnknown: true });
    }
    return saved;
  };
  return { ownerInteractions, settingsStore, summary, model, reasoningEffort, save,
    read: () => piSettings.read({ fresh: true, signal }) };
}

export const setJarvisModelTool: JarvisTool = {
  name: 'set_jarvis_model',
  description: 'Compatibility alias for update_settings: set the chat model or reasoning for the next chat or Danish voice session. Use when Dan asks to switch the chat model or its reasoning level.',
  inputSchema: {
    type: 'object',
    properties: {
      model: { type: 'string', minLength: 1, maxLength: 100 },
      reasoning: { type: 'string', minLength: 1, maxLength: 32 },
    },
    anyOf: [{ required: ['model'] }, { required: ['reasoning'] }],
    additionalProperties: false,
  },
  sensitive: true,
  execute: async (input, request, signal) => {
    const chat = await prepareChatAssignment(request, input as SetJarvisModelInput, signal);
    const saved = await chat.ownerInteractions.runRequested('other', chat.summary, chat.save, signal);
    return { model: saved.model, reasoning: saved.reasoningEffort, applies: 'next Chat turn and Voice handoff', changed: true };
  },
};
