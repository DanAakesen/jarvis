// The renderer side of the Live call. main registers it as a second preload in every package (main.mjs); it only exposes `window.jarvisLive`, which draws nothing and starts nothing:
// a call starts when Dan selected Live 1.2 as his Voice model and presses Voice. It exposes scoped controls over the
// `owner:live-*` channels (electron/live-trial-main.mjs) and nothing else: no token, no account key, no grant, no epoch, no session id and no generic IPC.
// The page supplies the media peer (`providePeer`: an object with createOffer, applyAnswer and close); main asks it for the one offer and hands it the host's answer.
const { contextBridge, ipcRenderer } = require("electron");

const plain = error => new Error(String(error?.message ?? error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ""));
const call = (channel, ...args) => ipcRenderer.invoke(channel, ...args).catch(error => { throw plain(error); });
const subscribe = (channel, callback) => {
  const listener = (_event, value) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

let media;
const operations = new Set(["offer", "answer", "close"]);
ipcRenderer.on("owner:live-peer", async (_event, request) => {
  if (!request || !Number.isInteger(request.id) || !operations.has(request.op)) return;
  if (request.op === "close") {
    try { media?.close(); } catch { /* the device is gone already */ }
    return;
  }
  try {
    if (!media) throw new Error("No media peer.");
    if (request.op === "offer") {
      const shares = Array.isArray(request.shares) ? request.shares.filter(source => source === "camera" || source === "screen") : [];
      const made = await media.createOffer({ shares, ...(request.reserveVideo === true ? { reserveVideo: true } : {}) });
      const offer = typeof made === "string" ? { sdp: made } : { sdp: made?.sdp, share: made?.share, ...(made?.reserveVideo === true ? { reserveVideo: true } : {}) };
      ipcRenderer.send("owner:live-peer-result", { id: request.id, ok: true, ...offer });
    } else { await media.applyAnswer(request.sdp, { video: request.video === true }); ipcRenderer.send("owner:live-peer-result", { id: request.id, ok: true }); }
  } catch {
    ipcRenderer.send("owner:live-peer-result", { id: request.id, ok: false });
  }
});

contextBridge.exposeInMainWorld("jarvisLive", {
  providePeer: peer => { media = peer; },
  start: briefing => (briefing === undefined ? call("owner:live-start") : call("owner:live-start", briefing)),
  stop: () => call("owner:live-stop"),
  sendText: (clientMessageId, text, view, expectedMail) => (expectedMail !== undefined ? call("owner:live-text", clientMessageId, text, view, expectedMail) : view === undefined ? call("owner:live-text", clientMessageId, text) : call("owner:live-text", clientMessageId, text, view)),
  stopSpeech: () => call("owner:live-control", { kind: "stop", target: "speech" }),
  stopAllWork: () => call("owner:live-control", { kind: "stop", target: "all_work" }),
  stopWork: delegationId => call("owner:live-control", { kind: "stop_work", delegationId }),
  stopRetained: callId => call("owner:live-control", { kind: "stop_retained", callId }),
  share: (source, state) => call("owner:live-control", { kind: "share", source, state }),
  state: () => call("owner:live-state"),
  settleFromHistory: () => call("owner:live-settle"),
  forget: clientMessageId => call("owner:live-forget", clientMessageId),
  onEvent: callback => subscribe("owner:live-event", callback),
});
