import { randomUUID } from "node:crypto";
import { artifactPrelude, insertionPoint, themeCss } from "./artifact-prelude.mjs";

const imageLimit=12*1024*1024;
const policy="sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'";
/** Gives a generated document the app's theme: without it a document with a transparent body is black on white, also in the
 *  dark theme. It sets the colour scheme, the page colour and the two variables the documents are told to use (the page can change
 *  them later without reloading the document). The prelude comes first, so it runs before any code of the document itself. */
export function themed(html,theme){
  const css=themeCss(theme), at=insertionPoint(html);
  return html.slice(0,at)+(css?"<style data-jarvis-theme>"+css+"</style>":"")+artifactPrelude+html.slice(at);
}
export function createArtifactStore() {
  const values=new Map();
  let total=0,armed=false;
  function release(url){const entry=values.get(url);if(entry){total-=entry.size;values.delete(url);}}
  function add(bytes,type){
    const size=typeof bytes==="string"?Buffer.byteLength(bytes):bytes.byteLength;
    if(total+size>64*1024*1024||values.size>=512)throw Error("Close another workspace to free space for this artifact.");
    const url="jarvis-artifact://view/"+randomUUID();
    values.set(url,{bytes,type,size});total+=size;return url;
  }
  return {
    // A model-written document runs script, so it is served only after the window it will appear in has its frame guards.
    arm(){armed=true;},
    html:(content,theme)=>{
      if(!armed)throw Error("Generated documents stay closed until this window is protected.");
      return add(themed(content,theme),"text/html; charset=utf-8");
    },
    image:add,has:url=>values.has(url),release,clear(){values.clear();total=0;},
    /** `images` is for one place only, the separate generated-document view, which gets its https pictures through a broker that sends nothing of the app.
     *  `documents: false` is the owner window's own handler: it serves stored pictures and never a generated document. */
    serve(req,{images=false,documents=true}={}){
      const entry=values.get(req.url);
      if(req.method!=="GET"||!entry||!documents&&entry.type.startsWith("text/html"))return new Response(null,{status:404});
      return new Response(entry.bytes,{headers:{"Content-Type":entry.type,"Cache-Control":"no-store","Content-Security-Policy":images?policy.replace("img-src data: blob:","img-src data: blob: https:"):policy,"Permissions-Policy":"camera=(), microphone=(), geolocation=(), display-capture=()","Referrer-Policy":"no-referrer","X-Content-Type-Options":"nosniff"}});
    },
    async loadImage(url){
      const response=await fetch(url,{redirect:"error",credentials:"omit",referrerPolicy:"no-referrer",signal:AbortSignal.timeout(20000)});
      return this.readImage(response);
    },
    async readImage(response){
      const type=response.headers.get("content-type")?.split(";")[0].trim();
      if(!response.ok||!["image/png","image/jpeg","image/webp","image/gif","image/avif"].includes(type)||Number(response.headers.get("content-length"))>imageLimit){
        await response.body?.cancel();throw Error("The image could not be displayed.");
      }
      const chunks=[];let size=0;
      for await(const part of response.body){size+=part.byteLength;if(size>imageLimit)throw Error("The image is too large.");chunks.push(part);}
      if(!size)throw Error("The image is empty.");
      return {bytes:Buffer.concat(chunks,size),type};
    }
  };
}
