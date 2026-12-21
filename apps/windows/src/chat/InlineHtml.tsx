import { useEffect, useRef, useState } from "react";
import type { ChatBlock } from "@jarvis/contracts";
import { ArrowsOutSimple } from "@phosphor-icons/react";
import { IconButton } from "../design/Buttons";
import { HostedAsset } from "./GeneratedResult";

type Html=Extract<ChatBlock,{type:"view"|"voice-window"}>;
/** A model-written interactive answer, drawn in the thread as soon as it arrives. Its document is prepared when it nears the screen and stays
 *  prepared; the page that draws it is allocated only while the answer is on or near the screen (see ArtifactViewport), with no limit on how
 *  many answers a thread may hold. The pop-out button sits above the document, not over it, because the document is a native view that draws
 *  over the page. */
export function InlineHtml({block,artifactId,owner,onExpand}:{block:Html;artifactId:string;owner:string|null;onExpand:()=>void}){
  const box=useRef<HTMLDivElement>(null);
  const [near,setNear]=useState(false);
  useEffect(()=>{
    const element=box.current;
    if(!element||typeof IntersectionObserver==="undefined"){setNear(true);return;}
    const watch=new IntersectionObserver(([entry])=>{if(entry.isIntersecting){setNear(true);watch.disconnect();}},{rootMargin:"360px 0px"});
    watch.observe(element);
    return ()=>watch.disconnect();
  },[block.id]);
  return <div className="inline-html" ref={box}>
    <IconButton className="inline-popout" label={"Open "+block.title+" in panel"} onClick={onExpand}><ArrowsOutSimple size={17}/></IconButton>
    <div className="inline-html-frame">{near&&<HostedAsset id={"inline_"+block.id} source={artifactId} kind="html" title={block.title} version={block.artifactVersion} owner={owner} fallback={block.summary}/>}</div>
  </div>;
}
