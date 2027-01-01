// The guards that keep a model-written document safe: the owner window cannot frame one, and the view that draws one is locked down.
// main.mjs installs them on the real window and views, and the checks install the same functions, so a check proves the code that ships.
export const artifactScheme={scheme:"jarvis-artifact",privileges:{standard:true,secure:true}};

/** The owner window never draws a generated document: it has no frame that may load one (a generated document lives in its own view, see
 *  artifact-view.mjs). Nothing opens a window, a webview or a new top-level page, and no frame of the app may navigate anywhere. The
 *  window keeps Chromium's normal WebRTC handling, so Voice is untouched. */
export function guardOwnerFrames(contents){
  contents.setWindowOpenHandler(()=>({action:"deny"}));
  contents.on("will-frame-navigate",event=>{if(!event.isMainFrame)event.preventDefault();});
  contents.on("will-navigate",event=>event.preventDefault());
  contents.on("will-attach-webview",event=>event.preventDefault());
}

/** The same limits for the contents of one generated-document view, plus the strong WebRTC control: Chromium applies
 *  `disable_non_proxied_udp` per WebContents, and a view has its own, so no frame inside the document (an inline `srcdoc` frame keeps the
 *  constructor the prelude removes from the document's own window) can send a UDP packet. Only a stored artifact may load in a frame.
 *  Arming the store is what lets it serve generated documents at all. */
export function guardArtifactFrames(contents,artifacts){
  contents.setWindowOpenHandler(()=>({action:"deny"}));
  contents.on("will-frame-navigate",event=>{if(!event.isMainFrame&&!artifacts.has(event.url))event.preventDefault();});
  contents.on("will-navigate",event=>event.preventDefault());
  contents.on("will-attach-webview",event=>event.preventDefault());
  contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  artifacts.arm();
}
/** Only the app itself, a stored artifact, a picture of an open email and (in development) the dev server may load. Everything else is cancelled before it leaves the PC. */
export function allowsRequest(rawUrl,{artifacts,pictures,development=false}){
  const url=new URL(rawUrl);
  return artifacts.has(rawUrl)||!!pictures?.has(rawUrl)||["file:","devtools:"].includes(url.protocol)||
    development&&["http:","ws:"].includes(url.protocol)&&url.hostname==="127.0.0.1"&&url.port==="5178";
}

/** Permissions belong to the owner's own page. A frame (an artifact is one) is never granted camera, microphone, screen, location or
 *  notifications, whatever the owner has switched on for Voice. */
export function permissionGuards({isOwnerContents,ownerUrl,canShare,canUseCamera,canUseMicrophone}){
  const ownsMedia=(contents,permission,details)=>
    isOwnerContents(contents)&&permission==="media"&&details.isMainFrame===true&&details.requestingUrl===ownerUrl();
  const allowedDisplay=(contents,permission,details)=>
    permission==="display-capture"&&isOwnerContents(contents)&&details.isMainFrame===true&&canShare();
  const allowedMedia=type=>type==="video"?canUseCamera():type==="audio"&&canUseMicrophone();
  return {
    request:(contents,permission,callback,details)=>
      callback(allowedDisplay(contents,permission,details)||ownsMedia(contents,permission,details)&&details.mediaTypes?.length===1&&allowedMedia(details.mediaTypes[0])),
    check:(contents,permission,_origin,details)=>
      allowedDisplay(contents,permission,details)||ownsMedia(contents,permission,details)&&allowedMedia(details.mediaType),
  };
}
