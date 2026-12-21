import test from "node:test";
import assert from "node:assert/strict";
import {
  buildPiSavePayload,
  effectivePiSelection,
  effortsForPiModel,
  friendlyPiError,
  isPiConflict,
  isPiSettings,
  modelsForPi,
  reconcilePiReadback,
  saveReceiptMatches,
  stagePiEffort,
  stagePiModel,
} from "../src/ui/pi-settings.ts";

const sampleState = {
  model: "gpt-6.3-astra",
  reasoningEffort: "high",
  version: "rev-1",
  models: ["gpt-6.3-astra", "claude-opus-5.5", "gemini-4.0-fast"],
  reasoningEffortsByModel: {
    "gpt-6.3-astra": ["medium", "high", "xhigh"],
    "claude-opus-5.5": ["low", "medium"],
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
  assert.deepEqual(modelsForPi(sampleState), ["gpt-6.3-astra", "claude-opus-5.5", "gemini-4.0-fast"]);
  assert.deepEqual(effortsForPiModel(sampleState, "gpt-6.3-astra"), ["medium", "high", "xhigh"]);
  assert.deepEqual(effortsForPiModel(sampleState, "claude-opus-5.5"), ["low", "medium"]);
  assert.deepEqual(effortsForPiModel(sampleState, "unknown.model"), []);
  assert.deepEqual(effortsForPiModel(sampleState, "toString"), []);
  assert.deepEqual(effortsForPiModel(sampleState, "constructor"), []);
});

test("staging a model with incompatible reasoning effort requires explicit effort selection without auto-defaults", () => {
  // Switching from gpt-6.3-astra (high) to claude-opus-5.5 (low, medium) clears effort instead of auto-picking.
  const afterModel = stagePiModel(sampleState, {}, "claude-opus-5.5");
  assert.deepEqual(afterModel, {
    model: "claude-opus-5.5",
    reasoningEffort: "",
    baseVersion: "rev-1",
  });
  const incomplete = buildPiSavePayload(sampleState, afterModel);
  assert.equal(incomplete.payload, undefined);
  assert.match(incomplete.reason ?? "", /Choose a reasoning effort supported by claude-opus-5\.5/);

  // Explicit effort selection enables saving both model and effort together with expectedVersion.
  const afterEffort = stagePiEffort(sampleState, afterModel, "medium");
  assert.deepEqual(buildPiSavePayload(sampleState, afterEffort), {
    payload: {
      model: "claude-opus-5.5",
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
    model: "claude-opus-5.5",
    reasoningEffort: "medium",
    expectedVersion: "rev-1",
  };
  const updated = { ...sampleState, model: "claude-opus-5.5", reasoningEffort: "medium", version: "rev-2" };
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
  assert.match(confirmed.status, /Readback verified PI is now set to claude-opus-5\.5 · Medium/);

  // Failed save where readback confirms server is still unchanged -> keeps staged draft for intentional retry.
  const unchanged = reconcilePiReadback(sampleState, payload, sampleState, "Jarvis returned HTTP 500.");
  assert.equal(unchanged.verified, false);
  assert.deepEqual(unchanged.nextDraft, {
    model: "claude-opus-5.5",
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
});
