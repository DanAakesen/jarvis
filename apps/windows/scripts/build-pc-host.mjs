// Builds the PC host: the .NET program in pc-host/ that acts on the PC for the app (apps, media keys, clipboard,
// other windows, Chrome through the extension, the wake word). It needs the .NET SDK and the .NET desktop runtime.
import { spawnSync } from "node:child_process";
import { cpSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import windowsArchitecture from "./windows-arch.cjs";
if (process.platform === "win32") {
  const root = fileURLToPath(new URL("../", import.meta.url));
  // The same architecture the package is built for (package-windows.mjs), not the one Node itself runs as.
  const result = spawnSync("dotnet", ["publish", join(root, "pc-host", "Jarvis.PcHost.csproj"), "-c", "Release", "-r", "win-" + windowsArchitecture(),
    "--self-contained", "false", "-nologo", "-v", "q", "-o", join(root, "dist", "native", "pc-host")], { stdio: "inherit", windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
  // The Chrome extension travels with the helper; the app copies it to a fixed folder the owner loads it from.
  cpSync(join(root, "chrome-extension"), join(root, "dist", "native", "pc-host", "chrome-extension"), { recursive: true });
}
