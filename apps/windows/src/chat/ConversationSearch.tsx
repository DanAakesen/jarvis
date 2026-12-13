import { Loading } from "../design/Loading";
import { useEffect, useState } from "react";
import type { ConversationSearchHit, ConversationSearchPage } from "@jarvis/contracts";
import { ChatCircleText, Microphone, Phone } from "@phosphor-icons/react";
import "./desktop-overview.css";
import { MarkdownText } from "../ui/MarkdownText";
import type { PreviewChat } from "./usePreviewChat";

type Line = {id:string;role:string;text:string};
export function Context({hit}:{hit:ConversationSearchHit}) {
  const [lines,setLines]=useState<Line[]>();
  const [error,setError]=useState("");
  useEffect(()=>{
    const api=window.jarvisWindow;
    if(!api){setLines([{id:hit.messageId,role:hit.role,text:hit.snippet}]);return;}
    let active=true;
    async function load() {
      // Use ordinary owner history, which excludes runtime-test sessions.
      const before=String(BigInt(hit.messageId)+1n);
      const page=await api!.workspace<{messages:Line[]}>("history",{before,limit:3});
      if(!active)return;
      if(!page.messages.some(m=>m.id===hit.messageId))throw Error("The original message is unavailable.");
      setLines(page.messages);
    }
    void load().catch(e=>{if(active)setError(e.message);});
    return ()=>{active=false;};
  },[hit]);
  if(error)return <p role="alert">{error}</p>;
  return <div className="search-context">
    {lines?lines.map(line=><article key={line.id} data-hit={line.id===hit.messageId}>
      <small>{line.role==="dan"?"You":"Jarvis"}</small><MarkdownText source={line.text}/>
    </article>):<Loading shape="text" rows={3} bare/>}
  </div>;
}
export const sources={chat:"Chat",voice:"Voice",phone:"Phone"};
export const sourceIcons={chat:ChatCircleText,voice:Microphone,phone:Phone};
/** Searches the whole conversation for the query, after a short pause in typing. */
export function useConversationHits(query:string,chat:PreviewChat,account:string|null,source:string,range:string) {
  const [report,setReport]=useState<ConversationSearchPage>();
  const [error,setError]=useState("");
  const [retry,setRetry]=useState(0);
  const preview=window.jarvisWindow?null:chat.state.messages;
  useEffect(()=>{
    setReport(undefined);setError("");
    const q=query.trim();
    if(!q)return;
    let active=true;
    async function load(){
      const api=window.jarvisWindow;
      if(!api){
        const lines:Line[]=preview??[];
        const matches=lines.filter(m=>m.text.toLowerCase().includes(q.toLowerCase()));
        const results:ConversationSearchHit[]=matches.map(m=>({
          role:m.role==="user"?"dan":"jarvis",snippet:m.text,messageId:m.id,sessionId:"preview",at:"",source:"chat"
        }));
        setReport({hasMore:false,results:source&&source!=="chat"?[]:results.reverse()});
        return;
      }
      if(!account)throw Error("Sign in to search the conversation.");
      const from=range?new Date(Date.now()-Number(range)*86400000).toISOString().slice(0,10):undefined;
      const data=await api.workspace<ConversationSearchPage>("conversationSearch",{q,source:source||undefined,from,limit:50});
      if(!active)return;
      if(!Array.isArray(data.results))throw Error("Conversation search unavailable.");
      setReport(data);
    }
    const timer=setTimeout(()=>void load().catch(e=>{if(active)setError(e.message);}),320);
    return ()=>{active=false;clearTimeout(timer);};
  },[query,source,range,account,retry,preview]);
  return {report,error,retry:()=>setRetry(n=>n+1)};
}
