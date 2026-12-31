import { createHash, randomUUID } from 'node:crypto';
import { changesNoText } from '../../../core/keyboard-actions.js';
import type { DesktopPcChannel } from '../../../core/desktop-pc.js';

/**
 * Dan's Windows PC as the backend sees it: the Jarvis desktop app and its Chrome extension behind the app's event stream. The fake
 * takes the PC host role on the real `DesktopPcChannel` (`pc-command` frames in, one `{type:'result'|'error', ...}` receipt out),
 * so the production channel, the reply validators and every tool run unchanged.
 *
 * The fake is stateful (apps open and close, tabs open, the clipboard changes) but keeps one snapshot per app and per tab, so a
 * case never depends on which tool ran before it.
 */

type Args = Record<string, unknown>;
type Result = Record<string, unknown>;

/** A command the PC refuses: the wire answer is `{type:'error', error: code}`. */
class Refused extends Error {
  constructor(readonly code: string) { super(code); }
}

/** How the PC behaves. `healthy` answers; the others reproduce what a real PC does when it goes wrong mid-command. */
export type PcMode = 'healthy' | 'silent' | 'drops' | 'failing' | 'garbled' | 'inconsistent';

export interface DesktopApp {
  readonly application: string;
  readonly display: string;
  readonly title: string;
  readonly controls: readonly (readonly [role: string, name: string])[];
}

export interface ChromeTab {
  id: string;
  title: string;
  url: string;
  focused: boolean;
  readonly elements: readonly (readonly [role: string, name: string, value: string])[];
}

const installed: readonly DesktopApp[] = [
  { application: 'vscode', display: 'Visual Studio Code', title: 'Visual Studio Code',
    controls: [['button', 'Run'], ['edit', 'Search'], ['tab', 'pc-tools.ts'], ['menuitem', 'File']] },
  { application: 'vscodeinsiders', display: 'Visual Studio Code - Insiders', title: 'Visual Studio Code - Insiders',
    controls: [['button', 'Run'], ['edit', 'Search'], ['tab', 'index.ts'], ['menuitem', 'File']] },
  { application: 'spotify', display: 'Spotify', title: 'Spotify',
    controls: [['button', 'Play'], ['button', 'Next'], ['edit', 'Search'], ['listitem', 'Liked Songs']] },
  { application: 'notepad', display: 'Notepad', title: 'Untitled - Notepad',
    controls: [['edit', 'Text editor'], ['menuitem', 'File'], ['menuitem', 'Edit']] },
  { application: 'notepad++', display: 'Notepad++', title: 'new 1 - Notepad++',
    controls: [['edit', 'Editor'], ['menuitem', 'File']] },
  { application: 'codex', display: 'Codex', title: 'Codex',
    controls: [['edit', 'Prompt'], ['button', 'Send'], ['button', 'New chat']] },
  { application: 'explorer', display: 'File Explorer', title: 'Repo - File Explorer',
    controls: [['treeitem', 'jarvis'], ['listitem', 'README.md'], ['button', 'Back']] },
  { application: 'chrome', display: 'Google Chrome', title: 'Jarvis – Home - Google Chrome',
    controls: [['tab', 'Jarvis – Home'], ['edit', 'Address and search bar'], ['button', 'Reload']] },
  { application: 'msedge', display: 'Microsoft Edge', title: 'New tab - Microsoft Edge', controls: [] },
  // A canvas app: UI Automation sees almost nothing, so pc_act falls back to the vision model to find controls.
  { application: 'mspaint', display: 'Paint', title: 'Untitled - Paint', controls: [['control', 'Canvas']] },
  { application: 'jarvis', display: 'Jarvis', title: 'Jarvis', controls: [['edit', 'Message']] },
];

const running = ['vscode', 'spotify', 'notepad', 'chrome'] as const;

const initialTabs = (): ChromeTab[] => [
  { id: 'tab-101', title: 'Jarvis – Home', url: 'https://jarvis.example.net/', focused: true, elements: [
    ['link', 'Notes', ''], ['textbox', 'Search', ''], ['button', 'Search', ''], ['combobox', 'Language', 'English'], ['button', 'Delete draft', ''],
  ] },
  { id: 'tab-102', title: 'DMI – Vejret i Aarhus', url: 'https://www.dmi.dk/vejr/', focused: false, elements: [
    ['link', 'Dagens vejr', ''], ['link', 'Radar', ''], ['button', 'Skift by', ''],
  ] },
  { id: 'tab-103', title: 'DanAakesen/jarvis', url: 'https://github.com/DanAakesen/jarvis', focused: false, elements: [
    ['link', 'Issues', ''], ['link', 'Pull requests', ''], ['button', 'Code', ''],
  ] },
];

/** The repo the PC may open (it only ever opens paths under C:\Repo). */
const repoFolders = new Set(['jarvis', 'jarvis\\apps', 'jarvis\\apps\\backend', 'jarvis\\docs']);
const repoFiles = new Set(['jarvis\\README.md', 'jarvis\\apps\\backend\\package.json', 'jarvis\\docs\\architecture.md']);

/** A real 1x1 PNG: the capture validators check the PNG signature and the base64 round trip. */
const onePixelPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

/** Text painted into one app's window that accessibility does not report: label, left, top. */
export interface PaintedWindow {
  readonly application: string;
  readonly labels: readonly (readonly [text: string, x: number, y: number])[];
  /** What the window shows after any click, or how that follows from what was clicked; unchanged when absent. */
  readonly after?: PaintedWindow['labels'] | ((clicked: readonly string[]) => PaintedWindow['labels']);
}

const wordBoxes = (labels: PaintedWindow['labels']) => labels.flatMap(([label, x, y], line) => {
  let left = x;
  return label.split(' ').map((text) => {
    const box = { text, line, x: left, y, width: text.length * 12, height: 20 };
    left += box.width + 8;
    return box;
  });
});

/** A stable, valid UUID for a snapshot or window, so a case can name what a fresh call returns. */
export function snapshotIdFor(kind: 'uia' | 'capture' | 'tab' | 'window', key: string): string {
  const hex = createHash('sha256').update(`${kind}:${key}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const conformanceOwner = 'conformance-pc-owner';
const normalize = (value: string) =>
  value.toLowerCase().replaceAll('+', 'plus').replaceAll('#', 'sharp').replace(/[^a-z0-9]/gu, '');
const asString = (value: unknown): string => {
  if (typeof value !== 'string') throw new Refused('not_allowed');
  return value;
};

export class FakePc {
  /** Every command the backend sent, in order (for assertions). */
  readonly commands: { readonly command: string; readonly arguments: Args }[] = [];
  mode: PcMode = 'healthy';
  /** The Chrome extension is switched off in the app's settings (every browser command answers `browser_off`). */
  chromeOff = false;
  /**
   * What the extension does with a page it opens. `redirected` lands on another address; `behind` leaves the new tab
   * unfocused, as extension 1.1.4 reports it; `unconfirmed` makes the tab and then fails, as extension 1.1.3 does.
   */
  opens: 'front' | 'redirected' | 'behind' | 'unconfirmed' = 'front';
  /** The PC app sends page input only to the page in front, and answers `stale` or `blocked` otherwise. */
  inputNeedsFront = false;
  clipboard = 'Meeting notes: call Anna at 10 about the invoice';
  readonly tabs: ChromeTab[] = initialTabs();
  readonly typed: string[] = [];
  /** Text written into a new document arrives changed, so the PC app reads it back as not written. */
  garblesDocuments = false;
  /** Ids of commands the backend told the PC to abandon. */
  readonly cancelled: string[] = [];
  /** How the PC app takes `newDocument`: an older one refuses the argument, `unproven` cannot confirm the new tab. */
  newDocuments: 'supported' | 'older' | 'unproven' = 'supported';
  /** A PC app that reads window text answers for this window; without it `window_text` is refused, as by an older app. */
  painted?: PaintedWindow;
  /** Controls an app lists in place of its installed ones. */
  listed?: Partial<Record<string, DesktopApp['controls']>>;
  controlRefs?: readonly (string | undefined)[];
  /** The painted label under each click, or '' for a click on no label. */
  readonly clicked: string[] = [];
  /** Dan has used the mouse or keyboard since the last picture, so the PC refuses to click in it. */
  takenOver = false;
  captureMode: 'current' | 'old' | 'unavailable' | 'lost' | 'changed' = 'current';
  /** Simulate an existing Notepad tab only in cases that set it up. */
  editor?: { text: string; selected: boolean };
  /** Empty documents made for Dan by id, each of which takes one write. */
  private readonly documents = new Map<string, { application: string; written: boolean }>();
  private observedId: unknown;
  private readonly windows: string[] = [...running];
  private foreground = 0;
  /** Windows Dan has had in front, most recent first. */
  private recent: string[] = [...running];
  private nextTab = 104;
  private close: (() => void) | undefined;
  private readonly owner: string;

  constructor(
    private readonly channel: DesktopPcChannel,
    private readonly identity: { readonly owner?: string; readonly client?: string } = {},
  ) {
    this.owner = identity.owner ?? conformanceOwner;
  }

  get attached(): boolean { return this.close !== undefined; }

  /** Jarvis opens on Dan's PC: the app takes the PC host role on its event stream and says what it serves. */
  attach(): void {
    const session = randomUUID();
    this.close = this.channel.connect(this.owner, session, (frame) => {
      if (frame.event === 'pc-command') this.receive(session, frame.data);
      if (frame.event === 'pc-cancel') this.cancelled.push(frame.data.id);
      return true;
    }, this.identity.client);
    this.channel.updateStatus(this.owner, session, {
      controlPaused: false, wakeWord: false, capabilities: ['apps', 'media', 'clipboard', 'windows', 'chrome'],
    });
  }

  /** Dan's PC goes away: the event stream closes and nothing is connected. */
  detach(): void {
    const close = this.close;
    this.close = undefined;
    close?.();
  }

  /** Dan clicks another window. */
  switchTo(application: string): void {
    this.bringToFront(this.app(application).application);
  }

  /** Dan closes a window behind the one in front, which stays in front. */
  closeBehind(application: string): void {
    const front = this.front.application;
    this.windows.splice(this.windows.indexOf(application), 1);
    this.foreground = this.windows.indexOf(front);
  }

  /** Brings the fake in line with the dependency tokens a case asks to fail. Called before every tool runs. */
  sync(down: ReadonlySet<string>): void {
    if (down.has('pc')) { this.detach(); return; }
    this.mode = down.has('pc-drops') ? 'drops' : down.has('pc-failing') ? 'failing' : down.has('pc-garbled') ? 'garbled'
      : down.has('pc-inconsistent') ? 'inconsistent' : down.has('pc-silent') ? 'silent' : 'healthy';
    this.chromeOff = down.has('pc-chrome');
    if (!this.attached) this.attach();
  }

  /** Called for every command frame the backend writes; the answer comes back as one receipt. */
  private receive(session: string, message: { id: string; command: string; arguments: Args; controlIdentity?: boolean }): void {
    this.commands.push({ command: message.command, arguments: message.arguments });
    if (this.mode === 'silent') return;
    if (this.mode === 'drops') { setImmediate(() => this.detach()); return; }
    let reply: Record<string, unknown>;
    if (this.mode === 'failing') reply = { type: 'error', error: 'failed' };
    else if (this.mode === 'garbled') reply = { type: 'result', result: { unexpected: true } };
    else {
      try {
        const result = this.execute(message.command, message.arguments, message.controlIdentity);
        reply = { type: 'result', result: this.mode === 'inconsistent' ? this.skewed(message.command, result) : result };
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        reply = { type: 'error', error: error.code };
      }
    }
    const capture = message.command === 'window_capture';
    const counter = capture && this.captureMode === 'lost' ? {}
      : { userInput: capture && this.captureMode === 'changed' ? 43 : 42 };
    setImmediate(() => { this.channel.receipt(this.owner, session, message.id, { ...reply, ...counter }); });
  }

  /** An answer the reply check accepts but that is not what was asked: another tab's snapshot, another action's acknowledgement. */
  private skewed(command: string, result: Result): Result {
    if (command === 'browser_snapshot') return { ...result, tabId: 'tab-other' };
    if (command === 'browser_act' && result.acted === true) return { ...result, action: result.action === 'wait' ? 'scroll' : 'wait' };
    return result;
  }

  // ---- The desktop -------------------------------------------------------------------------------------------------------

  private app(application: string): DesktopApp {
    const app = installed.find((entry) => entry.application === application)!;
    const controls = this.listed?.[application];
    return controls ? { ...app, controls } : app;
  }
  private get front(): DesktopApp { return this.app(this.windows[this.foreground] ?? 'vscode'); }
  /** As the PC app does: a switch asked from Jarvis is refused once that window is no longer in front. */
  private stillAskingFrom(from: unknown): void {
    if (this.front.application !== 'jarvis' || from !== snapshotIdFor('window', 'jarvis')) throw new Refused('taken');
  }
  /** A read that names a window is refused once that window is no longer in front. */
  private observed(args: Args): DesktopApp {
    const front = this.front;
    if (args.windowId !== undefined && args.windowId !== snapshotIdFor('window', front.application) &&
        this.documents.get(args.windowId as string)?.application !== front.application) throw new Refused('not_found');
    return front;
  }
  private bringToFront(application: string): void {
    if (!this.windows.includes(application)) this.windows.push(application);
    this.foreground = this.windows.indexOf(application);
    this.recent = [application, ...this.recent.filter((entry) => entry !== application)];
  }

  private execute(command: string, args: Args, controlIdentity = false): Result {
    if (command.startsWith('browser_')) return this.browser(command, args);
    switch (command) {
      case 'open_url': return this.openUrl(asString(args.url));
      case 'open_app': return this.openApp(args);
      case 'close_app': return this.closeApp(asString(args.app));
      case 'media': return { controlled: true, action: args.action };
      case 'open_folder': {
        if (!repoFolders.has(asString(args.relativePath))) throw new Refused('not_found');
        this.bringToFront('vscode');
        return { opened: true, windowId: snapshotIdFor('window', 'vscode') };
      }
      case 'open_file': {
        if (!repoFiles.has(asString(args.relativePath))) throw new Refused('not_found');
        this.bringToFront('vscode');
        return { opened: true, windowId: snapshotIdFor('window', 'vscode') };
      }
      case 'active_window': return { title: this.front.title, windowId: snapshotIdFor('window', this.front.application) };
      case 'previous_window': {
        this.stillAskingFrom(args.from);
        // As the PC app does: the last one Dan had in front outside Jarvis, or none; never an older one instead.
        const previous = this.recent.find((application) =>
          application !== this.front.application && application !== 'jarvis');
        if (!previous || !this.windows.includes(previous)) throw new Refused('not_found');
        return { windowId: snapshotIdFor('window', previous), application: previous };
      }
      case 'focus_window': {
        const document = this.documents.get(args.windowId as string);
        const match = this.windows.find((application) => args.windowId === undefined
          ? this.app(application).title === asString(args.title)
          : snapshotIdFor('window', application) === args.windowId || document?.application === application);
        if (!match) throw new Refused('not_found');
        if (args.from !== undefined && match !== this.front.application) this.stillAskingFrom(args.from);
        this.bringToFront(match);
        return { activated: true, windowId: document ? args.windowId : snapshotIdFor('window', match) };
      }
      case 'uia_snapshot': {
        const front = this.observed(args);
        this.observedId = args.windowId;
        return {
          snapshotId: snapshotIdFor('uia', front.application), application: front.application,
          elements: front.controls.map(([role, name], index) => ({
            index, role, name, ...(controlIdentity && this.controlRefs?.[index] ? { controlRef: this.controlRefs[index] } : {}),
          })),
        };
      }
      case 'uia_act': return this.uiaAct(args);
      case 'window_capture': {
        const front = this.observed(args);
        // A painted window's picture changes when what it shows does.
        const png = this.painted?.application === front.application
          ? Buffer.concat([Buffer.from(onePixelPng, 'base64'), Buffer.from(JSON.stringify(this.painted.labels))]).toString('base64')
          : onePixelPng;
        if (args.withText && this.captureMode === 'old') throw new Refused('not_allowed');
        const words = this.painted?.application === front.application && this.captureMode !== 'unavailable'
          ? wordBoxes(this.painted.labels) : [];
        const ocr = this.captureMode === 'unavailable' ? 'unavailable' : words.length > 100 ? 'truncated' : 'complete';
        return { snapshotId: snapshotIdFor('capture', front.application), application: front.application, width: 1280, height: 720, png,
          ...(args.withText ? { words: words.slice(0, 100), ocr } : {}) };
      }
      case 'window_text': {
        const front = this.observed(args);
        if (this.painted?.application !== front.application) throw new Refused('not_allowed');
        return { snapshotId: snapshotIdFor('capture', front.application), application: front.application, width: 1280,
          height: 720, words: wordBoxes(this.painted.labels) };
      }
      case 'click_point': {
        if (this.takenOver) throw new Refused('stale');
        if (this.painted) {
          const { x, y } = args as { x: number; y: number };
          // One label is one button, so the space between its words is part of it.
          const hit = this.painted.labels.find((label) => {
            const boxes = wordBoxes([label]);
            const last = boxes.at(-1)!;
            return x >= boxes[0]!.x && x < last.x + last.width && y >= last.y && y < last.y + last.height;
          });
          if (args.expectedLabel !== undefined && args.expectedLabel !== (hit?.[0] ?? '')) throw new Refused('stale');
          this.clicked.push(hit?.[0] ?? '');
          const { after } = this.painted;
          if (after) this.painted = { ...this.painted, labels: typeof after === 'function' ? after(this.clicked) : after };
        }
        return { acted: true, action: 'click' };
      }
      case 'scroll_point': return { acted: true, action: args.direction === 'up' ? 'scroll_up' : 'scroll_down' };
      case 'clipboard_read': return { text: this.clipboard };
      case 'clipboard_write': { this.clipboard = asString(args.text); return { written: true }; }
      default: throw new Refused('not_allowed');
    }
  }

  private openApp(args: Args): Result {
    const blank = args.newDocument;
    if (blank !== undefined && (this.newDocuments === 'older' || typeof blank !== 'boolean')) throw new Refused('not_allowed');
    // Danish Windows calls Notepad "Notesblok".
    const spoken = normalize(asString(args.app));
    const key = spoken === 'notesblok' ? 'notepad' : spoken;
    const exact = installed.filter((entry) => normalize(entry.display) === key || entry.application === key);
    const candidates = exact.length > 0 ? exact : installed.filter((entry) => normalize(entry.display).includes(key));
    if (candidates.length === 0) throw new Refused('not_found');
    if (candidates.length > 1) return { opened: false, candidates: candidates.map((entry) => entry.display) };
    const app = candidates[0]!;
    this.bringToFront(app.application);
    if (blank !== true) return { opened: true, app: app.display, windowId: snapshotIdFor('window', app.application) };
    if (this.newDocuments === 'unproven') return { opened: true, app: app.display, foreground: false };
    const windowId = snapshotIdFor('window', `${app.application}:document:${this.documents.size}`);
    this.documents.set(windowId, { application: app.application, written: false });
    return { opened: true, app: app.display, windowId };
  }

  private closeApp(wanted: string): Result {
    const key = normalize(wanted);
    const matching = this.windows.filter((application) => normalize(this.app(application).display).includes(key) || application === key);
    if (matching.length === 0) throw new Refused('not_found');
    for (const application of matching) this.windows.splice(this.windows.indexOf(application), 1);
    this.foreground = Math.min(this.foreground, Math.max(0, this.windows.length - 1));
    return { closing: true, windows: matching.length };
  }

  private uiaAct(args: Args): Result {
    const front = this.front;
    if (args.snapshotId !== snapshotIdFor('uia', front.application)) throw new Refused('stale');
    const action = asString(args.action);
    const document = this.documents.get(this.observedId as string);
    if (this.editor && !document && front.application === 'notepad') {
      if (action === 'keys' && (args.keys as string[]).includes('Ctrl+A')) this.editor.selected = true;
      if (action === 'type' || action === 'type_focused') {
        const whole = action === 'type';
        if (whole && args.replace && (this.editor.selected ||
            args.expectedValueHash !== createHash('sha256').update(this.editor.text).digest('hex')))
          throw new Refused('has_text');
        if (this.editor.text && (whole ? !args.replace : this.editor.selected))
          throw new Refused('has_text');
        this.editor.text = (whole || this.editor.selected ? '' : this.editor.text) + asString(args.text);
        this.editor.selected = false;
      }
    }
    // As the PC app does: line breaks are only taken as one value set into a new document.
    if (/[\r\n]/u.test(String(args.text ?? '')) && !(document && action === 'type')) throw new Refused('not_allowed');
    // Saving and moving around change no text, so they are not the document's one write.
    if (document && action !== 'click' && !(action === 'keys' && changesNoText(args.keys as string[]))) {
      if (document.written) throw new Refused('stale');
      document.written = true;
    }
    const receipt = document && this.garblesDocuments && (action === 'type' || action === 'type_focused')
      ? { acted: true, action, written: false }
      : { acted: true, action };
    if (action === 'keys' || action === 'type_focused') {
      if (action === 'type_focused') this.typed.push(asString(args.text));
      return receipt;
    }
    const index = args.elementIndex;
    if (typeof index !== 'number' || !front.controls[index]) throw new Refused('stale');
    const [, name] = front.controls[index]!;
    if (action === 'click' && args.confirmed !== true && /\b(delete|remove)\b/iu.test(name)) {
      return { confirmationRequired: true, actionKind: 'computer_use', summary: 'Activate a potentially destructive Windows control.' };
    }
    if (action === 'type') this.typed.push(asString(args.text));
    return receipt;
  }

  // ---- Chrome and its extension --------------------------------------------------------------------------------------------

  private openUrl(url: string): Result {
    if (this.opens !== 'behind') for (const tab of this.tabs) tab.focused = false;
    // The extension creates a new tab even when an older one already shows the same URL.
    const id = `tab-${this.nextTab++}`;
    this.tabs.push({ id, title: new URL(url).hostname, url: this.opens === 'redirected' ? new URL('landing', url).href : url,
      focused: this.opens !== 'behind', elements: [
        ['link', 'Home', ''], ['textbox', 'Search', ''], ['button', 'Search', ''],
      ] });
    this.bringToFront('chrome');
    if (this.opens === 'unconfirmed') throw new Refused('failed');
    return { opened: true, tab: id };
  }

  private tab(args: Args): ChromeTab {
    const id = asString(args.tabId);
    const tab = this.tabs.find((entry) => entry.id === id);
    if (!tab) throw new Refused('not_found');
    return tab;
  }

  private browser(command: string, args: Args): Result {
    if (this.chromeOff) throw new Refused('browser_off');
    if (command === 'browser_tabs') {
      const offset = typeof args.offset === 'number' ? args.offset : 0;
      const page = this.tabs.slice(offset, offset + 20);
      return {
        tabs: page.map(({ id, title, url, focused }) => ({ id, title, url, focused })),
        nextOffset: offset + 20 < this.tabs.length ? offset + 20 : null,
      };
    }
    const tab = this.tab(args);
    if (command === 'browser_snapshot') {
      return {
        tabId: tab.id, snapshotId: snapshotIdFor('tab', tab.id), title: tab.title, url: tab.url,
        elements: tab.elements.map(([role, name, value], index) => ({ index, role, name, value })),
      };
    }
    if (command !== 'browser_act') throw new Refused('not_allowed');
    if (args.snapshotId !== snapshotIdFor('tab', tab.id)) throw new Refused('stale');
    const action = asString(args.action);
    if (this.inputNeedsFront && action !== 'wait' && !tab.focused) {
      throw new Refused(action === 'keys' || action === 'type_focused' ? 'blocked' : 'stale');
    }
    if (action === 'keys' || action === 'type_focused') {
      if (action === 'type_focused') this.typed.push(asString(args.text));
      return { acted: true, action };
    }
    const element = typeof args.elementIndex === 'number' ? tab.elements[args.elementIndex] : undefined;
    if (!element) throw new Refused('stale');
    if (action === 'click' && args.confirmed !== true && /\b(delete|remove)\b/iu.test(element[1])) {
      return { confirmationRequired: true, actionKind: 'computer_use', summary: `Click the ${element[0]} "${element[1]}" in Chrome.` };
    }
    if (action === 'type') this.typed.push(asString(args.text));
    return { acted: true, action };
  }
}
