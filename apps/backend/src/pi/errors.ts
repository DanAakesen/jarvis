import type { RetainedResult } from './tool-telling.js';
import { failureCopy, type FailureKind } from '@jarvis/contracts';

export type PiErrorCode =
  | 'pi_not_configured' | 'pi_budget_exhausted' | 'pi_unavailable' | 'pi_timeout' | 'pi_failed' | 'pi_unsupported';

/**
 * A failure with fixed, plain words for Dan (`userMessage` in Chat, `spokenMessage` in Voice; the same words, from `failureCopy` in
 * `@jarvis/contracts`, so a failure reads and sounds alike). Provider text never reaches them. A turn that ended without the model's
 * own answer carries `words` instead, built by the shared recovery in `tool-telling.ts` in the owner's language. When results are
 * told, `words` is the Chat form and may hold the links that make a result actionable, and `receipt` is the spoken form without them.
 * The stable `code` and the sanitised `detail` stay on the error for the log, the smoke and diagnostics.
 */
export class PiGatewayError extends Error {
  readonly userMessage: string;
  readonly spokenMessage: string;
  readonly detail: string | undefined;
  /**
   * The spoken form of a final message backed by actual tool results, not an error string or model reply, or the sentence that a reply
   * was not written beside a visual Dan can see, so Chat stores it with that visual. Keep it out of diagnostics.
   */
  readonly receipt: string | undefined;
  /** The receipt is the answer: a verified read told from its own result, with nothing changed and no step of the turn unverified. */
  readonly answered: boolean;
  /** The ledger supports a change receipt or partial readout. The model still failed to finish its reply. */
  readonly itemizedBooking: boolean;
  readonly retainedResult: RetainedResult | undefined;
  /**
   * `detail` names the technical cause for the log and is never shown: the provider's own short error code, an HTTP answer as
   * `http_<status>`, or one of the gateway's own stream reasons (letters, digits and `_.:-` only).
   */
  constructor(readonly code: PiErrorCode, readonly kind: FailureKind, options?: ErrorOptions & {
    readonly detail?: string | undefined; readonly receipt?: string; readonly answered?: boolean; readonly retainedResult?: RetainedResult; readonly itemizedBooking?: true; readonly words?: string;
  }) {
    super(`PI gateway failed (${code}${options?.detail ? `: ${options.detail}` : ''})`, options);
    this.name = 'PiGatewayError';
    this.userMessage = options?.words ?? failureCopy[kind].chat;
    this.spokenMessage = options?.receipt ?? options?.words ?? failureCopy[kind].voice;
    this.detail = options?.detail;
    this.receipt = options?.receipt;
    this.itemizedBooking = !!this.receipt?.trim() && options?.itemizedBooking === true;
    this.retainedResult = this.receipt?.trim() ? options?.retainedResult : undefined;
    this.answered = options?.answered === true && options.receipt !== undefined;
  }
}
