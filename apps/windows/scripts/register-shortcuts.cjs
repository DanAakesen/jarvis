const {app, shell} = require("electron");
const {dirname} = require("node:path");

app.whenReady().then(async () => {
  const {appUserModelId, toastActivatorClsid} = await import("../shared/windows-identity.mjs");
  const [launcher, ...links] = process.argv.slice(2);
  for (const link of links) {
    const saved = shell.writeShortcutLink(link, {
      target: launcher, cwd: dirname(launcher), description: "Jarvis", args: "",
      icon: launcher, iconIndex: 0, appUserModelId, toastActivatorClsid,
    });
    if (!saved || shell.readShortcutLink(link).appUserModelId !== appUserModelId)
      throw new Error("Windows could not register the Jarvis notification shortcut.");
  }
  app.exit(0);
}).catch(error => { console.error(error.message); app.exit(1); });
