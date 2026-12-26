// Run with Electron while the local Vite preview is listening on port 5178: `npx electron scripts/check-backdrop.cjs`.
// Everything here is synthetic: pictures are drawn on a canvas, the account is a stub, nothing leaves the PC. Set BACKDROP_SHOTS to an
// existing folder to keep a picture of each case.
const { app, BrowserWindow } = require("electron");
const { mkdtempSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { strict: assert } = require("node:assert");

app.setPath("userData", mkdtempSync(join(tmpdir(), "jarvis-backdrop-check-")));
app.disableHardwareAcceleration();
const deadline = setTimeout(() => { console.error("Backdrop check timed out"); app.exit(1); }, 240000);

const renderer = async () => {
  const dep = name => performance.getEntriesByType("resource").find(r => r.name.includes("/deps/" + name + ".js"))?.name;
  const { default: React } = await import(dep("react"));
  const { default: dom } = await import(dep("react-dom_client"));
  const h = React.createElement;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const until = async (test, what) => { for (let i = 0; i < 240; i++) { if (test()) return; await sleep(25); } throw Error("Timed out waiting for " + what); };
  const ok = (value, what) => { if (!value) throw Error(what); };
  const sorted = value => Array.isArray(value) ? value.map(sorted) : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])) : value;
  const same = (got, want, what) => { if (JSON.stringify(sorted(got)) !== JSON.stringify(sorted(want))) throw Error(what + ": expected " + JSON.stringify(want) + ", got " + JSON.stringify(got)); };

  const paint = (w, hh, draw) => { const c = document.createElement("canvas"); c.width = w; c.height = hh; draw(c.getContext("2d"), w, hh); return c.toDataURL("image/png"); };
  const fill = (x, colour, left, top, width, height) => { x.fillStyle = colour; x.fillRect(left, top, width, height); };
  const pictures = {
    white: paint(1600, 1000, (x, w, hh) => fill(x, "#FFFFFF", 0, 0, w, hh)),
    black: paint(1600, 1000, (x, w, hh) => fill(x, "#000000", 0, 0, w, hh)),
    halves: paint(1600, 1000, (x, w, hh) => { fill(x, "#F4F4F4", 0, 0, w / 2, hh); fill(x, "#1B3A6B", w / 2, 0, w / 2, hh); }),
    ramp: paint(1600, 1000, (x, w, hh) => { const g = x.createLinearGradient(0, 0, w, 0); g.addColorStop(0, "#000000"); g.addColorStop(1, "#FFFFFF"); x.fillStyle = g; x.fillRect(0, 0, w, hh); }),
    bands: paint(1600, 1000, (x, w, hh) => ["#FF0000", "#FFFF00", "#00B050", "#2060FF", "#FF00FF"].forEach((c, i) => fill(x, c, i * w / 5, 0, w / 5, hh))),
    tall: paint(900, 1800, (x, w, hh) => { fill(x, "#F4F4F4", 0, 0, w, hh / 2); fill(x, "#1B3A6B", 0, hh / 2, w, hh / 2); }),
    garbage: "data:image/png;base64,iVBORw0KGgo=",
  };
  const revisions = Object.fromEntries([...Object.keys(pictures), "missing", "uploaded"].map((name, i) => [name, (i + 1).toString(16).padStart(32, "0")]));
  pictures.uploaded = pictures.ramp;

  // The account as the new server holds it, or as a server that has never heard of a backdrop holds it.
  const oldFields = { theme: { type: "string", enum: ["system", "dark", "light"] }, accent: { type: ["string", "null"], pattern: "^#[0-9a-fA-F]{6}$" } };
  const newFields = { ...oldFields,
    backdrop: { type: ["string", "null"], enum: ["dots", "color", "image"] },
    "backdrop-color": { type: ["string", "null"], pattern: "^#[0-9a-fA-F]{6}$" },
    "backdrop-image": { type: ["string", "null"], pattern: "^[0-9a-f]{32}$" } };
  const state = { remote: {}, fields: newFields, version: 1, patches: [], uploads: [], fetches: [], pickerOpened: 0 };
  window.jarvisWindow = new Proxy({
    account: async () => ({ name: "fixture" }),
    appearance: async () => ({ data: { appearance: { ...state.remote }, effective: { theme: "dark", accent: "#FFB45C", ...state.remote }, options: { fields: state.fields, orbPresets: [] } }, etag: String(state.version) }),
    saveAppearance: async patch => {
      state.patches.push(JSON.parse(JSON.stringify(patch)));
      // A server refuses a key it does not list, and refuses a colour or a picture choice that has no colour or picture.
      for (const key of Object.keys(patch)) if (!state.fields[key]) throw Error("Invalid setting value");
      const next = { ...state.remote };
      for (const [key, value] of Object.entries(patch)) { if (value === null) delete next[key]; else next[key] = value; }
      const mode = next.backdrop ?? "dots";
      if ((mode === "color" && typeof next["backdrop-color"] !== "string") || (mode === "image" && typeof next["backdrop-image"] !== "string")) throw Error("Invalid setting value");
      state.remote = next; state.version++;
    },
    uploadBackdrop: async (name, bytes) => { state.uploads.push({ name, size: bytes.length }); return { revision: revisions.uploaded }; },
    backdropImage: async (revision, keep) => {
      state.fetches.push({ revision, keep });
      const url = Object.entries(revisions).map(([name, value]) => value === revision ? pictures[name] : null).find(Boolean);
      if (!url) throw Error("There is no such picture.");
      return url;
    },
  }, { get: (o, k) => o[k] ?? (String(k).startsWith("on") ? () => () => {} : async () => {}) });
  // A real file dialog would wait for a person.
  const realClick = HTMLInputElement.prototype.click;
  HTMLInputElement.prototype.click = function () { if (this.type === "file") { state.pickerOpened++; return; } return realClick.call(this); };

  const { AppearanceView } = await import("/src/ui/AppearanceView.tsx");
  const { useAppearance } = await import("/src/ui/useAppearance.ts?fixture");
  const { Backdrop, useBackdrop } = await import("/src/ui/useBackdrop.tsx");
  const { backdropLook } = await import("/src/design/backdrop.mjs");
  await import("/src/design/tokens.css");
  await import("/src/design/components.css");
  await import("/src/design/shell.css");

  let current = null;
  const unmount = () => { current?.root.unmount(); current?.host.remove(); current = null; };
  const mount = (element, style = "") => {
    unmount();
    const host = document.body.appendChild(document.createElement("div"));
    host.className = "jv"; host.style.cssText = style;
    const root = dom.createRoot(host);
    root.render(element);
    current = { root, host };
  };
  const mode = value => { const root = document.documentElement; root.dataset.theme = value; root.dataset.background = "living-aurora"; root.dataset.motion = "reduced"; };
  document.getElementById("root").style.display = "none";

  const Page = () => h(AppearanceView, { controller: useAppearance(), embedded: true });
  const buttons = () => [...document.querySelectorAll("button")];
  const text = label => buttons().find(b => b.textContent.trim() === label);
  const backdropGroup = () => document.querySelector('[role=group][aria-label="Backdrop"]');
  const pressed = label => [...backdropGroup().querySelectorAll("button")].find(b => b.textContent.trim() === label)?.getAttribute("aria-pressed") === "true";
  const choose = async label => { [...backdropGroup().querySelectorAll("button")].find(b => b.textContent.trim() === label).click(); await sleep(80); };
  const saveButton = () => [...document.querySelectorAll("footer button")].find(b => /Save/.test(b.textContent));
  const save = async () => {
    const button = saveButton();
    ok(button && !button.disabled, "Save is not available");
    const before = state.version;
    button.click();
    await until(() => state.version > before, "the save");
    await sleep(150);
  };
  const sample = () => document.querySelector(".jv-backdropsample img.jv-window-backdrop__picture");
  const shown = () => { const image = sample(); return !!image && image.complete && image.naturalWidth > 0; };
  const decoded = url => Uint8Array.from(atob(url.split(",")[1]), c => c.charCodeAt(0));

  // Dan's photo survives a trip to dots and to a colour and back, on the new server, and a removal is the only thing that drops it.
  async function photo() {
    mode("dark");
    Object.assign(state, { fields: newFields, remote: { backdrop: "image", "backdrop-image": revisions.halves }, patches: [], uploads: [], fetches: [], pickerOpened: 0 });
    mount(h(Page), "width:1100px;padding:16px");
    await until(backdropGroup, "the Backdrop section");
    ok(pressed("Picture"), "The saved picture is not the chosen backdrop");
    await until(shown, "the saved picture in the sample");
    ok(state.fetches.some(f => f.revision === revisions.halves && f.keep === true), "The saved picture is not kept for a start without a connection");

    await choose("Dots"); await save();
    same(state.patches.at(-1), { backdrop: "dots" }, "Photo to dots");
    same(state.remote["backdrop-image"], revisions.halves, "The photo is still on the account after dots");
    await choose("Colour"); await save();
    same(state.patches.at(-1), { backdrop: "color", "backdrop-color": "#2A2523" }, "Dots to colour");
    same(state.remote["backdrop-image"], revisions.halves, "The photo is still on the account after a colour");
    await choose("Picture");
    ok(state.pickerOpened === 0, "Going back to the photo opened the file picker");
    ok(pressed("Picture"), "Picture is not chosen");
    await until(shown, "the photo in the sample after going back");
    await save();
    same(state.patches.at(-1), { backdrop: "image" }, "Colour to photo");
    ok(state.uploads.length === 0, "Going back to the photo uploaded it again");
    ok(state.patches.every(p => !("backdrop-image" in p)), "Switching sent the picture: " + JSON.stringify(state.patches));
    same(state.remote["backdrop-image"], revisions.halves, "The photo is not the one Dan chose");

    // Removing the picture is its own button, and the only way the photo is dropped.
    buttons().find(b => b.getAttribute("aria-label") === "Remove picture").click(); await sleep(80);
    await save();
    same(state.patches.at(-1), { "backdrop-image": null, backdrop: "dots" }, "Removing the picture");
    ok(!("backdrop-image" in state.remote), "The removed picture is still on the account");
    await choose("Picture");
    ok(state.pickerOpened === 1, "Choosing Picture without a photo did not offer one");

    // A new picture is read in the page, which allows data: images only, so the sample can show it and Use this picture is offered.
    async function newPicture() {
      const bytes = decoded(pictures.ramp);
      const input = document.querySelector("input[type=file]");
      const transfer = new DataTransfer();
      transfer.items.add(new File([bytes], "synthetic.png", { type: "image/png" }));
      input.files = transfer.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await until(() => text("Use this picture"), "the new picture");
      await until(shown, "the new picture in the sample");
      ok(sample().src.startsWith("data:"), "The new picture is not a data URL");
      ok(document.querySelector('.jv-backdropsample [data-measured="yes"]'), "The new picture was not measured");
      ok(!/could not be read/.test(document.body.textContent), "A readable picture was refused");
      ok(!text("Use this picture").disabled, "Use this picture is disabled for a readable picture");
      const uploaded = state.uploads.length;
      text("Use this picture").click();
      await until(() => state.uploads.length === uploaded + 1, "the upload");
      same(state.uploads.at(-1), { name: "synthetic.png", size: bytes.length }, "Upload");
      await sleep(100);
      await save();
      same(state.patches.at(-1), { backdrop: "image", "backdrop-image": revisions.uploaded }, "Use this picture, then save");
    }
    const kept = () => state.fetches.filter(f => f.revision === revisions.uploaded && f.keep === true).length;
    await newPicture();
    ok(state.uploads.length === 1, "The picture was uploaded before it was used");
    await until(() => kept() === 1, "the saved new picture kept on this PC");

    // The picture is removed and the same one chosen again: the app asks to keep it again, instead of serving a copy it should have forgotten.
    buttons().find(b => b.getAttribute("aria-label") === "Remove picture").click(); await sleep(80);
    await save();
    ok(!("backdrop-image" in state.remote), "The removed new picture is still on the account");
    await choose("Picture");
    await newPicture();
    await until(() => kept() === 2, "the same picture kept again after it was removed");
    return "photo kept across dots and colour (no picture key sent, no upload, no picker); removal only by its own button; new picture previewed, uploaded and saved, and kept again when chosen again after a removal";
  }

  // A server that does not list the Backdrop fields shows the Backdrop choices unavailable, with the reason, and is sent no backdrop key.
  async function registry(partial) {
    mode("dark");
    Object.assign(state, { fields: partial ? { ...oldFields, backdrop: newFields.backdrop } : oldFields, remote: {}, patches: [], uploads: [], fetches: [], pickerOpened: 0 });
    mount(h(Page), "width:1100px;padding:16px");
    await until(() => document.querySelector("select.jv-select"), "the page");
    const group = backdropGroup();
    ok(group, "A server without the Backdrop fields shows no Backdrop section");
    const choices = [...group.querySelectorAll("button")];
    same(choices.map(b => b.textContent.trim()), ["Dots", "Colour", "Picture"], "The unavailable Backdrop choices");
    ok(choices.every(b => b.disabled), "A Backdrop choice can be pressed on a server that does not offer it");
    ok(pressed("Dots"), "The page is not shown as dots");
    ok(/does not offer a backdrop yet/.test(document.body.textContent), "The Backdrop section does not say why it is unavailable");
    ok(!document.querySelector("input[type=file]") && state.pickerOpened === 0, "A picture can be picked on a server that does not offer the Backdrop");
    ok(/Presentation/.test(document.body.textContent) && /Density/.test(document.body.textContent), "The rest of the page is missing");
    choices.forEach(b => b.click());
    await sleep(80);
    const select = document.querySelector("select.jv-select");
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(select, "light");
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await sleep(80);
    await save();
    same(state.patches, [{ theme: "light" }], "Saving on a server without the Backdrop fields");
    same(backdropLook({ theme: "dark", accent: "#FFB45C" }, "dark").kind, "dots", "The page behind the app on that server");
    same(state.fetches, [], "A picture was fetched from a server without the Backdrop fields");
    return partial ? "a server that lists only some of the fields: choices unavailable with the reason" : "a server without the fields: choices unavailable with the reason, nothing sent for them, theme saves alone, page stays dots";
  }

  // The page behind the app, drawn the way the app draws it.
  const Stage = ({ values }) => { const b = useBackdrop(values, null); return h(Backdrop, { kind: b.kind, look: b.look, picture: b.picture.url, veil: b.veil }); };
  async function stage(values, expectKind) {
    mode(values.theme);
    mount(h(Stage, { values }), "position:fixed;inset:0;isolation:isolate;z-index:2147483000");
    const page = () => document.querySelector(".jv-window-backdrop");
    await until(page, "the backdrop");
    if (expectKind === "image") await until(() => { const p = page(); const i = p?.querySelector("img.jv-window-backdrop__picture"); return i?.complete && i.naturalWidth > 0 && p.querySelector('[data-measured="yes"]'); }, "the picture and its cover");
    else await until(() => page().dataset.backdrop === expectKind, "the " + expectKind + " backdrop");
    await sleep(300);
    return { kind: page().dataset.backdrop, measured: page().querySelector("[data-measured]")?.dataset.measured ?? null };
  }
  window.__bd = { revisions, photo, registry, stage };
  return "ready";
};

void app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 960, height: 600, useContentSize: true, frame: false, show: false, webPreferences: { offscreen: true, backgroundThrottling: false, sandbox: true, contextIsolation: true } });
  const wc = win.webContents;
  wc.setFrameRate(30);
  const contracts = await import("@jarvis/contracts");
  await win.loadURL("http://127.0.0.1:" + (process.env.JARVIS_PREVIEW_PORT || 5178) + "/");
  await wc.executeJavaScript("(" + renderer.toString() + ")()");
  const run = expression => wc.executeJavaScript(expression);
  const keep = process.env.BACKDROP_SHOTS;

  const channel = new Float64Array(256).map((_, i) => { const u = i / 255; return u <= 0.04045 ? u / 12.92 : ((u + 0.055) / 1.055) ** 2.4; });
  const luminance = (r, g, b) => 0.2126 * channel[r] + 0.7152 * channel[g] + 0.0722 * channel[b];
  const ratio = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  const rgb = hex => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16));
  assert.ok(Math.abs(ratio(luminance(...rgb("#FFFFFF")), luminance(...rgb("#b6afae"))) - contracts.contrastRatio("#FFFFFF", "#b6afae")) < 1e-9, "Contrast is not worked out as the contracts do");

  async function capture(name, mode) {
    const image = await wc.capturePage();
    if (keep) writeFileSync(join(keep, name + "-" + mode + ".png"), image.toPNG());
    const { width, height } = image.getSize(), bitmap = image.toBitmap();
    const ink = ["muted", "faint"].map(key => luminance(...rgb(contracts.backdropPalettes[mode][key])));
    const worst = [Infinity, Infinity];
    for (let at = 0; at < width * height; at++) {
      const tone = luminance(bitmap[at * 4 + 2], bitmap[at * 4 + 1], bitmap[at * 4]);
      for (let i = 0; i < 2; i++) { const value = ratio(tone, ink[i]); if (value < worst[i]) worst[i] = value; }
    }
    const mean = (left, top, right, bottom) => {
      const sum = [0, 0, 0]; let n = 0;
      for (let y = Math.floor(top * height); y < Math.floor(bottom * height); y++) for (let x = Math.floor(left * width); x < Math.floor(right * width); x++) { const at = (y * width + x) * 4; sum[0] += bitmap[at + 2]; sum[1] += bitmap[at + 1]; sum[2] += bitmap[at]; n++; }
      return sum.map(v => v / n);
    };
    return { muted: worst[0], faint: worst[1], mean };
  }
  const near = (got, want, tolerance, what) => assert.ok(got.every((v, i) => Math.abs(v - want[i]) <= tolerance), what + ": expected about " + want + ", got " + got.map(v => Math.round(v)));
  const { muted: needMuted, faint: needFaint } = contracts.backdropContrast;
  // Compositing rounds each channel and the mask is scaled smoothly, so a hair under the target is not a failure.
  const slack = 0.1;
  const lines = [];
  const readable = (name, mode, got) => {
    assert.ok(got.muted >= needMuted - slack, name + " (" + mode + "): body text would be " + got.muted.toFixed(2) + ":1");
    assert.ok(got.faint >= needFaint - slack, name + " (" + mode + "): quiet text would be " + got.faint.toFixed(2) + ":1");
    lines.push(name.padEnd(16) + mode.padEnd(6) + " body " + got.muted.toFixed(2) + "  quiet " + got.faint.toFixed(2));
  };

  console.log("settings:", await run("__bd.photo()"));
  console.log("settings:", await run("__bd.registry(false)"));
  console.log("settings:", await run("__bd.registry(true)"));

  const kept = { dark: { halves: ["right", "#1B3A6B"], black: ["all", "#000000"], tall: ["bottom", "#1B3A6B"] }, light: { halves: ["left", "#F4F4F4"], white: ["all", "#FFFFFF"], tall: ["top", "#F4F4F4"] } };
  const region = { all: [0.05, 0.05, 0.95, 0.95], left: [0.05, 0.05, 0.4, 0.95], right: [0.6, 0.05, 0.95, 0.95], top: [0.05, 0.05, 0.95, 0.4], bottom: [0.05, 0.6, 0.95, 0.95] };
  const veiled = { dark: { halves: ["left", "#F4F4F4"], white: ["all", "#FFFFFF"], tall: ["top", "#F4F4F4"] }, light: { halves: ["right", "#1B3A6B"], black: ["all", "#000000"], tall: ["bottom", "#1B3A6B"] } };
  for (const mode of ["dark", "light"]) {
    for (const name of ["white", "black", "halves", "ramp", "bands", "tall"]) {
      const shown = await run(`__bd.stage({theme:"${mode}",backdrop:"image","backdrop-image":__bd.revisions.${name}},"image")`);
      assert.equal(shown.kind, "image");
      const got = await capture("picture-" + name, mode);
      readable("picture " + name, mode, got);
      // Where the picture already reads, it is shown as it is.
      const own = kept[mode][name];
      if (own) near(got.mean(...region[own[0]]), rgb(own[1]), 12, name + " (" + mode + ") should show its own colour where it already reads");
      // Where it does not, it is covered: the area is no longer the picture's colour.
      const cover = veiled[mode][name];
      if (cover) { const area = got.mean(...region[cover[0]]), picture = rgb(cover[1]); assert.ok(area.some((v, i) => Math.abs(v - picture[i]) > 30), name + " (" + mode + ") is not covered where it must be"); }
    }
    for (const colour of ["#FFFFFF", "#000000", "#FF0000", "#FFFF00", "#2A2523", "#EAE4DF"]) {
      const shown = await run(`__bd.stage({theme:"${mode}",backdrop:"color","backdrop-color":"${colour}"},"color")`);
      assert.equal(shown.kind, "color");
      const got = await capture("colour-" + colour.slice(1), mode);
      readable("colour " + colour, mode, got);
      near(got.mean(...region.all), rgb(contracts.readableBackdropColor(colour, mode)), 2, colour + " (" + mode + ") is not the adjusted colour");
    }
  }
  // A picture that cannot be fetched or read leaves the dotted page, and nothing about the saved choice changes.
  for (const name of ["missing", "garbage"]) {
    const shown = await run(`__bd.stage({theme:"dark",backdrop:"image","backdrop-image":__bd.revisions.${name}},"dots")`);
    assert.equal(shown.kind, "dots", name + " did not fall back to the dotted page");
    lines.push(("picture " + name).padEnd(22) + "falls back to dots");
  }
  await frame();
  console.log(lines.join("\n"));
  console.log("Backdrop check passed.");
  clearTimeout(deadline);
  app.exit(0);

  // The whole app: a colour lies under the title bar and navigation as well as the pages, and the dotted page stays as designed.
  async function frame() {
    win.setContentSize(1280, 800);
    await win.loadURL("http://127.0.0.1:" + (process.env.JARVIS_PREVIEW_PORT || 5178) + "/");
    const evaluate = (fn, arg) => wc.executeJavaScript("(" + fn.toString() + ")(" + JSON.stringify(arg ?? null) + ")");
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const click = async label => {
      for (let i = 0; i < 100; i++) {
        if (await evaluate(name => { const button = [...document.querySelectorAll("button")].find(x => x.getAttribute("aria-label") === name || x.textContent.trim() === name); button?.click(); return Boolean(button); }, label)) return;
        await sleep(50);
      }
      throw Error("Missing button " + label);
    };
    await sleep(800);
    await evaluate(() => localStorage.setItem("jarvis.windows.opening-screen.v1", "false"));
    await click("Open Chat"); await sleep(600);
    await click("Expand to full app"); await sleep(900);
    const look = async values => {
      await evaluate(async values => {
        const section = document.querySelector(".full-chat-app");
        let fiber = section[Object.keys(section).find(key => key.startsWith("__reactFiber$"))];
        while (fiber && !fiber.memoizedProps?.appearance?.save) fiber = fiber.return;
        await fiber.memoizedProps.appearance.save(values);
      }, values);
      await click("Settings"); await sleep(500);
      const settings = await evaluate(() => {
        const section = document.querySelector(".full-chat-app");
        const paint = selector => getComputedStyle(document.querySelector(selector)).backgroundColor;
        const layers = [...section.querySelectorAll(".jv-window-backdrop")];
        const box = layers[0].getBoundingClientRect(), all = section.getBoundingClientRect();
        return { layers: layers.length, frame: layers[0].parentElement === section, covers: Math.abs(box.top - all.top) <= 1 && Math.abs(box.height - all.height) <= 2,
          title: paint(".window-titlebar.jv"), rail: paint(".jv-rail"), card: paint(".jv-setlist") };
      });
      await click("Chat"); await sleep(700);
      // The scene behind Chat fades out on the left, over the chosen colour and not over a layer of the page colour.
      settings.sceneAlpha = await evaluate(() => {
        const canvas = document.querySelector(".jv-ic-field__sky");
        return canvas.getContext("2d").getImageData(2, canvas.height - 3, 1, 1).data[3];
      });
      return settings;
    };
    const opaque = colour => !/\/ 0\.\d+\)$|^rgba\(/.test(colour);
    const dots = await look({ theme: "dark", backdrop: "dots" });
    assert.ok(!dots.frame && dots.layers === 1, "The dotted page must stay behind the pages only");
    assert.ok(opaque(dots.title) && opaque(dots.rail) && dots.sceneAlpha === 255, "Dots changed the designed frame: " + JSON.stringify(dots));
    const colour = await look({ theme: "dark", backdrop: "color", "backdrop-color": "#3D1C17" });
    assert.ok(colour.frame && colour.covers && colour.layers === 1, "One backdrop must cover the whole window: " + JSON.stringify(colour));
    assert.ok(!opaque(colour.title) && !opaque(colour.rail), "The title bar and navigation must let the backdrop through: " + JSON.stringify(colour));
    assert.notEqual(colour.card, dots.card, "Cards must take their shade from the backdrop");
    assert.ok(colour.sceneAlpha < 64, "The scene behind Chat covers the backdrop: alpha " + colour.sceneAlpha);
    const solid = await evaluate(() => {
      const root = document.documentElement, was = root.dataset.transparency;
      root.dataset.transparency = "solid";
      const rail = getComputedStyle(document.querySelector(".jv-rail")).backgroundColor;
      root.dataset.transparency = was;
      return rail;
    });
    assert.ok(opaque(solid) && solid !== dots.rail, "Solid surfaces must be opaque shades of the backdrop: " + solid);
    assert.deepEqual(await look({ backdrop: "dots" }), dots, "Going back to Dots must restore the designed frame");
    lines.push("app frame         colour under title bar and navigation, Dots restored");
  }
}).catch(error => {
  console.error(error);
  app.exit(1);
});
