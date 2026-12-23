// The Qualcomm hardware H.264 encoder sends a broken-up picture once the shared screen changes (Live then sees "black" while the local
// preview stays right, #2763). Chromium hands most H.264 profiles to it and Live's provider picks the profile, so encode in software.
export function useSoftwareVideoEncoder(app) {
  app.commandLine.appendSwitch("disable-accelerated-video-encode");
}
