import { isHtmlArtifact } from "@jarvis/contracts";
import { workspaceFeed } from "./workspace-feed.mjs";
import { attachmentForm, attachmentType, validAttachmentId } from "../shared/attachments.mjs";
import { locateDevice, createDictation, dictationLanguages } from "./dictation.mjs";
import { createVoiceTransport } from "./voice-transport.mjs";
import { createChatTransport } from "./chat-transport.mjs";
import {libraryRecovery} from "./library-recovery.mjs";
import { preferenceOutbox } from "./preference-outbox.mjs";
import { workspaceRequest } from "./workspace-request.mjs";
import { desktopCapturer, dialog, ipcMain, net, safeStorage } from "electron";
import { authorizeOwner } from "./owner-authorization.mjs";
import { retryableSignIn } from "./sign-in-browser.mjs";
import { readFile, writeFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { PublicClientApplication } from "@azure/msal-node";

const tenant = "802efa29-17f2-4a79-8f5f-38f087aed96a";
const clientId = "36dc1d0c-5c0d-43bc-825d-5a14a610a386";
const scope = "api://9f751b64-ea0f-484f-bf09-f08276a69e2f/access_as_user";
import {createHash} from "node:crypto";
import {offlineStore,cachedReads} from "./offline-store.mjs";
import {readQueue} from "./read-queue.mjs";
const origin = "https://ca-jarvis-backend-rmw7kae3bza6a.gentlewave-c06098a7.swedencentral.azurecontainerapps.io";

export function registerOwnerService({ owns, userData, send, artifacts, resetPanel, panelDecision, sharedTab, pcHost }) {
  const file = join(userData, "owner-session.dat");
  let session;
  let connected=true;
  function connectivity(value){
    if(connected!==value){connected=value;send("owner:connectivity",value);}
  }
  // Six reads at a time: a page that asks for twenty at once is served in turn instead of timing out.
  const reads=readQueue({limit:6});
  const cache=offlineStore(userData,safeStorage,()=>session);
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
    const fetchOnce=async()=>{
      if(queued&&session?.token!==token) throw Error("The signed-in account changed.");
      for(let attempt=0;;attempt++) try {
        if(!net.isOnline())throw Error("Offline");
        const result=await fetch(new URL(path, origin), {
          method, redirect: "error", signal: AbortSignal.any([AbortSignal.timeout(stream ? 30 * 60_000 : path === "/now/workspace/maps/nearest" ? 50000 : path === "/status" ? 35000 : 25000),...(signal?[signal]:[])]),
          ...(path === "/status" ? { cache: "no-store" } : {}),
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
        throw new Error(!read ? "The server could not confirm the change. Refresh before retrying." : slow ? "Jarvis could not reach the server in time." : "Jarvis could not reach the server.");
      }
    };
    const response=queued?await reads(fetchOnce,signal):await fetchOnce();
    if(response.status===429)throw Error("Jarvis is limiting requests. Please retry shortly.");
    if (!response.ok && response.status !== 304 && !allowed.includes(response.status)) {
      if (response.status === 401 && session?.token === token) {
        session = null;
        // An expired Jarvis session is not a sign-out: the browser keeps its sign-ins for when the owner is back.
        clearDevices(true);
        await rm(file,{force:true});
      }
      // The server says in a sentence why it refused a request; that is worth more to the owner than the status code.
      // 404 and 409 keep the plain wording, which the notes and the activity list look for.
      let reason = "";
      if (response.status >= 400 && response.status < 500 && ![401, 404, 409].includes(response.status)) {
        try { const said = await response.clone().json(); reason = [said?.error, said?.message].find(text => typeof text === "string" && text.length > 3 && text !== "Bad Request")?.slice(0, 300) ?? ""; } catch { /* No sentence in the answer. */ }
      }
      throw new Error(response.status === 401 ? "Your session has expired. Sign in again." : reason || "Jarvis returned HTTP " + response.status + ".");
    }
    return response;
  }
  async function ownerRequest(method, path, body, headers, allowed, stream, signal) {
    const owner = await current();
    if (!owner) throw new Error("Sign in to Jarvis to load your data.");
    return request(owner.token, method, path, body, headers, allowed, stream, signal, method==="GET"||path==="/health/query");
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
  const feed=workspaceFeed(ownerRequest,event=>send("owner:workspace-event",event),panelDecision,sharedTab,pcHost);
  handle("pc-settings",()=>pcHost.settings());
  handle("pc-settings-change",patch=>pcHost.change(patch));
  const voice=createVoiceTransport({origin,owner:current,request:ownerRequest,origins:feed,emit:event=>send("owner:voice-event",event)});
  let choices=[], selectedDisplay, displayUntil=0, selectionEpoch=0;
  handle("display-list",async()=>{
    selectedDisplay=undefined;choices=[];displayUntil=0;
    const epoch=++selectionEpoch;
    if(!await current())throw new Error("Sign in before sharing.");
    const sources=await desktopCapturer.getSources({types:["window","screen"],thumbnailSize:{width:0,height:0}});
    if(epoch!==selectionEpoch)return [];
    choices=sources.filter(s=>s.name.trim());
    displayUntil=Date.now()+120000;
    return choices.map(({id,name})=>({id,name}));
  });
  handle("display-select",id=>{
    const source=choices.find(s=>s.id===id);
    if(!source||Date.now()>=displayUntil)throw Error("Choose a window again.");
    selectedDisplay=source;choices=[];displayUntil=Date.now()+10000;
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
  handle("voice-start",async()=>{
    const intent=voiceIntent;voiceIntent=undefined;
    if(!intent)throw Error("Start voice from the composer.");
    await voice.start(intent.captured);
  });
  handle("voice-stop",voice.stop);
  ipcMain.on("owner:voice-frame",(event,frame)=>{if(owns(event))voice.send(frame);});
  handle("workspace-connect",async lease=>{if(!await current())throw Error("Sign in to connect your workspace.");await pcHost?.start();feed.start(lease);});
  handle("workspace-disconnect",lease=>feed.stop(lease));
  handle("workspace-snapshot",feed.publish);
  handle("workspace-receipt",feed.ack);
  handle("prepare-artifact",async (kind,id,theme)=>{
    const start=await current();
    if(!start)throw Error("Sign in to open this artifact.");
    if(kind==="html"){
      const route=workspaceRequest("htmlArtifact",{id});
      const doc=await (await ownerRequest("GET",route.path)).json();
      if(!isHtmlArtifact(doc)||doc.id.toLowerCase()!==id.toLowerCase())throw Error("The server returned an invalid document.");
      if(start!==await current())throw Error("The account changed.");
      return {url:artifacts.html(doc.html,theme),title:doc.title};
    }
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
    send("owner:media-stop",null);
  }
  function clearDevices(preserve=false){resetPanel?.(preserve);stopMedia();chat.reset();feed.stop();if(!preserve)pcHost?.stop();artifacts.clear();}
  handle("chat-send",chat.send);
  handle("chat-resume",chat.resume);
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
    session = null;
    await Promise.all([rm(file,{force:true}),recovery.clear(),cache.clear()]);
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
  handle("workspace", async (operation, input) => {
    if(operation==="preferenceOperations"){
      if(!await current())throw new Error("Sign in to sync Notes.");
      return preferences.add(input?.operations);
    }
    const owner=await current();
    if(!owner)throw Error("Sign in to load your data.");
    if(operation==="locationOnce")return locateDevice();
    if(operation==="loadLocal"||operation==="saveLocal"){
      if(owner.name!==input?.owner||!(["calendar-edit","chat-edit"].includes(input?.key)||/^health:[\w.-]{1,96}$/.test(input?.key)))throw Error("Local account mismatch.");
      return operation==="loadLocal"?cache.load(owner.token,input.key):cache.save(owner.token,input.key,input.value);
    }
    const {method, path, body, headers}=workspaceRequest(operation,input);
    const expectedConflict = ["writeDraft","factoryControl","writePreferences","createNote","saveNote"].includes(operation);
    // A refused folder change says why (too large, a fixed folder, a count that changed); the page shows that reason as it is.
    const folderChange = operation==="renameFolder"||operation==="deleteFolder";
    // So does a refused GitHub action on a Factory task: a missing permission, a guard, a rate limit or GitHub being away.
    const refusable = folderChange ? [400,404,409,422,503] : operation==="factoryGithubAction" ? [403,404,409,429,502,503] : null;
    const remember=method==="GET"&&cachedReads.has(operation)&&!input?.query&&!input?.before&&!(operation==="history"&&input?.limit===1);
    let response;
    try{
      if(operation==="preferences") await preferences.retry();
      response=await ownerRequest(method,path,body,headers,refusable ?? (expectedConflict ? [409] : []));
    }catch(error){
      if(remember&&/could not reach the server|could not confirm the change/.test(error.message)){
        const copy=await cache.load(owner.token,path);
        if(copy!==null)return copy;
        throw Error("Offline. Open this item online once to keep a local copy.");
      }
      throw error;
    }
    if (refusable && !response.ok) {
      const reason=(await response.json().catch(()=>null))?.error;
      return { refused: { status: response.status, message: typeof reason==="string" ? reason.slice(0,400) : "" } };
    }
    if (response.status === 409) return { conflict: await response.json() };
    const value=response.status===204?null:await response.json();
    if(remember)void cache.save(owner.token,path,value).catch(()=>send("owner:offline-error",null));
    return value;
  });
  handle("appearance", async tag => {
    if (tag != null && (typeof tag !== "string" || tag.length > 200 || /[\r\n]/.test(tag))) throw new Error("Invalid settings revision.");
    const owner=await current();
    try{
      const result=await ownerRequest("GET","/settings/appearance",undefined,tag?{"If-None-Match":tag}:{});
      if(result.status===304)return {unchanged:true};
      const value={data:await result.json(),etag:result.headers.get("etag")};
      void cache.save(owner.token,"appearance",value).catch(()=>send("owner:offline-error",null));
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
  });
  return {stopMedia,takeDisplay,canShare:()=>!!selectedDisplay&&Date.now()<displayUntil,canUseCamera:()=>Date.now()<cameraUntil,canUseMicrophone:()=>Date.now()<micUntil,browserKey:()=>session?createHash("sha256").update(session.ownerKey||session.token).digest("hex"):null,close:()=>clearDevices(true)};
}
