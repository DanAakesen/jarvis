import { appearanceFieldSchemas, isAppearanceFieldValue } from '@jarvis/contracts';
import type { JarvisTool } from './tool-registry.js';
import type { SettingsPatch } from './settings.js';
import { applySettingsPatch } from './settings-tools.js';

const { theme, ...sharedTokens } = appearanceFieldSchemas;
const tokenFields = {
  ...sharedTokens,
  appearance: theme,
  reset: { type: 'boolean', const: true },
} as const;

// Reject null number fields before Fastify has a chance to coerce them into zero.
function nullNumberTokens(input: unknown): string[] {
  const tokens = (input as { tokens?: unknown } | null | undefined)?.tokens;
  if (typeof tokens !== 'object' || tokens === null) return [];
  return Object.entries(tokenFields)
    .filter(([key, field]) => (field.type === 'number' || field.type === 'integer') &&
      (tokens as Record<string, unknown>)[key] === null)
    .map(([key]) => key);
}

function invalidThemeFields(input: unknown): string[] {
  const tokens = (input as { tokens?: unknown } | null | undefined)?.tokens;
  if (typeof tokens !== 'object' || tokens === null || Array.isArray(tokens)) return [];
  const record = tokens as Record<string, unknown>;
  const invalid: string[] = [];
  if (record.themes !== undefined && !isAppearanceFieldValue('themes', record.themes)) invalid.push('tokens.themes');
  if (record['theme-id'] !== undefined && !isAppearanceFieldValue('theme-id', record['theme-id'])) invalid.push('tokens.theme-id');
  return invalid;
}

const inputSchema = {
  type: 'object',
  properties: { tokens: { type: 'object', minProperties: 1, additionalProperties: false, properties: tokenFields } },
  required: ['tokens'],
  additionalProperties: false,
} as const;

function settingsPatch(value: unknown): SettingsPatch {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { appearance: {} };
  const { appearance: theme, reset, ...tokens } = value as Record<string, unknown>;
  const appearance = {
    ...tokens,
    ...(theme === undefined ? {} : { theme }),
    ...(reset === true ? { accent: null, 'accent-secondary': null, 'surface-tint': null, 'theme-id': null } : {}),
  };
  return {
    appearance: appearance as NonNullable<SettingsPatch['appearance']>,
  };
}

export const setThemeTool: JarvisTool = {
  name: 'set_theme',
  description: 'Set shared Jarvis Appearance settings. Saved themes live in appearance.themes and the selected one in appearance.theme-id. Set a colour to null to remove its override and use the theme default, or use reset: true to clear colour overrides and the selected theme. reset leaves the factory-* status colours; set those to null to reset them.',
  inputSchema,
  validateInput: (input) => nullNumberTokens(input).length === 0 && invalidThemeFields(input).length === 0,
  explainInvalidInput(input) {
    const keys = nullNumberTokens(input);
    if (keys.length > 0) return `${keys.map((key) => `tokens.${key}`).join(' and ')} must be a number, not null.`;
    const invalid = invalidThemeFields(input);
    return invalid.length === 0 ? undefined : `${invalid.join(' and ')} has an invalid theme value.`;
  },
  async execute(input, request, signal) {
    if (signal.aborted) throw new Error('Theme update was cancelled.');
    const tokens = typeof input === 'object' && input !== null && !Array.isArray(input)
      ? (input as { tokens?: unknown }).tokens
      : undefined;
    const patch = settingsPatch(tokens);
    await applySettingsPatch(request, patch, signal);
    const normalizedTokens = typeof tokens === 'object' && tokens !== null && !Array.isArray(tokens) && (tokens as { reset?: true }).reset
      ? { ...tokens, accent: null, 'accent-secondary': null, 'surface-tint': null, 'theme-id': null }
      : tokens;
    return { updated: true, tokens: normalizedTokens };
  },
};
