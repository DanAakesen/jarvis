/**
 * Bounded classification of a MAI Realtime `error` / `...transcription.failed` frame.
 *
 * Every field is either absent, one value from a fixed list, or `other`. Provider text (message), identifiers
 * (event_id, item_id), audio and arbitrary strings are never copied, so the result is safe to log.
 */
export const MAI_ERROR_TYPES = [
  'invalid_request_error', 'server_error', 'authentication_error', 'permission_error', 'rate_limit_error',
  'not_found_error', 'error', 'invalid_request', 'internal_error', 'other',
] as const;

export const MAI_ERROR_CODES = [
  'invalid_value', 'invalid_type', 'invalid_model', 'invalid_audio', 'invalid_event', 'invalid_json',
  'invalid_request', 'invalid_parameter', 'missing_required_parameter', 'unknown_parameter', 'unsupported_value',
  'unsupported_parameter', 'unsupported_format', 'unsupported_audio_format', 'unsupported_language',
  'unsupported_sample_rate', 'model_not_found', 'deployment_not_found', 'deployment_not_ready',
  'authentication_failed', 'unauthorized', 'forbidden', 'permission_denied', 'access_denied', 'invalid_api_key',
  'rate_limit_exceeded', 'quota_exceeded', 'session_not_found', 'session_expired', 'session_update_not_allowed',
  'input_audio_buffer_commit_empty', 'server_error', 'internal_error', 'service_unavailable', 'timeout', 'other',
] as const;

export const MAI_ERROR_PARAMS = [
  'session', 'session.type', 'session.audio', 'session.audio.input', 'session.audio.input.format',
  'session.audio.input.format.type', 'session.audio.input.format.rate', 'session.audio.input.transcription',
  'session.audio.input.transcription.model', 'session.audio.input.transcription.language',
  'session.audio.input.turn_detection', 'session.audio.input.noise_reduction', 'event_id', 'type', 'audio', 'other',
] as const;

export const MAI_ERROR_STATUSES = [
  '400', '401', '403', '404', '408', '409', '422', '429', '500', '502', '503', '504', 'other',
] as const;

export type MaiErrorType = (typeof MAI_ERROR_TYPES)[number];
export type MaiErrorCode = (typeof MAI_ERROR_CODES)[number];
export type MaiErrorParam = (typeof MAI_ERROR_PARAMS)[number];
export type MaiErrorStatus = (typeof MAI_ERROR_STATUSES)[number];

export interface MaiProviderErrorClass {
  readonly errorType?: MaiErrorType;
  readonly errorCode?: MaiErrorCode;
  readonly param?: MaiErrorParam;
  readonly status?: MaiErrorStatus;
}

function pick<T extends string>(allowed: readonly T[], value: unknown): T | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof text !== 'string' || text.length > 120) return allowed.includes('other' as T) ? ('other' as T) : undefined;
  const normalised = text.toLowerCase();
  return allowed.find((entry) => entry === normalised) ?? ('other' as T);
}

export function classifyMaiProviderError(event: Record<string, unknown>): MaiProviderErrorClass {
  const body = typeof event.error === 'object' && event.error !== null && !Array.isArray(event.error)
    ? event.error as Record<string, unknown> : event;
  const rawParam = typeof body.param === 'string' ? body.param.replace(/\[\d+\]/gu, '') : body.param;
  // A flat frame's own `type` is the envelope name, not an error class.
  const errorType = pick(MAI_ERROR_TYPES, body === event ? undefined : body.type);
  const errorCode = pick(MAI_ERROR_CODES, body.code);
  const param = pick(MAI_ERROR_PARAMS, rawParam);
  const status = pick(MAI_ERROR_STATUSES, body.status ?? body.status_code);
  return {
    ...(errorType ? { errorType } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(param ? { param } : {}),
    ...(status ? { status } : {}),
  };
}

/** Flat, log-safe fields for a classified provider error. */
export function maiProviderErrorLogFields(error: MaiProviderErrorClass | undefined): Record<string, string> {
  if (!error) return {};
  return {
    ...(error.errorType ? { providerErrorType: error.errorType } : {}),
    ...(error.errorCode ? { providerErrorCode: error.errorCode } : {}),
    ...(error.param ? { providerErrorParam: error.param } : {}),
    ...(error.status ? { providerErrorStatus: error.status } : {}),
  };
}
