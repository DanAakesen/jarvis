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
  advertisedVoiceModels,
  canEditEnglishStyle,
  canEditVoiceModel,
  formatVoiceModel,
  conflictCurrentProfile,
  isLegacyVoiceVersionRefusal,
  isVoiceModelRefusal,
  normalizeVoiceProfile,
  reconcileVoiceConflict,
  voiceModelAvailable,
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

const v3State = {
  ...v2State,
  voiceModel: "realtime",
  options: { ...v2State.options, voiceModels: [{ id: "realtime", available: true }, { id: "live", available: true }] },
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

test("readVoiceProfile asks v3 first and steps down only on the legacy unsupported-version refusal, never on another failure", async () => {
  const calls = [];
  const reader = replies => async input => { calls.push(input); return replies.shift(); };
  const legacy = { refused: { status: 400, message: "version must be 1 or 2, and version 2 requires scope=windows" } };

  assert.equal(await readVoiceProfile(reader([v3State]), true), v3State);
  assert.deepEqual(calls, [{ fresh: true, version: 3 }]);

  calls.length = 0;
  assert.equal(await readVoiceProfile(reader([legacy, v2State]), false), v2State);
  assert.deepEqual(calls, [{ version: 3 }, { version: 2 }]);

  // Version 2 steps down to the exact version 1 route as before.
  calls.length = 0;
  assert.equal(await readVoiceProfile(reader([legacy, { refused: { status: 404 } }, fullState]), false), fullState);
  assert.deepEqual(calls, [{ version: 3 }, { version: 2 }, { version: 1 }]);

  // A missing route, a method refusal, a plain or different 400, a server error and a transport failure are failures, not an older server.
  for (const answer of [
    { refused: { status: 404 } },
    { refused: { status: 405, message: "Method Not Allowed" } },
    { refused: { status: 400 } },
    { refused: { status: 400, message: "version must be 1, 2 or 3; version 2 requires scope=windows and version 3 requires scope=windows or iphone" } },
    { refused: { status: 500 } },
  ]) {
    calls.length = 0;
    await assert.rejects(readVoiceProfile(reader([answer, v2State]), false), /HTTP \d{3}\./);
    assert.deepEqual(calls, [{ version: 3 }]);
  }
  await assert.rejects(readVoiceProfile(async () => { throw new Error("offline"); }, true), /offline/);

  calls.length = 0;
  assert.equal(await readVoiceProfile(reader([{ refused: { status: 404 } }, fullState]), false, 2), fullState);
  assert.deepEqual(calls, [{ version: 2 }, { version: 1 }]);

  calls.length = 0;
  await assert.rejects(readVoiceProfile(reader([{ refused: { status: 400 } }]), true, 1), /HTTP 400/);
  assert.deepEqual(calls, [{ fresh: true, version: 1 }]);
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
  assert.match(kept.kept, /Cedar|cedar/);
  assert.equal(kept.dropped, "");

  // The user chose Live while another device already switched this profile to Live: nothing to stage again, and nothing is overwritten.
  const sameModel = reconcileVoiceConflict(previous, draft({ voiceModel: "live" }), liveElsewhere);
  assert.equal(sameModel.nextDraft.voiceModel, undefined);
  assert.equal(buildVoiceSavePayload(liveElsewhere, sameModel.nextDraft).payload, undefined);

  // The user's older voice edit is not staged again when someone else already chose a different voice.
  const sameServerChange = reconcileVoiceConflict(previous, draft({ voice: "cedar" }), { ...previous, revision: REV_2, voice: "ash" });
  assert.equal(sameServerChange.kept, "");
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

