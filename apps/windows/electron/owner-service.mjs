import { calendarRecovery } from "./calendar-recovery.mjs";
import { prepareHtmlArtifact } from "./html-artifact.mjs";
import { backdropImageLimits, isBackdropRevision } from "@jarvis/contracts";
import { workspaceFeed } from "./workspace-feed.mjs";
import { attachmentForm, attachmentType, backdropForm, validAttachmentId } from "../shared/attachments.mjs";
import { locateDevice, createDictation, dictationLanguages } from "./dictation.mjs";
import { createVoiceTransport } from "./voice-transport.mjs";
import { createChatTransport } from "./chat-transport.mjs";
import { lookupSubmission, voiceExpectation } from "../shared/submission-lookup.mjs";
import {libraryRecovery} from "./library-recovery.mjs";
import { preferenceOutbox } from "./preference-outbox.mjs";
import { checkNowRefusal, linkedFeedbackOperations, linkedFeedbackRefusal, voiceSettingsRefusal, workspaceRequest } from "./workspace-request.mjs";
import { validConflict, validRef, validSettingsConflict } from "../shared/home-briefing-wire.mjs";
import { mailRoute, isMailOperation, mailDownloadLimit } from "../shared/mail-routes.mjs";
import { desktopCapturer, dialog, ipcMain, net, safeStorage } from "electron";
import { captureChoices } from "../shared/capture-source.mjs";
import { authorizeOwner } from "./owner-authorization.mjs";
import { retryableSignIn } from "./sign-in-browser.mjs";
import { readFile, writeFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { PublicClientApplication } from "@azure/msal-node";

const tenant = "802efa29-17f2-4a79-8f5f-38f087aed96a";
const clientId = "36dc1d0c-5c0d-43bc-825d-5a14a610a386";
const scope = "api://9f751b64-ea0f-484f-bf09-f08276a69e2f/access_as_user";
import {createHash} from "node:crypto";
import {validGoalReport,confirmsTargets} from "../shared/goal-reports.mjs";
import {offlineStore,cachedReads} from "./offline-store.mjs";
import {mailboxStore} from "./mailbox-blobs.mjs";
import {readQueue} from "./read-queue.mjs";
const origin = "https://ca-jarvis-backend-rmw7kae3bza6a.gentlewave-c06098a7.swedencentral.azurecontainerapps.io";

// The account a Live call is made for. A session saved by the first Windows builds holds only the token and the name (sign-in saved no account key then), and the server
// names no account to a client: its session record keeps the account server-side and `/me` answers only the name. Such a session is still valid until the server ends it, so the
// call is made for the session itself: a one-way hash of the server-issued token, the same credential identity the offline store, the mailbox and the browser key already use
// (`ownerKey||token`). It is derived on each read and never saved, sent, shown or logged, so it changes no stored file, and a new sign-in names the account by its key as before.
const liveAccount = session => typeof session.ownerKey === "string" && session.ownerKey
  ? session.ownerKey
  : "session:" + createHash("sha256").update("jarvis-windows-live-account\n" + session.token).digest("hex");

export function registerOwnerService({ owns, userData, send, artifacts, mailPictures, closeDocuments, resetPanel, panelDecision, panelPassage, sharedTab, revokeShare, pcHost, liveTrial, jarvisSource, monitors }) {
  const file = join(userData, "owner-session.dat");
  let session;
  const splitRecovery = calendarRecovery(() => session, request);
  let connected=true;
  function connectivity(value){
    if(connected!==value){connected=value;send("owner:connectivity",value);}
  }
  // Six reads at a time: a page that asks for twenty at once is served in turn instead of timing out.
  const reads=readQueue({limit:6});
  const cache=offlineStore(userData,safeStorage,()=>session);
  const goalOrder=kind=>({kind,read:0,write:0,savedRead:0,savedWrite:0});
  const targets=new Map([
    ["/health/sleep-target",goalOrder("sleep")],
    ["/health/training-targets",goalOrder("training")],
    ["/health/nutrition-targets",goalOrder("nutrition")]
  ]);
  const mailbox=mailboxStore(userData,safeStorage,()=>session);
  let transition;
  let micUntil=0, cameraUntil=0;
  let voiceIntent;
  async function current() {
    if (session !== undefined) return session;
    try {
      const sealed = await readFile(file);
      if (!safeStorage.isEncryptionAvailable()) throw new Error("Windows credential storage is unavailable.");
      const value = JSON.parse(safeStorage.decryptString(sealed));
      if (typeof value.token !== "string" || !value.token || typeof value.name !== "string") throw new Error("Invalid saved session.");
      session = value;
    } catch (error) {
      if (error.code !== "ENOENT") throw new Error("The saved Windows session could not be opened.");
      session = null;
    }
    return session;
  }
  async function request(token, method, path, body, headers = {}, allowed = [], stream = false, signal, queued=false) {
    // A health query is a read that is posted because of its size.
    const read=method==="GET"||path==="/health/query";
    const locationLookup=path==="/settings/location/current";
    const fetchOnce=async()=>{
      if(queued&&session?.token!==token) throw Error("The signed-in account changed.");
      for(let attempt=0;;attempt++) try {
        if(!net.isOnline())throw Error("Offline");
        const result=await fetch(new URL(path, origin), {
          method, redirect: "error", signal: AbortSignal.any([AbortSignal.timeout(stream ? 30 * 60_000 : path === "/now/workspace/maps/nearest" || path === "/mail/reply-suggestion" ? 50000 : locationLookup||path === "/status" ? 35000 : 25000),...(signal?[signal]:[])]),
          ...(locationLookup||["/status","/settings","/settings/pi","/settings/pi/background","/settings/voice","/models","/models/deployment-options","/home/briefing","/home/briefing/status","/home/briefing/settings"].includes(path.split("?")[0]) ? { cache: "no-store" } : {}),
          headers: { Authorization: "Bearer " + token, ...(body && !(body instanceof FormData) ? {"Content-Type":"application/json"} : {}), ...headers },
          ...(body ? { body: body instanceof FormData ? body : JSON.stringify(body) } : {})
        });
        connectivity(true);
        return result;
      } catch(error) {
        const slow=error?.name==="TimeoutError";
        // A read that got no answer is asked once more: the first one after a quiet spell is often the slow one.
        if(read&&!stream&&!attempt&&!signal?.aborted&&net.isOnline())continue;
        // A slow answer is not a lost connection, so it does not put the app in its offline state.
        if(!signal?.aborted&&!slow)connectivity(false);
        if(locationLookup)throw Error(slow?"The iPhone location request timed out.":"Unable to reach the location service.");
        throw new Error(!read ? "The server could not confirm the change. Refresh before retrying." : slow ? "Jarvis could not reach the server in time." : "Jarvis could not reach the server.");
      }
    };
    const response=queued?await reads(fetchOnce,signal,{alone:queued==="alone"}):await fetchOnce();
    if(response.status===429&&!allowed.includes(429))throw Error("Jarvis is limiting requests. Please retry shortly.");
    if (!response.ok && response.status !== 304 && !allowed.includes(response.status)) {
      if(locationLookup&&response.status!==401){
        if(response.status===404)throw Error("This server does not support precise location requests yet.");
        if(response.status===409)throw Error("Open Jarvis on your iPhone and check that Precise Location is enabled.");
        if(response.status===504)throw Error("The iPhone location request timed out.");
        throw Error("A precise iPhone location is unavailable.");
      }
      if (response.status === 401 && session?.token === token) {
        splitRecovery.clear();
        session = null;
        // An expired Jarvis session is not a sign-out: the browser keeps its sign-ins for when the owner is back.
        clearDevices(true);
        await rm(file,{force:true});
      }
      // The server says in a sentence why it refused a request; that is worth more to the owner than the status code.
      // 404 and 409 keep the plain wording, which the notes and the activity list look for. A 503 is only quoted when
      // the server marks that part of the change was saved.
      let reason = "";
      const refusal = response.status >= 400 && response.status < 500 && (![401, 404, 409].includes(response.status) || (response.status === 409 && path.split("/")[1] === "models" && path.split("/")[2] === "deployments"));
      if (refusal || response.status === 503) {
        try { const said = await response.clone().json(); if (refusal || said?.code === "series_partly_changed") reason = [said?.error, said?.message].find(text => typeof text === "string" && text.length > 3 && text !== "Bad Request")?.slice(0, 300) ?? ""; } catch { /* No sentence in the answer. */ }
      }
      throw new Error(response.status === 401 ? "Your session has expired. Sign in again." : reason || "Jarvis returned HTTP " + response.status + ".");
    }
    return response;
  }
  async function ownerRequest(method, path, body, headers, allowed, stream, signal, alone) {
    const owner = await current();
    if (!owner) throw new Error("Sign in to Jarvis to load your data.");
    const read=method==="GET"||path==="/health/query";
    return request(owner.token, method, path, body, headers, allowed, stream, signal, alone==="direct"?false:read&&alone?"alone":read);
  }
  async function signIn(openBrowser,received) {
    if (!safeStorage.isEncryptionAvailable()) throw new Error("Windows credential storage is unavailable.");
    const existing = await current();
    if (existing) return {name:existing.name};
    const auth = new PublicClientApplication({auth:{clientId, authority:"https://login.microsoftonline.com/" + tenant}});
    return authorizeOwner(auth,scope,openBrowser,async result=>{
      const receipt = await (await request(result.accessToken, "POST", "/auth/session", { deviceLabel:"Jarvis Windows" })).json();
      if (typeof receipt.token !== "string" || !receipt.token) throw new Error("The server did not issue a session.");
      let next;
      try {
        const profile = await (await request(receipt.token,"GET","/me")).json();
        if(typeof profile.name!=="string"||!profile.name.trim())throw new Error("The owner profile is unavailable.");
        next={token:receipt.token,name:profile.name,ownerKey:result.account?.homeAccountId};
        await writeFile(file + ".tmp", safeStorage.encryptString(JSON.stringify(next)));
        await rename(file + ".tmp", file);
      } catch {
        await request(receipt.token, "DELETE", "/auth/session").catch(() => {});
        throw new Error("Windows could not save the session.");
      }
      session = next;
      return {name:next.name};
    },undefined,stage=>{
      if(stage==="exchanging") received();
      send("owner:auth-stage",stage);
    }).catch(error=>{
      const code=String(error?.message??"").match(/AADSTS\d+/)?.[0] ?? (typeof error?.errorCode==="string"?error.errorCode:null);
      if(code)throw Error("Microsoft could not complete sign-in ("+code+"). Try again in Chrome.");
      throw error;
    });
  }
  function handle(name, fn) {
    ipcMain.handle("owner:" + name, (event, ...args) => {
      if (!owns(event)) throw new Error("Unknown window.");
      return fn(...args);
    });
  }
  function serialized(action) {
    if (transition) throw new Error("An account change is already in progress.");
    transition = action().finally(() => {transition = undefined;});
    return transition;
  }
  const recovery=libraryRecovery(userData,safeStorage,current);
  handle("load-library-drafts",()=>recovery.load());
  handle("store-library-drafts",(lease,data)=>recovery.store(lease,data));
  const dictation=createDictation(event=>send("owner:dictation-event",event));
  handle("dictation-languages",dictationLanguages);
  handle("dictation-start",async (id,language)=>{
    if(!await current())throw new Error("Sign in to use dictation.");
    dictation.start(id,language);
  });
  handle("dictation-stop",dictation.stop);
  const feed=workspaceFeed(ownerRequest,event=>send("owner:workspace-event",event),panelDecision,sharedTab,pcHost,panelPassage);
  handle("pc-settings",()=>pcHost.settings());
  handle("pc-settings-change",patch=>pcHost.change(patch));
  const voice=createVoiceTransport({origin,owner:current,request:ownerRequest,origins:feed,revokeShare:(id,grant)=>{revokeShare?.(id,grant);feed.pruneStops();},emit:event=>send("owner:voice-event",event)});
  // The optional Live trial (electron/live-trial-main.mjs) exists only when main injects it; it gets the session, the one-shot media intent and the shipped Voice path
  // as ports, so its token, account key and grant stay in this process. `windows` is the Windows context of the press: `shared` names a tab Dan explicitly shared, and
  // `resolve` returns the same origin and, for a share, the same tab grant that Realtime resolves for its own call (`voice-transport.mjs` `contextOf`), released the same way when the call ends.
  // The trial names it on the first offer only when the host's entry frame advertised `windowsContext`, and a grant only with `windowsUnshare` too (live-trial.mjs). `holds` is how the trial learns that Dan took the tab back: the panel
  // no longer shares that tab under that grant (its Share was turned off or started again, or the tab closed), which `voiceContextChanged` below reports to the open call.
  // `follow` is where the same Windows app is now, without a grant; each workspace snapshot asks the open call to look again. `place` is that place read at once, which a typed message is held to.
  const live=liveTrial?.({
    ipcMain,owns,send,origin,
    windows:{
      shared:captured=>captured?.share?{tabId:captured.tabId,title:captured.share.sharedWindowTitle}:undefined,
      resolve:async captured=>({origin:await feed.resolveOrigin(captured),grant:feed.liveGrant(captured)}),
      follow:async captured=>{const now=feed.captureOrigin();return now.lease===captured.lease?await feed.resolveOrigin(now):undefined;},
      place:captured=>{try{const now=feed.captureOrigin();return now.lease===captured.lease?JSON.stringify([now.surface,now.tabId??null]):null;}catch{return null;}},
      revoke:(id,grant)=>{revokeShare?.(id,grant);feed.pruneStops();},
      holds:(id,grant)=>sharedTab?.(id,grant)?.windowsTab?.grant===grant
    },
    owner:async()=>{const s=await current();return s?{token:s.token,ownerId:liveAccount(s)}:null;},
    takeMedia:()=>{
      const intent=voiceIntent;voiceIntent=undefined;
      if(!intent||Date.now()>=micUntil)throw Error("Start voice from the composer.");
      return intent.captured;
    },
    realtime:{start:(captured,ref)=>voice.start(captured,ref),stop:()=>voice.stop(),sendText:(id,text)=>voice.sendText(id,text)},
    // The newest History page as the signed-in owner, straight from the server: never the offline cache of the workspace feed, which could settle a doubt from a stale page.
    history:async()=>{const{method,path}=workspaceRequest("history",{limit:100});return(await ownerRequest(method,path)).json();},
    // One press by its own id, as the owner: a refusal comes back as a response, and the session token is only compared, never read.
    lookup:path=>ownerRequest("GET",path,undefined,undefined,[404,409,503]),
    frames:(body,signal)=>ownerRequest("POST","/screen/frames",body,undefined,[429],false,signal),
    epoch:()=>session?.token??null,
  });
  let choices=[], selectedDisplay, displayUntil=0, selectionEpoch=0;
  handle("display-list",async()=>{
    selectedDisplay=undefined;choices=[];displayUntil=0;
    const epoch=++selectionEpoch;
    if(!await current())throw new Error("Sign in before sharing.");
    const sources=await desktopCapturer.getSources({types:["window","screen"],thumbnailSize:{width:0,height:0}});
    if(epoch!==selectionEpoch)return [];
    choices=captureChoices(sources,{jarvis:jarvisSource?.(),displays:monitors?.getAllDisplays(),primary:monitors?.getPrimaryDisplay().id});
    displayUntil=Date.now()+120000;
    return choices.map(({kind,id,name})=>({kind,id,name}));
  });
  handle("display-select",id=>{
    const choice=choices.find(s=>s.id===id);
    if(!choice||Date.now()>=displayUntil)throw Error("Choose what to share again.");
    const display=choice.source.display_id;
    if(choice.kind==="screen"&&display&&monitors&&!monitors.getAllDisplays().some(item=>String(item.id)===display))throw Error("That screen is no longer connected. Choose again.");
    selectedDisplay=choice.source;choices=[];displayUntil=Date.now()+10000;
  });
  function takeDisplay(){
    const display=Date.now()<displayUntil?selectedDisplay:undefined;
    selectedDisplay=undefined;
    return display;
  }
  handle("prepare-camera",async()=>{
    if(!await current())throw new Error("Sign in to use the camera.");
    cameraUntil=Date.now()+15000;
  });
  handle("prepare-microphone",async()=>{
    const captured=feed.captureOrigin();
    if(!await current())throw new Error("Sign in to use voice.");
    feed.voiceTabGrant(captured);
    voiceIntent={captured};
    micUntil=Date.now()+15000;
    return captured.share?{id:captured.tabId,title:captured.share.sharedWindowTitle}:null;
  });
  handle("voice-start",async homeBriefingRef=>{
    if(live&&["starting","live"].includes(live.mode()))throw Error("A Live call is running. End it first.");
    const intent=voiceIntent;voiceIntent=undefined;
    if(!intent)throw Error("Start voice from the composer.");
    if(homeBriefingRef!==undefined&&!validRef(homeBriefingRef))throw Error("Invalid Home message.");
    await voice.start(intent.captured,homeBriefingRef);
  });
  handle("voice-stop",voice.stop);
  ipcMain.on("owner:voice-frame",(event,frame)=>{if(owns(event))voice.send(frame);});
  handle("voice-text",(clientMessageId,text,signal)=>voice.sendText(clientMessageId,text,signal));
  // Stops one lookup the running call announced, by the exact pair. It sends nothing else and nothing again; the transport throws when this connection did not advertise it.
  handle("voice-work-stop",(callId,responseId)=>voice.stopWork(callId,responseId));
  // One owner-scoped, read-only lookup of one typed Voice press by its own id, over the conversation that call confirmed (never the Chat that may have taken over). It sends no words and
  // opens no call. The signed-in session is the epoch: an answer that arrives after the account changed is stale and settles nothing. Whatever it cannot prove is `unknown`, never a refusal.
  handle("voice-lookup",async(id,held)=>{
    await current().catch(()=>null);
    return lookupSubmission({read:path=>ownerRequest("GET",path,undefined,undefined,[404,409,503]),epoch:()=>session?.token??null},id,voiceExpectation(held));
  });
  handle("workspace-connect",async lease=>{if(!await current())throw Error("Sign in to connect your workspace.");await pcHost?.start();feed.start(lease);});
  handle("workspace-disconnect",lease=>feed.stop(lease));
  // A live call revokes a grant Dan moved away from at once, and tells its server where he is once this snapshot reached it.
  handle("workspace-snapshot",async(...snapshot)=>{const published=feed.publish(...snapshot);void voice.refresh();await published;live?.contextChanged?.();});
  handle("workspace-receipt",feed.ack);
  handle("ui-navigation-context",feed.publishUi);
  handle("ui-navigation-receipt",feed.receiptUi);
  handle("prepare-artifact",async (kind,id,theme,version)=>{
    const start=await current();
    if(!start)throw Error("Sign in to open this artifact.");
    if(kind==="html")return prepareHtmlArtifact({id,version,theme,ownerRequest,artifacts,current,start});
    if(kind==="attachment"){
      const image=await artifacts.loadImage(await attachmentLink(id));
      if(start!==await current())throw Error("The account changed.");
      return {url:artifacts.image(image.bytes,image.type)};
    }
    if(kind==="saved-image"){
      if(typeof id!=="string"||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id))throw Error("Invalid image reference.");
      const descriptor=await (await ownerRequest("GET","/factory/workspace-artifacts/images/"+id)).json();
      const url=new URL(descriptor.url);
      if(url.protocol!=="https:"||url.username||url.password||url.port||
        !/^[a-z0-9]{3,24}\.blob\.core\.windows\.net$/.test(url.hostname)||url.hostname!==descriptor.trustedBlobHost)
        throw Error("Image host is unavailable.");
      const image=await artifacts.loadImage(url.href);
      if(start!==await current())throw Error("The account changed.");
      return {url:artifacts.image(image.bytes,image.type)};
    }
    if(kind==="image"&&feed.permitsImage(id)){
      const image=await artifacts.loadImage(id);
      if(start!==await current())throw Error("The account changed.");
      return {url:artifacts.image(image.bytes,image.type)};
    }
    throw Error("Image is unavailable in this workspace.");
  });
  handle("release-artifact",url=>artifacts.release(url));
  const chat=createChatTransport(ownerRequest,event=>send("owner:chat-event",event),feed);
  async function attachmentLink(id){
    if(!validAttachmentId(id))throw Error("Invalid attachment.");
    const descriptor=await (await ownerRequest("GET","/conversation/attachments/"+id+"/url")).json();
    const url=new URL(descriptor.url);
    if(url.protocol!=="https:"||url.username||url.password||url.port||
      !/^[a-z0-9]{3,24}\.blob\.core\.windows\.net$/.test(url.hostname))throw Error("Attachment host unavailable.");
    return url.href;
  }
  handle("download-attachment",async (id,name,size)=>{
    const start=await current();
    if(!start||!validAttachmentId(id))throw Error("Sign in to download this attachment.");
    attachmentType(name,size);
    const defaultPath=name.replace(/[<>:"|?*]/g,"_");
    const result=await dialog.showSaveDialog({title:"Save attachment",defaultPath});
    if(result.canceled||!result.filePath)return false;
    if(start!==await current())throw Error("The account changed.");
    const response=await fetch(await attachmentLink(id),{redirect:"error",credentials:"omit",signal:AbortSignal.timeout(60000)});
    if(!response.ok){await response.body?.cancel();throw Error("Attachment unavailable.");}
    const chunks=[];
    let length=0;
    for await(const bytes of response.body){
      length+=bytes.length;
      if(length>size)throw Error("Attachment size changed.");
      chunks.push(bytes);
    }
    if(length!==size||start!==await current())throw Error("The attachment could not be verified.");
    await writeFile(result.filePath,Buffer.concat(chunks));
    return true;
  });
  handle("mail-save",async (name,bytes)=>{
    if(typeof name!=="string"||!(bytes instanceof Uint8Array)||bytes.byteLength>mailDownloadLimit)throw Error("That attachment cannot be saved.");
    const defaultPath=name.split(/[\\/]/).pop().replace(/[<>:"|?*\u0000-\u001f]/g,"_").replace(/[. ]+$/,"")||"attachment";
    const result=await dialog.showSaveDialog({title:"Save attachment",defaultPath});
    if(result.canceled||!result.filePath)return false;
    await writeFile(result.filePath,bytes);
    return true;
  });
  handle("upload-attachment",async (name,bytes)=>{
    const form=attachmentForm(name,bytes);
    const response=await ownerRequest("POST","/conversation/attachments",form);
    const receipt=await response.json();
    if(!validAttachmentId(receipt?.id) || receipt.status!=="ready")throw new Error("Jarvis could not read this attachment. Remove it or choose another file.");
    return {id:receipt.id,name:receipt.name,size:receipt.size};
  });
  function stopMedia(){
    cameraUntil=micUntil=displayUntil=0;
    ++selectionEpoch;choices=[];selectedDisplay=undefined;
    voiceIntent=undefined;
    dictation.close();
    voice.reset();
    live?.end();
    send("owner:media-stop",null);
  }
  // A sign-out also clears what a Live call left in doubt; a session expiry or a closed window keeps it for the same account.
  function clearDevices(preserve=false){resetPanel?.(preserve);stopMedia();if(!preserve)live?.reset();voice.selectMail(null);live?.selectMail?.(null);chat.reset();feed.stop();if(!preserve)pcHost?.stop();artifacts.clear();mailPictures?.clear();closeDocuments?.();}
  handle("mail-selection",value=>{voice.selectMail(value);live?.selectMail?.(value);});
  // Pictures of the message the reader shows open (mail-pictures.mjs); closing it cancels what is still queued or loading.
  handle("mail-pictures-open",urls=>mailPictures.open(urls));
  handle("mail-pictures-close",id=>mailPictures.close(id));
  handle("chat-send",chat.send);
  handle("chat-resume",chat.resume);
  handle("chat-find",chat.find);
  handle("chat-stop",chat.stop);
  handle("chat-steer",chat.steer);
  handle("account", async () => {
    const owner = await current();
    return owner ? {name:owner.name} : null;
  });
  handle("sign-in", retryableSignIn((openBrowser,received)=>serialized(()=>signIn(openBrowser,received))));
  handle("sign-out", all => serialized(async () => {
    await ownerRequest("DELETE", all===true?"/auth/sessions":"/auth/session");
    clearDevices();
    splitRecovery.clear();
    session = null;
    await Promise.all([rm(file,{force:true}),recovery.clear(),cache.clear(),mailbox.clear()]);
  }));
  const queueFile=join(userData,"owner-note-preferences.dat");
  const preferences=preferenceOutbox({
    read:async()=>{
      try{return JSON.parse(safeStorage.decryptString(await readFile(queueFile)));}
      catch(error){if(error.code==="ENOENT")return null;throw error;}
    },
    store:async state=>{
      await writeFile(queueFile+".tmp",safeStorage.encryptString(JSON.stringify(state)));
      await rename(queueFile+".tmp",queueFile);
    },
    send:async batch=>{
      const response=await ownerRequest("PATCH","/notes/preferences",batch,{},[409]);
      const data=await response.json();
      return response.status===409?{conflict:data}:data;
    },
  });
  // Mail answers with its own status and body, so the page can tell a stale draft from a refused scope or a throttled account.
  // Everything but a sign-in failure comes back as an answer; a call that got none throws and the page treats a write as unconfirmed.
  handle("mail", async (operation, input) => {
    if (!isMailOperation(operation)) throw Error("Unknown Mail request.");
    const route = mailRoute(operation, input ?? {});
    const response = await ownerRequest(route.method, route.path, route.body, route.headers, [400, 403, 404, 405, 409, 413, 422, 429, 500, 501, 502, 503, 504], false, undefined, true);
    if (route.binary) {
      if (!response.ok) return { status: response.status, body: await response.json().catch(() => null) };
      if (Number(response.headers.get("content-length")) > mailDownloadLimit) throw Error("That attachment is too large to open here.");
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length > mailDownloadLimit) throw Error("That attachment is too large to open here.");
      return { status: response.status, bytes, mimeType: (response.headers.get("content-type") ?? "").split(";")[0].slice(0, 127) };
    }
    const body = response.status === 204 ? null : await response.json().catch(() => null);
    // The header is the service's own word on how long to wait; the page holds the account for it. A body that already says so wins.
    const after = Number(response.headers.get("retry-after"));
    if (response.status === 429 && Number.isInteger(after) && after > 0 && body?.retryAfterSeconds === undefined) return { status: 429, body: { ...(body && typeof body === "object" && !Array.isArray(body) ? body : {}), retryAfterSeconds: Math.min(after, 3600) } };
    return { status: response.status, body };
  });
  // The durable copy of the signed-in owner's Mail (see mailbox-blobs.mjs): the page works with a lease from `begin`, and a lease of an earlier sign-in is refused.
  handle("mailbox", (operation, input) => {
    const i = input ?? {};
    switch (operation) {
      case "begin": return current().then(() => mailbox.begin());
      case "read": return mailbox.read(i.lease, i.account, i.name);
      case "write": return mailbox.write(i.lease, i.account, i.name, i.data);
      case "remove": return mailbox.remove(i.lease, i.account, i.name);
      case "list": return mailbox.list(i.lease, i.account, i.prefix);
      case "purge": return mailbox.purge(i.lease, i.account);
      default: throw Error("Unknown Mail store request.");
    }
  });
  handle("workspace", async (operation, input) => {
    if(operation==="preferenceOperations"){
      if(!await current())throw new Error("Sign in to sync Notes.");
      return preferences.add(input?.operations);
    }
    const owner=await current();
    if(!owner)throw Error("Sign in to load your data.");
    if(operation==="locationOnce")return locateDevice();
    if(operation==="loadLocal"||operation==="saveLocal"){
      if(owner.name!==input?.owner||!(["calendar-edit","calendar-visibility","chat-edit","grocery-edit"].includes(input?.key)||/^health:[\w.-]{1,96}$/.test(input?.key)))throw Error("Local account mismatch.");
      return operation==="loadLocal"?cache.load(owner.token,input.key):cache.save(owner.token,input.key,input.value);
    }
    if(operation==="keepOriginalEvent")return splitRecovery.keep(owner,input?.offer);
    const {method, path, body, headers}=workspaceRequest(operation,input);
    if(operation==="saveEvent" && body.scope==="following" && headers["X-Jarvis-iCloud-Series"]==="1"){
      return splitRecovery.save(owner,{method,path,body,headers});
    }
    const expectedConflict = ["writeDraft","factoryControl","writePreferences","createNote","saveNote","savePiSettings","savePiBackgroundSettings","saveVoiceSettings"].includes(operation);
    // A refused folder change says why (too large, a fixed folder, a count that changed); the page shows that reason as it is.
    const folderChange = operation==="renameFolder"||operation==="deleteFolder";
    // So does a refused GitHub action on a Factory task: a missing permission, a guard, a rate limit or GitHub being away.
    // A Voice read that an older server rejects returns its status, so the page can try the exact version 1 route once.
    const refusable = folderChange ? [400,404,409,422,503] : operation==="factoryGithubAction" ? [403,404,409,429,502,503] : operation==="voiceSettings" ? [400,404,405,422]
      // An older server has no briefing routes. A refused write says why; a stale vote carries the current briefing.
      : operation==="homeBriefing" ? [404,405,429,501,503] : operation==="homeBriefingStatus" ? [404,405,429,501,503] : operation==="homeBriefingFeedback"||operation==="homeBriefingRefresh" ? [400,404,405,409,429,503]
      // The ceiling is written once: a stale revision is a 409 the page answers with one read, and nothing here repeats the write.
      : operation==="homeBriefingSettings" ? [400,404,405,409,422,429,503]
      // A grocery edit Jarvis refuses (stale link, too large, full queue) is an answer the page shows; anything unanswered stays unconfirmed and is retried with the same requestId.
      : operation==="groceries" ? [404,501] : operation==="groceryRefresh" ? [400,404,409,501,503] : operation==="groceryChange" ? [400,404,409,413,429,501]
      // An older server has no GitHub usage route; the page says so instead of showing a failure.
      : operation==="githubUsage" ? [404,405,501]
      // Owner controls an older server may not have yet. The page tells "not on this server" (404) from "try again" (503) from "not allowed" (403).
      : ["proactiveLimits","proactiveReminders","inboxStatus","piWatches","piBrain"].includes(operation) ? [403,404,405,501,503]
      // A stale revision is answered with the current value so the page can say what changed. Nothing here repeats the write.
      : operation==="cancelReminder" ? [400,404,409,503] : operation==="saveXAllowance" ? [400,404,409,422,503] : operation==="saveProactive" ? [400,404,409,422,503]
      // Only a 503 that says the linked write failed or a 409 that carries the linked message is an answer; anything else stays the generic failure below.
      : linkedFeedbackOperations.has(operation) ? [409,503] : operation==="runProactive" ? [409,503] : null;
    const goal=targets.get(path);
    const goalWrite=goal&&method==="PATCH";
    // A verification GET belongs to the most recently issued PATCH for this target.
    const write=goal&&(goalWrite?++goal.write:goal.write);
    const read=goal&&!goalWrite?++goal.read:0;
    const remember=method==="GET"&&cachedReads.has(operation)&&!input?.fresh&&!input?.query&&!input?.before&&!(operation==="history"&&input?.limit===1);
    let response;
    try{
      if(operation==="preferences") await preferences.retry();
      // The Home reads run alone: a 429 is not retried here and does not start the shared slow-down, so the store alone decides when to read again.
      // A Voice press gives its settings read 2.5 s, so that read is sent at once and never waits behind page reads or their slow-down.
      const lane=operation==="voiceSettings"&&input?.press ? "direct" : operation.startsWith("homeBriefing");
      response=await ownerRequest(method,path,body,headers,refusable ?? (expectedConflict ? (operation==="saveVoiceSettings" ? [409,422] : [409]) : []),false,undefined,lane);
    }catch(error){
      if(remember&&/could not reach the server|could not confirm the change/.test(error.message)){
        const copy=await cache.load(owner.token,path);
        if(copy!==null)return copy;
        throw Error("Offline. Open this item online once to keep a local copy.");
      }
      throw error;
    }
    if (refusable && !response.ok) {
      const said=await response.json().catch(()=>null), reason=said?.error;
      if(linkedFeedbackOperations.has(operation)){
        const linked=linkedFeedbackRefusal(operation,response.status,said,input?.id);
        if(linked)return linked;
        throw new Error("Jarvis returned HTTP "+response.status+".");
      }
      const check=checkNowRefusal(operation,response.status,said);
      if(check)return check;
      // The service's own word on how long to wait, for the briefing requests that can be told to slow down.
      const after=Number(response.headers.get("retry-after")), waits=operation.startsWith("homeBriefing")&&[429,503].includes(response.status)&&Number.isInteger(after)&&after>0;
      // A stale vote comes back with the current briefing, so the page adopts it without another read.
      return { refused: { status: response.status, message: typeof reason==="string" ? reason.slice(0,400) : "", ...(waits?{retryAfterSeconds:Math.min(after,3600)}:{}), ...(operation==="homeBriefingFeedback"&&response.status===409&&validConflict(said)?{current:said.current}:{}), ...(operation==="homeBriefingSettings"&&response.status===409&&validSettingsConflict(said)?{current:said.current}:{}), ...(operation==="cancelReminder"&&response.status===409&&said?.reminder&&typeof said.reminder==="object"&&!Array.isArray(said.reminder)?{reminder:said.reminder}:{}), ...(operation==="saveXAllowance"&&response.status===409&&Number.isInteger(said?.current?.xDailyPostCap)?{current:{xDailyPostCap:said.current.xDailyPostCap}}:{}) } };
    }
    if (response.status === 409) return { conflict: await response.json().catch(() => null) };
    if (response.status === 422 && operation === "saveVoiceSettings") {
      const said = await response.json().catch(() => null);
      const refusal = voiceSettingsRefusal(operation, 422, said);
      if (refusal) return refusal;
      throw new Error(typeof said?.message === "string" && said.message.length > 3 ? said.message.slice(0, 300) : "Jarvis returned HTTP 422.");
    }
    if(operation==="noteImage"){
      const {bytes,type}=await artifacts.readImage(response);
      if(session?.token!==owner.token)throw Error("The signed-in account changed.");
      return {url:artifacts.image(bytes,type)};
    }
    const value=response.status===204?null:await response.json();
    if((operation==="discussOutreach"||operation==="discussFinding")&&session?.token!==owner.token)throw Error("The signed-in account changed.");
    // A fresh verification bypasses offline fallback, but its validated response is
    // authoritative for the next offline visit. Fence older reads and out-of-order saves.
    // A fresh task read does the same.
    const saveCopy=()=>cache.save(owner.token,path,value).catch(()=>send("owner:offline-error",null));
    if(goal){
      if(session?.token!==owner.token)throw Error("The signed-in account changed.");
      if(!validGoalReport(goal.kind,value))throw Error("Jarvis returned an incomplete goal report.");
      // Only a validated result advances the order. A PATCH fences concurrent
      // reads of its own save, never a later save's verification.
      const newerRead=write>goal.savedWrite||read>goal.savedRead;
      if(write>=goal.savedWrite && (goalWrite ? confirmsTargets(value,input) : newerRead)){
        goal.savedWrite=write;
        goal.savedRead=goalWrite?goal.read:read;
        await saveCopy();
      }
    }else if(remember||operation==="tasks"&&input?.fresh)void saveCopy();
    return value;
  });
  // The sealed Backdrop picture is kept only while it is the picture saved to the account. It is deleted when the account no longer
  // names it, whether it was removed here or on another device. A failed read, a 304, the sealed profile and a server that does not
  // offer the Backdrop say nothing about the account, so they leave the picture alone.
  async function dropBackdropCopy(owner, saved) {
    try {
      const copy = await cache.load(owner.token, "backdrop").catch(() => undefined);
      if (copy === null || copy?.revision === saved) return;
      await cache.remove(owner.token, "backdrop");
    } catch { send("owner:offline-error", null); }
  }
  function settleBackdropCopy(owner, profile) {
    const effective = profile?.effective, saved = effective?.["backdrop-image"];
    if (!owner || !profile?.options?.fields?.["backdrop-image"] || !effective || typeof effective !== "object" || !Object.hasOwn(effective, "backdrop-image")) return;
    if (saved !== null && !isBackdropRevision(saved)) return;
    return dropBackdropCopy(owner, saved);
  }
  handle("appearance", async tag => {
    if (tag != null && (typeof tag !== "string" || tag.length > 200 || /[\r\n]/.test(tag))) throw new Error("Invalid settings revision.");
    const owner=await current();
    try{
      const result=await ownerRequest("GET","/settings/appearance",undefined,tag?{"If-None-Match":tag}:{});
      if(result.status===304)return {unchanged:true};
      const value={data:await result.json(),etag:result.headers.get("etag")};
      void cache.save(owner.token,"appearance",value).catch(()=>send("owner:offline-error",null));
      await settleBackdropCopy(owner,value.data);
      return value;
    }catch(error){
      if(owner&&/could not reach/.test(error.message)){
        const copy=await cache.load(owner.token,"appearance");
        if(copy)return copy;
      }
      throw error;
    }
  });
  handle("save-appearance", async changes => {
    if (!changes || typeof changes !== "object" || Array.isArray(changes) || JSON.stringify(changes).length > 12000) throw new Error("Invalid Appearance changes.");
    const res = await ownerRequest("PATCH", "/settings", {settings:{appearance:changes}});
    await res.body?.cancel();
    // A saved removal or replacement deletes the sealed picture at once, without waiting for the read that verifies the save.
    const picture = changes["backdrop-image"], owner = Object.hasOwn(changes, "backdrop-image") && (picture === null || isBackdropRevision(picture)) ? await current() : null;
    if (owner) await dropBackdropCopy(owner, picture);
  });
  // The Backdrop picture is uploaded first and only chosen by a later save, so a failed upload never touches the saved choice.
  handle("backdrop-upload", async (name, bytes) => {
    const form = backdropForm(name, bytes);
    const response = await ownerRequest("POST", "/settings/appearance/backdrop", form, {}, [503]);
    const receipt = await response.json().catch(() => null);
    if (!response.ok) throw new Error(typeof receipt?.error === "string" ? receipt.error.slice(0, 300) : "The picture could not be stored. Try again.");
    if (!isBackdropRevision(receipt?.revision)) throw new Error("Jarvis could not read this picture. Choose another.");
    return { revision: receipt.revision };
  });
  // One picture is kept on this PC, sealed like the other offline copies, so the Backdrop shows without a connection after a restart.
  // Only the saved choice is kept (`keep`); a picture being tried before it is saved is not.
  handle("backdrop-image", async (revision, keep) => {
    if (!isBackdropRevision(revision)) throw new Error("Invalid Backdrop picture.");
    const owner = await current();
    if (!owner) throw new Error("Sign in to Jarvis to load your Backdrop.");
    const copy = await cache.load(owner.token, "backdrop").catch(() => null);
    if (copy?.revision === revision && typeof copy.url === "string") return copy.url;
    const response = await ownerRequest("GET", "/settings/appearance/backdrop/" + revision);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length < 4 || bytes.length > backdropImageLimits.storedBytes || bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new Error("The Backdrop picture could not be read.");
    const url = "data:image/jpeg;base64," + bytes.toString("base64");
    if (keep === true) void cache.save(owner.token, "backdrop", { revision, url }).catch(() => send("owner:offline-error", null));
    return url;
  });
  // A share began or ended in the panel. Local first: the grants Jarvis holds are pruned, then an open Live call takes back a tab the panel no longer shares (the host is told after the local stop), then Realtime refreshes.
  return {stopMedia,takeDisplay,voiceContextChanged:()=>{feed.pruneStops();live?.shareChanged?.();void voice.refresh();},canShare:()=>!!selectedDisplay&&Date.now()<displayUntil,canUseCamera:()=>Date.now()<cameraUntil,canUseMicrophone:()=>Date.now()<micUntil,browserKey:()=>session?createHash("sha256").update(session.ownerKey||session.token).digest("hex"):null,close:()=>clearDevices(true)};
}
