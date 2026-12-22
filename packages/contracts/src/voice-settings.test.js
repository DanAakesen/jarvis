import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  isVoiceEnglishStyle,
  isVoiceModel,
  isVoiceNoiseReduction,
  isVoiceSettingsPatch,
  isVoiceSettingsPatchV2,
  isVoiceSettingsPatchV3,
  isVoiceSettingsResponse,
  isVoiceSettingsResponseV2,
  isVoiceSettingsResponseV3,
  isVoiceSettingsRevision,
  isVoiceSettingsScope,
  isVoiceSpeed,
  isVoiceSupportedVoice,
  isVoiceTurnDetectionEagerness,
  normalizeVoiceSpeed,
  voiceDefaultModel,
  voiceDefaultSpeed,
  voiceDefaultWindowsEnglishStyle,
  voiceEnglishStyleOptions,
  voiceInterruptResponseSupported,
  isVoiceSettingsPatchV4,
  isVoiceSettingsResponseV4,
  voiceLiveVerbosityOptions,
  voiceLiveVoiceOptions,
  voiceModelOptions,
  voiceNoiseReductionOptions,
  voiceSpeedOptions,
  voiceSupportedVoices,
  voiceTurnDetectionEagernessOptions,
} from './index.js';

const VALID_REVISION = 'a'.repeat(64);

describe('voice settings contracts', () => {
  it('exposes verified GA Realtime voices including cedar and marin, speed grid, eagerness, noise reduction, and barge-in support', () => {
    assert.ok(voiceSupportedVoices.includes('cedar'));
    assert.ok(voiceSupportedVoices.includes('marin'));
    assert.equal(voiceSupportedVoices.length, 10);
    assert.deepEqual(voiceTurnDetectionEagernessOptions, ['auto', 'low', 'medium', 'high']);
    assert.deepEqual(voiceNoiseReductionOptions, ['near_field', 'far_field', 'off']);
    assert.deepEqual(voiceSpeedOptions, { min: 0.25, max: 1.5, step: 0.05 });
    assert.equal(voiceDefaultSpeed, 1);
    assert.equal(voiceInterruptResponseSupported, true);
    assert.equal(isVoiceSettingsScope('windows'), true);
    assert.equal(isVoiceSettingsScope('iphone'), true);
    assert.equal(isVoiceSettingsScope('shared'), true);
    assert.equal(isVoiceSettingsScope('watch'), false);
    assert.equal(isVoiceSupportedVoice('cedar'), true);
    assert.equal(isVoiceSupportedVoice('robot-9000'), false);
    assert.equal(isVoiceTurnDetectionEagerness('medium'), true);
    assert.equal(isVoiceTurnDetectionEagerness('instant'), false);
    assert.equal(isVoiceNoiseReduction('off'), true);
    assert.equal(isVoiceNoiseReduction('strong'), false);
    assert.equal(isVoiceSettingsRevision(VALID_REVISION), true);
    assert.equal(isVoiceSettingsRevision('A'.repeat(64)), false);
  });

  it('validates and normalizes voice speed on the 0.05 step grid within 0.25..1.5', () => {
    assert.equal(normalizeVoiceSpeed(0.25), 0.25);
    assert.equal(normalizeVoiceSpeed(0.30000000000000004), 0.3);
    assert.equal(normalizeVoiceSpeed(1), 1);
    assert.equal(normalizeVoiceSpeed(1.15), 1.15);
    assert.equal(normalizeVoiceSpeed(1.5), 1.5);
    assert.equal(isVoiceSpeed(0.2), false);
    assert.equal(isVoiceSpeed(1.55), false);
    assert.equal(isVoiceSpeed(1.03), false);
    assert.equal(isVoiceSpeed(Number.NaN), false);
  });

  it('validates flat PATCH payloads and rejects unsupported or empty payloads', () => {
    assert.equal(isVoiceSettingsPatch({ expectedRevision: VALID_REVISION, voice: 'cedar' }), true);
    assert.equal(isVoiceSettingsPatch({
      expectedRevision: VALID_REVISION,
      voice: 'echo',
      turnDetectionEagerness: 'high',
      startupGreetingEnabled: true,
      noiseReduction: 'off',
      interruptResponse: false,
      speed: 1.15,
    }), true);
    assert.equal(isVoiceSettingsPatch({
      expectedRevision: VALID_REVISION,
      scope: 'windows',
      voice: null,
      speed: null,
    }), true);

    for (const invalid of [
      null,
      {},
      { expectedRevision: VALID_REVISION },
      { voice: 'cedar' },
      { expectedRevision: 'short', voice: 'cedar' },
      { expectedRevision: VALID_REVISION, voice: 'unsupported' },
      { expectedRevision: VALID_REVISION, speed: 2.0 },
      { expectedRevision: VALID_REVISION, speed: 1.03 },
      { expectedRevision: VALID_REVISION, realtimeModel: 'gpt-realtime-2.1' },
      { expectedRevision: VALID_REVISION, transcriptionModel: 'MAI-Transcribe-2-Streaming' },
      { expectedRevision: VALID_REVISION, inputDevice: 'mic-1' },
      { expectedRevision: VALID_REVISION, appliesTo: 'next_session' },
    ]) {
      assert.equal(isVoiceSettingsPatch(invalid), false);
    }
  });

  it('validates the exact agreed flat GET/PATCH /settings/voice response contract including scope echo', () => {
    const valid = {
      revision: VALID_REVISION,
      scope: 'windows',
      voice: 'cedar',
      turnDetectionEagerness: 'auto',
      startupGreetingEnabled: false,
      noiseReduction: 'near_field',
      interruptResponse: true,
      speed: 1,
      options: {
        voices: [...voiceSupportedVoices],
        turnDetectionEagerness: [...voiceTurnDetectionEagernessOptions],
        noiseReduction: [...voiceNoiseReductionOptions],
        speed: { min: 0.25, max: 1.5, step: 0.05 },
        interruptResponse: true,
      },
      appliesTo: 'next_session',
    };
    assert.equal(isVoiceSettingsResponse(valid), true);
    assert.equal(isVoiceSettingsResponse({ ...valid, scope: 'shared' }), true);
    assert.equal(isVoiceSettingsResponse({ ...valid, scope: 'iphone' }), true);
    assert.equal(isVoiceSettingsResponse({ ...valid, scope: 'watch' }), false);
    const withoutScope = { ...valid };
    delete withoutScope.scope;
    assert.equal(isVoiceSettingsResponse(withoutScope), false);
    assert.equal(isVoiceSettingsResponse({ ...valid, extra: true }), false);
    assert.equal(isVoiceSettingsResponse({ ...valid, appliesTo: 'immediate' }), false);
    assert.equal(isVoiceSettingsResponse({ ...valid, options: { ...valid.options, speed: null } }), true);
  });

  it('keeps v1 strict while the opt-in v2 contract adds englishStyle to patch and response', () => {
    const base = {
      revision: VALID_REVISION,
      scope: 'windows',
      voice: 'cedar',
      turnDetectionEagerness: 'auto',
      startupGreetingEnabled: false,
      noiseReduction: 'near_field',
      interruptResponse: true,
      speed: 1,
      options: {
        voices: [...voiceSupportedVoices],
        turnDetectionEagerness: [...voiceTurnDetectionEagernessOptions],
        noiseReduction: [...voiceNoiseReductionOptions],
        speed: { min: 0.25, max: 1.5, step: 0.05 },
        interruptResponse: true,
      },
      appliesTo: 'next_session',
    };
    const v2 = { ...base, englishStyle: 'british_masculine', options: { ...base.options, englishStyle: [...voiceEnglishStyleOptions] } };
    assert.deepEqual(voiceEnglishStyleOptions, ['natural', 'british_masculine']);
    assert.equal(voiceDefaultWindowsEnglishStyle, 'british_masculine');
    assert.equal(isVoiceEnglishStyle('natural'), true);
    assert.equal(isVoiceEnglishStyle('american'), false);

    assert.equal(isVoiceSettingsResponseV2(v2), true);
    assert.equal(isVoiceSettingsResponse(v2), false);
    assert.equal(isVoiceSettingsResponseV2(base), false);
    assert.equal(isVoiceSettingsResponseV2({ ...v2, englishStyle: 'american' }), false);
    assert.equal(isVoiceSettingsResponseV2({ ...v2, extra: true }), false);

    assert.equal(isVoiceSettingsPatchV2({ expectedRevision: VALID_REVISION, englishStyle: 'natural' }), true);
    assert.equal(isVoiceSettingsPatchV2({ expectedRevision: VALID_REVISION, englishStyle: null }), true);
    assert.equal(isVoiceSettingsPatchV2({ expectedRevision: VALID_REVISION, voice: 'echo' }), true);
    assert.equal(isVoiceSettingsPatchV2({ expectedRevision: VALID_REVISION, englishStyle: 'american' }), false);
    assert.equal(isVoiceSettingsPatchV2({ expectedRevision: VALID_REVISION }), false);
    assert.equal(isVoiceSettingsPatch({ expectedRevision: VALID_REVISION, englishStyle: 'natural' }), false);
  });

  it('adds voiceModel to the opt-in v3 contract only, for the windows and iphone scopes, with explicit availability', () => {
    const base = {
      revision: VALID_REVISION,
      scope: 'iphone',
      voice: 'marin',
      turnDetectionEagerness: 'auto',
      startupGreetingEnabled: false,
      noiseReduction: 'near_field',
      interruptResponse: true,
      speed: 1,
      options: {
        voices: [...voiceSupportedVoices],
        turnDetectionEagerness: [...voiceTurnDetectionEagernessOptions],
        noiseReduction: [...voiceNoiseReductionOptions],
        speed: { min: 0.25, max: 1.5, step: 0.05 },
        interruptResponse: true,
      },
      appliesTo: 'next_session',
    };
    const models = (live) => [{ id: 'realtime', available: true }, { id: 'live', available: live }];
    const iphone = { ...base, voiceModel: 'live', options: { ...base.options, voiceModels: models(false) } };
    const windows = {
      ...iphone, scope: 'windows', voiceModel: 'realtime', englishStyle: 'natural',
      options: { ...iphone.options, voiceModels: models(true), englishStyle: [...voiceEnglishStyleOptions] },
    };
    assert.deepEqual(voiceModelOptions, ['realtime', 'live']);
    assert.equal(voiceDefaultModel, 'realtime');
    assert.equal(isVoiceModel('live'), true);
    assert.equal(isVoiceModel('gpt-live-1.2'), false);

    assert.equal(isVoiceSettingsResponseV3(iphone), true);
    assert.equal(isVoiceSettingsResponseV3(windows), true);
    // Newer servers say whether both devices are on the same choice; the key stays out of older shapes.
    assert.equal(isVoiceSettingsResponseV3({ ...iphone, voiceModelShared: false }), true);
    assert.equal(isVoiceSettingsResponseV3({ ...windows, voiceModelShared: 'yes' }), false);
    assert.equal(isVoiceSettingsResponse({ ...base, scope: 'iphone', voiceModelShared: true }), false);
    // Preferences the devices still hold differently are named only in the opt-in shapes.
    assert.equal(isVoiceSettingsResponseV3({ ...iphone, unsharedSettings: ['voice', 'speed'] }), true);
    for (const unsharedSettings of [[], ['voice', 'voice'], ['noiseReduction'], ['live.verbosity'], 'voice']) {
      assert.equal(isVoiceSettingsResponseV3({ ...iphone, unsharedSettings }), false, JSON.stringify(unsharedSettings));
    }
    assert.equal(isVoiceSettingsResponse({ ...base, unsharedSettings: ['voice'] }), false);
    // englishStyle belongs to the windows scope alone, and older decoders keep rejecting the new fields.
    assert.equal(isVoiceSettingsResponseV3({ ...iphone, englishStyle: 'natural', options: { ...iphone.options, englishStyle: [...voiceEnglishStyleOptions] } }), false);
    const windowsWithoutStyle = { ...windows };
    delete windowsWithoutStyle.englishStyle;
    assert.equal(isVoiceSettingsResponseV3(windowsWithoutStyle), false);
    assert.equal(isVoiceSettingsResponseV3({ ...iphone, scope: 'shared' }), false);
    assert.equal(isVoiceSettingsResponseV3(base), false);
    assert.equal(isVoiceSettingsResponse(iphone), false);
    assert.equal(isVoiceSettingsResponseV2(windows), false);

    const withModels = (voiceModels) => ({ ...iphone, options: { ...iphone.options, voiceModels } });
    assert.equal(isVoiceSettingsResponseV3({ ...iphone, voiceModel: 'gpt-live' }), false);
    assert.equal(isVoiceSettingsResponseV3(withModels([{ id: 'live', available: true }])), false);
    assert.equal(isVoiceSettingsResponseV3(withModels([...models(true), { id: 'live', available: false }])), false);
    assert.equal(isVoiceSettingsResponseV3(withModels([{ id: 'realtime', available: true }, { id: 'live' }])), false);
    assert.equal(isVoiceSettingsResponseV3(withModels([{ id: 'realtime', available: true }, { id: 'live', available: 'yes' }])), false);
    assert.equal(isVoiceSettingsResponseV3(withModels([{ id: 'realtime', available: true, reason: 'x' }, { id: 'live', available: true }])), false);

    assert.equal(isVoiceSettingsPatchV3({ expectedRevision: VALID_REVISION, voiceModel: 'live' }), true);
    assert.equal(isVoiceSettingsPatchV3({ expectedRevision: VALID_REVISION, voiceModel: null }), true);
    assert.equal(isVoiceSettingsPatchV3({ expectedRevision: VALID_REVISION, voiceModel: 'realtime', englishStyle: 'natural', speed: 1.1 }), true);
    assert.equal(isVoiceSettingsPatchV3({ expectedRevision: VALID_REVISION, voiceModel: 'gpt-live' }), false);
    assert.equal(isVoiceSettingsPatchV3({ expectedRevision: VALID_REVISION }), false);
    assert.equal(isVoiceSettingsPatchV2({ expectedRevision: VALID_REVISION, voiceModel: 'live' }), false);
    assert.equal(isVoiceSettingsPatch({ expectedRevision: VALID_REVISION, voiceModel: 'live' }), false);
  });

  it('adds GPT-Live preferences to the opt-in v4 contract only', () => {
    const v3 = {
      revision: VALID_REVISION,
      scope: 'iphone',
      voice: 'marin',
      turnDetectionEagerness: 'auto',
      startupGreetingEnabled: false,
      noiseReduction: 'near_field',
      interruptResponse: true,
      speed: 1,
      voiceModel: 'live',
      options: {
        voices: [...voiceSupportedVoices],
        turnDetectionEagerness: [...voiceTurnDetectionEagernessOptions],
        noiseReduction: [...voiceNoiseReductionOptions],
        speed: { min: 0.25, max: 1.5, step: 0.05 },
        interruptResponse: true,
        voiceModels: [{ id: 'realtime', available: true }, { id: 'live', available: true }],
      },
      appliesTo: 'next_session',
    };
    const live = { voice: 'marin', startupGreetingEnabled: false, reasoningEffort: null, verbosity: 'low' };
    const options = {
      voices: [...voiceLiveVoiceOptions],
      reasoningEfforts: [],
      verbosities: [...voiceLiveVerbosityOptions],
      startupGreeting: false,
    };
    const v4 = { ...v3, live, options: { ...v3.options, live: options } };
    const patch = (value) => ({ expectedRevision: VALID_REVISION, live: value });

    assert.equal(isVoiceSettingsResponseV4(v4), true);
    assert.equal(isVoiceSettingsResponseV4({ ...v4, unsharedSettings: ['interruptResponse', 'live.reasoningEffort'] }), true);
    assert.equal(isVoiceSettingsResponseV4({ ...v4, unsharedSettings: ['live.speed'] }), false);
    assert.deepEqual(voiceLiveVoiceOptions.map((option) => option.id), ['marin']);
    assert.equal(isVoiceSettingsResponseV3(v4), false);
    assert.equal(isVoiceSettingsResponseV4(v3), false);
    assert.equal(isVoiceSettingsResponseV4({ ...v4, live: { ...live, voice: 'cedar' } }), false);
    assert.equal(isVoiceSettingsResponseV4({ ...v4, options: { ...v4.options, live: { ...options, verbosities: [] } } }), true);
    assert.equal(isVoiceSettingsResponseV4({ ...v4, live: { ...live, speed: 1 } }), false);
    assert.equal(isVoiceSettingsResponseV4({ ...v4, options: { ...v4.options, live: { ...options, speed: 1 } } }), false);

    assert.equal(isVoiceSettingsPatchV4(patch({ voice: 'marin', reasoningEffort: 'high' })), true);
    assert.equal(isVoiceSettingsPatchV4(patch({ voice: null, startupGreetingEnabled: null, verbosity: null })), true);
    assert.equal(isVoiceSettingsPatchV4({ ...patch({ verbosity: 'high' }), voice: 'echo', voiceModel: 'live' }), true);
    assert.equal(isVoiceSettingsPatchV4({ expectedRevision: VALID_REVISION, voice: 'echo' }), true);
    for (const invalid of [{}, null, { voice: 'cedar' }, { reasoningEffort: 'minimal' }, { reasoningEffort: 'max' }, { verbosity: 'terse' }, { speed: 1 }]) {
      assert.equal(isVoiceSettingsPatchV4(patch(invalid)), false, JSON.stringify(invalid));
    }
    assert.equal(isVoiceSettingsPatchV3(patch({ voice: 'marin' })), false);
  });
});
