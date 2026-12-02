import { readFile, writeFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve, dirname } from "node:path";
import { createHash } from "node:crypto";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const names = [
  "jarvis-orb-appearance.ts",
  "jarvis-orb-motion.ts",
  "jarvis-lattice.ts",
  "jarvis-lattice-painter.ts",
];
const check = process.argv.includes("--check");
await mkdir(resolve(root, "src/orb/shared"), { recursive: true });
for (const name of names) {
  const source = await readFile(resolve(root, "../web/src", name));
  const target = resolve(root, "src/orb/shared", name);
  if (check) {
    const existing = await readFile(target);
    if (!source.equals(existing))
      throw new Error("Shared orb differs: " + name);
  } else await writeFile(target, source);
  console.log(
    (check ? "Matches " : "Copied ") +
      name +
      " " +
      createHash("sha256").update(source).digest("hex").slice(0, 12),
  );
}
