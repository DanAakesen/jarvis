import { randomUUID } from "node:crypto";

const imageLimit=12*1024*1024;
const policy="sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'";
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
    html:content=>add(content,"text/html; charset=utf-8"),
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
