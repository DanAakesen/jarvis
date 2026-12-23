const { app, BrowserWindow } = require("electron");
const { mkdtempSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

app.setPath("userData", mkdtempSync(join(tmpdir(), "jarvis-voice-settings-check-")));
app.disableHardwareAcceleration();
const deadline = setTimeout(() => {
  console.error("Voice settings check timed out");
  app.exit(1);
}, 70000);

// Choosing what is already shown sets it on iPhone too; a native control only reports that to real mouse and keyboard input.
async function checkRealInput(win, assert) {
  const wc = win.webContents;
  win.focus();
  wc.focus();
  const run = js => wc.executeJavaScript(js);
  const pause = (ms = 150) => new Promise(resolve => setTimeout(resolve, ms));
  const element = selector => "document.querySelector(" + JSON.stringify(selector) + ")";
  const click = async (selector, atStart = false) => {
    if (!selector.includes(" option[")) await run(element(selector) + ".scrollIntoView({ block: 'center' })");
    const box = await run("(() => { const r = " + element(selector) + ".getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; })()");
    const point = { x: Math.round(box.left + (atStart ? 1 : box.width / 2)), y: Math.round(box.top + box.height / 2) };
    wc.sendInputEvent({ type: "mouseDown", ...point, button: "left", clickCount: 1 });
    await pause(60);
    wc.sendInputEvent({ type: "mouseUp", ...point, button: "left", clickCount: 1 });
    await pause();
  };
  const press = async keyCode => {
    wc.sendInputEvent({ type: "keyDown", keyCode });
    if (keyCode === "Return") wc.sendInputEvent({ type: "char", keyCode: "\r" });
    if (keyCode === "Space") wc.sendInputEvent({ type: "char", keyCode: " " });
    wc.sendInputEvent({ type: "keyUp", keyCode });
    await pause();
  };
  const focus = async selector => {
    await run(element(selector) + ".focus()");
    await pause();
  };
  const select = name => 'select[name="' + name + '"]';
  const shown = name => run(element(select(name)) + ".value");
  const speed = 'input[type="range"][name="voice.speed"]';
  const writes = () => run("window.voiceCheck.writes.length");
  let count = await writes();
  // Longer than the slider's save delay, so an unwanted write has had time to happen.
  const silent = async what => {
    await pause(600);
    assert.equal(await writes(), count, what + " wrote Voice settings");
  };
  const writtenOnce = async (change, what) => {
    const revision = await run("window.voiceCheck.revision()");
    await change();
    await pause(600);
    assert.equal(await writes(), ++count, what + " did not write exactly once");
    const { expectedRevision, version, ...sent } = await run("window.voiceCheck.writes.at(-1)");
    assert.equal(expectedRevision, revision, what + " was not saved on the revision last read");
    assert.equal(version, 4);
    return sent;
  };

  await click(select("voice.voice"));
  await press("Escape");
  await click(select("voice.voice"));
  await click(".jv-pagehead h1");
  await focus(select("voice.voice"));
  await press("Tab");
  await focus(speed);
  await press("Tab");
  await run("window.dispatchEvent(new Event('focus'))");
  await silent("Opening, leaving or focusing a control");

  const voice = await shown("voice.voice");
  assert.deepEqual(await writtenOnce(async () => {
    await click(select("voice.voice"));
    await click(select("voice.voice") + ' option[value="' + voice + '"]');
  }, "Clicking the shown voice"), { voice });

  const eagerness = await shown("voice.turnDetectionEagerness");
  assert.deepEqual(await writtenOnce(async () => {
    await focus(select("voice.turnDetectionEagerness"));
    await press("Return");
    await press("Return");
  }, "Enter on the shown pause"), { turnDetectionEagerness: eagerness });

  assert.deepEqual(await writtenOnce(async () => {
    await focus(select("voice.voice"));
    await press("Space");
    await press("Space");
  }, "Space on the shown voice"), { voice });

  assert.deepEqual(await writtenOnce(() => click(speed, true), "Clicking the slider where it is"), { speed: 0.25 });
  assert.deepEqual(await writtenOnce(async () => {
    await focus(speed);
    await press("Home");
  }, "Home on a slider at its minimum"), { speed: 0.25 });

  const interruptions = '[role="group"][aria-label="Allow interruptions"] button[aria-pressed="true"]';
  const allowed = await run(element(interruptions) + ".textContent") === "On";
  assert.deepEqual(await writtenOnce(() => click(interruptions), "Clicking the shown switch position"), { interruptResponse: allowed });
  assert.deepEqual(await writtenOnce(() => click('[aria-label="Voice model"] button[aria-pressed="true"]'), "Clicking the shown model"), { voiceModel: "realtime" });

  const noise = await shown("voice.noiseReduction");
  await click(select("voice.noiseReduction"));
  await click(select("voice.noiseReduction") + ' option[value="' + noise + '"]');
  await silent("Picking the shown noise reduction, which is kept for this PC");

  const other = voice === "cedar" ? "ash" : "cedar";
  assert.deepEqual(await writtenOnce(async () => {
    await click(select("voice.voice"));
    await click(select("voice.voice") + ' option[value="' + other + '"]');
  }, "Clicking another voice"), { voice: other });
  assert.equal(await shown("voice.voice"), other);

  const next = await writtenOnce(async () => {
    await focus(select("voice.turnDetectionEagerness"));
    await press("Return");
    await press("Down");
    await press("Return");
  }, "Choosing another pause by keyboard");
  assert.deepEqual(next, { turnDetectionEagerness: await shown("voice.turnDetectionEagerness") });
  assert.notEqual(next.turnDetectionEagerness, eagerness);
}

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
      voiceModelShared: true,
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
        voice: { minimizeWindowsOnVoiceStart: minimizeOnStart, sharedViewInstruction: "Synthetic shared view instruction" },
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
      account: async () => ({ name: "sample" }),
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
          if (input.scope) throw Error("This PC reads only its own Voice scope");
          voiceReads.push(input);
          if (voiceReadMode === "404") return { refused: { status: 404, message: "" } };
          // An older server: it refuses versions 4 and 3 with its legacy unsupported-version error, and the version 2 route is missing too, so only the exact version 1 read answers.
          if (voiceReadMode === "legacy-chain") {
            if (input.version >= 3) return { refused: { status: 400, message: "version must be 1 or 2, and version 2 requires scope=windows" } };
            if (input.version === 2) return { refused: { status: 404, message: "" } };
            const { voiceModelShared: _shared, ...older } = structuredClone(voiceState);
            return older;
          }
          // A 400 that is not one of the older-server texts is a failure, not an older server.
          if (voiceReadMode === "other-400") return { refused: { status: 400, message: "version must be 1, 2, 3 or 4; version 2 requires scope=windows and versions 3 and 4 require scope=windows or iphone" } };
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
          // A server without version 4 (the current main) refuses it with its own text, so the page asks for version 3.
          if (input.version === 4 && !voiceState.live) {
            return { refused: { status: 400, message: "version must be 1, 2 or 3; version 2 requires scope=windows and version 3 requires scope=windows or iphone" } };
          }
          return structuredClone(voiceState);
        }
        if (op === "saveVoiceSettings") {
          voiceWrites.push(input);
          input = (({ version: _v, ...rest }) => rest)(input);
          const mode = voiceSaveMode;
          // Each conflict happens once, so the page's own resend reaches an ordinary server.
          if (mode.startsWith("conflict")) voiceSaveMode = "ok";
          if (mode === "ok") {
            const { expectedRevision, live, ...changes } = input;
            if (expectedRevision !== voiceState.revision) {
              return { conflict: { error: "voice_settings_changed", message: "Voice settings changed since you loaded them. Refresh and try again.", current: structuredClone(voiceState) } };
            }
            // The server resolves an explicit reset to its default and returns the resolved value.
            if (changes.englishStyle === null) changes.englishStyle = "british_masculine";
            const shared = changes.voiceModel && "voiceModelShared" in voiceState ? { voiceModelShared: true } : {};
            voiceState = makeVoiceState({ ...voiceState, ...changes, ...shared, ...(live ? { live: { ...voiceState.live, ...live } } : {}), revision: hexRev(voiceWrites.length + 1) });
            return structuredClone(voiceState);
          }
          if (mode === "conflict") {
            voiceState = makeVoiceState({
              revision: hexRev(99),
              voice: "echo",
              speed: 0.9,
              turnDetectionEagerness: "high",
            });
            return { conflict: { error: "revision_mismatch" } };
          }
          if (mode === "conflict-wrong-scope") {
            voiceReadMode = "wrong-scope-iphone";
            return { conflict: { error: "revision_mismatch" } };
          }
          if (mode === "500") {
            throw Error("Jarvis returned HTTP 500.");
          }
          if (mode === "422") {
            // The exact 422 body of the route: the model it refused and the profile as the server holds it, wrapped by the owner service as a refusal.
            voiceState = makeVoiceState({
              ...voiceState,
              revision: hexRev(601),
              options: { ...voiceState.options, voiceModels: [{ id: "realtime", available: true }, { id: "live", available: false }] },
            });
            return { refused: { status: 422, message: "voice_model_unavailable", model: "live", current: structuredClone(voiceState) } };
          }
          if (mode === "conflict-v3-newer-model") {
            // Another device chose Live 1.2 after this page read the profile: the exact 409 body of the route carries the newer profile.
            voiceState = makeVoiceState({ ...voiceState, revision: hexRev(701), voiceModel: "live" });
            return { conflict: { error: "voice_settings_changed", message: "Voice settings changed since you loaded them. Refresh and try again.", current: structuredClone(voiceState) } };
          }
          if (mode === "conflict-v3-revision-only") {
            // Another device (for example the iPhone scope) saved meanwhile: the revision is one hash across devices, so the 409 carries the same Windows fields on a newer revision.
            voiceState = makeVoiceState({ ...voiceState, revision: hexRev(901) });
            return { conflict: { error: "voice_settings_changed", message: "Voice settings changed since you loaded them. Refresh and try again.", current: structuredClone(voiceState) } };
          }
          if (mode === "uncertain-applied") {
            const { expectedRevision: _ignored, ...changes } = input;
            voiceState = makeVoiceState({ ...voiceState, ...changes, revision: hexRev(100 + voiceWrites.length) });
            return { ok: true };
          }
          if (mode === "wrong-scope-receipt") {
            // Receipt echoes wrong scope ("shared") even with matching fields; Windows profile itself stays unchanged.
            const { expectedRevision: _ignored, ...changes } = input;
            return { ...makeVoiceState({ ...voiceState, ...changes, revision: hexRev(200) }), scope: "shared" };
          }
          if (mode === "missing-scope-readback") {
            voiceReadMode = "missing-scope";
            return { ok: true };
          }
          if (mode === "conflict-v2-real") {
            // The exact 409 body of the candidate route, wrapped by the owner service as { conflict: body }.
            voiceState = makeVoiceState({ ...voiceState, revision: hexRev(98), voice: "echo", englishStyle: "natural" });
            return { conflict: { error: "voice_settings_changed", message: "Voice settings changed since you loaded them. Refresh and try again.", current: structuredClone(voiceState) } };
          }
          if (mode === "422-setting") {
            // The server stopped offering answer length: nothing is stored and the 422 carries the profile as it is now.
            voiceState = makeVoiceState({ ...voiceState, revision: hexRev(1201), options: { ...voiceState.options, live: { ...voiceState.options.live, verbosities: [] } } });
            return { refused: { status: 422, message: "voice_setting_unavailable", setting: "live.verbosity", current: structuredClone(voiceState) } };
          }
          throw Error("Unexpected save mode " + mode);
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
    const switchSelector = label => '[role="group"][aria-label="' + label + '"]';
    const switchButtons = label => [...(find(switchSelector(label))?.querySelectorAll("button") ?? [])];
    const chooseSwitch = (label, on) => {
      const el = switchButtons(label).find(b => b.textContent === (on ? "On" : "Off"));
      if (!el) throw Error("Missing switch " + label);
      el.click();
    };
    const voiceText = () => find('[data-voice-settings="ready"]')?.textContent || "";
    // Every deliberate change writes at once; this waits for that write and for the page to confirm it.
    const saved = count => wait(() => voiceWrites.length === count && voiceText().includes("Saved automatically"));
    const canon = value => JSON.stringify(value, (_, v) => v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : 1)) : v);
    const expectWrite = (index, expected, label) => {
      if (canon(voiceWrites.at(index)) !== canon(expected)) throw Error(label + ": " + JSON.stringify(voiceWrites.at(index)));
    };

    const assertLayoutHealthy = mode => {
      document.documentElement.dataset.theme = mode;
      const pane = find(".jv-settings__body");
      if (!pane) throw Error("Missing settings body in " + mode);
      if (pane.scrollWidth > pane.clientWidth + 2) {
        throw Error("Horizontal overflow in Settings > Voice (" + mode + "): " + pane.scrollWidth + " > " + pane.clientWidth);
      }
      for (const selector of ['select[name="voice.voice"]', 'input[name="voice.speed"]', 'select[name="voice.turnDetectionEagerness"]', 'select[name="voice.noiseReduction"]', switchSelector("Allow interruptions"), switchSelector("Startup greeting"), 'input[name="local.voiceVolume"]', 'input[name="local.voiceCaptions"]']) {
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
    if (!paneText.includes("This PC audio") || !paneText.includes("Captions and dictation") || !paneText.includes("Applies from your next call")) {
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
    if (button("Save voice settings", true) || button("Use on both", true)) throw Error("Voice must save by itself, with no Save or Use on both button");
    const absentStyle = find('[data-voice-settings="ready"]').textContent || "";
    if (!/English delivery/.test(absentStyle) || !/Unavailable/.test(absentStyle) || find('[aria-label="English delivery"]')) {
      throw Error("A server without englishStyle must show English delivery as unavailable, not editable");
    }

    // 2. Rapid edits: the first is written at once, everything changed while it was on the way goes in one follow-up on the confirmed revision.
    setSelect("voice.voice", "cedar");
    setRange("voice.speed", 1.15);
    setSelect("voice.turnDetectionEagerness", "low");
    setSelect("voice.noiseReduction", "far_field");
    chooseSwitch("Allow interruptions", false);
    chooseSwitch("Startup greeting", false);
    await saved(2);
    expectWrite(0, { expectedRevision: hexRev(1), voice: "cedar" }, "Unexpected first voice PATCH payload");
    expectWrite(1, {
      expectedRevision: hexRev(2),
      speed: 1.15,
      turnDetectionEagerness: "low",
      noiseReduction: "far_field",
      interruptResponse: false,
      startupGreetingEnabled: false,
    }, "Rapid edits were not grouped into one follow-up");
    if (find('input[type="range"][name="voice.speed"]').value !== "1.15" || find('select[name="voice.voice"]').value !== "cedar") throw Error("The saved values are not shown");
    if (Object.keys(controller.drafts.voice.get()).length !== 0) throw Error("Draft not cleared after confirmed save");

    // 3. One change sends only that field, and a slider being dragged is saved once, with where it ended.
    setSelect("voice.voice", "ash");
    await saved(3);
    expectWrite(2, { expectedRevision: hexRev(3), voice: "ash" }, "Partial PATCH included unchanged fields");
    setRange("voice.speed", 1.05);
    setRange("voice.speed", 1.1);
    if (voiceWrites.length !== 3) throw Error("The slider was saved before it came to rest");
    await saved(4);
    expectWrite(3, { expectedRevision: hexRev(4), speed: 1.1 }, "A dragged slider must be saved once");

    // 4. 409 Conflict on a setting another device also changed -> one fresh read, the newer value is shown and named, ZERO retries.
    voiceSaveMode = "conflict";
    let writesBefore = voiceWrites.length;
    let readsBefore = voiceReads.length;
    setSelect("voice.voice", "cedar");
    await wait(() => voiceRegion.querySelector(".voice-conflict"));
    await new Promise(r => setTimeout(r, 80));
    if (voiceWrites.length !== writesBefore + 1) throw Error("409 conflict triggered retry");
    if (voiceReads.length !== readsBefore + 1 || !voiceReads.at(-1).fresh) {
      throw Error("409 conflict did not trigger fresh GET /settings/voice?scope=windows");
    }
    if (find('select[name="voice.voice"]').value !== "echo") throw Error("409 refresh did not update active voice");
    if (!voiceRegion.querySelector(".voice-conflict").textContent.includes("Voice → Cedar")) throw Error("The change that was not saved is not named");
    if (Object.keys(controller.drafts.voice.get()).length !== 0) throw Error("409 did not clear stale draft");

    // 5a. HTTP 500 -> fresh readback confirms the server is unchanged, the page says the change was not saved, ZERO retries.
    voiceSaveMode = "500";
    writesBefore = voiceWrites.length;
    readsBefore = voiceReads.length;
    setSelect("voice.voice", "cedar");
    await wait(() => voiceRegion.querySelector(".voice-alert")?.textContent?.includes("still set to Echo"));
    if (voiceWrites.length !== writesBefore + 1) throw Error("500 error triggered retry");
    if (voiceReads.length !== readsBefore + 1 || !voiceReads.at(-1).fresh) throw Error("500 error did not trigger fresh readback");
    if (find('select[name="voice.voice"]').value !== "echo" || Object.keys(controller.drafts.voice.get()).length !== 0) throw Error("A change that was not saved must not stay on screen");

    // 5b. Uncertain malformed 200 receipt where the server did apply it -> readback confirms the real state quietly, ZERO retries.
    voiceSaveMode = "uncertain-applied";
    writesBefore = voiceWrites.length;
    readsBefore = voiceReads.length;
    setSelect("voice.voice", "cedar");
    await saved(writesBefore + 1);
    if (voiceReads.length !== readsBefore + 1 || !voiceReads.at(-1).fresh) throw Error("Uncertain receipt did not trigger fresh readback");
    if (find('select[name="voice.voice"]').value !== "cedar" || voiceRegion.querySelector(".voice-alert")) throw Error("Readback did not adopt the verified applied state");

    // 5c. Wrong scope ("shared") on the save receipt -> receipt rejected, fresh readback runs, NO false saved status, ZERO retries.
    voiceSaveMode = "wrong-scope-receipt";
    writesBefore = voiceWrites.length;
    readsBefore = voiceReads.length;
    setSelect("voice.voice", "ash");
    await wait(() => voiceRegion.querySelector(".voice-alert")?.textContent?.includes('echoed scope "shared" instead of "windows"'));
    if (voiceWrites.length !== writesBefore + 1) throw Error("Wrong-scope receipt triggered retry");
    if (voiceReads.length !== readsBefore + 1 || !voiceReads.at(-1).fresh) throw Error("Wrong-scope receipt did not trigger fresh readback");
    if (voiceText().includes("Saved automatically")) throw Error("Wrong-scope receipt falsely reported saved status");

    // 5d. Missing scope on readback after an uncertain save -> edits immediately disabled, NO false saved status, ZERO retries.
    voiceSaveMode = "missing-scope-readback";
    writesBefore = voiceWrites.length;
    setSelect("voice.voice", "ash");
    await wait(() => find('[data-voice-settings="unavailable"] [role="alert"]')?.textContent?.includes('missing scope "windows"'));
    if (voiceWrites.length !== writesBefore + 1) throw Error("Missing-scope readback triggered retry");
    if (find('select[name="voice.voice"]')) throw Error("Edits stayed enabled after missing-scope readback");

    // 5e. Retry reads again and drops the old failure. Wrong scope ("iphone") on a 409 readback -> edits immediately disabled, ZERO retries.
    voiceReadMode = "ok";
    voiceSaveMode = "conflict-wrong-scope";
    await press("Retry");
    await wait(() => find('[data-voice-settings="ready"]') && button("Refresh"));
    if (find('[data-voice-settings="ready"] .voice-alert')) throw Error("An old failure stayed on screen after Retry read the settings");
    writesBefore = voiceWrites.length;
    setSelect("voice.voice", "echo");
    await wait(() => find('[data-voice-settings="unavailable"] [role="alert"]')?.textContent?.includes('scope "iphone" instead of "windows"'));
    if (voiceWrites.length !== writesBefore + 1) throw Error("409 wrong-scope readback triggered retry");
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
    if (find(switchSelector("Allow interruptions"))) throw Error("Unsupported interruptResponse: false rendered an editable switch");
    if (find('select[name="voice.turnDetectionEagerness"]')) throw Error("Single eagerness option rendered an editable select");
    if (find('select[name="voice.noiseReduction"]')) throw Error("Single noise option rendered an editable select");
    const constrainedText = find('[data-voice-settings="ready"]').textContent || "";
    if (!constrainedText.includes("Not adjustable")) {
      throw Error("Missing honest read-only notice for unsupported voice controls");
    }

    // 7. PC-only local controls work immediately and independently (mic, speaker, volume, captions, dictation, wake word disabled cleanly).
    await wait(() => find('select[name="local.microphone"] option[value="mic-1"]'));
    const writesBeforeLocal = voiceWrites.length;
    setSelect("local.microphone", "mic-1");
    setSelect("local.speaker", "spk-1");
    setRange("local.voiceVolume", 65);
    clickToggle("local.voiceCaptions");
    setSelect("local.language", "da-DK");
    await wait(() => devicePreferences().microphone === "mic-1" && devicePreferences().speaker === "spk-1" && devicePreferences().voiceVolume === 65 && voiceCaptions() === false && devicePreferences().language === "da-DK");
    if (!find('input[name="local.wakeWord"]')?.disabled) {
      throw Error("Wake word should stay disabled when wakeWordModelPath is empty");
    }
    if (voiceWrites.length !== writesBeforeLocal) throw Error("A setting for this PC was written to the server");

    // 8. Old/missing server (404) + missing runtime metadata -> honest unavailable state, while Minimize windows & PC controls still work.
    voiceReadMode = "404";
    const readsBefore404 = voiceReads.length;
    includeRuntimeRoles = false;
    controller.drafts.voice.set({});
    controller.drafts.settings.set({});
    await remount(3);
    await press("Voice");
    await wait(() => find('[data-voice-settings="unavailable"]'));
    if (!(find('[data-voice-settings="unavailable"] [role="alert"]')?.textContent || "").includes("does not offer voice settings")) {
      throw Error("Missing 404 unavailable alert");
    }
    if (!/Retry/.test(find('[data-voice-settings="unavailable"]').textContent || "")) throw Error("Unavailable state has no Retry");
    if (/[/]settings[/]voice|scope=windows/.test(host.textContent || "")) throw Error("Unavailable state leaked a raw route");
    if (find('select[name="voice.voice"]')) throw Error("Windows voice picker rendered despite 404");
    if (voiceReads.slice(readsBefore404).map(r => r.version).join() !== "4") {
      throw Error("A 404 on v4 is a failure, not an older server: it must not step down or guess: " + JSON.stringify(voiceReads.slice(readsBefore404)));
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
    if (voiceReads.slice(readsBeforeLegacy).map(r => r.version).join() !== "4,3,2,1") {
      throw Error("The legacy refusal did not step down through v2 to exactly one v1 read: " + JSON.stringify(voiceReads.slice(readsBeforeLegacy)));
    }
    if (!find('[data-voice-settings="ready"]')?.textContent?.includes("This server offers no Voice model choice. Nothing started, and your saved choice is not changed.")) {
      throw Error("An older server must say there is no Voice model choice and that the saved choice is not changed");
    }
    if (find('[data-voice-settings="ready"] [aria-label="Voice model"]')) throw Error("An older server must not offer a Voice model control");
    if (!voiceText().includes("This server cannot share Voice settings") || !voiceText().includes("Windows profile · Next call")) throw Error("An older server must say it cannot share Voice settings: " + voiceText());
    if (switchButtons("Startup greeting").map(b => b.disabled).join() !== "true,true") throw Error("A shared setting must be locked when the server cannot share it");

    // 8c. A different 400 (even about the version) is a failure: no step-down, an honest unavailable state.
    voiceReadMode = "other-400";
    const readsBeforeOther400 = voiceReads.length;
    await remount(31);
    await press("Voice");
    await wait(() => find('[data-voice-settings="unavailable"] [role="alert"]'));
    if (voiceReads.slice(readsBeforeOther400).map(r => r.version).join() !== "4") throw Error("A non-legacy 400 stepped down");
    if (find('select[name="voice.voice"]')) throw Error("Voice picker rendered after a non-legacy 400");

    // 9. Malformed 200 payload -> honest unavailable state, no crash.
    voiceReadMode = "malformed";
    await remount(4);
    await press("Voice");
    await wait(() => find('[data-voice-settings="unavailable"] [role="alert"]')?.textContent?.includes("incomplete voice settings response"));

    // 9b. Version 2 server: English delivery sits beside Voice, is never assumed active before the read, never written by a read, and a choice is saved at once on the v2 wire.
    voiceReadMode = "ok";
    voiceSaveMode = "ok";
    includeRuntimeRoles = true;
    voiceState = makeVoiceState({
      revision: hexRev(300),
      englishStyle: "british_masculine",
      options: { ...makeVoiceState().options, englishStyle: ["natural", "british_masculine"] },
    });
    controller.drafts.voice.set({});
    const openVoice = async key => {
      await remount(key);
      await press("Voice");
      await new Promise(r => setTimeout(r, 50));
      await wait(() => find('[data-voice-settings="ready"]') && button("Refresh"));
    };
    writesBefore = voiceWrites.length;
    await openVoice(5);
    const styleGroup = find('[aria-label="English delivery"]');
    const styleButtons = [...(styleGroup?.querySelectorAll("button") ?? [])];
    if (styleButtons.map(b => b.textContent).join() !== "Natural,British male") throw Error("English delivery choices missing: " + styleButtons.map(b => b.textContent).join());
    if (styleButtons.find(b => b.getAttribute("aria-pressed") === "true")?.textContent !== "British male") throw Error("Server's English delivery was not shown as active");
    const styleRow = styleGroup.closest(".jv-setrow");
    if (!/English only/.test(styleRow.textContent) || !/next call/.test(styleRow.textContent) || !/not a guaranteed accent/.test(styleRow.textContent) || !/Kept for this PC/.test(styleRow.textContent)) {
      throw Error("English delivery lacks the English-only, next-call, this-PC and no-guarantee wording");
    }
    if (/british/i.test([...find('select[name="voice.voice"]').options].map(o => o.textContent).join())) throw Error("A base voice was labelled British");
    if (voiceWrites.length !== writesBefore) throw Error("English delivery was written by a read");
    styleButtons.find(b => b.textContent === "Natural").click();
    await saved(writesBefore + 1);
    expectWrite(-1, { expectedRevision: hexRev(300), version: 2, englishStyle: "natural" }, "Unexpected v2 PATCH payload");
    if (find('[aria-label="English delivery"] [aria-pressed="true"]')?.textContent !== "Natural") throw Error("Receipt did not keep Natural");

    // 9c. An explicit reset is saved as englishStyle:null and the receipt shows the resolved default.
    const resetButton = () => [...document.querySelectorAll("button")].find(b => b.textContent.trim() === "Use default");
    if (!resetButton()) throw Error("Use default missing while English delivery differs from the default");
    writesBefore = voiceWrites.length;
    setSelect("voice.voice", "ash");
    await saved(writesBefore + 1);
    const resetRevision = voiceState.revision;
    resetButton().click();
    await saved(writesBefore + 2);
    expectWrite(-1, { expectedRevision: resetRevision, version: 2, englishStyle: null }, "Unexpected reset PATCH");
    if (find('[aria-label="English delivery"] [aria-pressed="true"]')?.textContent !== "British male") throw Error("Receipt did not show the resolved default");
    if (resetButton()) throw Error("Use default offered when the default is already in effect");

    // 9d. The real 409 body carries the current profile: the page adopts it with no extra read and never replays a change to a setting the server has since changed.
    voiceSaveMode = "conflict-v2-real";
    writesBefore = voiceWrites.length;
    readsBefore = voiceReads.length;
    setSelect("voice.voice", "cedar");
    await wait(() => find('[data-voice-settings="ready"] .voice-conflict'));
    await new Promise(r => setTimeout(r, 80));
    if (voiceWrites.length !== writesBefore + 1) throw Error("v2 409 replayed the write");
    if (voiceReads.length !== readsBefore) throw Error("A 409 that carries the current profile must not need another read");
    if (find('[aria-label="English delivery"] [aria-pressed="true"]')?.textContent !== "Natural" || find('select[name="voice.voice"]').value !== "echo") throw Error("v2 409 did not adopt the carried profile");
    if (Object.keys(controller.drafts.voice.get()).length !== 0) throw Error("v2 409 kept the older edit although the server holds a newer voice");
    if (!/Not saved: Voice → Cedar\. The newer value is shown\./.test(find('[data-voice-settings="ready"] .voice-conflict')?.textContent || "")) throw Error("v2 409 did not say the older edit was dropped");
    if (voiceText().includes("Saved automatically")) throw Error("A dropped change was still shown as saved");

    // 9e. Version 3 server (#2634): Voice model is the first row, shows what the server says, keeps Live 1.2 off with a reason while this app cannot start it,
    // saves a choice at once on the v3 wire, switches back the same way, and never starts a call from Settings.
    const modelButtons = () => [...(find('[aria-label="Voice model"]')?.querySelectorAll("button") ?? [])];
    const modelPressed = () => modelButtons().find(b => b.getAttribute("aria-pressed") === "true")?.textContent;
    const modelButton = name => modelButtons().find(b => b.textContent === name);
    const v3Options = live => ({
      ...makeVoiceState().options,
      englishStyle: ["natural", "british_masculine"],
      voiceModels: [{ id: "realtime", available: true }, { id: "live", available: live }],
    });
    voiceReadMode = "ok";
    voiceState = makeVoiceState({ revision: hexRev(400), voice: "ash", speed: 1.2, englishStyle: "natural", voiceModel: "realtime", options: v3Options(true) });
    controller.drafts.voice.set({});
    const writesBeforeV3 = voiceWrites.length;
    await openVoice(6);
    if (modelButtons().map(b => b.textContent).join() !== "Realtime 2.1,Live 1.2") throw Error("Voice model choices missing: " + modelButtons().map(b => b.textContent).join());
    if (find('[data-voice-settings="ready"] .jv-setrow')?.textContent.includes("Voice model") !== true) throw Error("Voice model is not the first Voice row");
    if (modelPressed() !== "Realtime 2.1") throw Error("The server's Realtime 2.1 was not shown as active");
    const withoutLiveHost = find('[aria-label="Voice model"]').closest(".jv-setrow");
    if (!modelButton("Live 1.2").disabled || !/This Windows app cannot start Live 1\.2 yet/.test(withoutLiveHost.textContent) || !/next call/.test(withoutLiveHost.textContent)) {
      throw Error("Live 1.2 must be off with its reason in a build that cannot start it: " + withoutLiveHost.textContent);
    }
    window.jarvisLive = {};
    await openVoice(7);
    if (modelButton("Live 1.2").disabled) throw Error("Live 1.2 stayed off although the server offers it and this app can start it");
    // What each model shows: only Realtime 2.1 reads the server profile and sends a transcript; the PC controls belong to both.
    const realtimeOnly = ['select[name="voice.voice"]', 'input[name="voice.speed"]', 'select[name="voice.turnDetectionEagerness"]', 'select[name="voice.noiseReduction"]', switchSelector("Allow interruptions"), switchSelector("Startup greeting"), 'input[name="local.voiceCaptions"]', '[aria-label="English delivery"]'];
    const common = ['input[name="local.voiceVolume"]', 'select[name="local.microphone"]', 'select[name="local.speaker"]', 'select[name="local.language"]', 'input[name="local.wakeWord"]'];
    const assertControls = (model, where) => {
      for (const selector of realtimeOnly) {
        if (!!find(selector) !== (model === "Realtime 2.1")) throw Error(where + ": " + selector + (model === "Realtime 2.1" ? " is missing under " : " is shown under ") + model);
      }
      for (const selector of common) if (!find(selector)) throw Error(where + ": " + selector + " is missing under " + model);
      if (!!button("Open Instructions", true) !== (model === "Live 1.2")) throw Error(where + ": the link to the camera and screen instructions is wrong under " + model);
    };
    await wait(() => find('select[name="local.microphone"]'));
    assertControls("Realtime 2.1", "Before switching");
    modelButton("Live 1.2").click();
    await saved(writesBeforeV3 + 1);
    expectWrite(-1, { expectedRevision: hexRev(400), version: 3, voiceModel: "live" }, "Unexpected v3 PATCH payload");
    if (modelPressed() !== "Live 1.2") throw Error("Receipt did not keep Live 1.2");
    assertControls("Live 1.2", "Saved Live");
    if (!/Live 1\.2 has its own voice; your Realtime 2\.1 settings are kept/.test(find('[aria-label="Voice model"]').closest(".jv-setrow").textContent)) throw Error("Live 1.2 did not say the Realtime settings are kept");
    const liveRevision = voiceState.revision;
    // Live's instruction is edited under Instructions: the link opens it and writes nothing.
    const generalBefore = generalWrites.length;
    await press("Open Instructions");
    await wait(() => find('[data-settings-category="Instructions"]') && [...host.querySelectorAll("textarea")].some(el => el.value === "Synthetic shared view instruction"));
    if (!find('[data-settings-category="Instructions"]').textContent.includes("Camera and screen instructions")) throw Error("The camera and screen instructions are not named");
    if (generalWrites.length !== generalBefore || voiceWrites.length !== writesBeforeV3 + 1) throw Error("Opening Instructions wrote settings");
    await press("Voice");
    await wait(() => find('[data-voice-settings="ready"]') && modelPressed() === "Live 1.2");
    // Reopen: the page reads the saved Live 1.2 back and shows only its controls; the light theme has no overflow.
    const readsBeforeReopen = voiceReads.length;
    await openVoice(71);
    await wait(() => modelPressed() === "Live 1.2" && find('select[name="local.microphone"]') && !find('input[name="local.voiceCaptions"]'));
    assertControls("Live 1.2", "Reopened");
    if (voiceReads.slice(readsBeforeReopen).map(r => r.version).join() !== "4,3") throw Error("A server without version 4 must be read once as version 3: " + JSON.stringify(voiceReads.slice(readsBeforeReopen)));
    if (!find('[data-voice-settings="ready"]').textContent.includes("This server does not offer them.") || find('select[name="live.reasoningEffort"]')) throw Error("A server without version 4 must say Live 1.2 settings are unavailable");
    for (const mode of ["light", "dark"]) {
      document.documentElement.dataset.theme = mode;
      const pane = find(".jv-settings__body");
      if (pane.scrollWidth > pane.clientWidth + 2) throw Error("Horizontal overflow under Live 1.2 (" + mode + ")");
    }
    if (voiceWrites.length !== writesBeforeV3 + 1) throw Error("Reopening wrote Voice settings");
    modelButton("Realtime 2.1").click();
    await saved(writesBeforeV3 + 2);
    await wait(() => find('input[name="local.voiceCaptions"]'));
    assertControls("Realtime 2.1", "Switched back");
    if (find('select[name="voice.voice"]').value !== "ash" || find('input[type="range"][name="voice.speed"]').value !== "1.2") throw Error("The Realtime 2.1 settings were not kept across Live 1.2");
    expectWrite(-1, { expectedRevision: liveRevision, version: 3, voiceModel: "realtime" }, "Unexpected switch-back payload");
    if (modelPressed() !== "Realtime 2.1") throw Error("Switching back did not show Realtime 2.1");

    // The server says Live is unavailable: the choice is off with its reason and the saved model stays what the server says.
    voiceState = makeVoiceState({ revision: hexRev(500), englishStyle: "natural", voiceModel: "realtime", options: v3Options(false) });
    controller.drafts.voice.set({});
    await openVoice(8);
    if (!modelButton("Live 1.2").disabled || !/Live 1\.2 is not available right now/.test(find('[aria-label="Voice model"]').closest(".jv-setrow").textContent) || modelPressed() !== "Realtime 2.1") {
      throw Error("An unavailable Live 1.2 must be off with its reason");
    }

    // A server that refuses the choice at save time (HTTP 422 voice_model_unavailable) says it was not saved, adopts the profile it carries and never retries.
    voiceState = makeVoiceState({ revision: hexRev(600), englishStyle: "natural", voiceModel: "realtime", options: v3Options(true) });
    controller.drafts.voice.set({});
    voiceSaveMode = "422";
    await openVoice(9);
    writesBefore = voiceWrites.length;
    readsBefore = voiceReads.length;
    modelButton("Live 1.2").click();
    await wait(() => (find('[data-voice-settings="ready"]')?.textContent || "").includes("Live 1.2 is not available right now. That change was not saved."));
    if (voiceWrites.length !== writesBefore + 1) throw Error("A refused Voice model was retried");
    if (voiceReads.length !== readsBefore) throw Error("A 422 that carries the current profile must not need another read");
    if (modelPressed() !== "Realtime 2.1" || !modelButton("Live 1.2").disabled) throw Error("After a refused save the page must show what the server holds (Realtime 2.1, Live 1.2 off)");
    if (Object.keys(controller.drafts.voice.get()).length !== 0) throw Error("A refused Voice model stayed pending");
    voiceSaveMode = "ok";

    // 409 on a Voice model page: another device chose Live 1.2 meanwhile. The newer choice stays, and only this page's edit (Voice) is sent again on the newer revision.
    voiceState = makeVoiceState({ revision: hexRev(700), englishStyle: "natural", voiceModel: "realtime", options: v3Options(true) });
    controller.drafts.voice.set({});
    voiceSaveMode = "conflict-v3-newer-model";
    await openVoice(10);
    writesBefore = voiceWrites.length;
    readsBefore = voiceReads.length;
    setSelect("voice.voice", "cedar");
    await saved(writesBefore + 2);
    if (voiceReads.length !== readsBefore) throw Error("A 409 that carries the current profile must not need another read");
    expectWrite(-1, { expectedRevision: hexRev(701), version: 3, voice: "cedar" }, "Only this page's edit may follow on the newer revision");
    if (modelPressed() !== "Live 1.2") throw Error("The newer Live 1.2 choice from the server was overwritten by the stale page");
    if (find('[data-voice-settings="ready"] .voice-conflict')) throw Error("A change that was saved must not be reported as a conflict");

    // 409 where another device saved but changed none of the Windows fields (the revision is one hash across devices, so an iPhone edit is enough): both of this page's edits
    // are sent again on the newer revision and nothing the other device owns is written.
    voiceState = makeVoiceState({ revision: hexRev(900), englishStyle: "natural", voiceModel: "realtime", options: v3Options(true) });
    controller.drafts.voice.set({});
    voiceSaveMode = "conflict-v3-revision-only";
    await openVoice(12);
    writesBefore = voiceWrites.length;
    readsBefore = voiceReads.length;
    setSelect("voice.voice", "cedar");
    modelButton("Live 1.2").click();
    await saved(writesBefore + 2);
    if (voiceReads.length !== readsBefore) throw Error("A 409 that carries the current profile must not need another read");
    expectWrite(-1, { expectedRevision: hexRev(901), version: 3, voice: "cedar", voiceModel: "live" }, "Both edits must follow a revision-only 409");
    if (modelPressed() !== "Live 1.2") throw Error("The chosen model was lost after a revision-only 409");

    // The profile names Live 1.2 as stored but its list does not offer it at all (the contract allows this): it reads as stored and unavailable, never as Realtime 2.1.
    voiceState = makeVoiceState({
      revision: hexRev(850),
      englishStyle: "natural",
      voiceModel: "live",
      options: { ...v3Options(false), voiceModels: [{ id: "realtime", available: true }] },
    });
    controller.drafts.voice.set({});
    await openVoice(13);
    if (modelPressed() !== "Live 1.2" || modelButton("Realtime 2.1").disabled) {
      throw Error("A stored Live 1.2 missing from the list must show as stored and unavailable, with Realtime 2.1 selectable");
    }
    if (!/Live 1\.2 is selected but not available right now/.test(find('[aria-label="Voice model"]').closest(".jv-setrow").textContent)) throw Error("The unlisted stored Live 1.2 did not say why Voice will not start");

    // Live is stored but the server cannot offer it right now: the page says so explicitly, keeps Live 1.2 as the stored choice (never switches by itself),
    // and lets Dan choose Realtime 2.1, which saves on the v3 wire.
    voiceState = makeVoiceState({ revision: hexRev(800), englishStyle: "natural", voiceModel: "live", options: v3Options(false) });
    controller.drafts.voice.set({});
    await openVoice(11);
    const storedLiveRow = find('[aria-label="Voice model"]').closest(".jv-setrow");
    if (modelPressed() !== "Live 1.2" || !/Live 1\.2 is selected but not available right now, so Voice will not start until you choose Realtime 2\.1 here/.test(storedLiveRow.textContent)) {
      throw Error("A stored but unavailable Live 1.2 must stay shown as stored, with the explicit consequence: " + storedLiveRow.textContent);
    }
    if (modelButton("Realtime 2.1").disabled) throw Error("Realtime 2.1 must stay selectable when the stored Live 1.2 is unavailable");
    writesBefore = voiceWrites.length;
    modelButton("Realtime 2.1").click();
    await saved(writesBefore + 1);
    expectWrite(-1, { expectedRevision: hexRev(800), version: 3, voiceModel: "realtime" }, "Unexpected switch-away-from-unavailable-Live payload");
    if (modelPressed() !== "Realtime 2.1") throw Error("The receipt did not keep Realtime 2.1");

    // 9f. Version 4 server: the chosen Live 1.2 shows only its own settings, as offered, and saves them without touching Realtime 2.1.
    const liveOffer = {
      voices: [{ id: "marin", label: "Marin", detail: null }],
      reasoningEfforts: ["none", "low", "medium", "high", "xhigh"],
      verbosities: ["low", "medium", "high"],
      startupGreeting: false,
    };
    voiceState = makeVoiceState({
      revision: hexRev(1100), voice: "ash", englishStyle: "natural", voiceModel: "live",
      options: { ...v3Options(true), live: liveOffer },
      live: { voice: "marin", startupGreetingEnabled: false, reasoningEffort: null, verbosity: null },
    });
    controller.drafts.voice.set({});
    const readsBeforeV4 = voiceReads.length;
    const liveSelect = key => find('select[name="live.' + key + '"]');
    const rowNamed = name => [...find('[data-voice-settings="ready"]').querySelectorAll(".jv-setrow")].find(row => row.textContent.includes(name));
    await openVoice(80);
    await wait(() => liveSelect("reasoningEffort") && find('select[name="local.microphone"]'));
    if (voiceReads.slice(readsBeforeV4).map(r => r.version).join() !== "4") throw Error("A version 4 server must be read once");
    assertControls("Live 1.2", "Version 4");
    if (liveSelect("voice") || !rowNamed("Azure only confirms Marin.")?.textContent.includes("Marin")) throw Error("One offered Live voice must be shown with its reason, not picked");
    if (find(switchSelector("Opening greeting")) || rowNamed("Opening greeting")) throw Error("An opening greeting the server cannot give must not be shown");
    if (!voiceText().includes("Used by this PC and iPhone.") || voiceText().includes("Windows profile")) throw Error("A sharing server must name both devices: " + voiceText());
    if (liveSelect("reasoningEffort").value !== "" || liveSelect("verbosity").value !== "") throw Error("Unset Live values must read as the service default");
    const writesBeforeV4 = voiceWrites.length;
    setSelect("live.reasoningEffort", "low");
    setSelect("live.verbosity", "high");
    await saved(writesBeforeV4 + 2);
    expectWrite(-2, { expectedRevision: hexRev(1100), version: 4, live: { reasoningEffort: "low" } }, "Unexpected v4 PATCH payload");
    expectWrite(-1, { expectedRevision: hexRev(writesBeforeV4 + 2), version: 4, live: { verbosity: "high" } }, "Unexpected v4 follow-up payload");
    await openVoice(81);
    await wait(() => liveSelect("reasoningEffort")?.value === "low" && liveSelect("verbosity")?.value === "high" && find('select[name="local.microphone"]'));
    for (const mode of ["light", "dark"]) {
      document.documentElement.dataset.theme = mode;
      const pane = find(".jv-settings__body");
      if (pane.scrollWidth > pane.clientWidth + 2) throw Error("Horizontal overflow with Live 1.2 settings (" + mode + ")");
    }
    modelButton("Realtime 2.1").click();
    await saved(writesBeforeV4 + 3);
    await wait(() => find('select[name="voice.voice"]') && !liveSelect("verbosity"));
    assertControls("Realtime 2.1", "Version 4 switched to Realtime");
    if (find('select[name="voice.voice"]').value !== "ash") throw Error("The Realtime 2.1 voice was not kept");
    modelButton("Live 1.2").click();
    await saved(writesBeforeV4 + 4);
    await wait(() => liveSelect("verbosity")?.value === "high" && liveSelect("reasoningEffort").value === "low");
    const savedRevision = voiceState.revision;
    setSelect("live.verbosity", "");
    await saved(writesBeforeV4 + 5);
    expectWrite(-1, { expectedRevision: savedRevision, version: 4, live: { verbosity: null } }, "Back to the service default must send null for that key only");
    // A server that refuses one setting says it was not saved, adopts what it offers now, drops the refused value and never retries.
    voiceSaveMode = "422-setting";
    writesBefore = voiceWrites.length;
    readsBefore = voiceReads.length;
    setSelect("live.verbosity", "medium");
    await wait(() => (find('[data-voice-settings="ready"]')?.textContent || "").includes("That Live 1.2 setting is not available on this server. That change was not saved."));
    if (voiceWrites.length !== writesBefore + 1 || voiceReads.length !== readsBefore) throw Error("A refused Live setting was retried or read again");
    if (liveSelect("verbosity") || rowNamed("Answer length (backend)")) throw Error("A setting the server stopped offering must not stay on screen");
    if (Object.keys(controller.drafts.voice.get()).length !== 0) throw Error("The refused Live setting stayed pending");
    voiceSaveMode = "ok";

    // 9g. A server holding a different choice for iPhone: choosing the shown model again saves it for both, with no prompt about the difference.
    voiceState = makeVoiceState({ ...voiceState, revision: hexRev(1300), voiceModel: "realtime", voiceModelShared: false });
    controller.drafts.voice.set({});
    await openVoice(82);
    await wait(() => find('select[name="local.microphone"]'));
    const modelRow = () => find('[aria-label="Voice model"]').closest(".jv-setrow").textContent;
    if (modelRow().includes("iPhone")) throw Error("A difference with iPhone must not be prompted: " + modelRow());
    writesBefore = voiceWrites.length;
    modelButton("Realtime 2.1").click();
    await saved(writesBefore + 1);
    expectWrite(-1, { expectedRevision: hexRev(1300), version: 4, voiceModel: "realtime" }, "Choosing the shown model did not apply it to both");
    if (!modelRow().includes("Used by this PC and iPhone.")) throw Error("The shared model was not named: " + modelRow());

    // 9h. One profile with iPhone: coming back to this window shows what iPhone saved, in both directions, and never writes. A change made on an
    // older page keeps iPhone's edits; where both changed the same setting the newer value wins and is named; a failed check is named too.
    const iphoneSaves = patch => { voiceState = makeVoiceState({ ...voiceState, ...patch, revision: hexRev(parseInt(voiceState.revision, 16) + 1) }); };
    const comeBack = async () => {
      const before = voiceReads.length;
      window.dispatchEvent(new Event("focus"));
      await wait(() => voiceReads.length > before);
      await new Promise(r => setTimeout(r, 80));
    };
    voiceState = makeVoiceState({
      revision: hexRev(1400), voice: "ash", englishStyle: "natural", voiceModel: "realtime", voiceModelShared: true,
      options: { ...v3Options(true), live: liveOffer },
      live: { voice: "marin", startupGreetingEnabled: false, reasoningEffort: null, verbosity: null },
    });
    controller.drafts.voice.set({});
    await openVoice(90);
    await wait(() => modelPressed() === "Realtime 2.1" && find('select[name="local.microphone"]'));
    writesBefore = voiceWrites.length;
    iphoneSaves({ voiceModel: "live" });
    await comeBack();
    await wait(() => modelPressed() === "Live 1.2" && liveSelect("reasoningEffort"));
    assertControls("Live 1.2", "iPhone saved Live 1.2");
    iphoneSaves({ live: { ...voiceState.live, verbosity: "high" } });
    await comeBack();
    await wait(() => liveSelect("verbosity")?.value === "high");
    iphoneSaves({ voiceModel: "realtime", voice: "echo" });
    await comeBack();
    await wait(() => modelPressed() === "Realtime 2.1" && find('select[name="voice.voice"]')?.value === "echo");
    assertControls("Realtime 2.1", "iPhone switched back to Realtime 2.1");
    if (voiceWrites.length !== writesBefore) throw Error("Following iPhone wrote Voice settings");

    iphoneSaves({ speed: 0.9 });
    const staleRevision = voiceState.revision;
    setSelect("voice.turnDetectionEagerness", "low");
    await saved(writesBefore + 2);
    expectWrite(-1, { expectedRevision: staleRevision, version: 4, turnDetectionEagerness: "low" }, "Only this PC's change may be saved on iPhone's newer profile");
    if (voiceState.speed !== 0.9 || find('input[type="range"][name="voice.speed"]').value !== "0.9") throw Error("iPhone's speed was overwritten by an older page");

    iphoneSaves({ voice: "marin" });
    writesBefore = voiceWrites.length;
    setSelect("voice.voice", "cedar");
    await wait(() => find('[data-voice-settings="ready"] .voice-conflict') && find('select[name="voice.voice"]')?.value === "marin");
    await new Promise(r => setTimeout(r, 80));
    if (voiceWrites.length !== writesBefore + 1 || Object.keys(controller.drafts.voice.get()).length !== 0) throw Error("iPhone's newer voice did not win");
    if (!/Not saved: Voice → Cedar/.test(find('[data-voice-settings="ready"] .voice-conflict').textContent)) throw Error("The change that lost was not named");

    voiceReadMode = "404";
    await comeBack();
    await wait(() => find('[data-voice-settings="ready"] .voice-stale'));
    if (find('select[name="voice.voice"]')?.value !== "marin") throw Error("A failed check must keep the last values read");
    voiceReadMode = "ok";
    await comeBack();
    await wait(() => !find('[data-voice-settings="ready"] .voice-stale'));
    if (voiceWrites.length !== writesBefore + 1) throw Error("A check for changes wrote Voice settings");

    // 9i. A read never writes and never asks about iPhone. The real input that follows chooses values that are already shown.
    voiceState = makeVoiceState({ ...voiceState, revision: hexRev(1500), speed: 0.25 });
    controller.drafts.voice.set({});
    writesBefore = voiceWrites.length;
    await openVoice(91);
    if (/iPhone uses|iPhone differs/.test(voiceText()) || button("Use on both", true)) throw Error("iPhone must not be prompted about: " + voiceText());
    if (voiceWrites.length !== writesBefore) throw Error("Reading wrote Voice settings");
    delete window.jarvisLive;

    // 10. Open Windows button switches category cleanly.
    await press("Open Windows");
    await wait(() => find('[data-settings-category="Windows"]'));
    await press("Voice");
    await wait(() => find('[data-voice-settings="ready"]') && button("Refresh"));

    window.voiceCheck = { writes: voiceWrites, revision: () => voiceState.revision };
    window.closeFixture = () => root.unmount();
    return { voiceReads, voiceWrites: [...voiceWrites] };
  } catch (error) { return { failure: String((error && error.stack) || error) }; } })()`);
  if (recorded.failure) throw Error(recorded.failure);
  await checkRealInput(win, assert);
  await wc.executeJavaScript("window.closeFixture()");

  // Verify every single GET and PATCH executed by the UI maps strictly to ?scope=windows.
  assert.ok(recorded.voiceReads.length >= 10, "Expected recorded voice reads");
  assert.equal(recorded.voiceWrites.length, 32, "Expected exact 32 voice writes across all scripted scenarios");
  const wireSuffix = input => input.version > 1 ? "&version=" + input.version : "";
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
  assert.ok(recorded.voiceReads.every(input => [1, 2, 3, 4].includes(input.version)), "Every read names its wire version");
  console.log("Voice settings UI check passed (exact GET/PATCH /settings/voice?scope=windows, scope:'windows' echo on GET/receipt/readbacks, missing/wrong scope rejection, dark & light layout, advertised voices without implicit change, unsupported read-only gating, every change saved by itself with no Save button, rapid edits and slider grouping, 409 with and without a newer value for the same setting, 422 model and setting refusals, stored-but-unavailable Live 1.2 (listed or missing from the list), v4 Live 1.2 settings (offered values only, save, reopen, switch, reset, pre-v4 fallback), iPhone saves followed both ways without writing, older-page saves keep iPhone's edits, failed check named, no iPhone prompts, real mouse and keyboard re-picks of shown values written once and nothing written by opening or focusing, 500/uncertain readback, PC controls never written to the server, read-only runtime models, 404/other-400 failure and legacy-400 older-server fallback).");
  clearTimeout(deadline);
  app.exit(0);
}).catch(e => {
  console.error(e);
  app.exit(1);
});
