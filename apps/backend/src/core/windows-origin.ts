import { AsyncLocalStorage } from 'node:async_hooks';

export type WindowsSurface = 'widget' | 'desktop' | 'browser';
export interface WindowsOriginInput {
  sessionId: string;
  surface: WindowsSurface;
  tabId?: string;
}
export interface WindowsTurnOrigin {
  readonly clientId: string;
  readonly ownerId: string;
  readonly surface: WindowsSurface;
  readonly grant?: string;
  readonly tabId?: string;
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

// Separate PI tool requests inherit only the origin bound by the authenticated turn handler.
const turns = new Map<string, WindowsTurnOrigin>();
export const windowsTurn = new AsyncLocalStorage<WindowsTurnOrigin | undefined>();
export function bindWindowsTurn(messageId: string, origin: WindowsTurnOrigin) {
  turns.set(messageId, origin);
}
export function releaseWindowsTurn(messageId: string) { turns.delete(messageId); }
export function windowsOriginForMessage(ownerId: string, messageId: string) {
  const origin = turns.get(messageId);
  return origin?.ownerId === ownerId ? origin : undefined;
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
export function windowsPresentation(surface: WindowsSurface, tabShared = false): string {
  const sharedBrowser = surface === 'browser' && tabShared;
  const location = surface === 'widget' ? 'compact Windows widget' :
    surface === 'browser' ? 'Windows desktop Chat with an internal browser tab selected' : 'Windows desktop';
  const browserGuidance = sharedBrowser
    ? 'In this Windows app there are two browsers: the internal browser (the app’s own browser pane; separate session without Dan’s sign-ins) and the external browser (Chrome on the PC, with Dan’s sign-ins). ' +
      'The focused internal browser tab is explicitly shared with this turn: "the browser", "the browser window", "this page" and "what I’m looking at" mean that shared internal browser tab. ' +
      'By default, navigation ("go to", "open", "search for", "show me") and page tasks stay in this shared internal browser tab via browser_do or browser_do_shared (pass url to navigate this shared tab). ' +
      'For look-only questions ("can you see it", "what is on this page", summarise, read), make ONE call with mode "observe" and answer directly from its observed title, URL and elements without making a second browser call; use mode "act" (the default) when navigating, clicking, typing or changing the page. Do not use pc_browser_tabs or Chrome for that page. ' +
      'Use the external browser (Chrome) (browser_do with surface "chrome" or pc_open) ONLY when Dan explicitly asks for it ("in Chrome", "in my browser", "external"); if a task clearly needs his sign-ins, say the internal browser does not have them and ask before switching to the external browser (Chrome) instead of switching silently. pc_ tools handle other PC apps, files, media and windows. Keep the originating tab even if focus changes.'
    : 'In this Windows app there are two browsers: the internal browser (the app’s own browser pane; separate session without Dan’s sign-ins) and the external browser (Chrome on the PC, with Dan’s sign-ins). ' +
      'By default, web navigation ("go to", "open", "search for", "show me") and page tasks use the internal browser via browser_do (omitting surface or using surface "panel"); on an unshared internal browser tab, pass url to navigate it, or ask Dan to share the tab before reading what is already on it. ' +
      'Use the external browser (Chrome) (browser_do with surface "chrome" or pc_open) ONLY when Dan explicitly asks for it ("in Chrome", "in my browser", "external"); if a task clearly needs his sign-ins, say the internal browser does not have them and ask before switching to the external browser (Chrome) instead of switching silently. Act instead of saying a control is missing; pc_ tools handle other PC apps, files, media and windows. Keep the originating tab even if focus changes.';
  return '[Current surface: ' + location + '. The owner has one ongoing Chat. Present results on this Windows client. ' +
    (surface === 'widget' ? 'Keep the reply concise; use desktop Chat for a larger visual. ' : 'Use the right Chat pane for visual results. ') +
    browserGuidance + ']';
}
