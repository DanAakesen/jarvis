import { AsyncLocalStorage } from 'node:async_hooks';
import { refuseGmailComputerAccess } from '../core/gmail-access-policy.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  isClipboardReadResult,
  isClipboardText,
  isClipboardWriteResult,
  type ClipboardReadResult,
} from '@jarvis/contracts';
import {
  mayHaveHappened, pcActionScope, pcCancellation, pcCommandFailed, pcNotOpen, pcPaused, pcUnreadable,
  type DesktopPcChannel, type DesktopPcStatus,
} from '../core/desktop-pc.js';
import { defaultSettings, readSettings } from '../core/settings.js';
import { isJevFailure } from '../core/jev.js';
import { currentConfirmationTurn } from '../core/owner-interactions.js';
import { readAttachedOwnerMessage } from '../core/owner-message.js';
import {
  afterAppLaunches, isLaunchingApp, isSameApp, listedApps, repeatedAppOpen, turnAppLaunches,
} from '../core/app-launch.js';
import { ToolFailure, ToolRefusal } from '../core/tool-registry.js';
import { windowsTurn, windowsUnboundTurn } from '../core/windows-origin.js';
import { listReadout } from '../core/list-readout.js';
import type { BackendModule } from '../modules.js';
import {
  changesNoText,
  isIrreversibleKeySequence,
  isSafeKeySequence,
  type KeySequence,
} from '../core/keyboard-actions.js';
import { PcInputLedger, interruptedInput, unverifiedInput } from './input-ledger.js';
import {
  captureText,
  checkPcActGoal,
  describePcActStop,
  hasMultipleValues,
  hasQuotedText,
  isObservedApplication,
  newDocumentWrite,
  maxGoalLength,
  sensitiveGoal,
  validControlShape,
  notActed,
  readWindowText,
  runPcAct,
  refusedOwnerIntent,
  staleControl,
  UnconfirmedInput,
  writeRequest,
  type PcActBridge,
  type PcActStepReached,
  type PcActStop,
  type PcActOptions,
  type PcActPlanner,
  type PcActResult,
  type PcActVisionModel,
} from './pc-act.js';
import { runVisionAct, type PcPointModel } from './vision-act.js';

export const DEFAULT_STARTUP_GRACE_MS = 2 * 60_000;
export const pcNotOriginComputer = 'Jarvis could not confirm that the connected PC is the computer this request came from, so nothing was sent.';
const controlActions = new Set<PcCommand['name']>([
  'open_url', 'open_app', 'close_app', 'open_folder', 'focus_window', 'uia_act', 'browser_act', 'media',
  'window_capture', 'window_text', 'click_point', 'scroll_point', 'open_file', 'clipboard_write',
]);
const mediaActions = ['play_pause', 'next', 'previous', 'volume_up', 'volume_down', 'mute'] as const;
const observationNotFound = 'The foreground Windows app or requested control was not found.';
// The process name of the installed Jarvis app, as its snapshots report it.
const jarvisApplication = 'jarvis';
// The plain-text editor whose writes go to a new tab, so nothing Dan already has is changed.
const noteEditor = 'Notepad';
const jarvisInFront = 'Jarvis itself is the window in front, so nothing was clicked or typed in it. Switch to the window Dan means with pc_open target window first; if it is unclear which, ask him. Name Jarvis there only if he means Jarvis.';
const captureNotFound = 'The foreground Windows window is unavailable.';
const captureBlocked = 'Screen capture or visual control is blocked while a sensitive field is focused.';
const unconfirmedOpen = 'The page, app or window this request opened was not confirmed in front, so nothing was clicked or typed. For a website use browser_do; otherwise switch to it with pc_open target window first.';
const overtakenRequest = 'A later request has since used the PC, so nothing was clicked or typed for this one. If you know which window Dan meant, switch to it with pc_open target window first; otherwise tell him.';
const overtakenRun = 'A later request has since used the PC, so Jarvis stopped before another step. Check what was already done before continuing.';
const unopenedRequest = 'The app or window Dan asked to open just before was not confirmed, so nothing was clicked or typed. If you know which window he meant, switch to it with pc_open target window first; otherwise tell him.';
const openedWindowMoved = 'Jarvis could not confirm that the window this request opened is in front, so it stopped. Switch to it with pc_open and check it before continuing.';
const appWindowMoved = (app: string): string =>
  `Jarvis could not confirm that the window this request opened is in front, so it stopped. pc_open target window with value "${app}" returns to that same window; check it before continuing.`;
const startedWindowMoved = 'Jarvis could not confirm that the window this task started in is in front, so it stopped. Check it before continuing.';
const carriedWindowMoved = 'Jarvis could not confirm that the window it last used for Dan is in front, so nothing was clicked or typed. If he means another window, switch to it with pc_open target window first; otherwise ask him.';
const takenOver = 'Dan moved to another window while this ran, so nothing was clicked or typed. Tell him, and ask which window he means if it is unclear.';
const notepadHoldsText = 'That Notepad tab already holds text, so nothing was typed or replaced. Open a new empty tab and write there.';
const applicationChanged = 'The foreground Windows application changed. Observe it again before acting.';
const tabChanged = 'The page this task started on is no longer showing, so Jarvis stopped. Check it before continuing.';
const unprovenWindow = 'This PC app did not identify the window, so Jarvis stopped before another step. Updating the Jarvis Windows app may help.';
const unprovenTab = 'Jarvis cannot tell which Chrome tab is in front, so it stopped before another step.';
const documentMoved = 'The window now shows another tab or document than the one Jarvis was using for Dan, or it cannot be verified, so nothing was clicked or typed. If he means what is showing now, switch to that window with pc_open target window first; otherwise ask him.';
const unconfirmedInput = 'The PC did not confirm an input, so it may or may not have happened.';
// Stops because the target is no longer what Jarvis was working in. Each has its own way back, so they alone do not
// leave the turn's sent input unverified.
const targetStops = new Set([
  observationNotFound, captureNotFound, openedWindowMoved, startedWindowMoved, carriedWindowMoved, takenOver,
  overtakenRequest, overtakenRun, applicationChanged, tabChanged, unprovenWindow, unprovenTab, documentMoved,
  staleControl,
]);
const documentMismatch = 'The new document does not show exactly the requested text. Check it before trying again.';
const codexMoved = 'Codex is no longer in front, so Jarvis stopped. Check Codex before sending the prompt again.';
// The PC matches app names loosely, so only the name in its receipt says that this is Codex.
const codexAppName = /^(?:openai )?codex(?: \((?:beta|preview)\))?$/iu;
const maxTurnTargets = 100;
const pcRefused = 'The PC refused that action.';
interface ChromeTabScan {
  result: Promise<ToolFailure>;
  controller: AbortController;
  waiters: number;
}

/** Only this generic extension error warrants a bounded look at the current tab list. */
export class ChromeOpenUnconfirmed extends ToolFailure {
  // Private so the error stays plain data when it is serialized, and cannot refer back to itself.
  #look: ChromeTabScan | undefined;
  #seen: ToolFailure | undefined;

  constructor() {
    super('Chrome may have opened the page, but the PC could not confirm it. Check Chrome before repeating.', mayHaveHappened);
  }

  /** The one look at Chrome's tabs after this open, in flight or settled, so every caller of the request shares it. */
  get look(): ChromeTabScan | undefined { return this.#look; }
  set look(value: ChromeTabScan | undefined) { this.#look = value; }

  /** The note a finished look earned, which is never this error itself. */
  get seen(): ToolFailure | undefined { return this.#seen; }
  set seen(value: ToolFailure | undefined) { this.#seen = value; }
}

/** This message already opened the address. Nothing new happened, so it takes nothing back from what is known. */
class ChromeAlreadyOpen extends ToolRefusal {}

function openedAgain(url: string): ToolFailure | ToolRefusal {
  const open = chromeScope.getStore()?.work?.opens.get(url);
  if (open?.note && open.proof !== 'verified') return new ToolFailure(open.note.text, mayHaveHappened);
  return new ChromeAlreadyOpen(open?.proof === 'verified'
    ? 'This request already opened and verified that page, so it was not opened again.'
    : 'This request already opened that page, so it was not opened again.');
}

// pc_open and browser_do share one dispatch per owner message and normalized address.
// Background wakes cannot open URLs. Independent artifact clicks have no shared message id.
function createUrlOpens(maxTurns: number) {
  type Entry = { pending?: Promise<void> | undefined; opened?: true; repeat?: ToolFailure };
  const turns = new Map<string, Map<string, Entry>>();
  return async <T>(input: unknown, signal: AbortSignal, send: () => Promise<T>): Promise<T> => {
    const turn = currentConfirmationTurn();
    const url = isRecord(input) && input.target === 'url' && typeof input.value === 'string'
      ? validateUrl(input.value) : undefined;
    if (!url || !turn) return send();
    if (signal.aborted) throw pcCancellation(signal);
    const entries = turns.get(turn) ?? new Map<string, Entry>();
    turns.set(turn, entries);
    if (turns.size > maxTurns) turns.delete(turns.keys().next().value!);
    for (let held = entries.get(url)?.pending; held; held = entries.get(url)?.pending) await untilAborted(held, signal);
    const known = entries.get(url);
    if (known?.opened || known?.repeat) {
      const current = pcTurn.getStore();
      if (current) current.used = heldWindow(current.target);
      // Replaying the first success could also repeat the actions that followed navigation.
      if (known.opened) throw openedAgain(url);
      throw known.repeat instanceof ChromeOpenUnconfirmed ? known.repeat.seen ?? known.repeat : known.repeat;
    }
    let settle!: () => void;
    const entry: Entry = { pending: new Promise<void>((resolve) => { settle = resolve; }) };
    entries.set(url, entry);
    try {
      const result = await send();
      entry.opened = true;
      return result;
    } catch (error) {
      if (error instanceof ToolFailure && error.outcomeUnknown) entry.repeat = error;
      else if (!(error instanceof ToolRefusal || error instanceof ToolFailure)) {
        // Cancellation after dispatch may race creation. A later call must not send again.
        entry.repeat = new ToolFailure('Chrome may have opened the page. Check Chrome before repeating.', mayHaveHappened);
        throw entry.repeat;
      }
      throw error;
    } finally {
      entry.pending = undefined;
      if (!entry.opened && !entry.repeat) entries.delete(url);
      settle();
    }
  };
}
const olderDocumentNote = 'The Jarvis app on this PC cannot make a new document, so nothing was typed and nothing may be typed there. Reopen Jarvis on the PC to update it, then ask again.';
const unprovenDocumentNote = 'No new empty document could be confirmed, so nothing was typed and nothing may be typed there.';
const noNewDocument = 'No new empty document was made, so nothing was typed. Tell Dan, and do not type it into another window of that app.';
const onlyNewDocument = 'This request writes only into the new empty document it made, so nothing was clicked or typed here. Tell Dan.';
const unwrittenDocument = 'Jarvis could not write into the new empty document, so nothing was typed and it will not try again for this request. Tell Dan, and do not type it into another window of that app.';
// What to say of more text for a new document that has, or may have, its one write.
const writtenDocument = {
  entered: 'The first text is already in the new document and no extra text was added. Jarvis cannot add to it. Tell Dan, and do not type it into another window or document.',
  unconfirmed: 'Jarvis could not confirm whether the text reached the new document, and added nothing more. Tell Dan to check it, and do not type it into another window or document.',
} as const;
/** The new document a request typed into, by the app's process name. Spoken follow-ups carry it. */
export type PcWritten = { app: string; text: keyof typeof writtenDocument };
/** A target that is one identified window. */
type WindowTarget = { windowId: string; document?: PcDocument; carried?: true; shown?: PcDocument; apps?: readonly string[] };
/** Where pc_open said follow-on input of the same turn may go. */
// `unnamed`: opened without a window id, which only an older PC app is excused for.
// `carried`: the window an earlier request used, which a follow-up is held to.
// `document`: the tab the open receipt named, or what pc_act worked in. `shown`: what an opened window showed when
// the receipt named no tab; it holds follow-ups only, and the opening turn goes on with the window.
type TurnTarget =
  // `apps`: the names of the app opened into the window, as asked for and as the PC named it.
  | WindowTarget
  // A tab an open receipt named before Chrome showed a window for it.
  | { windowId?: undefined; document: PcDocument; carried?: true; shown?: undefined }
  // `held`: what the turn was on before an open that was refused, or an opened page whose tab could not be proven.
  | { unconfirmed: true; held?: PcWindowUse }
  | { unnamed: true };
/**
 * The Chrome tab, or else the app document by its title, that pc_act worked in. One window shows many of them.
 * It belongs to its windowId: carry or replace the two together.
 */
// A tab named by an open receipt has no url until something is typed, so its redirects stay the same document.
// `lacks`: the app whose new document was never made or written, so follow-ups do not type into what it shows.
export type PcDocument = { tabId: string; url?: string } | { title: string } | { unverified: true; lacks?: string };
export type PcWindowUse = { windowId?: string; document?: PcDocument };
const lacking = (app: string): TurnTarget => ({ unconfirmed: true, held: { document: { unverified: true, lacks: app } } });
function lackedApp(target: TurnTarget | undefined): string | undefined {
  if (!target || 'unnamed' in target) return undefined;
  const document = 'unconfirmed' in target ? target.held?.document : target.document;
  return document && 'lacks' in document ? document.lacks : undefined;
}
// Apps mark unsaved changes in front of the title.
const documentTitle = (title: string): string => title.replace(/^[\s*●]+/u, '');
const forgottenOpen = 'Jarvis no longer knows which window this request opened, so nothing was clicked or typed. Switch to it with pc_open target window first.';
/** A live turn's own window. Its owner holds it, so it lasts exactly as long as the turn, however many others run. */
// `used`: what the turn's latest PC call leaves it on. Unset without a PC call, empty when nothing holds it.
// Pending, refused or failed input and a refused open keep the held window, so a refusal never reads as a release.
// `acted`: the PC confirmed input or an open in the turn, which is what renews a window carried to a follow-up.
// `overtaken`: asked at the moment of use, true once a later request has had the PC.
// `opening`: this turn's latest open. `after`: the opens of earlier requests still at work, latest first, which input
// goes after unless this turn opens something itself. `onCall`: told of each PC call. `wrote`: no more text is typed
// into that app's other windows, where typing replaces what is there. `unconfirmed`: an action in an app may not
// have done what was asked, so the turn's answer must not read as done. `failedStep`: a step failed or an open went
// unproven and nothing else here records it, so the turn is not fully verified.
export type PcTurn = {
  target?: TurnTarget; used?: PcWindowUse; acted?: true; overtaken?: () => boolean; wrote?: PcWritten;
  opening?: PcOpening; after?: readonly Promise<PcOpening | undefined>[]; onCall?: () => void; unconfirmed?: true;
  failedStep?: true;
  /** Factual PC outcome shared across all entry points. A verified correction replaces a refusal. */
  refusal?: string;
  unverifiedResult?: string;
  /** What this message's opens and inputs in Chrome came to, one outcome each. */
  chrome?: ChromeAccount;
  /** Another tool produced a result, so PI's words may report something the Chrome account does not. */
  elsewhere?: true;
  /** Why another action failed, told with the Chrome account when it replaces PI's words. */
  failed?: Set<string>;
  /** Apps the PC proved it opened, told with a later step's refusal or doubt. */
  opened?: string[];
  /** Every input the PC accepted that pressed, typed or changed something: the text it typed, or null for anything else. */
  inputs?: (string | null)[];
  /** The application the latest typed text went into. */
  typedIn?: string;
};
/** What Dan hears about a PC turn: a later step's outcome never takes back the opens the PC proved. */
export const pcReport = (turn: PcTurn, words: string): string =>
  turn.opened?.length ? `Opened ${listedApps(turn.opened)}. ${words}` : words;

/** The PC's own account of a turn, which follows or replaces PI's words. */
export function pcWords(turn: PcTurn): string | undefined {
  const own = turn.unverifiedResult ?? turn.refusal;
  const words = !turn.chrome ? own
    : [own !== undefined && !turn.chrome.covered.has(own) ? own : undefined, turn.chrome.text,
      ...(turn.elsewhere ? [] : turn.failed ?? [])].filter(Boolean).join(' ');
  return words === undefined ? undefined : pcReport(turn, words);
}
const provenOpen = (receipt: unknown): receipt is Record<string, unknown> => isRecord(receipt) &&
  receipt.opened !== false && receipt.inFront !== false && receipt.verified !== false && receipt.newDocument !== false;
// `verified`: what the open proved it landed on, if anything. `refused`: nothing opened. `newDocumentOf`: the app it
// asked for a new document, which never hands input to an earlier window.
export type PcOpening = {
  readonly verified: Promise<PcWindowUse | undefined>; refused?: true; readonly newDocumentOf?: string;
};
export const pcTurn = new AsyncLocalStorage<PcTurn>();
export const createdChromeTab = Symbol('createdChromeTab');
/** `browser_do` requests that ran in the internal pane, whose results Chrome's account does not cover. */
export const paneRequests = new WeakSet<FastifyRequest>();

/** A Chrome step the PC's account already tells; PI's words are kept beside it only when something else ran. */
export function isChromeStep(toolName: string, input: unknown): boolean {
  if (toolName === 'pc_browser_tabs' || toolName === 'pc_browser_snapshot' || toolName === 'pc_browser_act' ||
      toolName === 'pc_act') return true;
  if (!isRecord(input)) return false;
  return (toolName === 'pc_open' && input.target === 'url') ||
    ((toolName === 'browser_do' || toolName === 'browser_do_shared') && input.mode !== 'observe');
}

/** Chat and Voice both use the PC turn's own account when PI's closing words contradict it. */
function noteChromeUnverified(message: string): void {
  const turn = pcTurn.getStore();
  if (!turn) return;
  turn.unconfirmed = true;
  turn.unverifiedResult ??= message;
}

/** How much is proven about a page a message opened in Chrome. Stronger proof replaces weaker, never the reverse. */
export type ChromeProof = 'uncertain' | 'visible' | 'created' | 'verified';
const proofRank: Record<ChromeProof, number> = { uncertain: 0, visible: 1, created: 2, verified: 3 };
const unprovenPage = 'The page this request opened is not verified, so nothing was clicked or typed. Check Chrome, then ask again.';
const tabNotInFront = 'That tab is no longer the one in front, so nothing was clicked or typed. Check Chrome, then ask again.';
const pageMoved = 'The page changed after it was read, so nothing was clicked or typed. Read it again before acting.';
const pageLeft = 'The tab no longer shows the page this request opened, so nothing was clicked or typed. Check Chrome, then ask again.';

interface ChromeOpen {
  readonly url: string;
  tabId?: string;
  proof: ChromeProof;
  /** browser_do opened it, so input on its tab needs the address it asked for, or one a confirmed input led to. */
  exact?: true;
  /** The PC could not say whether it opened. */
  failed?: true;
  /** Nothing but opening it was asked of it. */
  navigated?: true;
  /** Where its tab was last seen instead. */
  seenAt?: string;
  /** Where its latest confirmed input went, until the next read of the tab shows where that led. */
  inputAt?: string | undefined;
  /** The page the first read after a confirmed input showed, where input is allowed too. */
  movedTo?: string;
  /** Chrome's tabs as read before it was asked for: each one's address, and the whole list when one was taken. */
  before?: { readonly seen: ReadonlyMap<string, string>; readonly listed: ReadonlySet<string> | undefined };
  /** What Dan is told about it, and the proof behind those words. */
  note?: { readonly text: string; readonly proof: ChromeProof } | undefined;
}
/** What this message's inputs on one tab came to. */
interface ChromeTabInputs { readonly site: string; done?: Set<string>; refused?: string; unknown?: string }
/** One message's Chrome work: the pages it opened by address, what it read and saw in front, and its inputs by tab. */
interface ChromeWork {
  readonly opens: Map<string, ChromeOpen>; readonly front: Set<string>; readonly inputs: Map<string, ChromeTabInputs>;
  readonly seen: Map<string, string>;
  /** The ids in the last whole listing. */
  listed?: ReadonlySet<string>;
}
export interface ChromeAccount {
  readonly text: string;
  /** Something is unproven, so PI's words cannot stand. */
  readonly doubt: boolean;
  /** Chrome confirmed some input. */
  readonly clicked: boolean;
  /** Refusals the text already tells. */
  readonly covered: ReadonlySet<string>;
  /** This account is why the turn is unconfirmed. */
  readonly marked?: true;
}
/** A PC module's Chrome work by owner message. `pages`: the tab and address behind each snapshot. */
export interface ChromeRecords {
  readonly work: () => ChromeWork | undefined;
  readonly pages: Map<string, { readonly tabId: string; readonly url: string }>;
}
/** Carried by the pc_open tool, so browser_do adds what it verifies to the same record. */
export const chromeRecords = Symbol('chromeRecords');
const chromeScope = new AsyncLocalStorage<{ readonly records: ChromeRecords; readonly work: ChromeWork | undefined }>();

const bounded = <K, V>(map: Map<K, V>, key: K, value: V, limit: number): V => {
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value!);
  return value;
};

// Keyed by the owner message, so the fast path, PI and every tool it switches to share one record.
function createChromeRecords(): ChromeRecords {
  const messages = new Map<string | PcTurn, ChromeWork>();
  return {
    pages: new Map(),
    work: () => {
      const key = currentConfirmationTurn() ?? pcTurn.getStore();
      return key === undefined ? undefined : messages.get(key)
        ?? bounded(messages, key, { opens: new Map(), front: new Set(), inputs: new Map(), seen: new Map() }, maxTurnTargets);
    },
  };
}

const chromeWorkOf = (request: FastifyRequest): ChromeWork | undefined =>
  (request?.server?.jarvisTools?.get('pc_open') as { [chromeRecords]?: ChromeRecords } | undefined)?.[chromeRecords]?.work();

function chromeOpen(work: ChromeWork, url: string): ChromeOpen {
  const address = validateUrl(url) ?? url;
  const open = work.opens.get(address) ?? { url: address, proof: 'uncertain' };
  work.opens.set(address, open);
  return open;
}

function raiseProof(open: ChromeOpen, proof: ChromeProof): void {
  if (proofRank[proof] > proofRank[open.proof]) open.proof = proof;
}

/**
 * Every operation's outcome, each said for its own site. A plain success says nothing, unless a page was only opened or
 * something else is in doubt.
 */
function chromeAccount(work: ChromeWork): ChromeAccount | undefined {
  const lines: { readonly text: string; readonly site?: string }[] = [];
  const covered = new Set<string>();
  const noted = new Set<string>();
  let doubt = false;
  for (const open of work.opens.values()) {
    if (!open.note) continue;
    lines.push({ text: open.note.text, site: siteName(open.url) });
    if (open.tabId) noted.add(open.tabId);
    covered.add(unprovenPage);
    doubt = true;
  }
  const noteCoversRefusal = doubt;
  for (const [tabId, input] of work.inputs) {
    if (input.unknown) {
      lines.push({ text: `Jarvis may have ${input.unknown} on ${input.site}; Chrome did not confirm it. Check the page before repeating.` });
      doubt = true;
    }
    if (input.refused === undefined) continue;
    covered.add(input.refused);
    if (!input.unknown && !noted.has(tabId) && !(noteCoversRefusal && input.refused === unprovenPage)) {
      lines.push({ text: input.refused, site: input.site });
    }
  }
  for (const open of work.opens.values()) {
    if (!open.navigated || open.note) continue;
    const site = siteName(open.url);
    const used = [...work.inputs].some(([tabId, input]) => (input.done || input.unknown) &&
      (tabId === open.tabId || tabId === '' || input.site === site));
    if (used) continue;
    const refused = open.tabId !== undefined && work.inputs.get(open.tabId)?.refused !== undefined;
    lines.push({ text: `Opened ${site} in Chrome${refused ? '.' : '; nothing was clicked or typed there.'}` });
  }
  if (!lines.length) return undefined;
  let clicked = false;
  for (const input of work.inputs.values()) {
    if (!input.done?.size) continue;
    clicked = true;
    lines.push({ text: `Chrome confirmed ${[...input.done].join(' and ')} on ${input.site}.` });
  }
  const text = [...new Set(lines.map(line => lines.length > 1 && line.site ? `${line.site}: ${line.text}` : line.text))];
  return { text: text.join(' '), doubt, clicked, covered };
}

function recompose(work: ChromeWork): void {
  const turn = pcTurn.getStore();
  if (!turn) return;
  const account = chromeAccount(work);
  const marked = turn.chrome?.marked === true || (account?.doubt === true && turn.unconfirmed !== true);
  if (account?.doubt) turn.unconfirmed = true;
  else if (marked && turn.unverifiedResult === undefined) delete turn.unconfirmed;
  if (account) turn.chrome = marked ? { ...account, marked: true } : account;
  else delete turn.chrome;
}

function sayOpen(work: ChromeWork, open: ChromeOpen, text: string): void {
  if (!open.note || proofRank[open.proof] > proofRank[open.note.proof]) open.note = { text, proof: open.proof };
  recompose(work);
}

function proveOpen(work: ChromeWork, open: ChromeOpen): void {
  raiseProof(open, 'verified');
  open.note = undefined;
  recompose(work);
}

/** browser_do opened this address, so input waits for the created tab to show exactly it. */
export function requireChromeAddress(request: FastifyRequest, url: string): void {
  const work = chromeWorkOf(request);
  if (work) chromeOpen(work, url).exact = true;
}

/** Says what is known of an open. A stronger account replaces a weaker one in the turn's final answer. */
export function noteChromeOpen(
  request: FastifyRequest, url: string, text: string, found: { proof?: ChromeProof; seenAt?: string | undefined } = {},
): void {
  const work = chromeWorkOf(request);
  if (!work) return noteChromeUnverified(text);
  const open = chromeOpen(work, url);
  if (found.proof) raiseProof(open, found.proof);
  if (found.seenAt) open.seenAt = found.seenAt;
  sayOpen(work, open, text);
}

/** The created tab was in front at the requested address and its page was read. */
export function provenChromeOpen(request: FastifyRequest, url: string): void {
  const work = chromeWorkOf(request);
  if (work) proveOpen(work, chromeOpen(work, url));
}

/** browser_do had nothing to do on the page beyond opening it. */
export function navigatedChromeOpen(request: FastifyRequest, url: string): void {
  const work = chromeWorkOf(request);
  if (!work) return;
  chromeOpen(work, url).navigated = true;
  recompose(work);
}

const siteOf = (value: URL) => value.hostname.toLowerCase().replace(/^www\./u, '');
const siteName = (url: string | undefined): string => {
  try { return siteOf(new URL(url!)) || 'the page'; } catch { return 'the page'; }
};
function sameSite(left: string, right: string): boolean {
  try { return siteOf(new URL(left)) === siteOf(new URL(right)); } catch { return true; }
}
// The same place with at least the requested query, as an older tab of an earlier identical request shows. Only ever a
// reason to refuse, never leave to act.
function samePage(tabUrl: string, requested: string): boolean {
  try {
    const shown = new URL(tabUrl);
    const asked = new URL(requested);
    const path = (value: URL) => value.pathname.replace(/\/+$/u, '');
    return siteOf(shown) === siteOf(asked) && path(shown) === path(asked) &&
      [...asked.searchParams].every(([key, value]) => shown.searchParams.getAll(key).includes(value));
  } catch {
    return true;
  }
}

// A tab's existence is no leave to act on whatever it shows now. Scheme, host, port, path, query and fragment must be the
// requested address's, or the one the first read after a confirmed input showed.
function inputAllowed(open: ChromeOpen, url: string | undefined): boolean {
  const at = url === undefined || url.length >= 2_048 ? undefined : validateUrl(url);
  return at !== undefined && (at === open.url || at === open.movedTo);
}

// Only the first read of a tab after its confirmed input can show where that input led. A later change is no longer
// that input's, and a tab still without an address has not been read.
function observeChrome(
  work: ChromeWork, command: PcCommand, result: Record<string, unknown>,
): void {
  if (command.name !== 'browser_tabs' && command.name !== 'browser_snapshot') return;
  const tabs = (command.name === 'browser_tabs' ? result.tabs : [{ id: result.tabId, url: result.url }]) as
    { id: string; url: string }[];
  for (const { id, url } of tabs) {
    if (!url) continue;
    work.seen.set(id, url);
    for (const open of work.opens.values()) {
      if (open.tabId !== id || open.inputAt === undefined) continue;
      const at = url.length >= 2_048 ? undefined : validateUrl(url);
      if (at !== undefined && at !== open.inputAt) open.movedTo = at;
      open.inputAt = undefined;
    }
  }
  if (command.name === 'browser_tabs' && !command.arguments.offset && result.nextOffset === null) {
    work.listed = new Set(tabs.map(tab => tab.id));
  }
}

/**
 * Keeps input where this message's opens allow it, and returns the open whose own tab it goes to, which only the input's
 * receipt may prove. `named`: the caller chose the tab by its id; pc_act only takes what is in front. Elsewhere an open
 * browser_do could not verify, or the PC could not confirm, blocks its own site and whatever may be its unknown tab.
 */
function refuseUnprovenInput(
  work: ChromeWork, tabId: string | undefined, url: string | undefined, focused: boolean, named: boolean,
): ChromeOpen | undefined {
  const opens = [...work.opens.values()];
  const own = tabId === undefined ? undefined : opens.find(open => open.tabId === tabId);
  if (own) {
    if (own.exact && !inputAllowed(own, url)) throw new ToolRefusal(own.proof === 'verified' ? pageLeft : unprovenPage);
    return own;
  }
  for (const open of opens) {
    if (open.proof === 'verified') continue;
    const doubted = open.exact === true || open.failed === true;
    // A plain acknowledged pc_open keeps pc_act's own held-window rules.
    if (!doubted && !named) continue;
    // A named tab on another site is another action, unless a failed open may have made it: a tab missing from the whole
    // list read before, or one in front that was not already there showing the same.
    const maybeItsTab = open.failed === true && open.tabId === undefined && tabId !== undefined &&
      (open.before?.seen.get(tabId) === undefined && open.before?.listed?.has(tabId) === false ||
        focused && open.before?.seen.get(tabId) !== url);
    if (named && url !== undefined && !maybeItsTab &&
        !(doubted ? sameSite(url, open.url) || (open.seenAt !== undefined && sameSite(url, open.seenAt))
          : samePage(url, open.url))) continue;
    throw new ToolRefusal(unprovenPage);
  }
  return undefined;
}

// What a confirmed or unconfirmed input is called; a scroll changes nothing worth telling.
const inputKinds: Record<string, readonly [confirmed: string, unconfirmed: string]> = {
  click: ['the click', 'clicked'], type: ['the typing', 'typed'], type_focused: ['the typing', 'typed'],
  select: ['the selection', 'selected an option'], keys: ['the key press', 'pressed keys'],
};

function tabInputs(work: ChromeWork, tabId: string, url: string | undefined): ChromeTabInputs {
  const found = work.inputs.get(tabId) ?? { site: siteName(url) };
  work.inputs.set(tabId, found);
  return found;
}

function inputRefused(work: ChromeWork, tabId: string, url: string | undefined, message: string): void {
  tabInputs(work, tabId, url).refused = message;
  // Chat and Voice say that nothing was done there, whatever PI goes on to claim.
  const turn = pcTurn.getStore();
  if (turn) turn.refusal = message;
  recompose(work);
}

function inputUnconfirmed(work: ChromeWork, tabId: string, url: string | undefined, action: string): void {
  const kind = inputKinds[action];
  if (!kind) return;
  tabInputs(work, tabId, url).unknown = kind[1];
  recompose(work);
}

/** A valid receipt for this input. Nothing else proves an open or answers an earlier doubt. */
function inputConfirmed(
  work: ChromeWork, open: ChromeOpen | undefined, tabId: string, url: string | undefined, action: string,
): void {
  if (open) {
    // A scroll leads nowhere, so nothing read after it can move permission.
    open.inputAt = inputKinds[action] && url !== undefined ? validateUrl(url) : undefined;
    if (open.exact && open.proof !== 'verified') proveOpen(work, open);
  }
  // It also answers whether the rest of the task on that page was done.
  for (const other of work.opens.values()) if (other.tabId === tabId && other.note?.proof === 'verified') other.note = undefined;
  const input = tabInputs(work, tabId, url);
  const kind = inputKinds[action];
  if (kind) (input.done ??= new Set()).add(kind[0]);
  const turn = pcTurn.getStore();
  // A later confirmed input on the same site answers an earlier refusal there; another site's stands.
  for (const other of work.inputs.values()) {
    if (other.site !== input.site || other.refused === undefined) continue;
    if (turn?.refusal === other.refused) delete turn.refusal;
    delete other.refused;
  }
  const standing = [...work.inputs.values()].find(other => other.refused !== undefined)?.refused;
  if (turn && standing !== undefined) turn.refusal ??= standing;
  recompose(work);
}

/** An implicit continuation must not follow focus to a different Chrome tab. */
export function heldChromeTab(): string | undefined {
  const target = pcTurn.getStore()?.target;
  if (!target) return undefined;
  const document = heldWindow(target).document;
  if ('unconfirmed' in target || (document && 'unverified' in document)) throw new ToolRefusal(unconfirmedOpen);
  return document && 'tabId' in document ? document.tabId : undefined;
}
const isOvertaken = (): boolean => pcTurn.getStore()?.overtaken?.() === true;
// A window or Chrome tab of its own proves where input goes, whatever a later request brings forward.
const isPinned = (target: { windowId?: string | undefined; document?: PcDocument } | undefined): boolean =>
  target?.windowId !== undefined || (target?.document !== undefined && 'tabId' in target.document);
/** Where a direct control call records the window its PC action used. */
export const pcUsedWindow = new AsyncLocalStorage<PcWindowUse>();
// What the request a PC command belongs to has sent, so every tool and input path of it shares one record.
const pcLedger = new AsyncLocalStorage<PcInputLedger>();
// Requests that have dispatched input, answered or not. Their window checks read in full again, so that they look for
// the input's result no sooner than a full read would.
const inputDispatched = new WeakSet<PcInputLedger>();
/** Every tool that works on the PC or in a Jarvis browser calls this first, so it cannot leave an older use standing. */
export function startPcUse(): void {
  const turn = pcTurn.getStore();
  if (!turn) return;
  turn.used = {};
  turn.onCall?.();
}

const untilAborted = <T>(pending: Promise<T>, signal: AbortSignal): Promise<T> => new Promise((resolve, reject) => {
  const abort = () => reject(pcCancellation(signal));
  if (signal.aborted) return abort();
  signal.addEventListener('abort', abort, { once: true });
  void pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
});

function heldWindow(target: TurnTarget | undefined): PcWindowUse {
  if (!target || 'unnamed' in target) return {};
  if ('unconfirmed' in target) return { ...target.held };
  const document = target.document ?? target.shown;
  return { ...(target.windowId ? { windowId: target.windowId } : {}), ...(document ? { document } : {}) };
}

// Once a later request has had the PC, the tab in front may be its choice: only this request's own tab stays focused.
function withoutLaterFocus(listed: Record<string, unknown>): Record<string, unknown> {
  const held = heldWindow(pcTurn.getStore()?.target).document;
  const own = held && 'tabId' in held ? held.tabId : undefined;
  return {
    ...listed,
    tabs: (listed.tabs as Record<string, unknown>[]).map(tab => ({ ...tab, focused: tab.focused === true && tab.id === own })),
    note: 'A newer request has used the PC since this one, so the tab now in front is not shown. ' +
      (own ? `This request was on tab ${own}.` : 'Use a tab or address Dan named, or ask him which tab he means.'),
  };
}

function markActed(): void {
  const turn = pcTurn.getStore();
  if (turn) turn.acted = true;
}

// Writes into the same object, so the PC call that started last still has the last word.
function recordUse(use: PcWindowUse | undefined, next: PcWindowUse): void {
  if (!use) return;
  delete use.windowId;
  delete use.document;
  Object.assign(use, next);
}

const clipboardSecretAssignment =
  /(\b(?:password|passwd|pwd|token|access[_ -]?token|refresh[_ -]?token|api[_ -]?key|access[_ -]?key|private[_ -]?key|key|secret|client[_ -]?secret|authorization)\b\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/giu;
const clipboardBearerToken = /\bBearer\s+\S+/giu;
const clipboardKnownToken =
  /\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|js\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43})\b/gu;
const clipboardPrivateKey =
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/gu;

function redactClipboardSecrets(value: string): string {
  return value
    .replace(clipboardSecretAssignment, '$1[REDACTED]')
    .replace(clipboardBearerToken, '[REDACTED]')
    .replace(clipboardKnownToken, '[REDACTED]')
    .replace(clipboardPrivateKey, '[REDACTED PRIVATE KEY]');
}


export type PcCommand =
  | { name: 'open_url'; arguments: { url: string } }
  | { name: 'open_app'; arguments: { app: string; newDocument?: true } }
  | { name: 'close_app'; arguments: { app: string } }
  | { name: 'media'; arguments: { action: typeof mediaActions[number] } }
  | { name: 'open_folder'; arguments: { relativePath: string } }
  | { name: 'open_file'; arguments: { relativePath: string } }
  | { name: 'active_window'; arguments: Record<string, never> }
  // `from` is the Jarvis window Dan asked from; the PC refuses once he has moved on from it.
  | { name: 'previous_window'; arguments: { from: string } }
  | { name: 'focus_window'; arguments: { title: string } | { windowId: string; from?: string } }
  | { name: 'uia_snapshot'; arguments: Record<string, never> | { windowId: string } }
  | {
    name: 'uia_act';
    arguments:
      | {
      snapshotId: string;
      elementIndex: number;
      action: 'click' | 'type' | 'scroll_up' | 'scroll_down';
      confirmed?: boolean;
      text?: string;
      replace?: true;
      expectedValueHash?: string;
      }

      | {
        snapshotId: string;
        action: 'keys';
        keys: KeySequence;
        confirmed: boolean;
        closeIntent: boolean;
      }
      | {
        snapshotId: string;
        action: 'type_focused';
        text: string;
      };
  }
  | { name: 'window_capture'; arguments: { windowId?: string; withText?: true } }
  | { name: 'window_text'; arguments: Record<string, never> | { windowId: string } }
  | {
    name: 'click_point';
    arguments: { snapshotId: string; x: number; y: number; confirmed: boolean; expectedLabel?: string };
  }
  | {
    name: 'scroll_point';
    arguments: { snapshotId: string; x: number; y: number; direction: 'up' | 'down' };
  }

  | { name: 'browser_tabs'; arguments: { offset?: number } }
  | { name: 'browser_snapshot'; arguments: { tabId: string } }
  | { name: 'clipboard_read'; arguments: Record<string, never> }
  | { name: 'clipboard_write'; arguments: { text: string } }
  | {
    name: 'browser_act';
    arguments:
      | {
      tabId: string;
      snapshotId: string;
      elementIndex: number;
      action: 'click' | 'type' | 'select' | 'scroll' | 'wait';
      confirmed?: boolean;
      text?: string;
      value?: string;
      direction?: 'up' | 'down';
      waitMs?: number;
      }
      | {
        tabId: string;
        snapshotId: string;
        action: 'keys';
        keys: KeySequence;
        confirmed: boolean;
        closeIntent: boolean;
      }
      | {
        tabId: string;
        snapshotId: string;
        action: 'type_focused';
        text: string;
      };
  };

type BrowserActionRequest =
  | {
    tabId: string;
    snapshotId: string;
    action: 'keys';
    keys: KeySequence;
    closeIntent: boolean;
    requiresConfirmation: boolean;
  }
  | {
    tabId: string;
    snapshotId: string;
    action: 'type_focused';
    text: string;
    requiresConfirmation?: boolean;
  }
  | {
    tabId: string;
    snapshotId: string;
    elementIndex: number;
    action: 'click';
    requiresConfirmation?: boolean;
  }
  | {
    tabId: string;
    snapshotId: string;
    elementIndex: number;
    action: 'type';
    text: string;
    requiresConfirmation?: boolean;
  }
  | {
    tabId: string;
    snapshotId: string;
    elementIndex: number;
    action: 'select';
    value: string;
    requiresConfirmation?: boolean;
  }
  | {
    tabId: string;
    snapshotId: string;
    elementIndex: number;
    action: 'scroll';
    direction: 'up' | 'down';
    requiresConfirmation?: boolean;
  }
  | {
    tabId: string;
    snapshotId: string;
    elementIndex: number;
    action: 'wait';
    waitMs: number;
    requiresConfirmation?: boolean;
  };

export interface PcModuleOptions {
  /** A channel to use instead of the app's own (tests). */
  readonly desktop?: DesktopPcChannel;
  readonly startupGraceMs?: number;
  /** Told when the PC comes or goes, or its control is paused. */
  readonly onStatusChange?: (online: boolean, controlPaused?: boolean) => void | Promise<void>;
  readonly onStatusError?: (error: unknown) => void;
  readonly pcActPlanner?: PcActPlanner;
  readonly pcActVisionModel?: PcActVisionModel;
  /** Enables the direct loop: one click from each fresh picture of the target window. */
  readonly pcPointModel?: PcPointModel;
  readonly onPcActStep?: PcActOptions['onStep'];
  readonly onPcActStop?: (stop: PcActStop) => void;
  readonly runRequested?: <T>(
    summary: string,
    action: () => Promise<T>,
    signal: AbortSignal,
  ) => Promise<T>;
  /** The .NET tray app, which serves whatever the desktop app does not advertise yet. Goes away with `pc-bridge/`. */
  readonly legacyBridge?: (onChange: () => void) => LegacyPcHost;
}

/** The older PC host. It answers with a checked result or throws the refusal or failure itself. */
export interface LegacyPcHost {
  readonly connected: boolean;
  readonly controlPaused: boolean;
  execute(command: PcCommand, signal: AbortSignal): Promise<Record<string, unknown>>;
  registerRoutes(app: FastifyInstance): void;
  close(): Promise<void>;
}

export interface PcStatus extends DesktopPcStatus {
  /** Which program on the PC is connected: the desktop app, the older tray app, or nothing. */
  readonly host: 'desktop' | 'bridge' | null;
}

export interface PcModule extends BackendModule {
  readonly pc: PcDispatcher;
}

type PcTimingLogger = Pick<FastifyRequest['log'], 'info'>;

/** Sends each command to the desktop app when it serves it, and to the older tray app otherwise. */
export class PcDispatcher {
  private desktop: DesktopPcChannel | undefined;
  private readonly legacy: LegacyPcHost | undefined;
  private unsubscribe: (() => void) | undefined;
  private reported: { online: boolean; paused: boolean } | undefined;
  private statusUpdate = Promise.resolve();
  private startupTimer: NodeJS.Timeout | undefined;
  private graceOver = false;
  private closed = false;

  constructor(private readonly options: PcModuleOptions = {}) {
    this.legacy = options.legacyBridge?.(() => this.statusChanged());
    if (options.desktop) this.bind(options.desktop);
  }

  /** The desktop channel belongs to the app's workspace broker; every tool call and the route setup hand it over. */
  bind(desktop: DesktopPcChannel): void {
    if (this.desktop === desktop || this.closed) return;
    this.unsubscribe?.();
    this.desktop = desktop;
    this.unsubscribe = desktop.onChange(() => this.statusChanged());
    this.statusChanged();
  }

  /** A restart must not report the PC as gone before it had time to reconnect. */
  initialize(): void {
    if (this.closed || this.graceOver || this.startupTimer) return;
    this.startupTimer = setTimeout(() => {
      this.startupTimer = undefined;
      this.graceOver = true;
      this.statusChanged();
    }, this.options.startupGraceMs ?? DEFAULT_STARTUP_GRACE_MS);
    this.startupTimer.unref();
  }

  registerLegacyRoutes(app: FastifyInstance): void { this.legacy?.registerRoutes(app); }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.startupTimer);
    this.startupTimer = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    await this.legacy?.close();
    await this.statusUpdate;
  }

  readStatus(): PcStatus {
    const desktop = this.desktop?.readStatus();
    if (desktop?.connected) return { ...desktop, host: 'desktop' };
    const tray = this.legacy?.connected === true;
    return {
      connected: tray, controlPaused: tray ? this.legacy!.controlPaused : null, appVersion: null,
      chromeExtensionVersion: null, wakeWordEnabled: null, capabilities: [], host: tray ? 'bridge' : null,
    };
  }

  /** Whether the connected desktop app has shown that it ties input to windows. */
  namesWindows(): boolean { return this.desktop?.namesWindows === true; }

  servesDesktop(command: PcCommand['name']): boolean { return this.desktop?.serves(command) === true; }

  async execute(
    command: PcCommand, signal: AbortSignal, logger: PcTimingLogger, windowOnly?: true,
  ): Promise<Record<string, unknown>> {
    const startedAt = performance.now();
    let outcome: 'ok' | 'refused' | 'error' = 'error';
    // The older tray app is a different PC host, so a request from the Windows app never falls back to it.
    const host = this.desktop?.serves(command.name) ? 'desktop'
      : !windowsTurn.getStore() && this.legacy?.connected ? 'bridge' : undefined;
    const request = pcLedger.getStore();
    if (request && sendsInput(command)) inputDispatched.add(request);
    try {
      const result = await this.run(host, command, signal, windowOnly);
      // A receipt naming another action leaves this one unknown, so nothing more is sent for this request.
      if (command.name === 'browser_act' && result.acted === true && result.action !== command.arguments.action) {
        pcLedger.getStore()?.seal();
        throw new ToolFailure(pcUnreadable, mayHaveHappened);
      }
      outcome = 'ok';
      const chrome = chromeScope.getStore()?.work;
      if (chrome) observeChrome(chrome, command, result);
      const turn = pcTurn.getStore();
      if (turn && sendsInput(command) && !scrolls(command)) (turn.inputs ??= []).push(typedText(command));
      return result;
    } catch (error) {
      // Nothing can say whether unanswered input happened, so this request sends no more.
      if (sendsInput(command) && !scrolls(command) && !notActed(error)) pcLedger.getStore()?.seal();
      outcome = error instanceof ToolRefusal ? 'refused' : 'error';
      throw error;
    } finally {
      logger.info({
        command: command.name,
        outcome,
        roundTripMs: Number(Math.max(0, performance.now() - startedAt).toFixed(2)),
      }, 'pc.command_timing');
    }
  }

  private async run(
    host: 'desktop' | 'bridge' | undefined, command: PcCommand, signal: AbortSignal, windowOnly?: true,
  ): Promise<Record<string, unknown>> {
    this.desktop?.assertSameHost();
    // A request from the Windows app acts only on that computer: never on another PC host or the older tray app.
    const origin = windowsTurn.getStore();
    if (windowsUnboundTurn.getStore() || (origin && !this.desktop?.isOriginHost(origin))) {
      throw new ToolRefusal(this.desktop?.connected || this.legacy?.connected ? pcNotOriginComputer : pcNotOpen);
    }
    const ledger = pcLedger.getStore();
    // Once Dan has taken over nothing more acts on his PC, and input that could not be verified is the last sent.
    if (ledger?.interrupted && actsOnPc(command)) throw new ToolRefusal(`${interruptedInput} Tell Dan.`);
    if (ledger?.sealed && sendsInput(command)) throw new ToolRefusal(unverifiedInput);
    if (host === 'bridge') return this.legacy!.execute(command, signal);
    if (host !== 'desktop') {
      throw new ToolRefusal(this.desktop?.connected ? 'This version of Jarvis on the PC cannot do that yet.' : pcNotOpen);
    }
    const desktop = this.desktop!;
    if (desktop.controlPaused && controlActions.has(command.name)) throw new ToolRefusal(pcPaused);
    // Either can move the front window itself, so an unfinished run no longer holds the next one to its window.
    if (ledger && (command.name === 'close_app' ||
        (command.name === 'browser_act' && command.arguments.action !== 'wait'))) ledger.runWindow = undefined;
    const reply = await desktop.request(
      command.name, command.arguments, signal, actsOnPc(command) ? ledger?.userInputSince : undefined, windowOnly);
    if (isRecord(reply)) {
      if (typeof reply.userInput === 'number' && Number.isSafeInteger(reply.userInput) && reply.userInput >= 0)
        ledger?.observeUserInput(reply.userInput);
      else if (ledger?.userInputSince !== undefined ||
          (command.name === 'window_capture' && command.arguments.withText && reply.type === 'result')) ledger?.stop();
      if (reply.error === 'user_input' || reply.error === 'taken') ledger?.stop();
      // The PC's general failure may follow input that already went out.
      if (reply.error === 'failed' && sendsInput(command) && !scrolls(command)) ledger?.seal();
    }
    return readPcReply(command, reply);
  }

  private statusChanged(): void {
    if (this.closed) return;
    const status = this.readStatus();
    const next = { online: status.connected, paused: status.connected && status.controlPaused === true };
    if (!next.online && !this.graceOver && this.reported === undefined) return;
    if (this.reported?.online === next.online && this.reported.paused === next.paused) return;
    this.reported = next;
    try {
      const update = this.options.onStatusChange?.(next.online, next.paused);
      if (update) {
        this.statusUpdate = Promise.all([this.statusUpdate, update]).then(() => {}).catch((error: unknown) => {
          this.options.onStatusError?.(error);
        });
      }
    } catch (error) {
      this.options.onStatusError?.(error);
    }
  }
}

/** Reading the window does nothing on the PC; every other control command does. */
const actsOnPc = (command: PcCommand): boolean =>
  controlActions.has(command.name) && command.name !== 'window_capture' && command.name !== 'window_text';

/** Presses, types or changes something in an app. Opening or switching to one is not counted. */
const sendsInput = (command: PcCommand): boolean =>
  ['uia_act', 'media', 'close_app', 'click_point', 'scroll_point'].includes(command.name) ||
  (command.name === 'browser_act' && command.arguments.action !== 'wait');

const scrolls = (command: PcCommand): boolean => command.name === 'scroll_point' ||
  ((command.name === 'uia_act' || command.name === 'browser_act') &&
    ['scroll', 'scroll_up', 'scroll_down'].includes(command.arguments.action));

/** The exact text a command types into a window control, or null when it does anything else. */
const typedText = (command: PcCommand): string | null => command.name === 'uia_act' &&
  (command.arguments.action === 'type' || command.arguments.action === 'type_focused')
  ? command.arguments.text ?? null : null;

/** Typing keys or text into Chrome's focused field: the PC's `blocked` answer then has two possible causes. */
function isKeyboardCommand(command: PcCommand): boolean {
  return command.name === 'browser_act' &&
    (command.arguments.action === 'keys' || command.arguments.action === 'type_focused');
}

/** Turns the PC's raw answer to one command into its checked result, or throws the refusal or failure Dan should hear. */
export function readPcReply(command: PcCommand, response: unknown): Record<string, unknown> {
  const name = command.name;
  if (!isRecord(response)) throw new ToolFailure(pcUnreadable, mayHaveHappened);
  if (response.type === 'error') {
    const error = response.error;
    if (error === 'not_allowed' && command.name === 'window_capture' && command.arguments.withText)
      throw new ToolRefusal('Update the Jarvis Windows app for paired picture and text capture, then retry. Nothing was clicked.');
    if (name === 'open_url' && error === 'not_created') throw new ToolRefusal('Chrome could not create the tab.');
    if (error === 'not_allowed') throw new ToolRefusal(pcRefused);
    if (error === 'browser_off') throw new ToolRefusal('Chrome automation is off in the Jarvis app settings on the PC.');
    if (error === 'paused') throw new ToolRefusal(pcPaused);
    if (error === 'too_large' && name === 'clipboard_read') throw new ToolRefusal(
      'The clipboard text exceeds the 20 KiB limit; no clipboard content was returned.',
    );
    if (error === 'blocked') throw new ToolRefusal(
      name === 'uia_act'
        ? 'That Windows control is sensitive or unsupported; no action was performed.'
        : name === 'window_capture' || name === 'window_text' || name === 'click_point' || name === 'scroll_point'
          ? captureBlocked
          : isKeyboardCommand(command)
            ? 'Nothing was typed or pressed: Chrome has to be the window in front, and the focused field must not be a sensitive one.'
            : 'Typing into a password, payment-card, one-time-code, or other sensitive field is blocked.',
    );
    // The newer PC app also answers `stale` when the page changed or lost the front, so the words name all three.
    if (error === 'stale' && name === 'browser_act') throw new ToolRefusal(
      'The element or page changed, or Chrome was not in front, so nothing was clicked or typed there.',
    );
    if (error === 'stale') throw new ToolRefusal(
      name.startsWith('uia_') || name === 'click_point' || name === 'scroll_point'
        ? staleControl
        : 'That browser element is stale. Take a new snapshot before acting.',
    );
    if (error === 'covered') throw new ToolRefusal('That browser element is covered by another page element; it was not activated.');
    if (error === 'taken') throw new ToolRefusal(takenOver);
    // Dan used his mouse or keyboard after this request began, so the PC did not act.
    if (error === 'user_input') throw new ToolRefusal(interruptedInput);
    if (error === 'has_text') throw new ToolRefusal(notepadHoldsText);
    // The native connection can be lost while the extension is already creating the tab.
    if (error === 'not_found' && name === 'open_url') throw new ToolFailure(
      'Chrome may have opened the page before the connection was lost. Check Chrome before repeating.', mayHaveHappened,
    );
    if (error === 'not_found' && name.startsWith('browser_')) throw new ToolRefusal('Chrome or the requested local tab is unavailable.');
    if (error === 'not_found' && name === 'close_app') throw new ToolRefusal('No open window of that app was found; nothing was closed.');
    if (error === 'not_found' && name === 'open_app') throw new ToolRefusal('No installed app matched that name; nothing was launched.');
    // By id the PC also answers this after raising the window, when the id no longer names what it then shows.
    if (error === 'not_found' && command.name === 'focus_window' && 'windowId' in command.arguments) throw new ToolFailure(
      'The PC could not confirm that window. It may have closed, or come to the front showing something else.',
      mayHaveHappened,
    );
    if (error === 'not_found') throw new ToolRefusal(
      name === 'window_capture' || name === 'window_text'
        ? captureNotFound
        : name.startsWith('uia_')
          ? observationNotFound
          : 'The requested app, folder, or window was not found.',
    );
    // The desktop host also answers this when something failed after its click or keys went out.
    if (name === 'uia_act' || name === 'click_point' || name === 'scroll_point') {
      throw new ToolFailure(
        'The PC could not complete that command, so it may or may not have happened.', mayHaveHappened,
      );
    }
    // The Chrome extension makes the tab before it brings the window forward, so its general failure can follow a page
    // that did open. Retrying could open it twice, and "failed" would deny a tab Dan can see.
    if (name === 'open_url') throw new ChromeOpenUnconfirmed();
    throw new ToolFailure(pcCommandFailed);
  }
  if (response.type !== 'result' || !validResult(name, response.result)) throw new ToolFailure(pcUnreadable, mayHaveHappened);
  // The PC read its new document back after the write, and it does not show the text.
  if (name === 'uia_act' && response.result.written === false) throw new ToolFailure(documentMismatch, mayHaveHappened);
  return response.result;
}

export function createPcModule(options: PcModuleOptions = {}): PcModule {
  const pc = new PcDispatcher(options);
  // What each request has sent to the PC, so no later call in it sends the same thing again.
  const turnLedgers = new Map<string, PcInputLedger>();
  const ledgerOf = (turn: string): PcInputLedger => {
    const ledger = turnLedgers.get(turn) ?? new PcInputLedger();
    turnLedgers.set(turn, ledger);
    if (turnLedgers.size > maxTurnTargets) turnLedgers.delete(turnLedgers.keys().next().value!);
    return ledger;
  };
  const bound = <T extends BackendModule['tools'][number]>(tool: T): T => ({
    ...tool,
    execute: (input: unknown, request: FastifyRequest, signal: AbortSignal) => {
      if (!options.desktop) pc.bind(request.server.workspaceCommands.desktopPc);
      const turn = pcTurn.getStore();
      const held = heldWindow(turn?.target);
      startPcUse();
      // The listing and inspection following an open do not release its tab to a later Voice follow-up.
      if (turn && held.document && 'tabId' in held.document &&
          (tool.name === 'pc_browser_tabs' || ((tool.name === 'pc_browser_snapshot' || tool.name === 'pc_browser_act') &&
            isRecord(input) && input.tabId === held.document.tabId))) turn.used = held;
      const turnId = currentConfirmationTurn();
      const ledger = turnId ? ledgerOf(turnId) : new PcInputLedger();
      const work = chrome.work();
      const openedUrl = tool.name === 'pc_open' && isRecord(input) && input.target === 'url' && typeof input.value === 'string'
        ? input.value : undefined;
      // What Chrome showed before this open, kept only if the open happens or may have.
      const before = work && openedUrl !== undefined ? { seen: new Map(work.seen), listed: work.listed } : undefined;
      const run = () => pcLedger.run(ledger, () => chromeScope.run({ records: chrome, work },
        () => pcActionScope()(() => tool.execute(input, request, signal))));
      // Nothing of this turn works on the PC before the apps it launched have their receipts.
      const launched = turnAppLaunches(request.server?.toolCallStore ?? undefined);
      // A proven open answers Dan's words for that app, and stays true whatever happens next.
      const noteOpened = (app: string, receipt: unknown): void => {
        if (!provenOpen(receipt)) return;
        const name = typeof receipt.app === 'string' ? receipt.app : app;
        ledger.actions.opened.add(app);
        if (!isSameApp(app, name)) ledger.actions.opened.add(name);
        if (turn && !turn.opened?.some((known) => isSameApp(known, name))) (turn.opened ??= []).push(name);
      };
      const execute = () => launched.length
        ? untilAborted(Promise.all(launched.map((launch) => launch.settled)), signal)
          .then((outcomes) => {
            outcomes.forEach((outcome, at) => {
              if (outcome.state === 'opened') noteOpened(launched[at]!.app, outcome.receipt);
            });
            return afterAppLaunches(launched, run);
          })
        : run();
      const failed = (error: unknown): never => {
        if (turn && !(error instanceof ChromeAlreadyOpen)) turn.failedStep = true;
        if (openedUrl !== undefined && error instanceof ToolFailure && error.outcomeUnknown) {
          if (work) {
            const open = chromeOpen(work, openedUrl);
            open.failed = true;
            open.before ??= before!;
          }
          noteChromeOpen(request, openedUrl, error.message);
        }
        throw error;
      };
      if (openedUrl !== undefined) {
        return execute().then((result) => {
          const tabId = isRecord(result) ? (result as { [createdChromeTab]?: unknown })[createdChromeTab] : undefined;
          if (work) {
            const open = chromeOpen(work, openedUrl);
            open.before ??= before!;
            if (typeof tabId === 'string') {
              open.tabId = tabId;
              raiseProof(open, 'created');
            }
            // browser_do says itself when opening was all it had to do; a direct open is only that. An older PC app's
            // note can name another browser, so PI's words carry it instead.
            if (!open.exact && !(isRecord(result) && 'note' in result)) open.navigated = true;
            recompose(work);
          }
          return result;
        }, failed);
      }
      if (tool.name === 'pc_open' && isRecord(input) && input.target === 'app' && typeof input.value === 'string') {
        const app = input.value;
        return execute().then((result) => {
          if (turn && !provenOpen(result)) turn.failedStep = true;
          noteOpened(app, result);
          return result;
        }, failed);
      }
      if (tool.name !== 'pc_act') return execute().then(undefined, failed);
      // This boundary also sees a refusal before observation, including a lost host, focus or input counter.
      // Serialize this turn's proposals so a concurrent retry cannot pass an unresolved owner decision.
      const invoke = ledger.runAction(async () => {
        signal.throwIfAborted();
        if (ledger.actions.refused) throw new ToolRefusal(refusedOwnerIntent);
        return execute();
      });
      if (!turn) return invoke;
      return invoke.then(result => {
        if (ledger.outstanding && !ledger.sealed) {
          turn.unconfirmed = true;
          turn.unverifiedResult = ledger.outstanding;
        } else if (isRecord(result) && result.status === 'completed' && !ledger.sealed) {
          delete turn.refusal;
          if (!turn.acted || !turn.unverifiedResult || ledger.hasClicks || result.textEntered === true) {
            delete turn.unconfirmed;
            delete turn.unverifiedResult;
          }
          // Work elsewhere proves nothing about a page that is still unverified.
          if (work) recompose(work);
        }
        return result;
      }, (error: unknown) => {
        const reason = error instanceof ToolRefusal || error instanceof ToolFailure
          ? error.message : 'Jarvis could not complete the PC request.';
        if (ledger.outstanding || ledger.sealed || (error instanceof ToolFailure && error.outcomeUnknown)) {
          turn.unconfirmed = true;
          turn.unverifiedResult ??= ledger.outstanding ?? reason;
        } else if (!turn.acted || !ledger.history().length) {
          // A successful open is not evidence that the action inside that window happened.
          turn.refusal = reason;
        } else turn.failedStep = true;
        throw error;
      });
    },
  });
  const targets = createTurnTargets();
  const chrome = createChromeRecords();
  const urlOpens = createUrlOpens(maxTurnTargets);
  // Windows a request has already sent input to, so its own later runs do not pull them in front again.
  const typedWindows = new Set<string>();
  // Window ids of the empty documents the PC made, with their app. Each is already a new tab and takes one write.
  const blankDocuments = new Map<string, string>();
  // One new document per app and turn: a repeat gets the same one, and an unknown outcome is never retried.
  // Such a turn writes into that app only there. `inherited`: an earlier request's failure, not this one's.
  type TurnDocument = {
    app: string; made?: Promise<Record<string, unknown>>; failed?: true; written?: true; inherited?: true;
    text?: PcWritten['text'];
  };
  const noDocument = (app: string, documents: readonly TurnDocument[]): string => {
    const wrote = pcTurn.getStore()?.wrote;
    const unconfirmed = (wrote?.text === 'unconfirmed' && isSameApp(app, wrote.app)) ||
      documents.some((entry) => entry.text === 'unconfirmed' && isSameApp(app, entry.app));
    return unconfirmed ? writtenDocument.unconfirmed : noNewDocument;
  };
  const turnDocuments = new Map<string, TurnDocument[]>();
  const documentsOf = (turn: string): TurnDocument[] => {
    const documents = turnDocuments.get(turn) ?? [];
    turnDocuments.set(turn, documents);
    if (turnDocuments.size > maxTurnTargets) turnDocuments.delete(turnDocuments.keys().next().value!);
    return documents;
  };
  const inheritDocument = (): void => {
    const turn = currentConfirmationTurn();
    const app = lackedApp(targets.peek());
    if (turn && app && !turnDocuments.get(turn)?.some((entry) => isSameApp(app, entry.app))) {
      documentsOf(turn).push({ app, failed: true, inherited: true });
    }
  };
  const holdUse = (): PcWindowUse | undefined => {
    const use = pcTurn.getStore()?.used;
    if (use) recordUse(use, heldWindow(targets.get()));
    return use;
  };
  // Input said while an earlier request is still opening something goes where that open proves, never to what was in
  // front before it. A window this turn named itself stands.
  const followOpen = async (use: PcWindowUse | undefined, signal: AbortSignal): Promise<void> => {
    const turn = pcTurn.getStore();
    const after = turn?.after;
    if (!turn || !after) return;
    const own = targets.get();
    if (own && !('carried' in own && own.carried)) return;
    let asked = false;
    let found: PcWindowUse | undefined;
    let lacked: string | undefined;
    try {
      for (const entry of after) {
        const opening = await untilAborted(entry, signal);
        if (!opening) continue;
        asked = true;
        lacked = opening.newDocumentOf;
        found = await untilAborted(opening.verified, signal);
        // A refused open opened nothing, so an earlier one still counts.
        if (found || !opening.refused) break;
      }
    } catch (error) {
      // A stopped wait used nothing, so it does not take the PC from the request still opening.
      delete turn.used;
      throw error;
    }
    if (turn.after !== after) return;
    delete turn.after;
    if (!asked) return;
    if (!found && lacked) {
      targets.set(lacking(lacked));
      recordUse(use, heldWindow(lacking(lacked)));
      inheritDocument();
      throw new ToolRefusal(noNewDocument);
    }
    if (!found) {
      targets.set({ unconfirmed: true });
      delete turn.used;
      throw new ToolRefusal(unopenedRequest);
    }
    targets.set(found.windowId ? { ...found, windowId: found.windowId } : { document: found.document! });
    recordUse(use, found);
  };
  const openTarget = async (
    input: unknown, signal: AbortSignal, logger: PcTimingLogger,
    accepts: (result: Record<string, unknown>) => boolean,
    send = () => runPcOpen(pc, input, signal, logger),
  ) => {
    const use = holdUse();
    const held = use ? { ...use } : undefined;
    const previous = targets.peek();
    // A sibling window of the same app can carry the same name, so the held one is asked for by its own id.
    const own = previous && namesHeldWindow(input, previous) ? previous : undefined;
    const creating = isRecord(input) && input.newDocument === true && typeof input.value === 'string' ? input.value : undefined;
    // Until this open is confirmed, follow-on input must not fall back to whatever is in front.
    const pending: TurnTarget = creating ? lacking(creating) : { unconfirmed: true };
    targets.set(pending);
    // Naming another window lets go of the held one at once: a stopped or unverified open may already have moved the PC.
    recordUse(use, heldWindow(pending));
    let receipt: Record<string, unknown>;
    try {
      receipt = await (own ? runPcOpen(pc, { target: 'window', value: own.windowId }, signal, logger) : send());
    } catch (error) {
      // A refusal opened nothing, so the turn stays where it was. Not so for an app launched beside the turn: the turn
      // did not see that refusal, so its input must not reach the earlier window as if it were the new app.
      const nothingMoved = error instanceof ToolRefusal || (error instanceof ToolFailure && !error.outcomeUnknown);
      // A Chrome tab may have changed when the PC raised the window without confirming it.
      const tabHeld = own?.document !== undefined && 'tabId' in own.document;
      if (own && (nothingMoved || (!tabHeld && own.apps !== undefined)) && targets.get() === pending) {
        // The PC would not raise the window this turn is already on. pc_act still reads that exact window before any
        // input, so it types only if the window really is in front.
        targets.set(own);
        recordUse(use, heldWindow(own));
      } else if (held && !creating && !isLaunchingApp() && error instanceof ToolRefusal && targets.get() === pending) {
        targets.set({ unconfirmed: true, held });
        recordUse(use, held);
      }
      throw error;
    }
    // The tab identity is for holding input, not for the model.
    const { tab: namedTab, ...result } = receipt;
    const tab = typeof namedTab === 'string' ? namedTab : undefined;
    // browser_do calls this tool in-process. Keep the created identity out of serialized tool results.
    if (isRecord(input) && input.target === 'url' && tab && tab !== 'unknown' && tab !== 'none') {
      Object.defineProperty(result, createdChromeTab, { value: tab });
    }
    // A later open of this turn has replaced this one, so this receipt no longer says where follow-on input goes.
    const current = targets.get();
    if (current && current !== pending) {
      // Another app of the same request opened too; it just is not the one follow-on input goes to.
      if (isLaunchingApp()) markActed();
      return result;
    }
    // Another app than the caller asked for never becomes the target of follow-on input.
    if (accepts(result)) {
      const opened = creating && result.newDocument === false
        ? lacking(typeof result.app === 'string' ? result.app : creating)
        : openedTarget(result, tab, isRecord(input) && input.target === 'url');
      if (isRecord(input) && input.target === 'app' && 'windowId' in opened && opened.windowId) {
        opened.apps = [...new Set([input.value, result.app].filter((app): app is string => typeof app === 'string'))];
      }
      if (own?.apps && 'windowId' in opened && opened.windowId === own.windowId) opened.apps = own.apps;
      targets.set(opened);
      const kept = heldWindow(opened);
      recordUse(use, kept);
      markActed();
      const used = pcUsedWindow.getStore();
      // A new target: whatever window, tab or document was used before it no longer applies.
      if (kept.windowId || kept.document) recordUse(used, kept);
      // Only an app open or a window switch can land in a Chrome window that was already showing tabs. A receipt
      // without a tab is from an older PC app, so the tab is looked up now.
      const mayBeChrome = result.activated === true ||
        (typeof result.app === 'string' && /chrom(?:e|ium)/iu.test(result.app));
      if (tab === undefined && 'windowId' in opened && opened.windowId && mayBeChrome && result.inFront !== false &&
          pc.namesWindows()) {
        const shown = await readShownTab(pc, opened.windowId, signal, logger);
        if (shown && targets.get() === opened) {
          opened.shown = shown;
          recordUse(use, heldWindow(opened));
          if (used?.windowId === opened.windowId && !used.document) used.document = shown;
        }
      }
    }
    return result;
  };
  // Sends the new-document request for an app, also one this turn already launched: the PC adds the tab to it.
  const newDocument = (
    input: Record<string, unknown> & { value: string }, signal: AbortSignal, logger: PcTimingLogger,
  ) => () => {
    const made = (async (): Promise<Record<string, unknown>> => {
      try {
        const receipt = await runPcOpen(pc, input, signal, logger);
        if (!isWindowId(receipt.windowId) || receipt.inFront === false) {
          // Without that document's id, input could reach text Dan already had, so the turn is held to nothing.
          const unproven: Record<string, unknown> = { ...receipt, inFront: false, newDocument: false, note: unprovenDocumentNote };
          delete unproven.windowId;
          return unproven;
        }
        blankDocuments.set(receipt.windowId, input.value);
        if (blankDocuments.size > maxTurnTargets) blankDocuments.delete(blankDocuments.keys().next().value!);
        return { ...receipt, newDocument: true };
      } catch (error) {
        // An older PC app refuses the argument before doing anything. A plain open could hand over text Dan already has.
        if (!(error instanceof ToolRefusal && error.message === pcRefused)) throw error;
        return { app: input.value, inFront: false, newDocument: false, note: olderDocumentNote };
      }
    })();
    const turn = currentConfirmationTurn();
    if (!turn) return made;
    const documents = documentsOf(turn);
    let entry = documents.find((candidate) => !candidate.made && isSameApp(input.value, candidate.app));
    if (!entry) documents.push(entry = { app: input.value });
    const asked = entry;
    asked.made = made;
    delete asked.failed;
    delete asked.inherited;
    delete asked.written;
    delete asked.text;
    void made.then((receipt) => { if (receipt.newDocument === false) asked.failed = true; }, (error: unknown) => {
      asked.failed = true;
      // A refusal opened nothing, such as an ambiguous name, so a later call of the turn may ask again.
      if (error instanceof ToolRefusal) delete asked.made;
    });
    return made;
  };
  const open = async (
    input: unknown, signal: AbortSignal, logger: PcTimingLogger,
    accepts: (result: Record<string, unknown>) => boolean = () => true,
  ) => {
    inheritDocument();
    if (isRecord(input) && input.newDocument === true && input.target !== 'app') {
      // Only an app can make one. Dropping the flag would leave a window with Dan's text open to typing.
      targets.set({ unconfirmed: true });
      throw new ToolRefusal('A new document is made by app name: use pc_open with target app and newDocument.');
    }
    let requested = input;
    let send: (() => Promise<Record<string, unknown>>) | undefined;
    if (isRecord(input) && input.target === 'app' && typeof input.value === 'string') {
      const app = input.value;
      const id = currentConfirmationTurn();
      const document = id ? turnDocuments.get(id)?.find((entry) => entry.made && isSameApp(app, entry.app)) : undefined;
      if (document?.made) {
        const receipt = await untilAborted(document.made, signal);
        const held = heldWindow(targets.get()).windowId;
        // No document was made, so a repeat holds the turn to nothing, not to wherever it has moved since.
        if (typeof receipt.windowId !== 'string') send = async () => ({ ...receipt, alreadyOpened: true });
        else if (!held || held === receipt.windowId) return { ...receipt, alreadyOpened: true };
        else requested = { target: 'window', value: receipt.windowId };
      } else {
        const already = repeatedAppOpen(app, () => heldWindow(targets.get()).windowId);
        if (input.newDocument === true) send = newDocument({ ...input, value: app }, signal, logger);
        else if (already && 'receipt' in already) return already.receipt;
        else if (already) requested = { target: 'window', value: already.switchTo };
      }
    }
    const turn = pcTurn.getStore();
    if (!turn) return openTarget(requested, signal, logger, accepts, send);
    // This turn names its own target now, so earlier requests no longer say where its input goes.
    delete turn.after;
    let proven: PcWindowUse | undefined;
    let settle!: () => void;
    const newDocumentOf = isRecord(requested) && requested.newDocument === true && typeof requested.value === 'string'
      ? requested.value : undefined;
    const opening: PcOpening = turn.opening = {
      verified: new Promise((resolve) => { settle = () => resolve(proven); }),
      ...(newDocumentOf ? { newDocumentOf } : {}),
    };
    try {
      return await openTarget(requested, signal, logger, accepts, send);
    } catch (error) {
      // A refused new document still leaves the request unable to type into what was there before.
      if (error instanceof ToolRefusal && !newDocumentOf) opening.refused = true;
      throw error;
    } finally {
      // A refused switch may have kept the window this turn was on.
      const target = turn.target;
      if (target && !('unconfirmed' in target) && !('unnamed' in target)) proven = heldWindow(target);
      settle();
    }
  };
  return {
    id: 'pc',
    pc,
    tools: ([
      {
        name: 'pc_open',
        description: 'Use when Dan asks to use his PC; questions about Azure, GitHub, notes or Jarvis are answered with their own tools instead. Open a website in the external browser (Chrome, with Dan’s sign-ins, never Edge) with target url (full https address), any installed app by name (target app, e.g. spotify), a folder or file under C:\\Repo in VS Code, or a window on Dan’s PC. On Windows desktop Chat turns, default web navigation ("go to", "open") uses browser_do in the internal browser; use pc_open target url only when Dan asks for the external browser (Chrome), or from iPhone/web. Use browser_do for work on a website. When Dan wants text put into a new, empty document or tab of an app, set newDocument true with target app, also if the app is already opening: the result is that empty document, so do not open another tab before typing.',
        inputSchema: {
          type: 'object',
          properties: {
            target: { type: 'string', enum: ['url', 'app', 'folder', 'file', 'window'] },
            value: { type: 'string', minLength: 1, maxLength: 2048 },
            newDocument: { type: 'boolean' },
          },
          required: ['target', 'value'],
          allOf: [{
            if: { properties: { target: { const: 'app' } }, required: ['target'] },
            then: { properties: { value: { type: 'string', maxLength: 128 } } },
          }],
          additionalProperties: false,
        },
        sensitive: true,
        [chromeRecords]: chrome,
        execute: (input, request, signal) => urlOpens(input, signal, () => open(input, signal, request.log)),
      },
      {
        name: 'pc_close',
        description: 'Use when Dan asks to use his PC; questions about Azure, GitHub, notes or Jarvis are answered with their own tools instead. Close an app on Dan’s PC by its name (e.g. Visual Studio Code - Insiders, Spotify). The app is asked to close normally, so it can still offer to save unsaved work; no confirmation is needed.',
        inputSchema: {
          type: 'object',
          properties: { app: { type: 'string', minLength: 1, maxLength: 128 } },
          required: ['app'],
          additionalProperties: false,
        },
        reflexSafe: true,
        execute: (input, request, signal) => runPcClose(pc, input, signal, request.log),
      },
      {
        name: 'pc_media',
        description: 'Use when Dan asks to use his PC; questions about Azure, GitHub, notes or Jarvis are answered with their own tools instead. Control Windows media playback or volume with play_pause, next, previous, volume_up, volume_down, or mute.',
        inputSchema: {
          type: 'object',
          properties: { action: { type: 'string', enum: mediaActions } },
          required: ['action'],
          additionalProperties: false,
        },
        reflexSafe: true,
        execute: (input, request, signal) => runPcMedia(pc, input, signal, request.log),
      },
      {
        name: 'pc_active_window',
        description: 'Return the title of the active window on Dan’s PC. Use when Dan asks which window or app is in front on his PC.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        execute: async (_input, request, signal) => {
          const use = holdUse();
          // Looking never moves the turn off a held window.
          const held = use ? { ...use } : {};
          const tabs: { id: string; url: string; alone: boolean }[] = [];
          const read = () => readWindowsObservation(pc, 'uia_snapshot', signal, request.log, undefined,
            use ? (tab) => { tabs.push(tab); } : undefined);
          const before = await read();
          const result = await pc.execute({ name: 'active_window', arguments: {} }, signal, request.log);
          const after = await read();
          if (after.application !== before.application || typeof result.title !== 'string')
            throw new ToolRefusal('The foreground Windows application cannot be verified.');
          if (use && isWindowId(result.windowId) && !held.document &&
              (!held.windowId || held.windowId === result.windowId)) {
            const [first, last] = tabs;
            if (after.application !== 'chrome') {
              Object.assign(use, { windowId: result.windowId, document: { title: documentTitle(result.title) } });
            } else if (first?.alone && last?.alone && first.id === last.id && first.url === last.url) {
              Object.assign(use, { windowId: result.windowId, document: { tabId: last.id, url: last.url } });
            }
          }
          return { title: result.title, ...(typeof result.windowId === 'string' ? { windowId: result.windowId } : {}) };
        },
      },
      {
        name: 'pc_clipboard_read',
        description: 'Read text from Dan’s Windows clipboard only when Dan explicitly asks in the current message. Never read it proactively or based on an earlier turn. Obvious passwords, keys, and tokens are redacted before returning the text.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        sensitive: true,
        execute: async (_input, request, signal) => {
          const before = await readWindowsObservation(pc, 'uia_snapshot', signal, request.log);
          const result = await pc.execute(
            { name: 'clipboard_read', arguments: {} },
            signal,
            request.log,
          );
          if (!isClipboardReadResult(result)) throw new ToolFailure(pcUnreadable, mayHaveHappened);
          const after = await readWindowsObservation(pc, 'uia_snapshot', signal, request.log);
          if (after.application !== before.application)
            throw new ToolRefusal('The foreground Windows application changed before clipboard export.');
          const readResult: ClipboardReadResult = { text: redactClipboardSecrets(result.text) };
          return readResult;
        },
      },
      {
        name: 'pc_clipboard_write',
        description: 'Write the exact text Dan provides in the current message to the Windows clipboard. Call only when he explicitly asks; never infer text from earlier context. Text is limited to 20 KiB. An empty string clears the clipboard.',
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string', maxLength: 20 * 1024 } },
          required: ['text'],
          additionalProperties: false,
        },
        sensitive: true,
        execute: async (input, request, signal) => {
          if (!isRecord(input) || Object.keys(input).length !== 1 || !isClipboardText(input.text)) {
            throw new ToolRefusal('Provide only clipboard text no larger than 20 KiB.');
          }
          const result = await pc.execute(
            { name: 'clipboard_write', arguments: { text: input.text } },
            signal,
            request.log,
          );
          if (!isClipboardWriteResult(result)) throw new ToolFailure(pcUnreadable, mayHaveHappened);
          return result;
        },
      },
      {
        name: 'pc_browser_tabs',
        description: 'List open tabs in the external browser (Chrome) with their title, URL, and whether each is focused. If nextOffset is non-null, request the next page with that offset. This reads tab metadata only.',
        inputSchema: {
          type: 'object',
          properties: { offset: { type: 'integer', minimum: 0, maximum: 5000 } },
          additionalProperties: false,
        },
        sensitive: true,
        // Tabs are told by title only, never by their address; a next page is told as cut off.
        readout: listReadout({
          items: 'tabs',
          noun: { en: { one: 'open browser tab', many: 'open browser tabs' }, da: { one: 'åben browserfane', many: 'åbne browserfaner' } },
          describe: item => [item.title],
          more: ['nextOffset'],
        }),
        execute: async (input, request, signal) => {
          const offset = isRecord(input) && Object.keys(input).length === 1 &&
            Number.isInteger(input.offset) && (input.offset as number) >= 0 && (input.offset as number) <= 5000
            ? input.offset as number
            : isRecord(input) && Object.keys(input).length === 0 ? undefined : null;
          if (offset === null) throw new ToolRefusal('Provide a valid browser tab page offset.');
          const result = await pc.execute({
            name: 'browser_tabs', arguments: offset === undefined ? {} : { offset },
          }, signal, request.log);
          if (!validBrowserTabs(result)) throw new ToolFailure(pcUnreadable, mayHaveHappened);
          const front = (result.tabs as { id: string; focused: boolean }[]).filter(tab => tab.focused);
          if (front.length === 1) chromeScope.getStore()?.work?.front.add(front[0]!.id);
          // Asked after the listing: a newer request can take the PC while this one waits for it.
          return isOvertaken() ? withoutLaterFocus(result) : result;
        },
      },
      {
        name: 'pc_browser_snapshot',
        description: 'Take a fresh snapshot of visible actionable controls in one listed external browser (Chrome) tab. Use only its returned element indexes for actions; never provide selectors, coordinates, or scripts.',
        inputSchema: {
          type: 'object',
          properties: { tabId: { type: 'string', minLength: 1, maxLength: 128 } },
          required: ['tabId'],
          additionalProperties: false,
        },
        sensitive: true,
        execute: async (input, request, signal) => {
          if (!isRecord(input) || Object.keys(input).length !== 1 ||
              typeof input.tabId !== 'string' || !isTabId(input.tabId)) {
            throw new ToolRefusal('Choose a tab returned by pc_browser_tabs.');
          }
          const target = await readBrowserTarget(pc, input.tabId, signal, request.log);
          const result = await pc.execute({
            name: 'browser_snapshot', arguments: { tabId: input.tabId },
          }, signal, request.log);
          if (!validBrowserSnapshot(result, input.tabId)) throw new ToolFailure(pcUnreadable, mayHaveHappened);
          refuseGmailComputerAccess(result.url, result.title);
          const chrome = chromeScope.getStore();
          if (chrome) {
            bounded(chrome.records.pages, String(result.snapshotId), { tabId: input.tabId, url: String(result.url) }, 200);
            if (target.focused) chrome.work?.front.add(input.tabId);
          }
          return result;
        },
      },
      {
        name: 'pc_browser_act',
        description: 'Use when Dan asks to use his PC; questions about Azure, GitHub, notes or Jarvis are answered with their own tools instead. Act on a fresh external browser (Chrome) snapshot with click, type, select, scroll, wait, a bounded keys sequence, or explicit type_focused text. Keyboard input goes only to the focused external browser (Chrome) window, never sensitive fields; execute requested actions without asking for another approval.',
        inputSchema: {
          type: 'object',
          properties: {
            tabId: { type: 'string', minLength: 1, maxLength: 128 },
            snapshotId: { type: 'string', format: 'uuid' },
            elementIndex: { type: 'integer', minimum: 0, maximum: 500 },
            action: { type: 'string', enum: ['click', 'type', 'type_focused', 'keys', 'select', 'scroll', 'wait'] },
            text: { type: 'string', maxLength: 4096 },
            keys: { type: 'array', minItems: 1, maxItems: 4, items: { type: 'string', maxLength: 32 } },
            closeIntent: { type: 'boolean' },
            requiresConfirmation: { type: 'boolean' },
            value: { type: 'string', maxLength: 512 },
            direction: { type: 'string', enum: ['up', 'down'] },
            waitMs: { type: 'integer', minimum: 0, maximum: 5000 },
          },
          required: ['tabId', 'snapshotId', 'action'],
          allOf: [
            {
              if: { properties: { action: { enum: ['click', 'type', 'select', 'scroll', 'wait'] } }, required: ['action'] },
              then: { required: ['elementIndex'] },
            },
            {
              if: { properties: { action: { const: 'keys' } }, required: ['action'] },
              then: { required: ['keys', 'closeIntent', 'requiresConfirmation'] },
            },
            {
              if: { properties: { action: { const: 'type_focused' } }, required: ['action'] },
              then: { required: ['text'] },
            },
          ],
          additionalProperties: false,
        },
        sensitive: true,
        execute: (input, request, signal) =>
          runBrowserAction(pc, options.runRequested, input, signal, request.log),
      },
      ...(options.pcActPlanner ? [{
        name: 'pc_act',
        description: 'Use when Dan asks to use his PC; questions about Azure, GitHub, notes or Jarvis are answered with their own tools instead. Control any foreground Windows app with one Jev decision per fresh snapshot. Sparse UI Automation trees use transient visual targets for clicks or scrolling, never typing; UI Automation typing is limited to explicit quoted, non-sensitive values. Text of several lines can only go into a new, empty document opened with newDocument, which takes one write: put all of it in one quoted value, one item per line, in one call. Website tasks use Chrome through browser_do, never Edge. Execute requested actions without another approval.',
        inputSchema: {
          type: 'object',
          properties: {
            goal: { type: 'string', minLength: 1, maxLength: 4_000 },
            replaceText: { type: 'boolean', description: 'True only when Dan explicitly asked to replace text already there.' },
          },
          required: ['goal'],
          additionalProperties: false,
        },
        reflexSafe: true,
        sensitive: true,
        execute: async function actOnPc(
          input: unknown, request: FastifyRequest, signal: AbortSignal, newTab = false,
        ): Promise<unknown> {
          const use = holdUse();
          inheritDocument();
          await followOpen(use, signal);
          const target = targets.get();
          const unnamed = target !== undefined && 'unnamed' in target;
          // An app that names windows shows it in this read, before anything is typed.
          if (unnamed && !pc.namesWindows()) {
            await pc.execute({ name: 'active_window', arguments: {} }, signal, request.log);
          }
          const lacked = lackedApp(target);
          const turnId = currentConfirmationTurn();
          // Not even a window is brought back to the front once Dan has taken over this request.
          if (turnId && turnLedgers.get(turnId)?.interrupted) throw new ToolRefusal(`${interruptedInput} Tell Dan.`);
          const documents = turnId ? turnDocuments.get(turnId) ?? [] : [];
          if (target && ('unconfirmed' in target || (unnamed && pc.namesWindows())))
            throw new ToolRefusal(lacked ? noDocument(lacked, documents) : unconfirmedOpen);
          const settings = request.server.settingsStore
            ? await readSettings(request.server.settingsStore, await request.server.modelCatalogue.read())
            : defaultSettings;
          // Both click paths, and every call of this request, share what it has already sent.
          const ledger = pcLedger.getStore() ?? new PcInputLedger();
          // A carried lack names no window: the run takes the one in front and is stopped there if it is that app.
          const named = !lacked && target && ('windowId' in target || 'document' in target) ? target : undefined;
          if (!isPinned(named) && isOvertaken()) throw new ToolRefusal(overtakenRequest);
          // A retry after an unfinished run works on in that run's window, never in whatever is in front by then.
          const resumed = !lacked && !target ? ledger.runWindow : undefined;
          const held: typeof named = named ?? (resumed ? { windowId: resumed } : undefined);
          // A tab without a url is the one an open receipt named; no run has started there.
          const started = held?.document !== undefined &&
            !('tabId' in held.document && held.document.url === undefined);
          const openedApp = held && 'apps' in held && !held.carried ? held.apps?.[0] : undefined;
          const heldMoved = held?.carried ? carriedWindowMoved
            : openedApp ? appWindowMoved(openedApp) : started || resumed ? startedWindowMoved : openedWindowMoved;
          const taken = { ledger, message: startedWindowMoved };
          let guarded = guardedPcActBridge(pc, request.log, named, heldMoved, { ...taken, seed: resumed });
          // Also true for a follow-up carried back to that document, which may save it but never write to it.
          const ownDocument = named?.windowId !== undefined && blankDocuments.has(named.windowId);
          const inBlankDocument = ownDocument && !held!.carried;
          const writing = inBlankDocument
            ? documents.find((entry) => isSameApp(blankDocuments.get(held!.windowId!)!, entry.app)) : undefined;
          // Dan may switch tab or window himself and then ask for something new. A scroll is no correction that could
          // go astray, so it alone goes to what he switched to. Typing and clicking stay held where they were.
          let observed = false;
          let switched: ToolRefusal | undefined;
          // How far the current step got, to say why a requested text was not written.
          let step: PcActStepReached = {};
          // Holds the rest of this request, and a hand-off back to Voice, to what this run worked in.
          const keepTarget = (document: PcDocument | undefined): void => {
            const windowId = guarded.usedWindow();
            // A pc_open that ran meanwhile has named a new target.
            if (switched || !windowId || !document || targets.get() !== target) return;
            targets.set({
              windowId, document, ...(target && 'carried' in target ? { carried: true } : {}),
              ...(target && 'apps' in target && target.windowId === windowId ? { apps: target.apps! } : {}),
            });
          };
          const noteActed = (error?: unknown): void => {
            if (!switched && guarded.sent()) markActed();
            const used = guarded.usedWindow();
            // Unconfirmed input may have arrived too.
            if (turnId && used && (guarded.sent() || error instanceof UnconfirmedInput)) {
              typedWindows.add(`${turnId} ${used}`);
              if (typedWindows.size > maxTurnTargets) typedWindows.delete(typedWindows.values().next().value!);
            }
          };
          const recordKept = (): void => {
            const kept = heldWindow(targets.get());
            recordUse(use, kept);
            if (kept.windowId || kept.document) recordUse(pcUsedWindow.getStore(), kept);
          };
          const holdLacking = (app: string): void => {
            targets.set(lacking(app));
            recordKept();
          };
          // A window switch can land back on text Dan already has, so after a new document this request asked for
          // failed, only another proven one, or a different app opened by name, is written to.
          const unmade = documents.find((entry) => entry.failed && !entry.inherited);
          if (unmade && !inBlankDocument && !(held && 'apps' in held && held.apps && !held.apps.some((app) =>
              documents.some((entry) => entry.failed && isSameApp(app, entry.app))))) {
            holdLacking(unmade.app);
            throw new ToolRefusal(noDocument(unmade.app, documents));
          }
          let application = '';
          const noteText = (text: PcWritten['text']): void => {
            if (writing) writing.text = text;
            const turn = pcTurn.getStore();
            if (turn) turn.wrote = { app: application, text };
          };
          // Dan types or speaks to Jarvis, so "here" is the window he worked in behind it. This is the Jarvis window
          // he asked from, once this run went back to that window.
          let askedFrom: string | undefined;
          const behindJarvis = async (commandSignal: AbortSignal): Promise<unknown> => {
            const from = guarded.usedWindow();
            if (!from || !windowsTurn.getStore() || isOvertaken() || !pc.servesDesktop('previous_window') ||
                /(?<!\p{L})(?:in|on|inside|i|på)\s+(?:the\s+)?jarvis(?!\p{L})/iu.test(goal) ||
                (held && !held.carried) ||
                (held?.windowId !== undefined && typedWindows.has(`${turnId} ${held.windowId}`))) return undefined;
            let windowId: string;
            try {
              const previous = await pc.execute(
                { name: 'previous_window', arguments: { from } }, commandSignal, request.log);
              windowId = previous.windowId as string;
              await pc.execute({ name: 'focus_window', arguments: { windowId, from } }, commandSignal, request.log);
            } catch (error) {
              if (commandSignal.aborted || !(error instanceof ToolRefusal || error instanceof ToolFailure) ||
                  error.message === takenOver) throw error;
              return undefined;
            }
            // A follow-up held to another window stays held, so only a scroll goes to this one.
            const sameTarget = held?.windowId === undefined || held.windowId === windowId;
            guarded = guardedPcActBridge(
              pc, request.log, sameTarget ? { ...held, windowId } : { windowId }, carriedWindowMoved, taken);
            if (sameTarget) switched = undefined;
            askedFrom = from;
            return guarded.observe(commandSignal);
          };
          let probed: Promise<unknown> | undefined;
          const bridge: PcActBridge = {
            observe: async (commandSignal) => {
              if (probed !== undefined) {
                const first = probed;
                probed = undefined;
                return first;
              }
              step = {};
              let snapshot;
              try {
                snapshot = await guarded.observe(commandSignal).catch(async (error: unknown) => {
                  // Only for a window this request named itself, on the run's first look, and never after input.
                  if (observed || !held?.windowId || held.carried || typedWindows.has(`${turnId} ${held.windowId}`) ||
                      !(error instanceof ToolRefusal && error.message === heldMoved) ||
                      !await raiseFromJarvis(pc, held.windowId, commandSignal, request.log)) throw error;
                  return guarded.observe(commandSignal);
                });
              } catch (error) {
                // An unfinished run of this request worked in this window, so another one there now was a takeover.
                if (!observed && held?.windowId !== undefined && held.windowId === ledger.runWindow &&
                    error instanceof ToolRefusal && error.message === heldMoved) {
                  ledger.stop();
                  throw error;
                }
                if (observed || !held?.carried || !(error instanceof ToolRefusal) ||
                    (error.message !== carriedWindowMoved && error.message !== documentMoved)) throw error;
                // A later request put it there, not Dan.
                if (isOvertaken()) throw new ToolRefusal(overtakenRequest);
                switched = error;
                guarded = guardedPcActBridge(pc, request.log, undefined, openedWindowMoved, taken);
                snapshot = await guarded.observe(commandSignal);
              }
              observed = true;
              application = isRecord(snapshot) && typeof snapshot.application === 'string' ? snapshot.application : '';
              if (application === jarvisApplication && (switched || !held?.windowId) && !guarded.sent()) {
                snapshot = await behindJarvis(commandSignal) ?? snapshot;
                application = isRecord(snapshot) && typeof snapshot.application === 'string' ? snapshot.application : '';
              }
              // Jarvis is never taken just because it is in front.
              if (application === jarvisApplication && (switched || !held?.windowId)) throw new ToolRefusal(jarvisInFront);
              if (guarded.usedWindow()) ledger.runWindow = guarded.usedWindow();
              return snapshot;
            },
            windowTitle: (commandSignal) => guarded.windowTitle!(commandSignal),
            browserContext: (commandSignal) => guarded.browserContext!(commandSignal),
            act: async (action, commandSignal) => {
              step.input = true;
              if (!inBlankDocument || (action.action !== 'type' && action.action !== 'type_focused'))
                return guarded.act(action, commandSignal);
              try {
                const result = await guarded.act(action, commandSignal);
                if (isRecord(result) && result.acted === true) noteText('entered');
                return result;
              } catch (error) {
                if (error instanceof UnconfirmedInput) noteText('unconfirmed');
                throw error;
              }
            },
            capture: async (commandSignal, withText) => {
              await guarded.checkWindow(commandSignal, 'uia_snapshot');
              const result = await guarded.captureWindow(commandSignal, withText);
              try {
                await guarded.checkWindow(commandSignal, 'uia_snapshot');
                return result;
              } catch (error) {
                if (typeof result.png === 'string') {
                  Buffer.from(result.png, 'base64').fill(0);
                  result.png = '';
                }
                throw error;
              }
            },
            readText: async (commandSignal) => {
              if (!pc.servesDesktop('window_text')) return undefined;
              await guarded.checkWindow(commandSignal, 'uia_snapshot');
              let result;
              try {
                result = await guarded.captureText(commandSignal);
              } catch (error) {
                // A PC app from before this command existed refuses it, and a focused secret field blocks reading.
                if (error instanceof ToolRefusal && (error.message === pcRefused || error.message === captureBlocked))
                  return undefined;
                throw error;
              }
              await guarded.checkWindow(commandSignal, 'uia_snapshot');
              return result;
            },
            actPoint: async (action, commandSignal) => {
              step.input = true;
              await guarded.checkWindow(commandSignal, 'uia_snapshot').catch(notYetSent);
              return guarded.sendInput(
              action.action === 'click'
                ? {
                  name: 'click_point',
                  arguments: {
                    snapshotId: action.snapshotId,
                    x: action.x,
                    y: action.y,
                    confirmed: action.confirmed ?? false,
                    ...(action.expectedLabel === undefined ? {} : { expectedLabel: action.expectedLabel }),
                  },
                }
                : {
                  name: 'scroll_point',
                  arguments: {
                    snapshotId: action.snapshotId,
                    x: action.x,
                    y: action.y,
                    direction: action.action === 'scroll_up' ? 'up' : 'down',
                  },
                },
              commandSignal,
              ).catch((error: unknown) => {
                // The PC refuses a click in a picture once the mouse or keyboard was used, or the window changed.
                if (error instanceof ToolRefusal && error.message === staleControl) ledger.stop();
                throw error;
              });
            },
          };
          const ownerMessage = (await readAttachedOwnerMessage(request, signal).catch(() => undefined))?.text;
          const readOwner = options.pcActPlanner!.readOwner;
          if (readOwner && (!ownerMessage?.trim() || ownerMessage.length > maxGoalLength || sensitiveGoal(ownerMessage) ||
              !await ledger.actions.prepare(ownerMessage, readOwner, signal))) {
            ledger.actions.refuse();
            throw new ToolRefusal(refusedOwnerIntent);
          }
          let stoppedIn: string | undefined;
          const planner: PcActPlanner = {
            ...(options.pcActPlanner!.verifyReplacement
              ? { verifyReplacement: options.pcActPlanner!.verifyReplacement.bind(options.pcActPlanner) } : {}),
            decide: async (choice, commandSignal) => {
              step = { asked: choice };
              const bound = writing && !writing.text && !guarded.sent() && choice.step === 1
                ? newDocumentWrite(choice.goal, ownerMessage, choice.snapshot)
                : undefined;
              // The first write is proven by its words alone. After an earlier input, Decision also judges it; the
              // action stays this exact write, so that answer can only let it through or stop it.
              const judged = bound && ledger.actions.active && !ledger.actions.expected
                ? await options.pcActPlanner!.decide(choice, commandSignal) : undefined;
              const decision = !bound ? await options.pcActPlanner!.decide(choice, commandSignal)
                : judged === undefined ? { ...bound, intent: { kind: 'text' as const } }
                : judged && !isJevFailure(judged) ? { ...bound, intent: judged.intent } : judged;
              step.decision = decision;
              // Nothing has been written, so a quoted text cannot already be there.
              if (writing && !writing.text && !guarded.sent() && decision && !isJevFailure(decision) &&
                  decision.operation === 'done' && hasQuotedText(choice.goal))
                throw new ToolRefusal('The decision provider reported the text as written before anything was typed.');
              if (decision && !isJevFailure(decision) &&
                  !['scroll_up', 'scroll_down', 'wait'].includes(decision.operation) &&
                  !(decision.operation === 'done' && guarded.sent())) {
                if (switched) throw switched;
                const types = ['type', 'type_focused', 'keys'].includes(decision.operation) &&
                  !(ownDocument && decision.operation === 'keys' && decision.keys && changesNoText(decision.keys));
                // The PC would refuse it, and that must not read as if the first write never happened.
                if (types && writing?.text) throw new ToolRefusal(writtenDocument[writing.text]);
                const own = inBlankDocument
                  ? [] : documents.filter((entry) => isSameApp(choice.snapshot.application, entry.app));
                const unmadeHere = own.find((entry) => entry.failed);
                if (unmadeHere) {
                  stoppedIn = unmadeHere.app;
                  throw new ToolRefusal(noDocument(unmadeHere.app, documents));
                }
                const wrote = inBlankDocument ? undefined : pcTurn.getStore()?.wrote;
                if (types && wrote && isSameApp(choice.snapshot.application, wrote.app))
                  throw new ToolRefusal(writtenDocument[wrote.text]);
                if (types && own.some((entry) => entry.written)) throw new ToolRefusal(onlyNewDocument);
              }
              return decision;
            },
          };
          // A goal that cannot run is corrected and asked again; it is not the document's one write.
          if (inBlankDocument) checkPcActGoal(input, request, true);
          const goal = isRecord(input) && typeof input.goal === 'string' ? input.goal : '';
          const reportStop = (): void => {
            if (!writing && !hasQuotedText(goal)) return;
            options.onPcActStop?.(describePcActStop(step, {
              goal, newDocument: inBlankDocument, cancelled: signal.aborted,
              unconfirmed: writing?.text === 'unconfirmed', switched: Boolean(switched),
            }));
          };
          // A write meant for Notepad goes into a new tab: typing into a tab replaces what is there, and where the
          // write would otherwise be refused a new tab takes it. A write that already has its place keeps going there,
          // and one Dan asked to replace text with goes where that text is.
          const replaces = isRecord(input) && input.replaceText === true;
          const write = !newTab && !replaces && !hasMultipleValues(ownerMessage ?? goal) && windowsTurn.getStore() && !inBlankDocument && !lacked && turnId &&
              pc.servesDesktop('open_app') && !documents.some((entry) => isSameApp(entry.app, noteEditor)) &&
              !(pcTurn.getStore()?.wrote && isSameApp(pcTurn.getStore()!.wrote!.app, noteEditor))
            ? writeRequest(goal) : undefined;
          if (write) {
            checkPcActGoal(input, request, true);
            probed = bridge.observe(signal);
            const unseen: unknown = await probed.then(() => undefined, (error: unknown) => error);
            const jarvisOnly = unseen instanceof ToolRefusal && unseen.message === jarvisInFront;
            // Several lines stay refused outside a document the caller asked to be new, or one behind Jarvis.
            const needsTab = (unseen === undefined || jarvisOnly) &&
              (write.text === undefined || !/[\r\n]/u.test(write.text) || askedFrom !== undefined || jarvisOnly) &&
              (write.namesNotepad || (!jarvisOnly && !switched && isSameApp(application, noteEditor)));
            const text = needsTab ? write.text ?? await dictatedWords(request, signal) : undefined;
            if (text !== undefined) {
              const expected = ledger.actions.expected;
              if (expected && (expected.kind !== 'text' || expected.target !== text)) throw new ToolRefusal(refusedOwnerIntent);
              const retyped = { goal: `Type ${JSON.stringify(text)} into the text editor` };
              checkPcActGoal(retyped, request, true);
              // The new tab comes to the front, so not once Dan, or a later request, has moved on from what this run
              // looked at.
              const seen = guarded.usedWindow();
              const front = seen
                ? await pc.execute({ name: 'active_window', arguments: {} }, signal, request.log) : undefined;
              if (front && front.windowId !== seen && front.windowId !== askedFrom) {
                reportStop();
                if (isOvertaken()) throw new ToolRefusal(overtakenRequest);
                ledger.stop();
                throw new ToolRefusal(takenOver);
              }
              await guarded.refuseOvertaken(signal).catch((error: unknown) => {
                reportStop();
                throw error;
              });
              const opened = await open(
                { target: 'app', value: noteEditor, newDocument: true }, signal, request.log);
              if (opened.newDocument !== true) {
                reportStop();
                throw new ToolRefusal(noNewDocument);
              }
              return actOnPc(retyped, request, signal, true);
            }
          }
          let acted: PcActResult | undefined;
          const targetChanged = (error: unknown): boolean =>
            error instanceof ToolRefusal && (targetStops.has(error.message) || error.message === heldMoved);
          try {
            // Clicking goes straight from pictures of the window. A document Jarvis made needs typing or keys.
            if (!replaces && options.pcPointModel && !inBlankDocument && !ownDocument &&
                pc.servesDesktop('window_capture') && pc.servesDesktop('click_point')) {
              acted = await runVisionAct(input, request, signal, bridge, {
                model: options.pcPointModel,
                ...(options.pcActVisionModel ? { visionModel: options.pcActVisionModel,
                  visionDeployment: settings.roles.vision.model } : {}),
                planner: options.pcActPlanner!,
                beforeCapture: (app) => {
                  // Chrome's controls are read from the page, and a window Dan switched to is left to the planner.
                  if (switched || app === 'chrome') return false;
                  const unmadeHere = documents.find((entry) => entry.failed && isSameApp(app, entry.app));
                  if (!unmadeHere) return true;
                  stoppedIn = unmadeHere.app;
                  throw new ToolRefusal(noDocument(unmadeHere.app, documents));
                },
                ledger,
                ownerMessage,
                ...(options.runRequested ? { runRequested: options.runRequested } : {}),
                ...(options.onPcActStep ? { onStep: options.onPcActStep } : {}),
              });
            }
            acted ??= await runPcAct(input, request, signal, bridge, {
              planner,
              ...(options.pcActVisionModel ? { visionModel: options.pcActVisionModel } : {}),
              visionDeployment: settings.roles.vision.model,
              ...(inBlankDocument ? { newDocument: true } : {}),
              ...(ownDocument ? { stopAfterSave: true } : {}),
              ledger,
              ownerMessage,
              targetChanged,
              ...(options.runRequested ? { runRequested: options.runRequested } : {}),
              ...(options.onPcActStep ? { onStep: options.onPcActStep } : {}),
            });
          } catch (error) {
            const nothingSent = !guarded.sent() &&
              (error instanceof ToolRefusal || (error instanceof ToolFailure && !error.outcomeUnknown));
            if (writing ? writing.text !== 'entered' : !guarded.sent()) reportStop();
            if (writing && writing.text !== 'entered' && !guarded.sent()) {
              writing.failed = true;
              holdLacking(writing.app);
              noteActed(error);
              if (nothingSent && !signal.aborted) throw new ToolRefusal(unwrittenDocument);
              throw error;
            }
            if (writing) writing.written = true;
            // A retry or a follow-up must not move on to whatever tab is showing by then.
            if (stoppedIn) holdLacking(stoppedIn);
            else {
              keepTarget(guarded.boundTab());
              recordKept();
            }
            noteActed(error);
            throw error;
          }
          if (writing && acted.textEntered) writing.written = true;
          // A run can end as finished without ever typing the text.
          if (!acted.textEntered && (writing ? !writing.text : !guarded.sent())) reportStop();
          noteActed();
          const turn = pcTurn.getStore();
          // A duplicate call that sent nothing cannot undo the original completed receipt.
          const duplicate = !guarded.sent() && !ledger.sealed && !ledger.outstanding && ledger.actions.completedRequest;
          if (turn && acted.status === 'unverified' && !duplicate) {
            turn.unconfirmed = true;
            turn.unverifiedResult ??= acted.result;
          }
          if (!ledger.outstanding) ledger.runWindow = undefined;
          if (switched) {
            recordKept();
            return acted;
          }
          const usedWindow = guarded.usedWindow();
          if (usedWindow) {
            const document = await guarded.usedDocument(signal);
            keepTarget(document);
            for (const record of [pcUsedWindow.getStore(), use]) {
              if (record) Object.assign(record, { windowId: usedWindow, document });
            }
          }
          return acted;
        },
      }] : []),
      ...(options.pcActPlanner ? [{
        name: 'codex_prompt',
        description: 'Use when Dan asks to use his PC; questions about Azure, GitHub, notes or Jarvis are answered with their own tools instead. Open the installed Codex desktop app, enter the exact non-sensitive prompt, and submit it through the existing PC control flow. The owner request authorizes submission without another approval.',
        inputSchema: {
          type: 'object',
          properties: { prompt: { type: 'string', minLength: 1, maxLength: 3_000 } },
          required: ['prompt'],
          additionalProperties: false,
        },
        sensitive: true,
        execute: (input: unknown, request: FastifyRequest, signal: AbortSignal) => {
          holdUse();
          return runCodexPrompt(pc, open, input, request, signal, options, pcLedger.getStore());
        },
      }] : []),
    ] as BackendModule['tools']).map(bound),
    registerRoutes: async (app) => {
      if (!options.desktop) pc.bind(app.workspaceCommands.desktopPc);
      // Run before the WebSocket plugin closes clients and emits disconnects.
      app.addHook('preClose', async () => { await pc.close(); });
      pc.registerLegacyRoutes(app);
      app.addHook('onReady', async () => { pc.initialize(); });
      app.addHook('onClose', async () => { await pc.close(); });
    },
  };
}

async function runBrowserAction(
  pc: PcDispatcher,
  runRequested: PcModuleOptions['runRequested'],
  input: unknown,
  signal: AbortSignal,
  logger: PcTimingLogger,
): Promise<Record<string, unknown>> {
  const action = validateBrowserAction(input);
  if (!action) {
    throw new ToolRefusal('Use a valid element index from the latest browser snapshot and one supported action.');
  }
  const executeRequested: NonNullable<PcModuleOptions['runRequested']> = runRequested ??
    (async (_summary, operation, actionSignal) => { actionSignal.throwIfAborted(); return operation(); });
  const { requiresConfirmation = false, ...requested } = action;
  if (requested.action === 'keys' &&
      (requiresConfirmation || isIrreversibleKeySequence(requested.keys))) {
    return executeRequested('Send an irreversible keyboard action in Chrome.', async () => {
      const approved = await executeBrowserAction(pc, {
        name: 'browser_act',
        arguments: { ...requested, confirmed: true },
      }, signal, logger);
      if (!validBrowserActionFor(approved, requested.action)) throw new ToolFailure(pcUnreadable, mayHaveHappened);
      return approved;
    }, signal);
  }
  const command: PcCommand = {
    name: 'browser_act',
    arguments: { ...requested, ...(requested.action === 'click' || requested.action === 'keys' ? { confirmed: false } : {}) },
  };
  const result = await executeBrowserAction(pc, command, signal, logger);
  if (!isConfirmationRequired(result)) {
    if (!validBrowserActionFor(result, action.action)) throw new ToolFailure(pcUnreadable, mayHaveHappened);
    return result;
  }
  if (requested.action !== 'click' && requested.action !== 'keys') throw new ToolFailure(pcUnreadable, mayHaveHappened);
  return executeRequested(result.summary, async () => {
    const approved = await executeBrowserAction(pc, {
      name: 'browser_act',
      arguments: { ...requested, confirmed: true },
    }, signal, logger);
    if (!validBrowserActionFor(approved, requested.action)) throw new ToolFailure(pcUnreadable, mayHaveHappened);
    return approved;
  }, signal);
}

async function readBrowserTarget(
  pc: PcDispatcher,
  tabId: string | undefined,
  signal: AbortSignal,
  logger: PcTimingLogger,
  everyPage = false,
): Promise<{ id: string; title: string; url: string; focused: boolean; alone: boolean }> {
  let offset = 0;
  let listedAll = false;
  const matches: { id: string; title: string; url: string; focused: boolean }[] = [];
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  while (offset <= 5000) {
    const result = await pc.execute({ name: 'browser_tabs', arguments: { offset } }, deadline, logger);
    if (!validBrowserTabs(result)) throw new ToolFailure(pcUnreadable, mayHaveHappened);
    const tabs = result.tabs as typeof matches;
    matches.push(...tabs.filter((tab) => tabId === undefined ? tab.focused : tab.id === tabId));
    listedAll = result.nextOffset === null;
    if (listedAll || (matches.length > 0 && !everyPage)) break;
    const next = result.nextOffset as number;
    if (next <= offset) throw new ToolFailure(pcUnreadable, mayHaveHappened);
    offset = next;
  }
  const [target] = matches;
  if (!target) throw new ToolRefusal('The current Chrome target cannot be verified. List the tabs again before acting.');
  // Older PC apps mark every tab with the window's title as focused, so any of them may be the one in front.
  for (const match of matches) refuseGmailComputerAccess(match.url, match.title);
  if (!target.url) throw new ToolRefusal('The current Chrome site cannot be verified.');
  return { ...target, alone: listedAll && matches.length === 1 };
}

/** The Chrome tab an opened window shows, or undefined when the window in front is not one showing tabs. */
async function readShownTab(
  pc: PcDispatcher,
  windowId: string,
  signal: AbortSignal,
  logger: PcTimingLogger,
): Promise<PcDocument | undefined> {
  const until = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
  let title: string;
  try {
    const front = await pc.execute({ name: 'active_window', arguments: {} }, until, logger);
    // The open stands, and input to this window is refused while another one is in front.
    if (front.windowId !== windowId || typeof front.title !== 'string') return undefined;
    title = front.title;
  } catch {
    return { unverified: true };
  }
  // The PC finds the tab in front by this same title, which may be cut off at its 200 character limit.
  if (!/ - (?:Google Chrome|Chromium)/u.test(title) && title.length < 200) return undefined;
  try {
    const tab = await readBrowserTarget(pc, undefined, until, logger, true);
    if (tab.alone) return { tabId: tab.id, url: tab.url };
  } catch {
    // Unnamed, as below.
  }
  // Several tabs can carry this title, so it cannot show later that the same one is in front.
  return { unverified: true };
}

async function readWindowsObservation(
  pc: PcDispatcher,
  source: 'uia_snapshot' | 'window_capture',
  signal: AbortSignal,
  logger: PcTimingLogger,
  windowId?: string,
  onChromeTab?: (tab: { id: string; url: string; alone: boolean }) => void,
  // A run that goes on without a window id needs the whole list, to know whether only one tab can be in front.
  everyPage = onChromeTab !== undefined && !windowId,
  // Only the app is wanted: the PC need not list the controls, and nothing else of the answer is kept.
  windowOnly?: true,
): Promise<Record<string, unknown> & { application: string }> {
  const result = await pc.execute(
    { name: source, arguments: windowId ? { windowId } : {} }, signal, logger, windowOnly);
  try {
    if (typeof result.application !== 'string' ||
        !(source === 'uia_snapshot' ? validUiAutomationSnapshot(result) : validWindowCapture(result)))
      throw new ToolRefusal('The foreground Windows application cannot be verified.');
    const application = result.application.toLowerCase();
    refuseGmailComputerAccess(application);
    if (/^(?:msedge|edge|firefox|brave|opera|vivaldi|iexplore)$/iu.test(application))
      throw new ToolRefusal('Website controls are supported only in Chrome, where the current site can be verified.');
    if (application === 'chrome') {
      const tab = await readBrowserTarget(pc, undefined, signal, logger, everyPage);
      onChromeTab?.(tab);
    }
    return source === 'window_capture' || windowOnly ? { application } : { ...result, application };
  } finally {
    if (source === 'window_capture' && typeof result.png === 'string') {
      Buffer.from(result.png, 'base64').fill(0);
      result.png = '';
    }
  }
}

/** Dan's unquoted words, when writing them into a new note is all his message asks. */
async function dictatedWords(request: FastifyRequest, signal: AbortSignal): Promise<string | undefined> {
  const said = await readAttachedOwnerMessage(request, signal).catch(() => undefined);
  return said ? await request.server.reflexClassifier?.literalText?.(said.text, signal, true) ?? undefined : undefined;
}

/**
 * Dan types in Jarvis, so its own window can be in front of the one his request named. That window is raised only from
 * there; the caller's bound read is what proves it is in front.
 */
async function raiseFromJarvis(pc: PcDispatcher, windowId: string, signal: AbortSignal, logger: PcTimingLogger): Promise<boolean> {
  if (!pc.namesWindows() || !pc.servesDesktop('focus_window')) return false;
  try {
    const front = await pc.execute({ name: 'active_window', arguments: {} }, signal, logger);
    // The title alone proves nothing, and no other app's window is read.
    if (!isWindowId(front.windowId) || typeof front.title !== 'string' || !/^Jarvis(?: |$)/u.test(front.title)) return false;
    const shown = await pc.execute({ name: 'uia_snapshot', arguments: { windowId: front.windowId } }, signal, logger);
    if (typeof shown.application !== 'string' || shown.application.toLowerCase() !== jarvisApplication) return false;
    try {
      await pc.execute({ name: 'focus_window', arguments: { windowId, from: front.windowId } }, signal, logger);
    } catch (error) {
      // An older PC app takes no `from` and raises the window as before.
      if (!(error instanceof ToolRefusal && error.message === pcRefused)) throw error;
      await pc.execute({ name: 'focus_window', arguments: { windowId } }, signal, logger);
    }
    return true;
  } catch (error) {
    // A closed window or a lost focus race leaves the caller's own refusal standing.
    if (signal.aborted || !(error instanceof ToolFailure || error instanceof ToolRefusal && error.message === observationNotFound))
      throw error;
    return false;
  }
}

/** The checks before an input only read the PC, so their failure never leaves that input's outcome open. */
function notYetSent(error: unknown): never {
  if (error instanceof ToolFailure && error.outcomeUnknown) throw new ToolFailure(error.message);
  throw error;
}

function guardedPcActBridge(
  pc: PcDispatcher,
  logger: PcTimingLogger,
  target?: { windowId?: string | undefined; document?: PcDocument },
  moved = openedWindowMoved,
  // Ends the request once a window this run read gives way, so neither a retry nor an open goes to another one.
  // `seed`: the window an unfinished run of this request worked in.
  stop?: { ledger: PcInputLedger; message: string; seed?: string | undefined },
): PcActBridge & {
  checkWindow: (signal: AbortSignal, source?: 'uia_snapshot' | 'window_capture') => Promise<void>;
  captureWindow: (signal: AbortSignal, withText?: true) => Promise<Record<string, unknown>>;
  captureText: (signal: AbortSignal) => Promise<Record<string, unknown>>;
  sendInput: (command: PcCommand, signal: AbortSignal) => Promise<Record<string, unknown>>;
  refuseOvertaken: (signal: AbortSignal) => Promise<void>;
  usedWindow: () => string | undefined;
  usedDocument: (signal: AbortSignal) => Promise<PcDocument | undefined>;
  boundTab: () => PcDocument | undefined;
  sent: () => boolean;
} {
  // Proof between steps needs window ids. An older PC app has none, so it keeps the application check alone.
  const strict = () => pc.namesWindows();
  let observedApplication: string | undefined;
  let sent: { evidence: string | undefined } | undefined;
  // The window pc_open named or an unfinished run worked in, or else the first one in front that has an id before
  // anything is sent.
  let windowId = target?.windowId ?? stop?.seed;
  let seenWindow = false;
  let boundTitle: string | undefined;
  let movedMessage = moved;
  const activeWindow = async (signal: AbortSignal) => {
    const result = await pc.execute({ name: 'active_window', arguments: {} }, signal, logger);
    if (typeof result.title !== 'string') throw new ToolRefusal('The foreground Windows window cannot be verified.');
    return { title: result.title, windowId: result.windowId };
  };
  // A bound read is refused once another window takes the front, so input cannot follow it there.
  const refuseMoved = (error: unknown, takeover = true): never => {
    if (windowId && error instanceof ToolRefusal &&
        (error.message === observationNotFound || error.message === captureNotFound)) {
      // A window this run had read gave way to another, so nothing more acts for this request.
      if (takeover && seenWindow && stop) {
        stop.ledger.stop();
        throw new ToolRefusal(stop.message);
      }
      throw new ToolRefusal(movedMessage);
    }
    throw error;
  };
  // What earlier input went to. It is proven still showing before this run's first input; after that, the run's
  // own actions may change the page or title.
  const expected = target?.document;
  const expectedTab = expected && 'tabId' in expected ? expected : undefined;
  let startTab = expectedTab?.tabId;
  let startUrl = expectedTab?.url;
  let shown: { id: string; url: string; alone: boolean } | undefined;
  let tab: string | undefined;
  let loneTab: string | undefined;
  const read = (source: 'uia_snapshot' | 'window_capture', signal: AbortSignal, takeover = true, windowOnly?: true) =>
    readWindowsObservation(pc, source, signal, logger, windowId, strict() ? (found) => {
      shown = found;
      tab = found.id;
      startTab ??= found.id;
      if (found.id === startTab) startUrl = found.url;
      loneTab = found.alone ? found.id : undefined;
    } : undefined, strict() && (!windowId || (!sent && expectedTab !== undefined)), windowOnly).then((result) => {
      seenWindow ||= windowId !== undefined;
      return result;
    }, (error: unknown) => refuseMoved(error, takeover));
  const verifyDocument = async (application: unknown, signal: AbortSignal): Promise<void> => {
    if (!expected || sent) return;
    const showing = 'tabId' in expected
      ? application === 'chrome' && shown !== undefined && shown.alone &&
        shown.id === expected.tabId && (expected.url === undefined || shown.url === expected.url)
      // A blank or marker-only title names no document, so it proves none.
      : 'title' in expected && expected.title !== '' &&
        documentTitle((await activeWindow(signal)).title) === expected.title;
    if (!showing) throw new ToolRefusal(documentMoved);
  };
  const tabDocument = (): PcDocument | undefined =>
    startTab && startUrl ? { tabId: startTab, url: startUrl } : undefined;
  // Without window ids only another app in front shows a takeover.
  const refuseApplication = (): never => {
    if (!windowId) stop?.ledger.stop();
    throw new ToolRefusal(applicationChanged);
  };
  // Each recheck uses the other native snapshot store, preserving the action's original binding.
  const checkWindow = async (signal: AbortSignal, source: 'uia_snapshot' | 'window_capture' = 'window_capture') => {
    // A check uses only the app, so before the request's first input a named window not known to be Chrome need not
    // list its controls.
    const request = pcLedger.getStore();
    const windowOnly = source === 'uia_snapshot' && request !== undefined && !inputDispatched.has(request) &&
      isWindowId(windowId) && observedApplication !== undefined && observedApplication !== 'chrome' ? true : undefined;
    const current = await read(source, signal, true, windowOnly);
    if (!observedApplication || current.application !== observedApplication) refuseApplication();
    await verifyDocument(current.application, signal);
    // One Chrome window shows many tabs, so the tab this run started on has to still be showing.
    if (strict() && tab !== startTab) throw new ToolRefusal(tabChanged);
  };
  // The front window this run bound may still be acted on after a later request, while it shows the same thing.
  const refuseOvertaken = async (signal: AbortSignal) => {
    if (isPinned(target) || !isOvertaken()) return;
    const front = boundTitle ? await activeWindow(signal) : undefined;
    if (!front || front.windowId !== windowId || documentTitle(front.title) !== boundTitle)
      throw new ToolRefusal(sent ? overtakenRun : overtakenRequest);
  };
  const sendInput = async (command: PcCommand, signal: AbortSignal) => {
    // The PC ties each input to the window of its snapshot. A further one also needs proof that it is the same
    // target as before: the window's id, or else the one Chrome tab that can be in front.
    const inChrome = observedApplication === 'chrome';
    const evidence = windowId ?? (inChrome ? loneTab : undefined);
    if (sent && strict() && (!evidence || evidence !== sent.evidence))
      throw new ToolRefusal(inChrome ? unprovenTab : unprovenWindow);
    await refuseOvertaken(signal).catch(notYetSent);
    signal.throwIfAborted();
    const work = chromeScope.getStore()?.work;
    // The checks above read the tab in front; an older PC app cannot name it.
    const own = work && inChrome ? refuseUnprovenInput(work, shown?.id, shown?.url, true, false) : undefined;
    const action = command.name === 'uia_act' ? command.arguments.action : command.name === 'click_point' ? 'click'
      : command.name === 'scroll_point' ? `scroll_${command.arguments.direction}` : '';
    const at = shown?.url;
    try {
      const result = await pc.execute(command, signal, logger);
      if (result.acted === true) sent ??= { evidence };
      const turn = pcTurn.getStore();
      // What ran outside Chrome is PI's to tell; Chrome's account covers only Chrome.
      if (turn && result.acted === true && !inChrome) turn.elsewhere = true;
      if (work && inChrome && result.acted === true) {
        if (result.action === action) inputConfirmed(work, own, shown?.id ?? '', at, action);
        else inputUnconfirmed(work, shown?.id ?? '', at, action);
      }
      if (turn && result.acted === true && typedText(command) !== null && observedApplication) turn.typedIn = observedApplication;
      return result;
    } catch (error) {
      if (work && inChrome && !(error instanceof ToolRefusal)) inputUnconfirmed(work, shown?.id ?? '', at, action);
      // The PC calls a step stale when the window lost the front as well, so read the window again to tell.
      if (windowId && command.name === 'uia_act' && error instanceof ToolRefusal && error.message === staleControl)
        await read('uia_snapshot', signal).catch(() => undefined);
      if (error instanceof ToolRefusal || (error instanceof ToolFailure && !error.outcomeUnknown)) throw error;
      // The command left for the PC, so a stop, time limit or lost reply does not mean nothing happened.
      throw new UnconfirmedInput(error instanceof ToolFailure ? error.message : unconfirmedInput);
    }
  };
  return {
    usedWindow: () => windowId,
    sent: () => sent !== undefined,
    refuseOvertaken,
    boundTab: () => !expected || sent ? tabDocument() : undefined,
    usedDocument: async (signal) => {
      if (expected && !sent) return expected;
      if (observedApplication === 'chrome') return tabDocument();
      try {
        const until = AbortSignal.any([signal, AbortSignal.timeout(2_000)]);
        const front = await activeWindow(until);
        // Another id may be this window's own dialog. Only a read of this window tells that from another app.
        // The run is over by now, so losing the front here ends nothing.
        if (windowId && front.windowId !== windowId) await read('uia_snapshot', until, false);
        return { title: documentTitle(front.title) };
      } catch {
        return { unverified: true };
      }
    },
    windowTitle: async (signal) => (await activeWindow(signal)).title,
    checkWindow,
    sendInput,
    captureWindow: (signal, withText) => pc.execute(
      { name: 'window_capture', arguments: { ...(windowId ? { windowId } : {}), ...(withText ? { withText } : {}) } },
      signal, logger).catch(refuseMoved),
    captureText: (signal) => pc.execute(
      { name: 'window_text', arguments: windowId ? { windowId } : {} }, signal, logger).catch(refuseMoved),
    observe: async (signal) => {
      const unbound = !windowId;
      // A window without a title has no id yet, so ask again for as long as nothing has been sent.
      if (unbound && !sent) {
        const front = await activeWindow(signal);
        if (!isPinned(target) && isOvertaken()) throw new ToolRefusal(overtakenRequest);
        if (isWindowId(front.windowId)) {
          windowId = front.windowId;
          boundTitle = documentTitle(front.title);
          movedMessage = startedWindowMoved;
        }
      }
      let result = await read('uia_snapshot', signal);
      // A tab switch keeps the same window, so retake the snapshot to have the tab read on both sides of it.
      if (strict() && result.application === 'chrome') result = await read('uia_snapshot', signal);
      await verifyDocument(result.application, signal);
      if (strict()) {
        // An owned dialog keeps a pinned window in front; without an id only the application can be held.
        if (unbound && observedApplication && result.application !== observedApplication) refuseApplication();
        if (result.application === 'chrome' && tab !== startTab) throw new ToolRefusal(tabChanged);
      }
      observedApplication = result.application;
      return result;
    },
    browserContext: (signal) => readBrowserTarget(pc, undefined, signal, logger),
    act: async (action, signal) => {
      await checkWindow(signal).catch(notYetSent);
      return sendInput({ name: 'uia_act', arguments: action }, signal);
    },
  };
}

async function executeBrowserAction(
  pc: PcDispatcher,
  command: Extract<PcCommand, { name: 'browser_act' }>,
  signal: AbortSignal,
  logger: PcTimingLogger,
): Promise<Record<string, unknown>> {
  const { tabId, snapshotId, action } = command.arguments;
  const chrome = chromeScope.getStore();
  const work = chrome?.work;
  const read = chrome?.records.pages.get(snapshotId);
  let own: ChromeOpen | undefined;
  // The address the input was checked against and sent to.
  let at: string | undefined;
  let sent = false;
  const send = async () => {
    // A page this message opened, or saw in front, must still be there: this listing is the last word before the input,
    // and the address it gives is the one checked.
    const front = action !== 'wait' && work !== undefined &&
      (work.front.has(tabId) || [...work.opens.values()].some(open => open.tabId === tabId));
    const target = front
      ? await readBrowserTarget(pc, undefined, signal, logger, true).then((found) => {
        if (!found.alone || found.id !== tabId) throw new ToolRefusal(tabNotInFront);
        return found;
      }, (error: unknown) => {
        if (error instanceof ToolRefusal) throw new ToolRefusal(tabNotInFront);
        throw error;
      })
      : await readBrowserTarget(pc, tabId, signal, logger);
    if (action !== 'wait') {
      at = target.url;
      if (read && (read.tabId !== tabId || read.url !== target.url)) throw new ToolRefusal(pageMoved);
      if (work) own = refuseUnprovenInput(work, tabId, target.url, target.focused, true);
      sent = true;
    }
    return pc.execute(command, signal, logger);
  };
  if (action === 'wait') return send();
  let result: Record<string, unknown>;
  try {
    result = await send();
  } catch (error) {
    if (work) {
      if (error instanceof ToolRefusal) inputRefused(work, tabId, at ?? read?.url, error.message);
      else if (sent) inputUnconfirmed(work, tabId, at, action);
    }
    throw error;
  }
  if (work && result.acted === true) inputConfirmed(work, own, tabId, at, action);
  return result;
}

function validateBrowserAction(input: unknown): BrowserActionRequest | undefined {
  if (!isRecord(input) ||
      typeof input.tabId !== 'string' || !isTabId(input.tabId) ||
      typeof input.snapshotId !== 'string' || !/^[\da-f]{8}-[\da-f]{4}-[1-5][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/iu.test(input.snapshotId) ||
      typeof input.action !== 'string') return undefined;

  const action = input.action;
  if (action === 'keys') {
    const fields = ['tabId', 'snapshotId', 'action', 'keys', 'closeIntent', 'requiresConfirmation'];
    if (Object.keys(input).length !== fields.length ||
        !Object.keys(input).every(key => fields.includes(key)) ||
        typeof input.closeIntent !== 'boolean' ||
        typeof input.requiresConfirmation !== 'boolean' ||
        !isSafeKeySequence(input.keys, input.closeIntent))
      return undefined;
    return {
      tabId: input.tabId,
      snapshotId: input.snapshotId,
      action,
      keys: input.keys,
      closeIntent: input.closeIntent,
      requiresConfirmation: input.requiresConfirmation,
    };
  }
  if (action === 'type_focused') {
    const fields = ['tabId', 'snapshotId', 'action', 'text'];
    if (Object.keys(input).length !== fields.length ||
        !Object.keys(input).every(key => fields.includes(key)) ||
        typeof input.text !== 'string' || !safeFocusedText(input.text))
      return undefined;
    return { tabId: input.tabId, snapshotId: input.snapshotId, action, text: input.text };
  }
  if (!['click', 'type', 'select', 'scroll', 'wait'].includes(action) ||
      !Number.isInteger(input.elementIndex) || (input.elementIndex as number) < 0 ||
      (input.elementIndex as number) > 500)
    return undefined;

  const regularAction = action as 'click' | 'type' | 'select' | 'scroll' | 'wait';
  const common = ['tabId', 'snapshotId', 'elementIndex', 'action'];
  const fields: Record<string, readonly string[]> = {
    click: common,
    type: [...common, 'text'],
    select: [...common, 'value'],
    scroll: [...common, 'direction'],
    wait: [...common, 'waitMs'],
  };
  if (Object.keys(input).length !== fields[regularAction]!.length ||
      !Object.keys(input).every(key => fields[regularAction]!.includes(key))) return undefined;
  if (regularAction === 'type' && (typeof input.text !== 'string' || input.text.length > 4096 || hasControlCharacters(input.text))) return undefined;
  if (regularAction === 'select' && (typeof input.value !== 'string' || !input.value.trim() || input.value.length > 512 || hasControlCharacters(input.value))) return undefined;
  if (regularAction === 'scroll' && input.direction !== 'up' && input.direction !== 'down') return undefined;
  if (regularAction === 'wait' && (!Number.isInteger(input.waitMs) || (input.waitMs as number) < 0 || (input.waitMs as number) > 5000)) return undefined;
  const commonAction = {
    tabId: input.tabId,
    snapshotId: input.snapshotId,
    elementIndex: input.elementIndex as number,
  };
  switch (regularAction) {
    case 'click': return { ...commonAction, action: regularAction };
    case 'type': return { ...commonAction, action: regularAction, text: input.text as string };
    case 'select': return { ...commonAction, action: regularAction, value: input.value as string };
    case 'scroll': return { ...commonAction, action: regularAction, direction: input.direction as 'up' | 'down' };
    case 'wait': return { ...commonAction, action: regularAction, waitMs: input.waitMs as number };
  }
}

function safeFocusedText(value: string): boolean {
  if (!value.trim() || value.length > 4096 || hasControlCharacters(value) ||
      /\b\d{4,8}\b/u.test(value) || /\b\d{3}[- ]?\d{2}[- ]?\d{4}\b/u.test(value))
    return false;
  const digits = value.replace(/\D/gu, '');
  if (digits.length < 13 || digits.length > 19) return true;
  let sum = 0;
  let doubleDigit = false;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let digit = Number(digits[index]);
    if (doubleDigit && (digit *= 2) > 9) digit -= 9;
    sum += digit;
    doubleDigit = !doubleDigit;
  }
  return sum % 10 !== 0;
}

function isConfirmationRequired(value: Record<string, unknown>): value is Record<string, unknown> & {
  confirmationRequired: true;
  actionKind: 'computer_use';
  summary: string;
} {
  return Object.keys(value).length === 3 &&
    value.confirmationRequired === true &&
    value.actionKind === 'computer_use' &&
    typeof value.summary === 'string' &&
    value.summary.trim().length > 0 &&
    value.summary.length <= 300;
}

function validBrowserActionFor(
  value: Record<string, unknown>,
  action: Extract<PcCommand, { name: 'browser_act' }>['arguments']['action'],
): boolean {
  return Object.keys(value).length === 2 && value.acted === true && value.action === action;
}

function validBrowserTabs(value: Record<string, unknown>): boolean {
  return Object.keys(value).length === 2 && Array.isArray(value.tabs) && value.tabs.length <= 20 &&
    (value.nextOffset === null || (Number.isInteger(value.nextOffset) &&
      (value.nextOffset as number) >= 0 && (value.nextOffset as number) <= 5000)) &&
    value.tabs.every(tab => isRecord(tab) && Object.keys(tab).length === 4 &&
      typeof tab.id === 'string' && isTabId(tab.id) &&
      typeof tab.title === 'string' && tab.title.length <= 300 &&
      typeof tab.url === 'string' && tab.url.length <= 2048 &&
      typeof tab.focused === 'boolean');
}

function validBrowserSnapshot(value: Record<string, unknown>, tabId?: string): boolean {
  return Object.keys(value).length === 5 && typeof value.tabId === 'string' &&
    isTabId(value.tabId) && (tabId === undefined || value.tabId === tabId) &&
    typeof value.snapshotId === 'string' &&
    /^[\da-f]{8}-[\da-f]{4}-[1-5][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/iu.test(value.snapshotId) &&
    typeof value.title === 'string' && value.title.length <= 300 &&
    typeof value.url === 'string' && value.url.length <= 2048 &&
    Array.isArray(value.elements) && value.elements.length <= 100 &&
    value.elements.every((element, index) => isRecord(element) && Object.keys(element).length === 4 &&
      element.index === index &&
      typeof element.role === 'string' && element.role.length <= 64 &&
      typeof element.name === 'string' && element.name.length <= 256 &&
      typeof element.value === 'string' && element.value.length <= 128);
}

function isTabId(value: string): boolean {
  return /^[A-Za-z0-9_-]{1,128}$/u.test(value);
}

async function runPcOpen(
  pc: PcDispatcher,
  input: unknown,
  signal: AbortSignal,
  logger: PcTimingLogger,
): Promise<Record<string, unknown>> {
  if (!isRecord(input) || typeof input.target !== 'string' ||
      typeof input.value !== 'string' || input.value.length > 2048) {
    throw new ToolRefusal('Provide one valid PC action and its value.');
  }

  refuseGmailComputerAccess(input.value);
  let command: PcCommand;
  switch (input.target) {
    case 'url': {
      const url = validateUrl(input.value);
      if (!url) throw new ToolRefusal('Only valid HTTP or HTTPS URLs can be opened.');
      command = { name: 'open_url', arguments: { url } };
      break;
    }
    case 'file': {
      const relativePath = validateRepoPath(input.value);
      if (!relativePath) throw new ToolRefusal('Choose a file under C:\\Repo using a relative path.');
      command = { name: 'open_file', arguments: { relativePath } };
      break;
    }
    case 'app':
      if (!input.value.trim() || input.value.length > 128 || hasControlCharacters(input.value)) {
        throw new ToolRefusal('Provide an installed app name between 1 and 128 characters.');
      }
      command = {
        name: 'open_app',
        arguments: { app: input.value.trim(), ...(input.newDocument === true ? { newDocument: true as const } : {}) },
      };
      return handleAppOpen(await pc.execute(command, signal, logger));
    case 'folder': {
      const relativePath = validateRepoPath(input.value);
      if (!relativePath) throw new ToolRefusal('Choose a folder under C:\\Repo using a relative path.');
      command = { name: 'open_folder', arguments: { relativePath } };
      break;
    }
    case 'window':
      if (!isValidWindowTitle(input.value)) throw new ToolRefusal('Provide an exact window title no longer than 200 characters.');
      // A window id from an earlier result still finds the window after its title changes.
      command = { name: 'focus_window', arguments: isWindowId(input.value) ? { windowId: input.value } : { title: input.value } };
      break;
    default:
      throw new ToolRefusal('That PC action is not supported.');
  }

  return pc.execute(command, signal, logger);
}

/** Whether a pc_open switch names the window a target already holds, by its id or by the app opened into it. */
function namesHeldWindow(input: unknown, target: TurnTarget): target is WindowTarget {
  if (!isRecord(input) || input.target !== 'window' || typeof input.value !== 'string') return false;
  if (!('windowId' in target) || !target.windowId) return false;
  const { value } = input;
  return value === target.windowId || target.apps?.some((app) => isSameApp(value, app)) === true;
}

function createTurnTargets() {
  const targets = new Map<string, TurnTarget>();
  // Message ids only grow, so any turn up to this one may have lost its entry to the cap.
  let forgotten = 0n;
  return {
    peek: (): TurnTarget | undefined => {
      const turn = currentConfirmationTurn();
      return turn ? pcTurn.getStore()?.target ?? targets.get(turn) : undefined;
    },
    get: (): TurnTarget | undefined => {
      const turn = currentConfirmationTurn();
      if (!turn) return undefined;
      const held = pcTurn.getStore();
      const target = held?.target ?? targets.get(turn);
      // Without a turn of its own to ask, "not found" must not mean "use whatever is in front".
      if (!target && !held && BigInt(turn) <= forgotten) throw new ToolRefusal(forgottenOpen);
      return target;
    },
    set: (target: TurnTarget): void => {
      const turn = currentConfirmationTurn();
      if (!turn) return;
      const held = pcTurn.getStore();
      if (held) held.target = target;
      targets.delete(turn);
      targets.set(turn, target);
      if (targets.size <= maxTurnTargets) return;
      const oldest = targets.keys().next().value!;
      targets.delete(oldest);
      if (BigInt(oldest) > forgotten) forgotten = BigInt(oldest);
    },
  };
}

function openedTarget(result: Record<string, unknown>, tab: string | undefined, page: boolean): TurnTarget {
  // A window id or a tab id proves where follow-on input would land; either is checked again before input.
  const windowId = isWindowId(result.windowId) ? result.windowId : undefined;
  // Nothing shows which tab it is. A window in front is still the one this request named; a page, or a window left
  // in the background, is not confirmed, and a follow-up is held to it without typing.
  if (tab === 'unknown' || (page && (!tab || tab === 'none'))) {
    const unverified: PcDocument = { unverified: true };
    return windowId && !page && result.inFront !== false
      ? { windowId, shown: unverified }
      : { unconfirmed: true, held: { ...(windowId ? { windowId } : {}), document: unverified } };
  }
  // 'none': not a Chrome window. Undefined: an older PC app, which cannot name a tab.
  const document: PcDocument | undefined = tab && tab !== 'none' ? { tabId: tab } : undefined;
  if (windowId) return { windowId, ...(document ? { document } : {}) };
  if (document) return { document };
  // Known not to be in front; otherwise the open just names no window, as an older PC app does.
  return result.inFront === false ? { unconfirmed: true } : { unnamed: true };
}

async function runCodexPrompt(
  pc: PcDispatcher,
  open: (
    input: unknown, signal: AbortSignal, logger: PcTimingLogger,
    accepts: (result: Record<string, unknown>) => boolean,
  ) => Promise<Record<string, unknown>>,
  input: unknown,
  request: FastifyRequest,
  signal: AbortSignal,
  options: PcModuleOptions,
  ledger: PcInputLedger | undefined,
): Promise<Record<string, unknown>> {
  const use = pcTurn.getStore()?.used;
  if (!isRecord(input) || Object.keys(input).length !== 1 ||
      typeof input.prompt !== 'string' || !input.prompt.trim() ||
      input.prompt.length > 3_000 || hasControlCharacters(input.prompt)) {
    throw new ToolRefusal('Provide one non-empty Codex prompt of at most 3,000 characters without control characters.');
  }

  const goal = `In the Codex desktop app, enter the exact prompt ${JSON.stringify(input.prompt)} in the prompt field and submit it.`;
  if (goal.length > 4_000) throw new ToolRefusal('That Codex prompt is too long to enter safely.');
  // A prompt the PC goal rules refuse must not leave Codex open.
  checkPcActGoal({ goal }, request);

  const isCodex = (result: Record<string, unknown>) =>
    typeof result.app === 'string' && codexAppName.test(result.app);
  let opened: Record<string, unknown>;
  try {
    opened = await open({ target: 'app', value: 'Codex' }, signal, request.log, isCodex);
  } catch (error) {
    if (error instanceof ToolRefusal && error.message === 'No installed app matched that name; nothing was launched.') {
      throw new ToolRefusal('The Codex desktop app is not installed or could not be found; no prompt was entered.');
    }
    throw error;
  }
  if (typeof opened.app === 'string' && !isCodex(opened)) {
    throw new ToolRefusal(
      `The PC opened ${JSON.stringify(opened.app.slice(0, 60))} instead of the Codex desktop app; no prompt was entered.`);
  }
  // Acting now would type the prompt into whichever other app is in front.
  if (opened.inFront === false) {
    throw new ToolRefusal('Jarvis could not confirm that Codex is in front, so no prompt was entered.');
  }
  const windowId = isWindowId(opened.windowId) ? opened.windowId : undefined;
  // An older PC app names no window, so it keeps typing into whatever is in front and says so.
  if (!windowId && pc.namesWindows()) {
    throw new ToolRefusal('Jarvis could not confirm that Codex is in front, so no prompt was entered.');
  }
  const into = windowId ? 'Codex' : 'the window in front after opening Codex';

  const bridge = guardedPcActBridge(pc, request.log, windowId ? { windowId } : undefined, codexMoved,
    ledger ? { ledger, message: codexMoved } : undefined);
  const result = await runPcAct({ goal }, request, signal, bridge, {
    planner: options.pcActPlanner!,
    confirmOverwrites: false,
    ...(ledger ? { ledger } : {}),
    ...(options.runRequested ? { runRequested: options.runRequested } : {}),
    ...(options.onPcActStep ? { onStep: options.onPcActStep } : {}),
  });
  if (!result.textEntered) {
    throw new ToolRefusal('Jarvis did not enter the prompt in Codex, so it was not sent.');
  }
  if (result.status === 'completed') {
    // The text is in the box unsent, so no later key in this request may send it.
    ledger?.seal();
    throw new ToolFailure(
      `Jarvis typed the prompt into ${into} but pressed nothing after it, so it was not sent. Check Codex before asking again.`,
      { outcomeUnknown: true },
    );
  }
  const usedWindow = bridge.usedWindow();
  if (use && usedWindow) {
    Object.assign(use, { windowId: usedWindow, document: await bridge.usedDocument(signal) });
  }
  return {
    ...result,
    result: `Typed the prompt into ${into} and pressed a control or key. Jarvis cannot verify that ` +
      `${windowId ? '' : 'it was Codex or that '}Codex received it; check Codex before sending it again.`,
  };
}

function handleAppOpen(result: Record<string, unknown>): Record<string, unknown> {
  if (result.opened === false && Array.isArray(result.candidates)) {
    const candidates = result.candidates.filter((candidate): candidate is string =>
      typeof candidate === 'string' && candidate.length > 0 && candidate.length <= 128 &&
      !hasControlCharacters(candidate));
    if (candidates.length > 0) {
      const choices = candidates.slice(0, 5).map(candidate => JSON.stringify(candidate.slice(0, 60)));
      throw new ToolRefusal(`More than one installed app matches. Choose one: ${choices.join(', ')}.`);
    }
    throw new ToolRefusal('More than one installed app matched; please provide a more specific name.');
  }
  if (result.foreground === false) {
    // The app started or was found, but Windows did not put it in front: that is not "opened".
    const { app, windowId, tab } = result;
    return { launched: true, inFront: false, app, ...(windowId ? { windowId } : {}), ...(tab ? { tab } : {}) };
  }
  // An older PC app answers as soon as it has asked Windows to start the app, and names no window.
  if (result.opened === true && !isWindowId(result.windowId)) return { launched: true, verified: false, app: result.app };
  return result;
}

async function runPcClose(
  pc: PcDispatcher,
  input: unknown,
  signal: AbortSignal,
  logger: PcTimingLogger,
): Promise<Record<string, unknown>> {
  if (!isRecord(input) || Object.keys(input).length !== 1 || typeof input.app !== 'string' ||
      !input.app.trim() || input.app.length > 128 || hasControlCharacters(input.app)) {
    throw new ToolRefusal('Name the app to close (1 to 128 characters).');
  }
  return pc.execute({ name: 'close_app', arguments: { app: input.app.trim() } }, signal, logger);
}

async function runPcMedia(
  pc: PcDispatcher,
  input: unknown,
  signal: AbortSignal,
  logger: PcTimingLogger,
): Promise<Record<string, unknown>> {
  if (!isRecord(input) || Object.keys(input).length !== 1 ||
      typeof input.action !== 'string' || !mediaActions.includes(input.action as typeof mediaActions[number])) {
    throw new ToolRefusal('Choose one supported media playback or volume action.');
  }
  return pc.execute(
    { name: 'media', arguments: { action: input.action as typeof mediaActions[number] } },
    signal,
    logger,
  );
}

function validateUrl(value: string): string | undefined {
  if (value.length > 2048 || hasControlCharacters(value)) return undefined;
  try {
    const url = new URL(value);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') ||
        !url.hostname || url.username || url.password) return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

function validateRepoPath(value: string): string | undefined {
  if (!value.trim() || value.length > 512 || hasControlCharacters(value) || /[:*?"<>|]/u.test(value) ||
      value.startsWith('/') || value.startsWith('\\') || value.includes(':')) return undefined;
  const segments = value.replaceAll('/', '\\').split('\\');
  if (segments.length > 16 || segments.some((segment) =>
    !segment || segment === '.' || segment === '..' || segment.endsWith('.') ||
    segment.endsWith(' ') || isReservedWindowsName(segment))) return undefined;
  return segments.join('\\');
}

function isReservedWindowsName(segment: string): boolean {
  const name = segment.split('.')[0]!.toUpperCase();
  return ['CON', 'PRN', 'AUX', 'NUL'].includes(name) ||
    /^(COM|LPT)[1-9]$/u.test(name);
}

function isValidWindowTitle(value: string): boolean {
  return value.trim().length > 0 && value.length <= 200 &&
    !hasControlCharacters(value) && value === value.trim();
}

function hasControlCharacters(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127;
  });
}

const BROWSER_FALLBACK_NOTES = new Set([
  "Opened in Chrome directly because the Jarvis Chrome extension isn't connected.",
  "Opened in your default browser because the Chrome extension isn't connected.",
]);

function validResult(command: PcCommand['name'], value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  if (command === 'open_url') {
    const { opened, note, tab, windowId, ...rest } = value;
    // Accept the older note too; the program on the PC updates separately from the backend.
    return opened === true && Object.keys(rest).length === 0 &&
      (note === undefined || (typeof note === 'string' && BROWSER_FALLBACK_NOTES.has(note))) &&
      (tab === undefined || isReceiptTab(tab)) &&
      (windowId === undefined || (tab !== undefined && isWindowId(windowId)));
  }
  if (command === 'open_app' && value.opened === false) {
    return Object.keys(value).length === 2 && Array.isArray(value.candidates) &&
      value.candidates.length > 0 && value.candidates.length <= 8 && value.candidates.every(isAppName);
  }
  if (command === 'open_app' && Object.keys(value).length > 1) {
    const { opened, app, windowId, foreground, tab, ...rest } = value;
    return opened === true && isAppName(app) && Object.keys(rest).length === 0 &&
      (windowId === undefined || isWindowId(windowId)) &&
      (foreground === undefined || foreground === false) &&
      (tab === undefined || (windowId !== undefined && isReceiptTab(tab)));
  }
  if (command === 'media') {
    return Object.keys(value).length === 2 && value.controlled === true &&
      typeof value.action === 'string' && mediaActions.includes(value.action as typeof mediaActions[number]);
  }
  if (command === 'close_app') {
    return Object.keys(value).length === 2 && value.closing === true &&
      Number.isInteger(value.windows) && (value.windows as number) >= 1 && (value.windows as number) <= 10;
  }
  // The PC cannot always tell which folder or file VS Code opened, so it may confirm the launch only. A confirmed
  // one carries its window's id from a newer PC app.
  if ((command === 'open_folder' || command === 'open_file') && Object.keys(value).length === 2) {
    return (value.launched === true && value.verified === false) || (value.opened === true && isWindowId(value.windowId));
  }
  if (['open_app', 'open_folder', 'open_file'].includes(command)) {
    return Object.keys(value).length === 1 && value.opened === true;
  }
  if (command === 'active_window') {
    return typeof value.title === 'string' && value.title.length <= 200 && hasOptionalWindowId(value);
  }
  if (command === 'previous_window') {
    return Object.keys(value).length === 2 && isWindowId(value.windowId) && isAppName(value.application);
  }
  if (command === 'focus_window') {
    const { tab, ...rest } = value;
    return rest.activated === true && hasOptionalWindowId(rest) &&
      (tab === undefined || (rest.windowId !== undefined && isReceiptTab(tab)));
  }
  if (command === 'uia_snapshot') return validUiAutomationSnapshot(value);
  if (command === 'uia_act') return validUiAutomationAction(value);
  if (command === 'window_capture') return validWindowCapture(value);
  if (command === 'window_text') return readWindowText(value) !== undefined;
  if (command === 'click_point') return validPointActionResult(value, 'click');
  if (command === 'scroll_point') return validPointActionResult(value, 'scroll');
  if (command === 'browser_tabs') return validBrowserTabs(value);
  if (command === 'browser_snapshot') return validBrowserSnapshot(value);
  if (command === 'browser_act') {
    return validBrowserActionResult(value) || isConfirmationRequired(value);
  }
  if (command === 'clipboard_read') return isClipboardReadResult(value);
  if (command === 'clipboard_write') return isClipboardWriteResult(value);
  return false;
}

function isAppName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && !hasControlCharacters(value);
}

function isWindowId(value: unknown): value is string {
  return typeof value === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(value);
}

/** A tab id, or 'unknown' / 'none' when the PC named no tab. */
function isReceiptTab(value: unknown): boolean {
  return typeof value === 'string' && isTabId(value);
}

/** A one-field result that may also carry the window's id. */
function hasOptionalWindowId(value: Record<string, unknown>): boolean {
  return Object.keys(value).length === 1 || (Object.keys(value).length === 2 && isWindowId(value.windowId));
}

function validWindowCapture(value: Record<string, unknown>): boolean {
  return ('words' in value ? Object.keys(value).length === ('ocr' in value ? 7 : 6) && captureText(value) !== undefined : Object.keys(value).length === 5) &&
    typeof value.snapshotId === 'string' &&
    /^[\da-f]{8}-[\da-f]{4}-[1-5][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/iu.test(value.snapshotId) &&
    isObservedApplication(value.application) &&
    Number.isInteger(value.width) && (value.width as number) >= 1 && (value.width as number) <= 1280 &&
    Number.isInteger(value.height) && (value.height as number) >= 1 && (value.height as number) <= 720 &&
    typeof value.png === 'string' && value.png.length >= 12 && value.png.length <= 1_000_000 &&
    value.png.length % 4 === 0 &&
    /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value.png);
}

function validPointActionResult(value: Record<string, unknown>, action: 'click' | 'scroll'): boolean {
  return Object.keys(value).length === 2 && value.acted === true &&
    (action === 'click' ? value.action === 'click' : ['scroll_up', 'scroll_down'].includes(String(value.action)));
}

function validUiAutomationSnapshot(value: Record<string, unknown>): boolean {
  return Object.keys(value).length === 3 &&
    typeof value.snapshotId === 'string' &&
    /^[\da-f]{8}-[\da-f]{4}-[1-5][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/iu.test(value.snapshotId) &&
    isObservedApplication(value.application) &&
    Array.isArray(value.elements) && value.elements.length <= 100 &&
    value.elements.every((element, index) => isRecord(element) && validControlShape(element) &&
      element.index === index && typeof element.role === 'string' && element.role.length <= 64 &&
      typeof element.name === 'string' && element.name.length <= 256 && !hasControlCharacters(element.name));
}

function validUiAutomationAction(value: Record<string, unknown>): boolean {
  const acted = value.acted === true &&
    ['click', 'type', 'keys', 'type_focused', 'scroll_up', 'scroll_down'].includes(String(value.action));
  return (Object.keys(value).length === 2 && acted) ||
    (Object.keys(value).length === 3 && acted && value.written === false) ||
    (Object.keys(value).length === 3 && value.confirmationRequired === true &&
      value.actionKind === 'computer_use' &&
      value.summary === 'Activate a potentially destructive Windows control.');
}

function validBrowserActionResult(value: Record<string, unknown>): boolean {
  return Object.keys(value).length === 2 && value.acted === true &&
  ['click', 'type', 'type_focused', 'keys', 'select', 'scroll', 'wait'].includes(String(value.action));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
