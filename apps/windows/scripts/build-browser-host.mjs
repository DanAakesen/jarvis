// Builds the browser pane's engine: the .NET program in browser-host/ that hosts Microsoft WebView2. It needs the
// .NET SDK; the PC that runs Jarvis needs the .NET 10 Desktop Runtime and the WebView2 Runtime. The build is for
// the architecture Jarvis is packaged for (JARVIS_WINDOWS_ARCH, or the PC's own), framework-dependent.
// `--if-stale` skips the build when the program is newer than its sources, for `npm run start:dev`.
import { spawnSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import windowsArchitecture from "./windows-arch.cjs";

if (process.platform === "win32") {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const project = join(root, "browser-host"), output = join(root, "dist", "native", "browser-host");
  const built = statSync(join(output, "Jarvis.BrowserHost.exe"), { throwIfNoEntry: false })?.mtimeMs ?? 0;
  const sources = readdirSync(project).filter(name => /\.(cs|csproj)$/.test(name)).map(name => statSync(join(project, name)).mtimeMs);
  if (!process.argv.includes("--if-stale") || sources.some(time => time > built)) {
    const result = spawnSync("dotnet", ["publish", join(project, "Jarvis.BrowserHost.csproj"), "-c", "Release", "-r", "win-" + windowsArchitecture(),
      "--self-contained", "false", "-nologo", "-v", "q", "-o", output], { stdio: "inherit", windowsHide: true });
    if (result.error) throw result.error;
    if (result.status !== 0) process.exit(result.status ?? 1);
  }
}
