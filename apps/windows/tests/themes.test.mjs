import test from "node:test";
import assert from "node:assert/strict";
import { cleanThemes, lookOf, sameLook, themeChange, themeId, themeList, applyThemeEdits, withTheme, withoutTheme, accountThemes, themesText } from "../src/design/themes.mjs";

const fields = { accent: {}, "accent-secondary": {}, "card-glow": { enum: ["primary", "secondary", "custom"] }, "card-glow-color": {}, gradient: { minimum: 0, maximum: 100 },
  frost: { minimum: 0, maximum: 100 }, glass: { minimum: 0, maximum: 100 }, glow: { minimum: 0, maximum: 1 }, radius: { minimum: 0, maximum: 24 }, "app-icon": { enum: ["orange", "red", "teal", "violet"] } };

test("the list keeps the agreed shape: look values only, valid ids, 24 at most", () => {
  const saved = cleanThemes({ "theme-id": "dusk", themes: [
    { id: "dusk", name: "  Dusk  ", values: { accent: "#aa3366", theme: "dark", "surface-page": "#FF0000", gradient: 40, motion: "calm" } },
    { id: "bad id", name: "No" }, { id: "dusk", name: "Twice" }, { id: "empty", name: "" },
    ...Array.from({ length: 30 }, (_, n) => ({ id: "t" + n, name: "T" + n, values: {} })),
  ] });
  assert.equal(saved.themes.length, 24);
  assert.deepEqual(saved.themes[0], { id: "dusk", name: "Dusk", values: { accent: "#AA3366", gradient: 40 } });
  assert.equal(saved["theme-id"], "dusk");
  assert.equal(cleanThemes({ "theme-id": "gone", themes: [] })["theme-id"], null);
  assert.equal(withTheme(saved, { id: "one-more", name: "One more", values: {} }), null);
});

test("a designed theme can be edited and put back; the owner's themes follow the four", () => {
  let saved = cleanThemes(null);
  assert.deepEqual(themeList(saved).map(theme => theme.id), ["orange", "red", "teal", "blue"]);
  saved = withTheme(saved, { id: "teal", name: "Teal", values: { accent: "#14CBA5", "accent-secondary": "#FF00AA", "app-icon": "teal" } });
  saved = withTheme(saved, { id: "my-dusk", name: "My Dusk!", values: lookOf({ accent: "#aa3366", glow: .4, theme: "light" }) });
  const list = themeList(saved);
  assert.deepEqual(list.map(theme => [theme.id, theme.builtIn, theme.edited]), [["orange", true, false], ["red", true, false], ["teal", true, true], ["blue", true, false], ["my-dusk", false, false]]);
  assert.equal(list[2].values["accent-secondary"], "#FF00AA");
  assert.equal(themeList(withoutTheme(saved, "teal"))[2].values["accent-secondary"], "#F0B24F");
});

test("choosing a theme writes every look setting this server takes, with its second colour", () => {
  const blue = themeList(cleanThemes(null))[3];
  const change = themeChange(blue.values, fields);
  assert.deepEqual(change, { "card-glow-color": null, "card-glow": "primary", gradient: 85, frost: 60, glass: 48, glow: 1, radius: 24, accent: "#629DFD", "accent-secondary": "#FFB45C", "app-icon": "violet" });
  assert.equal(themeChange(blue.values, { ...fields, "app-icon": { enum: ["orange", "blue"] } })["app-icon"], "blue");
  assert.ok(sameLook({ ...change, theme: "dark" }, blue.values));
  assert.ok(!sameLook({ ...change, glass: 10 }, blue.values));
});

test("the account's list is used when its server keeps themes, and ids are unique without regard to case", () => {
  assert.equal(accountThemes({ effective: {}, options: { fields: {} } }), null);
  const saved = accountThemes({ effective: { themes: [{ id: "Dusk", name: " Dusk ", values: { accent: "#aa3300" } }, { id: "dusk", name: "Copy", values: {} }], "theme-id": "BLUE" }, options: { fields: { themes: {} } } });
  assert.deepEqual(saved?.themes.map(theme => [theme.id, theme.name, theme.values.accent]), [["Dusk", "Dusk", "#AA3300"]]);
  assert.equal(saved?.["theme-id"], "BLUE");
  // Key order and colour case are no change.
  assert.equal(themesText([{ id: "a", name: "A", values: { glow: 1, accent: "#aa3300" } }]), themesText([{ id: "a", name: "A", values: { accent: "#AA3300", glow: 1 } }]));
});

test("a new theme gets a random id, never one in use", () => {
  assert.match(themeId([]), /^theme-[0-9a-f]{8}$/);
  const rolls = [0xabc, 0xabc, 0x1f];
  assert.equal(themeId(["Theme-00000ABC"], () => rolls.shift() ?? 0), "theme-0000001f");
});

test("edits made on this PC are applied to the account's list as it is now, so the phone's themes stay", () => {
  const theme = (id, accent) => ({ id, name: id, values: { accent } });
  const base = cleanThemes({ themes: [theme("a", "#111111"), theme("b", "#222222")], "theme-id": "b" });
  // Since this PC read the list, the phone added c and deleted b.
  const fresh = cleanThemes({ themes: [theme("a", "#111111"), theme("c", "#333333")], "theme-id": "c" });
  // This PC changed a and added d, and chose nothing new.
  const next = cleanThemes({ themes: [theme("a", "#AAAAAA"), theme("b", "#222222"), theme("d", "#444444")], "theme-id": "b" });
  const merged = applyThemeEdits(fresh, base, next);
  assert.deepEqual(merged.themes.map(item => [item.id, item.values.accent]), [["a", "#AAAAAA"], ["c", "#333333"], ["d", "#444444"]]);
  assert.equal(merged["theme-id"], "c");
  // Removing a theme here takes out only that one; choosing a theme the phone deleted leaves none chosen.
  assert.deepEqual(applyThemeEdits(fresh, base, withoutTheme(base, "a")).themes.map(item => item.id), ["c"]);
  assert.equal(applyThemeEdits(fresh, base, { ...base, "theme-id": "b" })["theme-id"], "c");
  assert.equal(applyThemeEdits(fresh, { ...base, "theme-id": "a" }, base)["theme-id"], null);
});
