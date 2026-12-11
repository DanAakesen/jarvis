/** Asks before the window closes while the page says something would be lost, and names what. */
export function guardExit(win, dialog, ipcMain) {
  // Each guard of the page reports what it holds just before it vetoes the close.
  let reported = [];
  ipcMain?.on("app:unsaved", (event, what) => {
    if (event.sender !== win.webContents || typeof what !== "string") { event.returnValue = null; return; }
    for (const line of what.split("\n")) if (line.trim() && reported.length < 8 && !reported.includes(line.trim())) reported.push(line.trim().slice(0, 120));
    event.returnValue = null;
  });
  win.webContents.on("will-prevent-unload", event => {
    const lines = reported;
    reported = [];
    const choice = dialog.showMessageBoxSync(win, {
      type: "warning",
      title: "Jarvis",
      message: "Close Jarvis without saving?",
      detail: (lines.length ? "Not saved yet:\n" + lines.map(line => "•  " + line).join("\n") : "Something is not saved yet.") + "\n\nClosing now loses it.",
      buttons: ["Keep Jarvis open", "Close anyway"],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    // In Electron, preventing this event overrides the renderer's veto.
    if (choice === 1) event.preventDefault();
  });
}
