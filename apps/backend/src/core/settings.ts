import type { FastifyInstance } from 'fastify';
import { legacyWatches, prioritizedWatches, storedWatches } from '../proactive/source-priority.js';
import { defaultTiboResetWatch, normalizePrioritizedXWatches, normalizeXWatches, type XWatch, type XWatchlist } from '@jarvis/contracts';
import { canMatchXInterest } from '../proactive/x-watch-interest.js';
import { JARVIS_REPOSITORY, projectContext } from '../factory/project-context.js';
import { changesFactoryLabelColours } from '../factory/label-colours.js';
import { capabilityInstructions, CAPABILITY_INSTRUCTIONS_MAX_CODE_POINTS } from './capability-instructions.js';
import { capabilityIndex } from './capability-index.js';
import {
  appearanceBuiltInThemeAccents, appearanceBuiltInThemeIds, appearanceClearableKeys, appearanceDefaults, appearanceFieldRegistry, appearanceFieldSchemas, appearanceOrbPresets,
  calendarSettingsSchema, homeLocationSettingsSchema, isAppearanceFieldValue, isBackdropSelection, isCodexReasoningEffort, isModelCatalogue, isPiBackgroundSettings, isPiSettings, isPiSettingsUpdate, isValidAppearanceThemeId, modelRoles, reasoningEfforts, researchDepths, researchSettingsBounds,
  memorySettingsBounds, memorySettingsSchema,
  timeoutSettingsBounds, timeoutSettingsSchema,
} from '@jarvis/contracts';
import type {
  AppearancePreferences, CalendarSettings, HomeLocationSettings, MemorySettings, ModelCatalogue, ModelRole, ReasoningEffort, TimeoutSettings,
} from '@jarvis/contracts';
import { PiSettingsError } from '../pi/settings.js';
import { readBrainRoute } from '../pi/brain/route.js';
import { planWorkMirrorDefaultsWithoutBackfill, validWorkMirrorEmail, WORK_MIRROR_EMAIL_KEY, WORK_MIRROR_PRIVATE_KEY } from '../google/calendar-mirror.js';
import {
  defaultRoleModels, fallbackModelCatalogue, isCompatibleVoiceDeployment, isDecisionDeployment, isRoleModelSupported,
  isTranscriptionDeployment, modelsForRole, readCatalogueWithCodex, realtimeVoiceModels, reasoningForModel,
  taskOnlyModelsForAgent, transcriptionModels,
} from './model-catalog.js';
import {
  decisionProviders, defaultDecisionProvider, jevDecisionModel, microsoftDecisionDeployment,
  microsoftDecisionModel, microsoftDecisionVersion, type DecisionProviderId,
} from './decision-provider.js';
import { identityCompositionRevision, identityContract } from './identity-composition.js';
import { defaultHomeBriefingInstruction, homeBriefingFixed, homeBriefingFixedFor, homeBriefingInstructionLimit } from '../home/instructions.js';
import { backdropPictureProblem, backdropPictureRemoved, pruneAfterBackdropSave, registerAppearanceBackdropRoutes } from './appearance-backdrop.js';

export interface RoleModelSettings<T extends string = ReasoningEffort> {
  model: string;
  reasoningEffort: T;
}

export type RoleSettingsMap = {
  [Role in ModelRole]: Role extends 'codex' ? RoleModelSettings<string> : RoleModelSettings<ReasoningEffort>;
};

export interface RuntimeModelAssignments {
  readonly voice?: string;
  readonly transcription?: string;
  readonly decision?: string;
  readonly decisionProviderConfigured?: boolean;
}

export interface DecisionProviderModelsMetadata {
  readonly jev: {
    readonly model: string;
  };
  readonly microsoft: {
    readonly model: string;
    readonly deployment: string;
    readonly version: string;
    readonly available: boolean;
  };
}

export interface RuntimeRoleAssignmentInfo {
  readonly configuredDeployment: string | null;
  readonly activeDeployment: string | null;
  readonly deployed: boolean;
  readonly compatibleDeployments: readonly string[];
  readonly readOnly: true;
}

export interface RuntimeRoleAssignmentsMetadata {
  readonly voice: RuntimeRoleAssignmentInfo;
  readonly transcription: RuntimeRoleAssignmentInfo;
}


export interface Settings {
  xWatchlist: XWatchlist;
  identity: {
    description: string;
  };
  aboutMe: { text: string; interview: boolean };
  presentation: {
    showWork: boolean;
  };
  /** The calendar Daily brief at /home/brief. The Home briefing that PI writes is `homeBriefing`. */
  homeBrief: {
    instruction: string;
    maxVisibleLines: number;
  };
  /** The Home briefing, the Lock Screen and the widgets. An unsaved value reads as the default; a saved one, even empty, replaces it. */
  homeBriefing: {
    instruction: string;
  };
  decisions: {
    /** Which service scores decisions: Jev (Typesafe) or Microsoft-Decision-1.1 (Foundry). */
    provider: DecisionProviderId;
  };
  appearance: AppearancePreferences;
  jarvis: {
    model: string;
    reasoning: string;
  };
  personality: {
    responseStyle: 'concise' | 'balanced' | 'detailed';
    modeInstructions: Record<'present' | 'away' | 'on_the_move', string>;
  };
  voice: {
    minimizeWindowsOnVoiceStart: boolean;
    /** What Live is told about the camera or screen Dan shares: when to notice and react, and when to register a request. Dan edits it; blank removes it. */
    sharedViewInstruction: string;
  };
  timeouts: TimeoutSettings;
  memory: MemorySettings;
  calendar: CalendarSettings;
  location: HomeLocationSettings;
  codex: {
    model: string;
    reasoning: string;
  };
  copilot: {
    model: string;
  };
  roles: RoleSettingsMap;
  global: {
    maxParallelTasks: number;
    maxCheckAttempts: number;
    screenShareDailyFrameCap: number;
    visionDailyBudgetUsd: number;
    conversationSummaryDailyLimit: number;
    /** Posts the X stream may receive per UTC day; X bills each one. Zero keeps the stream closed. */
    xDailyPostCap: number;
  };
  newProjects: {
    owner: string;
    visibility: 'private' | 'public';
    templatesRepository: string;
    defaultAgent: 'codex' | 'copilot';
    policy: 'deliver_pr' | 'complete_without_deployment';
    maxParallelTasks: number;
    defaultBranch: string;
  };
}

export type SettingsPatch = {
  [Area in keyof Settings]?: Area extends 'personality'
    ? Omit<Partial<Settings[Area]>, 'modeInstructions'> & {
      modeInstructions?: Partial<Settings['personality']['modeInstructions']>;
    }
    : Area extends 'roles'
      ? Partial<{ [Role in ModelRole]: Partial<RoleSettingsMap[Role]> }>
    : Area extends 'appearance'
      ? { [Key in keyof Settings['appearance']]?: Key extends ClearableAppearanceKey
        ? Settings['appearance'][Key] | null
        : Settings['appearance'][Key] }
    : Partial<Settings[Area]>;
};

// A null patch value removes the override so the theme's own colour applies.
const clearableAppearanceKeys = appearanceClearableKeys;
type ClearableAppearanceKey = typeof clearableAppearanceKeys[number];

export type LegacyAppearance = Pick<Settings['appearance'], 'app-icon' | 'opening-screen' | 'background-motion'>;
export interface SettingsStore {
  read(area?: 'appearance'): Promise<Record<string, unknown>>;
  /** `internalWrites` commit in the same transaction as the settings, so a crash cannot leave one without the other. */
  write(settings: SettingsPatch, initializeAppearance?: LegacyAppearance, expectedXWatches?: XWatch[], profileChange?: ProfileChange, internalWrites?: readonly InternalSettingWrite[]): Promise<void>;
  readInternal?(key: string): Promise<string | undefined>;
  writeInternal?(key: string, value: string): Promise<void>;
  /**
   * Transactional compare-and-set on the stored raw value; `expected` undefined means the key must be absent. Every guard
   * must also still match. Any guarded replacements commit in the same transaction.
   */
  compareAndWriteInternal?(key: string, expected: string | undefined, value: string,
    guards?: readonly InternalSettingGuard[]): Promise<InternalCompareResult>;
  readProfileHistory?(): Promise<ProfileHistoryEntry[]>;
  readXUsage?(month: string): Promise<{ id: string; postReads: number; estimatedUsd: number }[]>;
}

export interface ProfileChange { readonly changedBy: 'owner' | 'pi_turn' | 'reflection'; readonly sourceMessageId?: string | null; readonly sourceMessageIds?: readonly string[]; readonly expectedText?: string }
export interface ProfileHistoryEntry { readonly field: 'soul' | 'about_me'; readonly revision: number; readonly content: string; readonly changedBy: string; readonly sourceMessageId: string | null; readonly sourceMessageIds: readonly string[]; readonly changedAt: string }

export class XWatchlistConflict extends Error {}

/** Another stored value a compare-and-set also requires; `expected` undefined means the key must be absent. */
export interface InternalSettingGuard {
  readonly key: string;
  readonly expected: string | undefined;
  /** Omit for a read-only guard. */
  readonly replaceWith?: string;
}
export type InternalCompareResult = { readonly ok: true } | { readonly ok: false; readonly current: string | undefined };
/** With `expected` set (null: key must be absent) the write commits only if the stored raw value still matches. */
export interface InternalSettingWrite { readonly key: string; readonly value: string; readonly expected?: string | null }
export class InternalSettingConflict extends Error {
  constructor(readonly key: string) { super('An internal setting changed concurrently.'); }
}

export function publishSettingsChanged(app: Pick<FastifyInstance, 'nowEventHub'>): void {
  app.nowEventHub.publish({ type: 'settings_changed' });
}

export type XDailyPostCapWrite =
  | { readonly ok: true; readonly changed: boolean }
  | { readonly ok: false; readonly current: number };

/**
 * Saves the shared X post cap only while it still equals `expected` (an absent or unreadable row counts as the
 * default). The stored raw value is compared inside the store transaction, so a competing save cannot be
 * overwritten. A writer that stored the same logical value in the meantime is not a conflict. Nothing is written
 * when the value is unchanged, and the caller publishes `settings_changed` only when `changed` is true.
 */
export async function compareAndWriteXDailyPostCap(
  store: SettingsStore,
  expected: number,
  cap: number,
): Promise<XDailyPostCapWrite> {
  const key = settingKeys.global.xDailyPostCap;
  for (let attempt = 0; ; attempt += 1) {
    const raw = (await store.read())[key];
    const current = mergeSettings(parseStoredValues({ [key]: raw })).global.xDailyPostCap;
    if (current !== expected) return { ok: false, current };
    if (cap === current) return { ok: true, changed: false };
    try {
      await store.write({}, undefined, undefined, undefined, [{
        key, value: JSON.stringify(cap), expected: raw === undefined ? null : String(raw),
      }]);
      return { ok: true, changed: true };
    } catch (error) {
      if (!(error instanceof InternalSettingConflict) || attempt >= 4) throw error;
    }
  }
}

export const builtInModeInstructions: Readonly<Record<'present' | 'away' | 'on_the_move', string>> = Object.freeze({
  present: 'I give normal, richer answers and may point Dan to windows and reports. I summarise queued work on return. I fetch needed content with my tools; I may offer manual sharing, never insist.',
  away: 'I carry out Dan\'s requests with my tools without another approval, including while he is away. I queue only work that genuinely requires his screen and explain what is needed.',
  on_the_move: 'I am voice-first while Dan is driving or walking: one very short sentence unless clarity needs more. I never ask him to paste, type, copy, open or read anything, or look at a screen. I fetch issues, notes, files and calendar with my tools and tell him the result. I offer to save details to a note or the board for later, never claim I saved them without tool success. I act on Dan\'s requests without asking for another approval, using conversation context. I defer long output: "I\'ll put the details in your notes/board, say \'read it\' if you want it now."',
});

export const defaultSettings: Settings = {
  xWatchlist: { watches: [{ ...defaultTiboResetWatch }] },
  identity: { description: '' },
  aboutMe: { text: '', interview: true },
  presentation: { showWork: true },
  homeBrief: {
    instruction: 'Give a concise, useful brief of my day. Prioritise time-sensitive commitments and helpful connections in the available data. Be specific and honest about missing or stale sources.',
    maxVisibleLines: 3,
  },
  homeBriefing: { instruction: defaultHomeBriefingInstruction },
  decisions: { provider: defaultDecisionProvider },
  appearance: { theme: appearanceDefaults.theme },
  jarvis: { model: defaultRoleModels.chat, reasoning: 'none' },
  personality: {
    responseStyle: 'concise',
    modeInstructions: { ...builtInModeInstructions },
  },
  voice: {
    minimizeWindowsOnVoiceStart: false,
    sharedViewInstruction: 'While Dan shares his camera or screen, use your judgment to notice and respond to what matters, even when he hasn\'t asked you to watch for anything. When Dan asks you to watch for something and react, register the request once. Report relevant observations from the shared camera or screen as they occur, without waiting for another spoken instruction.',
  },
  timeouts: {
    toolTimeoutSeconds: 30,
    longToolTimeoutSeconds: 320,
    backendHttpTimeoutSeconds: 10,
  },
  memory: {
    similarityThreshold: 0.35,
    searchTopK: 5,
    graphTextSimilarityThreshold: 0.12,
    automaticCapture: true,
    captureHealthAndFinance: false,
  },
  calendar: { workMirrorEmail: '', workMirrorPrivate: true, eventAlerts: false },
  location: { city: '', latitude: null, longitude: null, observedAt: null, permission: 'unknown' },
  codex: { model: defaultRoleModels.codex, reasoning: 'default' },
  copilot: { model: defaultRoleModels.copilot },
  roles: Object.fromEntries(modelRoles.map((role) => [role, {
    model: defaultRoleModels[role],
    reasoningEffort: role === 'codex' ? 'default' : 'none',
  }])) as RoleSettingsMap,
  global: {
    maxParallelTasks: 1,
    maxCheckAttempts: 3,
    screenShareDailyFrameCap: 300,
    visionDailyBudgetUsd: 1,
    conversationSummaryDailyLimit: 24,
    xDailyPostCap: 100,
  },
  newProjects: {
    owner: 'DanAakesen',
    visibility: 'private',
    templatesRepository: 'DanAakesen/templates',
    defaultAgent: 'copilot',
    policy: 'deliver_pr',
    maxParallelTasks: 1,
    defaultBranch: 'main',
  },
};

export const settingsOptions = {
  decisionProviders,
  themes: appearanceFieldSchemas.theme.enum!,
  backgrounds: appearanceFieldSchemas.background.enum!,
  themeMotions: appearanceFieldSchemas.motion.enum!,
  themeDensities: appearanceFieldSchemas.density.enum!,
  reasoningEfforts,
  personalityResponseStyles: ['concise', 'balanced', 'detailed'],
  timeoutSettings: timeoutSettingsBounds,
  memorySettings: memorySettingsBounds,
  projectVisibilities: ['private', 'public'],
  projectAgents: ['codex', 'copilot'],
  projectPolicies: ['deliver_pr', 'complete_without_deployment'],
  /** Read-only: the fixed Home rules that stay beside the editable Home briefing instruction. */
  homeBriefingFixed,
} as const;

export const xWatchlistStoreKey = 'x_watchlist.watches';

const settingKeys = {
  xWatchlist: { watches: xWatchlistStoreKey },
  identity: { description: 'identity.description' },
  aboutMe: { text: 'profile.about_me', interview: 'profile.interview' },
  presentation: { showWork: 'presentation.show_work' },
  homeBrief: { instruction: 'homeBrief.instruction', maxVisibleLines: 'homeBrief.maxVisibleLines' },
  homeBriefing: { instruction: 'homeBriefing.instruction' },
  decisions: { provider: 'decisions.provider' },
  appearance: Object.fromEntries(Object.keys(appearanceFieldRegistry).map(key =>
    [key, `appearance.${key}`])) as Record<keyof AppearancePreferences, string>,
  jarvis: { model: 'jarvis.model', reasoning: 'jarvis.reasoning_effort' },
  personality: {
    responseStyle: 'personality.response_style',
    modeInstructions: {
      present: 'personality.modeInstructions.present',
      away: 'personality.modeInstructions.away',
      on_the_move: 'personality.modeInstructions.on_the_move',
    },
  },
  voice: {
    minimizeWindowsOnVoiceStart: 'voice.minimize_windows_on_voice_start',
    sharedViewInstruction: 'voice.shared_view_instruction',
  },
  timeouts: {
    toolTimeoutSeconds: 'timeouts.tool_timeout_seconds',
    longToolTimeoutSeconds: 'timeouts.long_tool_timeout_seconds',
    backendHttpTimeoutSeconds: 'timeouts.backend_http_timeout_seconds',
  },
  memory: {
    similarityThreshold: 'memory.similarity_threshold',
    searchTopK: 'memory.search_top_k',
    graphTextSimilarityThreshold: 'memory.graph_text_similarity_threshold',
    automaticCapture: 'memory.automatic_capture',
    captureHealthAndFinance: 'memory.capture_health_and_finance',
  },
  calendar: {
    workMirrorEmail: WORK_MIRROR_EMAIL_KEY,
    workMirrorPrivate: WORK_MIRROR_PRIVATE_KEY,
    eventAlerts: 'calendar.event_alerts',
  },
  location: {
    city: 'location.home_city',
    latitude: 'location.latitude',
    longitude: 'location.longitude',
    observedAt: 'location.observed_at',
    permission: 'location.permission',
  },
  codex: { model: 'codex.model', reasoning: 'codex.reasoning_effort' },
  copilot: { model: 'copilot.model' },
  global: {
    maxParallelTasks: 'global.max_parallel_tasks',
    maxCheckAttempts: 'global.max_check_attempts',
    screenShareDailyFrameCap: 'global.screen_share_daily_frame_cap',
    visionDailyBudgetUsd: 'global.vision_daily_budget_usd',
    conversationSummaryDailyLimit: 'global.conversation_summary_daily_limit',
    xDailyPostCap: 'global.x_daily_post_cap',
  },
  newProjects: {
    owner: 'new_projects.owner',
    visibility: 'new_projects.visibility',
    templatesRepository: 'new_projects.templates_repository',
    defaultAgent: 'new_projects.default_agent',
    policy: 'new_projects.policy',
    maxParallelTasks: 'new_projects.max_parallel_tasks',
    defaultBranch: 'new_projects.default_branch',
  },
  roles: Object.fromEntries(modelRoles.map((role) => [role, {
    model: `roles.${role}.model`,
    reasoningEffort: `roles.${role}.reasoning_effort`,
  }])) as Record<ModelRole, { model: string; reasoningEffort: string }>,
} as const;

export const appearanceStoreKeys = Object.freeze(Object.values(settingKeys.appearance));
export const settingsStoreKeys = Object.freeze(
  Object.values(settingKeys).flatMap((area) =>
    Object.values(area).flatMap((key) => typeof key === 'string' ? [key] : Object.values(key))),
);

function isOption(value: unknown, options: readonly string[]): value is string {
  return typeof value === 'string' && options.includes(value);
}

function validInstruction(value: unknown, limit = 2_000): value is string {
  return typeof value === 'string' && value.length <= limit &&
    ![...value].some((character) => {
      const code = character.charCodeAt(0);
      return code < 0x20 && character !== '\n' && character !== '\r' && character !== '\t';
    });
}

function validProfileText(value: unknown): value is string {
  return typeof value === 'string' && [...value].length <= 3_000 &&
    ![...value].some((character) => {
      const code = character.charCodeAt(0);
      return code < 0x20 && character !== '\n' && character !== '\r' && character !== '\t';
    });
}

function validSetting(
  area: keyof Settings,
  key: string,
  value: unknown,
  catalogue: ModelCatalogue = fallbackModelCatalogue(),
): boolean {
  if (area === 'identity') return key === 'description' && validProfileText(value);
  if (area === 'aboutMe') return key === 'text' ? validProfileText(value) : key === 'interview' && typeof value === 'boolean';
  if (area === 'xWatchlist') return key === 'watches' && storedWatches(value) !== null;
  if (area === 'homeBrief') {
    if (key === 'instruction') return validInstruction(value);
    if (key === 'maxVisibleLines') return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 6;
  }
  if (area === 'homeBriefing') return key === 'instruction' && validInstruction(value, homeBriefingInstructionLimit);
  if (area === 'presentation') return key === 'showWork' && typeof value === 'boolean';
  if (area === 'decisions') return key === 'provider' && isOption(value, settingsOptions.decisionProviders);
  if (area === 'appearance') return isAppearanceFieldValue(key, value);
  if (area === 'jarvis') {
    if (key === 'model') return typeof value === 'string' && modelsForRole(catalogue, 'chat').includes(value);
    if (key === 'reasoning') return isOption(value, settingsOptions.reasoningEfforts);
  }
  if (area === 'personality') {
    if (key === 'responseStyle') return isOption(value, settingsOptions.personalityResponseStyles);
    if (key === 'modeInstructions') {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
      const instructions = value as Record<string, unknown>;
      return Object.keys(instructions).length > 0 &&
        Object.entries(instructions).every(([mode, instruction]) =>
          ['present', 'away', 'on_the_move'].includes(mode) && validInstruction(instruction));
    }
  }
  if (area === 'voice') {
    if (key === 'minimizeWindowsOnVoiceStart') return typeof value === 'boolean';
    if (key === 'sharedViewInstruction') return validInstruction(value);
  }
  if (area === 'timeouts') {
    if (!Object.hasOwn(timeoutSettingsBounds, key)) return false;
    const bounds = timeoutSettingsBounds[key as keyof TimeoutSettings];
    return typeof value === 'number' && Number.isSafeInteger(value) &&
      value >= bounds.minimum && value <= bounds.maximum;
  }
  if (area === 'memory') {
    if (key === 'similarityThreshold' || key === 'graphTextSimilarityThreshold') {
      const bounds = memorySettingsBounds[key];
      return typeof value === 'number' && Number.isFinite(value) &&
        value >= bounds.minimum && value <= bounds.maximum;
    }
    if (key === 'searchTopK') {
      return typeof value === 'number' && Number.isSafeInteger(value) &&
        value >= memorySettingsBounds.searchTopK.minimum &&
        value <= memorySettingsBounds.searchTopK.maximum;
    }
    if (key === 'automaticCapture' || key === 'captureHealthAndFinance') return typeof value === 'boolean';
  }
  if (area === 'calendar') {
    if (key === 'workMirrorEmail') return validWorkMirrorEmail(value);
    if (key === 'workMirrorPrivate' || key === 'eventAlerts') return typeof value === 'boolean';
  }
  if (area === 'location') {
    if (key === 'city') {
      return typeof value === 'string' && value.length <= 100 && value.trim() === value &&
        ![...value].some((character) => character.charCodeAt(0) < 0x20);
    }
    if (key === 'latitude') {
      return value === null || (typeof value === 'number' && Number.isFinite(value) && value >= -90 && value <= 90);
    }
    if (key === 'longitude') {
      return value === null || (typeof value === 'number' && Number.isFinite(value) && value >= -180 && value <= 180);
    }
    if (key === 'observedAt') {
      return value === null || typeof value === 'string' && value.length <= 40 &&
        Number.isFinite(Date.parse(value));
    }
    if (key === 'permission') {
      return isOption(value, ['unknown', 'not_determined', 'granted', 'denied', 'restricted']);
    }
  }
  if (area === 'codex') {
    if (key === 'model') return typeof value === 'string' && modelsForRole(catalogue, 'codex').includes(value);
    if (key === 'reasoning') return value === 'default' || isCodexReasoningEffort(value);
  }
  if (area === 'copilot' && key === 'model') {
    return typeof value === 'string' && modelsForRole(catalogue, 'copilot').includes(value);
  }
  if (area === 'global' && key === 'maxParallelTasks') {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 100;
  }
  if (area === 'global' && key === 'maxCheckAttempts') {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 10;
  }
  if (area === 'global' && key === 'screenShareDailyFrameCap') {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 300;
  }
  if (area === 'global' && key === 'visionDailyBudgetUsd') {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
  }
  if (area === 'global' && key === 'conversationSummaryDailyLimit') {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 48;
  }
  if (area === 'global' && key === 'xDailyPostCap') {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 1000;
  }
  if (area === 'newProjects') {
    if (key === 'owner') {
      return typeof value === 'string' && /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(value);
    }
    if (key === 'visibility') return isOption(value, settingsOptions.projectVisibilities);
    if (key === 'templatesRepository') {
      return typeof value === 'string' &&
        /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9._-]{1,100}$/.test(value);
    }
    if (key === 'defaultAgent') return isOption(value, settingsOptions.projectAgents);
    if (key === 'policy') return isOption(value, settingsOptions.projectPolicies);
    if (key === 'maxParallelTasks') {
      return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 100;
    }
    if (key === 'defaultBranch') {
      return typeof value === 'string' && value.length > 0 && value.length <= 255 &&
        [...value].every((character) => character.charCodeAt(0) > 0x20) &&
        !/[~^:?*\\[\]]/.test(value) && !value.includes('..') && !value.includes('@{') &&
        value !== '@' && !value.startsWith('-') && !value.startsWith('/') && !value.endsWith('/') &&
        !value.includes('//') && !value.endsWith('.') &&
        !value.split('/').some((part) => part.startsWith('.') || part.endsWith('.lock'));
    }
  }
  return false;
}

const selectSchema = (values: readonly string[]) => ({ type: 'string', enum: [...values] });
const boundedModelSchema = { type: 'string', minLength: 1, maxLength: 128 };
const codexReasoningEffortSchema = {
  type: 'string',
  minLength: 1,
  maxLength: 32,
  pattern: '^(?:default|[a-z][a-z0-9_-]{0,31})$',
};
const rolesSchema = {
  type: 'object', minProperties: 1, additionalProperties: false,
  properties: Object.fromEntries(modelRoles.map((role) => [role, {
    type: 'object', minProperties: 1, additionalProperties: false,
    properties: {
      model: boundedModelSchema,
      reasoningEffort: role === 'codex' ? codexReasoningEffortSchema : selectSchema(reasoningEfforts),
    },
  }])),
};
const legacyAppearanceFields = {
  'app-icon': appearanceFieldSchemas['app-icon'],
  'opening-screen': appearanceFieldSchemas['opening-screen'],
  'background-motion': appearanceFieldSchemas['background-motion'],
} as const;
const settingsPatchSchema = {
  type: 'object',
  anyOf: [{ required: ['settings'] }, { required: ['initializeAppearance'] }],
  additionalProperties: true,
  properties: {
    initializeAppearance: { type: 'object', minProperties: 1, additionalProperties: false, properties: legacyAppearanceFields },
    expectedXWatches: { type: 'array', maxItems: 50 },
    settings: {
      type: 'object',
      minProperties: 1,
      additionalProperties: true,
      properties: {
        xWatchlist: {
          type: 'object', minProperties: 1, additionalProperties: false,
          properties: { watches: { type: 'array', maxItems: 50 } },
        },
        identity: {
          type: 'object', minProperties: 1, additionalProperties: true,
          properties: { description: { type: 'string', maxLength: 3_000 } },
        },
        aboutMe: {
          type: 'object', minProperties: 1, additionalProperties: true,
          properties: { text: { type: 'string', maxLength: 3_000 }, interview: { type: 'boolean' } },
        },
        homeBrief: {
          type: 'object', minProperties: 1, additionalProperties: true,
          properties: {
            instruction: { type: 'string', maxLength: 2_000 },
            maxVisibleLines: { type: 'integer', minimum: 1, maximum: 6 },
          },
        },
        homeBriefing: {
          type: 'object', minProperties: 1, additionalProperties: true,
          properties: { instruction: { type: 'string', maxLength: homeBriefingInstructionLimit } },
        },
        presentation: {
          type: 'object', minProperties: 1, additionalProperties: true,
          properties: { showWork: { type: 'boolean' } },
        },
        decisions: {
          type: 'object', minProperties: 1, additionalProperties: true,
          properties: { provider: selectSchema(settingsOptions.decisionProviders) },
        },
        appearance: {
          type: 'object', minProperties: 1, additionalProperties: true,
          properties: appearanceFieldSchemas,
        },
        jarvis: {
          type: 'object', minProperties: 1, additionalProperties: true,
          properties: {
            model: boundedModelSchema,
            reasoning: selectSchema(settingsOptions.reasoningEfforts),
          },
        },
        personality: {
          type: 'object', minProperties: 1, additionalProperties: true,
          properties: {
            responseStyle: selectSchema(settingsOptions.personalityResponseStyles),
            modeInstructions: {
              type: 'object',
              minProperties: 1,
              additionalProperties: false,
              properties: {
                present: { type: 'string', maxLength: 2_000 },
                away: { type: 'string', maxLength: 2_000 },
                on_the_move: { type: 'string', maxLength: 2_000 },
              },
            },
          },
        },
        voice: {
          type: 'object', minProperties: 1, additionalProperties: true,
          properties: {
            minimizeWindowsOnVoiceStart: { type: 'boolean' },
            sharedViewInstruction: { type: 'string', maxLength: 2_000 },
          },
        },
        timeouts: {
          type: 'object', minProperties: 1, additionalProperties: true,
          properties: timeoutSettingsSchema.properties,
        },
        memory: memorySettingsSchema,
        calendar: calendarSettingsSchema,
        location: homeLocationSettingsSchema,
        codex: {
          type: 'object', minProperties: 1, additionalProperties: true,
          properties: {
            model: boundedModelSchema,
            reasoning: codexReasoningEffortSchema,
          },
        },
        copilot: {
          type: 'object', minProperties: 1, additionalProperties: true,
          properties: { model: boundedModelSchema },
        },
        // Accept the obsolete client key without advertising it in the fields PI reads.
        roles: { ...rolesSchema, patternProperties: { '^research$': true } },
        global: {
          type: 'object', minProperties: 1, additionalProperties: true,
          properties: {
            maxParallelTasks: { type: 'integer', minimum: 1, maximum: 100 },
            maxCheckAttempts: { type: 'integer', minimum: 0, maximum: 10 },
            screenShareDailyFrameCap: { type: 'integer', minimum: 1, maximum: 300 },
            visionDailyBudgetUsd: { type: 'number', minimum: 0, maximum: 100 },
            conversationSummaryDailyLimit: { type: 'integer', minimum: 0, maximum: 48 },
            xDailyPostCap: { type: 'integer', minimum: 0, maximum: 1000 },
          },
        },
        newProjects: {
          type: 'object', minProperties: 1, additionalProperties: true,
          properties: {
            owner: { type: 'string', minLength: 1, maxLength: 39 },
            visibility: selectSchema(settingsOptions.projectVisibilities),
            templatesRepository: { type: 'string', minLength: 3, maxLength: 140 },
            defaultAgent: selectSchema(settingsOptions.projectAgents),
            policy: selectSchema(settingsOptions.projectPolicies),
            maxParallelTasks: { type: 'integer', minimum: 1, maximum: 100 },
            defaultBranch: { type: 'string', minLength: 1, maxLength: 255 },
          },
        },
      },
    },
  },
};

interface SettingField {
  path: string;
  type: string | readonly string[];
  description?: string;
  allowedValues?: readonly unknown[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  maxItems?: number;
  items?: unknown;
  nowConfirmation: boolean;
}

interface FieldSchema {
  type: string | readonly string[];
  enum?: readonly unknown[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  maxItems?: number;
  items?: unknown;
  properties?: Record<string, FieldSchema>;
}

const settingsFieldSchemas = settingsPatchSchema.properties.settings.properties as unknown as Record<string, FieldSchema>;

const modelFieldRoles: Record<string, ModelRole> = {
  'jarvis.model': 'chat',
  'jarvis.reasoning': 'chat',
  'codex.model': 'codex',
  'codex.reasoning': 'codex',
  'copilot.model': 'copilot',
};

const settingFieldDescriptions: Readonly<Record<string, string>> = {
  'homeBriefing.instruction': 'The owner\'s wording for the Home briefing on Home, the Lock Screen and widgets: voice, what to share and what to leave out. Not the calendar Daily brief (homeBrief.instruction). An empty value is kept as saved and nothing replaces it. Each Home path keeps its own fixed rules beside it. They are listed read-only in options.homeBriefingFixed (read with area homeBriefing), with what the code checks and a notice when a credential-like saved instruction is not sent.',
  'calendar.workMirrorEmail': 'Owner work email address for the work calendar mirror (empty string disables it). Invites this address to eligible personal primary-calendar events so the work calendar shows busy; never reads the work calendar or work mail. First save or change triggers a bounded backfill sending invitations for up to 100 upcoming eligible events per pass (also notifying any other guests on those events).',
  'calendar.workMirrorPrivate': 'When true (default), marks newly mirrored personal events private (visibility: "private") unless the event already has an explicit visibility.',
  'calendar.eventAlerts': 'When true, Jarvis sends an iPhone push notification shortly before upcoming calendar events (default false). Not email and unrelated to calendar.workMirrorEmail.',
};

export function settingsFieldsForCatalogue(catalogue: ModelCatalogue, current: Settings): SettingField[] {
  const fields: SettingField[] = [];
  const visit = (properties: Record<string, FieldSchema>, prefix = '') => {
    for (const [key, schema] of Object.entries(properties)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (schema.properties) {
        visit(schema.properties, path);
        continue;
      }
      const role = path.startsWith('roles.') ? path.split('.')[1] as ModelRole : modelFieldRoles[path];
      const modelField = key === 'model';
      const allowedValues = role
        ? modelField ? modelsForRole(catalogue, role)
          : [
            ...(role === 'codex' ? ['default'] : []),
            ...reasoningForModel(catalogue, role, current.roles[role].model),
          ]
        : schema.enum ?? (schema.type === 'boolean' ? [true, false] : undefined);
      const { type, minimum, maximum, minLength, maxLength, pattern, maxItems, items } = schema;
      const description = settingFieldDescriptions[path];
      fields.push({
        path, type, ...(description ? { description } : {}), ...(allowedValues ? { allowedValues } : {}),
        ...(minimum === undefined ? {} : { minimum }),
        ...(maximum === undefined ? {} : { maximum }),
        ...(minLength === undefined ? {} : { minLength }),
        ...(maxLength === undefined ? {} : { maxLength }),
        ...(pattern === undefined ? {} : { pattern }),
        ...(maxItems === undefined ? {} : { maxItems }),
        ...(items === undefined ? {} : { items }),
        nowConfirmation: Boolean(role) || path === 'global.visionDailyBudgetUsd',
      });
    }
  };
  visit(settingsFieldSchemas);
  return fields;
}

export function settingsPatchRefusal(value: unknown, catalogue: ModelCatalogue, current: Settings): string {
  const fields = settingsFieldsForCatalogue(catalogue, current);
  const hint = (path: string, field = fields.find((entry) => entry.path === path)) => {
    const allowed = field?.allowedValues
      ? `Valid values: ${field.allowedValues.map((entry) => JSON.stringify(entry)).join(', ')}.`
      : field ? `Use ${Array.isArray(field.type) ? field.type.join(' or ') : field.type}${
        field.minimum === undefined ? '' : ` from ${field.minimum} to ${field.maximum}`
      }${field.maxLength === undefined ? '' : ` with at most ${field.maxLength} characters`}${
        field.pattern ? ` matching ${field.pattern}` : ''
      }; read get_settings for the field constraints.`
        : 'Read get_settings for supported fields.';
    return `Invalid settings key ${path}. ${allowed}`.slice(0, 500);
  };
  const shapeError = (input: unknown, properties: Record<string, FieldSchema>, prefix: string): string | null => {
    if (!isObject(input) || Object.keys(input).length === 0) {
      return `Invalid settings key ${prefix || 'settings'}. Provide a non-empty object. Valid keys: ${Object.keys(properties).join(', ')}.`;
    }
    for (const [key, entry] of Object.entries(input)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (!Object.hasOwn(properties, key)) {
        // Never echo arbitrary input keys, which may themselves contain private text.
        return `Invalid settings key ${prefix ? `${prefix}.` : ''}[unsupported key]. Valid keys: ${Object.keys(properties).join(', ')}.`.slice(0, 500);
      }
      const schema = properties[key]!;
      if (schema.properties) {
        const error = shapeError(entry, schema.properties, path);
        if (error) return error;
      }
    }
    return null;
  };
  const shape = shapeError(value, settingsFieldSchemas, '');
  if (shape) return shape.slice(0, 500);
  const patch = value as SettingsPatch;
  for (const [area, entries] of Object.entries(patch)) {
    if (area === 'roles') continue;
    for (const [key, entry] of Object.entries(entries)) {
      if (area === 'appearance' && entry === null &&
          (clearableAppearanceKeys as readonly string[]).includes(key)) continue;
      if (!validSetting(area as keyof Settings, key, entry, catalogue)) {
        if (area === 'personality' && key === 'modeInstructions') {
          const mode = Object.keys(entry as Record<string, unknown>).find((mode) =>
            !validInstruction((entry as Record<string, unknown>)[mode]));
          if (mode) return hint(`personality.modeInstructions.${mode}`);
        }
        return hint(`${area}.${key}`);
      }
    }
  }
  if (patch.appearance && Object.hasOwn(patch.appearance, 'theme-id')) {
    const nextThemes = patch.appearance.themes ?? current.appearance.themes ?? [];
    if (!isValidAppearanceThemeId(patch.appearance['theme-id'], nextThemes)) {
      return `Invalid settings key appearance.theme-id. Use null, a built-in theme id (${appearanceBuiltInThemeIds.join(', ')}), or an id present in appearance.themes.`;
    }
  }
  const normalized = withRoleSettings(patch);
  for (const role of modelRoles) {
    const update = normalized.roles?.[role];
    if (!update) continue;
    const model = update.model ?? current.roles[role].model;
    const pathFor = (key: 'model' | 'reasoningEffort') =>
      patch.roles?.[role]?.[key] !== undefined ? `roles.${role}.${key}`
        : Object.entries(modelFieldRoles).find(([path, mapped]) =>
          mapped === role && (key === 'model' ? path.endsWith('Model') || path.endsWith('.model') : path.endsWith('.reasoning')))?.[0]
          ?? `roles.${role}.${key}`;
    if (!modelsForRole(catalogue, role).includes(model)) return hint(pathFor('model'));
    if (!isRolePatch(role, update, current.roles[role], catalogue)) {
      const path = pathFor('reasoningEffort');
      return hint(path, {
        path, type: 'string', nowConfirmation: true,
        allowedValues: [
          ...(role === 'codex' ? ['default'] : []),
          ...reasoningForModel(catalogue, role, model),
        ],
      });
    }
  }
  return 'Invalid settings. Read get_settings for supported fields and values.';
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRolePatch(
  role: ModelRole,
  value: unknown,
  current: RoleModelSettings<string>,
  catalogue: ModelCatalogue,
): value is Partial<RoleModelSettings<string>> {
  if (!isObject(value) || Object.keys(value).length === 0 ||
      Object.keys(value).some((key) => !['model', 'reasoningEffort'].includes(key))) return false;
  const model = value.model ?? current.model;
  const effort = value.reasoningEffort ?? current.reasoningEffort;
  return typeof model === 'string' && typeof effort === 'string' &&
    isRoleModelSupported(catalogue, role, model, effort);
}

function isSettingsPatch(
  value: unknown,
  catalogue: ModelCatalogue = fallbackModelCatalogue(),
  current: Settings = defaultSettings,
): value is SettingsPatch {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const areas = Object.keys(value);
  if (areas.length === 0) return false;
  for (const area of areas) {
    if (!Object.hasOwn(settingKeys, area)) return false;
    const values = (value as Record<string, unknown>)[area];
    if (typeof values !== 'object' || values === null || Array.isArray(values)) return false;
    const keys = Object.keys(values);
    if (keys.length === 0) return false;
    if (area === 'roles') {
      for (const role of keys) {
        if (!modelRoles.includes(role as ModelRole) ||
            !isRolePatch(
              role as ModelRole,
              (values as Record<string, unknown>)[role],
              current.roles[role as ModelRole],
              catalogue,
            )) return false;
      }
      continue;
    }
    for (const key of keys) {
      if (!Object.hasOwn(settingKeys[area as keyof Settings], key)) return false;
      const setting = (values as Record<string, unknown>)[key];
      if (area === 'appearance' && setting === null &&
          (clearableAppearanceKeys as readonly string[]).includes(key)) continue;
      if (!validSetting(area as keyof Settings, key, setting, catalogue)) return false;
    }
    if (area === 'appearance' && Object.hasOwn(values, 'theme-id')) {
      const appearance = values as Record<string, unknown>;
      const nextThemes = Array.isArray(appearance.themes) ? appearance.themes : (current.appearance.themes ?? []);
      if (!isValidAppearanceThemeId(appearance['theme-id'], nextThemes as AppearancePreferences['themes'])) return false;
    }
    if (area === 'appearance' && keys.some((key) => key.startsWith('backdrop'))) {
      // A chosen colour or picture always has its payload, so a device never reads a half-saved Backdrop.
      const merged: Record<string, unknown> = { ...current.appearance, ...(values as Record<string, unknown>) };
      for (const key of keys) {
        if ((values as Record<string, unknown>)[key] === null) delete merged[key];
      }
      if (!isBackdropSelection(merged)) return false;
    }
  }
  return true;
}

function mergeSettings(stored: Partial<Settings>, catalogue: ModelCatalogue = fallbackModelCatalogue()): Settings {
  const merged = structuredClone(defaultSettings);
  for (const area of Object.keys(settingKeys).filter((key) => key !== 'roles') as Exclude<keyof Settings, 'roles'>[]) {
    const values = stored[area];
    if (!values || typeof values !== 'object') continue;
    for (const key of Object.keys(settingKeys[area]) as (keyof Settings[typeof area])[]) {
      const value = (values as Record<string, unknown>)[key];
      if (validSetting(area, key, value, catalogue)) {
        if (area === 'personality' && key === 'modeInstructions') {
          for (const [mode, instruction] of Object.entries(value as Settings['personality']['modeInstructions'])) {
            if (instruction.trim()) merged.personality.modeInstructions[mode as keyof typeof builtInModeInstructions] = instruction;
          }
        } else {
          (merged[area] as Record<string, unknown>)[key] = value;
        }
      }
    }
  }
  for (const role of modelRoles) {
    if (role === 'codex') {
      const saved = stored.roles?.codex;
      const model = saved?.model ?? stored.codex?.model ?? merged.roles.codex.model;
      const rawEffort = saved?.reasoningEffort ?? stored.codex?.reasoning ?? 'default';
      const supported = reasoningForModel(catalogue, 'codex', model);
      let effort: string;
      if (rawEffort === 'default') {
        effort = 'default';
      } else if (supported.length > 0) {
        effort = supported.includes(rawEffort) ? rawEffort : 'default';
      } else if (rawEffort === 'none') {
        effort = 'default';
      } else if (isCodexReasoningEffort(rawEffort)) {
        effort = rawEffort;
      } else {
        effort = 'default';
      }
      merged.roles.codex = { model, reasoningEffort: effort };
      continue;
    }
    const legacy = role === 'chat'
      ? { model: stored.jarvis?.model, reasoningEffort: stored.jarvis?.reasoning }
      : role === 'voice'
        ? {}
        : role === 'copilot'
          ? { model: stored.copilot?.model }
          : {};
    const saved = stored.roles?.[role];
    const rawModel = saved?.model ?? legacy.model ?? merged.roles[role].model;
    const model = role === 'voice' &&
        !realtimeVoiceModels.includes(rawModel.toLowerCase() as typeof realtimeVoiceModels[number])
      ? defaultRoleModels.voice
      : rawModel;
    const effort = saved?.reasoningEffort ?? legacy.reasoningEffort ?? 'none';
    const supported = reasoningForModel(catalogue, role, model);
    const knownEfforts = supported.length ? supported : reasoningEfforts;
    merged.roles[role] = {
      model,
      reasoningEffort: (knownEfforts as readonly string[]).includes(effort) ? effort as ReasoningEffort : 'none',
    };
  }
  merged.jarvis = {
    model: merged.roles.chat.model,
    reasoning: merged.roles.chat.reasoningEffort,
  };
  merged.codex = {
    model: merged.roles.codex.model,
    reasoning: merged.roles.codex.reasoningEffort,
  };
  merged.copilot.model = merged.roles.copilot.model;
  return merged;
}

function parseStoredValues(
  values: Record<string, unknown>,
  catalogue: ModelCatalogue = fallbackModelCatalogue(),
): Partial<Settings> {
  const stored: Record<string, Record<string, unknown>> = {};
  const storedRoles: Partial<Record<ModelRole, Partial<RoleModelSettings<string>>>> = {};
  for (const area of Object.keys(settingKeys).filter((key) => key !== 'roles') as Exclude<keyof Settings, 'roles'>[]) {
    for (const [key, storeKey] of Object.entries(settingKeys[area])) {
      if (typeof storeKey === 'string') {
        const persisted = values[storeKey];
        if (persisted === undefined) continue;
        let value: unknown;
        try { value = JSON.parse(String(persisted)); } catch { continue; }
        const assignedModel = (area === 'jarvis' || area === 'codex' || area === 'copilot') && key === 'model' &&
          typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value);
        if (assignedModel || validSetting(area, key, value, catalogue)) (stored[area] ??= {})[key] = value;
      } else {
        const instructions: Record<string, string> = {};
        for (const [mode, nestedStoreKey] of Object.entries(storeKey as Record<string, string>)) {
          const persisted = values[nestedStoreKey];
          if (persisted === undefined) continue;
          let value: unknown;
          try { value = JSON.parse(String(persisted)); } catch { continue; }
          if (validInstruction(value)) instructions[mode] = value;
        }
        if (Object.keys(instructions).length > 0) {
          (stored[area] ??= {})[key] = instructions;
        }
      }
    }
  }
  for (const role of modelRoles) {
    const modelValue = values[`roles.${role}.model`];
    const effortValue = values[`roles.${role}.reasoning_effort`];
    let model: unknown;
    let effort: unknown;
    try { model = modelValue === undefined ? undefined : JSON.parse(String(modelValue)); } catch { /* Ignore invalid persisted values. */ }
    try { effort = effortValue === undefined ? undefined : JSON.parse(String(effortValue)); } catch { /* Ignore invalid persisted values. */ }
    // A temporarily missing deployment must keep its assigned role until the owner changes it.
    if (typeof model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(model)) {
      (storedRoles[role] ??= {}).model = model;
    }
    if (role === 'codex') {
      if (effort === 'default' || isCodexReasoningEffort(effort)) {
        (storedRoles.codex ??= {}).reasoningEffort = effort;
      }
    } else if (typeof effort === 'string' && (reasoningEfforts as readonly string[]).includes(effort)) {
      (storedRoles[role] ??= {}).reasoningEffort = effort as ReasoningEffort;
    }
  }
  if (Object.keys(storedRoles).length) stored.roles = storedRoles as Record<string, unknown>;
  return stored as Partial<Settings>;
}

function flattenedKey(area: keyof Settings, key: string, nestedKey?: string): string {
  if (area === 'roles') {
    if (!modelRoles.includes(key as ModelRole) || !nestedKey ||
        !['model', 'reasoningEffort'].includes(nestedKey)) throw new TypeError('Invalid settings key');
    return `roles.${key}.${nestedKey === 'reasoningEffort' ? 'reasoning_effort' : 'model'}`;
  }
  const mapping = settingKeys[area][key as keyof Settings[typeof area]];
  if (typeof mapping === 'string') return mapping;
  if (!nestedKey || !Object.hasOwn(mapping, nestedKey)) throw new TypeError('Invalid settings key');
  return mapping[nestedKey];
}

export async function readSettings(
  settingsStore: SettingsStore,
  catalogue: ModelCatalogue = fallbackModelCatalogue(),
): Promise<Settings> {
  return mergeSettings(parseStoredValues(await settingsStore.read(), catalogue), catalogue);
}

function flattenSettings(settings: SettingsPatch): { key: string; value: string }[] {
  const entries: { key: string; value: string }[] = [];
  for (const area of Object.keys(settings) as (keyof Settings)[]) {
    const values = settings[area];
    if (!values) continue;
    for (const key of Object.keys(values) as (keyof Settings[typeof area])[]) {
      const value = values[key];
      if (value === undefined) continue;
      if (area === 'personality' && key === 'modeInstructions') {
        for (const [mode, instruction] of Object.entries(value)) {
          entries.push({ key: flattenedKey(area, key, mode), value: JSON.stringify(instruction) });
        }
      } else if (area === 'roles') {
        for (const [roleField, roleValue] of Object.entries(value)) {
          entries.push({ key: flattenedKey(area, key as string, roleField), value: JSON.stringify(roleValue) });
        }
      } else {
        entries.push({ key: flattenedKey(area, key as string), value: JSON.stringify(value) });
      }
    }
  }
  return entries;
}

function withRoleSettings(settings: SettingsPatch): SettingsPatch {
  const roles: Partial<Record<ModelRole, Partial<RoleModelSettings<string>>>> = {};
  const merge = (role: ModelRole, update: Partial<RoleModelSettings<string>>) => {
    roles[role] = { ...roles[role], ...update };
  };
  const explicitRoles = settings.roles;
  if (settings.jarvis) {
    merge('chat', {
      ...(settings.jarvis.model === undefined ? {} : { model: settings.jarvis.model }),
      ...(settings.jarvis.reasoning === undefined ? {} : { reasoningEffort: settings.jarvis.reasoning as ReasoningEffort }),
    });
  }
  if (settings.codex) {
    merge('codex', {
      ...(settings.codex.model === undefined ? {} : { model: settings.codex.model }),
      ...(settings.codex.reasoning === undefined ? {} : { reasoningEffort: settings.codex.reasoning }),
    });
  }
  if (settings.copilot?.model !== undefined) merge('copilot', { model: settings.copilot.model });
  for (const [role, update] of Object.entries(explicitRoles ?? {}) as [ModelRole, Partial<RoleModelSettings<string>>][]) {
    merge(role, update);
  }
  return { ...settings, ...(Object.keys(roles).length === 0 ? {} : { roles: roles as NonNullable<SettingsPatch['roles']> }) };
}

export function validateSettingsPatch(
  value: unknown,
  catalogue: ModelCatalogue = fallbackModelCatalogue(),
  current: Settings = mergeSettings({}, catalogue),
): SettingsPatch | null {
  // Older clients send "default" to reset a coding model. Resolve it before validating and persisting.
  for (const role of ['codex', 'copilot'] as const) {
    if (!isObject(value)) break;
    const legacy = value[role];
    if (isObject(legacy) && legacy.model === 'default') {
      value = { ...value, [role]: { ...legacy, model: defaultRoleModels[role] } };
    }
    if (!isObject(value) || !isObject(value.roles)) continue;
    const selected = value.roles[role];
    if (isObject(selected) && selected.model === 'default') {
      value = { ...value, roles: { ...value.roles, [role]: { ...selected, model: defaultRoleModels[role] } } };
    }
  }
  if (!isSettingsPatch(value, catalogue, current)) return null;
  const patch = withRoleSettings(value);
  if (patch.appearance?.themes !== undefined) {
    const trimmedThemes = patch.appearance.themes.map(entry => ({ ...entry, name: entry.name.trim() }));
    const selectedThemeId = current.appearance['theme-id'] ?? null;
    const clearSelected = patch.appearance['theme-id'] === undefined &&
      selectedThemeId !== null && !isValidAppearanceThemeId(selectedThemeId, trimmedThemes);
    patch.appearance = {
      ...patch.appearance,
      themes: trimmedThemes,
      ...(clearSelected ? { 'theme-id': null } : {}),
    };
  }
  if (patch.xWatchlist?.watches) {
    const watches = storedWatches(patch.xWatchlist.watches);
    if (!watches || watches.some(watch => !canMatchXInterest(watch.interest))) return null;
    patch.xWatchlist = { watches };
  }
  return isSettingsPatch(patch, catalogue, current) ? patch : null;
}

export function decisionProviderModelsForCatalogue(
  catalogue: ModelCatalogue,
  assignments?: RuntimeModelAssignments,
): DecisionProviderModelsMetadata {
  const configuredDeployment = assignments?.decision?.trim() || microsoftDecisionDeployment;
  const providerConfigured = assignments?.decisionProviderConfigured !== false;
  const liveArm = catalogue.source === 'arm';
  const matched = liveArm && providerConfigured
    ? catalogue.deployments.find((deployment) =>
      deployment.name.toLowerCase() === configuredDeployment.toLowerCase() &&
      isDecisionDeployment(deployment))
    : undefined;
  const fallbackModel = configuredDeployment.toLowerCase() === 'decision-1'
    ? 'Microsoft-Decision-1'
    : microsoftDecisionModel;
  return {
    jev: { model: jevDecisionModel },
    microsoft: matched
      ? {
        model: matched.model,
        deployment: matched.name,
        version: matched.version,
        available: true,
      }
      : {
        model: fallbackModel,
        deployment: configuredDeployment,
        version: microsoftDecisionVersion,
        available: false,
      },
  };
}

export function runtimeRoleAssignmentsForCatalogue(
  catalogue: ModelCatalogue,
  assignments?: RuntimeModelAssignments,
): RuntimeRoleAssignmentsMetadata {
  const configuredVoice = assignments?.voice?.trim() || null;
  const configuredTranscription = assignments?.transcription?.trim() || null;
  const liveArm = catalogue.source === 'arm';
  const compatibleVoice = liveArm ? modelsForRole(catalogue, 'voice', configuredVoice ?? undefined) : [];
  const compatibleTranscription = liveArm ? transcriptionModels(catalogue) : [];
  const activeVoice = liveArm && configuredVoice
    ? catalogue.deployments.find((deployment) =>
      deployment.name.toLowerCase() === configuredVoice.toLowerCase() &&
      isCompatibleVoiceDeployment(deployment))?.name ?? null
    : null;
  const activeTranscription = liveArm && configuredTranscription
    ? catalogue.deployments.find((deployment) =>
      deployment.name.toLowerCase() === configuredTranscription.toLowerCase() &&
      isTranscriptionDeployment(deployment))?.name ?? null
    : null;
  return {
    voice: {
      configuredDeployment: configuredVoice,
      activeDeployment: activeVoice,
      deployed: activeVoice !== null,
      compatibleDeployments: compatibleVoice,
      readOnly: true,
    },
    transcription: {
      configuredDeployment: configuredTranscription,
      activeDeployment: activeTranscription,
      deployed: activeTranscription !== null,
      compatibleDeployments: compatibleTranscription,
      readOnly: true,
    },
  };
}

export function settingsOptionsForCatalogue(
  catalogue: ModelCatalogue,
  assignments?: RuntimeModelAssignments,
  current?: Settings,
) {
  const configuredVoice = assignments?.voice?.trim() || undefined;
  const roles = Object.fromEntries(modelRoles.map((role) => {
    const models = role === 'voice'
      ? modelsForRole(catalogue, 'voice', configuredVoice)
      : modelsForRole(catalogue, role);
    return [role, {
      models,
      reasoningEffortsByModel: Object.fromEntries(models.map((model) => [
        model,
        role === 'codex'
          ? ['default', ...reasoningForModel(catalogue, 'codex', model)]
          : [...reasoningForModel(catalogue, role, model)],
      ])),
    }];
  }));
  const codexModels = modelsForRole(catalogue, 'codex');
  const codexEffortModel = current && codexModels.includes(current.roles.codex.model)
    ? current.roles.codex.model
    : codexModels.includes(defaultRoleModels.codex)
      ? defaultRoleModels.codex
      : codexModels[0];
  const taskOnlyModels = {
    codex: taskOnlyModelsForAgent(catalogue, 'codex'),
    copilot: taskOnlyModelsForAgent(catalogue, 'copilot'),
  };
  return {
    ...settingsOptions,
    homeBriefingFixed: homeBriefingFixedFor(current?.homeBriefing.instruction),
    ...(!catalogue.codex && catalogue.codexReasonCode
      ? { codexSource: { status: 'unavailable', reason: catalogue.codexReasonCode } as const }
      : {}),
    decisionProviderModels: decisionProviderModelsForCatalogue(catalogue, assignments),
    roles,
    taskOnlyModels,
    ...(assignments ? { runtimeRoles: runtimeRoleAssignmentsForCatalogue(catalogue, assignments) } : {}),
    jarvisModels: modelsForRole(catalogue, 'chat'),
    codexModels,
    codexReasoningEfforts: [
      'default',
      ...(codexEffortModel ? reasoningForModel(catalogue, 'codex', codexEffortModel) : []),
    ],
    copilotModels: modelsForRole(catalogue, 'copilot'),
    copilotReasoningEfforts: reasoningForModel(catalogue, 'copilot', defaultRoleModels.copilot),
  };
}

export async function buildAgentSettingsPayload(
  app: Pick<FastifyInstance, 'settingsStore' | 'modelCatalogue' | 'projectStore' | 'jarvisTools' | 'backendLogsConfigured'>,
) {
  if (!app.settingsStore) throw new Error('Settings unavailable');
  const catalogue = await app.modelCatalogue.read();
  const settings = await readSettings(app.settingsStore, catalogue);
  return {
    model: settings.jarvis.model,
    reasoningEffort: settings.jarvis.reasoning,
    roles: settings.roles,
    identity: settings.identity,
    aboutMe: settings.aboutMe,
    identityContractVersion: identityContract.version,
    compositionRevision: identityCompositionRevision(settings.identity, settings.aboutMe, settings.personality),
    memory: settings.memory,
    capabilityInstructions: capabilityInstructions(
      settings.memory,
      app.jarvisTools.get('proactive_recent_items') !== undefined,
      app.jarvisTools.get('proactive_preferences') !== undefined,
      app.jarvisTools.get('owner_reminders') !== undefined,
      app.backendLogsConfigured && app.jarvisTools.get('read_backend_logs') !== undefined,
      capabilityIndex(app.jarvisTools),
    ),
    timeouts: settings.timeouts,
    personality: { responseStyle: settings.personality.responseStyle },
    jarvisRepository: JARVIS_REPOSITORY,
    projects: await projectContext(app),
  };
}

export function buildClientSettingsResponse(
  settings: Settings,
  catalogue: ModelCatalogue,
  runtimeAssignments: RuntimeModelAssignments = {},
) {
  const options = settingsOptionsForCatalogue(catalogue, runtimeAssignments, settings);
  const activeVoice = options.runtimeRoles?.voice.activeDeployment ?? null;
  const configuredVoice = runtimeAssignments.voice?.trim();
  const effectiveVoiceModel = activeVoice ??
    (configuredVoice && realtimeVoiceModels.includes(configuredVoice.toLowerCase() as typeof realtimeVoiceModels[number])
      ? configuredVoice
      : realtimeVoiceModels.includes(settings.roles.voice.model.toLowerCase() as typeof realtimeVoiceModels[number])
        ? settings.roles.voice.model
        : defaultRoleModels.voice);
  const activeTranscription = options.runtimeRoles?.transcription.activeDeployment ?? null;
  const clientRoles: Record<string, unknown> = {
    ...settings.roles,
    voice: { model: effectiveVoiceModel, reasoningEffort: 'none' },
    ...(activeTranscription ? { transcription: { model: activeTranscription, reasoningEffort: 'none' } } : {}),
    research: { model: 'retired', reasoningEffort: 'none' },
  };
  const clientRoleOptions: Record<string, unknown> = {
    ...options.roles,
    ...(activeTranscription ? {
      transcription: {
        models: [activeTranscription],
        reasoningEffortsByModel: { [activeTranscription]: ['none'] },
        readOnly: true,
      },
    } : {}),
    research: { models: ['retired'], reasoningEffortsByModel: { retired: ['none'] } },
  };
  return {
    settings: {
      ...settings,
      roles: clientRoles,
      research: { depth: 'quick', maxSources: 50, timeoutSeconds: 305 },
    },
    options: {
      ...options,
      roles: clientRoleOptions,
      researchDepths,
      researchSettings: researchSettingsBounds,
    },
  };
}

export async function registerSettingsRoutes(app: import('fastify').FastifyInstance) {
  app.post<{ Params: { name: string } }>('/settings/credentials/:name/renew', async (request, reply) => {
    if (request.principal?.objectId !== app.ownerObjectId) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    if (request.params.name !== 'codex-login') {
      return reply.code(400).send({ error: 'Credential cannot be renewed here' });
    }
    if (!app.credentialStatusStore || !app.renewCodexCredential) {
      return reply.code(503).send({ error: 'Credential renewal unavailable' });
    }
    try {
      const outcome = await app.renewCodexCredential();
      const credential = (await app.credentialStatusStore.list()).find((row) => row.name === 'codex-login');
      if (!credential) return reply.code(503).send({ error: 'Credential status unavailable' });
      if (outcome === 'skipped') {
        return reply.code(409).send({ error: 'Codex credential is busy; retry later', credential });
      }
      if (outcome === 'uncertain') {
        return reply.code(503).send({ error: 'Renewal outcome uncertain; retry later', credential });
      }
      if (outcome === 'failed') {
        return reply.code(502).send({ error: 'Credential renewal failed', credential });
      }
      return { credential };
    } catch {
      request.log.warn('credentials.codex_renewal_failed');
      return reply.code(503).send({ error: 'Credential renewal unavailable' });
    }
  });

  function wantsFreshModelCatalogue(
    request: { readonly query?: unknown; readonly headers: Record<string, unknown> },
  ): boolean {
    const query = request.query;
    if (query && typeof query === 'object') {
      const fresh = (query as Record<string, unknown>).fresh;
      if (fresh === '1' || fresh === 'true' || fresh === true) return true;
    }
    const cacheControl = request.headers['cache-control'];
    if (typeof cacheControl === 'string' && /(?:^|[,\s])(no-cache|no-store)(?:$|[,\s=])/iu.test(cacheControl)) {
      return true;
    }
    return false;
  }

  app.get('/models', async (request, reply) => {
    if (request.principal?.objectId.toLowerCase() !== app.ownerObjectId.toLowerCase()) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    const catalogue = wantsFreshModelCatalogue(request)
      ? await app.modelCatalogue.read({ fresh: true })
      : await app.modelCatalogue.read();
    const payload: ModelCatalogue = {
      source: catalogue.source,
      deployments: catalogue.deployments,
      ...(catalogue.reason !== undefined ? { reason: catalogue.reason } : {}),
    };
    if (!isModelCatalogue(payload)) throw new Error('Foundry model catalogue was invalid');
    reply.header('Cache-Control', 'private, no-cache');
    return payload;
  });

  app.get('/settings/x-usage', async (request, reply) => {
    if (request.principal?.objectId.toLowerCase() !== app.ownerObjectId.toLowerCase()) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    if (!app.settingsStore?.readXUsage) return reply.code(503).send({ error: 'Usage unavailable' });
    const month = new Date().toISOString().slice(0, 7);
    return { month, watches: await app.settingsStore.readXUsage(month) };
  });

  /**
   * A route switch or rollback starts a new write epoch, so a version read before it must not change anything. Empty while the
   * route has never changed (versions stay as they were); undefined when the route cannot be read.
   */
  async function routeVersionSuffix(): Promise<string | undefined> {
    const pin = await readBrainRoute(app.settingsStore);
    return pin && (pin.epoch > 0 ? `.e${pin.epoch}` : '');
  }

  app.get('/settings/pi', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (request.principal?.objectId.toLowerCase() !== app.ownerObjectId.toLowerCase()) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    if (!app.piSettings) {
      return reply.code(503).send({ error: 'PI settings are unavailable.' });
    }
    try {
      const suffix = await routeVersionSuffix() ?? '';
      const payload = await app.piSettings.read({ fresh: wantsFreshModelCatalogue(request) });
      if (!isPiSettings(payload)) {
        return reply.code(503).send({ error: 'PI settings are unavailable.' });
      }
      return suffix ? { ...payload, version: payload.version + suffix } : payload;
    } catch (error) {
      if (error instanceof PiSettingsError) {
        return reply.code(error.statusCode).send({ error: error.message });
      }
      request.log.warn('pi.settings_read_failed');
      return reply.code(503).send({ error: 'PI settings are unavailable.' });
    }
  });

  app.patch('/settings/pi', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (request.principal?.objectId.toLowerCase() !== app.ownerObjectId.toLowerCase()) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    if (!app.piSettings) {
      return reply.code(503).send({ error: 'PI settings are unavailable.' });
    }
    if (!isPiSettingsUpdate(request.body)) {
      return reply.code(400).send({ error: 'Provide model, reasoningEffort, and expectedVersion.' });
    }
    try {
      const suffix = await routeVersionSuffix();
      if (suffix === undefined) return reply.code(503).send({ error: 'PI settings are unavailable.' });
      const { expectedVersion } = request.body;
      if (!expectedVersion.endsWith(suffix)) {
        return reply.code(409).send({ error: 'PI serving version changed. Refresh and try again.' });
      }
      const payload = await app.piSettings.update(
        suffix ? { ...request.body, expectedVersion: expectedVersion.slice(0, -suffix.length) } : request.body,
      );
      if (!isPiSettings(payload)) {
        return reply.code(503).send({ error: 'PI settings verification failed.' });
      }
      return suffix ? { ...payload, version: payload.version + suffix } : payload;
    } catch (error) {
      if (error instanceof PiSettingsError) {
        return reply.code(error.statusCode).send({ error: error.message });
      }
      request.log.warn('pi.settings_update_failed');
      return reply.code(503).send({ error: 'PI settings update failed.' });
    }
  });

  // PI's own model. It exists only while PI judges on the direct route, so the current route's clients see nothing new.
  app.get('/settings/pi/background', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (request.principal?.objectId.toLowerCase() !== app.ownerObjectId.toLowerCase()) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    try {
      const pin = await readBrainRoute(app.settingsStore);
      if (pin && pin.route !== 'direct') return { available: false as const };
      if (!pin || !app.piBackgroundSettings) return reply.code(503).send({ error: 'PI settings are unavailable.' });
      const payload = await app.piBackgroundSettings.read({ fresh: wantsFreshModelCatalogue(request) });
      if (!isPiBackgroundSettings(payload)) return reply.code(503).send({ error: 'PI settings are unavailable.' });
      return { ...payload, version: `${payload.version}.e${pin.epoch}` };
    } catch (error) {
      if (error instanceof PiSettingsError) return reply.code(error.statusCode).send({ error: error.message });
      request.log.warn('pi.settings_read_failed');
      return reply.code(503).send({ error: 'PI settings are unavailable.' });
    }
  });

  app.patch('/settings/pi/background', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (request.principal?.objectId.toLowerCase() !== app.ownerObjectId.toLowerCase()) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    if (!isPiSettingsUpdate(request.body)) {
      return reply.code(400).send({ error: 'Provide model, reasoningEffort, and expectedVersion.' });
    }
    try {
      const pin = await readBrainRoute(app.settingsStore);
      if (pin && pin.route !== 'direct') {
        return reply.code(409).send({ error: 'PI has no model of its own while the current route serves.' });
      }
      if (!pin || !app.piBackgroundSettings) return reply.code(503).send({ error: 'PI settings are unavailable.' });
      // A version from before a switch or rollback carries an older epoch, even when the saved model did not change.
      const suffix = `.e${pin.epoch}`;
      const { expectedVersion } = request.body;
      if (!expectedVersion.endsWith(suffix)) {
        return reply.code(409).send({ error: 'PI serving version changed. Refresh and try again.' });
      }
      const payload = await app.piBackgroundSettings.update({
        ...request.body, expectedVersion: expectedVersion.slice(0, -suffix.length),
      }, pin);
      return { ...payload, version: payload.version + suffix };
    } catch (error) {
      if (error instanceof PiSettingsError) return reply.code(error.statusCode).send({ error: error.message });
      request.log.warn('pi.settings_update_failed');
      return reply.code(503).send({ error: 'PI settings update failed.' });
    }
  });

  app.get('/settings/appearance', async (request, reply) => {
    if (request.principal?.objectId.toLowerCase() !== app.ownerObjectId.toLowerCase()) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    if (!app.settingsStore) return reply.code(503).send({ error: 'Settings unavailable' });
    const saved = parseStoredValues(await app.settingsStore.read('appearance')).appearance;
    const appearance = { ...defaultSettings.appearance, ...saved };
    const nullDefaults = Object.fromEntries(
      Object.entries(appearanceFieldRegistry).filter(([, field]) => field.default === null).map(([key]) => [key, null]),
    );
    return {
      appearance,
      effective: { ...nullDefaults, ...appearanceDefaults, ...appearance },
      options: {
        orbPresets: appearanceOrbPresets,
        builtInThemeAccents: appearanceBuiltInThemeAccents,
        fields: appearanceFieldSchemas,
        registry: appearanceFieldRegistry,
      },
    };
  });

  // Older clients require every role before showing any model settings.
  // Keep the retired values on this HTTP boundary only, never in the store or PI tools.
  // When live ARM confirms the effective configured transcription deployment, surface it here as a
  // read-only active assignment (single active deployment option, never faked in fallback and never editable).
  function wantsPriorities(request: { query: unknown }) {
    return isObject(request.query) && request.query.watchPriorities === '1';
  }

  async function clientSettings(settings: Settings, catalogue: ModelCatalogue, prioritized: boolean) {
    const watches = (prioritized ? prioritizedWatches : legacyWatches)(settings.xWatchlist.watches);
    const runtimeAssignments = app.runtimeModelAssignments?.() ?? {};
    return {
      ...buildClientSettingsResponse({ ...settings, xWatchlist: { watches } }, catalogue, runtimeAssignments),
      credentials: await app.credentialStatusStore?.list() ?? [],
    };
  }

  app.get('/settings', async (request, reply) => {
    if (request.principal?.objectId.toLowerCase() !== app.ownerObjectId.toLowerCase()) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    if (!app.settingsStore) return reply.code(503).send({ error: 'Settings unavailable' });
    const catalogue = await readCatalogueWithCodex(
      app.modelCatalogue,
      app.codexModelCatalogue,
      wantsFreshModelCatalogue(request) ? { fresh: true } : undefined,
    );
    const prioritized = wantsPriorities(request);
    const response = await clientSettings(await readSettings(app.settingsStore, catalogue), catalogue, prioritized);
    return prioritized ? { ...response, watchPriorities: 1 } : response;
  });

  app.get('/settings/profile-history', async (request, reply) => {
    if (request.principal?.objectId.toLowerCase() !== app.ownerObjectId.toLowerCase()) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    if (!app.settingsStore?.readProfileHistory) return reply.code(503).send({ error: 'Profile history unavailable' });
    return { entries: await app.settingsStore.readProfileHistory() };
  });

  app.get('/agent/settings', {
    config: { jarvisAgent: true },
    schema: {
      response: {
        200: {
          type: 'object',
          properties: {
            model: { type: 'string' },
            reasoningEffort: { type: 'string' },
            roles: {
              type: 'object',
              properties: Object.fromEntries(modelRoles.map((role) => [role, {
                type: 'object',
                properties: {
                  model: { type: 'string', minLength: 1, maxLength: 128 },
                  reasoningEffort: role === 'codex' ? codexReasoningEffortSchema : selectSchema(reasoningEfforts),
                },
                required: ['model', 'reasoningEffort'],
                additionalProperties: false,
              }])),
              required: [...modelRoles],
              additionalProperties: false,
            },
            identity: {
              type: 'object',
              properties: { description: { type: 'string', maxLength: 3_000 } },
              required: ['description'],
              additionalProperties: false,
            },
            aboutMe: {
              type: 'object', properties: { text: { type: 'string', maxLength: 3_000 }, interview: { type: 'boolean' } },
              required: ['text', 'interview'], additionalProperties: false,
            },
            identityContractVersion: { type: 'integer', enum: [identityContract.version] },
            compositionRevision: { type: 'string', pattern: '^[a-f0-9]{64}$' },
            memory: {
              ...memorySettingsSchema,
              required: Object.keys(defaultSettings.memory),
            },
            capabilityInstructions: { type: 'string', maxLength: CAPABILITY_INSTRUCTIONS_MAX_CODE_POINTS },
            timeouts: {
              ...timeoutSettingsSchema,
              required: Object.keys(defaultSettings.timeouts),
            },
            personality: {
              type: 'object',
              properties: {
                responseStyle: selectSchema(settingsOptions.personalityResponseStyles),
              },
              required: ['responseStyle'],
              additionalProperties: false,
            },
            jarvisRepository: { type: 'string' },
            projects: {
              type: 'array',
              maxItems: 50,
              items: {
                type: 'object',
                properties: { id: { type: 'string' }, name: { type: 'string' }, repo: { type: 'string' } },
                required: ['id', 'name', 'repo'],
                additionalProperties: false,
              },
            },
          },
          required: [
            'model', 'reasoningEffort', 'roles', 'identity', 'aboutMe', 'identityContractVersion',
            'compositionRevision', 'memory', 'timeouts',
            'personality', 'capabilityInstructions',
          ],
          additionalProperties: false,
        },
        403: {
          type: 'object',
          properties: { error: { type: 'string' } },
          required: ['error'],
          additionalProperties: false,
        },
        503: {
          type: 'object',
          properties: { error: { type: 'string' } },
          required: ['error'],
          additionalProperties: false,
        },
      },
    },
  }, async (request, reply) => {
    if (!request.agentPrincipal) return reply.code(403).send({ error: 'Forbidden' });
    if (!app.settingsStore) return reply.code(503).send({ error: 'Settings unavailable' });
    return buildAgentSettingsPayload(app);
  });

  app.patch('/settings', {
    schema: { body: settingsPatchSchema },
    preValidation: async (request, reply) => {
      const body = request.body as { settings?: { appearance?: Record<string, unknown> }; initializeAppearance?: Record<string, unknown> } | undefined;
      const initial = body?.initializeAppearance;
      const raw = request.body as { settings?: { xWatchlist?: unknown }; expectedXWatches?: unknown } | undefined;
      if (raw?.settings?.xWatchlist !== undefined || raw?.expectedXWatches !== undefined) {
        const area = raw.settings?.xWatchlist;
        const optedIn = wantsPriorities(request);
        const normalize = optedIn ? normalizePrioritizedXWatches : normalizeXWatches;
        const watches = isObject(area) && Object.keys(area).length === 1 ? normalize(area.watches) : null;
        if (!watches || ((optedIn || raw.expectedXWatches !== undefined) && !normalize(raw.expectedXWatches))) {
          return reply.code(400).send({ error: 'Enter a valid X handle for each person and describe what to look for.' });
        }
        if (watches.some(watch => !canMatchXInterest(watch.interest))) {
          return reply.code(400).send({ error: 'Include a specific subject or phrase in what Jarvis should look for.' });
        }
      }
      if (initial !== undefined && (!initial || typeof initial !== 'object' || Array.isArray(initial) ||
          Object.keys(initial).some(key => !Object.hasOwn(legacyAppearanceFields, key)))) {
        return reply.code(400).send({ error: 'Invalid initial appearance' });
      }
      for (const appearance of [initial, body?.settings?.appearance]) {
        if (appearance && ['opening-screen', 'background-motion'].some(key =>
          appearance[key] !== undefined && typeof appearance[key] !== 'boolean')) {
          return reply.code(400).send({ error: 'Invalid appearance value' });
        }
      }
      const nextAppearance = body?.settings?.appearance;
      if (isObject(nextAppearance) && (
        (nextAppearance.themes !== undefined && !isAppearanceFieldValue('themes', nextAppearance.themes)) ||
        (nextAppearance['theme-id'] !== undefined && !isAppearanceFieldValue('theme-id', nextAppearance['theme-id']))
      )) {
        return reply.code(400).send({ error: 'Invalid appearance value' });
      }
      const presentation = (request.body as {
        settings?: { presentation?: Record<string, unknown> };
      } | undefined)?.settings?.presentation;
      if (presentation && typeof presentation === 'object' && !Array.isArray(presentation) &&
          presentation.showWork !== undefined && typeof presentation.showWork !== 'boolean') {
        return reply.code(400).send({ error: 'Invalid setting value' });
      }
      const calendar = (request.body as {
        settings?: { calendar?: Record<string, unknown> };
      } | undefined)?.settings?.calendar;
      // AJV would otherwise coerce a string such as "false" to a boolean or a number to a string.
      if (calendar && typeof calendar === 'object' && !Array.isArray(calendar) && (
        (calendar.eventAlerts !== undefined && typeof calendar.eventAlerts !== 'boolean') ||
        (calendar.workMirrorPrivate !== undefined && typeof calendar.workMirrorPrivate !== 'boolean') ||
        (calendar.workMirrorEmail !== undefined && typeof calendar.workMirrorEmail !== 'string')
      )) {
        return reply.code(400).send({ error: 'Invalid setting value' });
      }
      const budget = (request.body as {
        settings?: { global?: { visionDailyBudgetUsd?: unknown } };
      } | undefined)?.settings?.global?.visionDailyBudgetUsd;
      // AJV would otherwise coerce null to zero, unintentionally disabling watch.
      if (budget !== undefined && typeof budget !== 'number') {
        return reply.code(400).send({ error: 'Invalid setting value' });
      }
      const summaryLimit = (request.body as {
        settings?: { global?: { conversationSummaryDailyLimit?: unknown } };
      } | undefined)?.settings?.global?.conversationSummaryDailyLimit;
      // Zero disables summaries, so null, booleans and strings must not coerce to it.
      if (summaryLimit !== undefined && typeof summaryLimit !== 'number') {
        return reply.code(400).send({ error: 'Invalid setting value' });
      }
      const xPostCap = (request.body as {
        settings?: { global?: { xDailyPostCap?: unknown } };
      } | undefined)?.settings?.global?.xDailyPostCap;
      // Zero closes the X stream, so the same rule applies.
      if (xPostCap !== undefined && typeof xPostCap !== 'number') {
        return reply.code(400).send({ error: 'Invalid setting value' });
      }
      const timeouts = (request.body as {
        settings?: { timeouts?: Record<string, unknown> };
      } | undefined)?.settings?.timeouts;
      if (timeouts && typeof timeouts === 'object' && !Array.isArray(timeouts) &&
          Object.keys(timeoutSettingsBounds).some((key) =>
            timeouts[key] !== undefined && typeof timeouts[key] !== 'number')) {
        return reply.code(400).send({ error: 'Invalid setting value' });
      }
      const memory = (request.body as {
        settings?: { memory?: Record<string, unknown> };
      } | undefined)?.settings?.memory;
      if (memory && typeof memory === 'object' && !Array.isArray(memory) &&
          (['similarityThreshold', 'graphTextSimilarityThreshold', 'searchTopK'].some((key) =>
            memory[key] !== undefined && typeof memory[key] !== 'number') ||
           ['automaticCapture', 'captureHealthAndFinance'].some(key => memory[key] !== undefined && typeof memory[key] !== 'boolean'))) {
        return reply.code(400).send({ error: 'Invalid setting value' });
      }
    },
  }, async (request, reply) => {
    if (request.principal?.objectId.toLowerCase() !== app.ownerObjectId.toLowerCase()) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    if (!app.settingsStore) return reply.code(503).send({ error: 'Settings unavailable' });
    const body = request.body as { settings?: unknown; initializeAppearance?: LegacyAppearance; expectedXWatches?: XWatch[] };
    const catalogue = await readCatalogueWithCodex(app.modelCatalogue, app.codexModelCatalogue);
    const current = await readSettings(app.settingsStore, catalogue);
    const input = body.settings;
    if (isObject(input)) {
      const legacy = Object.hasOwn(input, 'research') || (isObject(input.roles) && Object.hasOwn(input.roles, 'research'));
      delete input.research;
      if (isObject(input.roles) && Object.hasOwn(input.roles, 'research')) {
        delete input.roles.research;
        if (!Object.keys(input.roles).length) delete input.roles;
      }
      if (legacy && !Object.keys(input).length) {
        if (!body.initializeAppearance) return clientSettings(current, catalogue, wantsPriorities(request));
        body.settings = undefined;
      }
    }
    const patch = body.settings === undefined && body.initializeAppearance ? {} : validateSettingsPatch(body.settings, catalogue, current);
    if (!patch) return reply.code(400).send({ error: 'Invalid setting value' });
    // The owner's own device clearing or replacing the picture is the owner's explicit removal; anything else leaves it stored.
    const backdropTouched = patch.appearance !== undefined && Object.keys(patch.appearance).some((key) => key.startsWith('backdrop'));
    const removedPicture = backdropPictureRemoved(current.appearance['backdrop-image'], patch.appearance);
    const backdropProblem = await backdropPictureProblem(app.appearanceBackdrop, patch.appearance?.['backdrop-image']);
    if (backdropProblem) return reply.code(backdropProblem.status).send({ error: backdropProblem.error });
    const embeddingModelChanged = patch.roles?.embedding?.model !== undefined &&
      patch.roles.embedding.model !== current.roles.embedding.model;
    try {
      const internalWrites = patch.calendar?.workMirrorEmail !== undefined
        // Saving calendar defaults via PATCH /settings applies only to future event creates/edits
        // and never triggers retroactive work; the settled marker commits with the address.
        ? planWorkMirrorDefaultsWithoutBackfill(patch.calendar.workMirrorEmail)
        : undefined;
      // Compare the client's own representation, then guard the complete stored snapshot under the SQL write lock.
      const prior = current.xWatchlist.watches;
      if (patch.xWatchlist?.watches) {
        const optedIn = wantsPriorities(request);
        const visible = optedIn ? prioritizedWatches(prior) : legacyWatches(prior);
        if (body.expectedXWatches && JSON.stringify(storedWatches(body.expectedXWatches)) !== JSON.stringify(visible)) {
          throw new XWatchlistConflict();
        }
        if (!optedIn) patch.xWatchlist.watches = prioritizedWatches(patch.xWatchlist.watches, prior);
      }
      await app.settingsStore.write(patch, body.initializeAppearance, patch.xWatchlist ? prior : undefined, undefined, internalWrites);
    } catch (error) {
      if (error instanceof XWatchlistConflict) return reply.code(409).send({ error: 'Your X settings changed on another device. Refresh and try again.' });
      throw error;
    }
    publishSettingsChanged(app);
    if (changesFactoryLabelColours(patch.appearance)) app.onFactoryColoursChanged?.();
    if (embeddingModelChanged) await app.onEmbeddingModelChanged?.(app.backgroundJobs);
    const saved = await readSettings(app.settingsStore, catalogue);
    if (backdropTouched) {
      await pruneAfterBackdropSave(app.appearanceBackdrop, saved.appearance['backdrop-image'], removedPicture,
        () => request.log.warn('appearance.backdrop_prune_failed'));
    }
    return clientSettings(saved, catalogue, wantsPriorities(request));
  });
  registerAppearanceBackdropRoutes(app, async () => {
    if (!app.settingsStore) return undefined;
    const saved = parseStoredValues(await app.settingsStore.read('appearance')).appearance?.['backdrop-image'];
    return typeof saved === 'string' ? saved : null;
  });
}

export { flattenSettings };
