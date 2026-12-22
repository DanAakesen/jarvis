import test from "node:test";
import assert from "node:assert/strict";
import { factoryColour, factoryColours, factoryTokens } from "../src/design/factory-colours.mjs";
import { contrast, surfaces } from "../src/design/own-theme.mjs";

test("a profile without Factory colours, or with one that is not a colour, shows the standard colour", () => {
  assert.equal(factoryColour({ accent: "#123456" }, "factory-test"), "#59A6F8");
  assert.equal(factoryColour(undefined, "factory-done"), "#21AD73");
  assert.equal(factoryColour({ "factory-decision": "red" }, "factory-decision"), "#EF5356");
  assert.equal(factoryColour({ "factory-decision": null }, "factory-decision"), "#EF5356");
  assert.equal(factoryColour({ "factory-decision": "#abcdef" }, "factory-decision"), "#ABCDEF");
});

test("any picked colour stays visible as a mark and readable as text in both modes", () => {
  for (const picked of ["#000000", "#ffffff", "#141211", "#f7f5f4", "#59a6f8"]) {
    const values = Object.fromEntries(factoryColours.map(({ key }) => [key, picked]));
    for (const mode of ["dark", "light"]) {
      const tokens = factoryTokens(values, mode);
      for (const { name } of factoryColours) for (const surface of surfaces[mode]) {
        assert.ok(contrast(tokens["--factory-" + name], surface) >= 3, `${picked} ${mode} mark on ${surface}`);
        assert.ok(contrast(tokens["--factory-" + name + "-ink"], surface) >= 4.5, `${picked} ${mode} text on ${surface}`);
      }
    }
  }
});

test("a picked colour changes only its own status", () => {
  const tokens = factoryTokens({ "factory-working": "#FFFFFF" }, "dark"), standard = factoryTokens({}, "dark");
  assert.deepEqual(Object.keys(tokens).filter(key => tokens[key] !== standard[key]), ["--factory-working", "--factory-working-ink"]);
});
