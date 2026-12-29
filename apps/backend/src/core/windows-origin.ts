import { AsyncLocalStorage } from 'node:async_hooks';
import type { FastifyRequest } from 'fastify';
import { ToolRefusal } from './tool-registry.js';
import type { SharedTabScrollState } from './windows-browser.js';
import type { StopMotion } from './work-context.js';

export type WindowsSurface = 'widget' | 'desktop' | 'browser';
export interface WindowsOriginInput {
  sessionId: string;
  surface: WindowsSurface;
  tabId?: string;
}
/**
 * How a Live call is named across the host: the server-side Live grant it was made under (`LiveGrantedToolCall.grantId`, minted
 * per grant of Dan's and never reused), and its epoch and call id in that grant's ledger. Epoch and call id alone repeat across
 * two overlapping grants of one owner, so a call is never named without its grant. This is not the Windows tab share `grant` of
 * the origin, which is a different identity. Live cannot tell which device command a call started, so the host that dispatches
 * the call states this on the turn's origin, and nothing a client sends can set it.
 */
export interface LiveWorkName {
  readonly liveGrantId: string;
  readonly epoch: number;
  readonly callId: string;
}
export interface WindowsTurnOrigin {
  readonly mail?: import('../google/mail-selection.js').BoundMail;
  readonly clientId: string;
  readonly ownerId: string;
  readonly surface: WindowsSurface;
  readonly grant?: string;
  readonly tabId?: string;
  /** The Live call this turn runs for, when it does: the device motion it starts is then reported back against that call. */
  readonly liveWork?: LiveWorkName;
  /** Whether the access that named this origin still stands (Live, typed or spoken). False refuses PI's authority and every PC or window dispatch. */
  readonly held?: () => boolean;
}
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
export function isWindowsClientId(value: unknown): value is string {
  return typeof value === 'string' && uuid.test(value);
}
export function isWindowsOriginInput(value: unknown): value is WindowsOriginInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const input = value as Record<string, unknown>;
  return Object.keys(input).every(key => ['sessionId', 'surface', 'tabId'].includes(key)) &&
    isWindowsClientId(input.sessionId) &&
    (input.surface === 'browser'
      ? typeof input.tabId === 'string' && input.tabId.startsWith('web-') && isWindowsClientId(input.tabId.slice(4))
      : (input.surface === 'widget' || input.surface === 'desktop') && input.tabId === undefined);
}
export const windowsOriginSchema = {
  type: 'object',
  properties: { sessionId: { type: 'string', format: 'uuid' }, surface: { enum: ['widget', 'desktop', 'browser'] },
    tabId: { type: 'string', minLength: 40, maxLength: 40 } },
  required: ['sessionId', 'surface'], additionalProperties: false,
} as const;

// Separate PI tool requests inherit only the origin (and live owner Chat request) bound by the authenticated turn handler.
const turns = new Map<string, WindowsTurnOrigin>();
const turnOwnerRequests = new Map<string, FastifyRequest>();
/**
 * The shared-tab scroll a turn's stop is meant for: the one running when Dan's words were accepted (`scrollMotionAtCue`), or `null`
 * for none. A scroll the turn starts itself replaces it, so the turn can still stop what it started.
 */
export interface ScrollStopCue { expectedMotion: StopMotion | null }
/** Read where a stop is sent, wherever the turn chose it: the fast path, or PI's own browser tools. */
export const scrollStopCue = new AsyncLocalStorage<ScrollStopCue | undefined>();
const turnScrollCues = new Map<string, ScrollStopCue>();

const sameMotion = (left: StopMotion | undefined, right: StopMotion | null): boolean =>
  left !== undefined && right !== null &&
  left.workspaceSessionId === right.workspaceSessionId && left.tabId === right.tabId && left.motionId === right.motionId;

/**
 * Whether the scroll a caller named is still the one a stop would end, read from the broker's current state. `expected` is the cue:
 * a motion, `null` for none at the cue (any scroll now is newer), or `undefined` when the caller named nothing and nothing is pinned.
 */
export function motionPinBlock(
  state: SharedTabScrollState | undefined,
  expected: StopMotion | null | undefined,
): 'not_running' | 'stale_motion' | undefined {
  if (expected === undefined) return undefined;
  if (state?.continuousScrollActive) return sameMotion(state.motion, expected) ? undefined : 'stale_motion';
  return expected === null ? undefined : 'not_running';
}

/**
 * Refuses the shared-tab stop of a turn that named what Dan meant when the scroll he meant can no longer be stopped. It runs in the
 * same tick the stop is sent. The refusal is the turn's own reply, so the turn ends and nothing falls through to a fresh, unpinned stop.
 */
export function assertScrollStopStillMeant(request: FastifyRequest, origin: WindowsTurnOrigin, tabId: string): void {
  const cue = scrollStopCue.getStore();
  if (!cue) return;
  const broker = request.server.workspaceCommands;
  const unreachable = broker?.windowsBrowserTabUnreachable?.(origin);
  if (unreachable === 'revoked') throw new ToolRefusal('Sharing that tab has ended, so nothing was stopped.');
  if (unreachable) throw new ToolRefusal('The Windows app that shared that tab is no longer connected, so nothing was stopped.');
  const block = motionPinBlock(broker?.windowsBrowserScrollState?.(origin, tabId), cue.expectedMotion);
  if (block === 'stale_motion') {
    throw new ToolRefusal('The scroll changed since you spoke: a newer one is running, so it was left alone and nothing was stopped.');
  }
  if (block === 'not_running') throw new ToolRefusal('The scroll changed since you spoke: it had already ended, so nothing was stopped.');
}
// Turns that fell back to PI for safe conversation only (unclassified pre-dispatch failure or close noncommand):
// PI may answer conversationally, but Windows app, browser, and PC action tools are refused server-side for that turn.
const blockedActionTurns = new Map<string, { readonly ownerId: string; readonly reason: string }>();
export const windowsActionsBlockedRefusalMessage =
  'Windows app, browser, and PC actions are disabled on this turn because fast command classification did not confirm a safe command. Answer conversationally or ask Dan to clarify.';
export const weatherReportBlockedRefusalMessage =
  'Windows app, browser, and PC actions are disabled on this turn because fast command classification did not confirm a safe command. Use weather with report: false for a read-only forecast, answer conversationally, or ask Dan to clarify.';
const blockedWindowsActionTools = new Set([
  'control_windows',
  'workspace_command',
  'workspaces_open',
  'folio_open',
  'workspaces_manage',
  'folio_manage',
  'pin_restore',
  'show_knowledge',
  'create_html_view',
  'update_html_view',
  'health_show',
  'image_generation',
  'browser_do',
  'browser_do_shared',
]);
// Windows-scoped Voice turns without a validated origin: the scope header names the surface, never authority, so
// implicit workspace commands (no explicit device) are refused on these turns instead of landing on any desktop.
const unboundScopeTurns = new Map<string, string>();
export const windowsUnboundTurn = new AsyncLocalStorage<{ readonly ownerId: string } | undefined>();
export const windowsUnboundImplicitRefusalMessage =
  'This Voice turn came from the Windows app, but the app could not be identified, so nothing was sent to any window. Ask Dan to reconnect the Windows app, or have him name a device explicitly.';
export function markWindowsScopeUnbound(messageId: string, ownerId: string) {
  unboundScopeTurns.set(messageId, ownerId);
}
export function isWindowsScopeUnboundForMessage(ownerId: string, messageId: string): boolean {
  return unboundScopeTurns.get(messageId)?.toLowerCase() === ownerId.toLowerCase();
}
export function assertImplicitWindowsTargetAllowed(ownerId: string): void {
  const unbound = windowsUnboundTurn.getStore();
  if (unbound && unbound.ownerId.toLowerCase() === ownerId.toLowerCase()) {
    throw new ToolRefusal(windowsUnboundImplicitRefusalMessage);
  }
}
export const windowsTurn = new AsyncLocalStorage<WindowsTurnOrigin | undefined>();

/** `app.inject` drops an abort once the route has read the body, so the PI door hands its signal to the route here. */
export const toolCancel = new AsyncLocalStorage<AbortSignal | undefined>();
/** Tools that move Dan's PC, browser or Jarvis: Stop, a correction or a turn timeout has to reach them while they run. */
export function movesOwnerScreen(tool: { readonly name: string; readonly moduleId?: string }): boolean {
  return tool.moduleId === 'pc' || tool.name.startsWith('pc_') ||
    ['control_windows', 'workspace_command', 'browser_do', 'browser_do_shared'].includes(tool.name);
}
export const windowsActionsBlockedTurn = new AsyncLocalStorage<
  { readonly ownerId: string; readonly reason: string } | undefined
>();
export function isWindowsActionsBlockedInContext(ownerId: string): boolean {
  const blocked = windowsActionsBlockedTurn.getStore();
  return blocked !== undefined && blocked.ownerId.toLowerCase() === ownerId.toLowerCase();
}
export function assertWindowsActionsAllowed(ownerId: string): void {
  if (isWindowsActionsBlockedInContext(ownerId)) {
    throw new ToolRefusal(windowsActionsBlockedRefusalMessage);
  }
}
export function windowsActionsBlockedToolRefusal(
  tool: { readonly name: string; readonly moduleId?: string },
  input: unknown,
): string | undefined {
  if (blockedWindowsActionTools.has(tool.name) || tool.name.startsWith('pc_') || tool.moduleId === 'pc') {
    return windowsActionsBlockedRefusalMessage;
  }
  if (tool.name === 'weather') {
    const reportFlag = input !== null && typeof input === 'object' && !Array.isArray(input)
      ? (input as Record<string, unknown>).report
      : undefined;
    if (reportFlag !== false) return weatherReportBlockedRefusalMessage;
  }
  return undefined;
}
export function bindWindowsTurn(messageId: string, origin: WindowsTurnOrigin, ownerRequest?: FastifyRequest,
  expectedMotion?: StopMotion | null) {
  blockedActionTurns.delete(messageId);
  turns.set(messageId, origin);
  if (ownerRequest) {
    turnOwnerRequests.set(messageId, ownerRequest);
  } else {
    turnOwnerRequests.delete(messageId);
  }
  if (expectedMotion === undefined) turnScrollCues.delete(messageId);
  else turnScrollCues.set(messageId, { expectedMotion });
}
export function scrollStopCueForMessage(messageId: string): ScrollStopCue | undefined {
  return turnScrollCues.get(messageId);
}
export function windowsScrollCueForMessage(messageId: string): StopMotion | null | undefined {
  return turnScrollCues.get(messageId)?.expectedMotion;
}
export function blockWindowsActionsForTurn(messageId: string, ownerId: string, reason: string) {
  turns.delete(messageId);
  turnOwnerRequests.delete(messageId);
  turnScrollCues.delete(messageId);
  blockedActionTurns.set(messageId, { ownerId, reason });
}
/** Ends only a turn's Mail selection. Its window, tab grant, owner request and scroll cue stay for work still running. */
export function releaseWindowsMail(messageId: string) {
  const origin = turns.get(messageId);
  if (!origin?.mail) return;
  const kept = { ...origin };
  Reflect.deleteProperty(kept, 'mail');
  turns.set(messageId, kept);
}
export function releaseWindowsTurn(messageId: string) {
  turns.delete(messageId);
  turnOwnerRequests.delete(messageId);
  turnScrollCues.delete(messageId);
  blockedActionTurns.delete(messageId);
  unboundScopeTurns.delete(messageId);
}
export function windowsOriginForMessage(ownerId: string, messageId: string) {
  if (blockedActionTurns.has(messageId)) return undefined;
  const origin = turns.get(messageId);
  return origin?.ownerId === ownerId ? origin : undefined;
}
export function windowsOwnerRequestForMessage(ownerId: string, messageId: string): FastifyRequest | undefined {
  if (blockedActionTurns.has(messageId)) return undefined;
  const origin = turns.get(messageId);
  return origin?.ownerId === ownerId ? turnOwnerRequests.get(messageId) : undefined;
}
export function isWindowsActionsBlockedForMessage(ownerId: string, messageId: string): string | undefined {
  const entry = blockedActionTurns.get(messageId);
  return entry && entry.ownerId.toLowerCase() === ownerId.toLowerCase() ? entry.reason : undefined;
}
// Only an authenticated Windows browser origin can name a shared Voice tab.
export function withVoiceTab(origin: WindowsTurnOrigin | undefined, grant: unknown): WindowsTurnOrigin | undefined {
  if (grant === undefined) return origin;
  return origin?.surface === 'browser' && origin.tabId && isWindowsClientId(grant)
    ? { ...origin, grant } : undefined;
}
export function sharedVoiceTab(origin: WindowsTurnOrigin | undefined) {
  if (!origin?.grant || !origin.tabId || origin.surface !== 'browser') return undefined;
  return { screenDescription: 'The owner shared the originating internal browser tab.',
    windowsTab: { id: origin.tabId, grant: origin.grant } };
}
/**
 * The authenticated owner request a Windows turn acts under: the caller's own request, narrowed to the one shared internal
 * browser tab when the origin names one. Never builds authority; it only wraps a request the caller already authenticated.
 */
export function windowsTurnRequest(request: FastifyRequest, origin: WindowsTurnOrigin): FastifyRequest {
  const shared = sharedVoiceTab(origin);
  return shared
    ? Object.assign(Object.create(request) as FastifyRequest, { requireSharedScreenContext: true, sharedScreenContext: shared })
    : request;
}
export function windowsPresentation(surface: WindowsSurface, tabShared = false): string {
  const sharedBrowser = surface === 'browser' && tabShared;
  const location = surface === 'widget' ? 'compact Windows widget' :
    surface === 'browser' ? 'Windows desktop Chat with an internal browser tab selected' : 'Windows desktop';
  const browserGuidance = surface === 'widget'
    ? 'In this Windows app there are two browsers: the internal browser (the reading pane in full desktop Chat — not available in the compact widget; separate session without Dan’s sign-ins) and the external browser (Chrome on the PC, with Dan’s sign-ins). ' +
      'Because this turn is in the compact widget, there is no internal browser pane here: do not call browser_do with surface "panel" or omit surface. ' +
      'If Dan asks to open or browse a site without naming Chrome, tell him the compact widget has no internal browser and offer to open it in the external browser (Chrome) or in desktop Chat. ' +
      'Use the external browser (Chrome) (browser_do with surface "chrome" or pc_open) ONLY when Dan explicitly asks for it ("in Chrome", "in my browser", "external"); never switch silently to Chrome. pc_ tools handle other PC apps, files, media and windows.'
    : sharedBrowser
      ? 'In this Windows app there are two browsers: the internal browser (the app’s reading pane; separate session without Dan’s sign-ins) and the external browser (Chrome on the PC, with Dan’s sign-ins). ' +
        'Because this tab is shared, the internal browser can navigate, read, scroll, wait, click any listed control (links, buttons, checkboxes, radios, textboxes to focus; use select for native dropdowns), type an exact quoted value from the goal (replaces the field’s content) and submit by clicking the page’s own button, select quoted options, type an exact quoted value into the currently focused editable field (type_focused), and send supported keys (Tab, Escape, Backspace, Home, End, PageUp, PageDown, arrow keys, a single printable ASCII character — each alone or with Shift — and Ctrl+A). ' +
        'Pressing Enter, Space, Delete or Ctrl+Enter and irreversible clicks require confirmation and are not available yet (refused rather than performed); password, payment-card and one-time/verification code fields and values are never available; other keyboard shortcuts (Alt, Win, F1–F12, Insert, other Ctrl chords) and Dan’s Chrome sign-ins are unavailable. ' +
        'The focused internal browser tab is explicitly shared with this turn: "the browser", "the browser window", "this page" and "what I’m looking at" mean that shared internal browser tab. ' +
        'By default, navigation ("go to", "open", "show me") and supported page tasks stay in this shared internal browser tab via browser_do or browser_do_shared (pass url to navigate this shared tab). ' +
        'For look-only questions ("can you see it", "what is on this page", summarise, read), make ONE call with mode "observe" and answer directly from its observed title, URL and elements without making a second browser call; use mode "act" (the default) when navigating, clicking, typing or changing the page. Do not use pc_browser_tabs or Chrome for that page. ' +
        'For anything the internal browser cannot do (submitting without a page button, unsupported shortcuts, or anything needing Dan’s sign-ins), tell Dan so and ask whether to use the external browser (Chrome) instead of switching silently. Use the external browser (Chrome) (browser_do with surface "chrome" or pc_open) ONLY when Dan explicitly asks for it ("in Chrome", "in my browser", "external"). pc_ tools handle other PC apps, files, media and windows. Keep the originating tab even if focus changes.'
      : 'In this Windows app there are two browsers: the internal browser (the app’s reading pane; separate session without Dan’s sign-ins) and the external browser (Chrome on the PC, with Dan’s sign-ins). ' +
        'On an unshared tab, the internal browser can only navigate, read, click links, scroll and wait (form controls, typing, selecting, keys and focused typing require a shared tab). ' +
        'On a shared tab it can also click any listed control (links, buttons, checkboxes, radios, textboxes), type an exact quoted value from the goal (replaces the field’s content) and submit by clicking the page’s own button, select quoted options, type an exact quoted value into the focused editable field (type_focused), and send supported keys (Tab, Escape, Backspace, Home, End, PageUp, PageDown, arrows, printable ASCII alone or with Shift, Ctrl+A). Pressing Enter, Space, Delete or Ctrl+Enter and irreversible clicks require confirmation and are not available yet; password, payment-card and one-time/verification code fields and values are never available. ' +
        'By default, web navigation ("go to", "open", "show me") and reading tasks use the internal browser via browser_do (omitting surface or using surface "panel"); on an unshared internal browser tab, pass url to navigate it, or ask Dan to share the tab before reading what is already on it. ' +
        'Do not start a search-and-type, button/form-entry, key-input or signed-in task in an unshared internal browser tab only to fail after navigation: tell Dan what the internal browser needs and ask whether to share the tab or use the external browser (Chrome) instead of switching silently. ' +
        'Use the external browser (Chrome) (browser_do with surface "chrome" or pc_open) ONLY when Dan explicitly asks for it ("in Chrome", "in my browser", "external"). Act instead of saying a control is missing; pc_ tools handle other PC apps, files, media and windows. Keep the originating tab even if focus changes.';
  const windowsControlGuidance =
    'For explicit Windows app controls (Home v2 controls such as enable/disable/recent/resume/show-data, app navigation, or fast shared internal browser controls like scroll/stop/open), ' +
    'discover control_windows via find_tools and then invoke it once via call_tool with Dan’s resolved request; it validates against the live Windows snapshot, executes once with receipts, and returns the exact outcome so you never repeat or redo the action. ' +
    'Do not call control_windows without discovering it first, and do not use it for ordinary conversation, mail, calendar, Vault, search, or non-Windows tasks. ';
  return '[Current surface: ' + location + '. The owner has one ongoing Chat. Present results on this Windows client. ' +
    (surface === 'widget' ? 'Keep the reply concise; use desktop Chat for a larger visual. ' : 'Use the right Chat pane for visual results. ') +
    windowsControlGuidance +
    browserGuidance + ']';
}
