import { spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

export function danProfileDirectory(state) {
  const matches = Object.entries(state?.profile?.info_cache ?? {}).filter(([directory, profile]) =>
    /^(Default|Profile [0-9]+)$/.test(directory) && profile?.name?.trim().toLowerCase() === "dan"
  );
  if (matches.length !== 1) throw Error("Jarvis needs one Chrome profile named Dan. Check the name in Chrome and try again.");
  return matches[0][0];
}

export async function chromeSignInCommand(link, env = process.env) {
  const url = new URL(link);
  if (url.origin !== "https://login.microsoftonline.com" || url.username || url.password) throw Error("Unexpected sign-in address.");
  const { executable, directory } = await chromeProfileCommand(env);
  return { executable, args: ["--profile-directory=" + directory, url.href] };
}

export async function findDanProfile(env = process.env) {
  const root = join(env.LOCALAPPDATA, "Google", "Chrome", "User Data");
  const metadata = await readFile(join(root, "Local State"), "utf8").catch(() => { throw Error("Open your Dan profile in Chrome and try again."); });
  const directory = danProfileDirectory(JSON.parse(metadata));
  if (!(await stat(join(root, directory)).catch(() => null))?.isDirectory()) throw Error("The Dan profile directory is missing. Open it in Chrome and retry.");
  return {root, directory};
}

export async function chromeProfileCommand(env = process.env) {
  const {directory} = await findDanProfile(env);
  for (const base of [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA].filter(Boolean)) {
    const executable = join(base, "Google", "Chrome", "Application", "chrome.exe");
    if ((await stat(executable).catch(() => null))?.isFile()) {
      return { executable, directory };
    }
  }
  throw Error("Google Chrome is unavailable. Install Chrome and try again.");
}

export async function openSignInBrowser(link) {
  const { executable, args } = await chromeSignInCommand(link);
  await new Promise((resolve, reject) => {
    const child = spawn(executable, args, { shell: false, detached: true, stdio: "ignore" });
    child.once("error", () => reject(Error("Could not open Chrome. Try again.")));
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}

// Reopen the current authorization request so there is exactly one PKCE verifier,
// loopback listener and eventual Jarvis session even if the user closed the tab.
export function retryableSignIn(authenticate, launch = openSignInBrowser) {
  let active;
  return async function start() {
    if (active) {
      if (active.link) await launch(active.link);
      return active.promise;
    }
    const attempt = {};
    active = attempt;
    attempt.promise = Promise.resolve().then(() => authenticate(async link => {
      attempt.link = link;
      await launch(link);
    }, () => { delete attempt.link; })).finally(() => { active = undefined; });
    return attempt.promise;
  };
}
