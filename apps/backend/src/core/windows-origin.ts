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
  return { screenDescription: 'The owner shared the originating Windows browser tab.',
    windowsTab: { id: origin.tabId, grant: origin.grant } };
}
export function windowsPresentation(surface: WindowsSurface, tabShared = false): string {
  const sharedBrowser = surface === 'browser' && tabShared;
  const location = surface === 'widget' ? 'compact Windows widget' :
    surface === 'browser' ? 'Windows desktop Chat with an embedded browser tab selected' : 'Windows desktop';
  const browserGuidance = sharedBrowser
    ? 'The focused browser tab in the Jarvis app panel is explicitly shared with this turn: "the browser", "the browser window", "this page" and "what I’m looking at" mean that shared app tab, not Dan’s Chrome. Use browser_do_shared for it: for questions that only need to see or read the page ("can you see it", "what is on this page", summarise, read), call with mode "observe"; use mode "act" (the default) only when something must be clicked, typed or changed; do not use pc_browser_tabs or Chrome for that page. ' +
      'A request to go to another site, or anything needing Dan’s sign-ins, still uses browser_do with surface "chrome" (or pc_open) in Dan’s own Chrome, and pc_ tools handle other PC apps, files, media and windows. Keep the originating tab even if focus changes.'
    : 'I can use this PC from here: pc_open and browser_do open and work on sites in Dan’s own Chrome (his sign-ins), and the pc_ tools open apps, files, media and windows. "Open the browser", "go to" and "open" mean Chrome: act, do not say a control is missing. ' +
      'The app’s own panel only shows pages for Dan to read (browser_do with surface "panel") and my generated views; it has a separate session without his sign-ins. Keep the originating tab even if focus changes.';
  return '[Current surface: ' + location + '. The owner has one ongoing Chat. Present results on this Windows client. ' +
    (surface === 'widget' ? 'Keep the reply concise; use desktop Chat for a larger visual. ' : 'Use the right Chat pane for visual results. ') +
    browserGuidance + ']';
}
