import { isHtmlArtifact } from "@jarvis/contracts";
import { workspaceRequest } from "./workspace-request.mjs";

/** Reads the document body and the revision the server says it returned. The shared validator rejects unknown keys, so the opt-in `version`
 *  is checked here and removed before it runs. A pinned request must come back as that exact revision: a different number is refused, and
 *  the latest is never shown in place of an archived entry. A server that does not answer `version` (an older one) cannot confirm either
 *  way, so a pinned request keeps the number it asked for (`verified` false) and a latest request reports none. */
export function decodeHtmlArtifact(body,{id,version}){
  if(body===null||typeof body!=="object"||Array.isArray(body))throw Error("The server returned an invalid document.");
  const {version:returned,...doc}=body;
  if(Object.hasOwn(body,"version")&&(!Number.isSafeInteger(returned)||returned<1||returned>2147483647))throw Error("The server returned an invalid document version.");
  if(!isHtmlArtifact(doc)||doc.id.toLowerCase()!==id.toLowerCase())throw Error("The server returned an invalid document.");
  if(version!=null&&returned!==undefined&&returned!==version)throw Error("The server returned revision "+returned+" instead of "+version+".");
  return {doc,version:returned??version,verified:returned!==undefined};
}

/** Fetches one model-written HTML document with the owner's sign-in and stores it for the sandboxed frame. The server is asked for the revision it
 *  answers (`includeVersion`). Only a genuine HTTP 400 (a server that does not know the option) is retried, once, without it and with the same id,
 *  revision and account. Transport errors, other statuses, a malformed body and a revision mismatch are never retried, and the latest is never
 *  substituted for a pinned revision. */
export async function prepareHtmlArtifact({id,version,theme,ownerRequest,artifacts,current,start}){
  const read=async includeVersion=>{
    const route=workspaceRequest("htmlArtifact",{id,version,...(includeVersion?{includeVersion:true}:{})});
    return ownerRequest("GET",route.path,undefined,undefined,includeVersion?[400]:undefined);
  };
  let response=await read(true);
  if(response.status===400){
    if(start!==await current())throw Error("The account changed.");
    response=await read(false);
  }
  const {doc,version:actual,verified}=decodeHtmlArtifact(await response.json(),{id,version});
  if(start!==await current())throw Error("The account changed.");
  // `verified` is true only when the server itself said which revision it returned; a number we asked for and the server never confirmed is not proof.
  return {url:artifacts.html(doc.html,theme),title:doc.title,...(actual===undefined?{}:{version:actual}),verified};
}
