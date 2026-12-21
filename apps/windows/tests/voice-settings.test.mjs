import test from "node:test";
import assert from "node:assert/strict";
import {
  buildVoiceSavePayload,
  canEditEagerness,
  canEditInterruptResponse,
  canEditNoiseReduction,
  canEditSpeed,
  canEditVoiceChoice,
  countVoiceDraftChanges,
  describeStagedVoiceChanges,
  effectiveVoiceSelection,
  friendlyVoiceError,
  hasVoiceScopeMismatch,
  advertisedEnglishStyles,
  canEditEnglishStyle,
  isVoiceConflict,
  isVoiceSettings,
  normalizeVoiceSpeed,
  readVoiceProfile,
  reconcileVoiceReadback,
  saveVoiceReceiptMatches,
  stageEnglishStyleReset,
  stageVoiceField,
  voiceResponseValidationError,
  voiceWireVersion,
} from "../src/ui/voice-settings.ts";

const REV_1 = "1".repeat(64);
const REV_2 = "2".repeat(64);
const REV_3 = "3".repeat(64);

const fullState = {
  scope: "windows",
  revision: REV_1,
  voice: "marin",
  turnDetectionEagerness: "medium",
  startupGreetingEnabled: true,
  noiseReduction: "near_field",
  interruptResponse: true,
  speed: 1.0,
  options: {
    voices: ["cedar", "marin", "ash", "echo"],
    turnDetectionEagerness: ["auto", "low", "medium", "high"],
    noiseReduction: ["near_field", "far_field", "off"],
    speed: { min: 0.25, max: 1.5, step: 0.05 },
    interruptResponse: true,
  },
  appliesTo: "next_session",
};

test("isVoiceSettings validates the top-level /settings/voice?scope=windows contract and requires exact scope:'windows' echo", () => {
  assert.equal(isVoiceSettings(fullState), true);
  assert.equal(voiceResponseValidationError(fullState), null);
  assert.equal(hasVoiceScopeMismatch(fullState), false);
  assert.equal(
    isVoiceSettings({
      ...fullState,
      options: { ...fullState.options, speed: null, interruptResponse: false },
    }),
    true
  );

  const { scope: _omitted, ...missingScope } = fullState;
  assert.equal(isVoiceSettings(missingScope), false);
  assert.equal(hasVoiceScopeMismatch(missingScope), true);
  assert.match(voiceResponseValidationError(missingScope, "load") ?? "", /missing scope "windows"/);
  assert.match(voiceResponseValidationError(missingScope, "receipt") ?? "", /omitted scope "windows"/);
  assert.match(voiceResponseValidationError(missingScope, "readback") ?? "", /missing scope "windows"/);

  for (const wrongScope of ["shared", "iphone", "WINDOWS", "", null, undefined, 42]) {
    const wrong = { ...fullState, scope: wrongScope };
    assert.equal(isVoiceSettings(wrong), false);
    assert.equal(hasVoiceScopeMismatch(wrong), true);
    assert.ok(voiceResponseValidationError(wrong, "load"));
  }
  assert.match(voiceResponseValidationError({ ...fullState, scope: "shared" }, "load") ?? "", /scope "shared" instead of "windows"/);
  assert.match(voiceResponseValidationError({ ...fullState, scope: "iphone" }, "readback") ?? "", /scope "iphone" instead of "windows"/);

  for (const invalid of [
    null,
    undefined,
    [],
    { settings: fullState },
    missingScope,
    { ...fullState, scope: "shared" },
    { ...fullState, scope: "iphone" },
    { ...fullState, revision: "A".repeat(64) },
    { ...fullState, revision: "rev-1" },
    { ...fullState, voice: "" },
    { ...fullState, voice: " cedar" },
    { ...fullState, turnDetectionEagerness: "fast" },
    { ...fullState, startupGreetingEnabled: "true" },
    { ...fullState, noiseReduction: "strong" },
    { ...fullState, interruptResponse: "yes" },
    { ...fullState, speed: 0 },
    { ...fullState, speed: Number.NaN },
    { ...fullState, appliesTo: "immediate" },
    { ...fullState, options: null },
    { ...fullState, options: { ...fullState.options, voices: ["cedar", ""] } },
    { ...fullState, options: { ...fullState.options, turnDetectionEagerness: ["auto", "invalid"] } },
    { ...fullState, options: { ...fullState.options, noiseReduction: ["off", "bad"] } },
    { ...fullState, options: { ...fullState.options, speed: { min: 1.5, max: 0.5, step: 0.05 } } },
    { ...fullState, options: { ...fullState.options, speed: { min: 0.25, max: 1.5, step: 0 } } },
    { ...fullState, options: { ...fullState.options, interruptResponse: "true" } },
  ]) {
    assert.equal(isVoiceSettings(invalid), false);
  }
});

test("no implicit voice change: Marin stays active until user stages Cedar and builds one partial PATCH", () => {
  const initial = effectiveVoiceSelection(fullState, {});
  assert.equal(initial.voice, "marin");
  assert.equal(initial.dirty, false);
  assert.deepEqual(buildVoiceSavePayload(fullState, {}), {});

  // Stage Cedar + speed + noise reduction; pause, interruptions, greeting stay unchanged.
  let draft = stageVoiceField(fullState, {}, "voice", "cedar");
  draft = stageVoiceField(fullState, draft, "speed", 1.1500000000000001);
  draft = stageVoiceField(fullState, draft, "noiseReduction", "far_field");
  assert.equal(countVoiceDraftChanges(draft), 3);

  const built = buildVoiceSavePayload(fullState, draft);
  assert.deepEqual(built, {
    payload: {
      expectedRevision: REV_1,
      voice: "cedar",
      speed: 1.15,
      noiseReduction: "far_field",
    },
  });

  // Returning voice back to Marin removes only that field from the partial PATCH.
  const backToMarin = stageVoiceField(fullState, draft, "voice", "marin");
  assert.deepEqual(buildVoiceSavePayload(fullState, backToMarin), {
    payload: {
      expectedRevision: REV_1,
      speed: 1.15,
      noiseReduction: "far_field",
    },
  });
});

test("unsupported server options are read-only and cannot produce fake saves", () => {
  const constrained = {
    ...fullState,
    options: {
      voices: ["marin"],
      turnDetectionEagerness: ["medium"],
      noiseReduction: [],
      speed: null,
      interruptResponse: false,
    },
  };

  assert.equal(canEditVoiceChoice(constrained), false);
  assert.equal(canEditEagerness(constrained), false);
  assert.equal(canEditNoiseReduction(constrained), false);
  assert.equal(canEditSpeed(constrained), false);
  assert.equal(canEditInterruptResponse(constrained), false);

  assert.match(buildVoiceSavePayload(constrained, { voice: "cedar" }).reason ?? "", /not supported/);
  assert.match(buildVoiceSavePayload(constrained, { speed: 1.1 }).reason ?? "", /cannot be adjusted/);
  assert.match(buildVoiceSavePayload(constrained, { interruptResponse: false }).reason ?? "", /cannot be adjusted/);
  assert.match(buildVoiceSavePayload(constrained, { noiseReduction: "off" }).reason ?? "", /not supported/);
  assert.match(buildVoiceSavePayload(constrained, { turnDetectionEagerness: "low" }).reason ?? "", /not supported/);

  // Only startupGreetingEnabled remains genuinely editable.
  assert.deepEqual(buildVoiceSavePayload(constrained, { startupGreetingEnabled: false }), {
    payload: { expectedRevision: REV_1, startupGreetingEnabled: false },
  });
});

test("speed validation enforces min, max, and step independently from pause eagerness", () => {
  assert.equal(normalizeVoiceSpeed(1.1500000000000001, fullState.options.speed), 1.15);
  assert.match(buildVoiceSavePayload(fullState, { speed: 2.0 }).reason ?? "", /between/);
  assert.match(buildVoiceSavePayload(fullState, { speed: 1.03 }).reason ?? "", /steps of 0\.05/);
  assert.deepEqual(buildVoiceSavePayload(fullState, { speed: 1.25, turnDetectionEagerness: "low" }), {
    payload: { expectedRevision: REV_1, speed: 1.25, turnDetectionEagerness: "low" },
  });
  assert.match(buildVoiceSavePayload(fullState, { baseRevision: REV_2, voice: "cedar" }).reason ?? "", /changed on the server/);
});

test("saveVoiceReceiptMatches and reconcileVoiceReadback handle confirmed, unchanged, and superseded states", () => {
  const payload = { expectedRevision: REV_1, voice: "cedar", speed: 1.1 };
  const applied = { ...fullState, revision: REV_2, voice: "cedar", speed: 1.1 };
  const { scope: _missingScope, ...appliedWithoutScope } = applied;

  assert.equal(saveVoiceReceiptMatches(applied, payload), true);
  assert.equal(saveVoiceReceiptMatches(appliedWithoutScope, payload), false);
  assert.equal(saveVoiceReceiptMatches({ ...applied, scope: "shared" }, payload), false);
  assert.equal(saveVoiceReceiptMatches({ ...applied, scope: "iphone" }, payload), false);
  assert.equal(saveVoiceReceiptMatches({ ...applied, voice: "marin" }, payload), false);
  assert.equal(saveVoiceReceiptMatches({ ok: true }, payload), false);
  assert.equal(isVoiceConflict({ conflict: { error: "revision_mismatch" } }), true);
  assert.equal(isVoiceConflict(applied), false);

  // Uncertain save where readback confirms server applied changes.
  const confirmed = reconcileVoiceReadback(fullState, payload, applied, "The save response could not be confirmed.");
  assert.equal(confirmed.verified, true);
  assert.deepEqual(confirmed.nextDraft, {});
  assert.equal(confirmed.error, "");
  assert.match(confirmed.status, /Readback verified Windows voice profile.*Cedar/);

  // Failed save where server stayed on REV_1 -> preserves user's staged draft.
  const unchanged = reconcileVoiceReadback(fullState, payload, fullState, "Jarvis returned HTTP 500.");
  assert.equal(unchanged.verified, false);
  assert.deepEqual(unchanged.nextDraft, {
    voice: "cedar",
    speed: 1.1,
    baseRevision: REV_1,
  });
  assert.match(unchanged.error, /still set to Marin/);

  // Failed save where server moved to REV_3 with different values -> clears stale draft.
  const elsewhere = { ...fullState, revision: REV_3, voice: "ash", speed: 0.9 };
  const moved = reconcileVoiceReadback(fullState, payload, elsewhere, "Jarvis returned HTTP 500.");
  assert.equal(moved.verified, false);
  assert.deepEqual(moved.nextDraft, {});
  assert.match(moved.error, /changed on the server to Ash/);

  assert.match(friendlyVoiceError(new Error("Jarvis returned HTTP 404."), "fallback"), /does not offer Windows voice settings yet/);
});

const v2State = {
  ...fullState,
  englishStyle: "british_masculine",
  options: { ...fullState.options, englishStyle: ["natural", "british_masculine"] },
};

test("English delivery exists only when the server reports it, and a save names the v2 wire", () => {
  assert.equal(voiceWireVersion(fullState), 1);
  assert.equal(canEditEnglishStyle(fullState), false);
  assert.equal(voiceWireVersion(v2State), 2);
  assert.deepEqual(advertisedEnglishStyles(v2State), ["natural", "british_masculine"]);
  assert.equal(isVoiceSettings(v2State), true);
  assert.equal(isVoiceSettings({ ...v2State, englishStyle: "cockney" }), false);

  const draft = stageVoiceField(v2State, {}, "englishStyle", "natural");
  const built = buildVoiceSavePayload(v2State, draft);
  assert.deepEqual(built.payload, { expectedRevision: REV_1, version: 2, englishStyle: "natural" });
  assert.equal(saveVoiceReceiptMatches({ ...v2State, englishStyle: "natural", revision: REV_2 }, built.payload), true);
  assert.equal(saveVoiceReceiptMatches({ ...v2State, revision: REV_2 }, built.payload), false);
  const unoffered = buildVoiceSavePayload({ ...v2State, options: { ...v2State.options, englishStyle: ["natural"] } },
    stageVoiceField(v2State, {}, "englishStyle", "british_masculine"));
  assert.equal(unoffered.payload, undefined);
});

test("English delivery resets to the default only through an explicit staged null, and the receipt is the resolved default", () => {
  const natural = { ...v2State, englishStyle: "natural" };
  const staged = stageEnglishStyleReset(natural, stageVoiceField(natural, {}, "voice", "ash"));
  assert.equal(staged.englishStyle, null);
  assert.equal(effectiveVoiceSelection(natural, staged).englishStyle, "british_masculine");
  assert.match(describeStagedVoiceChanges(natural, staged), /English → Default \(British male\)/);
  const built = buildVoiceSavePayload(natural, staged);
  assert.deepEqual(built.payload, { expectedRevision: REV_1, version: 2, voice: "ash", englishStyle: null });
  assert.equal(saveVoiceReceiptMatches({ ...natural, voice: "ash", englishStyle: "british_masculine", revision: REV_2 }, built.payload), true);
  assert.equal(saveVoiceReceiptMatches({ ...natural, voice: "ash", revision: REV_2 }, built.payload), false);
  assert.equal(stageEnglishStyleReset(v2State, {}).englishStyle, undefined);
  assert.equal(buildVoiceSavePayload(v2State, { englishStyle: null }).payload, undefined);
  const withoutDefault = { ...natural, options: { ...natural.options, englishStyle: ["natural"] } };
  assert.equal(buildVoiceSavePayload(withoutDefault, { englishStyle: null }).payload, undefined);
});

test("readVoiceProfile asks v2 first and falls back to the exact v1 read once, only when v2 is refused", async () => {
  const calls = [];
  const reader = replies => async input => { calls.push(input); return replies.shift(); };

  assert.equal(await readVoiceProfile(reader([v2State]), true), v2State);
  assert.deepEqual(calls, [{ fresh: true, version: 2 }]);

  calls.length = 0;
  assert.equal(await readVoiceProfile(reader([{ refused: { status: 404 } }, fullState]), false), fullState);
  assert.deepEqual(calls, [{ version: 2 }, { version: 1 }]);

  calls.length = 0;
  await assert.rejects(readVoiceProfile(reader([{ refused: { status: 404 } }, { refused: { status: 404 } }]), false), /HTTP 404/);
  assert.equal(calls.length, 2);

  calls.length = 0;
  await assert.rejects(readVoiceProfile(reader([{ refused: { status: 400 } }]), true, 1), /HTTP 400/);
  assert.deepEqual(calls, [{ fresh: true, version: 1 }]);
});
