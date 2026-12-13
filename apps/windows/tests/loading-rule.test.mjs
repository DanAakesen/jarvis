import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = new URL("../src/", import.meta.url);
function files(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files(path, out); else if (/\.tsx$/.test(entry.name)) out.push(path);
  }
  return out;
}

// One loading rule (src/design/Loading.tsx): the outline of what is coming, never a "Loading…" row.
test("no screen writes a Loading row of its own", () => {
  const found = [];
  for (const file of files(fileURLToPath(root))) {
    if (file.endsWith("Loading.tsx")) continue;
    readFileSync(file, "utf8").split("\n").forEach((line, i) => { if (/>\s*Loading[^<{"]*…|"Loading[^"]*…"|jv-skel/.test(line)) found.push(file + ":" + (i + 1)); });
  }
  assert.deepEqual(found, []);
});

test("reduced motion stops the pulse and the running line and keeps the dimmed state", () => {
  const css = readFileSync(new URL("design/components.css", root), "utf8");
  assert.match(css, /html\[data-motion=reduced\] :is\(\.jv-loading__shape[^{]*\{ animation: none; \}/);
  assert.match(css, /html\[data-motion=reduced\] \.jv-refresh::after \{ display: none; \}/);
  assert.match(css, /\.jv-stale \{ opacity: \.5;/);
  assert.doesNotMatch(css, /data-motion=reduced\][^{]*\.jv-stale \{[^}]*opacity/);
});
