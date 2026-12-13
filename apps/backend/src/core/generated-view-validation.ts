import type { FastifyInstance } from 'fastify';

export function trustedBlobHostFromEnvironment(): string | undefined {
  const account = process.env.TASK_EVENT_ARCHIVE_STORAGE_ACCOUNT;
  return account && /^[a-z0-9]{3,24}$/.test(account) ? `${account}.blob.core.windows.net` : undefined;
}

export function generatedViewValidationOptions(app: FastifyInstance) {
  const trustedBlobHost = trustedBlobHostFromEnvironment();
  return {
    ...(trustedBlobHost ? { trustedBlobHost } : {}),
    registeredTools: app.jarvisTools.list().map(({ name }) => name),
  };
}

/** Apple Maps data is resolved on the iPhone; only apple_maps creates the corresponding card. */
export function appleMapsGuidance(input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  if ('operation' in input && input.operation === 'apple-maps') return 'Use apple_maps for a lookup on the iPhone.';
  const source = 'type' in input && input.type === 'view' && 'data' in input ? input.data : input;
  if (source && typeof source === 'object' && 'view' in source && source.view && typeof source.view === 'object' &&
      'renderer' in source.view && source.view.renderer === 'map') return 'Use apple_maps to show places and routes returned by the iPhone.';
  return undefined;
}

/**
 * A window or a block is for a visual. Prose is spoken in Voice and written as the reply in Chat, so a model-made text view is
 * refused before anything is shown, and the refusal says so: the model then answers in words and never claims a window it did not
 * get. Jarvis's own presentations (Health, browser progress) do not come through the model's tools and are not affected.
 */
export function proseViewGuidance(input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const source = 'type' in input && input.type === 'view' && 'data' in input ? input.data : input;
  if (!source || typeof source !== 'object' || !('view' in source) || !source.view || typeof source.view !== 'object' ||
      !('renderer' in source.view) || source.view.renderer !== 'text') return undefined;
  return 'Nothing was shown, and this refusal is final for these words: a window or block is for a visual, never for prose. ' +
    'Do not retry them in another view (detail, list, status, table, HTML or any other). Give the answer now in words, spoken ' +
    'in Voice or written in the typed reply, and do not say anything is on screen. Only a real visual of values from a tool ' +
    'result belongs on screen, such as a line chart of the hourly temperatures that weather returns with hourly true.';
}
