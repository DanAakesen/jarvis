import { readFileSync } from 'node:fs';
import type { PresenceMode } from './away-mode.js';

export const builtInModeInstructions = JSON.parse(readFileSync(
  new URL('../../../../agents/jarvis/presence-instructions.json', import.meta.url), 'utf8',
)) as Record<PresenceMode, string>;
