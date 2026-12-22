const { app, BrowserWindow } = require("electron");
const { mkdirSync, mkdtempSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

app.setPath("userData", mkdtempSync(join(tmpdir(), "jarvis-assignments-check-")));
app.disableHardwareAcceleration();
const out = process.env.JARVIS_SHOTS || join(tmpdir(), "jarvis-assignments-shots");
mkdirSync(out, { recursive: true });
const deadline = setTimeout(() => {
  console.error("Assignments check timed out");
  app.exit(1);
}, 150000);

const scenarios = ["missing", "sources", "recovered", "retired", "legacy", "foundry"];
const views = [["desktop", 1280, 900], ["narrow", 390, 860]];

void app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1280, height: 900, useContentSize: true, show: false, webPreferences: { offscreen: true, backgroundThrottling: false, sandbox: true, contextIsolation: true } });
  const wc = win.webContents;
  wc.setFrameRate(30);
  wc.on("console-message", (_event, level, message) => {
    if (level >= 3 && !/onMediaStop|jarvisWindow\.notify/.test(message)) console.error("renderer:", message.slice(0, 400));
  });
  await win.loadURL(`http://127.0.0.1:${process.env.JARVIS_PREVIEW_PORT || 5178}/`);
  const failure = await wc.executeJavaScript(`(async () => { try {
    const dep = name => performance.getEntriesByType("resource").find(r => r.name.includes("/deps/" + name + ".js"))?.name;
    const { default: React } = await import(dep("react"));
    const { default: dom } = await import(dep("react-dom_client"));
    const { DesktopSettings } = await import("/src/ui/DesktopSettings.tsx");
    const { settingsDraft } = await import("/src/ui/settingsDraft.ts");

    const table = map => ({ models: Object.keys(map), reasoningEffortsByModel: map });
    const sol = "gpt-6.2-sol", astra = "gpt-6.3-astra", luna = "gpt-6-luna";
    const state = { wire: "candidate", codex: [], vision: [], cat: "arm" };
    let saved = { roles: { codex: { model: sol, reasoningEffort: "high" }, copilot: { model: "cop-a" }, vision: { model: luna } } };
    const legacySaved = { codex: { model: sol, reasoning: "high" }, copilot: { model: "cop-a" }, jarvis: { model: "chat-a", reasoning: "medium" } };
    const reads = [], writes = [];
    const merge = (target, patch) => { for (const [k, v] of Object.entries(patch)) target[k] = v && typeof v === "object" ? merge(target[k] ?? {}, v) : v; return target; };

    const report = () => {
      if (state.wire === "legacy") return {
        settings: { jarvis: legacySaved.jarvis, decisions: { provider: "jev" }, codex: legacySaved.codex, copilot: legacySaved.copilot },
        options: { jarvisModels: ["chat-a", "chat-b"], reasoningEfforts: ["low", "medium", "high"], decisionProviders: ["jev"],
          codexModels: [sol, astra], codexReasoningEfforts: ["default", "medium", "high"], copilotModels: ["cop-a", "cop-b"] },
        credentials: [],
      };
      const codexMap = Object.fromEntries(state.codex.map(m => [m, m === astra ? ["low", "medium"] : ["medium", "high"]]));
      return {
        settings: { decisions: { provider: "jev" }, roles: {
          chat: { model: "chat-a", reasoningEffort: "medium" }, codex: saved.roles.codex, copilot: saved.roles.copilot,
          voice: { model: "rt-a", reasoningEffort: "none" }, vision: saved.roles.vision, image: { model: "img-a" } } },
        options: { decisionProviders: ["jev"],
          ...(state.codex.length || !state.codexSource ? {} : { codexSource: { status: "unavailable", reason: state.codexSource } }),
          roles: { chat: table({ "chat-a": ["medium"] }), codex: table(codexMap), copilot: { models: ["cop-a", "cop-b"] },
            voice: table({ "rt-a": ["none"] }), vision: { models: state.vision }, image: { models: ["img-a"] } },
          runtimeRoles: { transcription: { configuredDeployment: "tr-a", activeDeployment: "tr-a", deployed: true, compatibleDeployments: ["tr-a"], readOnly: true } } },
        credentials: [],
      };
    };
    const catalogue = () => ({
      source: state.cat, ...(state.cat === "fallback" ? { reason: "ARM is unreachable." } : {}),
      deployments: [
        { name: "rt-a", model: "gpt-realtime", version: "1", sku: "GlobalStandard", capacity: 50, capabilities: ["chat"], reasoningEfforts: ["none"] },
        { name: "spare", model: "gpt-5-mini", version: "2", sku: "Standard", capacity: 10, capabilities: ["chat"], reasoningEfforts: ["low"] },
        { name: luna, model: "luna", version: "1", sku: "Standard", capacity: 1, capabilities: [], reasoningEfforts: ["none"] },
      ],
    });
    const options = () => ({ schemaVersion: 1, region: "swedencentral", models: [], deployments: [
      { name: "rt-a", model: "gpt-realtime", version: "1", sku: "GlobalStandard", capacity: 50, provisioningState: "Succeeded", activeRoles: ["voice"], inUse: true, capabilities: ["chat"], editableFields: ["capacity"] },
      { name: "spare", model: "gpt-5-mini", version: "2", sku: "Standard", capacity: 10, provisioningState: "Succeeded", versionUpgradeOption: "NoAutoUpgrade", editableFields: ["capacity"] }] });

    window.jarvisWindow = { onWorkspaceEvent: () => () => {}, notify: () => {}, workspace: async (op, input = {}) => {
      reads.push({ op, input });
      if (op === "settings") return structuredClone(report());
      if (op === "saveSettings") {
        writes.push(structuredClone(input));
        if (state.wire === "legacy") merge(legacySaved, input); else merge(saved, input);
        return structuredClone(report());
      }
      if (op === "models") return catalogue();
      if (op === "deploymentOptions") return options();
      if (op === "piSettings") throw Error("Jarvis returned HTTP 404.");
      throw Error("Unexpected workspace op: " + op);
    } };

    const controller = { account: { name: "sample" }, settingsBaseline: {}, drafts: { settings: settingsDraft({}), pi: settingsDraft({}), voice: settingsDraft({}) } };
    const host = document.createElement("div");
    host.style.cssText = "position:fixed;inset:0;display:flex;background:var(--surface, #191b1e);z-index:10000";
    document.body.append(host);
    const root = dom.createRoot(host);
    let key = 0;
    const mount = () => root.render(React.createElement(DesktopSettings, { controller, key: ++key, openAppearance() {} }));
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const wait = async (f, why) => { for (let i = 0; i < 200; i++) { if (f()) return; await sleep(25); } throw Error("Timeout: " + why); };
    const find = s => host.querySelector(s);
    const button = (name, scope = host) => [...scope.querySelectorAll("button")].find(b => b.innerText.trim() === name && !b.disabled);
    const press = async (name, scope = host) => { await wait(() => button(name, scope), "button " + name + " among " + [...scope.querySelectorAll("button")].map(b => b.innerText.trim() || b.ariaLabel).join("|")); button(name, scope).click(); await sleep(60); };
    const pick = (path, value) => {
      const el = find('[data-field="' + path + '"] select');
      if (!el) throw Error("Missing select " + path);
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(el, value);
      el.dispatchEvent(new Event("change", { bubbles: true }));
    };
    const row = label => { const r = [...host.querySelectorAll(".jv-setrow")].find(r => r.querySelector("b")?.textContent === label); if (!r) throw Error("No row " + label + " among " + [...host.querySelectorAll(".jv-setrow b")].map(b => b.textContent).join("|")); return r; };
    const maybe = label => { try { return row(label); } catch { return null; } };
    const same = (a, b) => { const sort = v => v && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => x < y ? -1 : 1).map(([k, n]) => [k, sort(n)])) : v; return JSON.stringify(sort(a)) === JSON.stringify(sort(b)); };
    const text = () => find(".jv-settings__body")?.textContent || "";
    const count = (haystack, needle) => haystack.split(needle).length - 1;
    const noDeadSelects = why => {
      for (const s of host.querySelectorAll(".jv-settings__body select")) {
        if (![...s.options].some(o => !o.disabled)) throw Error("Dead dropdown " + (s.closest("[data-field]")?.dataset.field ?? s.name) + " " + why);
      }
    };
    const open = async tab => { await sleep(400); await press("Models"); await press(tab); };

    const scenes = {
      async missing() {
        mount();
        await open("Assignments");
        await wait(() => find('[data-assignment-saved="codex"]'), "Codex saved name");
        await wait(() => find('[data-assignment-saved="vision"]'), "Vision saved name");
        const body = text();
        if (find('[data-field="roles.codex.model"] select')) throw Error("Codex rendered a dropdown with no choices");
        if (find('[data-field="roles.vision.model"] select')) throw Error("Vision rendered a dropdown with no choices");
        if (count(body, sol) !== 1) throw Error("Saved Codex name is repeated: " + count(body, sol));
        if (!/High/.test(row("Codex").textContent)) throw Error("Saved Codex effort not shown");
        if (!row("Codex").textContent.includes("The server lists no Codex models.")) throw Error("Codex cause missing: " + row("Codex").textContent);
        if (!row("Vision").textContent.includes("Foundry reports no capabilities for " + luna)) throw Error("Vision cause missing: " + row("Vision").textContent);
        if (/unavailable\\)/.test(body)) throw Error("A missing catalogue was labelled as an unavailable choice");
        if (!button("Refresh choices", row("Codex"))) throw Error("No Refresh choices for Codex");
        for (const label of ["Decisions", "Codex", "Copilot", "Voice", "Vision", "Image", "Transcription"]) if (!row(label)) throw Error("Missing assignment row " + label);
        if (find('[data-field="roles.voice.model"]')) throw Error("The Voice model must not be chosen on Models");
        if (count(body, "Decisions") !== 1 || [...host.querySelectorAll("h4")].some(h => h.textContent === "Decisions")) throw Error("Decisions is labelled more than once");
        if (find('[data-pi-settings="unavailable"] .jv-setalert')) throw Error("PI failure repeated as a second alert");
        if (!/Read only/.test(row("Transcription").textContent)) throw Error("Transcription is not read only");
        if (row("Legacy Chat") === undefined || find('[data-field="roles.chat.model"]')) throw Error("Legacy Chat should be collapsed once under Advanced");
        if (count(body, "Legacy Chat") !== 1) throw Error("Legacy fallback repeats");
        for (const word of ["Role models", "Current setting", "Saved setting"]) if (body.includes(word)) throw Error("Duplicate vocabulary " + word);
        noDeadSelects("missing");
        // Voice is chosen in Settings → Voice; Models only links there.
        await press("Open Voice", row("Voice"));
        await wait(() => find('select[name="local.microphone"]'), "Voice settings opened from Models");
        await open("Assignments");
        await wait(() => find('[data-assignment-saved="codex"]'), "back on Assignments");
      },
      async sources() {
        // Each published reason is explained in plain words; the saved model and effort, and a draft elsewhere, stay put.
        const causes = {
          not_published: "has not been published yet",
          not_configured: "no storage set up",
          invalid: "could not be read",
          oversized: "too large to read",
          unavailable: "could not read the Codex model list",
        };
        pick("roles.copilot.model", "cop-b");
        await wait(() => /1 unsaved change/.test(host.textContent), "draft badge");
        for (const [reason, phrase] of Object.entries(causes)) {
          state.codexSource = reason;
          const before = reads.length;
          await press("Refresh choices", row("Codex"));
          await wait(() => row("Codex").textContent.includes(phrase), "cause " + reason);
          if (row("Codex").textContent.includes("The server lists no Codex models.")) throw Error("Fallback wording shown for " + reason);
          if (!reads.slice(before).filter(r => r.op === "settings").every(r => r.input.fresh === true)) throw Error("Refresh did not bypass the cache for " + reason);
          if (!row("Codex").textContent.includes(sol) || !/High/.test(row("Codex").textContent)) throw Error("Saved Codex assignment lost for " + reason);
          if (find('[data-field="roles.codex.model"] select')) throw Error("A dropdown appeared without choices for " + reason);
          if (find('[data-field="roles.copilot.model"] select').value !== "cop-b") throw Error("Refresh lost the draft for " + reason);
        }
        state.codexSource = "bogus";
        await press("Refresh choices", row("Codex"));
        await wait(() => row("Codex").textContent.includes("The server lists no Codex models."), "unknown reason falls back");
        state.codexSource = undefined;
        if (writes.length) throw Error("Refresh wrote settings");
        await press("Discard");
        await wait(() => find('[data-field="roles.copilot.model"] select').value === "cop-a", "discard");
      },
      async recovered() {
        // A draft on another row must survive the refresh that brings the Codex list back.
        pick("roles.copilot.model", "cop-b");
        await wait(() => /1 unsaved change/.test(host.textContent), "draft badge");
        state.codex = [sol, astra];
        const before = reads.length;
        await press("Refresh choices", row("Codex"));
        await wait(() => find('[data-field="roles.codex.model"] select'), "Codex choices");
        const fresh = reads.slice(before).filter(r => r.op === "settings");
        if (!fresh.length || !fresh.every(r => r.input.fresh === true)) throw Error("Refresh choices did not bypass the cache: " + JSON.stringify(reads.slice(before)));
        if (!reads.slice(before).some(r => r.op === "models")) throw Error("Refresh choices did not reread the catalogue");
        if (find('[data-field="roles.copilot.model"] select').value !== "cop-b") throw Error("Refresh lost the copilot draft");
        if (find('[data-field="roles.codex.model"] select').value !== sol) throw Error("Recovered Codex lost the saved model");
        if (![...find('[data-field="roles.codex.model"] select').options].map(o => o.value).every((v, i) => v === [sol, astra][i])) throw Error("Codex choices are not what the server listed");
        if (writes.length) throw Error("Refresh wrote settings");
        pick("roles.codex.model", astra);
        await wait(() => find('[data-field="roles.codex.reasoningEffort"] select')?.value === "low", "effort follows the model");
        const efforts = [...find('[data-field="roles.codex.reasoningEffort"] select').options].map(o => o.value);
        if (efforts.join() !== "low,medium") throw Error("Effort not limited to the model: " + efforts);
        await press("Save changes");
        await wait(() => writes.length === 1, "save");
        if (!same(writes[0], { roles: { codex: { model: astra, reasoningEffort: "low" }, copilot: { model: "cop-b" } } })) throw Error("Unexpected save: " + JSON.stringify(writes[0]));
        await wait(() => !/\d unsaved/.test(host.textContent), "draft cleared");
        if (find('[data-field="roles.codex.model"] select').value !== astra) throw Error("Receipt did not show the saved Codex model");
      },
      async retired() {
        state.vision = ["v-new", "v-newer"];
        await wait(() => !find('[aria-label="Refresh settings"]')?.disabled, "refresh enabled");
        find('[aria-label="Refresh settings"]').click();
        await wait(() => find('[data-field="roles.vision.model"] select'), "Vision choices");
        const select = find('[data-field="roles.vision.model"] select');
        const kept = [...select.options].find(o => o.value === luna);
        if (!kept || !kept.disabled || !/not offered now/.test(kept.textContent)) throw Error("Retired saved model not marked");
        if (select.value !== luna) throw Error("Retired selection was replaced");
        if ([...select.options].filter(o => !o.disabled).map(o => o.value).join() !== "v-new,v-newer") throw Error("Alternatives not selectable");
        if (button("Refresh choices", row("Vision"))) throw Error("Retired model shown as a missing catalogue");
        pick("roles.vision.model", "v-newer");
        await wait(() => /1 unsaved change/.test(host.textContent), "vision draft");
        await press("Discard");
        await wait(() => find('[data-field="roles.vision.model"] select').value === luna, "discard");
        noDeadSelects("retired");
      },
      async legacy() {
        state.wire = "legacy";
        mount();
        await sleep(400);
        if (find('[role="alert"], .jv-setalert')) throw Error("Legacy page error: " + find('[role="alert"], .jv-setalert').textContent);
        await open("Assignments");
        await wait(() => find('[data-field="codex.model"] select'), "legacy Codex select");
        for (const label of ["Decisions", "Codex", "Copilot"]) if (!row(label)) throw Error("Missing legacy row " + label);
        if (find('[data-field="jarvis.model"]')) throw Error("Legacy Chat should be collapsed");
        pick("codex.model", astra);
        await wait(() => find('[data-field="codex.reasoning"] select')?.value === "high" && /1 unsaved change/.test(host.textContent), "legacy effort kept");
        await press("Show");
        await wait(() => find('[data-field="jarvis.model"] select'), "Legacy Chat");
        await press("Save changes");
        await wait(() => writes.length === 2, "legacy save");
        if (!same(writes[1], { codex: { model: astra } })) throw Error("Unexpected legacy save: " + JSON.stringify(writes[1]));
        noDeadSelects("legacy");
      },
      async foundry() {
        state.wire = "candidate";
        mount();
        await open("Foundry");
        try { await wait(() => maybe("spare") && maybe("rt-a"), "deployment rows"); }
        catch (e) { throw Error(e.message + ": " + (find(".jv-settings__body")?.innerText || find(".jv-settings")?.innerText || host.innerText).replace(/\s+/g, " ").slice(0, 500)); }
        const used = row("rt-a"), spare = row("spare");
        if (!/In use · voice/.test(used.textContent)) throw Error("Role usage missing: " + used.textContent);
        if (count(used.textContent, "In use") !== 1) throw Error("Usage is repeated");
        if (!used.querySelector('button[aria-label="Remove rt-a"]').disabled) throw Error("An in-use deployment can be removed");
        if (spare.querySelector('button[aria-label="Remove spare"]').disabled) throw Error("An idle deployment cannot be removed");
        if (find("[data-deployment-details]")) throw Error("Details are open by default");
        const toggle = spare.querySelector('button[aria-label="Details for spare"]');
        toggle.click();
        await wait(() => find('[data-deployment-details="spare"]'), "details");
        if (toggle.getAttribute("aria-expanded") !== "true" || !/NoAutoUpgrade/.test(find('[data-deployment-details="spare"]').textContent)) throw Error("Details lack metadata");
        spare.querySelector('button[aria-label="Remove spare"]').click();
        await wait(() => button("Request removal of spare"), "removal confirmation");
        if (writes.length !== 2) throw Error("Opening removal wrote something");
        await press("Cancel", spare);
        const filter = find('input[aria-label="Filter deployments"]');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(filter, "spare");
        filter.dispatchEvent(new Event("input", { bubbles: true }));
        await wait(() => !maybe("rt-a") && maybe("spare"), "filter");
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(filter, "");
        filter.dispatchEvent(new Event("input", { bubbles: true }));
        await wait(() => maybe("rt-a"), "filter cleared");
      },
    };
    window.fx = {
      run: async name => { try { await scenes[name](); return ""; } catch (error) { return name + ": " + String((error && error.stack) || error); } },
      theme: mode => { document.documentElement.dataset.theme = mode; },
      layout: () => {
        const pane = find(".jv-settings__body");
        if (!pane) return "no settings body";
        const bad = [];
        if (pane.scrollWidth > pane.clientWidth + 2) bad.push("body overflows " + pane.scrollWidth + ">" + pane.clientWidth);
        for (const el of pane.querySelectorAll("select, button, input")) {
          const r = el.getBoundingClientRect();
          if (r.width && (r.right > innerWidth + 1 || r.left < -1)) bad.push((el.getAttribute("aria-label") || el.name || el.innerText || el.tagName).slice(0, 30) + " leaves the window");
        }
        return bad.slice(0, 4).join("; ");
      },
    };
    return "";
  } catch (error) { return String((error && error.stack) || error); } })()`);
  if (failure) throw Error(failure);

  const wait = ms => new Promise(r => setTimeout(r, ms));
  const shots = [];
  for (const name of scenarios) {
    win.setContentSize(1280, 900);
    await wait(150);
    const fail = await wc.executeJavaScript(`fx.theme("dark"); fx.run(${JSON.stringify(name)})`);
    if (fail) throw Error(fail);
    for (const [label, width, height] of views) {
      win.setContentSize(width, height);
      for (const theme of ["dark", "light"]) {
        await wc.executeJavaScript(`fx.theme(${JSON.stringify(theme)})`);
        await wait(250);
        const bad = await wc.executeJavaScript("fx.layout()");
        if (bad) throw Error(name + " " + label + " " + theme + ": " + bad);
        const file = join(out, `${name}-${label}-${theme}.png`);
        writeFileSync(file, (await wc.capturePage()).toPNG());
        shots.push(file);
      }
    }
  }
  console.log(`Assignments check passed: ${scenarios.join(", ")} (${shots.length} screenshots in ${out}).`);
  clearTimeout(deadline);
  app.exit(0);
}).catch(e => {
  console.error(e);
  app.exit(1);
});
