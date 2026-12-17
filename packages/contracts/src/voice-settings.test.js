import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  isVoiceEnglishStyle,
  isVoiceNoiseReduction,
  isVoiceSettingsPatch,
  isVoiceSettingsPatchV2,
  isVoiceSettingsResponse,
  isVoiceSettingsResponseV2,
  isVoiceSettingsRevision,
  isVoiceSettingsScope,
  isVoiceSpeed,
  isVoiceSupportedVoice,
  isVoiceTurnDetectionEagerness,
  normalizeVoiceSpeed,
  voiceDefaultSpeed,
  voiceDefaultWindowsEnglishStyle,
  voiceEnglishStyleOptions,
  voiceInterruptResponseSupported,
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
});
