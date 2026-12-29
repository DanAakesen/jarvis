// Remote pictures of an opened email. The frame asks for `jarvis-artifact://mail-picture/<opening>/<n>`, an address the app's policy already
// allows, and main answers it through the same broker as generated documents (public https only, nothing of the app sent), so the bytes go
// straight to Chromium. Closing an opening (fold, leave, account change) cancels its queued and running fetches; the broker's cache spares a
// second fetch when the message is opened again.
import {randomUUID} from "node:crypto";
import {createImageBroker} from "./artifact-images.mjs";

export const mailPictureOrigin="jarvis-artifact://mail-picture/";
/** The service passes addresses of up to 8192 characters. One picture is held in memory, so it has a ceiling: the size of a large mail attachment. */
export const mailPictureLimits={url:8192,bytes:25*1024*1024,redirects:5,milliseconds:60000};

export function createMailPictures({broker=createImageBroker({limits:mailPictureLimits})}={}){
  let pictures=broker.session();
  const openings=new Map();
  const find=url=>{
    if(typeof url!=="string"||!url.startsWith(mailPictureOrigin))return null;
    const [id,index,...rest]=url.slice(mailPictureOrigin.length).split("/");
    const opening=openings.get(id),address=!rest.length&&/^\d+$/.test(index??"")?opening?.urls[Number(index)]:undefined;
    return address===undefined?null:{opening,address};
  };
  function close(id){const opening=openings.get(id);if(opening){openings.delete(id);opening.control.abort();}}
  return {
    /** One opened message: a local address for each remote one, however many there are. */
    open(urls){
      if(!Array.isArray(urls)||urls.some(url=>typeof url!=="string"))throw new Error("Invalid pictures.");
      const id=randomUUID();
      openings.set(id,{urls,control:new AbortController()});
      return {id,urls:urls.map((_,index)=>mailPictureOrigin+id+"/"+index)};
    },
    close,
    has:url=>!!find(url),
    async serve(request){
      const found=request.method==="GET"?find(request.url):null;
      if(!found)return new Response(null,{status:404});
      try{
        const signal=request.signal?AbortSignal.any([found.opening.control.signal,request.signal]):found.opening.control.signal;
        const {bytes,type}=await pictures.get(found.address,signal);
        return new Response(bytes,{headers:{"Content-Type":type,"Cache-Control":"no-store","X-Content-Type-Options":"nosniff"}});
      }catch{return new Response(null,{status:404});}
    },
    /** Sign-out or an account change: nothing runs on and nothing is kept. */
    clear(){for(const id of [...openings.keys()])close(id);pictures.close();pictures=broker.session();},
  };
}
