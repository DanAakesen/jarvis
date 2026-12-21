// Runs the real Windows Chat transport against the pinned backend's real /turns and /steer handlers, offline.
//   node scripts/check-chat-draft-backend.mjs [<backend revision>]   (default: JARVIS_BACKEND_REV or the revision below)
// It exports that revision of the backend with `git archive` into a throwaway folder, copies apps/windows/electron and shared next to it,
// adds scripts/chat-draft-collision.fixture.ts as a test, links the dependencies already installed in the main checkout and runs it with
// the backend's own Vitest (which only lets a test reach loopback). Each scenario prints a CHAT-DRAFT line with its POSTs and persisted messages.
// Simulated: sign-in, the PI agent, the conversation store and draft row, POST /conversation/sessions. Not run: the SQL transaction and migration 0152.
// Nothing is installed, pushed or sent, and the folder is removed afterwards.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, rmdirSync, statSync, symlinkSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const windows = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const revision = process.argv.slice(2).find(arg => !arg.startsWith("--")) || process.env.JARVIS_BACKEND_REV || "75f552ebc";
const git = (...args) => spawnSync("git", args, { cwd: windows, encoding: "utf8" });
const common = git("rev-parse", "--path-format=absolute", "--git-common-dir").stdout.trim();
const modules = process.env.JARVIS_NODE_MODULES || join(dirname(common), "node_modules");
if (!existsSync(join(modules, "vitest"))) throw new Error(`No installed dependencies at ${modules}; set JARVIS_NODE_MODULES.`);
const sha = git("rev-parse", "--verify", `${revision}^{commit}`);
if (sha.status !== 0) throw new Error(`Backend revision ${revision} is not in this repository.`);

const root = mkdtempSync(join(tmpdir(), "jarvis-chat-draft-"));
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
    if (name === "@jarvis" || !statSync(join(modules, name)).isDirectory()) continue;
    link(join(modules, name), join(root, "node_modules", name));
  }
  link(join(root, "packages", "contracts"), join(root, "node_modules", "@jarvis", "contracts"));
  link(modules, join(root, "packages", "contracts", "node_modules"));
  for (const dir of ["electron", "shared"]) cpSync(join(windows, dir), join(root, "apps", "windows", dir), { recursive: true });
  const target = join(root, "apps", "backend", "src", "pi", "windows-chat-draft.test.ts");
  copyFileSync(join(windows, "scripts", "chat-draft-collision.fixture.ts"), target);
  console.log(`backend ${sha.stdout.trim()} (${revision}), Windows ${git("rev-parse", "HEAD").stdout.trim()}`);
  // The backend logs every request as JSON; only the test lines and the CHAT-DRAFT scenario reports are shown.
  const run = spawnSync(process.execPath, [join(modules, "vitest", "vitest.mjs"), "run", "src/pi/windows-chat-draft.test.ts", "--reporter=verbose"], {
    cwd: join(root, "apps", "backend"), encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: process.env,
  });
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
