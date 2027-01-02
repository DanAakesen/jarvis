import { classifyResult, normalizeResultStatus, receiptOutcome } from '../pi/action-outcome.js';
import { sqlErrorFields, type SqlErrorFields } from '../database/sql-error.js';
import { readOnlyTools } from './tool-effects.js';
import type { ToolReceipt } from './tool-receipt.js';
import type { ToolEffect } from './tool-registry.js';
import type { AppleMapsReceipt } from './workspace-commands.js';

export type ToolCallOutcome = 'ok' | 'refused' | 'error';

export interface ToolCallRecord {
  readonly messageId: string;
  readonly tool: string;
  readonly arguments: unknown;
  readonly result: unknown;
  readonly outcome: ToolCallOutcome;
}

export interface HealthMcpAuditRecord {
  readonly requestId: string;
  readonly tool: 'read_nutrition' | 'lookup_food' | 'log_food' | 'correct_food' | 'delete_food' | 'read_food_preferences' | 'manage_saved_food';
  readonly phase: 'awaiting_confirmation' | ToolCallOutcome;
  readonly outcome: ToolCallOutcome;
}

/** Kept on the owner's conversation, never in the tool audit or diagnostic logs. */
export interface WorkEvidence {
  readonly activityId: string;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly itemNames?: string[];
  readonly incomplete?: true;
}

export interface ToolCallStore {
  record(call: ToolCallRecord, work?: WorkEvidence): Promise<void>;
  settleMessageDraft?(messageId: string, binding: string, outcome: import('./messages.js').MessageDraftOutcome): Promise<boolean>;
  recordHealthMcp?(call: HealthMcpAuditRecord): Promise<void>;
}

type MapsLanguage = 'da' | 'en';
type MapsResult = Partial<AppleMapsReceipt> & {
  presentation?: string; cardDisplay?: string; source?: string; mapsUrl?: unknown;
  route?: { mode?: unknown; durationSeconds?: unknown; distanceMeters?: unknown };
};

/** Only facts the iPhone can return in the lookup receipt, independent of presenting the card. */
function matchWords(receipt: AppleMapsReceipt, language: MapsLanguage): string {
  const da = language === 'da';
  if (receipt.nearest === true && receipt.matches === 1) {
    if (receipt.originSource === 'precise_iphone') {
      return da ? 'Apple Maps brugte din præcise iPhone-position til at finde det nærmeste resultat.'
        : 'Apple Maps used your precise iPhone location to find the closest match it returned.';
    }
    if (receipt.originSource === 'provided_address') {
      return da ? 'Apple Maps brugte din startadresse til at finde det nærmeste resultat.'
        : 'Apple Maps used your starting address to find the closest match it returned.';
    }
    return da ? 'Apple Maps fandt det nærmeste resultat.' : 'Apple Maps identified the closest match it returned.';
  }
  const radius = receipt.nearbyRadiusMeters;
  const kilometres = radius ? String(radius / 1000).replace('.', da ? ',' : '.') : '';
  if (da) return `Apple Maps fandt ${receipt.matches === 1 ? 'ét sted' : `${receipt.matches} steder`}${radius ? ` inden for ${kilometres} km` : ''}.`;
  return `Apple Maps found ${receipt.matches === 1 ? 'one match' : `${receipt.matches} matches`}${radius ? ` within ${kilometres} km` : ''}.`;
}

export function appleMapsMatchSummary(receipt: AppleMapsReceipt): string {
  return matchWords(receipt, 'en');
}

function duration(seconds: number, language: MapsLanguage): string {
  const minutes = Math.max(1, Math.round(seconds / 60));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60 ? ` ${minutes % 60} min` : '';
  return language === 'da' ? `${hours} ${hours === 1 ? 'time' : 'timer'}${rest}` : `${hours} h${rest}`;
}

function distance(meters: number, language: MapsLanguage): string {
  if (meters < 1000) return `${Math.round(meters / 10) * 10} m`;
  const kilometres = (meters / 1000).toFixed(1);
  return `${language === 'da' ? kilometres.replace('.', ',') : kilometres} km`;
}

/** A server result carries the route or places itself; the link opens them in Apple Maps. */
function serverMapsWords(result: MapsResult, language: MapsLanguage): string {
  const da = language === 'da';
  const route = result.route;
  if (route && typeof route.durationSeconds === 'number' && typeof route.distanceMeters === 'number') {
    const how = route.mode === 'walking' ? (da ? 'til fods' : 'on foot') : (da ? 'i bil' : 'by car');
    const facts = `${duration(route.durationSeconds, language)} ${how}, ${distance(route.distanceMeters, language)}`;
    return da ? `Apple Maps fandt en rute: ${facts}.` : `Apple Maps found a route: ${facts}.`;
  }
  if (typeof result.matches === 'number' && result.matches >= 1) {
    if (da) return `Apple Maps fandt ${result.matches === 1 ? 'ét sted' : `${result.matches} steder`}.`;
    return `Apple Maps found ${result.matches === 1 ? 'one match' : `${result.matches} matches`}.`;
  }
  return da ? 'Apple Maps fandt ingen steder.' : 'Apple Maps found no matches.';
}

/** What a Maps lookup found, in the owner's language and without any link, so it can be spoken as it is read. */
export function appleMapsWords(result: unknown, language: MapsLanguage): string {
  const da = language === 'da';
  const receipt = result as MapsResult | null;
  if (receipt?.source === 'server') return serverMapsWords(receipt, language);
  if (receipt?.matches === 0) {
    if (receipt.reason === 'needs_origin') return da ? 'Apple Maps skal bruge en startadresse.' : 'Apple Maps needs a starting address.';
    if (receipt.reason === 'expired_lookup' || receipt.reason === 'invalid_choice') {
      return da ? 'Det kortvalg er ikke længere tilgængeligt.' : 'That map selection is no longer available.';
    }
    if (receipt.reason === 'no_matches') {
      const radius = receipt.nearbyRadiusMeters;
      const kilometres = radius ? String(radius / 1000).replace('.', da ? ',' : '.') : '';
      if (da) return radius ? `Apple Maps fandt ingen steder inden for ${kilometres} km.` : 'Apple Maps fandt ingen steder.';
      return radius ? `Apple Maps found no matches within ${kilometres} km.` : 'Apple Maps found no matches.';
    }
  }
  if (!receipt || !Number.isInteger(receipt.matches) || !receipt.matches || receipt.matches < 1 || receipt.matches > 3) {
    return da ? 'Apple Maps kunne ikke finde et sted til den forespørgsel.' : 'Apple Maps could not return a place for this lookup.';
  }
  const found = matchWords(receipt as AppleMapsReceipt, language);
  if (receipt.cardDisplay === 'attached' || receipt.presentation === 'Map attached to the reply.') {
    return `${found} ${da ? 'Et kort er vedhæftet svaret.' : 'A map card is attached to this reply.'}`;
  }
  if (receipt.cardDisplay === 'displayed_archive_unconfirmed') {
    return `${found} ${da ? 'Kortet blev åbnet på din iPhone. Jeg kunne ikke bekræfte, at det blev gemt i Chat.'
      : 'The map opened on your iPhone. Saving it in Chat could not be confirmed.'}`;
  }
  if (receipt.cardDisplay === 'unconfirmed') {
    return `${found} ${da ? 'Din iPhone bekræftede ikke, at kortet blev åbnet.' : 'Your iPhone did not confirm opening the map.'}`;
  }
  if (receipt.cardDisplay === 'displayed' || receipt.presentation === 'Map shown on the phone.') {
    return `${found} ${da ? 'Se kortet på din iPhone.' : 'See the map on your iPhone.'}`;
  }
  return `${found} ${da ? 'Kortet kunne ikke vises.' : 'The map could not be shown.'}`;
}

/** The sentence that makes a server lookup actionable in Chat. It holds a link, so it is never spoken. A lookup that found nothing has none. */
export function appleMapsLink(result: unknown, language: MapsLanguage): string | undefined {
  const receipt = result as MapsResult | null;
  if (receipt?.source !== 'server' || typeof receipt.mapsUrl !== 'string' || !receipt.mapsUrl.startsWith('https://maps.apple.com/')) return undefined;
  return `${language === 'da' ? 'Åbn i Apple Maps' : 'Open it in Apple Maps'}: ${receipt.mapsUrl}`;
}

/** The sentence the model sees: the words, then the link that opens a server lookup in Apple Maps. */
export function confirmAppleMaps(result: unknown): string {
  const words = appleMapsWords(result, 'en');
  const link = appleMapsLink(result, 'en');
  return link ? `${words} ${link}` : words;
}

const lookedItUp = 'Looked it up.';
const shown = 'Shown.';
const workStatusText = 'I got the work status.';

/**
 * The stock sentences `confirmToolCall` falls back to when a result carries nothing specific to say, plus the tool-name sentence of
 * a tool with no signals at all. They only prove the call returned, so they are never an answer and never reach the owner.
 */
export function isStockConfirmation(tool: string, text: string): boolean {
  return text === lookedItUp || text === shown || text === workStatusText || text === `${tool} answered.`;
}

export interface ToolConfirmationContext {
  readonly effect?: ToolEffect;
  readonly receipt?: ToolReceipt;
  readonly input?: unknown;
}

function safeDetail(value: unknown, maxLength = 300): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength || /[\p{Cc}]/u.test(trimmed)) return undefined;
  return trimmed;
}

function resultReason(record: Record<string, unknown>): string | undefined {
  return safeDetail(record.reason) ?? safeDetail(record.message) ?? safeDetail(record.detail);
}

/** Classifies explicit non-completion statuses and no-change flags when no named handler or positive receipt matched. */
function confirmFromSignals(tool: string, result: unknown): string | undefined {
  if (result === null || typeof result !== 'object') return undefined;
  const record = result as Record<string, unknown>;
  const status = normalizeResultStatus(record.status);
  const category = classifyResult(record);
  const reason = resultReason(record);
  if (category === 'not_done') {
    return reason ? `Not done. ${reason}` : 'Not done. Nothing was changed.';
  }
  if (category === 'partial') {
    return reason ?? 'Only partly completed; check before retrying.';
  }
  if (category === 'unverified') {
    return reason ?? 'Outcome is unverified; it may have happened, so check before retrying.';
  }
  if (category === 'awaiting_confirmation') {
    if (record.intakeLogged === false) return reason ?? 'Meal not logged. More information is needed.';
    return reason ?? 'Awaiting confirmation; nothing was changed.';
  }
  if (category === 'requested_or_queued') {
    if (tool === 'steer_task') return 'Queued for the worker.';
    if (status === 'queued') return 'Queued; not finished yet.';
    return 'Requested; not finished yet.';
  }
  if (category === 'unchanged') {
    if (status === 'replayed') return 'Already handled; nothing was changed.';
    if (status === 'already_exists' || status?.startsWith('already_') || status === 'existing' || status === 'duplicate') {
      return 'Already there; nothing was changed.';
    }
    return 'Nothing was changed.';
  }
  if (record.replayed === true) return 'Already handled; nothing was changed.';
  if ((record.created === false && record.changed !== true) ||
      record.alreadyPosted === true || record.alreadyAdded === true || record.duplicate === true) {
    return 'Already there; nothing was changed.';
  }
  if (record.needsDetails === true) return 'Awaiting details; nothing was changed.';
  if (record.intakeLogged === false) return reason ?? 'Meal not logged; nothing was changed.';
  if (record.changed === false || record.updated === false || record.saved === false ||
      record.unchanged === true || record.noop === true || record.commit === null) {
    return 'Nothing was changed.';
  }
  return undefined;
}

/**
 * A saved event whose nested travel block is missing or unconfirmed: the change is only partly done, whatever the outer
 * status says about the event itself.
 */
export function calendarTravelGap(tool: string, result: unknown): 'unverified' | 'missing' | undefined {
  if (tool !== 'calendar_update_event') return undefined;
  const travel = (result as { travel?: { status?: unknown; eventId?: unknown } } | null | undefined)?.travel;
  if (!travel) return undefined;
  if (travel.status === 'unverified') return 'unverified';
  // A leg Dan removed stays removed and unmentioned.
  if (travel.status === 'completed' || (travel.status === 'conflict' && travel.eventId)) return undefined;
  return 'missing';
}

/** A `pc_open` that ran but was not seen to work: Activity and history must not show it as succeeded. */
export function isOpenedUnverifiedPcResult(tool: string, result: unknown): boolean {
  const opened = result as { launched?: unknown; verified?: unknown; inFront?: unknown } | null | undefined;
  return tool === 'pc_open' && opened?.launched === true && (opened.verified === false || opened.inFront === false);
}

/**
 * The confirmation Jarvis relays about an action (L16). It is derived only from the
 * recorded outcome and result, never from the model's own wording.
 */
export function confirmToolCall(
  tool: string,
  outcome: ToolCallOutcome,
  result: unknown,
  context?: ToolConfirmationContext,
): string {
  if (outcome === 'ok') {
    if (tool === 'apple_maps') return confirmAppleMaps(result);
    if (tool === 'draft_message') {
      switch ((result as { status?: unknown } | null)?.status) {
        case 'pending_on_iphone': return 'Passed to iPhone. Sending unconfirmed.';
        case 'revised': return 'Messages preview revised on iPhone. Nothing sent.';
        case 'composer_requested': return 'Apple’s composer requested on iPhone. Sending and delivery are unconfirmed.';
        case 'cancellation_requested': return 'Messages preview cancelled on iPhone. Nothing sent.';
        default: return 'Messages outcome unconfirmed.';
      }
    }
    if (tool === 'get_work_status') return workStatusText;
    if (tool === 'pc_open') {
      const opened = result as { verified?: unknown; inFront?: unknown; app?: unknown } | null;
      if (opened?.verified === false) {
        const app = safeDetail(opened.app, 128);
        return app
          ? `Asked Windows to start ${app}, but I could not confirm that it opened in front.`
          // An older PC app names no app, so this covers any app as well as a folder or file.
          : 'Asked your PC to open it, but I could not confirm that it is showing.';
      }
      if (opened?.inFront === false) {
        return `Started ${safeDetail(opened.app, 128) ?? 'the app'}, but could not confirm that it is in front.`;
      }
    }
    if (tool === 'gym_lifts') {
      const saved = result as {
        status?: unknown; reason?: unknown; phoneLogs?: { status?: unknown; reason?: unknown } | null;
        entry?: unknown; replayed?: unknown;
      } | null;
      if (saved && typeof saved === 'object') {
        if (saved.status === 'unavailable') {
          return `Not done. ${safeDetail(saved.reason) ?? 'Max lift history is unavailable right now.'}`;
        }
        if ('entry' in saved) {
          const entry = saved.entry as {
            exerciseName?: unknown; weightKg?: unknown; reps?: unknown; sets?: unknown; deletedAt?: unknown; vault?: unknown;
          } | null;
          if (typeof entry?.exerciseName !== 'string' || entry.exerciseName.trim().length === 0 || entry.exerciseName.length > 80 ||
              /[\p{Cc}\p{Cf}]/u.test(entry.exerciseName) || typeof entry.weightKg !== 'number' ||
              !Number.isFinite(entry.weightKg) || entry.weightKg < 0 || entry.weightKg > 1000 ||
              typeof entry.reps !== 'number' || !Number.isSafeInteger(entry.reps) || entry.reps < 1 || entry.reps > 1000 ||
              typeof entry.sets !== 'number' || !Number.isSafeInteger(entry.sets) || entry.sets < 1 || entry.sets > 100) {
            return 'The lift result could not be verified. Check history before retrying.';
          }
          if (entry.deletedAt !== null && entry.deletedAt !== undefined) {
            return saved.replayed === true
              ? 'This lift was deleted; it was not saved again.'
              : `Deleted lift: ${entry.exerciseName}.`;
          }
          return `${saved.replayed === true ? 'Already saved lift' : 'Saved lift'}: ${entry.exerciseName}, ${entry.weightKg} kg, ` +
            `${entry.reps} ${entry.reps === 1 ? 'rep' : 'reps'}, ${entry.sets} ${entry.sets === 1 ? 'set' : 'sets'}.` +
            (entry.vault === 'pending' ? ' Vault copy is pending.' : '');
        }
        if (saved.phoneLogs?.status === 'unavailable') {
          return 'Read SQL gym lifts, but legacy phone gym logs are unavailable right now.';
        }
      }
    }
    if (tool === 'health_food' || tool === 'health_food_review' || tool === 'health_food_lookup') {
      const presentation = (result as { presentation?: unknown } | null)?.presentation;
      if (typeof presentation === 'string' && presentation.length <= 2000) return presentation;
    }
    if (tool.startsWith('mail_')) {
      const action = result as { status?: unknown; summary?: unknown; detail?: unknown; replayed?: unknown } | null;
      // A repeat of an unconfirmed write must not sound like nothing happened.
      if (action?.replayed === true && action.status !== 'unverified' && action.status !== 'partial') {
        return 'Already handled; nothing was changed.';
      }
      if (action?.status === 'awaiting_confirmation') {
        return 'Awaiting your approval; no Gmail change has been made.';
      }
      if (action?.status === 'unverified' || action?.status === 'partial') {
        return typeof action.detail === 'string' && action.detail.length <= 1_000
          ? action.detail : 'The Gmail outcome is unverified. Check Gmail before trying again.';
      }
      if (action?.status === 'cancelled') return 'Cancelled. No Gmail change was made.';
    }
    if (tool.startsWith('calendar_')) {
      const change = result as { status?: unknown; detail?: unknown; items?: unknown; changed?: unknown; replayed?: unknown; travel?: unknown } | null;
      if (change?.replayed === true && change.status !== 'unverified' && change.status !== 'partial') {
        return calendarTravelGap(tool, result) === 'unverified'
          ? 'Already handled; nothing was changed. The travel block is still unconfirmed, so check the calendar before adding it again.'
          : 'Already handled; nothing was changed.';
      }
      if (change?.status === 'conflict') return 'The calendar change was not made because of a conflict. Nothing was changed.';
      if (change?.status === 'completed' && change.changed === false &&
          typeof change.detail === 'string' && change.detail.length <= 1_000) {
        return change.detail;
      }
      if (change?.status === 'completed') {
        // The place can be saved even when travel conflicts or is unverified. Keep both outcomes.
        if (tool === 'calendar_update_event' && change.travel && context?.receipt) {
          const settled = receiptOutcome(context.receipt, context.input, result);
          if (settled.kind !== 'unchanged') return settled.confirmation;
        }
        return Array.isArray(change.items) && change.items.length > 1
          ? change.items.length === 2
            ? 'Both are in your calendar.'
            : `All ${change.items.length} are in your calendar.`
          : 'The calendar change is done.';
      }
      if (['completed', 'cancelled', 'partial', 'unverified'].includes(String(change?.status)) &&
          typeof change?.detail === 'string' && change.detail.length <= 1_000) {
        return change.detail;
      }
    }
    const confirmation = (result as { confirmation?: unknown } | null)?.confirmation;
    if (tool === 'image_generation' && typeof confirmation === 'string' &&
        confirmation.length > 0 && confirmation.length <= 300 &&
        !Array.from(confirmation).some((character) => {
          const code = character.charCodeAt(0);
          return code < 32 || code === 127;
        })) {
      return confirmation;
    }
    if ((tool.startsWith('memory_') || tool.startsWith('vault_') || tool === 'renew_credential' ||
      tool === 'proactive_preferences' || tool === 'proactive_item_feedback') && typeof confirmation === 'string' &&
        confirmation.length > 0 && confirmation.length <= 300 &&
        !Array.from(confirmation).some((character) => {
          const code = character.charCodeAt(0);
          return code < 32 || code === 127;
        })) {
      return confirmation;
    }
    if (tool === 'search_web' && (result as { status?: unknown } | null)?.status === 'unavailable') {
      return 'Web search is unavailable right now. Nothing was looked up.';
    }
    // A Drive answer other than `ok` or `saved` (needs_consent, choose_attachment, too_large, daily cap, no_text…) did not do the work.
    if (tool.startsWith('drive_')) {
      const drive = result as { status?: unknown; message?: unknown } | null;
      if (drive?.status !== 'ok' && drive?.status !== 'saved') {
        const message = safeDetail(drive?.message);
        return `Not done. ${message ?? (tool === 'drive_save_attachment' ? 'Nothing was saved to Google Drive.' : 'Nothing was read from Google Drive.')}`;
      }
    }
    if (tool === 'browser_do' || tool === 'browser_do_shared') {
      const browserResult = result as {
        status?: unknown;
        actionOutcome?: unknown;
        verification?: unknown;
        browser?: unknown;
        acted?: unknown;
        navigated?: unknown;
        interstitial?: unknown;
        observed?: { url?: unknown };
      } | null;
      const browser = browserResult?.browser;
      if (browser === 'shared internal browser tab' || browser === 'internal browser' || browser === 'external browser (Chrome)') {
        const target = `the ${browser}`;
        if (browserResult?.status === 'unverified') {
          if (browserResult.acted === true) {
            if (browserResult.actionOutcome === 'scrolled_down' || browserResult.actionOutcome === 'scrolled_up') {
              const direction = browserResult.actionOutcome === 'scrolled_down' ? 'down' : 'up';
              return `Scrolled ${direction} once in ${target} and confirmed movement, but could not verify whether the entire goal is complete; nothing further ran.`;
            }
            const interstitialSuffix = browserResult.interstitial === 'login'
              ? 'reached a sign-in page instead'
              : browserResult.interstitial === 'consent'
                ? 'reached a consent page instead'
                : browserResult.interstitial === 'error'
                  ? 'reached an error page instead'
                  : 'its effect could not be independently verified';
            return `Ran the requested browser action once in ${target}, but ${interstitialSuffix}. Check the page before repeating.`;
          }
          const noActionNote = browserResult.acted === false ? '; nothing was clicked or changed' : '';
          if (browserResult.verification === 'unavailable') {
            const interstitialLead = browserResult.interstitial === 'login'
              ? `Reached a sign-in page in ${target} instead, and`
              : browserResult.interstitial === 'consent'
                ? `Reached a consent page in ${target} instead, and`
                : browserResult.interstitial === 'error'
                  ? `Reached an error page in ${target} instead, and`
                  : `Opened the page in ${target}, but`;
            return `${interstitialLead} completion verification was unavailable${noActionNote}. Check the page before repeating.`;
          }
          const page = typeof browserResult.observed?.url === 'string' && browserResult.observed.url.trim()
            ? safeDetail(browserResult.observed.url, 160)
            : undefined;
          const atPage = page ? ` at ${page}` : '';
          const lead = browserResult.interstitial === 'login'
            ? `Reached a sign-in page${atPage} in ${target} instead, so`
            : browserResult.interstitial === 'consent'
              ? `Reached a consent page${atPage} in ${target} instead, so`
              : browserResult.interstitial === 'error'
                ? `Reached an error page${atPage} in ${target} instead, so`
                : page
                  ? `Opened the page in ${target} (observed ${page}), but`
                  : `Opened the page in ${target}, but`;
          return `${lead} completion could not be verified${noActionNote}. Check the page before repeating.`;
        }
        if (browserResult?.status === 'not_completed') {
          if (browserResult.acted === true) {
            return `Ran the requested browser action once in ${target}, but the page did not change. Check the page before repeating.`;
          }
          return `Not done. Could not complete the browser task in ${target}; nothing was clicked or changed.`;
        }
        if (browserResult?.acted === false && browserResult?.navigated === true) {
          const page = typeof browserResult.observed?.url === 'string' && browserResult.observed.url.trim()
            ? safeDetail(browserResult.observed.url, 160)
            : undefined;
          return page
            ? `Opened ${page} in ${target}; nothing else was done.`
            : `Opened the page in ${target}; nothing else was done.`;
        }
        return browserResult?.acted === false
          ? `Observed ${target}; nothing was clicked or changed.`
          : `Completed the browser task in ${target}.`;
      }
    }
    if (tool === 'show_in_chat' || tool === 'folio_open' || tool === 'workspaces_open' || tool === 'pin_restore') {
      return safeDetail(confirmation) ?? shown;
    }
    if (tool === 'grocery_list') {
      // The list tool states itself whether Apple confirmed, only queued or did not take the edit, item by item when mixed.
      const sentence = safeDetail(confirmation, 4_000);
      if (sentence) return sentence;
    }
    const effect = context?.effect ?? (readOnlyTools.has(tool) ? 'read' : undefined);
    if (effect === 'read') {
      const record = result !== null && typeof result === 'object' ? result as Record<string, unknown> : undefined;
      const status = record ? normalizeResultStatus(record.status) : undefined;
      if (status === 'unavailable') {
        const reason = resultReason(record!);
        return reason ? `Not done. ${reason}` : 'Not done. That source is unavailable right now.';
      }
      if (status === 'failed' || status === 'failure' || status === 'timeout' || status === 'error') {
        const reason = resultReason(record!);
        return reason ? `Could not look it up. ${reason}` : 'Could not look it up.';
      }
      return lookedItUp;
    }
    if (context?.receipt) {
      const settled = receiptOutcome(context.receipt, context.input, result);
      if (settled.kind === 'changed' || settled.kind === 'unconfirmed') return settled.confirmation;
      return confirmFromSignals(tool, result) ?? 'Nothing was changed.';
    }
    const fromSignals = confirmFromSignals(tool, result);
    if (fromSignals !== undefined) return fromSignals;
    return `${tool} answered.`;
  }
  if (outcome === 'refused') {
    const reason = (result as { refused?: unknown } | null)?.refused;
    return typeof reason === 'string' ? `Not done. ${reason}` : 'Not done. It was refused.';
  }
  // The cause is the tool's own plain sentence (a `ToolFailure` message) or the dispatcher's class sentence, never provider text.
  // A failure marked `outcomeUnknown` already says the tool may have done its work, so it must not also say "Not done."
  const failed = result as { failure?: unknown; error?: unknown; outcomeUnknown?: unknown } | null;
  const failure = failed?.failure ?? failed?.error;
  if (typeof failure !== 'string') return "Not done. It didn't work, and no reason came back.";
  // The batch's own count distinguishes confirmed, failed, unverified and untouched items.
  return failed?.outcomeUnknown === true || (tool === 'calendar_create_events' && (result as { status?: unknown })?.status === 'partial')
    ? failure : `Not done. ${failure}`;
}

export type ToolFailureClass = 'stopped' | 'timeout' | 'dropped' | 'not_sent' | 'unexpected';

export interface UnexpectedToolFailure {
  /** Stored and returned to the model. `outcomeUnknown` means the tool may have done its work, so "Not done." is not claimed. */
  readonly result: { readonly error: string; readonly outcomeUnknown?: true };
  /** Fixed-vocabulary fields for the `tool.execution_failed` log: error class tokens only, never error text. */
  readonly log: {
    readonly failureClass: ToolFailureClass;
    readonly effect: ToolEffect;
    readonly errorName?: string;
    readonly errorCode?: string;
    readonly causeName?: string;
    readonly causeCode?: string;
  } & SqlErrorFields;
}

// The connection was never made, so the request cannot have been delivered.
const notSentCodes = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);
// The request was, or may have been, delivered before the call ended, so the other side may have acted on it.
const timeoutCodes = new Set(['ETIMEDOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);
const droppedCodes = new Set(['ECONNRESET', 'ECONNABORTED', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED', 'UND_ERR_ABORTED', 'UND_ERR_DESTROYED']);

const causeSentences: Record<ToolFailureClass, string> = {
  stopped: 'It was stopped before it finished',
  timeout: 'It did not finish in time',
  dropped: 'The connection dropped before it finished',
  not_sent: 'It could not reach the service it needs',
  unexpected: 'It hit an unexpected problem',
};

const nameToken = (value: unknown): string | undefined =>
  typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(value) ? value : undefined;
const codeToken = (value: unknown): string | undefined =>
  typeof value === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/u.test(value) ? value : undefined;

/**
 * The plain result for a tool that threw something that is not a `ToolFailure`, chosen by error class (name and code only, so no
 * provider text reaches Dan or the model). `effect` is what this call does (`effectOf`: the operation named, or the tool's default,
 * and `unclassified` when the tool does not say). Only a call that reads can say plainly that nothing changed. Any other call that
 * may have been delivered (a timeout, a dropped connection, a stop, an unknown error) says its outcome is unknown, and only a call
 * that provably never left says so, because a retry of a write that already happened would do it twice.
 */
export function unexpectedToolFailure(error: unknown, aborted: boolean, effect: ToolEffect): UnexpectedToolFailure {
  const read = (value: unknown) => {
    const fields = value !== null && typeof value === 'object' ? value as { name?: unknown; code?: unknown } : {};
    return { name: nameToken(fields.name), code: codeToken(fields.code) };
  };
  const outer = read(error);
  const inner = read(error !== null && typeof error === 'object' ? (error as { cause?: unknown }).cause : undefined);
  const codes = [outer.code, inner.code].filter((code): code is string => code !== undefined);
  // Any sign the request left wins over a sign it did not.
  const failureClass: ToolFailureClass = aborted ? 'stopped'
    : outer.name === 'TimeoutError' || inner.name === 'TimeoutError' || codes.some((code) => timeoutCodes.has(code)) ? 'timeout'
      : codes.some((code) => droppedCodes.has(code)) ? 'dropped'
        : codes.some((code) => notSentCodes.has(code)) ? 'not_sent' : 'unexpected';
  const what = causeSentences[failureClass];
  const readOnly = effect === 'read';
  const sentence = readOnly ? `${what}.` : failureClass === 'not_sent'
    ? `${what}, so that request was not sent.`
    : `${what}, so it may or may not have gone through. Check before trying again.`;
  return {
    result: readOnly ? { error: sentence } : { error: sentence, outcomeUnknown: true },
    log: {
      failureClass,
      effect,
      ...(outer.name ? { errorName: outer.name } : {}),
      ...(outer.code ? { errorCode: outer.code } : {}),
      ...(inner.name ? { causeName: inner.name } : {}),
      ...(inner.code ? { causeCode: inner.code } : {}),
      // Which SQL Server error it was (number, class, state and line, integers only), when the error came from the database (#2527).
      ...sqlErrorFields(error),
    },
  };
}
