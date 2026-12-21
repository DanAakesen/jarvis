import {Fragment,useState} from "react";
import {externalWebUrl} from "../../shared/markdown-links.mjs";

const pattern=/https?:\/\/[^\s<>"'`]+/gi;
const trailing=/[.,;:!?)\]}]+$/;

function short(url:string){
  try{
    const parsed=new URL(url);
    const rest=(parsed.pathname==="/"?"":parsed.pathname)+parsed.search;
    const text=parsed.hostname+rest;
    return text.length>48?text.slice(0,47)+"…":text;
  }catch{return url.length>48?url.slice(0,47)+"…":url;}
}

/** Plain text with its web links made safe to open: only http and https, through the app's own opener, shortened on screen. */
export function LinkedText({text}:{text:string}){
  const [error,setError]=useState("");
  const parts:(string|{url:string;shown:string})[]=[];
  let last=0;
  for(const match of text.matchAll(pattern)){
    const start=match.index??0;
    const raw=match[0].replace(trailing,"");
    const url=externalWebUrl(raw);
    if(!url||!window.jarvisWindow)continue;
    if(start>last)parts.push(text.slice(last,start));
    parts.push({url,shown:short(url)});
    last=start+raw.length;
  }
  if(last<text.length)parts.push(text.slice(last));
  return <>{parts.map((part,i)=>typeof part==="string"?<Fragment key={i}>{part}</Fragment>:
    <a key={i} className="pa-link" href={part.url} title={part.url} onClick={e=>{
      e.preventDefault();
      setError("");
      void window.jarvisWindow?.openWebLink(part.url).catch(()=>setError("Could not open this link in your browser."));
    }}>{part.shown}</a>)}
    {error&&<span className="pa-linkerror" role="alert"> {error}</span>}</>;
}
