import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { workspaceRequest } from "../electron/workspace-request.mjs";
import {
  buildVoiceSavePayload,
  isVoiceConflict,
  isVoiceSettings,
  stageEnglishStyleReset,
  stageVoiceField,
} from "../src/ui/voice-settings.ts";
import { codexSourceReason } from "../src/ui/settings-fields.ts";

// Set JARVIS_CANDIDATE_REV to a backend revision (for example 0833340c0) to check the Windows wire against that revision's
// shared validators. They are read with `git show` into a temporary folder and never copied into the repository.
const rev = process.env.JARVIS_CANDIDATE_REV;
const skip = rev ? false : "set JARVIS_CANDIDATE_REV to check against a backend revision";

const show = path => execFileSync("git", ["show", `${rev}:${path}`], { encoding: "utf8", maxBuffer: 8 << 20 });

const REV = "a".repeat(64);
const NEXT = "b".repeat(64);
const v1 = (over = {}) => ({
  scope: "windows", revision: REV, voice: "cedar", turnDetectionEagerness: "auto", startupGreetingEnabled: true,
  noiseReduction: "near_field", interruptResponse: true, speed: 1, appliesTo: "next_session",
  options: { voices: ["cedar", "marin"], turnDetectionEagerness: ["auto", "low"], noiseReduction: ["near_field", "off"], speed: { min: 0.25, max: 1.5, step: 0.05 }, interruptResponse: true },
  ...over,
});
const v2 = (over = {}) => v1({ englishStyle: "natural", ...over, options: { ...v1().options, englishStyle: ["natural", "british_masculine"], ...(over.options ?? {}) } });

test("Windows voice wire matches the shared validators of the candidate backend", { skip }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "jarvis-candidate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "voice-settings.mjs");
  writeFileSync(file, show("packages/contracts/src/voice-settings.js"));
  const c = await import(pathToFileURL(file).href);

  // State: what the candidate returns, Windows accepts; Windows never accepts another scope.
  assert.equal(c.isVoiceSettingsResponse(v1()), true);
  assert.equal(isVoiceSettings(v1()), true);
  assert.equal(c.isVoiceSettingsResponseV2(v2()), true);
  assert.equal(isVoiceSettings(v2()), true);
  assert.equal(c.isVoiceSettingsResponseV2(v2({ scope: "shared" })), true);
  assert.equal(isVoiceSettings(v2({ scope: "shared" })), false);
  assert.equal(c.isVoiceSettingsResponse(v2()), false, "v1 stays strict about englishStyle");

  // Reads name the exact scope and version.
  assert.equal(workspaceRequest("voiceSettings", { version: 2 }).path, "/settings/voice?scope=windows&version=2");
  assert.equal(workspaceRequest("voiceSettings", { version: 1 }).path, "/settings/voice?scope=windows");

  // Saves: the body Windows builds is what the candidate accepts, on the negotiated version only.
  const body = input => workspaceRequest("saveVoiceSettings", input).body;
  const pick = stageVoiceField(v2(), {}, "englishStyle", "british_masculine");
  const styled = buildVoiceSavePayload(v2(), pick).payload;
  assert.deepEqual(styled, { expectedRevision: REV, version: 2, englishStyle: "british_masculine" });
  assert.equal(c.isVoiceSettingsPatchV2(body(styled)), true);
  assert.equal(c.isVoiceSettingsPatch(body(styled)), false, "a v1 route rejects englishStyle");

  const reset = buildVoiceSavePayload(v2(), stageEnglishStyleReset(v2(), {})).payload;
  assert.deepEqual(reset, { expectedRevision: REV, version: 2, englishStyle: null });
  assert.equal(c.isVoiceSettingsPatchV2(body(reset)), true, "explicit reset is a valid v2 patch");
  assert.equal(c.isVoiceSettingsPatch({ expectedRevision: REV, voice: "cedar", englishStyle: null }), false);

  const six = { expectedRevision: REV, voice: "marin", speed: 1.25, turnDetectionEagerness: "low", noiseReduction: "off", interruptResponse: false, startupGreetingEnabled: false };
  assert.equal(c.isVoiceSettingsPatch(body(six)), true);
  assert.equal(c.isVoiceSettingsPatchV2(body({ ...six, version: 2 })), true);
  assert.equal(workspaceRequest("saveVoiceSettings", { ...six, version: 2 }).path, "/settings/voice?scope=windows&version=2");
  assert.equal(workspaceRequest("saveVoiceSettings", six).path, "/settings/voice?scope=windows");
  assert.throws(() => workspaceRequest("saveVoiceSettings", { expectedRevision: REV, englishStyle: null }));

  // The real 409 body, wrapped as the owner service does, is a conflict whose `current` is a valid v2 state.
  const server409 = { error: "voice_settings_changed", message: "Voice settings changed since you loaded them. Refresh and try again.", current: v2({ revision: NEXT, voice: "marin" }) };
  const wrapped = { conflict: server409 };
  assert.equal(isVoiceConflict(wrapped), true);
  assert.equal(c.isVoiceSettingsResponseV2(wrapped.conflict.current), true);
  assert.equal(isVoiceSettings(wrapped.conflict.current), true);
  assert.equal(isVoiceConflict(v2()), false);

  // The Codex cause codes Windows understands are exactly the ones the candidate backend can publish.
  const source = show("apps/backend/src/core/codex-model-catalog.ts");
  const listed = /codexSourceUnavailableReasons\s*=\s*\[([^\]]*)\]/u.exec(source)?.[1].match(/'([a-z_]+)'/gu)?.map(s => s.slice(1, -1));
  assert.ok(listed?.length, "reason list not found in the candidate");
  for (const reason of listed) assert.equal(codexSourceReason({ settings: {}, options: { codexSource: { status: "unavailable", reason } } }), reason);
  assert.equal(codexSourceReason({ settings: {}, options: { codexSource: { status: "unavailable", reason: "other" } } }), undefined);

  // codexSource is part of the /settings options, only when the catalogue has no Codex list. /models never carries Codex keys.
  const settings = show("apps/backend/src/core/settings.ts");
  assert.match(settings, /\.\.\.\(!catalogue\.codex && catalogue\.codexReasonCode\s*\?\s*\{ codexSource: \{ status: 'unavailable', reason: catalogue\.codexReasonCode \} as const \}\s*:\s*\{\}\)/u);
  const models = /const payload: ModelCatalogue = \{([^}]*)\}/u.exec(settings)?.[1] ?? "";
  assert.ok(models.includes("source:") && models.includes("deployments:") && !/codex/iu.test(models), "/models payload is source, deployments and reason only");
});
