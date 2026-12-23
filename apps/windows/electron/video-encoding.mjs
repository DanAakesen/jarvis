// On Snapdragon the local preview stays clear while the H.264 receiver gets broken-up
// frames after page changes. Chromium selects its encoder before the app is ready.
export function useSoftwareVideoEncoder(app, platform = process.platform, arch = process.arch) {
  if (platform === "win32" && arch === "arm64") {
    app.commandLine.appendSwitch("disable-accelerated-video-encode");
  }
}
