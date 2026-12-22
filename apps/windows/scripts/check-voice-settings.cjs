const { app, BrowserWindow } = require("electron");
const { mkdtempSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

app.setPath("userData", mkdtempSync(join(tmpdir(), "jarvis-voice-settings-check-")));
app.disableHardwareAcceleration();
const deadline = setTimeout(() => {
  console.error("Voice settings check timed out");
  app.exit(1);
}, 50000);

void app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1280,
    height: 920,
    useContentSize: true,
    show: false,
    webPreferences: {
      offscreen: true,
      backgroundThrottling: false,
      sandbox: true,
      contextIsolation: true,
    },
  });
  const wc = win.webContents;
  wc.setFrameRate(30);
  const { workspaceRequest } = await import("../electron/workspace-request.mjs");
  const { strict: assert } = require("node:assert");

  // Verify exact GET/PATCH query string and unscoped/wrong-scope rejection directly on workspaceRequest.
  assert.deepEqual(workspaceRequest("voiceSettings", {}), { method: "GET", path: "/settings/voice?scope=windows" });
  assert.deepEqual(workspaceRequest("voiceSettings", { fresh: true }), {
    method: "GET",
    path: "/settings/voice?scope=windows",
    headers: { "Cache-Control": "no-cache" },
  });
  assert.throws(() => workspaceRequest("voiceSettings", { scope: "shared" }), /Invalid voice settings request/);
  assert.throws(
    () => workspaceRequest("saveVoiceSettings", { expectedRevision: "a".repeat(64), scope: "shared", voice: "cedar" }),
    /Invalid voice settings/
  );

  await win.loadURL("http://127.0.0.1:" + (process.env.JARVIS_PREVIEW_PORT || 5178) + "/");
  const recorded = await wc.executeJavaScript(`(async () => { try {
    const dep = name => performance.getEntriesByType("resource").find(r => r.name.includes("/deps/" + name + ".js"))?.name;
    const { default: React } = await import(dep("react"));
    const { default: dom } = await import(dep("react-dom_client"));
    const { DesktopSettings } = await import("/src/ui/DesktopSettings.tsx");
    const { settingsDraft } = await import("/src/ui/settingsDraft.ts");
    const { devicePreferences, voiceCaptions } = await import("/src/ui/device-preferences.ts");

    const hexRev = n => n.toString(16).padStart(64, "0");
    const makeVoiceState = (overrides = {}) => ({
      scope: "windows",
      revision: hexRev(1),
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
      ...overrides,
    });

    let voiceState = makeVoiceState();
    let voiceReadMode = "ok";
    let voiceSaveMode = "ok";
    let includeRuntimeRoles = true;
    let minimizeOnStart = false;
    const voiceReads = [];
    const voiceWrites = [];
    const generalWrites = [];
    let pcState = {
      installed: true,
      running: true,
      connected: true,
      extension: false,
      controlPaused: false,
      chrome: false,
      wakeWord: false,
      listening: false,
      wakeWordModelPath: "",
    };

    const settingsReport = () => ({
      settings: {
        voice: { minimizeWindowsOnVoiceStart: minimizeOnStart },
      },
      credentials: [],
      options: includeRuntimeRoles
        ? {
            runtimeRoles: {
              voice: {
                readOnly: true,
                deployed: true,
                activeDeployment: "gpt-realtime-voice-synthetic",
                configuredDeployment: "gpt-realtime-voice-synthetic",
              },
              transcription: {
                readOnly: true,
                deployed: true,
                activeDeployment: "gpt-4o-transcribe-synthetic",
                configuredDeployment: "gpt-4o-transcribe-synthetic",
              },
            },
          }
        : {},
    });

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        enumerateDevices: async () => [
          { kind: "audioinput", deviceId: "mic-1", label: "Synthetic Studio Mic" },
          { kind: "audiooutput", deviceId: "spk-1", label: "Synthetic Desk Speakers" },
        ],
        addEventListener() {},
        removeEventListener() {},
      },
    });

    window.jarvisWindow = {
      dictationLanguages: async () => ["mul", "en-US", "da-DK"],
      pcSettings: async () => ({ ...pcState }),
      onPcState: () => () => {},
      changePcSettings: async patch => {
        pcState = { ...pcState, ...patch };
        return { ...pcState };
      },
      workspace: async (op, input = {}) => {
        if (op === "settings") return settingsReport();
        if (op === "saveSettings") {
          generalWrites.push(input);
          if (typeof input?.voice?.minimizeWindowsOnVoiceStart === "boolean") {
            minimizeOnStart = input.voice.minimizeWindowsOnVoiceStart;
          }
          return settingsReport();
        }
        if (op === "voiceSettings") {
          voiceReads.push(input);
          if (voiceReadMode === "404") return { refused: { status: 404, message: "" } };
          // An older server: it refuses version 3 with its legacy unsupported-version error, and the version 2 route is missing too, so only the exact version 1 read answers.
          if (voiceReadMode === "legacy-chain") {
            if (input.version === 3) return { refused: { status: 400, message: "version must be 1 or 2, and version 2 requires scope=windows" } };
            if (input.version === 2) return { refused: { status: 404, message: "" } };
          }
          // A 400 that is not the legacy text is a failure, not an older server.
          if (voiceReadMode === "other-400") return { refused: { status: 400, message: "version must be 1, 2 or 3; version 2 and 3 require scope=windows" } };
          if (voiceReadMode === "malformed") return { scope: "windows", revision: "bad", voice: "marin" };
          if (voiceReadMode === "missing-scope") {
            const { scope: _omitted, ...unscoped } = structuredClone(voiceState);
            return unscoped;
          }
          if (voiceReadMode === "wrong-scope-shared") {
            return { ...structuredClone(voiceState), scope: "shared" };
          }
          if (voiceReadMode === "wrong-scope-iphone") {
            return { ...structuredClone(voiceState), scope: "iphone" };
          }
          return structuredClone(voiceState);
        }
        if (op === "saveVoiceSettings") {
          voiceWrites.push(input);
          input = (({ version: _v, ...rest }) => rest)(input);
          if (voiceSaveMode === "ok") {
            const { expectedRevision: _ignored, ...changes } = input;
            // The server resolves an explicit reset to its default and returns the resolved value.
            if (changes.englishStyle === null) changes.englishStyle = "british_masculine";
            voiceState = makeVoiceState({ ...voiceState, ...changes, revision: hexRev(voiceWrites.length + 1) });
            return structuredClone(voiceState);
          }
          if (voiceSaveMode === "conflict-v2-real") {
            // The exact 409 body of the candidate route, wrapped by the owner service as { conflict: body }.
            voiceState = makeVoiceState({ ...voiceState, revision: hexRev(98), voice: "echo", englishStyle: "natural" });
            return { conflict: { error: "voice_settings_changed", message: "Voice settings changed since you loaded them. Refresh and try again.", current: structuredClone(voiceState) } };
          }
          if (voiceSaveMode === "conflict") {
            voiceState = makeVoiceState({
              revision: hexRev(99),
              voice: "echo",
              speed: 0.9,
              turnDetectionEagerness: "high",
            });
            return { conflict: { error: "revision_mismatch" } };
          }
          if (voiceSaveMode === "conflict-wrong-scope") {
            voiceReadMode = "wrong-scope-iphone";
            return { conflict: { error: "revision_mismatch" } };
          }
          if (voiceSaveMode === "500") {
            throw Error("Jarvis returned HTTP 500.");
          }
          if (voiceSaveMode === "422") {
            // The exact 422 body of the route: the model it refused and the profile as the server holds it, wrapped by the owner service as a refusal.
            voiceState = makeVoiceState({
              ...voiceState,
              revision: hexRev(601),
              options: { ...voiceState.options, voiceModels: [{ id: "realtime", available: true }, { id: "live", available: false }] },
            });
            return { refused: { status: 422, message: "voice_model_unavailable", model: "live", current: structuredClone(voiceState) } };
          }
          if (voiceSaveMode === "conflict-v3-newer-model") {
            // Another device chose Live 1.2 after this page read the profile: the exact 409 body of the route carries the newer profile.
            voiceState = makeVoiceState({ ...voiceState, revision: hexRev(701), voiceModel: "live" });
            return { conflict: { error: "voice_settings_changed", message: "Voice settings changed since you loaded them. Refresh and try again.", current: structuredClone(voiceState) } };
          }
          if (voiceSaveMode === "conflict-v3-revision-only") {
            // Another device (for example the iPhone scope) saved meanwhile: the revision is one hash across devices, so the 409 carries the same Windows fields on a newer revision.
            voiceState = makeVoiceState({ ...voiceState, revision: hexRev(901) });
            return { conflict: { error: "voice_settings_changed", message: "Voice settings changed since you loaded them. Refresh and try again.", current: structuredClone(voiceState) } };
          }
          if (voiceSaveMode === "uncertain-applied") {
            const { expectedRevision: _ignored, ...changes } = input;
            voiceState = makeVoiceState({ ...voiceState, ...changes, revision: hexRev(100 + voiceWrites.length) });
            return { ok: true };
          }
          if (voiceSaveMode === "wrong-scope-receipt") {
            // Receipt echoes wrong scope ("shared") even with matching fields; Windows profile itself stays unchanged.
            const { expectedRevision: _ignored, ...changes } = input;
            return { ...makeVoiceState({ ...voiceState, ...changes, revision: hexRev(200) }), scope: "shared" };
          }
          if (voiceSaveMode === "missing-scope-readback") {
            voiceReadMode = "missing-scope";
            return { ok: true };
          }
          throw Error("Unexpected save mode " + voiceSaveMode);
        }
        throw Error("Unexpected workspace op: " + op);
      },
    };

    const controller = {
      account: { name: "sample" },
      settingsBaseline: {},
      drafts: { settings: settingsDraft({}), pi: settingsDraft({}), voice: settingsDraft({}) },
    };
    const host = document.createElement("div");
    host.style.cssText = "position:fixed;inset:0;display:flex;background:var(--surface, #191b1e);z-index:10000";
    document.body.append(host);
    const root = dom.createRoot(host);
    const mount = key => root.render(React.createElement(DesktopSettings, { controller, key }));
    const wait = async f => {
      for (let i = 0; i < 160; i++) {
        if (f()) return;
        await new Promise(r => setTimeout(r, 25));
      }
      throw Error("Timeout waiting for condition");
    };
    const find = s => host.querySelector(s);
    const button = (name, allowDisabled = false) =>
      [...host.querySelectorAll("button")].find(b => b.innerText.trim() === name && (allowDisabled || !b.disabled));
    const press = async name => {
      let el;
      await wait(() => (el = button(name)));
      el.click();
    };
    const remount = async key => {
      mount(key);
      await new Promise(r => setTimeout(r, 80));
    };
    const setSelect = (name, value) => {
      const el = find(\`select[name="\${name}"]\`);
      if (!el) throw Error("Missing select " + name);
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(el, value);
      el.dispatchEvent(new Event("change", { bubbles: true }));
    };
    const setRange = (name, value) => {
      const el = find(\`input[type="range"][name="\${name}"]\`);
      if (!el) throw Error("Missing range " + name);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, String(value));
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    };
    const clickToggle = name => {
      const el = find(\`input[type="checkbox"][name="\${name}"]\`);
      if (!el) throw Error("Missing toggle " + name);
      el.click();
    };

    const assertLayoutHealthy = mode => {
      document.documentElement.dataset.theme = mode;
      const pane = find(".jv-settings__body");
      if (!pane) throw Error("Missing settings body in " + mode);
      if (pane.scrollWidth > pane.clientWidth + 2) {
        throw Error("Horizontal overflow in Settings > Voice (" + mode + "): " + pane.scrollWidth + " > " + pane.clientWidth);
      }
      for (const selector of ['select[name="voice.voice"]', 'input[name="voice.speed"]', 'select[name="voice.turnDetectionEagerness"]', 'select[name="voice.noiseReduction"]', 'input[name="voice.interruptResponse"]', 'input[name="voice.startupGreetingEnabled"]', 'input[name="local.voiceVolume"]', 'input[name="local.voiceCaptions"]']) {
        const el = find(selector);
        if (!el) throw Error("Missing control " + selector + " in " + mode);
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) throw Error("Control collapsed: " + selector + " in " + mode);
      }
    };

    // 1. Open Settings > Voice, check dark & light layout, verify Marin stays active (no implicit change) and all advertised controls + read-only runtime models appear.
    document.documentElement.dataset.theme = "dark";
    mount(1);
    await press("Voice");
    await wait(() => find('[data-voice-settings="ready"]'));
    assertLayoutHealthy("dark");
    assertLayoutHealthy("light");
    document.documentElement.dataset.theme = "dark";

    const voiceRegion = find('[data-voice-settings="ready"]');
    const paneText = host.textContent || "";
    if (!paneText.includes("This PC audio") || !paneText.includes("Captions and dictation") || !paneText.includes("Applies from your next Windows Voice session")) {
      throw Error("Missing Windows profile vs PC-only hardware distinction");
    }
    if (/gpt-realtime-voice-synthetic|gpt-4o-transcribe-synthetic/.test(paneText)) {
      throw Error("Voice repeats the model assignments that belong to Models");
    }
    if (find('select[name="voice.voice"]').value !== "marin") {
      throw Error("Client made an implicit voice change instead of preserving Marin");
    }
    const voiceOptions = [...find('select[name="voice.voice"]').options].filter(o => !o.disabled).map(o => o.value);
    if (voiceOptions.join() !== "cedar,marin,ash,echo") {
      throw Error("Did not expose all advertised voices: " + voiceOptions.join());
    }
    if (voiceWrites.length !== 0) throw Error("Unexpected write on load");
    const absentStyle = find('[data-voice-settings="ready"]').textContent || "";
    if (!/English delivery/.test(absentStyle) || !/Unavailable/.test(absentStyle) || find('[aria-label="English delivery"]')) {
      throw Error("A server without englishStyle must show English delivery as unavailable, not editable");
    }

    // 2. Stage Cedar + speed (separate from pause) + pause + noise reduction + interruptions + greeting -> check dirty badge -> ONE partial PATCH with expectedRevision.
    setSelect("voice.voice", "cedar");
    setRange("voice.speed", 1.15);
    setSelect("voice.turnDetectionEagerness", "low");
    setSelect("voice.noiseReduction", "far_field");
    clickToggle("voice.interruptResponse");
    clickToggle("voice.startupGreetingEnabled");
    await wait(() => find('button.jv-menu-row.is-active')?.getAttribute("data-count") === "6");
    if (voiceWrites.length !== 0) throw Error("Auto-saved before explicit Save");
    if (!/6 unsaved changes/.test(voiceRegion.textContent || "")) {
      throw Error("Active vs staged state not clearly distinguished");
    }
    await press("Save voice settings");
    await wait(() => voiceWrites.length === 1 && (voiceRegion.textContent || "").includes("Cedar") && (voiceRegion.textContent || "").includes("1.15×"));
    const expectedFirstPatch = {
      expectedRevision: hexRev(1),
      voice: "cedar",
      speed: 1.15,
      turnDetectionEagerness: "low",
      noiseReduction: "far_field",
      interruptResponse: false,
      startupGreetingEnabled: false,
    };
    if (JSON.stringify(voiceWrites[0]) !== JSON.stringify(expectedFirstPatch)) {
      throw Error("Unexpected first voice PATCH payload: " + JSON.stringify(voiceWrites[0]));
    }
    if (Object.keys(controller.drafts.voice.get()).length !== 0) throw Error("Draft not cleared after confirmed save");

    // 3. Single-field partial PATCH sends ONLY the changed field + expectedRevision.
    setSelect("voice.voice", "ash");
    await press("Save voice settings");
    await wait(() => voiceWrites.length === 2 && (voiceRegion.textContent || "").includes("Ash"));
    if (JSON.stringify(voiceWrites[1]) !== JSON.stringify({ expectedRevision: hexRev(2), voice: "ash" })) {
      throw Error("Partial PATCH included unchanged fields: " + JSON.stringify(voiceWrites[1]));
    }

    // 4. 409 Conflict -> fresh readback, clears stale draft, shows conflict alert, ZERO retries.
    voiceSaveMode = "conflict";
    setSelect("voice.voice", "cedar");
    const readsBeforeConflict = voiceReads.length;
    await press("Save voice settings");
    await wait(() => voiceRegion.querySelector(".voice-conflict"));
    if (voiceWrites.length !== 3) throw Error("409 conflict triggered retry");
    if (voiceReads.length !== readsBeforeConflict + 1 || !voiceReads.at(-1).fresh) {
      throw Error("409 conflict did not trigger fresh GET /settings/voice?scope=windows");
    }
    if (!(voiceRegion.textContent || "").includes("Echo")) throw Error("409 refresh did not update active voice");
    if (Object.keys(controller.drafts.voice.get()).length !== 0) throw Error("409 did not clear stale draft");

    // 5a. HTTP 500 -> fresh readback confirms server unchanged, preserves staged draft, ZERO retries.
    voiceSaveMode = "500";
    setSelect("voice.voice", "cedar");
    setRange("voice.speed", 1.1);
    const readsBefore500 = voiceReads.length;
    await press("Save voice settings");
    await wait(() => voiceRegion.querySelector('[role="alert"]')?.textContent?.includes("still set to Echo"));
    if (voiceWrites.length !== 4) throw Error("500 error triggered retry");
    if (voiceReads.length !== readsBefore500 + 1 || !voiceReads.at(-1).fresh) {
      throw Error("500 error did not trigger fresh readback");
    }
    if (find('select[name="voice.voice"]').value !== "cedar") {
      throw Error("500 with unchanged server lost staged voice selection");
    }

    // 5b. Uncertain malformed 200 receipt where server actually applied -> readback confirms real state, ZERO retries.
    voiceSaveMode = "uncertain-applied";
    const readsBeforeUncertain = voiceReads.length;
    await press("Save voice settings");
    await wait(() => voiceRegion.querySelector('[role="status"]')?.textContent?.includes("Readback verified Windows voice profile"));
    if (voiceWrites.length !== 5) throw Error("Uncertain receipt triggered retry");
    if (voiceReads.length !== readsBeforeUncertain + 1 || !voiceReads.at(-1).fresh) {
      throw Error("Uncertain receipt did not trigger fresh readback");
    }
    if (!(voiceRegion.textContent || "").includes("Cedar") || !(voiceRegion.textContent || "").includes("1.1×")) {
      throw Error("Readback did not adopt verified applied state");
    }

    // 5c. Wrong scope ("shared") on PATCH save receipt -> receipt rejected, fresh readback runs, NO false saved status, ZERO retries.
    voiceSaveMode = "wrong-scope-receipt";
    setSelect("voice.voice", "ash");
    const readsBeforeWrongReceipt = voiceReads.length;
    await press("Save voice settings");
    await wait(() => voiceRegion.querySelector('[role="alert"]')?.textContent?.includes('echoed scope "shared" instead of "windows"'));
    if (voiceWrites.length !== 6) throw Error("Wrong-scope receipt triggered retry");
    if (voiceReads.length !== readsBeforeWrongReceipt + 1 || !voiceReads.at(-1).fresh) {
      throw Error("Wrong-scope receipt did not trigger fresh readback");
    }
    if (voiceRegion.querySelector('[role="status"]')) {
      throw Error("Wrong-scope receipt falsely reported saved status");
    }

    // 5d. Missing scope on readback after uncertain save -> edits immediately disabled, NO false saved status, ZERO retries.
    voiceSaveMode = "missing-scope-readback";
    const writesBeforeMissingReadback = voiceWrites.length;
    await press("Save voice settings");
    await wait(() => find('[data-voice-settings="unavailable"] [role="alert"]')?.textContent?.includes('missing scope "windows"'));
    if (voiceWrites.length !== writesBeforeMissingReadback + 1) throw Error("Missing-scope readback triggered retry");
    if (find('select[name="voice.voice"]')) throw Error("Edits stayed enabled after missing-scope readback");

    // 5e. Wrong scope ("iphone") on 409 conflict readback -> edits immediately disabled, ZERO retries.
    voiceReadMode = "ok";
    voiceSaveMode = "conflict-wrong-scope";
    await press("Retry");
    await wait(() => find('[data-voice-settings="ready"]'));
    setSelect("voice.voice", "echo");
    const writesBeforeConflictWrongScope = voiceWrites.length;
    await press("Save voice settings");
    await wait(() => find('[data-voice-settings="unavailable"] [role="alert"]')?.textContent?.includes('scope "iphone" instead of "windows"'));
    if (voiceWrites.length !== writesBeforeConflictWrongScope + 1) throw Error("409 wrong-scope readback triggered retry");
    if (find('select[name="voice.voice"]')) throw Error("Edits stayed enabled after 409 wrong-scope readback");

    // 5f. Missing scope and wrong scope ("shared") on initial GET -> edits never enabled, PC controls still work.
    voiceReadMode = "missing-scope";
    voiceSaveMode = "ok";
    await remount(20);
    await press("Voice");
    await wait(() => find('[data-voice-settings="unavailable"] [role="alert"]')?.textContent?.includes('missing scope "windows"'));
    if (find('select[name="voice.voice"]') || find('input[name="voice.speed"]')) {
      throw Error("Missing-scope GET enabled editable voice controls");
    }
    if (!find('select[name="local.microphone"]')) {
      throw Error("Missing-scope GET hid local PC microphone control");
    }

    voiceReadMode = "wrong-scope-shared";
    await remount(21);
    await press("Voice");
    await wait(() => find('[data-voice-settings="unavailable"] [role="alert"]')?.textContent?.includes('scope "shared" instead of "windows"'));
    if (find('select[name="voice.voice"]') || find('input[name="voice.speed"]')) {
      throw Error("Wrong-scope GET enabled editable voice controls");
    }
    if (!find('select[name="local.microphone"]')) {
      throw Error("Wrong-scope GET hid local PC microphone control");
    }

    // 6. Unsupported options (speed: null, interruptResponse: false, single voice): NO editable controls, NO fake saves.
    voiceReadMode = "ok";
    voiceState = makeVoiceState({
      revision: hexRev(50),
      voice: "marin",
      options: {
        voices: ["marin"],
        turnDetectionEagerness: ["medium"],
        noiseReduction: ["near_field"],
        speed: null,
        interruptResponse: false,
      },
    });
    voiceSaveMode = "ok";
    await remount(2);
    await press("Voice");
    await wait(() => find('[data-voice-settings="ready"]'));
    if (find('select[name="voice.voice"]')) throw Error("Single-voice server should not show fake voice picker");
    if (find('input[name="voice.speed"]')) throw Error("Unsupported speed: null rendered an editable slider");
    if (find('input[name="voice.interruptResponse"]')) throw Error("Unsupported interruptResponse: false rendered an editable toggle");
    if (find('select[name="voice.turnDetectionEagerness"]')) throw Error("Single eagerness option rendered an editable select");
    if (find('select[name="voice.noiseReduction"]')) throw Error("Single noise option rendered an editable select");
    const constrainedText = find('[data-voice-settings="ready"]').textContent || "";
    if (!constrainedText.includes("Not adjustable")) {
      throw Error("Missing honest read-only notice for unsupported voice controls");
    }

    // 7. PC-only local controls work immediately and independently (mic, speaker, volume, captions, dictation, wake word disabled cleanly).
    await wait(() => find('select[name="local.microphone"] option[value="mic-1"]'));
    setSelect("local.microphone", "mic-1");
    setSelect("local.speaker", "spk-1");
    setRange("local.voiceVolume", 65);
    clickToggle("local.voiceCaptions");
    setSelect("local.language", "da-DK");
    await wait(() => devicePreferences().microphone === "mic-1" && devicePreferences().speaker === "spk-1" && devicePreferences().voiceVolume === 65 && voiceCaptions() === false && devicePreferences().language === "da-DK");
    if (!find('input[name="local.wakeWord"]')?.disabled) {
      throw Error("Wake word should stay disabled when wakeWordModelPath is empty");
    }

    // 8. Old/missing server (404) + missing runtime metadata -> honest unavailable state, while Minimize windows & PC controls still work.
    voiceReadMode = "404";
    const readsBefore404 = voiceReads.length;
    includeRuntimeRoles = false;
    controller.drafts.voice.set({});
    controller.drafts.settings.set({});
    await remount(3);
    await press("Voice");
    await wait(() => find('[data-voice-settings="unavailable"]'));
    if (!(find('[data-voice-settings="unavailable"] [role="alert"]')?.textContent || "").includes("does not offer Windows voice settings")) {
      throw Error("Missing 404 unavailable alert");
    }
    if (!/Retry/.test(find('[data-voice-settings="unavailable"]').textContent || "")) throw Error("Unavailable state has no Retry");
    if (/[/]settings[/]voice|scope=windows/.test(host.textContent || "")) throw Error("Unavailable state leaked a raw route");
    if (find('select[name="voice.voice"]')) throw Error("Windows voice picker rendered despite 404");
    if (voiceReads.slice(readsBefore404).map(r => r.version).join() !== "3") {
      throw Error("A 404 on v3 is a failure, not an older server: it must not step down or guess: " + JSON.stringify(voiceReads.slice(readsBefore404)));
    }
    const minimizeRow = [...host.querySelectorAll("label.jv-setrow")].find(l => l.textContent?.includes("Minimize windows when voice starts"));
    const minimizeToggle = minimizeRow?.querySelector('input[type="checkbox"]');
    if (!minimizeToggle) throw Error("Minimize windows toggle missing on 404 fallback");
    minimizeToggle.click();
    await press("Save changes");
    await wait(() => generalWrites.length === 1 && minimizeOnStart === true);

    // 8b. Only the legacy unsupported-version refusal marks an older server: it steps down to v2 and then to exactly one v1 read, and the page shows that profile.
    voiceReadMode = "legacy-chain";
    const readsBeforeLegacy = voiceReads.length;
    await remount(30);
    await press("Voice");
    await wait(() => find('[data-voice-settings="ready"]'));
    if (voiceReads.slice(readsBeforeLegacy).map(r => r.version).join() !== "3,2,1") {
      throw Error("The legacy refusal did not step down through v2 to exactly one v1 read: " + JSON.stringify(voiceReads.slice(readsBeforeLegacy)));
    }
    if (!find('[data-voice-settings="ready"]')?.textContent?.includes("This server offers no Voice model choice right now. Realtime 2.1 is the available choice, and your saved choice is not changed.")) {
      throw Error("An older server must say Realtime 2.1 is the available choice and that the saved choice is not changed");
    }
    if (find('[data-voice-settings="ready"] [aria-label="Voice model"]')) throw Error("An older server must not offer a Voice model control");

    // 8c. A different 400 (even about the version) is a failure: no step-down, an honest unavailable state.
    voiceReadMode = "other-400";
    const readsBeforeOther400 = voiceReads.length;
    await remount(31);
    await press("Voice");
    await wait(() => find('[data-voice-settings="unavailable"] [role="alert"]'));
    if (voiceReads.slice(readsBeforeOther400).map(r => r.version).join() !== "3") throw Error("A non-legacy 400 stepped down");
    if (find('select[name="voice.voice"]')) throw Error("Voice picker rendered after a non-legacy 400");

    // 9. Malformed 200 payload -> honest unavailable state, no crash.
    voiceReadMode = "malformed";
    await remount(4);
    await press("Voice");
    await wait(() => find('[data-voice-settings="unavailable"] [role="alert"]')?.textContent?.includes("incomplete Windows voice settings response"));

    // 9b. Version 2 server: English delivery sits beside Voice, is never assumed active before the read, never written automatically, and saves on the v2 wire.
    voiceReadMode = "ok";
    voiceSaveMode = "ok";
    includeRuntimeRoles = true;
    voiceState = makeVoiceState({
      revision: hexRev(300),
      englishStyle: "british_masculine",
      options: { ...makeVoiceState().options, englishStyle: ["natural", "british_masculine"] },
    });
    controller.drafts.voice.set({});
    const writesBeforeV2 = voiceWrites.length;
    await remount(5);
    await press("Voice");
    await wait(() => find('[data-voice-settings="ready"]'));
    const styleGroup = find('[aria-label="English delivery"]');
    const styleButtons = [...(styleGroup?.querySelectorAll("button") ?? [])];
    if (styleButtons.map(b => b.textContent).join() !== "Natural,British male") throw Error("English delivery choices missing: " + styleButtons.map(b => b.textContent).join());
    if (styleButtons.find(b => b.getAttribute("aria-pressed") === "true")?.textContent !== "British male") throw Error("Server's English delivery was not shown as active");
    const styleRow = styleGroup.closest(".jv-setrow");
    if (!/English only/.test(styleRow.textContent) || !/next Windows session/.test(styleRow.textContent) || !/not a guaranteed accent/.test(styleRow.textContent)) {
      throw Error("English delivery lacks the English-only, next-session and no-guarantee wording");
    }
    if (/british/i.test([...find('select[name="voice.voice"]').options].map(o => o.textContent).join())) throw Error("A base voice was labelled British");
    if (voiceWrites.length !== writesBeforeV2) throw Error("English delivery was written without Save");
    styleButtons.find(b => b.textContent === "Natural").click();
    await wait(() => find('[aria-label="English delivery"] [aria-pressed="true"]')?.textContent === "Natural");
    if (voiceWrites.length !== writesBeforeV2) throw Error("Choosing English delivery saved automatically");
    await press("Save voice settings");
    await wait(() => voiceWrites.length === writesBeforeV2 + 1 && (find('[data-voice-settings="ready"]')?.textContent || "").includes("Saved"));
    if (JSON.stringify(voiceWrites.at(-1)) !== JSON.stringify({ expectedRevision: hexRev(300), version: 2, englishStyle: "natural" })) {
      throw Error("Unexpected v2 PATCH payload: " + JSON.stringify(voiceWrites.at(-1)));
    }
    if (find('[aria-label="English delivery"] [aria-pressed="true"]')?.textContent !== "Natural") throw Error("Receipt did not keep Natural");

    // 9c. An explicit reset goes through Save as englishStyle:null and the receipt shows the resolved default; nothing is written before Save.
    const resetButton = () => [...document.querySelectorAll("button")].find(b => b.textContent.trim() === "Use default");
    if (!resetButton()) throw Error("Use default missing while English delivery differs from the default");
    const writesBeforeReset = voiceWrites.length;
    setSelect("voice.voice", "ash");
    resetButton().click();
    await wait(() => find('[aria-label="English delivery"] [aria-pressed="true"]')?.textContent === "British male");
    if (resetButton()) throw Error("Use default stayed after it was staged");
    if (voiceWrites.length !== writesBeforeReset) throw Error("Use default saved automatically");
    if (!document.body.textContent.includes("English → Default (British male)")) throw Error("Staged reset is not summarised");
    await press("Save voice settings");
    await wait(() => voiceWrites.length === writesBeforeReset + 1 && (find('[data-voice-settings="ready"]')?.textContent || "").includes("Saved"));
    const resetWrite = voiceWrites.at(-1);
    if (JSON.stringify(Object.keys(resetWrite).sort()) !== JSON.stringify(["englishStyle", "expectedRevision", "version", "voice"]) || resetWrite.englishStyle !== null || resetWrite.voice !== "ash" || resetWrite.version !== 2) {
      throw Error("Unexpected reset PATCH: " + JSON.stringify(resetWrite));
    }
    if (find('[aria-label="English delivery"] [aria-pressed="true"]')?.textContent !== "British male") throw Error("Receipt did not show the resolved default");
    if (resetButton()) throw Error("Use default offered when the default is already in effect");

    // 9d. The real 409 body carries the current profile: the page adopts it with no extra read, never replays the write, and stages again only the edit the server has not changed since.
    voiceSaveMode = "conflict-v2-real";
    setSelect("voice.voice", "cedar");
    const writesBeforeV2Conflict = voiceWrites.length;
    const readsBeforeV2Conflict = voiceReads.length;
    await press("Save voice settings");
    await wait(() => find('[data-voice-settings="ready"] .voice-conflict'));
    if (voiceWrites.length !== writesBeforeV2Conflict + 1) throw Error("v2 409 replayed the write");
    if (voiceReads.length !== readsBeforeV2Conflict) throw Error("A 409 that carries the current profile must not need another read");
    if (find('[aria-label="English delivery"] [aria-pressed="true"]')?.textContent !== "Natural") throw Error("v2 409 did not adopt the carried English delivery");
    if (Object.keys(controller.drafts.voice.get()).length !== 0) throw Error("v2 409 kept the older edit although the server holds a newer voice");
    if (!/Not staged again, because the server already holds a newer value/.test(find('[data-voice-settings="ready"] .voice-conflict')?.textContent || "")) throw Error("v2 409 did not say the older edit was dropped");
    voiceSaveMode = "ok";

    // 9e. Version 3 server (#2634): Voice model is the first row, shows what the server says, keeps Live 1.2 off with a reason while this app cannot start it,
    // stages a choice and writes it only through Save on the v3 wire, switches back the same way, and never starts a call from Settings.
    const modelButtons = () => [...(find('[aria-label="Voice model"]')?.querySelectorAll("button") ?? [])];
    const modelPressed = () => modelButtons().find(b => b.getAttribute("aria-pressed") === "true")?.textContent;
    const modelButton = name => modelButtons().find(b => b.textContent === name);
    const v3Options = live => ({
      ...makeVoiceState().options,
      englishStyle: ["natural", "british_masculine"],
      voiceModels: [{ id: "realtime", available: true }, { id: "live", available: live }],
    });
    voiceReadMode = "ok";
    voiceState = makeVoiceState({ revision: hexRev(400), englishStyle: "natural", voiceModel: "realtime", options: v3Options(true) });
    controller.drafts.voice.set({});
    const writesBeforeV3 = voiceWrites.length;
    await remount(6);
    await press("Voice");
    await wait(() => find('[data-voice-settings="ready"]'));
    if (modelButtons().map(b => b.textContent).join() !== "Realtime 2.1,Live 1.2") throw Error("Voice model choices missing: " + modelButtons().map(b => b.textContent).join());
    if (find('[data-voice-settings="ready"] .jv-setrow')?.textContent.includes("Voice model") !== true) throw Error("Voice model is not the first Voice row");
    if (modelPressed() !== "Realtime 2.1") throw Error("The server's Realtime 2.1 was not shown as active");
    const withoutLiveHost = find('[aria-label="Voice model"]').closest(".jv-setrow");
    if (!modelButton("Live 1.2").disabled || !/This Windows app cannot start Live 1\.2 yet/.test(withoutLiveHost.textContent) || !/next call/.test(withoutLiveHost.textContent)) {
      throw Error("Live 1.2 must be off with its reason in a build that cannot start it: " + withoutLiveHost.textContent);
    }
    window.jarvisLive = {};
    await remount(7);
    await press("Voice");
    await wait(() => find('[data-voice-settings="ready"]') && modelButton("Live 1.2"));
    if (modelButton("Live 1.2").disabled) throw Error("Live 1.2 stayed off although the server offers it and this app can start it");
    modelButton("Live 1.2").click();
    await wait(() => modelPressed() === "Live 1.2");
    if (voiceWrites.length !== writesBeforeV3) throw Error("Choosing Voice model saved automatically");
    await press("Save voice settings");
    await wait(() => voiceWrites.length === writesBeforeV3 + 1 && (find('[data-voice-settings="ready"]')?.textContent || "").includes("Saved"));
    if (JSON.stringify(voiceWrites.at(-1)) !== JSON.stringify({ expectedRevision: hexRev(400), version: 3, voiceModel: "live" })) {
      throw Error("Unexpected v3 PATCH payload: " + JSON.stringify(voiceWrites.at(-1)));
    }
    if (modelPressed() !== "Live 1.2") throw Error("Receipt did not keep Live 1.2");
    const liveRevision = voiceState.revision;
    modelButton("Realtime 2.1").click();
    await wait(() => modelPressed() === "Realtime 2.1");
    await press("Save voice settings");
    await wait(() => voiceWrites.length === writesBeforeV3 + 2 && (find('[data-voice-settings="ready"]')?.textContent || "").includes("Saved"));
    if (JSON.stringify(voiceWrites.at(-1)) !== JSON.stringify({ expectedRevision: liveRevision, version: 3, voiceModel: "realtime" })) {
      throw Error("Unexpected switch-back payload: " + JSON.stringify(voiceWrites.at(-1)));
    }
    if (modelPressed() !== "Realtime 2.1") throw Error("Switching back did not show Realtime 2.1");

    // The server says Live is unavailable: the choice is off with its reason and the saved model stays what the server says.
    voiceState = makeVoiceState({ revision: hexRev(500), englishStyle: "natural", voiceModel: "realtime", options: v3Options(false) });
    controller.drafts.voice.set({});
    await remount(8);
    await press("Voice");
    await wait(() => find('[data-voice-settings="ready"]') && modelButton("Live 1.2"));
    if (!modelButton("Live 1.2").disabled || !/Live 1\.2 is not available right now/.test(find('[aria-label="Voice model"]').closest(".jv-setrow").textContent) || modelPressed() !== "Realtime 2.1") {
      throw Error("An unavailable Live 1.2 must be off with its reason");
    }

    // A server that refuses the choice at save time (HTTP 422 voice_model_unavailable) says nothing was saved, adopts the profile it carries and never retries.
    voiceState = makeVoiceState({ revision: hexRev(600), englishStyle: "natural", voiceModel: "realtime", options: v3Options(true) });
    controller.drafts.voice.set({});
    voiceSaveMode = "422";
    await remount(9);
    await press("Voice");
    await wait(() => find('[data-voice-settings="ready"]') && modelButton("Live 1.2") && !modelButton("Live 1.2").disabled);
    modelButton("Live 1.2").click();
    await wait(() => modelPressed() === "Live 1.2");
    const writesBefore422 = voiceWrites.length;
    const readsBefore422 = voiceReads.length;
    await press("Save voice settings");
    await wait(() => (find('[data-voice-settings="ready"]')?.textContent || "").includes("Live 1.2 is not available right now. Nothing was saved."));
    if (voiceWrites.length !== writesBefore422 + 1) throw Error("A refused Voice model was retried");
    if (voiceReads.length !== readsBefore422) throw Error("A 422 that carries the current profile must not need another read");
    if (modelPressed() !== "Realtime 2.1" || !modelButton("Live 1.2").disabled) throw Error("After a refused save the page must show what the server holds (Realtime 2.1, Live 1.2 off)");
    if (Object.keys(controller.drafts.voice.get()).length !== 0) throw Error("A refused Voice model stayed staged");
    voiceSaveMode = "ok";

    // 409 on a Voice model page: another device chose Live 1.2 meanwhile. The newer choice stays, only this edit (Voice) is staged again, nothing is saved by itself,
    // and the next Save sends exactly that edit on the newer revision, never the older Voice model.
    voiceState = makeVoiceState({ revision: hexRev(700), englishStyle: "natural", voiceModel: "realtime", options: v3Options(true) });
    controller.drafts.voice.set({});
    voiceSaveMode = "conflict-v3-newer-model";
    await remount(10);
    await press("Voice");
    await wait(() => find('[data-voice-settings="ready"]') && modelPressed() === "Realtime 2.1");
    setSelect("voice.voice", "cedar");
    const writesBeforeNewer = voiceWrites.length;
    const readsBeforeNewer = voiceReads.length;
    await press("Save voice settings");
    await wait(() => find('[data-voice-settings="ready"] .voice-conflict'));
    if (voiceWrites.length !== writesBeforeNewer + 1) throw Error("A stale Voice save was replayed");
    if (voiceReads.length !== readsBeforeNewer) throw Error("A 409 that carries the current profile must not need another read");
    if (modelPressed() !== "Live 1.2") throw Error("The newer Live 1.2 choice from the server was overwritten by the stale page");
    if (find('select[name="voice.voice"]').value !== "cedar") throw Error("The edit to Voice was not staged again on the newer settings");
    if (!/staged again on the newer settings/.test(find('[data-voice-settings="ready"] .voice-conflict')?.textContent || "")) throw Error("The stale save did not say the edit is staged again");
    voiceSaveMode = "ok";
    await press("Save voice settings");
    await wait(() => voiceWrites.length === writesBeforeNewer + 2 && (find('[data-voice-settings="ready"]')?.textContent || "").includes("Saved"));
    if (JSON.stringify(voiceWrites.at(-1)) !== JSON.stringify({ expectedRevision: hexRev(701), version: 3, voice: "cedar" })) {
      throw Error("The staged-again edit must be the only change on the newer revision: " + JSON.stringify(voiceWrites.at(-1)));
    }
    if (modelPressed() !== "Live 1.2") throw Error("Saving the Voice edit changed the Voice model");

    // 409 where another device saved but changed none of the Windows fields (the revision is one hash across devices, so an iPhone edit is enough): both of this page's edits
    // are staged again on the newer revision, nothing is saved by itself, and the next Save sends exactly those two edits and nothing the other device owns.
    voiceState = makeVoiceState({ revision: hexRev(900), englishStyle: "natural", voiceModel: "realtime", options: v3Options(true) });
    controller.drafts.voice.set({});
    voiceSaveMode = "conflict-v3-revision-only";
    await remount(12);
    await press("Voice");
    await wait(() => find('[data-voice-settings="ready"]') && modelPressed() === "Realtime 2.1");
    setSelect("voice.voice", "cedar");
    modelButton("Live 1.2").click();
    await wait(() => modelPressed() === "Live 1.2");
    const writesBeforeRevOnly = voiceWrites.length;
    const readsBeforeRevOnly = voiceReads.length;
    await press("Save voice settings");
    await wait(() => find('[data-voice-settings="ready"] .voice-conflict'));
    if (voiceWrites.length !== writesBeforeRevOnly + 1) throw Error("A stale Voice save was replayed");
    if (voiceReads.length !== readsBeforeRevOnly) throw Error("A 409 that carries the current profile must not need another read");
    if (modelPressed() !== "Live 1.2" || find('select[name="voice.voice"]').value !== "cedar") throw Error("Both edits must be staged again after a revision-only 409");
    voiceSaveMode = "ok";
    await press("Save voice settings");
    await wait(() => voiceWrites.length === writesBeforeRevOnly + 2 && (find('[data-voice-settings="ready"]')?.textContent || "").includes("Saved"));
    const revOnlyWrite = voiceWrites.at(-1);
    if (revOnlyWrite.expectedRevision !== hexRev(901) || revOnlyWrite.version !== 3 || revOnlyWrite.voice !== "cedar" || revOnlyWrite.voiceModel !== "live" || Object.keys(revOnlyWrite).length !== 4) {
      throw Error("The staged-again edits must be the only change, on the newer revision: " + JSON.stringify(revOnlyWrite));
    }

    // The profile names Live 1.2 as stored but its list does not offer it at all (the contract allows this): it reads as stored and unavailable, never as Realtime 2.1.
    voiceState = makeVoiceState({
      revision: hexRev(850),
      englishStyle: "natural",
      voiceModel: "live",
      options: { ...v3Options(false), voiceModels: [{ id: "realtime", available: true }] },
    });
    controller.drafts.voice.set({});
    await remount(13);
    await press("Voice");
    await wait(() => find('[data-voice-settings="ready"]') && modelButton("Live 1.2"));
    if (modelPressed() !== "Live 1.2" || modelButton("Realtime 2.1").disabled) {
      throw Error("A stored Live 1.2 missing from the list must show as stored and unavailable, with Realtime 2.1 selectable");
    }
    if (!/Live 1\.2 is selected but not available right now/.test(find('[aria-label="Voice model"]').closest(".jv-setrow").textContent)) throw Error("The unlisted stored Live 1.2 did not say why Voice will not start");

    // Live is stored but the server cannot offer it right now: the page says so explicitly, keeps Live 1.2 as the stored choice (never switches by itself),
    // and lets Dan choose Realtime 2.1, which saves on the v3 wire.
    voiceState = makeVoiceState({ revision: hexRev(800), englishStyle: "natural", voiceModel: "live", options: v3Options(false) });
    controller.drafts.voice.set({});
    await remount(11);
    await press("Voice");
    await wait(() => find('[data-voice-settings="ready"]') && modelButton("Live 1.2"));
    const storedLiveRow = find('[aria-label="Voice model"]').closest(".jv-setrow");
    if (modelPressed() !== "Live 1.2" || !/Live 1\.2 is selected but not available right now, so Voice will not start until you choose Realtime 2\.1 here/.test(storedLiveRow.textContent)) {
      throw Error("A stored but unavailable Live 1.2 must stay shown as stored, with the explicit consequence: " + storedLiveRow.textContent);
    }
    if (modelButton("Realtime 2.1").disabled) throw Error("Realtime 2.1 must stay selectable when the stored Live 1.2 is unavailable");
    const writesBeforeStoredLive = voiceWrites.length;
    modelButton("Realtime 2.1").click();
    await wait(() => modelPressed() === "Realtime 2.1");
    if (voiceWrites.length !== writesBeforeStoredLive) throw Error("Choosing Realtime 2.1 saved automatically");
    await press("Save voice settings");
    await wait(() => voiceWrites.length === writesBeforeStoredLive + 1 && (find('[data-voice-settings="ready"]')?.textContent || "").includes("Saved"));
    if (JSON.stringify(voiceWrites.at(-1)) !== JSON.stringify({ expectedRevision: hexRev(800), version: 3, voiceModel: "realtime" })) {
      throw Error("Unexpected switch-away-from-unavailable-Live payload: " + JSON.stringify(voiceWrites.at(-1)));
    }
    if (modelPressed() !== "Realtime 2.1") throw Error("The receipt did not keep Realtime 2.1");
    delete window.jarvisLive;

    // 10. Open Windows button switches category cleanly.
    await press("Open Windows");
    await wait(() => find('[data-settings-category="Windows"]'));

    window.closeFixture = () => root.unmount();
    return { voiceReads, voiceWrites };
  } catch (error) { return { failure: String((error && error.stack) || error) }; } })()`);
  if (recorded.failure) throw Error(recorded.failure);
  await wc.executeJavaScript("window.closeFixture()");

  // Verify every single GET and PATCH executed by the UI maps strictly to ?scope=windows.
  assert.ok(recorded.voiceReads.length >= 10, "Expected recorded voice reads");
  assert.equal(recorded.voiceWrites.length, 19, "Expected exact 19 voice writes across all scenarios");
  const wireSuffix = input => input.version === 2 || input.version === 3 ? "&version=" + input.version : "";
  for (const input of recorded.voiceReads) {
    const req = workspaceRequest("voiceSettings", input);
    assert.equal(req.method, "GET");
    assert.equal(req.path, "/settings/voice?scope=windows" + wireSuffix(input));
    if (input.fresh === true) assert.deepEqual(req.headers, { "Cache-Control": "no-cache" });
  }
  for (const input of recorded.voiceWrites) {
    const req = workspaceRequest("saveVoiceSettings", input);
    assert.equal(req.method, "PATCH");
    assert.equal(req.path, "/settings/voice?scope=windows" + wireSuffix(input));
  }
  assert.ok(recorded.voiceReads.every(input => input.version === 1 || input.version === 2 || input.version === 3), "Every read names its wire version");
  console.log("Voice settings UI check passed (exact GET/PATCH /settings/voice?scope=windows, scope:'windows' echo on GET/receipt/readbacks, missing/wrong scope rejection, dark & light layout, advertised voices without implicit change, speed separate from pause, unsupported read-only gating, single partial PATCH, 409 reconcile with the carried profile (including another device that changed only the revision), 422 voice_model_unavailable, stored-but-unavailable Live 1.2 (listed or missing from the list), 500/uncertain readback, PC controls, read-only runtime models, 404/other-400 failure and legacy-400 older-server fallback).");
  clearTimeout(deadline);
  app.exit(0);
}).catch(e => {
  console.error(e);
  app.exit(1);
});
