import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The backend's own delivery fixture, read byte for byte and never copied or edited here. It is pinned by its git blob hash, so a changed
 *  contract fails these tests instead of being silently accepted. Sources, in order: `HTML_DELIVERY_FIXTURE` (a file path), the repository's
 *  `packages/contracts/src` once the contract has landed, and the pinned backend commit in the local git history. */
export const fixtureCommit = "2edd0ca67";
export const fixturePath = "packages/contracts/src/html-delivery.fixtures.json";
export const fixtureBlob = "11b9623715392ae47ea38a3ca8074bfd2ae9c120";

const here = dirname(fileURLToPath(import.meta.url));
const blobOf = bytes => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

function bytes() {
  const attempts = [];
  if (process.env.HTML_DELIVERY_FIXTURE) attempts.push(() => readFileSync(process.env.HTML_DELIVERY_FIXTURE));
  attempts.push(() => { const file = join(here, "..", "..", "..", fixturePath); if (!existsSync(file)) throw Error("absent"); return readFileSync(file); });
  attempts.push(() => execFileSync("git", ["show", `${fixtureCommit}:${fixturePath}`], { cwd: here, maxBuffer: 1 << 20 }));
  for (const attempt of attempts) {
    try {
      const found = attempt();
      if (blobOf(found) === fixtureBlob) return found;
    } catch { /* try the next source */ }
  }
  return null;
}

const found = bytes();
/** `null` when none of the sources carries the pinned bytes: the fixture-driven tests then skip with this reason and say so. */
export const fixture = found ? JSON.parse(found.toString("utf8")) : null;
export const fixtureMissing = fixture ? false : `the pinned backend fixture (${fixtureCommit}, blob ${fixtureBlob}) is not available here`;
