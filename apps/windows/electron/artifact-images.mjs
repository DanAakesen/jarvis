// How a generated document gets a remote picture without the document, or the app's sign-in, ever touching the network (artifact-view.mjs wires it in).
// The document's own request for an `https:` image is answered here, in the main process, by a fetch that carries nothing of the app: no cookie, no
// authorization, no referrer, no origin, no account storage, no proxy settings, no session. It reaches only public addresses (every address a name
// resolves to is checked, and the connection is made to the address that was checked), follows at most three redirects and checks each one again, and
// returns only picture bytes: a known type, the right first bytes, a size limit. Nothing else the server says is passed on.
import https from "node:https";
import dns from "node:dns";
import {BlockList,isIP} from "node:net";

export const imageLimits={url:2048,bytes:8*1024*1024,redirects:3,milliseconds:15000,concurrent:4,total:48*1024*1024,addresses:3};

const blocked4=new BlockList(),blocked6=new BlockList();
for(const [address,prefix] of [["0.0.0.0",8],["10.0.0.0",8],["100.64.0.0",10],["127.0.0.0",8],["169.254.0.0",16],["172.16.0.0",12],["192.0.0.0",24],["192.0.2.0",24],
  ["192.88.99.0",24],["192.168.0.0",16],["198.18.0.0",15],["198.51.100.0",24],["203.0.113.0",24],["224.0.0.0",4],["240.0.0.0",4]])blocked4.addSubnet(address,prefix,"ipv4");
// Only 2000::/3 is global unicast; inside it these are protocol, documentation and tunnel ranges.
for(const [address,prefix] of [["2001::",23],["2001:db8::",32],["2002::",16],["3ffe::",16]])blocked6.addSubnet(address,prefix,"ipv6");

/** The 16 bytes of an IPv6 address, or null. Addresses come from the resolver, so they are already in a normal written form. */
function bytes6(address){
  let text=address.split("%")[0];
  const tail=/(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if(tail){const [a,b,c,d]=tail[1].split(".").map(Number);text=text.slice(0,-tail[1].length)+((a<<8|b).toString(16))+":"+((c<<8|d).toString(16));}
  const halves=text.split("::");
  if(halves.length>2)return null;
  const head=halves[0]?halves[0].split(":"):[],rest=halves.length===2&&halves[1]?halves[1].split(":"):[];
  if(halves.length===1&&head.length!==8)return null;
  const groups=halves.length===2?[...head,...Array(8-head.length-rest.length).fill("0"),...rest]:head;
  if(groups.length!==8||groups.some(group=>!/^[0-9a-f]{1,4}$/i.test(group)))return null;
  return groups.flatMap(group=>{const value=parseInt(group,16);return [value>>8,value&255];});
}

/** Whether a resolved address is one on the public internet. Addresses that embed an IPv4 address (mapped, NAT64) are judged by the one they embed. */
export function publicAddress(address){
  const kind=isIP(address);
  if(kind===4)return !blocked4.check(address,"ipv4");
  if(kind!==6)return false;
  const b=bytes6(address);
  if(!b)return false;
  const v4=at=>b.slice(at,at+4).join(".");
  if(b.slice(0,10).every(x=>x===0)&&b[10]===255&&b[11]===255)return publicAddress(v4(12));
  if(b.slice(0,2).join()==="0,100"&&b[2]===255&&b[3]===155&&b.slice(4,12).every(x=>x===0))return publicAddress(v4(12));
  if((b[0]&0xe0)!==0x20)return false;
  return !blocked6.check(address,"ipv6");
}

/** The url a request may fetch, or null: https, a public-looking name (never an address, never a single label), the default port, no credentials. */
export function safeImageUrl(raw,longest=imageLimits.url){
  if(typeof raw!=="string"||raw.length>longest)return null;
  let url;
  try{url=new URL(raw);}catch{return null;}
  const host=url.hostname;
  if(url.protocol!=="https:"||url.username||url.password||url.port||!host||host.length>253)return null;
  if(isIP(host.replace(/^\[|\]$/g,""))||/^[0-9.]+$/.test(host)||!host.includes("."))return null;
  if(/(^|\.)(localhost|local|internal|lan|home|corp|intranet|localdomain)\.?$/i.test(host)||/\.home\.arpa\.?$/i.test(host))return null;
  url.hash="";
  return url;
}

const types=new Map([["image/png","image/png"],["image/jpeg","image/jpeg"],["image/jpg","image/jpeg"],["image/webp","image/webp"],["image/gif","image/gif"],["image/avif","image/avif"]]);
const starts=(buffer,text,at=0)=>buffer.length>=at+text.length&&text.split("").every((c,i)=>buffer[at+i]===c.charCodeAt(0));
/** What the first bytes say the picture is. A document that merely claims to be one is not served. */
export function sniffImage(buffer){
  if(buffer.length>=8&&buffer[0]===0x89&&starts(buffer,"PNG",1)&&buffer[4]===13&&buffer[5]===10&&buffer[6]===26&&buffer[7]===10)return "image/png";
  if(buffer.length>=3&&buffer[0]===0xff&&buffer[1]===0xd8&&buffer[2]===0xff)return "image/jpeg";
  if(starts(buffer,"GIF87a")||starts(buffer,"GIF89a"))return "image/gif";
  if(starts(buffer,"RIFF")&&starts(buffer,"WEBP",8))return "image/webp";
  if(starts(buffer,"ftyp",4)&&(starts(buffer,"avif",8)||starts(buffer,"avis",8)))return "image/avif";
  return null;
}

export class ImageRefused extends Error{constructor(reason){super("The image could not be displayed.");this.reason=reason;}}

/** `resolve(host)` returns [{address,family}] (the system resolver by default). `route` exists for local checks only: it receives the address that passed the
 *  public test and may return another address, a port and a certificate authority, so a synthetic server on this PC can stand in for a public one while the policy,
 *  the pinned connection, the name check and the limits are the code that ships. */
export function createImageBroker({resolve=host=>dns.promises.lookup(host,{all:true,verbatim:true}),route=null,limits={}}={}){
  const cap={...imageLimits,...limits};

  async function connect(url,pinned,signal){
    const target=route?route(pinned,url):{address:pinned.address,family:pinned.family};
    return new Promise((done,fail)=>{
      const request=https.request({
        protocol:"https:",host:url.hostname,servername:url.hostname,port:target.port??443,path:url.pathname+url.search,method:"GET",agent:false,signal,
        minVersion:"TLSv1.2",rejectUnauthorized:true,ca:target.ca,
        lookup:(_name,options,callback)=>options&&options.all?callback(null,[{address:target.address,family:target.family}]):callback(null,target.address,target.family),
        headers:{Accept:"image/avif,image/webp,image/png,image/jpeg,image/gif","Accept-Encoding":"identity",Connection:"close","Accept-Language":"en"},
      },done);
      request.on("error",fail);
      request.end();
    });
  }

  /** One request to one url: resolved, judged, then connected to the address that was judged. */
  async function hop(url,signal){
    let found;
    try{found=await resolve(url.hostname);}catch{throw new ImageRefused("dns");}
    const list=(Array.isArray(found)?found:[found]).filter(Boolean);
    if(!list.length)throw new ImageRefused("dns");
    if(!list.every(entry=>publicAddress(entry.address)))throw new ImageRefused("address");
    let last=null;
    for(const entry of list.slice(0,cap.addresses)){
      try{return await connect(url,entry,signal);}catch(error){last=error;if(signal.aborted)break;}
    }
    throw new ImageRefused(signal.aborted?"timeout":"connect:"+(last?.code||"error"));
  }

  /** The picture at `raw`, or ImageRefused. */
  async function fetchImage(raw,outer){
    let url=safeImageUrl(raw,cap.url);
    if(!url)throw new ImageRefused("url");
    const control=new AbortController();
    const timer=setTimeout(()=>control.abort(),cap.milliseconds);
    const stop=()=>control.abort();
    outer?.addEventListener("abort",stop,{once:true});
    if(outer?.aborted)stop();
    try{
      for(let hops=0;;hops++){
        const response=await hop(url,control.signal);
        const status=response.statusCode||0;
        if([301,302,303,307,308].includes(status)){
          response.resume();
          const location=response.headers.location;
          if(hops>=cap.redirects||typeof location!=="string")throw new ImageRefused("redirect");
          let next;
          try{next=safeImageUrl(new URL(location,url).href,cap.url);}catch{next=null;}
          if(!next)throw new ImageRefused("redirect-target");
          url=next;continue;
        }
        if(status!==200){response.resume();throw new ImageRefused("status");}
        const declared=types.get(String(response.headers["content-type"]||"").split(";")[0].trim().toLowerCase());
        const encoding=String(response.headers["content-encoding"]||"identity").toLowerCase();
        const length=Number(response.headers["content-length"]);
        if(!declared||encoding!=="identity"||length>cap.bytes){response.resume();throw new ImageRefused(!declared?"type":encoding!=="identity"?"encoding":"size");}
        const chunks=[];let size=0;
        try{
          for await(const part of response){
            size+=part.byteLength;
            if(size>cap.bytes){response.destroy();throw new ImageRefused("size");}
            chunks.push(part);
          }
        }catch(error){if(error instanceof ImageRefused)throw error;throw new ImageRefused(control.signal.aborted?"timeout":"read");}
        const body=Buffer.concat(chunks,size),type=sniffImage(body);
        if(!type)throw new ImageRefused("content");
        return {bytes:body,type};
      }
    }finally{clearTimeout(timer);outer?.removeEventListener("abort",stop);}
  }

  /** What one open document is given: every valid picture it asks for, however many and for however long it stays open, with backpressure instead of
   *  refusal. Asks wait their turn in a first-in-first-out queue and at most `concurrent` fetches run at once; a cache keeps the pictures already given
   *  (at most `total` bytes, the least recently used dropped first, so a dropped picture costs one more fetch and never a refusal); identical asks share
   *  one fetch. An ask that is cancelled by the document (its image element went away, it navigated) leaves the queue or stops its fetch when nobody
   *  else waits for the same picture, and `close` cancels every queued and running fetch at once and delivers nothing late. What is refused is only
   *  what is not a valid public picture: the address, redirect, type, size and time rules above are unchanged. */
  function session(){
    const cache=new Map(),running=new Map(),waiting=new Set();
    const stats={served:0,refused:0,cached:0,bytes:0,fetches:0,evicted:0,queued:0,peakQueued:0,peakActive:0,cancelled:0,reasons:{}};
    let active=0,closed=false;
    const next=()=>{
      while(active<cap.concurrent&&waiting.size){
        const entry=waiting.values().next().value;waiting.delete(entry);active++;stats.peakActive=Math.max(stats.peakActive,active);entry.go();
      }
      stats.queued=waiting.size;
    };
    const refuse=reason=>{stats.refused++;stats.reasons[reason]=(stats.reasons[reason]||0)+1;return new ImageRefused(reason);};
    const keep=(key,result)=>{
      cache.set(key,result);stats.bytes+=result.bytes.byteLength;
      for(const [old,value] of cache){if(stats.bytes<=cap.total||old===key)break;cache.delete(old);stats.bytes-=value.bytes.byteLength;stats.evicted++;}
    };
    function start(key){
      const job={key,users:0,control:new AbortController(),entry:null,done:false,why:null};
      job.cancel=why=>{
        if(job.done)return;
        job.why=why;job.done=true;
        if(running.get(key)===job)running.delete(key);
        job.control.abort();
        if(job.entry&&waiting.delete(job.entry)){job.entry.stop(new ImageRefused(why));stats.queued=waiting.size;}
      };
      job.promise=(async()=>{
        await new Promise((go,stop)=>{job.entry={go,stop};waiting.add(job.entry);stats.peakQueued=Math.max(stats.peakQueued,waiting.size);next();});
        job.entry=null;
        try{
          if(job.done)throw new ImageRefused(job.why||"closed");
          stats.fetches++;
          const result=await fetchImage(key,job.control.signal);
          if(job.done)throw new ImageRefused(job.why||"closed");
          keep(key,result);return result;
        }finally{job.done=true;if(running.get(key)===job)running.delete(key);active--;next();}
      })();
      job.promise.catch(()=>{});
      running.set(key,job);
      return job;
    }
    /** The picture at `raw`; `signal` is the document's own cancellation of this one ask. */
    function get(raw,signal){
      if(closed)return Promise.reject(refuse("closed"));
      const url=safeImageUrl(raw,cap.url);
      if(!url)return Promise.reject(refuse("url"));
      if(signal?.aborted){stats.cancelled++;return Promise.reject(refuse("cancelled"));}
      const key=url.href;
      if(cache.has(key)){const result=cache.get(key);cache.delete(key);cache.set(key,result);stats.cached++;stats.served++;return Promise.resolve(result);}
      const job=running.get(key)||start(key);
      job.users++;
      return new Promise((resolve,reject)=>{
        let settled=false;
        const onAbort=()=>{
          if(settled)return;settled=true;stats.cancelled++;
          if(--job.users===0)job.cancel("cancelled");
          reject(refuse("cancelled"));
        };
        signal?.addEventListener("abort",onAbort,{once:true});
        job.promise.then(result=>{
          if(settled)return;settled=true;signal?.removeEventListener("abort",onAbort);stats.served++;resolve(result);
        },error=>{
          if(settled)return;settled=true;signal?.removeEventListener("abort",onAbort);
          reject(refuse(job.why||(error instanceof ImageRefused?error.reason:"error")));
        });
      });
    }
    return {get,stats:()=>({...stats,queued:waiting.size,reasons:{...stats.reasons}}),close(){
      closed=true;
      for(const job of [...running.values()])job.cancel("closed");
      cache.clear();stats.bytes=0;
    }};
  }

  return {fetchImage,session};
}
