import { existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";

/**
 * The private release feed keeps every installed build beside the running one, and `Updates/current.txt` names the newest.
 * Returns the folder of a newer installed build than the one running from `executableDir`, or "" when there is none
 * (also when this is not an installed build, or the feed cannot be read).
 */
export function newerRelease(executableDir, read = path => readFileSync(path, "ascii"), exists = existsSync) {
  const own = basename(executableDir);
  if (!/^release-[A-F0-9]{24}$/i.test(own)) return "";
  try {
    const hash = read(resolve(executableDir, "../Updates/current.txt")).split(/\r?\n/)[0].trim();
    if (!/^[A-F0-9]{64}$/i.test(hash)) return "";
    const next = "release-" + hash.slice(0, 24);
    return next.toLowerCase() !== own.toLowerCase() && exists(resolve(executableDir, "..", next, "Jarvis.exe")) ? next : "";
  } catch { return ""; }
}
