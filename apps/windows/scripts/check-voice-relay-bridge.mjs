// Runs the real Windows Voice transport against the real backend Voice relay at a given backend revision, offline.
//   node scripts/check-voice-relay-bridge.mjs [<backend revision>] [--red] [--replacement] [--bind] [--tail] [--stall] [--refusal] [--roundtrip] [--echo]   (default: JARVIS_BACKEND_REV or the revision below)
// --red runs the release-acceptance race expectations (typing and speech racing a tagged create, recovery after an unanswered create or a
// late error) instead of the default suite, and exits non-zero while any fails.
// --replacement runs the cases for a relay that cancels an ambiguous reply and creates a tagged replacement for the spoken turn (c41599e58 only;
// later relays bind the reply instead, so they fail it by design): the replacement and the late original, the spoken follow-up, and how long a Send stays refused after an unanswered create.
// --bind runs the cases for a relay that binds an untagged first reply to the waiting spoken turn and releases an unanswered typed create at once
// (afed0531e and later): the second Send at 10 s, the late original cancelled by id and silent, and the no-echo attribution characterisation.
// --tail runs the playback-tail cases (45fe97fd9 and later): a finished reply whose audio is still playing is cancelled by its own id on speech or a typed Send.
// From 2abe947a3 on the relay names only replies with audio still queued or playing (older replies with audio too, a newer text-only reply never), which 109af539b's
// scoped cancel can honour. Flags combine.
// --stall runs the stalled-capture cases (2941224f0 and later): typed Send stays refused while microphone audio keeps arriving, is accepted 3 s after it stopped
// (releasedStalledSpeech, never the words), is refused again when that speech resumes, runs exactly one typed turn, and the stuck speech that commits late is still
// answered without cutting the typed reply. An older relay holds the Send for ever, so it fails by design. The non-echo case there only characterises.
// From 28fea0668 the same group also runs microphoneSuspended through the real transport (the key only on a Send whose connection advertised it, accepted inside the
// 3 s gap, logged as releasedSuspendedSpeech and never as a stall, refused as unanswered_turn regardless); b49c8c4f7 adds the paused-versus-stalled telemetry.
// --refusal runs the refused-create cases (84f9c0fbb and later): a typed create that speech raced and the provider refused as conversation_already_has_active_response
// is sent again once, early, late or before the speech response is created; a terminal alone never releases or resends it; silence keeps the 10 s wait. An older relay
// leaves the retry queued with no event to flush it, so it fails by design. Windows frames, upstream creates, items, receipts and saved rows are counted apart.
// --roundtrip runs ONE round trip (2abe947a3 and later): the relay's own output (a reply with audio, 40 text-only replies, Dan speaking over it, a newer reply with
// audio and a text-only one, in both orders) goes through the REAL renderer voice hook and playback queue (src/chat/useDesktopVoice.ts, voice-audio.ts, mounted with
// react-dom under jsdom, on synthetic audio nodes whose clock is the relay's own), and that hook's own playback receipts return through the real Windows transport into
// the same relay's ledger. One process, no Electron, no native input or microphone. Not exercised: the Electron window, preload and IPC (a hidden window cannot start on
// every machine; scripts/check-chat-voice-typing.cjs covers them where it can). The mail module the hook imports is replaced by a two-function stub.
// For --stall and --roundtrip the runner also checks that the exported backend starts its relay with metadataEchoVerified: true (index.ts, createVoiceRelayModule).
// --echo runs the verified-echo cases (ce273892f and later), each on production Azure (metadataEchoVerified: true) and on an unknown provider (flag omitted): a typed turn is bound
// to its own tag, an untagged reply and a tag the relay never issued are judged by the strategy, a timed-out typed turn is told once with its stored id and nothing is sent again.
// Cases whose expectation differs by strategy say so in their name. The runner checks the same wiring for --echo.
// The relay is started as production starts it (metadataEchoVerified, backend index.ts); only the cases that characterise an upstream that never echoes a tag turn that off.
// It exports that revision of the backend with `git archive` into a throwaway folder, copies apps/windows/electron and shared next to it,
// adds scripts/voice-relay-bridge.fixture.ts as a test, links the dependencies already installed in the main checkout and runs it
// with the backend's own Vitest (which only lets a test reach loopback). The first three tests hold from e427d6dd9; the four race tests
// (tagged response.create, delayed receipt, terminal watchdog, late and untagged responses) need the tagged create of 728fed0c8 or later. Simulated: the provider and MAI sockets, sign-in, the
// conversation store, PI, the clock and the workspace broker. Nothing is installed, pushed or sent, and the folder is removed afterwards.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, rmdirSync, statSync, symlinkSync, copyFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const windows = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const red = process.argv.includes("--red");
const replacement = process.argv.includes("--replacement");
const bind = process.argv.includes("--bind");
const tail = process.argv.includes("--tail");
const stall = process.argv.includes("--stall");
const refusal = process.argv.includes("--refusal");
const roundtrip = process.argv.includes("--roundtrip");
const verifiedEcho = process.argv.includes("--echo");
const revision = process.argv.slice(2).find(arg => !arg.startsWith("--")) || process.env.JARVIS_BACKEND_REV || "b49c8c4f77c9683f4bc9da63a93989f88c41071e";
const git = (...args) => spawnSync("git", args, { cwd: windows, encoding: "utf8" });
const common = git("rev-parse", "--path-format=absolute", "--git-common-dir").stdout.trim();
const modules = process.env.JARVIS_NODE_MODULES || join(dirname(common), "node_modules");
if (!existsSync(join(modules, "vitest"))) throw new Error(`No installed dependencies at ${modules}; set JARVIS_NODE_MODULES.`);
const sha = git("rev-parse", "--verify", `${revision}^{commit}`);
if (sha.status !== 0) throw new Error(`Backend revision ${revision} is not in this repository.`);

const root = mkdtempSync(join(tmpdir(), "jarvis-voice-bridge-"));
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
  if (roundtrip) {
    // The real renderer voice hook and playback queue, and what they import; the mail module (the hook only tells it a turn began or a tool finished) is a stub.
    for (const file of ["chat/useDesktopVoice.ts", "chat/voice-audio.ts", "chat/voice-captions.ts", "ui/device-preferences.ts"]) {
      mkdirSync(dirname(join(root, "apps", "windows", "src", file)), { recursive: true });
      copyFileSync(join(windows, "src", file), join(root, "apps", "windows", "src", file));
    }
    mkdirSync(join(root, "apps", "windows", "src", "mail"), { recursive: true });
    writeFileSync(join(root, "apps", "windows", "src", "mail", "useMailBackground.ts"), "export const mailTurnSubmitted = (_source: string) => {};\nexport const mailVoiceToolFinished = () => {};\n");
  }
  const target = join(root, "apps", "backend", "src", "voice", "windows-voice-bridge.test.ts");
  copyFileSync(join(windows, "scripts", "voice-relay-bridge.fixture.ts"), target);
  console.log(`backend ${sha.stdout.trim()} (${revision}), Windows ${git("rev-parse", "HEAD").stdout.trim()}`);
  // Each flag opts one group of expectations in (off by default, they may fail on a relay that has not fixed them) and runs only the chosen groups.
  const groups = [[red, "JARVIS_BRIDGE_RED", "race"], [replacement, "JARVIS_BRIDGE_REPLACEMENT", "replacement"], [bind, "JARVIS_BRIDGE_BIND", "bind"], [tail, "JARVIS_BRIDGE_TAIL", "tail"],
    [stall, "JARVIS_BRIDGE_STALL", "stall"], [refusal, "JARVIS_BRIDGE_REFUSAL", "refusal"], [roundtrip, "JARVIS_BRIDGE_ROUNDTRIP", "roundtrip"], [verifiedEcho, "JARVIS_BRIDGE_ECHO", "echo"]].filter(([on]) => on);
  const only = groups.length ? ["-t", `(${groups.map(([, , name]) => name).join("|")}) expectations`, "--reporter=verbose"] : [];
  // Production wiring: the relay the tests start must be configured as the backend starts it.
  const index = readFileSync(join(root, "apps", "backend", "src", "index.ts"), "utf8").split("\n");
  const start = index.findIndex(line => line.includes("createVoiceRelayModule({"));
  const echo = start < 0 ? -1 : index.slice(start, start + 80).findIndex(line => /^\s*metadataEchoVerified:\s*true,/.test(line));
  console.log(echo >= 0 ? `production wiring: metadataEchoVerified: true at apps/backend/src/index.ts:${start + echo + 1}` : "production wiring: metadataEchoVerified: true NOT FOUND in createVoiceRelayModule");
  if (echo < 0 && (stall || refusal || roundtrip || verifiedEcho)) throw new Error("The backend does not start its Voice relay with metadataEchoVerified: true; the stall, refusal, round-trip and echo expectations assume it does.");
  const vitest = [join(modules, "vitest", "vitest.mjs"), "run", "src/voice/windows-voice-bridge.test.ts", ...only];
  const env = { ...process.env, ...Object.fromEntries(groups.map(([, variable]) => [variable, "1"])) };
  code = spawnSync(process.execPath, vitest, { cwd: join(root, "apps", "backend"), stdio: "inherit", env }).status ?? 1;
} finally {
  // Junctions first, so nothing is ever deleted through them.
  for (const path of links.reverse()) { try { rmdirSync(path); } catch {} }
  rmSync(root, { recursive: true, force: true });
}
process.exit(code);
