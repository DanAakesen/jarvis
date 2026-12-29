// Runs the real Windows grocery path against a backend revision's real /groceries routes, offline.
//   node scripts/check-groceries-backend.mjs [<backend revision>]
// The revision (or JARVIS_BACKEND_REV) is needed until this checkout's own HEAD carries the grocery backend, which is then the default.
// It exports that revision of the backend with `git archive` into a throwaway folder, copies apps/windows/electron, shared and the grocery
// store next to it, adds scripts/groceries-backend.fixture.ts as a test, links the dependencies already installed in the main checkout
// (or JARVIS_NODE_MODULES) and in apps/windows, and runs it with the backend's own Vitest. Each scenario prints a GROCERY line.
// Simulated: sign-in, Electron, the network, the settings row, the iPhone and Apple Reminders.
// Nothing is installed, pushed or sent, and the folder is removed afterwards.
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, rmdirSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const windows = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const git = (...args) => spawnSync("git", args, { cwd: windows, encoding: "utf8" });
const named = process.argv.slice(2).find(arg => !arg.startsWith("--")) || process.env.JARVIS_BACKEND_REV;
if (!named && git("cat-file", "-e", "HEAD:apps/backend/src/groceries/index.ts").status !== 0)
  throw new Error("This checkout has no grocery backend. Name a revision that has it: node scripts/check-groceries-backend.mjs <revision>");
const revision = named || "HEAD";
const common = git("rev-parse", "--path-format=absolute", "--git-common-dir").stdout.trim();
const modules = process.env.JARVIS_NODE_MODULES || join(dirname(common), "node_modules");
if (!existsSync(join(modules, "vitest"))) throw new Error(`No installed dependencies at ${modules}; set JARVIS_NODE_MODULES.`);
const sha = git("rev-parse", "--verify", `${revision}^{commit}`);
if (sha.status !== 0) throw new Error(`Backend revision ${revision} is not in this repository.`);

const root = mkdtempSync(join(tmpdir(), "jarvis-groceries-"));
const links = [];
const link = (target, path) => { symlinkSync(target, path, "junction"); links.push(path); };
let code = 1;
try {
  const archive = spawnSync("git", ["archive", "--format=tar", `--output=${join(root, "backend.tar")}`, revision, "apps/backend", "packages/contracts", "package.json", "tsconfig.base.json", "agents"], { cwd: resolve(windows, "..", "..") });
  if (archive.status !== 0) throw new Error(String(archive.stderr));
  const untar = spawnSync("tar", ["-xf", "backend.tar"], { cwd: root });
  if (untar.status !== 0) throw new Error(String(untar.stderr));
  mkdirSync(join(root, "node_modules", "@jarvis"), { recursive: true });
  for (const name of readdirSync(modules)) {
    // Dot folders hold tool caches, which the run must not write into the other folder.
    if (name === "@jarvis" || name.startsWith(".") || !statSync(join(modules, name)).isDirectory()) continue;
    link(join(modules, name), join(root, "node_modules", name));
  }
  link(join(root, "packages", "contracts"), join(root, "node_modules", "@jarvis", "contracts"));
  link(modules, join(root, "packages", "contracts", "node_modules"));
  for (const dir of ["electron", "shared"]) cpSync(join(windows, dir), join(root, "apps", "windows", dir), { recursive: true });
  mkdirSync(join(root, "apps", "windows", "src", "library"), { recursive: true });
  copyFileSync(join(windows, "src", "library", "grocery-store.mjs"), join(root, "apps", "windows", "src", "library", "grocery-store.mjs"));
  // Only the sign-in library the handler imports; `electron` stays unresolved so the fixture's mock stands in for it.
  mkdirSync(join(root, "apps", "windows", "node_modules"), { recursive: true });
  link(join(windows, "node_modules", "@azure"), join(root, "apps", "windows", "node_modules", "@azure"));
  copyFileSync(join(windows, "scripts", "groceries-backend.fixture.ts"), join(root, "apps", "backend", "src", "groceries", "windows-groceries.test.ts"));
  console.log(`backend ${sha.stdout.trim()} (${revision}), Windows ${git("rev-parse", "HEAD").stdout.trim()}`);
  const run = spawnSync(process.execPath, [join(modules, "vitest", "vitest.mjs"), "run", "src/groceries/windows-groceries.test.ts", "--reporter=verbose"], {
    cwd: join(root, "apps", "backend"), encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: process.env,
  });
  // The backend logs every request as JSON; only the test lines and the scenario reports are shown.
  const shown = line => !line.startsWith("{\"level\"") && !/^stdout \|/.test(line) && line.trim() !== "";
  process.stdout.write(run.stdout.split(/\r?\n/).filter(shown).join("\n") + "\n");
  process.stderr.write(run.stderr.split(/\r?\n/).filter(shown).join("\n") + "\n");
  code = run.status ?? 1;
} finally {
  // Junctions first, so nothing is ever deleted through them.
  for (const path of links.reverse()) { try { rmdirSync(path); } catch {} }
  rmSync(root, { recursive: true, force: true });
}
process.exit(code);
