import test from "node:test";
import assert from "node:assert/strict";
import {
  buildVoiceSavePayload,
  canEditEagerness,
  canEditInterruptResponse,
  canEditNoiseReduction,
  canEditSpeed,
  canEditVoiceChoice,
  changedVoiceFields,
  describeStagedVoiceChanges,
  describeVoiceProfile,
  effectiveVoiceSelection,
  friendlyVoiceError,
  hasVoiceScopeMismatch,
  advertisedEnglishStyles,
  advertisedVoiceModels,
  canEditEnglishStyle,
  canEditVoiceModel,
  formatVoiceModel,
  conflictCurrentProfile,
  isLegacyVoiceVersionRefusal,
  isVoiceModelRefusal,
  isVoiceSettingRefusal,
  normalizeVoiceProfile,
  reconcileVoiceConflict,
  voiceModelAvailable,
  isVoiceConflict,
  isVoiceSettings,
  normalizeVoiceSpeed,
  readVoiceProfile,
  reconcileVoiceReadback,
  saveVoiceReceiptMatches,
  payloadMatchesVoiceState,
  stageEnglishStyleReset,
  stageVoiceField,
  voiceResponseValidationError,
  voiceWireVersion,
} from "../src/ui/voice-settings.ts";
import { createVoiceAutoSave, voiceSavesSettled } from "../src/ui/voice-autosave.ts";
import { settingsDraft } from "../src/ui/settingsDraft.ts";
import { workspaceRequest } from "../electron/workspace-request.mjs";
import * as contract from "../../../packages/contracts/src/voice-settings.js";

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
  assert.equal(changedVoiceFields(fullState, draft).length, 3);

  const built = buildVoiceSavePayload(fullState, draft);
  assert.deepEqual(built, {
    payload: {
      expectedRevision: REV_1,
      voice: "cedar",
      speed: 1.15,
      noiseReduction: "far_field",
    },
  });

  // A shared choice set back to the shown value is still sent; a device setting set back to it is dropped.
  const back = stageVoiceField(fullState, stageVoiceField(fullState, draft, "voice", "marin"), "noiseReduction", "near_field");
  assert.deepEqual(buildVoiceSavePayload(fullState, back), {
    payload: {
      expectedRevision: REV_1,
      voice: "marin",
      speed: 1.15,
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
  assert.deepEqual(reconcileVoiceReadback(fullState, payload, applied, "The save response could not be confirmed."), { verified: true, error: "" });

  // Failed save where server stayed on REV_1.
  const unchanged = reconcileVoiceReadback(fullState, payload, fullState, "Jarvis returned HTTP 500.");
  assert.equal(unchanged.verified, false);
  assert.match(unchanged.error, /still set to Marin/);

  // Failed save where server moved to REV_3 with different values.
  const elsewhere = { ...fullState, revision: REV_3, voice: "ash", speed: 0.9 };
  const moved = reconcileVoiceReadback(fullState, payload, elsewhere, "Jarvis returned HTTP 500.");
  assert.equal(moved.verified, false);
  assert.match(moved.error, /changed on the server to Ash/);

  assert.match(friendlyVoiceError(new Error("Jarvis returned HTTP 404."), "fallback"), /does not offer voice settings yet/);
});

const v2State = {
  ...fullState,
  englishStyle: "british_masculine",
  options: { ...fullState.options, englishStyle: ["natural", "british_masculine"] },
};

const v3State = {
  ...v2State,
  voiceModel: "realtime",
  options: { ...v2State.options, voiceModels: [{ id: "realtime", available: true }, { id: "live", available: true }] },
};

const v4State = {
  ...v3State,
  voiceModelShared: true,
  live: { voice: "marin", startupGreetingEnabled: false, reasoningEffort: null, verbosity: null },
  options: {
    ...v3State.options,
    live: {
      voices: [{ id: "marin", label: "Marin", detail: null }],
      reasoningEfforts: ["low", "medium", "high"],
      verbosities: ["low", "medium", "high"],
      startupGreeting: false,
    },
  },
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

  // A server that offers no Voice model (a rollback to v1/v2) is never sent a model: no save can overwrite the choice it still stores for this device.
  for (const [legacy, other] of [[fullState, { voice: "cedar" }], [v2State, { englishStyle: "natural" }], [v2State, { startupGreetingEnabled: false }]]) {
    const sent = buildVoiceSavePayload(legacy, other).payload;
    assert.ok(sent);
    assert.equal("voiceModel" in sent, false);
    assert.notEqual(sent.version, 3);
  }
  assert.equal(buildVoiceSavePayload(v2State, { voiceModel: "live" }).payload, undefined);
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

test("readVoiceProfile asks v4 first and steps down only on the unsupported-version refusals, never on another failure", async () => {
  const calls = [];
  const reader = replies => async input => { calls.push(input); return replies.shift(); };
  const legacy = { refused: { status: 400, message: "version must be 1 or 2, and version 2 requires scope=windows" } };
  const preLive = { refused: { status: 400, message: "version must be 1, 2 or 3; version 2 requires scope=windows and version 3 requires scope=windows or iphone" } };

  assert.equal(await readVoiceProfile(reader([v4State]), true), v4State);
  assert.deepEqual(calls, [{ fresh: true, version: 4 }]);

  calls.length = 0;
  assert.equal(await readVoiceProfile(reader([preLive, v3State]), false), v3State);
  assert.deepEqual(calls, [{ version: 4 }, { version: 3 }]);

  calls.length = 0;
  assert.equal(await readVoiceProfile(reader([legacy, legacy, v2State]), false), v2State);
  assert.deepEqual(calls, [{ version: 4 }, { version: 3 }, { version: 2 }]);

  // Version 2 steps down to the exact version 1 route as before.
  calls.length = 0;
  assert.equal(await readVoiceProfile(reader([legacy, legacy, { refused: { status: 404 } }, fullState]), false), fullState);
  assert.deepEqual(calls, [{ version: 4 }, { version: 3 }, { version: 2 }, { version: 1 }]);

  // A missing route, a method refusal, a plain or different 400, a server error and a transport failure are failures, not an older server.
  for (const answer of [
    { refused: { status: 404 } },
    { refused: { status: 405, message: "Method Not Allowed" } },
    { refused: { status: 400 } },
    { refused: { status: 400, message: "version must be 1, 2, 3 or 4; version 2 requires scope=windows and versions 3 and 4 require scope=windows or iphone" } },
    { refused: { status: 500 } },
  ]) {
    calls.length = 0;
    await assert.rejects(readVoiceProfile(reader([answer, v2State]), false), /HTTP \d{3}\./);
    assert.deepEqual(calls, [{ version: 4 }]);
  }
  await assert.rejects(readVoiceProfile(reader([preLive, v2State]), false, 3), /HTTP 400/);
  await assert.rejects(readVoiceProfile(async () => { throw new Error("offline"); }, true), /offline/);

  calls.length = 0;
  assert.equal(await readVoiceProfile(reader([{ refused: { status: 404 } }, fullState]), false, 2), fullState);
  assert.deepEqual(calls, [{ version: 2 }, { version: 1 }]);

  calls.length = 0;
  await assert.rejects(readVoiceProfile(reader([{ refused: { status: 400 } }]), true, 1), /HTTP 400/);
  assert.deepEqual(calls, [{ fresh: true, version: 1 }]);
});

test("Live 1.2 preferences exist only with version 4, save only what the server offers and never touch Realtime values", () => {
  assert.equal(voiceWireVersion(v4State), 4);
  assert.equal(isVoiceSettings(v4State), true);
  assert.equal(isVoiceSettings({ ...v4State, live: undefined }), false);
  assert.equal(isVoiceSettings({ ...v4State, voiceModel: undefined, options: { ...v4State.options, voiceModels: undefined } }), false);
  assert.equal(isVoiceSettings({ ...v4State, options: { ...v4State.options, live: { ...v4State.options.live, voices: [{ id: "marin" }] } } }), false);

  const chosen = { ...v4State, voiceModel: "live" };
  let draft = stageVoiceField(chosen, {}, "liveReasoningEffort", "low");
  draft = stageVoiceField(chosen, draft, "liveVerbosity", "high");
  const built = buildVoiceSavePayload(chosen, draft);
  assert.deepEqual(built.payload, { expectedRevision: REV_1, version: 4, live: { reasoningEffort: "low", verbosity: "high" } });
  const saved = { ...chosen, revision: REV_2, live: { ...chosen.live, reasoningEffort: "low", verbosity: "high" } };
  assert.equal(saveVoiceReceiptMatches(saved, built.payload), true);
  assert.equal(saveVoiceReceiptMatches({ ...chosen, revision: REV_2 }, built.payload), false);
  // A greeting the server cannot play is not named; an offered one is.
  assert.equal(describeVoiceProfile(saved), "Live 1.2 · Marin voice · Low reasoning · High answer length");
  assert.equal(describeVoiceProfile({ ...saved, options: { ...saved.options, live: { ...saved.options.live, startupGreeting: true } } }), "Live 1.2 · Marin voice · Low reasoning · High answer length · Greeting off");
  // Back to the service default is a real change, sent as null.
  assert.deepEqual(buildVoiceSavePayload(saved, stageVoiceField(saved, {}, "liveReasoningEffort", null)).payload, { expectedRevision: REV_2, version: 4, live: { reasoningEffort: null } });

  // A Realtime edit on the v4 wire carries no Live key, and each model's staged edits are labelled while the other is chosen.
  assert.deepEqual(buildVoiceSavePayload(v4State, stageVoiceField(v4State, {}, "voice", "cedar")).payload, { expectedRevision: REV_1, version: 4, voice: "cedar" });
  assert.equal(describeStagedVoiceChanges(v4State, stageVoiceField(v4State, {}, "liveVerbosity", "low")), "Answer length → Low (Live 1.2)");

  // What the server does not offer is never sent: an unlisted value, the greeting, or any Live edit on a server without version 4.
  assert.equal(buildVoiceSavePayload(chosen, { liveVoice: "cedar" }).payload, undefined);
  assert.equal(buildVoiceSavePayload(chosen, { liveStartupGreetingEnabled: true }).payload, undefined);
  const noBackendOptions = { ...chosen, options: { ...chosen.options, live: { ...chosen.options.live, reasoningEfforts: [], verbosities: [] } } };
  assert.equal(buildVoiceSavePayload(noBackendOptions, { liveVerbosity: "low" }).payload, undefined);
  assert.match(buildVoiceSavePayload(v3State, { liveVerbosity: "low" }).reason, /not available on this server/);

  // After a stale save the user's Live edit survives unless the server already holds a newer value for it.
  const moved = { ...chosen, revision: REV_2, live: { ...chosen.live, verbosity: "medium" } };
  const reconciled = reconcileVoiceConflict(chosen, { baseRevision: REV_1, ...draft }, moved);
  assert.deepEqual(buildVoiceSavePayload(moved, reconciled.nextDraft).payload, { expectedRevision: REV_2, version: 4, live: { reasoningEffort: "low" } });
  assert.match(reconciled.dropped, /Answer length → High/);

  assert.equal(isVoiceSettingRefusal({ refused: { status: 422, message: "voice_setting_unavailable", current: v4State } }), true);
  assert.equal(isVoiceSettingRefusal({ refused: { status: 422, message: "voice_model_unavailable" } }), false);
});

test("A version 3 answer without a stored model means Realtime 2.1, the legacy refusal is exact, and the 422 refusal carries the profile the server holds", () => {
  const unset = { ...v3State, voiceModel: null };
  assert.equal(normalizeVoiceProfile(unset).voiceModel, "realtime");
  assert.equal(isVoiceSettings(normalizeVoiceProfile(unset)), true);
  assert.equal(normalizeVoiceProfile(v2State), v2State);
  assert.equal(normalizeVoiceProfile({ ...v3State, voiceModel: "live" }).voiceModel, "live");

  const legacy = { refused: { status: 400, message: "version must be 1 or 2, and version 2 requires scope=windows" } };
  assert.equal(isLegacyVoiceVersionRefusal(legacy), true);
  assert.equal(isLegacyVoiceVersionRefusal({ refused: { ...legacy.refused, status: 404 } }), false);
  assert.equal(isLegacyVoiceVersionRefusal({ refused: { status: 400 } }), false);
  assert.equal(isLegacyVoiceVersionRefusal({ refused: { status: 400, message: "version must be 1, 2 or 3" } }), false);
  assert.equal(isLegacyVoiceVersionRefusal(v3State), false);

  const unavailable = { refused: { status: 422, message: "voice_model_unavailable", model: "live", current: v3State } };
  assert.equal(isVoiceModelRefusal(unavailable), true);
  assert.equal(isVoiceModelRefusal({ refused: { status: 422, message: "other" } }), false);
  assert.equal(isVoiceModelRefusal({ refused: { status: 409, message: "voice_model_unavailable" } }), false);
  assert.equal(conflictCurrentProfile({ current: v3State }), v3State);
  assert.equal(conflictCurrentProfile({}), undefined);
});

test("After a stale save only the user's own edit is staged again on the newer settings, and a newer choice is never overwritten", () => {
  const previous = { ...v3State, voice: "marin" };
  const draft = (fields = {}) => ({ baseRevision: previous.revision, ...fields });

  // Someone else switched the model to Live; the user only changed the voice: the voice is kept, the newer model stays.
  const liveElsewhere = { ...previous, revision: REV_2, voiceModel: "live" };
  const kept = reconcileVoiceConflict(previous, draft({ voice: "cedar" }), liveElsewhere);
  assert.deepEqual(buildVoiceSavePayload(liveElsewhere, kept.nextDraft).payload, { expectedRevision: REV_2, version: 3, voice: "cedar" });
  assert.equal(kept.dropped, "");

  // The user chose Live while another device already switched this profile to Live: nothing to stage again, and nothing is overwritten.
  const sameModel = reconcileVoiceConflict(previous, draft({ voiceModel: "live" }), liveElsewhere);
  assert.equal(sameModel.nextDraft.voiceModel, undefined);
  assert.equal(buildVoiceSavePayload(liveElsewhere, sameModel.nextDraft).payload, undefined);

  // The user's older voice edit is not staged again when someone else already chose a different voice.
  const sameServerChange = reconcileVoiceConflict(previous, draft({ voice: "cedar" }), { ...previous, revision: REV_2, voice: "ash" });
  assert.match(sameServerChange.dropped, /Cedar|cedar/);
  assert.equal(buildVoiceSavePayload({ ...previous, revision: REV_2, voice: "ash" }, sameServerChange.nextDraft).payload, undefined);

  // Nothing is saved by reconciling: the draft is only staged, and a reset to the default (null) survives when the server did not change it.
  const english = { ...previous, englishStyle: "natural" };
  const reset = reconcileVoiceConflict(english, draft({ englishStyle: null }), { ...english, revision: REV_2, voice: "echo" });
  assert.equal(reset.nextDraft.englishStyle, null);
});

test("The Voice model exists only when the server offers it, is validated with its list and names the v3 wire", () => {
  assert.equal(voiceWireVersion(v2State), 2);
  assert.equal(voiceWireVersion(v3State), 3);
  assert.equal(canEditVoiceModel(v2State), false);
  assert.equal(canEditVoiceModel(v3State), true);
  assert.deepEqual(advertisedVoiceModels(v3State).map(option => option.id), ["realtime", "live"]);
  assert.equal(formatVoiceModel("realtime"), "Realtime 2.1");
  assert.equal(formatVoiceModel("live"), "Live 1.2");
  assert.equal(isVoiceSettings(v3State), true);
  // Both-or-neither, Realtime always listed, no duplicates, no unknown id (the same rules as the contract's isVoiceModelOptionList).
  assert.equal(isVoiceSettings({ ...v3State, voiceModel: undefined }), false);
  assert.equal(isVoiceSettings({ ...v3State, options: { ...v3State.options, voiceModels: undefined } }), false);
  assert.equal(isVoiceSettings({ ...v3State, voiceModel: "gpt-live" }), false);
  assert.equal(isVoiceSettings({ ...v3State, options: { ...v3State.options, voiceModels: [{ id: "live", available: true }] } }), false);
  assert.equal(isVoiceSettings({ ...v3State, options: { ...v3State.options, voiceModels: [{ id: "realtime", available: true }, { id: "realtime", available: true }] } }), false);
  assert.equal(isVoiceSettings({ ...v3State, options: { ...v3State.options, voiceModels: [{ id: "realtime", available: "yes" }] } }), false);
  // A stored Live the list does not name is a valid profile (the contract allows it): it reads as stored but unavailable, never as Realtime.
  const unlisted = { ...v3State, voiceModel: "live", options: { ...v3State.options, voiceModels: [{ id: "realtime", available: true }] } };
  assert.equal(isVoiceSettings(unlisted), true);
  assert.deepEqual(advertisedVoiceModels(unlisted), [{ id: "realtime", available: true }, { id: "live", available: false }]);
  assert.equal(voiceModelAvailable(unlisted, "live"), false);
  assert.equal(canEditVoiceModel(unlisted), true);
  // Live reported unavailable is still a valid profile; the choice that is already saved stays readable.
  const liveDown = { ...v3State, options: { ...v3State.options, voiceModels: [{ id: "realtime", available: true }, { id: "live", available: false }] } };
  assert.equal(isVoiceSettings(liveDown), true);
  assert.equal(canEditVoiceModel(liveDown), false);
  assert.equal(voiceModelAvailable(liveDown, "live"), false);
  assert.equal(canEditVoiceModel({ ...liveDown, voiceModel: "live" }), true);
});

test("Choosing a Voice model saves exactly it on the v3 wire, never an unavailable one, and the receipt must carry it", () => {
  const draft = stageVoiceField(v3State, {}, "voiceModel", "live");
  assert.equal(effectiveVoiceSelection(v3State, draft).voiceModel, "live");
  assert.match(describeStagedVoiceChanges(v3State, draft), /Voice model → Live 1\.2/);
  const built = buildVoiceSavePayload(v3State, draft);
  assert.deepEqual(built.payload, { expectedRevision: REV_1, version: 3, voiceModel: "live" });
  assert.equal(saveVoiceReceiptMatches({ ...v3State, voiceModel: "live", revision: REV_2 }, built.payload), true);
  assert.equal(saveVoiceReceiptMatches({ ...v3State, revision: REV_2 }, built.payload), false);

  // Back to Realtime 2.1 is an ordinary save of the default, not a reset to null.
  const live = { ...v3State, voiceModel: "live" };
  const back = buildVoiceSavePayload(live, stageVoiceField(live, {}, "voiceModel", "realtime"));
  assert.deepEqual(back.payload, { expectedRevision: REV_1, version: 3, voiceModel: "realtime" });

  const liveDown = { ...v3State, options: { ...v3State.options, voiceModels: [{ id: "realtime", available: true }, { id: "live", available: false }] } };
  const refused = buildVoiceSavePayload(liveDown, stageVoiceField(liveDown, {}, "voiceModel", "live"));
  assert.equal(refused.payload, undefined);
  assert.match(refused.reason, /Live 1\.2 is not available right now\. Nothing was changed\./);
  assert.equal(buildVoiceSavePayload(v2State, { voiceModel: "live" }).payload, undefined);
});

test("One Voice model for both devices: every pick is sent, and a newer shared choice wins", () => {
  const shared = { ...v3State, voiceModelShared: true };
  assert.deepEqual(buildVoiceSavePayload(shared, stageVoiceField(shared, {}, "voiceModel", "realtime")).payload, { expectedRevision: REV_1, version: 3, voiceModel: "realtime" });

  const differ = { ...v3State, voiceModelShared: false };
  const draft = stageVoiceField(differ, {}, "voiceModel", "realtime");
  assert.deepEqual(buildVoiceSavePayload(differ, draft).payload, { expectedRevision: REV_1, version: 3, voiceModel: "realtime" });
  const liveDown = { ...differ, options: { ...v3State.options, voiceModels: [{ id: "realtime", available: true }, { id: "live", available: false }] } };
  assert.equal(canEditVoiceModel(liveDown), true);
  assert.equal(reconcileVoiceConflict(differ, draft, { ...shared, voiceModel: "live", revision: REV_2 }).nextDraft.voiceModel, undefined);
  assert.equal(isVoiceSettings({ ...v3State, voiceModelShared: "no" }), false);
});

// A stand-in for /settings/voice: a named setting becomes one value for both devices, even when it stays the same, and a
// stale revision is refused. The revision covers what every device holds, so a write that changes nothing keeps it.
// `iphone` names the settings iPhone reads differently; like the backend, a profile lists them in unsharedSettings.
function voiceServer(initial, iphone = []) {
  let state = structuredClone(initial);
  let revisions = 0;
  const separate = new Set(iphone);
  const writes = [];
  const shown = () => {
    const unsharedSettings = [...separate].filter(name => !name.startsWith("live."));
    return structuredClone(unsharedSettings.length ? { ...state, unsharedSettings } : state);
  };
  const apply = ({ live, ...fields }) => {
    const named = [...Object.keys(fields), ...Object.keys(live ?? {}).map(key => "live." + key)];
    const joined = named.filter(name => separate.delete(name)).length;
    const next = { ...state, ...fields, ...(fields.voiceModel && { voiceModelShared: true }), ...(live && { live: { ...state.live, ...live } }) };
    if (joined || JSON.stringify(next) !== JSON.stringify(state)) next.revision = (++revisions).toString(16).padStart(64, "a");
    state = next;
  };
  return {
    writes,
    separate: () => [...separate],
    get: shown,
    elsewhere: apply,
    request: async (operation, input) => {
      if (operation === "voiceSettings") return shown();
      const { expectedRevision, version, ...patch } = input;
      if (expectedRevision !== state.revision) return { conflict: { error: "voice_settings_changed", current: shown() } };
      writes.push(patch);
      apply(patch);
      return shown();
    },
  };
}

function autoSave(initial, { request, iphone, ...options } = {}) {
  const server = voiceServer(initial, iphone);
  const draft = settingsDraft({});
  const saver = createVoiceAutoSave({ draft, request: request ? (...args) => request(server, ...args) : server.request, ...options });
  saver.adopt(server.get());
  return { server, draft, saver };
}

// What this PC shows while iPhone still holds its own values of these.
const differing = { ...v4State, voiceModelShared: false, speed: 1.2 };
const separately = ["voice", "speed", "interruptResponse", "live.reasoningEffort"];

test("Picking the shown value shares just that setting, and reading writes nothing", async () => {
  const { server, draft, saver } = autoSave(differing, { iphone: separately });
  saver.adopt(server.get());
  await saver.settled();
  assert.equal(server.writes.length, 0);

  for (const [field, value] of [["voiceModel", "realtime"], ["voice", "marin"], ["speed", 1.2], ["interruptResponse", true], ["liveReasoningEffort", null]]) {
    saver.edit(field, value);
    await saver.settled();
  }
  assert.deepEqual(server.writes, [{ voiceModel: "realtime" }, { voice: "marin" }, { speed: 1.2 }, { interruptResponse: true }, { live: { reasoningEffort: null } }]);
  assert.deepEqual([server.separate(), draft.get(), saver.get().error, saver.get().replaced], [[], {}, "", ""]);
  // A shown model the devices still hold separately is not proof that it was saved.
  assert.equal(payloadMatchesVoiceState(differing, { expectedRevision: REV_1, voiceModel: "realtime" }), false);
});

test("A pick made on a stale screen keeps a newer value of that setting; an unrelated change keeps the pick", async () => {
  for (const [field, phone, mine, notice] of [
    ["voice", "ash", "marin", /Marin/],
    ["voiceModel", "live", "realtime", /Realtime/],
    ["voiceModel", "realtime", "live", /Live/],
    ["voice", "cedar", "cedar", /^$/],
  ]) {
    const { server, draft, saver } = autoSave(differing, { iphone: separately });
    server.elsewhere({ [field]: phone });
    saver.edit(field, mine);
    await saver.settled();
    assert.deepEqual([server.writes, saver.get().profile[field], draft.get()], [[], phone, {}]);
    assert.match(saver.get().replaced, notice);
  }

  const { server, saver } = autoSave(differing, { iphone: separately });
  server.elsewhere({ turnDetectionEagerness: "high" });
  saver.edit("voice", "marin");
  await saver.settled();
  assert.deepEqual(server.writes, [{ voice: "marin" }]);
  assert.deepEqual([server.get().turnDetectionEagerness, server.separate().includes("voice"), saver.get().replaced], ["high", false, ""]);
});

test("A setting iPhone has shared since the screen was read keeps iPhone's choice, even when this PC shows the same value", async () => {
  const { server, draft, saver } = autoSave(v4State, { iphone: ["voice", "speed"] });
  server.elsewhere({ voice: "marin" });
  saver.edit("voice", "cedar");
  await saver.settled();
  assert.deepEqual([server.writes, server.get().voice, draft.get()], [[], "marin", {}]);
  assert.match(saver.get().replaced, /Voice → Cedar/);

  saver.edit("speed", 1.25);
  await saver.settled();
  assert.deepEqual(server.writes, [{ speed: 1.25 }]);
});

test("A pick queued behind a save that is refused and resent keeps what iPhone shared meanwhile, at the value shown here", async () => {
  // `phone` is what iPhone saves before each write of this PC arrives.
  for (const [initial, pick, phone, writes, notice] of [
    [v4State, ["voice", "cedar"], [{ voice: "marin" }], [{ speed: 1.25 }], /Voice → Cedar/],
    [v4State, ["voice", "cedar"], [{ turnDetectionEagerness: "high" }, { voice: "marin" }], [{ speed: 1.25 }], /Voice → Cedar/],
    [{ ...v4State, voiceModelShared: false }, ["voiceModel", "live"], [{ voiceModel: "realtime" }], [{ speed: 1.25 }], /Live/],
    // iPhone also moved the speed, so nothing of the first save is left to send.
    [v4State, ["voice", "cedar"], [{ voice: "marin", speed: 0.8 }], [], /Voice → Cedar/],
    // Only something else changed: the queued pick is still sent.
    [v4State, ["voice", "cedar"], [{ turnDetectionEagerness: "high" }], [{ speed: 1.25, voice: "cedar" }], /^$/],
  ]) {
    const saves = [...phone];
    let queued = false;
    const { server, draft, saver } = autoSave(initial, {
      iphone: ["voice"],
      request: async (held, operation, input) => {
        if (operation === "saveVoiceSettings") {
          if (!queued) {
            queued = true;
            await null;
            saver.edit(...pick);
          }
          const change = saves.shift();
          if (change) held.elsewhere(change);
        }
        return held.request(operation, input);
      },
    });
    saver.edit("speed", 1.25);
    await saver.settled();
    assert.deepEqual([server.writes, draft.get(), saver.get().error], [writes, {}, ""]);
    assert.deepEqual([server.get().voice, server.get().voiceModel], [writes[0]?.voice ?? "marin", "realtime"]);
    assert.match(saver.get().replaced, notice);
  }
});

test("A failed save of a setting iPhone still reads differently is not reported saved after an unrelated change", async () => {
  // The revision moves either way, and the value this PC shows already matches what was sent.
  for (const unrelated of [{ turnDetectionEagerness: "high" }, null]) {
    const { server, draft, saver } = autoSave(v4State, {
      iphone: ["voice"],
      request: async (held, operation, input) => {
        if (operation !== "saveVoiceSettings") return held.request(operation, input);
        if (unrelated) held.elsewhere(unrelated);
        throw new Error("Jarvis returned HTTP 500.");
      },
    });
    saver.edit("voice", "marin");
    await saver.settled();
    assert.deepEqual([server.writes, server.separate(), draft.get()], [[], ["voice"], {}]);
    assert.match(saver.get().error, /^Not saved: Voice → Marin\. .*iPhone still has a different choice/);
  }
  const still = { ...v4State, revision: REV_2, unsharedSettings: ["voice"] };
  assert.equal(saveVoiceReceiptMatches(still, { expectedRevision: REV_1, voice: "marin" }), false);
  assert.equal(saveVoiceReceiptMatches(still, { expectedRevision: REV_1, speed: 1 }), true);
});

test("A choice queued behind a lost answer keeps what iPhone saved; a newer pick of the sent setting is not written", async () => {
  for (const [first, queued, phone, writes, error, replaced] of [
    [["speed", 1.1], ["voice", "cedar"], { voice: "ash" }, [{ speed: 1.1 }], /^$/, /Voice → Cedar/],
    [["speed", 1.1], ["voice", "cedar"], null, [{ speed: 1.1 }, { voice: "cedar" }], /^$/, /^$/],
    // Shared or apart, iPhone choosing the sent value would read exactly like this PC's own write.
    [["speed", 1.1], ["speed", 1.2], null, [{ speed: 1.1 }], /^Not saved: Speed → 1\.2×\. .*pick it again/, /^$/],
    [["voice", "marin"], ["voice", "cedar"], null, [{ voice: "marin" }], /^Not saved: Voice → Cedar\. .*pick it again/, /^$/],
    [["voiceModel", "realtime"], ["voiceModel", "live"], null, [{ voiceModel: "realtime" }], /Live.*pick it again/, /^$/],
  ]) {
    let lost = false;
    let server, saver;
    ({ server, saver } = autoSave({ ...v4State, voiceModelShared: false }, {
      iphone: ["voice"],
      request: async (held, operation, input) => {
        const answer = await held.request(operation, input);
        if (operation !== "saveVoiceSettings" || lost) return answer;
        lost = true;
        saver.edit(...queued);
        if (phone) held.elsewhere(phone);
        throw new Error("Jarvis returned HTTP 500.");
      },
    }));
    saver.edit(...first);
    await saver.settled();
    assert.deepEqual(server.writes, writes);
    assert.match(saver.get().error, error);
    assert.match(saver.get().replaced, replaced);
    if (phone) assert.equal(server.get().voice, "ash");
  }
});

test("A failed save blocks only the settings it sent: other queued picks are saved, and nothing more is written for the failed ones", async () => {
  const failed = name => `^Not saved: Voice → ${name}\\. Jarvis returned HTTP 500\\.`;
  const speed = ["speed", 1.25];
  for (const [queued, phone, failures, sent, shown, error, replaced] of [
    [[speed], null, 1, [{ voice: "marin" }, { speed: 1.25 }], ["marin", 1.25], `${failed("Marin")}$`, /^$/],
    [[speed], { speed: 1.5 }, 1, [{ voice: "marin" }], ["marin", 1.5], failed("Marin"), /Speed/],
    [[speed], null, 2, [{ voice: "marin" }, { speed: 1.25 }], ["marin", 1], `${failed("Marin")} Not saved: Speed → 1\\.25×\\. `, /^$/],
    // A newer pick for the failed setting is not written while the first save is uncertain; it is the one named.
    [[["voice", "cedar"]], null, 1, [{ voice: "marin" }], ["marin", 1], failed("Cedar"), /^$/],
    [[["voice", "cedar"], speed], null, 1, [{ voice: "marin" }, { speed: 1.25 }], ["marin", 1.25], `${failed("Cedar")}$`, /^$/],
  ]) {
    const patches = [];
    let saver, server;
    ({ server, saver } = autoSave(v4State, {
      iphone: ["voice"],
      request: async (answering, operation, input) => {
        if (operation !== "saveVoiceSettings") return answering.request(operation, input);
        const { expectedRevision: _revision, version: _version, ...patch } = input;
        patches.push(patch);
        if (patches.length > failures) return answering.request(operation, input);
        await null;
        if (patches.length === 1) {
          for (const pick of queued) saver.edit(...pick);
          if (phone) answering.elsewhere(phone);
        }
        throw new Error("Jarvis returned HTTP 500.");
      },
    }));
    saver.edit("voice", "marin");
    await saver.settled();
    assert.deepEqual([patches, server.get().voice, server.get().speed], [sent, ...shown]);
    assert.match(saver.get().error, new RegExp(error));
    assert.match(saver.get().replaced, replaced);
  }
});

test("iPhone saving the same shared value behind a failed save keeps it: the newer pick is named, other picks are saved", async () => {
  for (const [field, sent, newer, notice] of [
    ["voice", "cedar", "ash", /^Not saved: Voice → Ash\. .*pick it again\.$/],
    ["voiceModel", "live", "realtime", /^Not saved: Voice model → Realtime[^,]*\. .*pick it again\.$/],
  ]) {
    let held = false;
    let saver, server, draft;
    ({ server, draft, saver } = autoSave(v4State, {
      request: async (answering, operation, input) => {
        if (operation !== "saveVoiceSettings" || held) return answering.request(operation, input);
        held = true;
        await null;
        saver.edit(field, newer);
        saver.edit("speed", 1.25);
        answering.elsewhere({ [field]: sent });
        throw new Error("Jarvis returned HTTP 500.");
      },
    }));
    saver.edit(field, sent);
    await saver.settled();
    assert.deepEqual([server.writes, server.get()[field], server.get().speed, draft.get()], [[{ speed: 1.25 }], sent, 1.25, {}]);
    assert.match(saver.get().error, notice);
  }
});

test("A pick queued behind a reselection that was never accepted keeps what iPhone shared, at the value shown here", async () => {
  const separateModel = { ...v4State, voiceModelShared: false };
  for (const [initial, first, later, shared, notice] of [
    [v4State, ["voice", "marin"], ["voice", "cedar"], { voice: "marin" }, /Voice → Cedar/],
    [separateModel, ["voiceModel", "realtime"], ["voiceModel", "live"], { voiceModel: "realtime" }, /Live/],
  ]) {
    // Refused as stale, or never answered; each alone, with a speed sent along, and with a greeting picked later.
    for (const lost of [false, true]) {
      for (const [speed, greeting] of [[false, false], [true, false], [false, true]]) {
        let saver, server, draft;
        let held = false;
        ({ server, draft, saver } = autoSave(initial, {
          iphone: ["voice"],
          request: async (answering, operation, input) => {
            if (operation === "saveVoiceSettings" && !held) {
              held = true;
              // A real pick arrives once the save is under way, not inside the call that starts it.
              await null;
              saver.edit(...later);
              if (greeting) saver.edit("startupGreetingEnabled", false);
              answering.elsewhere(shared);
              if (lost) throw new Error("Jarvis returned HTTP 500.");
            }
            return answering.request(operation, input);
          },
        }));
        if (speed) saver.edit("speed", 1.25, 1);
        saver.edit(...first);
        await saver.settled();
        const writes = [...(speed && !lost ? [{ speed: 1.25 }] : []), ...(greeting ? [{ startupGreetingEnabled: false }] : [])];
        const label = `${first[0]} lost=${lost} speed=${speed} greeting=${greeting}`;
        assert.deepEqual([server.writes, server.get().voice, server.get().voiceModel, draft.get()], [writes, "marin", "realtime", {}], label);
        assert.match(saver.get().replaced + saver.get().error, notice, label);
      }
    }
  }
});

test("Each change is saved at once; showing a profile writes nothing, and the shown value chosen again is sent", async () => {
  const { server, draft, saver } = autoSave(v4State);
  saver.adopt(server.get());
  saver.edit("noiseReduction", "near_field");
  await saver.settled();
  assert.equal(server.writes.length, 0);

  saver.edit("voice", "marin");
  await saver.settled();
  assert.deepEqual(server.writes, [{ voice: "marin" }]);
  assert.equal(server.get().revision, REV_1);

  saver.edit("voice", "cedar");
  await saver.settled();
  assert.deepEqual(server.writes, [{ voice: "marin" }, { voice: "cedar" }]);
  assert.equal(saver.get().profile.voice, "cedar");
  assert.deepEqual(draft.get(), {});
  assert.deepEqual([saver.get().saving, saver.get().error, saver.get().replaced], [false, "", ""]);
});

test("A lost answer to a pick of the shown value counts as saved only when the server moved", async () => {
  for (const [iphone, error] of [[["voice"], /^$/], [[], /^Could not confirm: Voice → Marin\. .*reached iPhone/]]) {
    const { server, draft, saver } = autoSave(v4State, {
      iphone,
      request: async (held, operation, input) => {
        const answer = await held.request(operation, input);
        if (operation === "saveVoiceSettings") throw new Error("Jarvis returned HTTP 500.");
        return answer;
      },
    });
    saver.edit("voice", "marin");
    await saver.settled();
    assert.deepEqual([server.writes, draft.get()], [[{ voice: "marin" }], {}]);
    assert.match(saver.get().error, error);
  }
});

test("Rapid changes are all delivered and the last choice wins; a slider saves once, and a starting call waits for it", async () => {
  const { server, saver } = autoSave(v4State);
  saver.edit("startupGreetingEnabled", false);
  saver.edit("startupGreetingEnabled", true);
  saver.edit("voice", "cedar");
  await saver.settled();
  assert.deepEqual(server.writes, [{ startupGreetingEnabled: false }, { voice: "cedar", startupGreetingEnabled: true }]);

  for (const speed of [1.1, 1.2, 1.25]) saver.edit("speed", speed, 60_000);
  assert.equal(server.writes.length, 2);
  await voiceSavesSettled();
  assert.deepEqual(server.writes.slice(2), [{ speed: 1.25 }]);
});

test("A change made on a stale screen keeps the phone's other settings, and a newer value of the same setting wins", async () => {
  const other = autoSave(v4State);
  other.server.elsewhere({ voice: "ash" });
  other.saver.edit("speed", 1.25);
  await other.saver.settled();
  assert.deepEqual(other.server.writes, [{ speed: 1.25 }]);
  assert.deepEqual([other.saver.get().profile.voice, other.saver.get().profile.speed, other.saver.get().replaced], ["ash", 1.25, ""]);

  const same = autoSave(v4State);
  same.server.elsewhere({ voice: "ash" });
  same.saver.edit("voice", "cedar");
  await same.saver.settled();
  assert.deepEqual(same.server.writes, []);
  assert.equal(same.saver.get().profile.voice, "ash");
  assert.match(same.saver.get().replaced, /Cedar/);
  assert.deepEqual(same.draft.get(), {});
});

test("A newer phone choice is shown without writing it back, and a pending change moves onto it", async () => {
  const { server, saver } = autoSave(v4State);
  const mark = saver.mark();
  server.elsewhere({ voiceModel: "live" });
  saver.adopt(server.get());
  await saver.settled();
  assert.equal(saver.get().profile.voiceModel, "live");
  assert.equal(server.writes.length, 0);
  assert.equal(saver.stale(mark), false);

  saver.edit("liveVerbosity", "high", 60_000);
  server.elsewhere({ voice: "ash" });
  saver.adopt(server.get());
  await saver.settled();
  assert.deepEqual(server.writes, [{ live: { verbosity: "high" } }]);
  assert.equal(server.get().voice, "ash");
  assert.equal(saver.stale(mark), true);
});

test("Each model keeps its own preferences, and a change writes only what was touched", async () => {
  const { server, saver } = autoSave(v4State);
  for (const [field, value] of [["voiceModel", "live"], ["liveVerbosity", "low"], ["voiceModel", "realtime"], ["voice", "cedar"]]) {
    saver.edit(field, value);
    await saver.settled();
  }
  assert.deepEqual(server.writes, [{ voiceModel: "live" }, { live: { verbosity: "low" } }, { voiceModel: "realtime" }, { voice: "cedar" }]);
  assert.deepEqual([server.get().voice, server.get().live.voice, server.get().live.verbosity], ["cedar", "marin", "low"]);
});

test("A value the server cannot take is never written, and a refusal drops only that change", async () => {
  const live = { ...v4State, voiceModel: "live" };
  const unsupported = autoSave(live);
  unsupported.saver.edit("liveVoice", "cedar");
  await unsupported.saver.settled();
  assert.deepEqual(unsupported.server.writes, []);
  assert.match(unsupported.saver.get().error, /not offered/);

  let calls = 0;
  const refused = autoSave(live, { request: async () => { calls++; return { refused: { status: 422, message: "voice_setting_unavailable", setting: "live.verbosity", current: live } }; } });
  refused.saver.edit("liveVerbosity", "low");
  await refused.saver.settled();
  assert.equal(calls, 1);
  assert.deepEqual(refused.draft.get(), {});
  assert.match(refused.saver.get().error, /not available on this server\. That change was not saved/);
});

test("A server that cannot share settings is sent no shared preference, only what stays on this PC", async () => {
  const { voiceModelShared: _shared, ...perDevice } = v4State;
  const { server, draft, saver } = autoSave(perDevice);
  saver.edit("voiceModel", "live");
  saver.edit("voice", "cedar");
  await saver.settled();
  assert.deepEqual(server.writes, []);
  assert.match(saver.get().error, /cannot share Voice settings with iPhone/);
  assert.deepEqual(draft.get(), {});
  saver.edit("noiseReduction", "off");
  await saver.settled();
  assert.deepEqual(server.writes, [{ noiseReduction: "off" }]);
});

test("A lost answer is checked with one read and never sent twice", async () => {
  const applied = autoSave(v4State, {
    request: async (server, operation, input) => {
      const answer = await server.request(operation, input);
      if (operation === "saveVoiceSettings") throw new Error("Jarvis returned HTTP 500.");
      return answer;
    },
  });
  applied.saver.edit("voice", "cedar");
  await applied.saver.settled();
  assert.deepEqual(applied.server.writes, [{ voice: "cedar" }]);
  assert.deepEqual([applied.saver.get().profile.voice, applied.saver.get().error], ["cedar", ""]);

  let attempts = 0;
  const lost = autoSave(v4State, {
    request: async (server, operation, input) => {
      if (operation === "voiceSettings") return server.request(operation, input);
      attempts++;
      throw new Error("Jarvis returned HTTP 500.");
    },
  });
  lost.saver.edit("voice", "cedar");
  await lost.saver.settled();
  assert.equal(attempts, 1);
  assert.equal(lost.saver.get().profile.voice, "marin");
  assert.deepEqual(lost.draft.get(), {});
  assert.match(lost.saver.get().error, /^Not saved: Voice → Cedar\. .*still set to/);
});

test("Nothing is written once another account is signed in", async () => {
  const { server, saver } = autoSave(v4State, { owns: async () => false });
  saver.edit("voice", "cedar");
  await saver.settled();
  assert.deepEqual(server.writes, []);
  assert.match(saver.get().error, /account changed/);
});

test("With Live 1.2 chosen, the summaries never present Realtime 2.1 settings as Live's", () => {
  assert.equal(describeVoiceProfile({ ...v3State, voiceModel: "live" }), "Live 1.2");
  assert.match(describeVoiceProfile(v3State), /Realtime 2\.1 · .*speed/);

  // A setting staged before switching is hidden under Live but still saved, so it names its model.
  let draft = stageVoiceField(v3State, {}, "voice", "cedar");
  assert.equal(describeStagedVoiceChanges(v3State, draft), "Voice → Cedar");
  draft = stageVoiceField(v3State, draft, "voiceModel", "live");
  assert.equal(describeStagedVoiceChanges(v3State, draft), "Voice → Cedar (Realtime 2.1), Voice model → Live 1.2");
  const built = buildVoiceSavePayload(v3State, draft);
  assert.deepEqual(built.payload, { expectedRevision: REV_1, version: 3, voice: "cedar", voiceModel: "live" });
});

// The merged v3 contract (packages/contracts/src/voice-settings.js, the shape the backend sends) is the reference for every fixture and request in this file.
const contractModels = (...entries) => ({ ...v3State.options, voiceModels: entries.map(([id, available]) => ({ id, available })) });

test("Every v3 answer the contract accepts, the Windows reader accepts too, and the shapes the contract refuses are refused here", () => {
  const liveDown = { ...v3State, options: contractModels(["realtime", true], ["live", false]) };
  const cases = [
    v3State,
    { ...v3State, voiceModel: "live" },
    liveDown,
    { ...liveDown, voiceModel: "live" },
    { ...v3State, revision: REV_2, voice: "ash", speed: 0.75, noiseReduction: "off", interruptResponse: false, startupGreetingEnabled: false },
    { ...v3State, options: { ...v3State.options, speed: null } },
    { ...v3State, options: contractModels(["live", true], ["realtime", true]) },
    { ...v3State, voiceModel: "live", options: contractModels(["realtime", true]) },
    { ...v3State, englishStyle: "natural" },
  ];
  for (const profile of cases) {
    assert.equal(contract.isVoiceSettingsResponseV3(profile), true, "the fixture itself must satisfy the contract: " + JSON.stringify(profile.options.voiceModels));
    assert.equal(isVoiceSettings(profile), true, "a contract-valid v3 answer must be readable: " + JSON.stringify(profile.options.voiceModels));
    assert.equal(voiceWireVersion(profile), 3);
  }

  const refused = [
    { ...v3State, voiceModel: "gpt-live" },
    { ...v3State, voiceModel: undefined },
    { ...v3State, options: { ...v3State.options, voiceModels: undefined } },
    { ...v3State, options: contractModels() },
    { ...v3State, options: contractModels(["live", true]) },
    { ...v3State, options: contractModels(["realtime", true], ["realtime", false]) },
    { ...v3State, options: contractModels(["realtime", true], ["other", true]) },
    { ...v3State, options: { ...v3State.options, voiceModels: [{ id: "realtime", available: "yes" }] } },
    { ...v3State, revision: "not-a-revision" },
    { ...v3State, appliesTo: "now" },
    { ...v3State, scope: "shared" },
  ];
  for (const profile of refused) {
    assert.equal(contract.isVoiceSettingsResponseV3(profile), false, "the contract must refuse it: " + JSON.stringify(profile.voiceModel) + JSON.stringify(profile.options.voiceModels));
    assert.equal(isVoiceSettings(profile), false, "the Windows reader must refuse it too: " + JSON.stringify(profile.voiceModel) + JSON.stringify(profile.options.voiceModels));
  }
  // The iPhone scope is a valid v3 answer for the contract but never for this device: a Windows app must not adopt it.
  assert.equal(isVoiceSettings({ ...v3State, scope: "iphone" }), false);
});

test("Every v3 save the Windows page builds is a PATCH the contract accepts, on the one windows route, with the revision it read", () => {
  const live = { ...v3State, voiceModel: "live" };
  const natural = { ...v3State, englishStyle: "natural" };
  const drafts = [
    [v3State, stageVoiceField(v3State, {}, "voiceModel", "live")],
    [live, stageVoiceField(live, {}, "voiceModel", "realtime")],
    [v3State, stageVoiceField(v3State, stageVoiceField(v3State, {}, "voice", "cedar"), "speed", 1.25)],
    [natural, stageEnglishStyleReset(natural, {})],
    [v3State, stageVoiceField(v3State, {}, "englishStyle", "natural")],
    [v3State, stageVoiceField(v3State, {}, "interruptResponse", false)],
    [v3State, stageVoiceField(v3State, {}, "startupGreetingEnabled", false)],
    [v3State, stageVoiceField(v3State, {}, "noiseReduction", "far_field")],
    [v3State, stageVoiceField(v3State, {}, "turnDetectionEagerness", "high")],
  ];
  for (const [state, draft] of drafts) {
    const { payload } = buildVoiceSavePayload(state, draft);
    assert.ok(payload, "a staged edit must build a payload: " + JSON.stringify(draft));
    assert.equal(payload.version, 3);
    assert.equal(payload.expectedRevision, state.revision);
    const request = workspaceRequest("saveVoiceSettings", payload);
    assert.equal(request.method, "PATCH");
    assert.equal(request.path, "/settings/voice?scope=windows&version=3");
    assert.equal(contract.isVoiceSettingsPatchV3(request.body), true, "the contract must accept " + JSON.stringify(request.body));
    assert.equal("version" in request.body, false);
    assert.equal("scope" in request.body, false);
  }
  // Only what the user changed is on the wire: a Voice model choice never carries the other settings along.
  assert.deepEqual(workspaceRequest("saveVoiceSettings", buildVoiceSavePayload(v3State, drafts[0][1]).payload).body, { expectedRevision: REV_1, voiceModel: "live" });
  // The wire contract also takes null to reset the Voice model; the page never sends it, but the request builder must keep it valid.
  assert.equal(contract.isVoiceSettingsPatchV3(workspaceRequest("saveVoiceSettings", { expectedRevision: REV_1, voiceModel: null, version: 3 }).body), true);
  // The contract refuses an empty patch and an unknown model; so does the request builder, before anything leaves the device.
  assert.equal(contract.isVoiceSettingsPatchV3({ expectedRevision: REV_1 }), false);
  assert.throws(() => workspaceRequest("saveVoiceSettings", { expectedRevision: REV_1, version: 3 }), /Invalid voice settings/);
  assert.equal(contract.isVoiceSettingsPatchV3({ expectedRevision: REV_1, voiceModel: "gpt-live" }), false);
  assert.throws(() => workspaceRequest("saveVoiceSettings", { expectedRevision: REV_1, voiceModel: "gpt-live", version: 3 }), /Invalid voice settings/);
});

test("A stale save from another device, even an iPhone edit that changed none of the Windows fields, never overwrites it and is only staged again by the user", () => {
  const previous = { ...v3State, voice: "marin", voiceModel: "realtime", englishStyle: "natural" };
  const staged = { baseRevision: previous.revision, voice: "cedar", voiceModel: "live" };

  // The revision is one hash across every device scope, so an iPhone edit makes the held revision stale with the Windows fields unchanged.
  const iphoneEdit = { ...previous, revision: REV_2 };
  assert.equal(contract.isVoiceSettingsResponseV3(iphoneEdit), true);
  const unchanged = reconcileVoiceConflict(previous, staged, iphoneEdit);
  assert.deepEqual(unchanged.nextDraft, { baseRevision: REV_2, voice: "cedar", voiceModel: "live" });
  assert.equal(unchanged.dropped, "");
  const resend = buildVoiceSavePayload(iphoneEdit, unchanged.nextDraft).payload;
  assert.deepEqual(resend, { expectedRevision: REV_2, version: 3, voice: "cedar", voiceModel: "live" });
  assert.equal(contract.isVoiceSettingsPatchV3(workspaceRequest("saveVoiceSettings", resend).body), true);

  // Another Windows session changed the same fields meanwhile: that newer value wins, and only what it did not touch is staged again.
  const bothChanged = { ...previous, revision: REV_3, voice: "ash", voiceModel: "live" };
  assert.equal(contract.isVoiceSettingsResponseV3(bothChanged), true);
  const afterBoth = reconcileVoiceConflict(previous, staged, bothChanged);
  assert.deepEqual(afterBoth.nextDraft, {});
  assert.match(afterBoth.dropped, /Cedar|cedar/);
  assert.equal(buildVoiceSavePayload(bothChanged, afterBoth.nextDraft).payload, undefined);

  // Whatever is staged again is based on the revision the server just carried, never on the stale one.
  assert.equal(unchanged.nextDraft.baseRevision, iphoneEdit.revision);
  const partial = reconcileVoiceConflict(previous, { baseRevision: previous.revision, voice: "cedar", speed: 1.25 }, { ...bothChanged, voiceModel: "realtime" });
  assert.deepEqual(partial.nextDraft, { baseRevision: REV_3, speed: 1.25 });
  assert.deepEqual(buildVoiceSavePayload({ ...bothChanged, voiceModel: "realtime" }, partial.nextDraft).payload, { expectedRevision: REV_3, version: 3, speed: 1.25 });
});

