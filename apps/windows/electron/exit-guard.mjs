export function guardExit(win, dialog) {
  win.webContents.on("will-prevent-unload", event => {
    const choice = dialog.showMessageBoxSync(win, {
      type: "warning",
      title: "Jarvis",
      message: "Keep Jarvis open to save your changes?",
      detail: "Leaving now may lose unsaved edits or unsent attachments.",
      buttons: ["Keep working", "Leave anyway"],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    // In Electron, preventing this event overrides the renderer's veto.
    if (choice === 1) event.preventDefault();
  });
}
