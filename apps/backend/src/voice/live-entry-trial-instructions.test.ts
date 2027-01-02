import { describe, expect, it, vi } from 'vitest';
import { createLiveTrialModule, LIVE_LANGUAGE_CONTINUITY_INSTRUCTION } from './live-entry-trial.js';
import { buildRealtimeInstructions } from './realtime-protocol.js';
import type { WindowsTurnOrigin } from '../core/windows-origin.js';

type SessionConfig = (grant: unknown, call: { windows: boolean; origin?: WindowsTurnOrigin }) => Promise<Record<string, unknown>>;

const host = vi.hoisted(() => ({ sessionConfig: undefined as unknown }));
vi.mock('./live-entry.js', async importOriginal => ({
  ...await importOriginal<typeof import('./live-entry.js')>(),
  createLiveEntryModule: (options: { sessionConfig: unknown }) => {
    host.sessionConfig = options.sessionConfig;
    return { registerRoutes: async () => undefined };
  },
}));

const sessionFor = async (saved: string, windows: boolean, pcApps: boolean) => {
  const app = {
    piAgent: {},
    log: { info: vi.fn(), warn: vi.fn() },
    settingsStore: { read: async () => ({ 'voice.shared_view_instruction': JSON.stringify(saved) }), write: async () => undefined },
    workspaceCommands: { desktopPc: { opensAppsFor: () => pcApps } },
    liveVoiceAvailability: {},
  };
  await createLiveTrialModule({ trial: { deployment: 'live', backendDeployment: 'backend' }, ports: {} as never })
    .registerRoutes(app as never, {} as never);
  return (host.sessionConfig as SessionConfig)({}, { windows, ...(windows ? { origin: {} as WindowsTurnOrigin } : {}) });
};

describe('Live language continuity instruction', () => {
  // The iPhone camera call has no Windows origin; camera and screen start later in the same call, so the rule is there from the start.
  it.each([
    ['iPhone', false, false],
    ['Windows', true, false],
    ['Windows with PC apps', true, true],
  ])('is sent once to the Live and backend models on %s, ahead of a saved or blank shared-view text', async (_surface, windows, pcApps) => {
    const base = buildRealtimeInstructions({ language: 'en', windowsControlAvailable: windows, pcAppsAvailable: pcApps });
    for (const [saved, expected] of [
      ['Only describe what changes.', `${base}\n\n${LIVE_LANGUAGE_CONTINUITY_INSTRUCTION}\n\nOnly describe what changes.`],
      ['  ', `${base}\n\n${LIVE_LANGUAGE_CONTINUITY_INSTRUCTION}`],
    ] as const) {
      const session = await sessionFor(saved, windows, pcApps);
      expect(session.instructions).toBe(expected);
      expect((session.delegation as { responses: { instructions: string } }).responses.instructions).toBe(expected);
    }
  });
});
