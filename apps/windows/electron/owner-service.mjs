import { isHtmlArtifact } from "@jarvis/contracts";
import { workspaceFeed } from "./workspace-feed.mjs";
import { attachmentForm, validAttachmentId } from "../shared/attachments.mjs";
import { createDictation } from "./dictation.mjs";
import { createVoiceTransport } from "./voice-transport.mjs";
import { createChatTransport } from "./chat-transport.mjs";
import { preferenceOutbox } from "./preference-outbox.mjs";
import { workspaceRequest } from "./workspace-request.mjs";
import { ipcMain, safeStorage } from "electron";
import { authorizeOwner } from "./owner-authorization.mjs";
import { retryableSignIn } from "./sign-in-browser.mjs";
import { readFile, writeFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { PublicClientApplication } from "@azure/msal-node";

const tenant = "802efa29-17f2-4a79-8f5f-38f087aed96a";
const clientId = "36dc1d0c-5c0d-43bc-825d-5a14a610a386";
const scope = "api://9f751b64-ea0f-484f-bf09-f08276a69e2f/access_as_user";
const origin = "https://ca-jarvis-backend-rmw7kae3bza6a.gentlewave-c06098a7.swedencentral.azurecontainerapps.io";

export function registerOwnerService({ owns, userData, send, artifacts, resetPanel, panelDecision, sharedTab }) {
  const file = join(userData, "owner-session.dat");
  let session;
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
  async function request(token, method, path, body, headers = {}, allowed = [], stream = false, signal) {
    let response;
    try {
      response = await fetch(new URL(path, origin), {
        method, redirect: "error", signal: AbortSignal.any([AbortSignal.timeout(stream ? 30 * 60_000 : path === "/status" ? 35000 : 25000),...(signal?[signal]:[])]),
        headers: { Authorization: "Bearer " + token, ...(body && !(body instanceof FormData) ? {"Content-Type":"application/json"} : {}), ...headers },
        ...(body ? { body: body instanceof FormData ? body : JSON.stringify(body) } : {})
      });
    } catch {
      throw new Error(method === "GET" ? "Jarvis could not reach the server." : "The server could not confirm the change. Refresh before retrying.");
    }
    if (!response.ok && response.status !== 304 && !allowed.includes(response.status)) {
      if (response.status === 401 && session?.token === token) {
        session = null;
        clearDevices();
        await rm(file, {force:true});
      }
      throw new Error(response.status === 401 ? "Your session has expired. Sign in again." : "Jarvis returned HTTP " + response.status + ".");
    }
    return response;
  }
  async function ownerRequest(method, path, body, headers, allowed, stream, signal) {
    const owner = await current();
    if (!owner) throw new Error("Sign in to Jarvis to load your data.");
    return request(owner.token, method, path, body, headers, allowed, stream, signal);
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
        next={token:receipt.token,name:profile.name};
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
  const dictation=createDictation(event=>send("owner:dictation-event",event));
  handle("dictation-start",async id=>{
    if(!await current())throw new Error("Sign in to use dictation.");
    dictation.start(id);
  });
  handle("dictation-stop",dictation.stop);
  const feed=workspaceFeed(ownerRequest,event=>send("owner:workspace-event",event),panelDecision,sharedTab);
  const voice=createVoiceTransport({origin,owner:current,origins:feed,emit:event=>send("owner:voice-event",event)});
  handle("prepare-camera",async()=>{
    if(!await current())throw new Error("Sign in to use the camera.");
    cameraUntil=Date.now()+15000;
  });
  handle("prepare-microphone",async()=>{
    const captured=feed.captureOrigin();
    if(!await current())throw new Error("Sign in to use voice.");
    voiceIntent={captured};
    micUntil=Date.now()+15000;
  });
  handle("voice-start",async()=>{
    const intent=voiceIntent;voiceIntent=undefined;
    if(!intent)throw Error("Start voice from the composer.");
    await voice.start(intent.captured);
  });
  handle("voice-stop",voice.stop);
  ipcMain.on("owner:voice-frame",(event,frame)=>{if(owns(event))voice.send(frame);});
  handle("workspace-connect",async lease=>{if(!await current())throw Error("Sign in to connect your workspace.");feed.start(lease);});
  handle("workspace-disconnect",lease=>feed.stop(lease));
  handle("workspace-snapshot",feed.publish);
  handle("workspace-receipt",feed.ack);
  handle("prepare-artifact",async (kind,id)=>{
    const start=await current();
    if(!start)throw Error("Sign in to open this artifact.");
    if(kind==="html"){
      const route=workspaceRequest("htmlArtifact",{id});
      const doc=await (await ownerRequest("GET",route.path)).json();
      if(!isHtmlArtifact(doc)||doc.id.toLowerCase()!==id.toLowerCase())throw Error("The server returned an invalid document.");
      if(start!==await current())throw Error("The account changed.");
      return {url:artifacts.html(doc.html),title:doc.title};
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
  handle("upload-attachment",async (name,bytes)=>{
    const form=attachmentForm(name,bytes);
    const response=await ownerRequest("POST","/conversation/attachments",form);
    const receipt=await response.json();
    if(!validAttachmentId(receipt?.id) || receipt.status!=="ready")throw new Error("Jarvis could not read this attachment. Remove it or choose another file.");
    return {id:receipt.id,name:receipt.name,size:receipt.size};
  });
  function stopMedia(){
    cameraUntil=micUntil=0;
    voiceIntent=undefined;
    dictation.close();
    voice.reset();
    send("owner:media-stop",null);
  }
  function clearDevices(){resetPanel?.();stopMedia();chat.reset();feed.stop();artifacts.clear();}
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
    await rm(file,{force:true});
    session = null;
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
    if(operation==="preferences") await preferences.retry();
    const {method, path, body, headers}=workspaceRequest(operation,input);
    const expectedConflict = ["writeDraft","factoryControl","writePreferences","createNote","saveNote"].includes(operation);
    const response=await ownerRequest(method,path,body,headers,expectedConflict ? [409] : []);
    if (response.status === 409) return { conflict: await response.json() };
    return response.status===204 ? null : response.json();
  });
  handle("appearance", async tag => {
    if (tag != null && (typeof tag !== "string" || tag.length > 200 || /[\r\n]/.test(tag))) throw new Error("Invalid settings revision.");
    const result = await ownerRequest("GET", "/settings/appearance", undefined, tag ? {"If-None-Match":tag} : {});
    return result.status === 304 ? {unchanged:true} : {data:await result.json(), etag:result.headers.get("etag")};
  });
  handle("save-appearance", async changes => {
    if (!changes || typeof changes !== "object" || Array.isArray(changes) || JSON.stringify(changes).length > 12000) throw new Error("Invalid Appearance changes.");
    const res = await ownerRequest("PATCH", "/settings", {settings:{appearance:changes}});
    await res.body?.cancel();
  });
  return {stopMedia,canUseCamera:()=>Date.now()<cameraUntil,canUseMicrophone:()=>Date.now()<micUntil,close:clearDevices};
}
