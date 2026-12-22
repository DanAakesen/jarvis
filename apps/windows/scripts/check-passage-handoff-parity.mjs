// Joined offline parity check for the passage hand-off: the Windows app as integrated in this checkout against the real backend
// at two pinned commits that no ref contains together (their histories diverge, so they are staged one after the other and
// never merged). Run from apps/windows:
//   node scripts/check-passage-handoff-parity.mjs [--keep]            both pins
//   node scripts/check-passage-handoff-parity.mjs --joined            adds the hidden Chromium suite on the receipt pin
//   node scripts/check-passage-handoff-parity.mjs --pin receipt|marker  one pin only
//   node scripts/check-passage-handoff-parity.mjs --negative-controls  proves that the check itself fails when it must
//
// It never edits another checkout. It stages each pinned commit with `git archive` (never a working tree), links the
// dependencies of an existing backend install read-only, and stages the Windows app's own files at apps/windows beside the
// backend: the real import closure of electron/workspace-feed.mjs (and, for the marker pin, the draft hand-off module), at
// the path the backend suites import it from (../../../windows/electron/workspace-feed.mjs). It then runs each pin's suites
// with the backend's own vitest and an explicit JARVIS_REQUIRE_WINDOWS_APP=1 in the child environment:
//   receipt pin (see `pins`): the stop receipt and passage request against the Windows handler, scripts/passage-handoff-parity.vitest.mts
//     (the feed against the channel) and, with --joined, scripts/passage-joined.vitest.mts (the real feed, panel and hidden
//     Chromium pages against the real channel, receipt route, hand-off and draft routes)
//   marker pin: the backend's tool route and receipt suites against the Windows handler, its draft marker suite, and
//     scripts/passage-marker-parity.vitest.mts (what the backend's real draft routes serve, verified and joined by the Windows
//     draft hand-off module)
// A check fails, and never passes, when a Windows export is missing, a Windows dependency does not stage, a suite is
// missing, empty or did not run, any test fails, or any required test is skipped. Nothing is installed, shown, focused,
// typed into or sent. The hidden Chromium suite starts Electron offscreen from creation; the runner stops only the Electron
// processes whose command line names its own staged folder, and says so when one had to be stopped.
//
// Needs: both pinned commits in this repository's git objects, and a checkout with installed `node_modules` (vitest, fastify,
// zod). Override with PARITY_BACKEND_COMMIT (receipt pin), PARITY_MARKER_COMMIT, PARITY_BACKEND_DEPS and, for --joined,
// PARITY_ELECTRON. When something is missing the check says so and exits 2; a failed check exits 1; it never passes without
// having run.
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const windowsDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const withElectron = process.argv.includes("--joined");
const onlyPin = process.argv.includes("--pin") ? process.argv[process.argv.indexOf("--pin") + 1] : undefined;
const candidates = [process.env.PARITY_BACKEND_DEPS, "C:/Repo/copilot-worktrees/Jarvis/t3-7ffc4653-2b06a68a3333afc4", "C:/Repo/Jarvis"].filter(Boolean);
const feedEntry = "electron/workspace-feed.mjs";
const feedExports = ["workspaceFeed", "stoppedPassageWire", "passageRequest"];
const windowsSentinel = "ran against a Windows app that answers both the stop and the passage request, with none of its tests skipped";
// Two backend lineages that diverge (their merge base is old and merging them conflicts in the hand-off itself), so each is its own pin.
// `copy` puts a Windows-owned vitest file beside the backend's own tests; `windows` names Windows files the closure of the feed does not reach.
const pins = [
  {
    name: "receipt",
    commit: process.env.PARITY_BACKEND_COMMIT || "402037663",
    mustContain: "7bbf99f22",
    suites: [
      { file: "src/core/windows-device-receipt.test.ts", sentinel: windowsSentinel },
      { file: "src/core/passage-handoff-parity.test.mts", copy: "passage-handoff-parity.vitest.mts" },
    ],
    electronSuite: { file: "src/core/passage-joined.test.mts", copy: "passage-joined.vitest.mts" },
    windows: [],
  },
  {
    name: "marker",
    commit: process.env.PARITY_MARKER_COMMIT || "a80ce38df",
    mustContain: "c376e1495",
    suites: [
      { file: "src/core/windows-passage-tool.test.ts", sentinel: windowsSentinel },
      { file: "src/core/windows-device-receipt.test.ts", sentinel: windowsSentinel },
      { file: "src/core/draft-handoff.test.ts" },
      { file: "src/core/passage-marker-parity.test.mts", copy: "passage-marker-parity.vitest.mts" },
    ],
    windows: ["src/chat/draft-handoff.ts"],
  },
];
const selectedPins = onlyPin ? pins.filter(pin => pin.name === onlyPin) : pins;
// Static and dynamic relative imports; anything else (node: built-ins, @jarvis/contracts) resolves from the staged node_modules.
const importPattern = /\b(?:import|export)\b[^"'`;]*?\bfrom\s*["']([^"']+)["']|\bimport\s*["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/g;

class CannotRun extends Error {}
const git = (args, cwd = windowsDir) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const slash = path => path.split("\\").join("/");
const firstProblemLine = text => (text.split("\n").find(line => /error/i.test(line)) ?? text.split("\n").find(line => line.trim()) ?? "no output").trim();

/** Every file of the Windows app that `electron/workspace-feed.mjs` reaches through relative imports, and the extra files a pin names. */
function windowsImportClosure(extra = []) {
  const found = new Set();
  const queue = [feedEntry, ...extra];
  while (queue.length) {
    const file = queue.pop();
    if (found.has(file)) continue;
    const path = join(windowsDir, file);
    if (!existsSync(path)) throw new CannotRun(`${file} is imported by the Windows app but is not in ${windowsDir}`);
    found.add(file);
    if (!/\.(?:mjs|cjs|js)$/.test(file)) continue;
    for (const match of readFileSync(path, "utf8").matchAll(importPattern)) {
      const specifier = match[1] ?? match[2] ?? match[3];
      if (specifier?.startsWith(".")) queue.push(slash(relative(windowsDir, resolve(dirname(path), specifier))));
    }
  }
  return [...found].sort();
}

/** The Electron the hidden Chromium suite runs: an explicit one, this checkout's own, or an existing install. Read-only. */
function findElectron(deps) {
  const roots = [windowsDir, join(deps, "apps", "windows"), "C:/Repo/Jarvis/apps/windows"];
  const found = [process.env.PARITY_ELECTRON, ...roots.map(root => join(root, "node_modules", "electron", "dist", "electron.exe"))].find(path => path && existsSync(path));
  if (!found) throw new CannotRun("--joined needs an installed Electron (set PARITY_ELECTRON)");
  return found;
}

/** One pinned backend and the integrated Windows app in one temporary tree. Dispose it when done. */
function stage(pin) {
  let full;
  try { full = git(["rev-parse", "--verify", pin.commit + "^{commit}"]); } catch { throw new CannotRun(`commit ${pin.commit} (${pin.name} pin) is not in this repository's git objects (fetch it first)`); }
  try { git(["merge-base", "--is-ancestor", pin.mustContain, full]); } catch { throw new CannotRun(`backend commit ${pin.commit} does not contain ${pin.mustContain}, which the ${pin.name} pin needs`); }
  const repo = git(["rev-parse", "--show-toplevel"]);
  const deps = candidates.find(dir => existsSync(join(dir, "node_modules", "vitest", "vitest.mjs")) && existsSync(join(dir, "node_modules", "fastify")));
  if (!deps) throw new CannotRun("no checkout with installed vitest and fastify found in: " + candidates.join(", "));
  const windowsFiles = windowsImportClosure(pin.windows);
  const electron = withElectron && pin.electronSuite ? findElectron(deps) : undefined;
  const suites = [...pin.suites, ...(electron ? [pin.electronSuite] : [])];

  const root = mkdtempSync(join(tmpdir(), "jarvis-passage-parity-"));
  const links = [];
  const link = (target, path) => { symlinkSync(target, path, "junction"); links.push(path); };
  const staged = { root, full, deps, repo, links, pin, suites, electron, windowsFiles, backend: join(root, "apps", "backend"), windows: join(root, "apps", "windows") };
  try {
    const tar = join(root, "pinned.tar");
    git(["archive", "--format=tar", "-o", tar, full, "apps/backend", "packages/contracts", "agents", "package.json", "tsconfig.base.json"], repo);
    execFileSync("tar", ["-xf", tar, "-C", root]);
    unlinkSync(tar);

    mkdirSync(join(root, "node_modules", "@jarvis"), { recursive: true });
    for (const entry of readdirSync(join(deps, "node_modules"))) {
      const source = join(deps, "node_modules", entry);
      if (entry === "@jarvis" || entry === ".bin" || !statSync(source).isDirectory()) continue;
      link(source, join(root, "node_modules", entry));
    }
    // The pinned contracts come from the commit itself, never from the dependency checkout's working tree.
    link(join(root, "packages", "contracts"), join(root, "node_modules", "@jarvis", "contracts"));

    const toStage = ["package.json", ...windowsFiles];
    if (electron) toStage.push(...["electron", "shared"].flatMap(dir => listFiles(dir)), "scripts/check-realtime-reading.mjs", "scripts/realtime-reading-joined.mjs");
    for (const file of new Set(toStage)) {
      if (!existsSync(join(windowsDir, file))) continue;
      mkdirSync(dirname(join(staged.windows, file)), { recursive: true });
      copyFileSync(join(windowsDir, file), join(staged.windows, file));
    }
    for (const suite of suites) if (suite.copy) copyFileSync(join(windowsDir, "scripts", suite.copy), join(staged.backend, suite.file));
  } catch (error) { dispose(staged); throw error; }
  return staged;
}

/** Every file under one directory of the Windows app, relative to it. */
function listFiles(dir) {
  return readdirSync(join(windowsDir, dir), { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => slash(relative(windowsDir, join(entry.parentPath, entry.name))));
}

/** The Electron processes this run started, found by the staged folder in their command line and nothing else. Returns how many had to be stopped. */
function stopFixture(staged) {
  if (!staged.electron) return 0;
  const listing = spawnSync("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process -Filter \"Name='electron.exe'\" | ForEach-Object { \"$($_.ProcessId)`t$($_.CommandLine)\" }"], { encoding: "utf8", timeout: 30_000 });
  const own = String(listing.stdout ?? "").split(/\r?\n/).map(line => line.split("\t")).filter(([pid, command]) => /^\d+$/.test(pid) && command?.toLowerCase().includes(staged.root.toLowerCase()));
  for (const [pid] of own) spawnSync("taskkill", ["/PID", pid, "/T", "/F"], { stdio: "ignore", timeout: 30_000 });
  return own.length;
}

function dispose(staged) {
  const stopped = stopFixture(staged);
  if (stopped) console.warn(`quit hang: ${stopped} Electron process(es) of this run's own fixture were still running and were stopped by pid`);
  // Junctions go first so removing the stage can never reach into the dependency checkout.
  for (const path of staged.links) { try { unlinkSync(path); } catch { /* already gone */ } }
  try { rmSync(staged.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }); } catch (error) { console.error("could not remove the stage " + staged.root + ": " + error.code); }
}

/** The exports the backend suites need from the staged Windows feed; a feed that does not load is a missing export too. */
function missingWindowsExports(staged) {
  const url = pathToFileURL(join(staged.windows, feedEntry)).href;
  const code = `const m=await import(${JSON.stringify(url)});console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(feedExports)}.map(n=>[n,typeof m[n]]))))`;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: staged.root, encoding: "utf8" });
  if (run.status !== 0) return [`the staged Windows feed does not load: ${firstProblemLine(run.stderr || run.stdout || "")}`];
  const types = JSON.parse(run.stdout.trim().split("\n").pop());
  return feedExports.filter(name => types[name] !== "function").map(name => `the Windows feed does not export ${name}()`);
}

/** What vitest reported, judged strictly: each required suite ran, held tests, and none failed, skipped or was named skipped. */
function judge(resultFile, exitStatus, suites) {
  const problems = [];
  const counts = [];
  let report;
  try { report = JSON.parse(readFileSync(resultFile, "utf8")); } catch { return { problems: ["vitest wrote no result, so no suite ran"], counts }; }
  for (const suite of suites) {
    const entry = report.testResults?.find(result => slash(String(result.name)).endsWith("/" + suite.file));
    if (!entry) { problems.push(`missing suite: ${suite.file} did not run`); continue; }
    const tests = entry.assertionResults ?? [];
    const failed = tests.filter(test => test.status === "failed");
    const passed = tests.filter(test => test.status === "passed");
    const skipped = tests.filter(test => test.status !== "passed" && test.status !== "failed" || /^SKIPPED\b/.test(test.title ?? ""));
    counts.push({ file: suite.file, total: tests.length, passed: passed.length, failed: failed.length, skipped: skipped.length });
    if (!tests.length) problems.push(`${suite.file} ran no tests${entry.message ? ": " + firstProblemLine(entry.message) : ""}`);
    if (failed.length) problems.push(`${failed.length} failed in ${suite.file}: ${failed.slice(0, 3).map(test => test.title).join("; ")}`);
    if (skipped.length) problems.push(`${skipped.length} required test(s) skipped in ${suite.file}: ${skipped.slice(0, 3).map(test => test.title).join("; ")}`);
    if (suite.sentinel && !passed.some(test => test.title === suite.sentinel)) {
      problems.push(`the required Windows app sentinel did not pass in ${suite.file} (JARVIS_REQUIRE_WINDOWS_APP was not honoured, or the Windows app lacks what it needs)`);
    }
  }
  if (!problems.length && exitStatus !== 0) problems.push(`vitest exited with ${exitStatus}`);
  return { problems, counts };
}

/** One run of a pin's suites on a staged tree. `preflight: false` leaves the missing-export decision to the backend suite's own sentinel. */
function run(staged, { preflight = true, live = false } = {}) {
  const absent = staged.suites.filter(suite => !existsSync(join(staged.backend, suite.file)));
  if (absent.length) return { problems: absent.map(suite => `missing suite: ${suite.file} is not in the staged backend`), counts: [] };
  if (preflight) {
    const problems = missingWindowsExports(staged);
    if (problems.length) return { problems, counts: [] };
  }
  const resultFile = join(staged.root, "vitest-result.json");
  const env = { ...process.env, JARVIS_REQUIRE_WINDOWS_APP: "1", PARITY_FEED_DIR: staged.windows };
  if (staged.electron) Object.assign(env, { PARITY_ELECTRON: staged.electron, PARITY_REALTIME_SCRIPT: join(staged.windows, "scripts", "check-realtime-reading.mjs") });
  const result = spawnSync(process.execPath, [
    join(staged.root, "node_modules", "vitest", "vitest.mjs"), "run", ...staged.suites.map(suite => suite.file),
    "--reporter=default", "--reporter=json", `--outputFile.json=${resultFile}`,
  ], { cwd: staged.backend, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 15 * 60_000, stdio: live ? "inherit" : ["ignore", "pipe", "pipe"], env });
  if (result.error) return { problems: [`vitest could not finish: ${result.error.message}`], counts: [] };
  return judge(resultFile, result.status, staged.suites);
}

function describeStage(staged) {
  const sha = git(["rev-parse", "--short=9", "HEAD"]);
  const changed = git(["status", "--porcelain", "--", ...staged.windowsFiles.map(file => slash(relative(staged.repo, join(windowsDir, file))))], staged.repo);
  console.log(`${staged.pin.name} pin: backend commit ${staged.full.slice(0, 9)} (git archive, contains ${staged.pin.mustContain}), dependencies from ${staged.deps}`);
  console.log(`Windows ${sha}: ${staged.windowsFiles.length} files staged at apps/windows from ${windowsDir} (${staged.windowsFiles.join(", ")})`);
  if (staged.electron) console.log(`hidden Chromium suite: Electron ${staged.electron}, offscreen from creation, stopped by pid when it does not quit`);
  if (changed) console.log("WARNING: staged Windows files differ from the commit above:\n" + changed);
}

function printCounts(counts) {
  for (const count of counts) console.log(`  ${count.file}: ${count.passed} passed, ${count.failed} failed, ${count.skipped} skipped, ${count.total} total`);
  const sum = key => counts.reduce((total, count) => total + count[key], 0);
  console.log(`  ${counts.length} suites: ${sum("passed")} passed, ${sum("failed")} failed, ${sum("skipped")} skipped, ${sum("total")} total`);
}

function runPins() {
  if (!selectedPins.length) throw new CannotRun(`no pin named ${onlyPin}; the pins are ${pins.map(pin => pin.name).join(", ")}`);
  let failed = false;
  for (const pin of selectedPins) {
    const staged = stage(pin);
    try {
      describeStage(staged);
      const { problems, counts } = run(staged, { live: true });
      printCounts(counts);
      if (problems.length) {
        failed = true;
        console.error(`parity FAILED on the ${pin.name} pin:\n` + problems.map(problem => "  - " + problem).join("\n"));
      } else console.log(`parity ok on the ${pin.name} pin: the integrated Windows app and the pinned backend agree, with no required test skipped`);
    } finally {
      if (process.argv.includes("--keep")) console.log("kept " + staged.root);
      else dispose(staged);
    }
  }
  return failed ? 1 : 0;
}

/** Replaces text in one staged file; a control whose target moved is reported as stale, never silently passed. */
const change = (area, file, from, to) => staged => {
  const path = join(staged[area], file);
  const text = readFileSync(path, "utf8");
  const next = text.replace(from, to);
  if (next === text) throw new CannotRun(`negative control is stale: ${from} not found in ${file}`);
  writeFileSync(path, next);
};

/** Proves in temporary staging that the check fails for each thing it must fail for, and passes on the unmodified stage. */
function runControls() {
  const dependency = () => windowsImportClosure().find(file => file !== feedEntry && file.startsWith("shared/"));
  const receipt = pins.find(pin => pin.name === "receipt");
  const marker = pins.find(pin => pin.name === "marker");
  const controls = [
    { name: "unmodified stage passes", expect: null },
    { name: "missing Windows export", expect: /does not export passageRequest/, mutate: change("windows", feedEntry, "export function passageRequest(", "function passageRequest(") },
    {
      name: "missing Windows export, preflight bypassed, caught by the backend sentinel", expect: /sentinel did not pass|failed in/, options: { preflight: false },
      mutate: change("windows", feedEntry, "export function passageRequest(", "function passageRequest("),
    },
    {
      name: "missing Windows dependency", expect: /staged Windows feed does not load/,
      mutate: staged => rmSync(join(staged.windows, dependency()), { force: true }),
    },
    { name: "missing suite", expect: /missing suite: src\/core\/windows-device-receipt/, mutate: staged => rmSync(join(staged.backend, staged.suites[0].file), { force: true }) },
    { name: "failing test", expect: /failed in/, mutate: change("windows", feedEntry, 'status:"resolved"', 'status:"resolvedX"') },
    { name: "skipped required coverage", expect: /required test\(s\) skipped in src\/core\/windows-device-receipt/, mutate: change("backend", receipt.suites[0].file, /^(\s+)it\(/m, "$1it.skip(") },
    {
      name: "marker pin: a Windows hand-off that stops checking the digest", pin: marker, expect: /failed in src\/core\/passage-marker-parity/,
      mutate: change("windows", "src/chat/draft-handoff.ts", "return digest === handoff.digest ? { id: handoff.id, passage } : null;", "return { id: handoff.id, passage };"),
    },
    {
      name: "marker pin: skipped required tool-route coverage", pin: marker, expect: /required test\(s\) skipped in src\/core\/windows-passage-tool/,
      mutate: change("backend", marker.suites[0].file, /^(\s+)it\(/m, "$1it.skip("),
    },
  ].filter(control => !onlyPin || (control.pin ?? receipt).name === onlyPin);
  let wrong = 0;
  for (const control of controls) {
    const staged = stage(control.pin ?? receipt);
    try {
      control.mutate?.(staged);
      const { problems, counts } = run(staged, control.options);
      const behaved = control.expect ? problems.some(problem => control.expect.test(problem)) : problems.length === 0;
      if (!behaved) wrong++;
      console.log(`${behaved ? "ok  " : "FAIL"} control: ${control.name}${control.expect ? ` -> ${problems[0] ?? "the check PASSED"}` : counts.length ? ` -> ${counts.reduce((total, count) => total + count.passed, 0)} passed` : ` -> ${problems[0] ?? ""}`}`);
    } finally { dispose(staged); }
  }
  console.log(wrong ? `negative controls FAILED: ${wrong} of ${controls.length} did not behave` : `negative controls ok: ${controls.length} of ${controls.length} behaved`);
  return wrong ? 1 : 0;
}

try {
  process.exitCode = process.argv.includes("--negative-controls") ? runControls() : runPins();
} catch (error) {
  if (!(error instanceof CannotRun)) throw error;
  console.error("parity check cannot run: " + error.message);
  process.exitCode = 2;
}
