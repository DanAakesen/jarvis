import { askedOf } from './brain/work.js';
import { createdTaskTarget } from '../push/notification-undo.js';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { FastifyBaseLogger, FastifyInstance, FastifyPluginAsync } from 'fastify';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, McpServer, type CallToolResult, type ServerContext } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { piMcpPath, type PiAuth } from '../auth/pi-credential.js';
import { calendarDiscovery } from '../proactive/sources/calendar-reader.js';
import { ChatTravel, chatTravel } from '../core/chat-travel.js';
import { googleWriteTurn } from '../google/write-ledger.js';
import { pcTurn } from '../pc/pc-tools.js';
import { additiveTools, readOnlyTools } from '../core/tool-effects.js';
import { paidLookup, paidLookupWorstCaseDkk, type PaidLookup } from '../core/paid-lookup.js';
import { toolCancel } from '../core/windows-origin.js';
import {
  declaredEffectOf, effectOf, isCurrentAssistantTool, isSituationActivationTool, isWakeTool,
  type RegisteredTool, type ToolRegistry,
} from '../core/tool-registry.js';
import { azureToolPrefix, githubToolPrefix, type RemoteMcpBridge } from './remote-mcp.js';
import { compactLargeSchema } from './compact-schema.js';
import { asksToReadRepositoryFile, providersNamedBy, searchJarvisTools, shortenToolDescription } from './tool-search.js';
import {
  noteRequest, piTurnPattern, withGrantWorker, type PiActionRun, type PiBrainRun, type PiReplayCheck, type PiToolAnswer, type PiTurnGrant,
  type PiTurnRegistry, type PiTurnWriteOutcome,
} from './turns.js';
import type { PiSituationService } from './situation.js';
import { withWakeReadEvidence } from './brain/read-evidence.js';
import type { SourceId } from '../proactive/types.js';
import { jobFor, reconcileJob, type WakeJob } from './brain/job.js';
import type { EarlierPiAction, PiActionCertainty, PiActionCheck, PiActionReceiptStore } from '../database/pi-action-receipts.js';
import { isBrainOnlyTool } from './brain/policy.js';
import { safeActionConfirmation } from './brain/comms.js';
import { persistedDraftWrite } from '../ui-navigation/draft-write-bindings.js';
import { boundedConfirmation, classifyResult, classifyResultStatus, hasNoChangeFlag, receiptOutcome, saysSomethingIsMissing, unconfirmedOutcome } from './action-outcome.js';
import { partialNote } from '../core/list-readout.js';
import { wantsVisualPresentation } from '../core/native-results.js';
import { failedText, intentOf, isRecord, type ToolReceipt } from '../core/tool-receipt.js';
import { toldBy, unresolvedReceipt } from './tool-telling.js';
import { calendarTravelGap } from '../core/tool-calls.js';

const maxFullResults = 3;
const maxOtherResults = 5;
const maxResultCharacters = 24_000;
const resultShortenedNote = 'Result shortened; narrow the query by limit, date range or path and call again.';
const firstItemOmittedNote = 'Result shortened; the first array item did not fit, so narrow the query.';
const resultMetadataKeys = new Set([
  'confirmation', 'receipt', 'receipts', 'verifiedRef', 'evidence',
  'next', 'nextCursor', 'nextPageToken', 'nextOffset', 'nextLink', 'hasMore', 'pageInfo', 'page', 'perPage', 'offset', 'limit',
  'coverage', 'incompleteResults', 'partial', 'status', 'truncated', 'warning', 'warnings',
]);
/** The largest body a tool route accepts is 2 MiB (HTML apps); the door adds only a turn reference and a name around the arguments. */
const maxDoorBodyBytes = 2 * 1024 * 1024 + 16 * 1024;
const notFound = 'Unknown tool, or not looked up yet. Call find_tools first, then call_tool. Nothing was done.';
const unknownTurn = 'This turn is not active, so nothing was done. This is not a connection problem. Use the exact turn reference from the current message.';
/** Where the reference is, said by the tools themselves on every request, not only by the Foundry-owned instructions. */
export const turnWhere = 'Pass the jt- token from the latest message’s first line as turn.';

const turn = z.string().regex(piTurnPattern, 'The turn reference is the jt- value of the [Turn jt-... | local time] line that opens the latest message.');
const findSchema = z.object({ turn, query: z.string().min(2).max(100) }).strict();
const callSchema = z.object({
  turn,
  name: z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/u),
  arguments: z.record(z.string(), z.unknown()),
  shows: z.array(z.string().regex(/^r[1-9]\d{0,2}$/u)).max(32).optional().describe(
    'Only on a call that shows Dan a visual: the resultRef of each earlier result of this turn that the visual is drawn from. ' +
    'Leave out anything he asked about that the visual does not show.'),
}).strict();

type Outcome = PiToolAnswer['outcome'];
type Provider = 'local' | typeof githubToolPrefix | typeof azureToolPrefix;

/** How a door call ended: the reply the model gets, and what the ledger (`pi.mcp_tool`) records about it. */
interface Settled {
  readonly reply: CallToolResult;
  readonly outcome: Outcome;
  /** Set by a search that waited on a remote catalogue; otherwise the provider is read from the tool name. */
  readonly provider?: Provider;
  readonly truncated?: boolean;
  /** The request was a replay of an earlier one (the same call id) and was answered with that one's result, without running. */
  readonly duplicate?: boolean;
  /** An earlier action of the turn with the same tool and arguments had run, or was running; this one ran anyway. */
  readonly sameArgsRepeat?: boolean;
}

/** What a door call knows about its request before it runs. */
interface Door {
  readonly grant: PiTurnGrant | undefined;
  /** SHA-256 of what the request asks for: the tool and its canonical arguments. */
  readonly asked: string;
  /** The call id the harness gave the request in its `_meta`, when it gave one. */
  readonly identity: string | undefined;
  /** Whether a repeat of that call id can be taken for a replay in this turn; absent when the turn reference matched no live turn. */
  readonly replayCheck: PiReplayCheck | undefined;
}

function text(value: unknown, isError = false): CallToolResult {
  const body = JSON.stringify(value);
  return { ...(isError ? { isError: true } : {}), content: [{ type: 'text', text: body }] };
}

function say(body: { readonly outcome: Outcome } & Record<string, unknown>, isError = false, extra: Pick<Settled, 'provider' | 'truncated'> = {}): Settled {
  return { reply: text(body, isError), outcome: body.outcome, ...extra };
}

const TARGET_ID_KEYS = [
  'id', 'eventId', 'reminderId', 'taskId', 'messageId', 'draftId', 'itemId', 'proactiveItemId',
  'projectId', 'memoryId', 'factId', 'path', 'notePath', 'slug', 'key', 'targetRef', 'seriesId',
] as const;

function collectTargetIds(source: unknown, into: Set<string>): void {
  if (!isRecord(source) || into.size >= 12) return;
  for (const key of TARGET_ID_KEYS) {
    const raw = source[key];
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (trimmed.length > 0 && trimmed.length <= 256) into.add(trimmed);
    } else if (typeof raw === 'number' && Number.isSafeInteger(raw)) {
      into.add(String(raw));
    }
    if (into.size >= 12) return;
  }
  for (const nestedKey of ['item', 'event', 'reminder', 'task', 'note', 'draft', 'project', 'memory', 'fact', 'message']) {
    const nested = source[nestedKey];
    if (isRecord(nested)) collectTargetIds(nested, into);
    if (into.size >= 12) return;
  }
}

function extractTargetIds(args: Record<string, unknown>, result?: unknown): readonly string[] | undefined {
  const ids = new Set<string>();
  collectTargetIds(args, ids);
  collectTargetIds(result, ids);
  return ids.size > 0 ? [...ids] : undefined;
}

function extractToolOperation(args: Record<string, unknown>): string | undefined {
  const raw = typeof args.action === 'string' ? args.action : typeof args.operation === 'string' ? args.operation : undefined;
  const normalized = raw?.trim().toLowerCase();
  return normalized ? normalized : undefined;
}

function recordWriteOutcome(grant: PiTurnGrant, entry: PiTurnWriteOutcome): void {
  grant.writeOutcomes.push(entry);
  try { grant.onWriteOutcome?.(entry); } catch { /* Receipt observation never changes the call. */ }
}

/** A tool can answer successfully at the transport level and still report, in its own `status`, that it did not do the work. */
function toolReportsNotDone(result: unknown): boolean {
  return isRecord(result) && classifyResultStatus(result.status) === 'not_done';
}

/** What a read can say for itself when no reply was written: its words, the link Chat adds to them and whether they are only search evidence. */
interface ReadoutFacts {
  readonly words: string;
  readonly link?: string;
  readonly evidence: boolean;
}

/** The owner-facing readout of a read, which never fails the call it describes. A failing link or evidence check never drops the words. */
function readoutOf(
  tool: Pick<RegisteredTool, 'readout' | 'readoutLink' | 'searchEvidence'>, result: unknown, args: unknown, language: 'da' | 'en' | undefined,
): ReadoutFacts | undefined {
  try {
    const words = tool.readout?.(result, args, language)?.trim();
    if (!words) return undefined;
    let link: string | undefined;
    try { link = tool.readoutLink?.(result, args, language)?.trim() || undefined; } catch { link = undefined; }
    let evidence = false;
    try { evidence = tool.searchEvidence?.(result, args) === true; } catch { evidence = true; }
    return { words, ...(link ? { link } : {}), evidence };
  } catch { return undefined; }
}

function classifyWriteOutcome(
  tool: Pick<RegisteredTool, 'name' | 'receipt'>,
  effect: 'read' | 'action' | 'unclassified',
  outcome: 'ok' | 'refused' | 'error',
  args: Record<string, unknown>,
  result: unknown,
  outcomeUnknown: boolean,
  shown = false,
): { readonly changed: boolean; readonly outcomeUnknown: boolean } {
  if (effect === 'read') return { changed: false, outcomeUnknown: false };
  if (outcome !== 'ok') return { changed: false, outcomeUnknown };
  if (tool.receipt) {
    const settled = receiptOutcome(tool.receipt, args, result);
    if (settled.kind === 'changed') return { changed: true, outcomeUnknown: false };
    if (settled.kind === 'unconfirmed') return { changed: false, outcomeUnknown: true };
    return { changed: false, outcomeUnknown: false };
  }
  if (!isRecord(result)) return { changed: false, outcomeUnknown: false };
  if (hasNoChangeFlag(result) || result.commit === null) return { changed: false, outcomeUnknown: false };
  if (
    result.approvalRequired === true || result.requiresApproval === true ||
    result.pendingApproval === true || result.awaitingApproval === true
  ) {
    return { changed: false, outcomeUnknown: false };
  }
  const category = classifyResult(result);
  if (category === 'partial' || category === 'unverified') return { changed: false, outcomeUnknown: true };
  if (
    category === 'unchanged' || category === 'requested_or_queued' ||
    category === 'awaiting_confirmation' || category === 'not_done'
  ) {
    return { changed: false, outcomeUnknown: false };
  }
  // Only the tool's own positive signal counts as a change; any other successful object may or may not have written.
  // update_profile has none of the generic markers: its result lists the sections it stored and the owner message it cited.
  const profileSaved = tool.name === 'update_profile' && Array.isArray(result.updated) && result.updated.length > 0 &&
    typeof result.sourceMessageId === 'string';
  const positive = result.changed === true || result.updated === true || result.saved === true || result.created === true || profileSaved ||
    (typeof result.commit === 'string' && result.commit.length > 0) || category === 'done_with_proof';
  if (positive) return { changed: true, outcomeUnknown: false };
  // A tool that only presents something has no write marker to look for: a presentation Dan can see on screen is its own proof.
  return { changed: false, outcomeUnknown: !shown };
}

/**
 * The target and text of a write as the tool persisted it, for a tool that can save a draft field; any other tool keeps the
 * ids found in its arguments and result.
 */
export function writeReceiptIdentity(
  tool: string,
  args: Record<string, unknown>,
  outcome: 'ok' | 'refused' | 'error',
  result?: unknown,
): Pick<PiTurnWriteOutcome, 'targetIds' | 'attemptedTargetIds' | 'contentDigests'> {
  const persisted = persistedDraftWrite(tool, args, outcome, result);
  if (persisted) return persisted;
  const targetIds = extractTargetIds(args, result);
  return targetIds ? { targetIds } : {};
}

/**
 * The write receipt of one call as the MCP door records it: the tool's own classification of its result plus the target and
 * text the tool persisted (or, for a call that did not succeed, the record it aimed at). `shown` is a successful call of a tool that
 * only presents something (`presentationOnly`) whose display the route confirmed.
 */
export function observedWriteOutcome(
  tool: Pick<RegisteredTool, 'name' | 'receipt'>,
  effect: 'read' | 'action' | 'unclassified',
  outcome: 'ok' | 'refused' | 'error',
  args: Record<string, unknown>,
  result: unknown,
  outcomeUnknown: boolean,
  shown = false,
): PiTurnWriteOutcome {
  const classified = classifyWriteOutcome(tool, effect, outcome, args, result, outcomeUnknown, shown);
  const operation = extractToolOperation(args);
  const identity = writeReceiptIdentity(tool.name, args, outcome, result);
  return {
    tool: tool.name,
    effect,
    outcome,
    changed: classified.changed,
    ...(classified.outcomeUnknown ? { outcomeUnknown: true } : {}),
    ...(operation ? { operation } : {}),
    ...(identity.targetIds ? { targetIds: identity.targetIds } : {}),
    ...(identity.attemptedTargetIds ? { attemptedTargetIds: identity.attemptedTargetIds } : {}),
    ...(identity.contentDigests ? { contentDigests: identity.contentDigests } : {}),
  };
}

const homeLookRefusal = 'A Home check only reads, looks up and stages Home cards. Nothing was done.';
const homeLookupRefusal = 'The Home budget cannot cover another web or X lookup now. Nothing was searched.';
const searchedFor = (where: string) => (args: Record<string, unknown>) =>
  `would have searched ${where} for ${JSON.stringify(typeof args.query === 'string' ? args.query : '')} (paid per call)`;
const would = (what: string) => () => `would have tried to ${what}`;

/**
 * Tools that only read, but that a rehearsed wake still does not run: they cost money per call, show something to the owner or
 * reach one of his devices. The registry has no mark for either, so they are listed here, in one place.
 */
export const rehearsalHeldReads: Readonly<Record<string, (args: Record<string, unknown>) => string>> = {
  search_x: searchedFor('X'),
  search_web: searchedFor('the web'),
  apple_maps: would('look up Apple Maps on the iPhone or the server'),
  show_in_chat: would('show a block in Chat'),
  health_show: would('show Health data on screen'),
  show_knowledge: would('open the knowledge graph on screen'),
  pin_restore: would('restore a pinned window on screen'),
  workspaces_open: would('open a saved item on screen'),
  folio_open: would('open a saved item on screen'),
  pc_active_window: would('read the active window on the PC'),
  pc_browser_snapshot: would('read the browser page on the PC'),
  pc_browser_tabs: would('read the browser tabs on the PC'),
  pc_clipboard_read: would('read the clipboard on the PC'),
};

/**
 * A rehearsed wake's answer for a tool that would have changed something: the tool does not run, the rehearsal log says what it would
 * have tried, and the model is told it succeeded so the wake goes on as it would have.
 */
function rehearsalStub(grant: PiTurnGrant, tool: string, args: Record<string, unknown>, receipt: ToolReceipt | undefined): Settled {
  const held = Object.hasOwn(rehearsalHeldReads, tool) ? rehearsalHeldReads[tool] : undefined;
  const note = held ? held(args) : `would have tried to ${receipt ? intentOf(receipt, args) : `run ${tool}`}`;
  const calls = grant.brain!.rehearsal!.calls;
  calls.push({ tool, arguments: args, handling: 'stubbed', outcome: 'ok', note });
  grant.results.push({ tool, outcome: 'ok' });
  // A would-be event gets a stand-in id, so a later call that refers to it, such as a travel block to it, can be rehearsed too.
  const eventId = tool === 'calendar_create_event' ? { eventId: `rehearsal-event-${calls.length}` } : {};
  // A would-be change is told as a real one is: its receipt joins the wake's actions, so the rehearsal shows the would-be notice.
  const told = receipt ? receiptOutcome(receipt, args, { ...args, status: 'completed', commit: 'rehearsal' }) : undefined;
  if (told?.kind === 'changed') grant.brain!.actions?.push({ id: randomUUID(), tool, certainty: 'confirmed', confirmation: told.confirmation });
  return say({ tool, outcome: 'ok', result: { done: true, ...eventId }, confirmation: 'Done.' });
}

/** What a rehearsed wake's read or message_dan call ended with, for the rehearsal log: the refusal or error text, never logged. */
function rehearsalNote(text: string): string | undefined {
  try {
    const parsed = JSON.parse(text) as { result?: { refused?: unknown; error?: unknown } };
    const note = parsed.result?.refused ?? parsed.result?.error;
    return typeof note === 'string' ? note : undefined;
  } catch { return undefined; }
}

/** JSON carried in `preview` is itself escaped as a string. Its two outer quotes are already budgeted. */
const previewCost = (json: string) => JSON.stringify(json).length - 2;

function jsonPreview(value: unknown, budget: number, omitFirstItem: () => void): string | undefined {
  if (Array.isArray(value)) {
    const entries: string[] = [];
    let remaining = budget - 2;
    for (const entry of value) {
      const item = JSON.stringify(entry) ?? 'null';
      const cost = previewCost(item) + (entries.length > 0 ? 1 : 0);
      if (cost > remaining) break;
      entries.push(item);
      remaining -= cost;
    }
    if (entries.length === 0 && value.length > 0) {
      omitFirstItem();
      return undefined;
    }
    return budget >= 2 ? `[${entries.join(',')}]` : undefined;
  }
  if (value !== null && typeof value === 'object') {
    if (budget < 2) return undefined;
    const fields: string[] = [];
    let remaining = budget - 2;
    for (const [key, field] of Object.entries(value as Record<string, unknown>)) {
      const prefix = `${fields.length > 0 ? ',' : ''}${JSON.stringify(key)}:`;
      const prefixCost = previewCost(prefix);
      if (prefixCost >= remaining) continue;
      const item = jsonPreview(field, remaining - prefixCost, omitFirstItem);
      if (item === undefined) continue;
      fields.push(prefix + item);
      remaining -= prefixCost + previewCost(item);
    }
    return `{${fields.join('')}}`;
  }
  const serialized = JSON.stringify(value);
  if (serialized === undefined || previewCost(serialized) <= budget) return serialized;
  if (typeof value === 'string') {
    const quoteCost = previewCost('""');
    let remaining = budget - quoteCost;
    let end = 0;
    for (const character of value) {
      const cost = previewCost(JSON.stringify(character)) - quoteCost;
      if (cost > remaining) break;
      end += character.length;
      remaining -= cost;
    }
    if (end > 0) return JSON.stringify(value.slice(0, end));
  }
  return undefined;
}

function shortenResult(result: unknown) {
  const serialized = JSON.stringify(result);
  if (serialized === undefined || serialized.length <= maxResultCharacters) return undefined;
  const fields = result !== null && typeof result === 'object' && !Array.isArray(result)
    ? Object.entries(result as Record<string, unknown>) : undefined;
  const metadata = Object.fromEntries((fields ?? []).filter(([key]) => resultMetadataKeys.has(key))
    .map(([key, value]) => [key === 'truncated' ? 'sourceTruncated' : key, value]));
  const payload = fields ? Object.fromEntries(fields.filter(([key]) => !resultMetadataKeys.has(key))) : result;
  const shortened = { ...metadata, truncated: true, totalCharacters: serialized.length, preview: '', note: resultShortenedNote };
  // Keep paging, status and evidence whole, even when those fields alone exceed the budget.
  const budget = maxResultCharacters - JSON.stringify(shortened).length -
    Math.max(0, firstItemOmittedNote.length - resultShortenedNote.length);
  shortened.preview = jsonPreview(payload, budget, () => { shortened.note = firstItemOmittedNote; }) ?? '';
  return shortened;
}

const providerOf = (name: string): Provider =>
  name.startsWith(githubToolPrefix) ? githubToolPrefix : name.startsWith(azureToolPrefix) ? azureToolPrefix : 'local';

const channelOf = (grant: PiTurnGrant) =>
  grant.smoke === true ? 'smoke' : grant.brain ? 'wake' : grant.activation?.type === 'voice' ? 'voice' : 'chat';

interface VisualAttempt {
  readonly tool: string;
  readonly args: Record<string, unknown>;
  /** The call draws the model's own content (`composesVisual`), so it is told apart by what it draws, not by its tool. */
  readonly composes: boolean;
  /** The results this call says its visual is drawn from. */
  readonly shows?: readonly string[] | undefined;
}

/** What each failed call of typed Chat asked for, kept so that a later call for the same thing can replace it. */
const failedAttempts = new WeakMap<PiTurnGrant['receipts'][number], VisualAttempt & { readonly refused: boolean }>();

/** What a drawing call presents: its form, its name (a saved app by its id) and the data or page it holds. */
function drawingOf(args: Record<string, unknown>) {
  const data = isRecord(args.data) ? args.data : {};
  // A window or view block names its form in the view's renderer, another Chat block in `type`; the rest are saved HTML apps.
  const view = isRecord(args.view) ? args.view : isRecord(data.view) ? data.view : undefined;
  const title = args.title ?? view?.title;
  return {
    form: view?.renderer ?? args.type ?? 'html',
    name: args.artifactId ?? (typeof title === 'string' ? title.trim().toLocaleLowerCase() : ''),
    content: view ? view.data : args.data ?? args.html,
  };
}

/** An empty or missing list or object leaves nothing to compare. */
const comparable = (value: unknown): boolean => Array.isArray(value) ? value.length > 0 && value.every(comparable)
  : isRecord(value) ? Object.keys(value).length > 0 && Object.values(value).every(comparable) : value !== undefined;

/** True when `whole` holds `part`: lists entry for entry, object fields by name (more may be filled in), values exactly. */
const heldBy = (part: unknown, whole: unknown): boolean => Array.isArray(part)
  ? Array.isArray(whole) && part.length === whole.length && part.every((entry, at) => heldBy(entry, whole[at]))
  : isRecord(part) ? isRecord(whole) && Object.entries(part).every(([key, value]) => heldBy(value, whole[key]))
    : isDeepStrictEqual(part, whole);

/**
 * A redraw replaces a failed drawing only on positive evidence that it is the same one: same form, name and named results, and it
 * holds everything the failed one did. A failed call with nothing to compare stays failed.
 */
function sameDrawing(failed: VisualAttempt, done: VisualAttempt): boolean {
  const was = drawingOf(failed.args);
  const is = drawingOf(done.args);
  return !!was.name && was.name === is.name && was.form === is.form && isDeepStrictEqual(new Set(failed.shows), new Set(done.shows)) &&
    comparable(was.content) && heldBy(was.content, is.content);
}

/**
 * A failed call stops counting only when a later one provably did the same thing: the same drawing shown, or the same data
 * tool succeeding with the same arguments (after a refusal, arguments may be added). Anything else keeps its failure.
 */
function supersedeAttempts(grant: PiTurnGrant, done: VisualAttempt & { readonly shown: boolean }): void {
  for (const list of [grant.receipts, grant.unreceipted]) {
    list.forEach((earlier, at) => {
      const attempt = failedAttempts.get(earlier);
      if (!attempt || earlier.unresolved || (earlier.action && !earlier.presentationOnly)) return;
      const replaced = attempt.composes
        ? done.composes && done.shown && sameDrawing(attempt, done)
        : attempt.tool === done.tool && (done.shown || !wantsVisualPresentation(attempt.args)) &&
          (attempt.refused || Object.keys(done.args).length === Object.keys(attempt.args).length) &&
          Object.entries(attempt.args).every(([key, value]) => isDeepStrictEqual(done.args[key], value));
      if (replaced) list[at] = { ...earlier, superseded: true };
    });
  }
}

/** A save whose drive is still open, with the event's own receipt for when a later call settles the drive. */
function openTravelGap(tool: Pick<RegisteredTool, 'receipt'>, state: 'unverified' | 'missing', args: Record<string, unknown>,
  result: Record<string, unknown>): NonNullable<PiTurnGrant['receipts'][number]['travelGap']> {
  const event = tool.receipt ? receiptOutcome(tool.receipt, args, { ...result, travel: undefined }) : undefined;
  return { state, eventId: String(result.eventId), ...(event?.kind === 'changed' ? { saved: event.confirmation } : {}) };
}

/** A later verified drive to the same appointment settles what its save left open. */
function settleTravelGap(grant: PiTurnGrant, eventId: unknown): void {
  grant.receipts.forEach((receipt, at) => {
    if (!receipt.travelGap || receipt.travelGap.eventId !== eventId) return;
    const { travelGap, ...settled } = receipt;
    grant.receipts[at] = { ...settled, ...(travelGap.saved ? { answer: travelGap.saved } : {}) };
  });
}

/** The name a visual uses for a read of this turn in `call_tool` `shows`. */
const nextRef = (grant: PiTurnGrant) => `r${grant.receipts.length + grant.unreceipted.length + 1}`;

/** A typed Chat call that left no receipt: recorded so that no visual passes it over unnamed. */
function noteUnreceipted(grant: PiTurnGrant, entry: { readonly failed?: true; readonly gap?: string; readonly ref?: string },
  attempt?: VisualAttempt & { readonly refused: boolean }): void {
  if (channelOf(grant) !== 'chat') return;
  const receipt = { confirmation: '', action: false, ...entry };
  grant.unreceipted.push(receipt);
  if (attempt) failedAttempts.set(receipt, attempt);
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/** The first 8 hex characters of the reference's SHA-256: enough to tell the calls of one turn from another's, never the reference. */
const turnHash = (reference: string) => sha256(reference).slice(0, 8);

const answerBytes = (reply: CallToolResult) =>
  reply.content.reduce((total, part) => total + (part.type === 'text' ? Buffer.byteLength(part.text) : 0), 0);

/** A wake's action between its first check and its answer. */
interface Reservation {
  /** Its receipt's id. */
  readonly id: string;
  /** The receipts of this wake, which are no earlier attempt. */
  readonly except: () => string[];
  readonly release: () => void;
}

const stillRunning = 'An identical call of this wake is still running. Nothing was repeated.';

function markLegacyEffects(brain: PiBrainRun, earlier: EarlierPiAction): void {
  for (const id of earlier.legacyEvents ?? []) (brain.reconciliationRequired ??= new Set()).add(id);
}

/** What to tell the model about an earlier attempt that stands in the way. */
function earlierRefusal(earlier: EarlierPiAction): string {
  if (earlier.match === 'legacy') {
    return 'An earlier worker may already have made this change. Its operation identity is missing. Nothing was repeated.';
  }
  return earlier.certainty === 'unconfirmed'
    ? `An earlier attempt at this work may already have done this (${earlier.confirmation}) Nothing was repeated.`
    : `An earlier attempt at this work already did this (${earlier.confirmation}) Nothing was done again.`;
}

/** The harness's own name for one tool call, if it sends one in the request's `_meta` (`call_id`, `callId`, `tool_call_id`). */
const callIdKey = /call[_-]?id$/iu;

/**
 * What the harness calls a request, so that the same request delivered again can be told from a new one: a call id in the
 * request's `_meta`, if it sends one. Nothing else qualifies. The JSON-RPC id does not: the door is stateless (there is no MCP
 * session), so a client that opens a connection for each model round numbers its requests 1, 2, 1, 2 ..., and a deliberate repeat
 * of a search and an action is then byte-identical to a retried POST. Without a call id no request of the turn is ever taken for a
 * replay (`replayCheck: no_id`).
 */
export function requestIdentity(meta: unknown): string | undefined {
  if (meta === null || typeof meta !== 'object') return undefined;
  for (const [key, value] of Object.entries(meta)) {
    if (callIdKey.test(key) && typeof value === 'string' && /^[\w.:-]{1,128}$/u.test(value)) return `call:${value}`;
  }
  return undefined;
}

/**
 * The names of the request's `_meta` keys, never their values, for the ledger line: so what the harness really sends, and under
 * which key a call id travels if it does, can be read from live lines. The log allow-list bounds them again.
 */
const metaKeysOf = (meta: unknown): string[] =>
  meta !== null && typeof meta === 'object' ? Object.keys(meta).sort().slice(0, 32) : [];

/**
 * Runs an action call and tells how it relates to the earlier ones of the turn.
 *
 * A replay is the same request delivered again: the same call id asking for the same thing, while call ids can be trusted (see
 * PiReplayCheck). It is answered with the first result and `duplicate: true` and does not run again, also while the first is still
 * running. Everything else runs, even an identical action under another request, because the model may mean it (three sets of the
 * same lift); `repeat` says that an earlier action of the turn with the same tool and arguments had run, or was running, and changes
 * nothing.
 * Only a success, or an error that says the call may have done its work (`outcomeUnknown`), is kept. A refusal declined the action and
 * an error that claims nothing happened reported no success, so a replay of either runs again. An error with no such claim is a
 * choice, not proof that nothing ran: the route reports an error after the tool ran too (an invalid or unserialisable or over-size
 * result), and a tool can fail or be aborted part-way. A call whose answer never arrived is reported as unknown for that reason.
 * This is recognition of a replay, not a gate: nothing is refused.
 */
async function runAction(
  grant: PiTurnGrant, door: Door, run: () => Promise<PiToolAnswer>,
): Promise<{ readonly answer: PiToolAnswer; readonly duplicate: boolean; readonly repeat: boolean }> {
  const { asked, identity } = door;
  const replayable = identity !== undefined && door.replayCheck === 'on';
  for (;;) {
    const replayed = replayable
      ? grant.actionRuns.find((earlier) => earlier.asked === asked && earlier.identity === identity && earlier.state !== 'failed')
      : undefined;
    if (!replayed) break;
    const first = await replayed.answer;
    if (first) return { answer: { ...first, text: JSON.stringify({ ...JSON.parse(first.text), duplicate: true }) }, duplicate: true, repeat: false };
  }
  // A replay of a run that is not failed has returned above, so what is left here is another request's run, or one with no call id.
  const repeat = grant.actionRuns.some((earlier) => earlier.asked === asked && earlier.state !== 'failed');
  const running = run();
  // The state is set before the answer settles, so a replay that waited on a run which failed finds it failed and runs the call itself.
  const record: PiActionRun = {
    asked, identity, state: 'running',
    answer: running.then(
      (answer) => {
        record.state = answer.outcome === 'ok' ? 'ok' : answer.outcomeUnknown === true ? 'unknown' : 'failed';
        return record.state === 'failed' ? undefined : answer;
      },
      () => { record.state = 'failed'; return undefined; },
    ),
  };
  grant.actionRuns.push(record);
  return { answer: await running, duplicate: false, repeat };
}

/** Chat never shows the capability-discovery operation selector; every channel uses this catalogue shape. A very large schema is sent with its repeated parts written once (compact-schema.ts). */
export function shapeSchema(tool: Pick<RegisteredTool, 'name' | 'inputSchema'>, wake: boolean): Readonly<Record<string, unknown>> {
  const hidden = tool.name === 'get_system_health' ? ['operation']
    : !wake && tool.name === 'calendar_create_event' ? ['journey', 'sourceRef'] : [];
  if (!hidden.length) return compactLargeSchema(tool.inputSchema);
  const { properties, ...rest } = tool.inputSchema as { properties?: Record<string, unknown> };
  return { ...rest, properties: Object.fromEntries(Object.entries(properties ?? {}).filter(([name]) => !hidden.includes(name))) };
}

/**
 * The Jarvis tools as an MCP server for the PI agent. It is a thin door, not a second tool system: find_tools ranks the
 * same catalogue chat and voice use. call_tool runs through the normal `/tools/:name` route, so
 * argument validation, refusals, approvals, receipts and activity events are the ones every other caller gets.
 * Authority is the per-turn reference (see turns.ts): the owner message and session come from the server-side grant,
 * never from anything the model writes.
 */
export function createPiMcpRoutes(options: {
  readonly registry: PiTurnRegistry;
  readonly auth: PiAuth;
  readonly situation?: PiSituationService | undefined;
  readonly bridges?: readonly RemoteMcpBridge[] | undefined;
  readonly actionReceipts?: Pick<PiActionReceiptStore, 'record' | 'settle' | 'discard' | 'touch' | 'earlierAttempt'> | undefined;
  /** Hands a same-process caller this door, so it gets the grants, effect checks and receipts of the HTTP route. */
  readonly onDoor?: ((door: (signal: AbortSignal) => McpServer) => void) | undefined;
}): FastifyPluginAsync {
  const { registry, auth } = options;
  const bridges = options.bridges ?? [];
  const inFlight = new WeakMap<PiBrainRun, Map<string, string>>();

  /** Undefined while an identical call of this wake runs: the check and the claim are one step, so two cannot both start. */
  const reserve = (brain: PiBrainRun, asked: string): Reservation | undefined => {
    const calls = inFlight.get(brain) ?? new Map<string, string>();
    inFlight.set(brain, calls);
    if (calls.has(asked)) return undefined;
    const id = randomUUID();
    calls.set(asked, id);
    return {
      id,
      except: () => [...(brain.actions ?? []).map(action => action.id), ...calls.values()],
      release: () => { calls.delete(asked); },
    };
  };

  const errorReason = (result: unknown): string | undefined =>
    isRecord(result) && typeof result.error === 'string' ? result.error : undefined;

  /**
   * A receipt is written before the tool runs (certainty `unconfirmed`, a sentence that says the change may have happened) and then
   * settled to what the result showed, or discarded when nothing changed. A crash or a lost answer in between leaves the honest
   * "may have happened, please check" receipt, never a lost change and never an invented "done".
   *
   * When a wake retries an identical call whose earlier write-ahead receipt is still unsettled (`unconfirmed` and uncovered), we
   * reuse that receipt instead of writing a second one and never discard it if the retry sees an already-applied or failed result.
   * A call that would make a new effect never gets this far (`repeatedInWake`). With `check`, the store refuses the record when an
   * earlier attempt stands in the way, and the refusal is returned instead of a receipt.
   */
  async function writeAhead(
    brain: NonNullable<PiTurnGrant['brain']>, owner: string, tool: string, receipt: ToolReceipt,
    args: Record<string, unknown>, asked: string,
    { job, id: reserved, check }: { readonly job?: WakeJob | undefined; readonly id?: string | undefined; readonly check?: PiActionCheck | undefined } = {},
  ) {
    const store = options.actionReceipts;
    const line = (certainty: PiActionCertainty, confirmation: string) =>
      boundedConfirmation(safeActionConfirmation({ certainty, confirmation }));
    // Both attempts target the same unclaimed row. A lost DELETE response is safe to retry.
    const withdraw = async (id: string) => {
      if (!store) return;
      try { await store.discard(owner, id); }
      catch { await store.discard(owner, id).catch(() => undefined); }
    };
    const dropRecoveredFailures = async (settledId: string): Promise<void> => {
      const stillCovered = new Set((brain.sent ?? []).flatMap(message => message.actionIds ?? []));
      const superseded: string[] = [];
      for (let index = (brain.actions?.length ?? 0) - 1; index >= 0; index -= 1) {
        const candidate = brain.actions![index]!;
        if (candidate.id === settledId) continue;
        if (candidate.tool === tool && candidate.asked === asked && candidate.certainty === 'failed' && !stillCovered.has(candidate.id)) {
          brain.actions!.splice(index, 1);
          if (candidate.receiptPersisted && store) superseded.push(candidate.id);
        }
      }
      if (superseded.length) {
        await Promise.all(superseded.map(withdraw));
      }
    };
    const covered = new Set((brain.sent ?? []).flatMap(message => message.actionIds ?? []));
    const existing = brain.actions?.find(entry => entry.asked === asked && entry.certainty === 'unconfirmed' && !covered.has(entry.id));
    if (existing) {
      const id = existing.id;
      const persisted = existing.receiptPersisted === true;
      const replace = (next: { certainty: PiActionCertainty; confirmation: string }) => {
        const at = brain.actions?.findIndex(entry => entry.id === id) ?? -1;
        if (at >= 0) brain.actions![at] = { ...brain.actions![at]!, ...next };
      };
      return {
        id,
        reused: true as const,
        async settle(certainty: PiActionCertainty, confirmation: string, complete = true, undoTarget?: string): Promise<void> {
          const settled = { certainty, confirmation: line(certainty, confirmation) };
          replace(settled);
          if (persisted) await store!.settle(owner, id, {
            ...settled, ...(undoTarget ? { undoTarget } : {}),
            ...(job?.eventRef && complete && certainty === 'confirmed' ? { eventRef: job.eventRef } : {}),
          }).catch(() => undefined);
          if (certainty === 'confirmed' || certainty === 'reported') await dropRecoveredFailures(id);
        },
        /** Reused receipts stay `unconfirmed` on an unchanged or refused retry because the first attempt may still have committed. */
        async discard(): Promise<void> { /* keep the earlier unconfirmed receipt */ },
      };
    }
    const id = reserved ?? randomUUID();
    const action = {
      id, runId: brain.runId, tool, certainty: 'unconfirmed' as const,
      operationKey: asked,
      ...(brain.sources?.length ? { sources: brain.sources } : {}),
      ...(job?.taskDigest ? { taskDigest: job.taskDigest } : {}),
      ...(job ? { jobKey: job.key, ...(job.eventRef ? { eventRef: job.eventRef } : {}) } : {}),
      confirmation: line('unconfirmed', unconfirmedOutcome(receipt, args).confirmation),
    };
    let persisted = false;
    if (store) {
      try {
        const earlier = await store.record(check ? { ...action, check } : action);
        if (earlier?.match === 'legacy') markLegacyEffects(brain, earlier);
        if (earlier) return { refusal: earlierRefusal(earlier) };
        persisted = true;
      } catch (error) {
        if (job) throw error;
        if (check?.additive) {
          // Without this record another worker could make the same new thing, so nothing is sent.
          await withdraw(id);
          return { refusal: 'This action could not be recorded first, so nothing was done.' };
        }
        // Other tools can still deliver the in-memory receipt at wake finalization.
      }
    }
    brain.actions ??= [];
    brain.actions.push({ ...action, receiptPersisted: persisted, asked });
    const replace = (next: { certainty: PiActionCertainty; confirmation: string } | undefined) => {
      const at = brain.actions?.findIndex(entry => entry.id === id) ?? -1;
      if (at < 0) return;
      if (next) brain.actions![at] = { ...brain.actions![at]!, ...next };
      else brain.actions!.splice(at, 1);
    };
    return {
      id,
      reused: false as const,
      /** The result showed the outcome. A store failure leaves the stored `unconfirmed` text, which is honest. */
      async settle(certainty: PiActionCertainty, confirmation: string, complete = true, undoTarget?: string): Promise<void> {
        const settled = { certainty, confirmation: line(certainty, confirmation) };
        replace(settled);
        if (persisted) await store!.settle(owner, id, {
          ...settled, ...(undoTarget ? { undoTarget } : {}),
          ...(job?.eventRef && complete && certainty === 'confirmed' ? { eventRef: job.eventRef } : {}),
        }).catch(() => undefined);
        if (certainty === 'confirmed' || certainty === 'reported') await dropRecoveredFailures(id);
      },
      /** The tool did not change anything, so there is nothing to tell the owner. */
      async discard(): Promise<void> {
        replace(undefined);
        if (persisted) await withdraw(id);
      },
    };
  }

  /** The Deploy smoke may read one GitHub issue and list Azure resources, as the old smoke role did, and nothing else. */
  function smokeMayCall(name: string, args: Record<string, unknown>): boolean {
    if (name.startsWith(githubToolPrefix)) return name === `${githubToolPrefix}issue_read` && args.issue_number === 700 && args.method === 'get';
    return name.startsWith(azureToolPrefix) && /^[a-z_]*list[a-z_]*$/u.test(name.slice(azureToolPrefix.length));
  }

  function automaticSources(name: string, args: Record<string, unknown>): readonly SourceId[] {
    if (name.startsWith('calendar_')) return ['calendar'];
    if (name.startsWith('mail_')) return ['mail'];
    if (name === 'search_x') return ['x'];
    if (name === 'search_web') return ['news'];
    if (name === 'weather') return ['weather'];
    if (name === 'get_settings' && args.area === 'location') return ['location'];
    if (name.startsWith('memory_')) return ['memory'];
    if (name.startsWith('health_nutrition_') || name.startsWith('health_food') ||
        name.startsWith('health_meal') || name === 'health_saved_food') return ['nutrition'];
    if (name === 'health_query' || name === 'health_show') {
      const requested = typeof args.source === 'string' ? args.source : '';
      return requested.includes('nutrition') ? ['nutrition'] : ['health'];
    }
    if (name.startsWith('health_')) return ['health'];
    if (name.startsWith('vault_task_')) return ['todos'];
    if (name === 'vault_search' && args.kind === 'tasks') return ['todos'];
    if (name === 'vault_search' || name === 'vault_read') return ['notes'];
    if (['watch_list', 'watch_look', 'watch_create', 'watch_update', 'watch_stop'].includes(name)) return ['notes'];
    const factoryTools = [
      'get_work_status', 'list_projects', 'update_project', 'archive_project', 'list_tasks', 'get_task',
      'list_releases', 'get_release', 'get_deployment_status', 'create_task', 'set_task_model',
      'retry_task', 'steer_task',
    ];
    if (factoryTools.includes(name) || name.startsWith(githubToolPrefix)) return ['factory'];
    return [];
  }

  const sourceAllowed = (name: string, args: Record<string, unknown>, disabled: ReadonlySet<string>): boolean => {
    const sources = automaticSources(name, args);
    return sources.length === 0 || sources.some((source) => !disabled.has(source));
  };
  const turnSignalFor = (
    grant: NonNullable<ReturnType<PiTurnRegistry['resolve']>>,
    requestSignal: AbortSignal,
    serverSignal: AbortSignal,
  ) => AbortSignal.any([grant.signal, requestSignal, serverSignal]);
  const disabledFor = async (signal: AbortSignal): Promise<ReadonlySet<string>> => {
    const service = options.situation;
    if (!service) return new Set();
    const current = typeof service.policy === 'function'
      ? await service.policy(signal)
      : await service.read(signal);
    return new Set(current.disabledSources);
  };

  const refused = (grant: PiTurnGrant, tool: string, reason: string): PiToolAnswer => {
    grant.results.push({ tool, outcome: 'refused' });
    return { outcome: 'refused', isError: true, truncated: false,
      text: JSON.stringify({ tool, outcome: 'refused', result: { refused: reason } }) };
  };

  /** A background wake that lost its claimed work starts no effect: another worker handles that work now. */
  const claimLost = async (grant: PiTurnGrant, tool: string): Promise<PiToolAnswer | undefined> => {
    const holds = grant.brain?.holdsLease;
    if (!holds || await holds().catch(() => false)) return undefined;
    return refused(grant, tool, 'This background wake no longer holds its work, so a later wake handles it. Nothing was done.');
  };

  /** A changed transport call ID does not change the operation. */
  const repeatedInWake = (grant: PiTurnGrant, tool: string, asked: string): PiToolAnswer | undefined => {
    const same = grant.brain!.actions?.find(action => action.tool === tool && action.asked === asked && action.certainty !== 'failed');
    const ambiguous = grant.brain!.actions?.find(action => action.tool === tool && action.certainty === 'unconfirmed' &&
      action.asked && !inFlight.get(grant.brain!)?.has(action.asked) && !grant.brain!.work?.together(action.asked, asked));
    const earlier = same ?? ambiguous;
    return earlier && refused(grant, tool, earlierRefusal(earlier));
  };

  /**
   * An earlier wake that judged the same work may already have made this change before it crashed or failed, and its receipt,
   * written ahead of the write, says so. Only this operation is refused; the wake handles everything else as usual.
   */
  const alreadyTried = async (grant: PiTurnGrant, tool: string, asked: string,
    check: PiActionCheck): Promise<PiToolAnswer | undefined> => {
    const inWake = check.additive ? repeatedInWake(grant, tool, asked) : undefined;
    if (inWake) return inWake;
    const brain = grant.brain;
    const store = options.actionReceipts;
    if (!brain || !store?.earlierAttempt) return undefined;
    const sources = brain.sources ?? [];
    let earlier: EarlierPiAction | undefined;
    try {
      earlier = await store.earlierAttempt(grant.ownerObjectId, asked, sources, check.except,
        { tool, runId: brain.runId, additive: check.additive });
    } catch {
      if (!sources.length && !check.additive) return undefined;
      return refused(grant, tool, 'Could not check whether an earlier attempt already did this, so nothing was done.');
    }
    if (earlier?.match === 'legacy') markLegacyEffects(brain, earlier);
    return earlier && refused(grant, tool, earlierRefusal(earlier));
  };

  /** One identical call of a wake at a time; different calls run at once. */
  const alone = async (grant: PiTurnGrant, brain: PiBrainRun | undefined, tool: string, asked: string,
    work: (reservation: Reservation | undefined) => Promise<PiToolAnswer>): Promise<PiToolAnswer> => {
    if (!brain) return work(undefined);
    const reservation = reserve(brain, asked);
    if (!reservation) return refused(grant, tool, stillRunning);
    try { return await work(reservation); }
    finally { reservation.release(); }
  };

  async function callRemote(bridge: RemoteMcpBridge, name: string, args: Record<string, unknown>,
    door: Door, signal: AbortSignal): Promise<Settled> {
    const grant = door.grant!;
    if (grant.smoke === true && !smokeMayCall(name, args)) {
      grant.results.push({ tool: name, outcome: 'refused' });
      return say({ tool: name, outcome: 'refused', result: { refused: 'The smoke may only read one GitHub issue and list Azure resources. Nothing was done.' } });
    }
    const remoteExecution = grant.remoteTools.get(name);
    const remoteEffect = remoteExecution ? effectOf({ execution: remoteExecution }, args) : 'unclassified';
    // A rehearsal runs a remote tool only when its server marks it read-only.
    if (grant.brain?.rehearsal && remoteEffect !== 'read') return rehearsalStub(grant, name, args, undefined);
    if (grant.brain?.home && remoteEffect !== 'read') {
      grant.results.push({ tool: name, outcome: 'refused' });
      return say({ tool: name, outcome: 'refused', result: { refused: homeLookRefusal } });
    }
    // Only the catalogue operation, never arguments, service descriptions, payloads or error text.
    const words = name.slice(bridge.prefix.length).replace(/([a-z])([A-Z])/gu, '$1 $2').replace(/[_-]+/gu, ' ').toLowerCase();
    const operation = /^[a-z]{2,16}(?: [a-z]{2,16}){0,5}$/u.test(words) ? `the "${words}" request` : 'the request';
    const reported = `${bridge.label} reported success for ${operation}.`;
    const remoteReceipt: ToolReceipt = {
      intent: () => `send ${operation} to ${bridge.label}`,
      changed: () => reported,
    };
    const attachReceiptId = (value: unknown, actionReceiptId: string | undefined): unknown => {
      if (!actionReceiptId) return value;
      return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? { ...(value as Record<string, unknown>), actionReceiptId }
        : { data: value, actionReceiptId };
    };
    const send = async (reservation: Reservation | undefined): Promise<PiToolAnswer> => {
      // What a remote server does with a repeat is unknown, so every write there counts as a new thing.
      const check = (): PiActionCheck | undefined => reservation && { additive: true, except: [] };
      const tried = reservation ? await alreadyTried(grant, name, door.asked, check()!) : undefined;
      if (tried) return tried;
      const written = grant.brain && remoteEffect !== 'read'
        ? await writeAhead(grant.brain, grant.ownerObjectId, name, remoteReceipt, args, door.asked,
          { id: reservation?.id, check: check() })
        : undefined;
      if (written && 'refusal' in written) return refused(grant, name, written.refusal);
      const ahead = written;
      // Storing the write-ahead takes time, so the claim is checked again before anything is sent.
      const moved = remoteEffect !== 'read' ? await claimLost(grant, name) : undefined;
      if (moved) {
        await ahead?.discard();
        return moved;
      }
      if (signal.aborted) {
        await ahead?.discard();
        grant.results.push({ tool: name, outcome: 'error' });
        return { outcome: 'error', isError: true, truncated: false,
          text: JSON.stringify({ tool: name, outcome: 'error', result: { error: 'The request was cancelled before dispatch.' } }) };
      }
      grant.remote.unverified += 1;
      let done;
      try {
        done = await bridge.call(name, args, signal);
      } catch {
        grant.results.push({ tool: name, outcome: 'error' });
        const unknown = remoteEffect !== 'read';
        if (!unknown) {
          grant.remote.unverified -= 1;
          noteUnreceipted(grant, { failed: true });
        } else if (!grant.brain && !grant.smoke) grant.receipts.push(unresolvedReceipt('', intentOf(remoteReceipt, args)));
        const errorResult = unknown
          ? { error: `${bridge.label} did not answer in time, so it may or may not have gone through. Check before trying again.`, outcomeUnknown: true }
          : { error: `${bridge.label} could not be reached. Nothing is confirmed as done.` };
        return {
          outcome: 'error', isError: true, truncated: false, ...(unknown ? { outcomeUnknown: true } : {}),
          text: JSON.stringify({ tool: name, outcome: 'error', result: attachReceiptId(errorResult, ahead?.id) }),
        };
      }
      grant.brain?.rehearsal?.calls.push({ tool: name, arguments: args, handling: 'ran', outcome: done.outcome });
      if (done.readOnly || done.outcome === 'ok' || !done.outcomeUnknown) grant.remote.unverified -= 1;
      grant.results.push({ tool: name, outcome: done.outcome });
      const isRemoteAction = remoteEffect !== 'read' && !done.readOnly;
      if (done.outcome === 'ok' && isRemoteAction) grant.actions.count += 1;
      let actionReceiptId: string | undefined;
      if (ahead) {
        if (done.readOnly) {
          // A catalogue refresh may have established read-only status after discovery.
          await ahead.discard();
        } else if (done.outcome === 'ok') {
          await ahead.settle('reported', reported);
          actionReceiptId = ahead.id;
        } else if (done.outcomeUnknown) {
          actionReceiptId = ahead.id;
        } else if (!ahead.reused) {
          await ahead.settle('failed', failedText(intentOf(remoteReceipt, args)));
          actionReceiptId = ahead.id;
        } else {
          actionReceiptId = ahead.id;
        }
      }
      if (!grant.brain && !grant.smoke && isRemoteAction) {
        const confirmation = done.outcome === 'ok' ? reported : failedText(intentOf(remoteReceipt, args), errorReason(done.result));
        grant.receipts.push({
          confirmation,
          action: true,
          ...toldBy({
            tool: name, readOnly: false, outcome: done.outcome, notDone: false, confirmation,
            changed: done.outcome === 'ok', outcomeUnknown: done.outcomeUnknown === true,
            intent: intentOf(remoteReceipt, args), language: grant.language ?? 'en',
          }),
        });
      }
      const result = attachReceiptId(done.result, actionReceiptId);
      const shortened = done.outcome === 'ok' && done.readOnly ? shortenResult(done.result) : undefined;
      let resultRef: string | undefined;
      if (!isRemoteAction && channelOf(grant) === 'chat') {
        resultRef = done.outcome === 'ok' ? nextRef(grant) : undefined;
        noteUnreceipted(grant, done.outcome !== 'ok' ? { failed: true }
          : { ref: resultRef!, ...(shortened || saysSomethingIsMissing(done.result) ? { gap: partialNote[grant.language ?? 'en'] } : {}) });
      }
      return {
        outcome: done.outcome, isError: done.outcome === 'error', truncated: shortened !== undefined,
        text: JSON.stringify({ tool: name, outcome: done.outcome, result: shortened ?? result, resultRef }),
        ...(done.outcomeUnknown ? { outcomeUnknown: true } : {}),
      };
    };
    const run = async (): Promise<PiToolAnswer> => {
      if (remoteEffect === 'read') return send(undefined);
      return await claimLost(grant, name) ?? alone(grant, grant.brain, name, door.asked, send);
    };
    const { answer, duplicate, repeat } = remoteEffect !== 'read'
      ? await runAction(grant, door, run)
      : { answer: await run(), duplicate: false, repeat: false };
    return {
      reply: { ...(answer.isError ? { isError: true } : {}), content: [{ type: 'text', text: answer.text }] },
      outcome: answer.outcome, truncated: answer.truncated, duplicate, sameArgsRepeat: repeat,
    };
  }

  /** `namesTurn`: the caller's model writes the turn itself; the direct brain sets it in the backend and never shows it. */
  function buildServer(app: FastifyInstance, signal: AbortSignal, log: FastifyBaseLogger, namesTurn: boolean): McpServer {
    const server = new McpServer({ name: 'jarvis', version: '1.0.0' });
    /**
     * The ledger: one `pi.mcp_tool` line when a door call finishes, however it ends (a refusal, a failure, or an exception on
     * its way out): the tool's name, outcome, time, size of the answer, channel, provider and a hash of the turn reference,
     * whether the request was a replay (`duplicate`), whether an identical action had already run (`sameArgsRepeat`), whether
     * replays could be recognised at all (`replayCheck`) and the names of the request's `_meta` keys (`metaKeys`).
     * Never arguments, results, `_meta` values or the reference.
     * It resolves the turn reference once, and notes the request's call id and what it asks on the turn, for the call to use.
     */
    const ledgered = <Input extends { readonly turn: string }>(
      asks: (input: Input) => { readonly tool: string; readonly question: unknown },
      run: (input: Input, ctx: ServerContext, door: Door) => Promise<Settled>,
    ) => async (input: Input, ctx: ServerContext): Promise<CallToolResult> => {
      const started = performance.now();
      const { tool, question } = asks(input);
      const grant = registry.resolve(input.turn);
      if (grant?.brain?.actions?.length) {
        await options.actionReceipts?.touch(grant.ownerObjectId, grant.brain.runId).catch(() => undefined);
      }
      const metaKeys = metaKeysOf(ctx.mcpReq._meta);
      let door: Door | undefined;
      let settled: Settled | undefined;
      // The request itself is the work Dan waits on, whether it succeeds, is refused or fails; the turn ends any still open.
      const runId = grant?.onToolRun ? randomUUID() : undefined;
      if (runId) { try { grant?.onToolRun?.('started', runId); } catch { /* Showing work never changes the call. */ } }
      try {
        const asked = askedOf(tool, question);
        const identity = requestIdentity(ctx.mcpReq._meta);
        const request = { grant, asked, identity, replayCheck: grant ? noteRequest(grant, identity, asked) : undefined };
        door = request;
        const execute = () => run(input, ctx, request);
        settled = await withGrantWorker(grant, () => grant?.brain?.work
          ? grant.brain.work.observe(tool, question, asked, execute) : execute());
        if (grant) grant.requests.completed += 1;
        return settled.reply;
      } finally {
        if (runId) { try { grant?.onToolRun?.('finished', runId); } catch { /* Showing work never changes the call. */ } }
        try {
          log.info({
            tool,
            outcome: settled?.outcome ?? 'error',
            elapsedMs: Math.round(performance.now() - started),
            ...(settled ? { resultBytes: answerBytes(settled.reply) } : {}),
            truncated: settled?.truncated === true,
            duplicate: settled?.duplicate === true,
            sameArgsRepeat: settled?.sameArgsRepeat === true,
            ...(door?.replayCheck ? { replayCheck: door.replayCheck } : {}),
            ...(metaKeys.length > 0 ? { metaKeys } : {}),
            turnHash: turnHash(input.turn),
            ...(grant ? { channel: channelOf(grant) } : {}),
            provider: settled?.provider ?? providerOf(tool),
          }, 'pi.mcp_tool');
        } catch { /* Logging cannot change what a call returns. */ }
      }
    };
    const hasBoundUiNavigationSession = (turnGrant: PiTurnGrant): boolean => {
      if (turnGrant.brain || turnGrant.smoke === true) return false;
      const messageId = turnGrant.messageId.trim();
      if (!messageId) return false;
      if (turnGrant.ownerObjectId.toLowerCase() !== app.ownerObjectId.toLowerCase()) return false;
      return app.uiNavigation.hasActiveBoundChatTurn(turnGrant.ownerObjectId, messageId) ||
        app.uiNavigation.hasActiveBoundChatTurn(app.ownerObjectId, messageId);
    };
    server.registerTool('find_tools', {
      title: 'Find Jarvis tools',
      description: 'Look up Jarvis tools using English or Danish keywords (azure resource, github issue, calendar, kalender, note, vejr), then use call_tool. Use this for weather, calendar_list_events and owner_reminders too. Exact names rank first; compact otherMatches can also be called by name. GitHub and Azure tools load only when named (github, repo, issue, azure, resource) and may need a second search. Use Dan’s PC tools (pc_, browser_do) when he asks to use his PC, open a site or work on a page; on Windows desktop Chat turns browser_do uses the internal browser by default and Chrome only when asked. ' + turnWhere,
      inputSchema: findSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    }, ledgered<z.infer<typeof findSchema>>((input) => ({ tool: 'find_tools', question: { query: input.query } }), async (input, ctx, { grant }) => {
      if (!grant) return say({ tool: 'find_tools', outcome: 'refused', result: { refused: unknownTurn } }, true);
      grant.requests.count += 1;
      let disabled: ReadonlySet<string> = new Set<string>(grant.activation?.disabledSources ?? []);
      if (grant.brain && options.situation) {
        try { disabled = await disabledFor(
          turnSignalFor(grant, ctx.mcpReq.signal, signal),
        ); }
        catch {
          return say({ tool: 'find_tools', outcome: 'error', result: { error: 'The automatic source policy could not be verified. Nothing was read.' } }, true);
        }
      }
      // The remote servers' tools (GitHub, Azure) are searched like Jarvis's own, but a provider is loaded only when the query
      // names it, and then for at most the bridge's bounded wait. A search for local tools never waits on a remote catalogue.
      const turnSignal = AbortSignal.any([signal, grant.signal, ctx.mcpReq.signal]);
      const named = providersNamedBy(input.query);
      const selected = bridges.filter((bridge) => (named as ReadonlySet<string>).has(bridge.prefix));
      const uiNavigationBound = hasBoundUiNavigationSession(grant);
      const visible = (name: string) => {
        if (name === 'navigate_jarvis_ui' && !uiNavigationBound) return false;
        const local = grant.brain
          ? isWakeTool(name)
          : isCurrentAssistantTool(name) || isSituationActivationTool(name);
        return local && (!grant.brain || (name !== 'weather' && sourceAllowed(name, {}, disabled)));
      };
      const localMatches = named.has(githubToolPrefix) && asksToReadRepositoryFile(input.query)
        ? searchJarvisTools(app.jarvisTools, input.query, visible) : undefined;
      const localReaderReady = localMatches?.slice(0, maxFullResults).some(tool => tool.name === 'repo_read');
      const catalogues = await Promise.all(selected.map(async (bridge) => {
        const tools = await bridge.tools(turnSignal, bridge.prefix === githubToolPrefix && localReaderReady ? 0 : undefined);
        return { bridge, tools, status: bridge.status() };
      }));
      const azure = catalogues.find(({ bridge }) => bridge.prefix === azureToolPrefix);
      if (azure) {
        grant.azure.catalogue = azure.status.state === 'ready' && azure.tools.length === 0 ? 'empty' : azure.status.state;
      } else if (named.has(azureToolPrefix) && !bridges.some((bridge) => bridge.prefix === azureToolPrefix)) {
        grant.azure.catalogue = 'not_configured';
      }
      const remoteTools = catalogues.flatMap(({ tools }) => tools);
      for (const remoteTool of remoteTools) grant.remoteTools.set(remoteTool.name, remoteTool.execution);
      const catalogue: ToolRegistry = remoteTools.length === 0 ? app.jarvisTools : {
        list: () => [...app.jarvisTools.list(), ...remoteTools],
        get: (name) => app.jarvisTools.get(name) ?? remoteTools.find((tool) => tool.name === name),
      };
      const matches = remoteTools.length === 0 && localMatches ? localMatches : searchJarvisTools(catalogue, input.query, visible);
      // A server that is still loading, or could not be loaded, has no tools in the catalogue. Say which, so the model never
      // reports a server it simply has not heard from yet as "not attached".
      const notes = (noMatch: boolean) => {
        const unloaded = bridges.filter((bridge) => !selected.includes(bridge)).map((bridge) => bridge.label);
        const lines = [
          ...(noMatch ? [unloaded.length > 0
            ? `No matching Jarvis tool. ${unloaded.join(' and ')} tools load only when the search names them: search again with the word ${unloaded.map((label) => label.toLowerCase()).join(' or ')} if the task needs them. Otherwise say so plainly.`
            : 'No matching tool. Say so plainly.'] : []),
          ...catalogues.flatMap(({ bridge, status }) => {
            if (status.state === 'starting') return [`${bridge.label} tools are still loading (the server wakes from sleep and can take a minute or two). Keep going with what you have and search again shortly; ${bridge.label} is attached, just not loaded yet.`];
            if (status.state === 'stale') return [`${bridge.label} is using its last loaded tool list because the refresh failed (${status.reason}). Do not present it as freshly verified.`];
            if (status.state === 'unreachable') return [`${bridge.label} could not be reached (${status.reason}). Say so plainly; do not claim to have looked.`];
            return [];
          }),
        ];
        return lines.length > 0 ? { note: lines.join(' ') } : {};
      };
      const full = matches.slice(0, maxFullResults);
      const other = matches.slice(maxFullResults, maxFullResults + maxOtherResults);
      // A name shown in this result, including an otherMatches entry, can be called without another search.
      for (const tool of [...full, ...other]) grant.discovered.add(tool.name);
      return say({
        tool: 'find_tools', outcome: 'ok', result: {
          tools: full.map(tool => ({ name: tool.name, description: tool.description, parameters: shapeSchema(tool, Boolean(grant.brain)) })),
          otherMatches: other.map(tool => ({ name: tool.name, description: shortenToolDescription(tool.description) })),
          ...notes(matches.length === 0),
          // Last, so after a long result the reference this search was accepted with is nearer than any earlier message's.
          ...(namesTurn ? { turn: grant.turn } : {}),
        },
      }, false, { provider: providerOf(selected[0]?.prefix ?? '') });
    }));
    server.registerTool('call_tool', {
      title: 'Run a Jarvis tool',
      description: 'Call search_web directly with {query: "public terms"}. Optional news=true, recent=day|week|month|year, language=2 lowercase letters. ' +
        'One query, up to 2 distinct follow-ups only if needed. Cite returned links only. ' +
        'Other tools need find_tools first. ' + turnWhere + ' Report only supported results.',
      inputSchema: callSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    }, ledgered<z.infer<typeof callSchema>>((input) => ({ tool: input.name, question: input.arguments }), async (input, ctx, door) => {
      const { grant } = door;
      if (!grant) return say({ tool: input.name, outcome: 'refused', result: { refused: unknownTurn } }, true);
      grant.requests.count += 1;
      // A visual shows only what was read before it was asked for: a guessed, unknown or later name is dropped.
      const read = new Set([...grant.receipts, ...grant.unreceipted].flatMap(call => call.ref ? [call.ref] : []));
      const shows = input.shows?.filter(ref => read.has(ref));
      if (grant.brain) {
        let disabled: ReadonlySet<string> = new Set<string>(grant.activation?.disabledSources ?? []);
        if (options.situation) {
          try { disabled = await disabledFor(
            turnSignalFor(grant, ctx.mcpReq.signal, signal),
          ); }
          catch {
            return say({ tool: input.name, outcome: 'error', result: { error: 'The automatic source policy could not be verified. Nothing was read.' } }, true);
          }
        }
        if (input.name === 'weather') {
          grant.results.push({ tool: input.name, outcome: 'refused' });
          return say({ tool: input.name, outcome: 'refused', result: {
            refused: 'Use situation_read and situation_lookup for the stored calendar-trip forecast.',
          } }, true);
        }
        if (!sourceAllowed(input.name, input.arguments, disabled)) {
          grant.results.push({ tool: input.name, outcome: 'refused' });
          return say({
            tool: input.name, outcome: 'refused',
            result: { refused: 'That source is disabled in Proactive settings. Nothing was read.' },
          });
        }
      }
      const azureRequested = input.name.startsWith(azureToolPrefix);
      if (azureRequested) grant.azure.attempts += 1;
      const bridge = bridges.find((candidate) => input.name.startsWith(candidate.prefix));
      if (bridge && grant.discovered.has(input.name)) {
        return callRemote(bridge, input.name, input.arguments, door,
          AbortSignal.any([signal, grant.signal, ctx.mcpReq.signal]));
      }
      const tool = app.jarvisTools.get(input.name);
      const visible = tool && (tool.name !== 'navigate_jarvis_ui' || hasBoundUiNavigationSession(grant)) && (grant.brain
        ? isWakeTool(tool.name)
        : isCurrentAssistantTool(tool.name) || isSituationActivationTool(tool.name));
      if (!tool || !visible || (tool.name !== 'search_web' && !grant.discovered.has(tool.name))) {
        if (azureRequested) grant.azure.undiscoveredRefusals += 1;
        return say({ tool: input.name, outcome: 'refused', result: { refused: notFound } });
      }
      const abort = AbortSignal.any([signal, grant.signal, ctx.mcpReq.signal]);
      // What this call does: the operation it names, not the tool's default (a gym list reads), and a writer that declares nothing
      // is still a writer (see tool-effects.ts).
      const effect = effectOf(tool, input.arguments);
      const rehearsal = grant.brain?.rehearsal;
      // What a wake may not do with these arguments is refused here, before the call runs or a rehearsal stubs it.
      const wakeRefused = grant.brain ? tool.wakeRefusal?.(input.arguments) : undefined;
      if (wakeRefused) {
        grant.results.push({ tool: tool.name, outcome: 'refused' });
        rehearsal?.calls.push({ tool: tool.name, arguments: input.arguments, handling: 'ran', outcome: 'refused', note: wakeRefused });
        return say({ tool: tool.name, outcome: 'refused', result: { refused: wakeRefused } }, true);
      }
      // An action tool reachable from a wake must declare a receipt; otherwise it is refused so no wake write can go silent (#2427).
      if (grant.brain && effect === 'action' && !isBrainOnlyTool(tool.name) && !isSituationActivationTool(tool.name) && !tool.receipt) {
        const note = 'This action cannot run in a background wake because it has no confirmation receipt. Nothing was done.';
        grant.results.push({ tool: tool.name, outcome: 'refused' });
        rehearsal?.calls.push({ tool: tool.name, arguments: input.arguments, handling: 'ran', outcome: 'refused', note });
        return say({ tool: tool.name, outcome: 'refused', result: { refused: note } }, true);
      }
      // A read that costs nothing extra and reaches neither Dan's screen nor his devices. A rehearsal and a Home look run these.
      const quietRead = !Object.hasOwn(rehearsalHeldReads, tool.name) &&
        (effect === 'read' || (tool.execution === undefined && readOnlyTools.has(tool.name)));
      // A Home look also runs web and X lookups, each held under Home's caps before it is sent.
      const home = grant.brain?.home;
      const lookupDkk = home && Object.hasOwn(paidLookupWorstCaseDkk, tool.name) ? paidLookupWorstCaseDkk[tool.name] : undefined;
      if (home && tool.name !== 'stage_home_briefing' && !quietRead && lookupDkk === undefined) {
        grant.results.push({ tool: tool.name, outcome: 'refused' });
        return say({ tool: tool.name, outcome: 'refused', result: { refused: homeLookRefusal } }, true);
      }
      let lookup: PaidLookup | undefined;
      // In a rehearsal message_dan runs its checks and delivers nothing itself.
      if (rehearsal && tool.name !== 'message_dan' && !quietRead) {
        return rehearsalStub(grant, tool.name, input.arguments, tool.receipt);
      }
      /** `mayHaveRun`: the route gave up after it could have started the tool, so an action is not reported as having done nothing. */
      const failed = (mayHaveRun: boolean, actionReceiptId?: string, refused = false): PiToolAnswer => {
        grant.results.push({ tool: tool.name, outcome: 'error' });
        const unknown = mayHaveRun && effect === 'action';
        recordWriteOutcome(grant, observedWriteOutcome(tool, effect, 'error', input.arguments, undefined, unknown));
        // A route that gave up after it could have started a write says so in the one shared recovery, not in a line per tool.
        if (unknown && !grant.brain && !grant.smoke) {
          grant.receipts.push(unresolvedReceipt('', tool.receipt ? intentOf(tool.receipt, input.arguments) : undefined));
        } else if (!unknown) {
          noteUnreceipted(grant, { failed: true }, {
            tool: tool.name, args: input.arguments, composes: tool.composesVisual === true, refused, shows,
          });
        }
        return {
          outcome: 'error', isError: true, truncated: false, ...(unknown ? { outcomeUnknown: true } : {}),
          text: JSON.stringify({
            tool: tool.name, outcome: 'error',
            result: unknown
              ? { error: 'The tool did not answer, so it may or may not have gone through. Check before trying again.', outcomeUnknown: true }
              : { error: 'The tool could not run. Nothing is confirmed as done.' },
            ...(actionReceiptId ? { actionReceiptId } : {}),
          }),
        };
      };
      const declared = grant.brain && effect === 'action' ? tool.receipt : undefined;
      const job = grant.brain && declared ? jobFor(grant.brain, tool.name, input.arguments) : undefined;
      if (typeof job === 'string') {
        grant.results.push({ tool: tool.name, outcome: 'refused' });
        return say({ tool: tool.name, outcome: 'refused', result: { refused: job } }, true);
      }
      const dispatch = async (reservation: Reservation | undefined): Promise<PiToolAnswer> => {
        // A wake job brings its own duplicate protection, and a repeatable tool finishes what an earlier attempt started.
        const judged = job || tool.wakeRepeatable ? undefined : reservation;
        const additive = additiveTools.has(tool.name);
        const check = (): PiActionCheck | undefined => judged && { additive, except: additive ? [] : judged.except() };
        const tried = judged ? await alreadyTried(grant, tool.name, door.asked, check()!) : undefined;
        if (tried) return tried;
        let actionReceiptId: string | undefined;
        // Recorded before the write, so a crash or a lost answer cannot lose a change that did happen.
        let complete: (() => Promise<string>) | undefined;
        let written: Awaited<ReturnType<typeof writeAhead>> | undefined;
        try {
          if (job && grant.brain) {
            if (!grant.brain.startJob || !options.actionReceipts) return failed(false);
            const lost = await claimLost(grant, tool.name);
            if (lost) return lost;
            complete = await grant.brain.startJob(job);
            if (job.eventRef) (grant.brain.incomplete ??= new Set()).add(job.eventRef);
          }
          written = declared && grant.brain
            ? await writeAhead(grant.brain, grant.ownerObjectId, tool.name, declared, input.arguments, door.asked,
              { job, id: reservation?.id, check: check() })
            : undefined;
        } catch { return failed(false); }
        if (written && 'refusal' in written) return refused(grant, tool.name, written.refusal);
        const ahead = written;
        // Storing the write-ahead takes time, so the claim is checked again before dispatch. A job keeps its resume handle.
        const moved = effect !== 'read' ? await claimLost(grant, tool.name) : undefined;
        if (moved) {
          await ahead?.discard();
          return moved;
        }
        // Cancellation during the write-ahead is still before dispatch. After inject starts, keep the uncertainty.
        if (abort.aborted) {
          await ahead?.discard();
          return failed(false, ahead?.reused ? ahead.id : undefined);
        }
        try {
          const travel = ['chat', 'voice'].includes(channelOf(grant)) ? (grant.chatTravel ??= new ChatTravel()) : undefined;
          // Aborting inject while Fastify parses the body can send two replies. Let the route check before dispatch.
          const post = () => toolCancel.run(abort,
            () => calendarDiscovery.run(grant.calendarDiscovery, () => pcTurn.run(grant.pcTurn ??= {}, () => chatTravel.run(travel, async () => app.inject({
            method: 'POST',
            url: `/tools/${tool.name}`,
            headers: {
              authorization: `Bearer ${auth.dispatch.token}`,
              'content-type': 'application/json',
              ...(grant.language && (tool.name === 'workspace_command' || tool.name === 'weather')
                ? { 'accept-language': grant.language } : {}),
              ...(job?.tool === 'vault_task_create' ? { 'x-jarvis-task-key': job.key } : {}),
              ...(job?.taskDigest ? { 'x-jarvis-task-digest': job.taskDigest } : {}),
              // The stored owner message of this turn, from the grant. A brain wake has no owner message: it carries its run id.
              ...(grant.smoke === true ? { 'x-jarvis-smoke': 'true' }
                : grant.brain ? { 'x-jarvis-pi': 'wake', 'x-jarvis-brain': grant.brain.runId }
                  : { 'x-jarvis-pi': 'turn', 'x-jarvis-message-id': grant.messageId, ...(grant.activation?.type === 'voice' ? { 'x-jarvis-pi-channel': 'voice',
                    ...(grant.activation.source === 'carplay' ? { 'x-jarvis-voice-surface': 'carplay' } : {}) } : {}) }),
              // A Home check reads without reaching Dan's devices, such as the grocery list's silent wake of his iPhone.
              ...(grant.brain?.home ? { 'x-jarvis-no-device': '1' } : {}),
              ...(grant.activation ? { 'x-jarvis-activation': grant.activation.id } : {}),
            },
            payload: JSON.stringify(input.arguments),
          })))));
          const response = await (lookup ? paidLookup.run(lookup, post) : post());
          // A 4xx or the 503 for a missing store answers before the tool starts; any other status can come after it ran.
          if (response.statusCode !== 200) {
            const mayHaveRun = response.statusCode >= 500 && response.statusCode !== 503;
            if (!mayHaveRun && ahead && declared) {
              if (response.statusCode === 503 && !ahead.reused) {
                await ahead.settle('failed', failedText(intentOf(declared, input.arguments), 'the service is unavailable'));
                return failed(false, ahead.id);
              }
              await ahead.discard();
              return failed(false, ahead.reused ? ahead.id : undefined);
            }
            return failed(mayHaveRun, ahead?.id, response.statusCode === 400);
          }
          const parsed = JSON.parse(response.body) as {
            outcome?: unknown; result?: unknown; confirmation: string; visual?: unknown; partialVisual?: unknown;
          };
          // The route's note about an incomplete visual is for this door only; the model reads the answer without it.
          const partialVisual = typeof parsed.partialVisual === 'string' ? parsed.partialVisual : undefined;
          delete parsed.partialVisual;
          const serialized = partialVisual === undefined ? response.body : JSON.stringify(parsed);
          const outcome = parsed.outcome === 'ok' || parsed.outcome === 'refused' ? parsed.outcome : 'error';
          const outcomeUnknown = outcome === 'error' && typeof parsed.result === 'object' && parsed.result !== null &&
            (parsed.result as { outcomeUnknown?: unknown }).outcomeUnknown === true;
          grant.results.push({ tool: tool.name, outcome });
          // A tool that only presents for some arguments counts in typed Chat, where the visual lands in the reply itself.
          const presents = typeof tool.presentationOnly === 'function'
            ? channelOf(grant) === 'chat' && tool.presentationOnly(input.arguments)
            : tool.presentationOnly === true;
          // Set by the route only for a visual the owner can see; see core/index.ts.
          const attached = parsed.visual === true || partialVisual !== undefined;
          const shown = outcome === 'ok' && presents && attached;
          const observed = observedWriteOutcome(tool, effect, outcome, input.arguments, parsed.result, outcomeUnknown, shown);
          recordWriteOutcome(grant, observed);
          // Staging still uses action replay protection. Only the gateway's successful publication changes Home.
          if (outcome === 'ok' && effect === 'action' && tool.name !== 'stage_home_briefing' &&
              !toolReportsNotDone(parsed.result)) grant.actions.count += 1;
          // A background wake reports a durable change even if the model later fails, but only on the tool's own positive signal:
          // a refusal, a conflict, a pending approval, a replay or an idempotent no-op changed nothing and leaves no receipt, an
          // outcome that is unknown or only partly confirmed is reported as something that may have happened, and a definite failure
          // leaves a plain failed receipt so the owner is told instead of hearing nothing (#2427).
          if (ahead && declared) {
            if (outcome === 'ok') {
              const settled = receiptOutcome(declared, input.arguments, parsed.result);
              if (settled.kind === 'unchanged') {
                await ahead.discard();
                if (ahead.reused) actionReceiptId = ahead.id;
              } else {
                await ahead.settle(settled.kind === 'changed' ? 'confirmed' : 'unconfirmed', settled.confirmation,
                  !(isRecord(parsed.result) && parsed.result.retryJourney),
                  settled.kind === 'changed' ? createdTaskTarget(tool.name, parsed.result) : undefined);
                actionReceiptId = ahead.id;
              }
            } else if (outcomeUnknown) {
              actionReceiptId = ahead.id;
            } else if (outcome === 'error') {
              if (!ahead.reused) {
                await ahead.settle('failed', failedText(intentOf(declared, input.arguments), errorReason(parsed.result)));
              }
              actionReceiptId = ahead.id;
            } else {
              await ahead.discard();
              if (ahead.reused) actionReceiptId = ahead.id;
            }
          }
          if (job && complete && grant.brain && isRecord(parsed.result)) {
            await reconcileJob(grant.brain, job, complete, outcome, parsed.result);
          }
          const readOnly = effect === 'read' || (tool.execution === undefined && readOnlyTools.has(tool.name));
          // The capability catalogue and the grocery list have no page or range selector, so keep every tool, feature and row
          // visible: a shortened row could not be edited without cutting its title.
          const result = grant.brain && outcome === 'ok' && readOnly
            ? withWakeReadEvidence(grant.brain, tool.name, parsed.result, new Date()) : parsed.result;
          if (lookup && outcome === 'ok') home!.found(tool.name, result);
          if (outcome === 'ok' && readOnly) grant.brain?.screenRead?.(tool.name, parsed.result);
          const shortened = outcome === 'ok' && readOnly && tool.name !== 'list_capabilities' && tool.name !== 'grocery_list'
            ? shortenResult(result) : undefined;
          let resultRef: string | undefined;
          if (!grant.brain && !grant.smoke) {
            const notDone = toolReportsNotDone(parsed.result);
            const confirmation = typeof parsed.confirmation === 'string' ? parsed.confirmation : '';
            const readout = outcome === 'ok' && readOnly && !notDone ? readoutOf(tool, parsed.result, input.arguments, grant.language) : undefined;
            const told = toldBy({
              tool: tool.name, readOnly, outcome, notDone, confirmation,
              ...(tool.name === 'calendar_create_events' && isRecord(parsed.result) && parsed.result.status === 'partial' &&
                isRecord(input.arguments) ? { calendarBatch: {
                  items: parsed.result.items, events: input.arguments.events, replayed: parsed.result.replayed === true,
                } } : {}),
              readout: readout?.words, searchEvidence: readout?.evidence === true,
              changed: observed.changed === true, outcomeUnknown: observed.outcomeUnknown === true || outcomeUnknown,
              intent: tool.receipt ? intentOf(tool.receipt, input.arguments) : undefined,
              language: grant.language ?? 'en',
            });
            // An error on an unconfirmed write is told through `unresolved`, so it is kept even when the route sent no sentence.
            if (typeof parsed.confirmation === 'string' || told.unresolved) {
              const chat = channelOf(grant) === 'chat';
              const incomplete = partialVisual !== undefined || shortened !== undefined ||
                (readOnly && saysSomethingIsMissing(parsed.result));
              const gap = chat && outcome === 'ok' && incomplete ? partialVisual || partialNote[grant.language ?? 'en'] : undefined;
              if (chat && outcome === 'ok' && readOnly && !told.failed && !attached) resultRef = nextRef(grant);
              const travelGap = outcome === 'ok' ? calendarTravelGap(tool.name, parsed.result) : undefined;
              const receipt = {
                confirmation,
                action: effect === 'action',
                area: tool.moduleId,
                ...told,
                ...(travelGap ? { travelGap: openTravelGap(tool, travelGap, input.arguments, parsed.result as Record<string, unknown>) } : {}),
                ...(tool.partialReadout && told.answer !== undefined ? { partialReadout: true as const } : {}),
                ...(readout?.link && told.answer !== undefined ? { link: readout.link } : {}),
                ...(outcome === 'ok' && parsed.visual === true && partialVisual === undefined ? { visual: true } : {}),
                ...(outcome === 'ok' && partialVisual !== undefined ? { partialVisual: true as const } : {}),
                ...(gap ? { gap } : {}),
                ...(resultRef ? { ref: resultRef } : {}),
                ...(chat && attached && shows ? { shows } : {}),
                ...(presents ? { presentationOnly: true as const } : {}),
              };
              grant.receipts.push(receipt);
              if (tool.name === 'calendar_add_travel_buffer' && outcome === 'ok' && isRecord(parsed.result) &&
                  parsed.result.status === 'completed') settleTravelGap(grant, input.arguments.toEventId);
              if (chat) {
                const attempt = { tool: tool.name, args: input.arguments, shows,
                  composes: tool.composesVisual === true && (tool.presentationOnly === undefined || presents) };
                if (told.failed) failedAttempts.set(receipt, { ...attempt, refused: outcome === 'refused' });
                else if (outcome === 'ok') supersedeAttempts(grant, { ...attempt, shown: attached });
              }
            }
          }
          const answerText = shortened ? JSON.stringify({ ...parsed, result: shortened, confirmation: `${parsed.confirmation} Result shortened.` })
            : result === parsed.result ? serialized : JSON.stringify({ ...parsed, result });
          const added = { ...(actionReceiptId ? { actionReceiptId } : {}), ...(resultRef ? { resultRef } : {}) };
          return {
            outcome, isError: parsed.outcome === 'error', truncated: shortened !== undefined,
            text: Object.keys(added).length ? JSON.stringify({ ...JSON.parse(answerText), ...added }) : answerText,
            ...(outcomeUnknown ? { outcomeUnknown } : {}),
          };
        } catch {
          return failed(true, ahead?.id);
        }
      };
      const run = async (): Promise<PiToolAnswer> => {
        const lost = declaredEffectOf(tool, input.arguments) !== 'read' ? await claimLost(grant, tool.name) : undefined;
        return lost ?? alone(grant, declared ? grant.brain : undefined, tool.name, door.asked, dispatch);
      };
      // A Home look's paid lookup is held under Home's caps before anything can be sent.
      if (lookupDkk !== undefined) {
        lookup = await home!.hold(lookupDkk);
        if (!lookup) {
          grant.results.push({ tool: tool.name, outcome: 'refused' });
          return say({ tool: tool.name, outcome: 'refused', result: { refused: homeLookupRefusal } }, true);
        }
      }
      // An action is run through the replay check; anything that reads, or whose effect is not classified, simply runs.
      const interactiveGoogle = !grant.brain && !grant.smoke &&
        (tool.name === 'mail_send' || tool.name === 'calendar_create_event' || tool.name === 'calendar_create_events');
      const { answer, duplicate, repeat } = await (effect === 'action'
        ? runAction(grant, door, interactiveGoogle ? () => googleWriteTurn.run(grant, run) : run)
        : run().then(answer => ({ answer, duplicate: false, repeat: false }))).finally(() => lookup?.finished());
      if (rehearsal) {
        const note = answer.outcome === 'ok' ? undefined : rehearsalNote(answer.text);
        rehearsal.calls.push({
          tool: tool.name, arguments: input.arguments, handling: tool.name === 'message_dan' ? 'message' : 'ran', outcome: answer.outcome,
          ...(note === undefined ? {} : { note }),
        });
      }
      return {
        reply: { ...(answer.isError ? { isError: true } : {}), content: [{ type: 'text', text: answer.text }] },
        outcome: answer.outcome, truncated: answer.truncated, duplicate, sameArgsRepeat: repeat,
      };
    }));
    return server;
  }

  return async (app) => {
    options.onDoor?.((signal) => buildServer(app, signal, app.log, false));
    app.route({
      method: ['POST', 'GET', 'DELETE'], url: piMcpPath,
      bodyLimit: maxDoorBodyBytes,
      onRequest: async (request, reply) => {
        reply.header('Cache-Control', 'no-store');
        // Only the managed agent's credential reaches this route; a browser or another service never does.
        if (!request.piMcpAccess) return reply.code(403).send({ error: 'Forbidden' });
        if (request.headers.origin !== undefined || Object.keys(request.query as Record<string, unknown>).length > 0) {
          return reply.code(400).send({ error: 'Invalid PI connector request' });
        }
      },
      handler: async (request, reply) => {
        const controller = new AbortController();
        const abort = () => controller.abort();
        const disconnect = () => { if (!reply.raw.writableEnded) abort(); };
        request.raw.once('aborted', abort);
        reply.raw.once('close', disconnect);
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10 * 60_000)]);
        const handler = createMcpHandler(() => buildServer(app, signal, request.log, true));
        try {
          reply.hijack();
          const incoming = Object.assign(request.raw, { method: request.method, url: request.url });
          await toNodeHandler(handler)(incoming, reply.raw, request.body);
        } finally {
          request.raw.off('aborted', abort);
          reply.raw.off('close', disconnect);
        }
      },
    });
  };
}
