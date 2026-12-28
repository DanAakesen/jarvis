import test from "node:test";
import assert from "node:assert/strict";
import {
  buildPiSavePayload,
  describePiHealth,
  effectivePiSelection,
  effortsForPiModel,
  friendlyPiError,
  isPiConflict,
  isPiSettings,
  modelsForPi,
  readPiBackgroundSettings,
  reconcilePiReadback,
  saveReceiptMatches,
  stagePiEffort,
  stagePiModel,
} from "../src/ui/pi-settings.ts";

const sampleState = {
  model: "gpt-6.3-astra",
  reasoningEffort: "high",
  version: "rev-1",
  models: ["gpt-6.3-astra", "claude-sonnet-5.6", "gemini-4.0-fast"],
  reasoningEffortsByModel: {
    "gpt-6.3-astra": ["medium", "high", "xhigh"],
    "claude-sonnet-5.6": ["low", "medium"],
    "gemini-4.0-fast": ["low", "high"],
  },
};

test("isPiSettings validates the top-level PI settings contract and rejects older or partial payloads", () => {
  assert.equal(isPiSettings(sampleState), true);
  for (const invalid of [
    null,
    undefined,
    [],
    { settings: sampleState },
    { ...sampleState, version: "" },
    { ...sampleState, model: "   " },
    { ...sampleState, reasoningEffort: undefined },
    { ...sampleState, models: "gpt-6.3-astra" },
    { ...sampleState, models: ["gpt-6.3-astra", ""] },
    { ...sampleState, reasoningEffortsByModel: [] },
    { ...sampleState, reasoningEffortsByModel: { "gpt-6.3-astra": "high" } },
    { ...sampleState, reasoningEffortsByModel: { "gpt-6.3-astra": ["high", ""] } },
  ]) {
    assert.equal(isPiSettings(invalid), false);
  }
});

test("effortsForPiModel handles literal dotted model IDs and never falls back to hardcoded or prototype options", () => {
  assert.deepEqual(modelsForPi(sampleState), ["gpt-6.3-astra", "claude-sonnet-5.6", "gemini-4.0-fast"]);
  assert.deepEqual(effortsForPiModel(sampleState, "gpt-6.3-astra"), ["medium", "high", "xhigh"]);
  assert.deepEqual(effortsForPiModel(sampleState, "claude-sonnet-5.6"), ["low", "medium"]);
  assert.deepEqual(effortsForPiModel(sampleState, "unknown.model"), []);
  assert.deepEqual(effortsForPiModel(sampleState, "toString"), []);
  assert.deepEqual(effortsForPiModel(sampleState, "constructor"), []);
});

test("staging a model with incompatible reasoning effort requires explicit effort selection without auto-defaults", () => {
  // Switching from gpt-6.3-astra (high) to claude-sonnet-5.6 (low, medium) clears effort instead of auto-picking.
  const afterModel = stagePiModel(sampleState, {}, "claude-sonnet-5.6");
  assert.deepEqual(afterModel, {
    model: "claude-sonnet-5.6",
    reasoningEffort: "",
    baseVersion: "rev-1",
  });
  const incomplete = buildPiSavePayload(sampleState, afterModel);
  assert.equal(incomplete.payload, undefined);
  assert.match(incomplete.reason ?? "", /Choose a reasoning effort supported by claude-sonnet-5\.6/);

  // Explicit effort selection enables saving both model and effort together with expectedVersion.
  const afterEffort = stagePiEffort(sampleState, afterModel, "medium");
  assert.deepEqual(buildPiSavePayload(sampleState, afterEffort), {
    payload: {
      model: "claude-sonnet-5.6",
      reasoningEffort: "medium",
      expectedVersion: "rev-1",
    },
  });

  // Switching back to the verified model when effort was cleared returns to a clean draft.
  assert.deepEqual(stagePiModel(sampleState, afterModel, "gpt-6.3-astra"), {});
});

test("staging a model that supports the current effort preserves it and saves both together", () => {
  const staged = stagePiModel(sampleState, {}, "gemini-4.0-fast");
  assert.deepEqual(effectivePiSelection(sampleState, staged), {
    model: "gemini-4.0-fast",
    reasoningEffort: "high",
    dirty: true,
  });
  assert.deepEqual(buildPiSavePayload(sampleState, staged), {
    payload: {
      model: "gemini-4.0-fast",
      reasoningEffort: "high",
      expectedVersion: "rev-1",
    },
  });
});

test("saveReceiptMatches and reconcilePiReadback handle verified, unchanged, and superseded readbacks", () => {
  const payload = {
    model: "claude-sonnet-5.6",
    reasoningEffort: "medium",
    expectedVersion: "rev-1",
  };
  const updated = { ...sampleState, model: "claude-sonnet-5.6", reasoningEffort: "medium", version: "rev-2" };
  assert.equal(saveReceiptMatches(updated, payload), true);
  assert.equal(saveReceiptMatches({ ...updated, reasoningEffort: "low" }, payload), false);
  assert.equal(saveReceiptMatches({ ok: true }, payload), false);
  assert.equal(isPiConflict({ conflict: { error: "stale" } }), true);
  assert.equal(isPiConflict(updated), false);

  // Uncertain save where readback confirms server applied the requested values.
  const confirmed = reconcilePiReadback(sampleState, payload, updated, "The server could not confirm the change.");
  assert.equal(confirmed.verified, true);
  assert.deepEqual(confirmed.nextDraft, {});
  assert.equal(confirmed.error, "");
  assert.match(confirmed.status, /Readback verified PI is now set to claude-sonnet-5\.6 · Medium/);

  // Failed save where readback confirms server is still unchanged -> keeps staged draft for intentional retry.
  const unchanged = reconcilePiReadback(sampleState, payload, sampleState, "Jarvis returned HTTP 500.");
  assert.equal(unchanged.verified, false);
  assert.deepEqual(unchanged.nextDraft, {
    model: "claude-sonnet-5.6",
    reasoningEffort: "medium",
    baseVersion: "rev-1",
  });
  assert.match(unchanged.error, /still set to gpt-6\.3-astra · High/);

  // Failed save where readback shows server changed to another version -> clears stale draft.
  const elsewhere = { ...sampleState, model: "gemini-4.0-fast", reasoningEffort: "low", version: "rev-3" };
  const moved = reconcilePiReadback(sampleState, payload, elsewhere, "Jarvis returned HTTP 500.");
  assert.equal(moved.verified, false);
  assert.deepEqual(moved.nextDraft, {});
  assert.match(moved.error, /changed on the server to gemini-4\.0-fast · Low/);

  assert.match(friendlyPiError(new Error("Jarvis returned HTTP 404."), "fallback"), /not available on this server yet/);
  assert.match(friendlyPiError(new Error("Jarvis returned HTTP 404."), "fallback", "Chat"), /^Chat model settings/);
  assert.equal(buildPiSavePayload(sampleState, { model: "unknown.model" }, "Chat").reason,
    "Choose an available Chat model before saving.");
});

const background = {
  available: true,
  model: "claude-sonnet-5.6",
  reasoningEffort: "medium",
  version: "rev-1.e1",
  models: ["claude-sonnet-5.6"],
  reasoningEffortsByModel: { "claude-sonnet-5.6": ["low", "medium"] },
  health: { status: "ok", consecutiveFailures: 0, lastSuccessAt: "2026-12-25T06:00:00.000Z", lastFailureAt: null },
};

test("PI's own model shows only when the server offers one, and rejects a partial answer", () => {
  assert.equal(readPiBackgroundSettings({ available: false }), null);
  const read = readPiBackgroundSettings(background);
  assert.equal(read.model, "claude-sonnet-5.6");
  assert.equal(read.health, background.health);

  const unchosen = readPiBackgroundSettings({ ...background, model: null, reasoningEffort: null });
  assert.equal(unchosen.model, "");
  assert.equal(unchosen.reasoningEffort, "");
  const staged = stagePiModel(unchosen, {}, "claude-sonnet-5.6");
  assert.deepEqual(buildPiSavePayload(unchosen, stagePiEffort(unchosen, staged, "low"), "PI").payload,
    { model: "claude-sonnet-5.6", reasoningEffort: "low", expectedVersion: "rev-1.e1" });

  for (const invalid of [
    null,
    { ...background, available: undefined },
    { ...background, model: "" },
    { ...background, version: "" },
    { ...background, health: undefined },
    { ...background, health: { ...background.health, status: "fine" } },
    { ...background, health: { ...background.health, lastSuccessAt: 1 } },
  ]) {
    assert.throws(() => readPiBackgroundSettings(invalid), /incomplete PI settings response/);
  }
});

test("PI's health says why checks wait and never that quiet means working", () => {
  const time = () => "then";
  const text = (health, model = "claude-sonnet-5.6") =>
    describePiHealth({ ...background, model, health: { ...background.health, ...health } }, time);
  assert.equal(text({}), "Last answer then.");
  assert.match(text({ status: "degraded", reason: "no_model" }, ""), /No model chosen yet/);
  assert.match(text({ status: "degraded", reason: "no_model" }), /not offered now/);
  assert.match(text({ status: "degraded", reason: "model_not_priced" }), /no verified price/);
  assert.equal(text({ status: "degraded", reason: "failures", consecutiveFailures: 1, lastFailureAt: "x" }),
    "1 attempt has failed. Waiting changes are kept. Last failure then.");
  assert.match(text({ status: "degraded", reason: "failures", consecutiveFailures: 3 }), /^3 attempts in a row have failed/);
  assert.equal(text({ status: "unknown", lastSuccessAt: null }), "No answer from this model yet.");
});
