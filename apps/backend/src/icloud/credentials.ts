import type { SecretClient } from '@azure/keyvault-secrets';

export interface Account { account: string; appPassword: string }
export type ConnectionState = 'not_connected' | 'connected' | 'needs_sign_in' | 'unavailable';

export interface ICloudCredentials {
  read(signal: AbortSignal): Promise<Account | undefined>;
  saveVerified(account: Account, signal: AbortSignal): Promise<void>;
  remove(signal: AbortSignal): Promise<void>;
}

export class CalendarError extends Error {
  constructor(readonly status: number, message: string, readonly state: ConnectionState = 'unavailable', readonly appleStatus?: number) {
    super(message);
  }
}

export function parseAccount(value: unknown): Account {
  const { account, appPassword } = (value ?? {}) as Partial<Account>;
  if (typeof account !== 'string' || !/^[^\s:\p{Cc}]{1,254}$/u.test(account) ||
      typeof appPassword !== 'string' || !/^[a-z]{4}(?:-[a-z]{4}){3}$/iu.test(appPassword)) {
    throw new CalendarError(400, 'Enter the Apple account and an app-specific password.');
  }
  return { account, appPassword };
}

export function vaultCredentials(client: Pick<SecretClient, 'getSecret'>): ICloudCredentials {
  const unavailable = async (): Promise<never> => {
    throw new CalendarError(501, 'Saving or removing the iCloud connection is not available yet.');
  };
  return {
    async read(signal) {
      let secret;
      try {
        secret = await client.getSecret('icloud-calendar', { abortSignal: signal });
      } catch (error) {
        if ((error as { statusCode?: number }).statusCode === 404) return undefined;
        throw new CalendarError(503, 'iCloud connection unavailable.');
      }
      try {
        return parseAccount(JSON.parse(secret.value ?? ''));
      } catch {
        throw new CalendarError(503, 'Check the stored iCloud connection.', 'needs_sign_in');
      }
    },
    saveVerified: unavailable,
    remove: unavailable,
  };
}
