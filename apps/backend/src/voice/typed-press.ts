import type { MailSelection } from '@jarvis/contracts';
import type { VoicePressContext } from '../core/voice-press.js';

/**
 * What changes the meaning of a typed Voice press, in the one shape the Realtime relay and the Live broker both hash with its words:
 * the Windows surface and tab it came from, and the Mail message it was typed about. Everything else is left out on purpose, because
 * it differs on a retry from a new connection or another adapter: the tab-share grant, the client lease, and the call, epoch and
 * grant of a Live call. Current access to the tab and the mail selection is revalidated on each attempt, never read from a receipt.
 */
export function typedPressContext(input: {
  readonly origin?: { readonly surface: string; readonly tabId?: string };
  readonly mailSelection?: MailSelection;
}): VoicePressContext | undefined {
  const { origin, mailSelection } = input;
  if (!origin && !mailSelection) return undefined;
  return {
    ...(origin ? { surface: origin.surface, ...(origin.tabId === undefined ? {} : { tabId: origin.tabId }) } : {}),
    ...(mailSelection
      ? {
        mail: {
          accountId: mailSelection.accountId,
          threadId: mailSelection.threadId,
          messageId: mailSelection.messageId,
          revision: mailSelection.revision,
        },
      }
      : {}),
  };
}
