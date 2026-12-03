import { spawn } from "node:child_process";
import electron from "electron";
const env = {
  ...process.env,
  JARVIS_WINDOWS_DEV: process.argv.includes("--production") ? "0" : "1",
};
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(electron, ["."], { stdio: "inherit", env });
child.on("exit", (code) => process.exit(code ?? 0));
