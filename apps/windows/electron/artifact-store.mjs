import { randomUUID } from "node:crypto";

const imageLimit=12*1024*1024;
const policy="sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'";
const colour=/^(#[0-9a-f]{3,8}|rgba?\([\d\s.,/%]+\))$/i;
/** Gives a generated document the app's theme: without it a document with a transparent body is black on white, also in the
 *  dark theme. It sets the colour scheme, the page colour and the two variables the documents are told to use. The rules
 *  sit in `:where()`, so anything the document sets itself wins. */
export function themed(html,theme){
  if(!theme||typeof theme!=="object")return html;
  const pick=(value,fallback)=>typeof value==="string"&&colour.test(value.trim())?value.trim():fallback;
  const dark=theme.dark!==false, ink=pick(theme.ink,dark?"#f4f1ef":"#1d1a17"), accent=pick(theme.accent,"#ffb45c"), surface=pick(theme.surface,dark?"#1d1b19":"#ffffff");
  const style="<style data-jarvis-theme>:root{color-scheme:"+(dark?"dark":"light")+";--jarvis-text:"+ink+";--jarvis-accent:"+accent+";--jarvis-surface:"+surface+"}:where(html){background:"+surface+";color:"+ink+";font-family:system-ui,-apple-system,\"Segoe UI\",sans-serif}:where(a){color:"+accent+"}</style>";
  const head=/<head[^>]*>/i.exec(html), doctype=/^\s*<!doctype[^>]*>/i.exec(html), at=head?head.index+head[0].length:doctype?doctype[0].length:0;
  return html.slice(0,at)+style+html.slice(at);
}
export function createArtifactStore() {
  const values=new Map();
  let total=0;
  function release(url){const entry=values.get(url);if(entry){total-=entry.size;values.delete(url);}}
  function add(bytes,type){
    const size=typeof bytes==="string"?Buffer.byteLength(bytes):bytes.byteLength;
    if(total+size>64*1024*1024||values.size>=128)throw Error("Close another workspace to free space for this artifact.");
    const url="jarvis-artifact://view/"+randomUUID();
    values.set(url,{bytes,type,size});total+=size;return url;
  }
  return {
    html:(content,theme)=>add(themed(content,theme),"text/html; charset=utf-8"),
    image:add,has:url=>values.has(url),release,clear(){values.clear();total=0;},
    serve(req){
      const entry=values.get(req.url);
      if(req.method!=="GET"||!entry)return new Response(null,{status:404});
      return new Response(entry.bytes,{headers:{"Content-Type":entry.type,"Cache-Control":"no-store","Content-Security-Policy":policy,"Permissions-Policy":"camera=(), microphone=(), geolocation=(), display-capture=()","Referrer-Policy":"no-referrer","X-Content-Type-Options":"nosniff"}});
    },
    async loadImage(url){
      const response=await fetch(url,{redirect:"error",credentials:"omit",referrerPolicy:"no-referrer",signal:AbortSignal.timeout(20000)});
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
