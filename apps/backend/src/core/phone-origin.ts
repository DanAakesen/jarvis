import { AsyncLocalStorage } from 'node:async_hooks';

export interface PhoneOriginInput {
  sessionId: string;
}

export interface PhoneTurnOrigin {
  readonly ownerId: string;
  readonly sessionId: string;
}

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;

export function isPhoneOriginInput(value: unknown): value is PhoneOriginInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const input = value as Record<string, unknown>;
  const keys = Object.keys(input);
  return keys.length === 1 && keys[0] === 'sessionId' && typeof input.sessionId === 'string' && uuid.test(input.sessionId);
}

export const phoneOriginSchema = {
  type: 'object',
  properties: { sessionId: { type: 'string', format: 'uuid' } },
  required: ['sessionId'],
  additionalProperties: false,
} as const;

// Separate PI tool requests inherit only the phone origin bound by the authenticated turn handler.
const turns = new Map<string, PhoneTurnOrigin>();
export const phoneTurn = new AsyncLocalStorage<PhoneTurnOrigin | undefined>();

export function bindPhoneTurn(messageId: string, origin: PhoneTurnOrigin) {
  turns.set(messageId, origin);
}

export function releasePhoneTurn(messageId: string) {
  turns.delete(messageId);
}

export function phoneOriginForMessage(ownerId: string, messageId: string) {
  const origin = turns.get(messageId);
  return origin?.ownerId === ownerId ? origin : undefined;
}
