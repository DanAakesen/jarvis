/**
 * Every PC action Jarvis has, and who sends it. Adding a PC tool or PC command without an entry here fails the type check
 * or `action-registry.test.ts`, so a new action cannot end up with the Chat agent by default.
 */
import type { PcCommand } from './pc-tools.js';

export interface PcActionRoute {
  readonly family: 'open' | 'close' | 'window' | 'media' | 'navigate' | 'input' | 'read' | 'clipboard' | 'code';
  /** Chat's Decision check sends it before PI: `apps` opens installed apps only, `whole` only a message that asks just this. */
  readonly chat: 'apps' | 'whole' | 'no';
  /** Live's `control_windows` sends it on the Decision answer. */
  readonly live: 'yes' | 'apps' | 'no';
  /** What still reaches the PC only because PI calls the tool itself. */
  readonly agentOnly: string | null;
}

export const pcToolRoutes = {
  pc_open: { family: 'open', chat: 'apps', live: 'apps', agentOnly: 'websites in Chrome, folders, files, windows, and a new document Decision did not mark' },
  pc_close: { family: 'close', chat: 'whole', live: 'yes', agentOnly: 'several apps, or with other work' },
  pc_media: { family: 'media', chat: 'whole', live: 'yes', agentOnly: 'with other work' },
  pc_act: { family: 'input', chat: 'no', live: 'yes', agentOnly: 'Chat (through control_windows or directly)' },
  pc_active_window: { family: 'read', chat: 'no', live: 'no', agentOnly: 'all' },
  pc_clipboard_read: { family: 'clipboard', chat: 'no', live: 'no', agentOnly: 'all' },
  pc_clipboard_write: { family: 'clipboard', chat: 'no', live: 'no', agentOnly: 'all' },
  pc_browser_tabs: { family: 'read', chat: 'no', live: 'no', agentOnly: 'all' },
  pc_browser_snapshot: { family: 'read', chat: 'no', live: 'no', agentOnly: 'all' },
  pc_browser_act: { family: 'input', chat: 'no', live: 'no', agentOnly: 'all' },
  codex_prompt: { family: 'code', chat: 'no', live: 'no', agentOnly: 'all' },
  // Chat: opening a website in the internal browser. A shared tab's page is left to PI there.
  browser_do: { family: 'navigate', chat: 'whole', live: 'yes', agentOnly: 'with other work, and multi-step work on a page' },
  browser_do_shared: { family: 'input', chat: 'no', live: 'no', agentOnly: 'all' },
} as const satisfies Record<string, PcActionRoute>;

/** The tool that sends each command the PC host understands. */
export const pcCommandTools = {
  open_app: 'pc_open',
  open_folder: 'pc_open',
  open_file: 'pc_open',
  focus_window: 'pc_open',
  open_url: 'pc_open',
  close_app: 'pc_close',
  media: 'pc_media',
  active_window: 'pc_active_window',
  previous_window: 'pc_act',
  uia_snapshot: 'pc_act',
  uia_act: 'pc_act',
  window_capture: 'pc_act',
  window_text: 'pc_act',
  click_point: 'pc_act',
  scroll_point: 'pc_act',
  browser_tabs: 'pc_browser_tabs',
  browser_snapshot: 'pc_browser_snapshot',
  browser_act: 'pc_browser_act',
  clipboard_read: 'pc_clipboard_read',
  clipboard_write: 'pc_clipboard_write',
} as const satisfies Record<PcCommand['name'], keyof typeof pcToolRoutes>;

export const chatDirectPcTools: ReadonlySet<string> = new Set(
  Object.entries(pcToolRoutes).flatMap(([tool, route]) => route.chat === 'whole' ? [tool] : []),
);
