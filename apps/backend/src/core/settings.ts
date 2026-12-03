import type { FastifyInstance } from 'fastify';
import { defaultTiboResetWatch, normalizeXWatches, type XWatch, type XWatchlist } from '@jarvis/contracts';
import { canMatchXInterest } from '../proactive/x-watch-interest.js';
import { defaultAwayModeState, presenceModes } from './away-mode.js';
import { JARVIS_REPOSITORY, projectContext } from '../factory/project-context.js';
import { capabilityInstructions, CAPABILITY_INSTRUCTIONS_MAX_CODE_POINTS } from './capability-instructions.js';
import { capabilityIndex } from './capability-index.js';
import { builtInModeInstructions } from './presence-instructions.js';
import {
  appearanceDefaults, appearanceOrbPresets, appearanceSurfaceKeys as mobileSurfaceKeys, homeLocationSettingsSchema, isModelCatalogue, modelRoles, reasoningEfforts, researchDepths, researchSettingsBounds,
  memorySettingsBounds, memorySettingsSchema, researchSettingsSchema,
  timeoutSettingsBounds, timeoutSettingsSchema,
} from '@jarvis/contracts';
import type {
  AppearancePreferences, AppearanceSurfaceKey, HomeLocationSettings, MemorySettings, ModelCatalogue, ModelRole, ReasoningEffort, ResearchSettings, TimeoutSettings,
} from '@jarvis/contracts';
import {
  defaultRoleModels, fallbackModelCatalogue, isRoleModelSupported, modelsForRole, reasoningForModel,
} from './model-catalog.js';
import { decisionProviders, defaultDecisionProvider, type DecisionProviderId } from './decision-provider.js';
import { identityCompositionRevision, identityContract } from './identity-composition.js';

export interface RoleModelSettings {
  model: string;
  reasoningEffort: ReasoningEffort;
}

const materialControls = ['gradient', 'frost', 'glass'] as const;

export interface Settings {
  xWatchlist: XWatchlist;
  identity: {
    description: string;
  };
  presentation: {
    showWork: boolean;
  };
  homeBrief: {
    instruction: string;
    maxVisibleLines: number;
  };
  decisions: {
    /** Which service scores decisions: Jev (Typesafe) or Microsoft-Decision-1 (Foundry). */
    provider: DecisionProviderId;
  };
  appearance: AppearancePreferences;
  jarvis: {
    model: string;
    reasoning: string;
  };
  personality: {
    tone: 'british_butler' | 'warm' | 'direct' | 'playful';
    responseStyle: 'concise' | 'balanced' | 'detailed';
    customInstructions: string;
    modeInstructions: Record<'present' | 'away' | 'on_the_move', string>;
  };
  voice: {
    minimizeWindowsOnVoiceStart: boolean;
  };
  research: ResearchSettings;
  timeouts: TimeoutSettings;
  memory: MemorySettings;
  location: HomeLocationSettings;
  codex: {
    model: string;
    reasoning: string;
  };
  copilot: {
    model: string;
  };
  roles: Record<ModelRole, RoleModelSettings>;
  global: {
    maxParallelTasks: number;
    maxCheckAttempts: number;
    screenShareDailyFrameCap: number;
    visionDailyBudgetUsd: number;
    conversationSummaryDailyLimit: number;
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
      ? Partial<Record<ModelRole, Partial<RoleModelSettings>>>
    : Area extends 'appearance'
      ? { [Key in keyof Settings['appearance']]?: Key extends ClearableAppearanceKey
        ? Settings['appearance'][Key] | null
        : Settings['appearance'][Key] }
    : Partial<Settings[Area]>;
};

// A null patch value removes the override so the theme's own colour applies.
const clearableAppearanceKeys = ['accent', 'accent-secondary', 'surface-tint', 'card-glow-color', ...mobileSurfaceKeys] as const;
type ClearableAppearanceKey = typeof clearableAppearanceKeys[number];

export type LegacyAppearance = Pick<Settings['appearance'], 'app-icon' | 'opening-screen' | 'background-motion'>;
export interface SettingsStore {
  read(area?: 'appearance'): Promise<Record<string, unknown>>;
  write(settings: SettingsPatch, initializeAppearance?: LegacyAppearance, expectedXWatches?: XWatch[]): Promise<void>;
  readXUsage?(month: string): Promise<{ id: string; postReads: number; estimatedUsd: number }[]>;
}

export class XWatchlistConflict extends Error {}

export function publishSettingsChanged(app: Pick<FastifyInstance, 'nowEventHub'>): void {
  app.nowEventHub.publish({ type: 'settings_changed' });
}

export const defaultSettings: Settings = {
  xWatchlist: { watches: [{ ...defaultTiboResetWatch }] },
  identity: { description: '' },
  presentation: { showWork: true },
  homeBrief: {
    instruction: 'Give a concise, useful brief of my day. Prioritise time-sensitive commitments and helpful connections in the available data. Be specific and honest about missing or stale sources.',
    maxVisibleLines: 3,
  },
  decisions: { provider: defaultDecisionProvider },
  appearance: { theme: 'light' },
  jarvis: { model: defaultRoleModels.chat, reasoning: 'none' },
  personality: {
    tone: 'british_butler',
    responseStyle: 'concise',
    customInstructions: '',
    modeInstructions: { ...builtInModeInstructions },
  },
  voice: {
    minimizeWindowsOnVoiceStart: false,
  },
  research: { depth: 'quick', maxSources: 50, timeoutSeconds: 305 },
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
  },
  location: { city: '', latitude: null, longitude: null, observedAt: null, permission: 'unknown' },
  codex: { model: defaultRoleModels.codex, reasoning: 'default' },
  copilot: { model: defaultRoleModels.copilot },
  roles: Object.fromEntries(modelRoles.map((role) => [role, {
    model: defaultRoleModels[role],
    reasoningEffort: 'none',
  }])) as Record<ModelRole, RoleModelSettings>,
  global: {
    maxParallelTasks: 1,
    maxCheckAttempts: 3,
    screenShareDailyFrameCap: 300,
    visionDailyBudgetUsd: 1,
    conversationSummaryDailyLimit: 24,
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
  themes: ['light', 'dark', 'system'],
  backgrounds: ['living-aurora', 'daylight-studio'],
  themeMotions: ['full', 'calm', 'reduced'],
  themeDensities: ['compact', 'comfortable'],
  reasoningEfforts,
  personalityTones: ['british_butler', 'warm', 'direct', 'playful'],
  personalityResponseStyles: ['concise', 'balanced', 'detailed'],
  researchDepths,
  researchSettings: researchSettingsBounds,
  timeoutSettings: timeoutSettingsBounds,
  memorySettings: memorySettingsBounds,
  projectVisibilities: ['private', 'public'],
  projectAgents: ['codex', 'copilot'],
  projectPolicies: ['deliver_pr', 'complete_without_deployment'],
} as const;

export const xWatchlistStoreKey = 'x_watchlist.watches';

const settingKeys = {
  xWatchlist: { watches: xWatchlistStoreKey },
  identity: { description: 'identity.description' },
  presentation: { showWork: 'presentation.show_work' },
  homeBrief: { instruction: 'homeBrief.instruction', maxVisibleLines: 'homeBrief.maxVisibleLines' },
  decisions: { provider: 'decisions.provider' },
  appearance: {
    ...Object.fromEntries(mobileSurfaceKeys.map(key => [key, `appearance.${key}`])) as Record<AppearanceSurfaceKey, string>,
    ...Object.fromEntries(materialControls.map(key => [key, 'appearance.' + key])) as Record<typeof materialControls[number], string>,
    theme: 'appearance.theme',
    'app-icon': 'appearance.app-icon',
    'opening-screen': 'appearance.opening-screen',
    'background-motion': 'appearance.background-motion',
    accent: 'appearance.accent',
    'accent-secondary': 'appearance.accent-secondary',
    'card-glow': 'appearance.card-glow',
    'card-glow-color': 'appearance.card-glow-color',
    'surface-tint': 'appearance.surface-tint',
    background: 'appearance.background',
    glow: 'appearance.glow',
    motion: 'appearance.motion',
    radius: 'appearance.radius',
    density: 'appearance.density',
  },
  jarvis: { model: 'jarvis.model', reasoning: 'jarvis.reasoning_effort' },
  personality: {
    tone: 'personality.tone',
    responseStyle: 'personality.response_style',
    customInstructions: 'personality.custom_instructions',
    modeInstructions: {
      present: 'personality.modeInstructions.present',
      away: 'personality.modeInstructions.away',
      on_the_move: 'personality.modeInstructions.on_the_move',
    },
  },
  voice: {
    minimizeWindowsOnVoiceStart: 'voice.minimize_windows_on_voice_start',
  },
  research: {
    depth: 'research.depth',
    maxSources: 'research.max_sources',
    timeoutSeconds: 'research.timeout_seconds',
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

function validInstruction(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 2_000 &&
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
  if (area === 'identity') return key === 'description' && validInstruction(value);
  if (area === 'xWatchlist') return key === 'watches' && normalizeXWatches(value) !== null;
  if (area === 'homeBrief') {
    if (key === 'instruction') return validInstruction(value);
    if (key === 'maxVisibleLines') return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 6;
  }
  if (area === 'presentation') return key === 'showWork' && typeof value === 'boolean';
  if (area === 'decisions') return key === 'provider' && isOption(value, settingsOptions.decisionProviders);
  if (area === 'appearance') {
    if (key === 'app-icon') return appearanceOrbPresets.some(preset => preset.id === value);
    if (key === 'opening-screen' || key === 'background-motion') return typeof value === 'boolean';
    if (key === 'card-glow') return isOption(value, ['primary', 'secondary', 'custom']);
    if (key === 'theme') return isOption(value, settingsOptions.themes);
    if ((clearableAppearanceKeys as readonly string[]).includes(key)) {
      return typeof value === 'string' && /^#[\da-f]{6}$/i.test(value);
    }
    if (key === 'background') return isOption(value, settingsOptions.backgrounds);
    if ((materialControls as readonly string[]).includes(key)) {
      return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100;
    }
    if (key === 'glow') {
      return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
    }
    if (key === 'motion') return isOption(value, settingsOptions.themeMotions);
    if (key === 'radius') {
      return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 24;
    }
    if (key === 'density') return isOption(value, settingsOptions.themeDensities);
  }
  if (area === 'jarvis') {
    if (key === 'model') return typeof value === 'string' && modelsForRole(catalogue, 'chat').includes(value);
    if (key === 'reasoning') return isOption(value, settingsOptions.reasoningEfforts);
  }
  if (area === 'personality') {
    if (key === 'tone') return isOption(value, settingsOptions.personalityTones);
    if (key === 'responseStyle') return isOption(value, settingsOptions.personalityResponseStyles);
    if (key === 'customInstructions') return validInstruction(value);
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
  }
  if (area === 'research') {
    if (key === 'depth') return isOption(value, researchDepths);
    if (key === 'maxSources') {
      return typeof value === 'number' && Number.isSafeInteger(value) &&
        value >= researchSettingsBounds.maxSources.minimum &&
        value <= researchSettingsBounds.maxSources.maximum;
    }
    if (key === 'timeoutSeconds') {
      return typeof value === 'number' && Number.isSafeInteger(value) &&
        value >= researchSettingsBounds.timeoutSeconds.minimum &&
        value <= researchSettingsBounds.timeoutSeconds.maximum;
    }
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
    if (key === 'automaticCapture') return typeof value === 'boolean';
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
    if (key === 'reasoning') return isOption(value, ['default', ...reasoningEfforts]);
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
const rolesSchema = {
  type: 'object', minProperties: 1, additionalProperties: false,
  properties: Object.fromEntries(modelRoles.map((role) => [role, {
    type: 'object', minProperties: 1, additionalProperties: false,
    properties: {
      model: boundedModelSchema,
      reasoningEffort: selectSchema(reasoningEfforts),
    },
  }])),
};
const legacyAppearanceFields = {
  'app-icon': selectSchema(appearanceOrbPresets.map(preset => preset.id)),
  'opening-screen': { type: 'boolean' },
  'background-motion': { type: 'boolean' },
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
          properties: { description: { type: 'string', maxLength: 2_000 } },
        },
        homeBrief: {
          type: 'object', minProperties: 1, additionalProperties: true,
          properties: {
            instruction: { type: 'string', maxLength: 2_000 },
            maxVisibleLines: { type: 'integer', minimum: 1, maximum: 6 },
          },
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
          properties: {
            ...legacyAppearanceFields,
            theme: selectSchema(settingsOptions.themes),
            accent: { type: ['string', 'null'], pattern: '^#[0-9a-fA-F]{6}$', maxLength: 7 },
            'accent-secondary': { type: ['string', 'null'], pattern: '^#[0-9a-fA-F]{6}$', maxLength: 7 },
            ...Object.fromEntries(mobileSurfaceKeys.map(key => [key, { type: ['string', 'null'], pattern: '^#[0-9a-fA-F]{6}$', maxLength: 7 }])),
            'card-glow': selectSchema(['primary', 'secondary', 'custom']),
            'card-glow-color': { type: ['string', 'null'], pattern: '^#[0-9a-fA-F]{6}$', maxLength: 7 },
            'surface-tint': { type: ['string', 'null'], pattern: '^#[0-9a-fA-F]{6}$', maxLength: 7 },
            background: selectSchema(settingsOptions.backgrounds),
            ...Object.fromEntries(materialControls.map(key => [key, { type: 'integer', minimum: 0, maximum: 100 }])),
            glow: { type: 'number', minimum: 0, maximum: 1 },
            motion: selectSchema(settingsOptions.themeMotions),
            radius: { type: 'number', minimum: 0, maximum: 24 },
            density: selectSchema(settingsOptions.themeDensities),
          },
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
            tone: selectSchema(settingsOptions.personalityTones),
            responseStyle: selectSchema(settingsOptions.personalityResponseStyles),
            customInstructions: { type: 'string', maxLength: 2_000 },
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
          },
        },
        research: {
          type: 'object', minProperties: 1, additionalProperties: true,
          properties: researchSettingsSchema.properties,
        },
        timeouts: {
          type: 'object', minProperties: 1, additionalProperties: true,
          properties: timeoutSettingsSchema.properties,
        },
        memory: memorySettingsSchema,
        location: homeLocationSettingsSchema,
        codex: {
          type: 'object', minProperties: 1, additionalProperties: true,
          properties: {
            model: boundedModelSchema,
            reasoning: selectSchema(['default', ...reasoningEfforts]),
          },
        },
        copilot: {
          type: 'object', minProperties: 1, additionalProperties: true,
          properties: { model: boundedModelSchema },
        },
        roles: rolesSchema,
        global: {
          type: 'object', minProperties: 1, additionalProperties: true,
          properties: {
            maxParallelTasks: { type: 'integer', minimum: 1, maximum: 100 },
            maxCheckAttempts: { type: 'integer', minimum: 0, maximum: 10 },
            screenShareDailyFrameCap: { type: 'integer', minimum: 1, maximum: 300 },
            visionDailyBudgetUsd: { type: 'number', minimum: 0, maximum: 100 },
            conversationSummaryDailyLimit: { type: 'integer', minimum: 0, maximum: 48 },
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
  allowedValues?: readonly unknown[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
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
            ...(path === 'codex.reasoning' ? ['default'] : []),
            ...reasoningForModel(catalogue, role, current.roles[role].model),
          ]
        : schema.enum ?? (schema.type === 'boolean' ? [true, false] : undefined);
      const { type, minimum, maximum, minLength, maxLength, pattern } = schema;
      fields.push({
        path, type, ...(allowedValues ? { allowedValues } : {}),
        ...(minimum === undefined ? {} : { minimum }),
        ...(maximum === undefined ? {} : { maximum }),
        ...(minLength === undefined ? {} : { minLength }),
        ...(maxLength === undefined ? {} : { maxLength }),
        ...(pattern === undefined ? {} : { pattern }),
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
          ...(path === 'codex.reasoning' ? ['default'] : []),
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
  current: RoleModelSettings,
  catalogue: ModelCatalogue,
): value is Partial<RoleModelSettings> {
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
    const legacy = role === 'chat'
      ? { model: stored.jarvis?.model, reasoningEffort: stored.jarvis?.reasoning }
      : role === 'voice'
        ? {}
        : role === 'codex'
          ? {
            model: stored.codex?.model,
            reasoningEffort: stored.codex?.reasoning === 'default' ? 'none' : stored.codex?.reasoning,
          }
          : role === 'copilot'
            ? { model: stored.copilot?.model }
            : {};
    const saved = stored.roles?.[role];
    const model = saved?.model ?? legacy.model ?? merged.roles[role].model;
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
    reasoning: merged.roles.codex.reasoningEffort === 'none' ? 'default' : merged.roles.codex.reasoningEffort,
  };
  merged.copilot.model = merged.roles.copilot.model;
  return merged;
}

function parseStoredValues(
  values: Record<string, unknown>,
  catalogue: ModelCatalogue = fallbackModelCatalogue(),
): Partial<Settings> {
  const stored: Record<string, Record<string, unknown>> = {};
  const storedRoles: Partial<Record<ModelRole, Partial<RoleModelSettings>>> = {};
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
    if (typeof effort === 'string' && (reasoningEfforts as readonly string[]).includes(effort)) {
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
  const roles: Partial<Record<ModelRole, Partial<RoleModelSettings>>> = {};
  const merge = (role: ModelRole, update: Partial<RoleModelSettings>) => {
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
      ...(settings.codex.reasoning === undefined || settings.codex.reasoning === 'default'
        ? settings.codex.reasoning === 'default' ? { reasoningEffort: 'none' } : {}
        : { reasoningEffort: settings.codex.reasoning as ReasoningEffort }),
    });
  }
  if (settings.copilot?.model !== undefined) merge('copilot', { model: settings.copilot.model });
  for (const [role, update] of Object.entries(explicitRoles ?? {}) as [ModelRole, Partial<RoleModelSettings>][]) {
    merge(role, update);
  }
  return { ...settings, ...(Object.keys(roles).length === 0 ? {} : { roles }) };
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
  if (patch.xWatchlist?.watches) {
    const watches = normalizeXWatches(patch.xWatchlist.watches);
    if (!watches || watches.some(watch => !canMatchXInterest(watch.interest))) return null;
    patch.xWatchlist = { watches };
  }
  return isSettingsPatch(patch, catalogue, current) ? patch : null;
}

export function settingsOptionsForCatalogue(catalogue: ModelCatalogue) {
  const roles = Object.fromEntries(modelRoles.map((role) => {
    const models = modelsForRole(catalogue, role);
    return [role, {
      models,
      reasoningEffortsByModel: Object.fromEntries(models.map((model) =>
        [model, [...reasoningForModel(catalogue, role, model)]])),
    }];
  }));
  return {
    ...settingsOptions,
    roles,
    jarvisModels: modelsForRole(catalogue, 'chat'),
    codexModels: modelsForRole(catalogue, 'codex'),
    codexReasoningEfforts: ['default', ...reasoningForModel(catalogue, 'codex', defaultRoleModels.codex)],
    copilotModels: modelsForRole(catalogue, 'copilot'),
    copilotReasoningEfforts: reasoningForModel(catalogue, 'copilot', defaultRoleModels.copilot),
  };
}

export async function buildAgentSettingsPayload(
  app: Pick<FastifyInstance, 'settingsStore' | 'modelCatalogue' | 'awayModeStore' | 'projectStore' | 'jarvisTools' | 'backendLogsConfigured'>,
) {
  if (!app.settingsStore) throw new Error('Settings unavailable');
  const catalogue = await app.modelCatalogue.read();
  const settings = await readSettings(app.settingsStore, catalogue);
  const presence = await app.awayModeStore?.read() ?? defaultAwayModeState;
  return {
    model: settings.jarvis.model,
    reasoningEffort: settings.jarvis.reasoning,
    roles: settings.roles,
    identity: settings.identity,
    identityContractVersion: identityContract.version,
    compositionRevision: identityCompositionRevision(settings.identity, settings.personality, presence),
    memory: settings.memory,
    research: { timeoutSeconds: settings.research.timeoutSeconds },
    capabilityInstructions: capabilityInstructions(
      settings.memory,
      app.jarvisTools.get('proactive_recent_items') !== undefined,
      app.jarvisTools.get('proactive_preferences') !== undefined,
      app.jarvisTools.get('owner_reminders') !== undefined,
      app.backendLogsConfigured && app.jarvisTools.get('read_backend_logs') !== undefined,
      capabilityIndex(app.jarvisTools),
    ),
    timeouts: settings.timeouts,
    personality: settings.personality,
    awayMode: presence.mode !== 'present',
    mode: presence.mode,
    changedAt: presence.changedAt,
    jarvisRepository: JARVIS_REPOSITORY,
    projects: await projectContext(app),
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

  app.get('/models', async (request, reply) => {
    if (request.principal?.objectId !== app.ownerObjectId) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    const catalogue = await app.modelCatalogue.read();
    if (!isModelCatalogue(catalogue)) throw new Error('Foundry model catalogue was invalid');
    reply.header('Cache-Control', 'private, max-age=300');
    return catalogue;
  });

  app.get('/settings/x-usage', async (request, reply) => {
    if (request.principal?.objectId.toLowerCase() !== app.ownerObjectId.toLowerCase()) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    if (!app.settingsStore?.readXUsage) return reply.code(503).send({ error: 'Usage unavailable' });
    const month = new Date().toISOString().slice(0, 7);
    return { month, watches: await app.settingsStore.readXUsage(month) };
  });

  app.get('/settings/appearance', async (request, reply) => {
    if (request.principal?.objectId.toLowerCase() !== app.ownerObjectId.toLowerCase()) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    if (!app.settingsStore) return reply.code(503).send({ error: 'Settings unavailable' });
    const saved = parseStoredValues(await app.settingsStore.read('appearance')).appearance;
    const appearance = { ...defaultSettings.appearance, ...saved };
    const inheritedTints = Object.fromEntries([...mobileSurfaceKeys, 'surface-tint'].map(key => [key, null]));
    return {
      appearance,
      effective: { ...inheritedTints, ...appearanceDefaults, ...appearance },
      options: { orbPresets: appearanceOrbPresets, fields: settingsFieldSchemas.appearance!.properties },
    };
  });

  app.get('/settings', async (request, reply) => {
    if (request.principal?.objectId.toLowerCase() !== app.ownerObjectId.toLowerCase()) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    if (!app.settingsStore) return reply.code(503).send({ error: 'Settings unavailable' });
    const catalogue = await app.modelCatalogue.read();
    const credentials = await app.credentialStatusStore?.list() ?? [];
    return {
      settings: await readSettings(app.settingsStore, catalogue),
      options: settingsOptionsForCatalogue(catalogue),
      credentials,
    };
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
                  reasoningEffort: selectSchema(reasoningEfforts),
                },
                required: ['model', 'reasoningEffort'],
                additionalProperties: false,
              }])),
              required: [...modelRoles],
              additionalProperties: false,
            },
            identity: {
              type: 'object',
              properties: { description: { type: 'string', maxLength: 2_000 } },
              required: ['description'],
              additionalProperties: false,
            },
            identityContractVersion: { type: 'integer', enum: [identityContract.version] },
            compositionRevision: { type: 'string', pattern: '^[a-f0-9]{64}$' },
            memory: {
              ...memorySettingsSchema,
              required: Object.keys(defaultSettings.memory),
            },
            research: {
              type: 'object',
              properties: {
                timeoutSeconds: researchSettingsSchema.properties.timeoutSeconds,
              },
              required: ['timeoutSeconds'],
              additionalProperties: false,
            },
            capabilityInstructions: { type: 'string', maxLength: CAPABILITY_INSTRUCTIONS_MAX_CODE_POINTS },
            timeouts: {
              ...timeoutSettingsSchema,
              required: Object.keys(defaultSettings.timeouts),
            },
            personality: {
              type: 'object',
              properties: {
                tone: selectSchema(settingsOptions.personalityTones),
                responseStyle: selectSchema(settingsOptions.personalityResponseStyles),
                customInstructions: { type: 'string', maxLength: 2_000 },
                modeInstructions: {
                  type: 'object',
                  properties: {
                    present: { type: 'string', maxLength: 2_000 },
                    away: { type: 'string', maxLength: 2_000 },
                    on_the_move: { type: 'string', maxLength: 2_000 },
                  },
                  required: ['present', 'away', 'on_the_move'],
                  additionalProperties: false,
                },
              },
              required: ['tone', 'responseStyle', 'customInstructions', 'modeInstructions'],
              additionalProperties: false,
            },
            awayMode: { type: 'boolean' },
            mode: { type: 'string', enum: [...presenceModes] },
            changedAt: { type: ['string', 'null'] },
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
            'model', 'reasoningEffort', 'roles', 'identity', 'identityContractVersion',
            'compositionRevision', 'memory', 'research', 'timeouts',
            'personality', 'awayMode', 'mode', 'changedAt', 'capabilityInstructions',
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
        const watches = isObject(area) && Object.keys(area).length === 1 ? normalizeXWatches(area.watches) : null;
        if (!watches || (raw.expectedXWatches !== undefined && !normalizeXWatches(raw.expectedXWatches))) {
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
      const presentation = (request.body as {
        settings?: { presentation?: Record<string, unknown> };
      } | undefined)?.settings?.presentation;
      if (presentation && typeof presentation === 'object' && !Array.isArray(presentation) &&
          presentation.showWork !== undefined && typeof presentation.showWork !== 'boolean') {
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
      const research = (request.body as {
        settings?: { research?: Record<string, unknown> };
      } | undefined)?.settings?.research;
      if (research && typeof research === 'object' && !Array.isArray(research)) {
        const numericSettings = ['maxSources', 'timeoutSeconds'];
        if (numericSettings.some((key) => research[key] !== undefined && typeof research[key] !== 'number')) {
          return reply.code(400).send({ error: 'Invalid setting value' });
        }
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
           (memory.automaticCapture !== undefined && typeof memory.automaticCapture !== 'boolean'))) {
        return reply.code(400).send({ error: 'Invalid setting value' });
      }
    },
  }, async (request, reply) => {
    if (request.principal?.objectId.toLowerCase() !== app.ownerObjectId.toLowerCase()) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    if (!app.settingsStore) return reply.code(503).send({ error: 'Settings unavailable' });
    const body = request.body as { settings?: unknown; initializeAppearance?: LegacyAppearance; expectedXWatches?: XWatch[] };
    const catalogue = await app.modelCatalogue.read();
    const current = await readSettings(app.settingsStore, catalogue);
    const patch = body.settings === undefined && body.initializeAppearance ? {} : validateSettingsPatch(body.settings, catalogue, current);
    if (!patch) return reply.code(400).send({ error: 'Invalid setting value' });
    const embeddingModelChanged = patch.roles?.embedding?.model !== undefined &&
      patch.roles.embedding.model !== current.roles.embedding.model;
    try {
      await app.settingsStore.write(patch, body.initializeAppearance, normalizeXWatches(body.expectedXWatches) ?? undefined);
    } catch (error) {
      if (error instanceof XWatchlistConflict) return reply.code(409).send({ error: 'Your X settings changed on another device. Refresh and try again.' });
      throw error;
    }
    publishSettingsChanged(app);
    if (embeddingModelChanged) await app.onEmbeddingModelChanged?.(app.backgroundJobs);
    const credentials = await app.credentialStatusStore?.list() ?? [];
    return {
      settings: await readSettings(app.settingsStore, catalogue),
      options: settingsOptionsForCatalogue(catalogue),
      credentials,
    };
  });
}

export { flattenSettings };
