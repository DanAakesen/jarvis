import { validAttachmentId } from "../shared/attachments.mjs";
export async function* readEvents(body, maxLength=2_000_000) {
  if(!body) throw new Error("The chat stream did not open.");
  const decoder=new TextDecoder();
  let buffer="";
  for await (const chunk of body) {
    buffer+=decoder.decode(chunk,{stream:true});
    let boundary;
    while ((boundary=buffer.match(/\r?\n\r?\n/))) {
      if(boundary.index>maxLength)throw new Error("The event exceeded the supported size.");
      const entry=buffer.slice(0,boundary.index);
      buffer=buffer.slice(boundary.index+boundary[0].length);
      let name="message";const lines=[];
      for(const line of entry.split(/\r?\n/)){
        if(line.startsWith("event:")) name=line.slice(6).trim();
        else if(line.startsWith("data:")) lines.push(line.slice(5).replace(/^ /,""));
      }
      if(lines.length)yield {name,data:JSON.parse(lines.join("\n"))};
    }
    if(buffer.length>maxLength) throw new Error("A chat event exceeded the supported size.");
  }
}
export function createChatTransport(request, emit, origins){
  let sessionId=null, active=null, detached=null, generation=0, opening=false;
  const valid=id=>typeof id==="string"&&/^[1-9]\d{0,18}$/.test(id);
  const base=()=>"/conversation/sessions/"+sessionId;
  async function pump(res,turn){
    let finished=false;
    try{
      for await(const event of readEvents(res.body)){
        if(active!==turn)break;
        if(event.name==="user" && !turn.messageId && valid(event.data?.id))turn.messageId=event.data.id;
        if(["done","error","superseded"].includes(event.name))finished=true;
        else if(["continued","user","delta","tool_activity"].includes(event.name))finished=false;
        emit({...event,turnId:turn.messageId});
      }
      if(active===turn&&!finished)emit({name:"disconnected",data:{error:"The connection ended before a final response. Reconnect to check the turn."}});
    }catch{if(active===turn&&!finished)emit({name:"disconnected",data:{error:"The response stream was interrupted."}});}
    finally{
      if(active===turn){
        detached=!finished&&turn.messageId?{sessionId,messageId:turn.messageId}:null;
        active=null;
      }
    }
  }
  async function submit(text, revision, attachmentIds, visual) {
    if(typeof text!=="string"||!text.trim()||text.length>20000)throw new Error("Enter a message of up to 20,000 characters.");
    if(attachmentIds!==undefined && (!Array.isArray(attachmentIds)||attachmentIds.length>5||!attachmentIds.every(validAttachmentId)||new Set(attachmentIds).size!==attachmentIds.length))throw new Error("Invalid attachments for this message.");
    if(active||opening)throw new Error("Jarvis is already responding.");
    const captured=origins?.captureOrigin();
    const start=generation;opening=true;
    try {
      if(!sessionId){
        const created=await (await request("POST","/conversation/sessions",{channel:"chat"})).json();
        if(start!==generation)return;
        if(!valid(created.id))throw new Error("The server returned an invalid session.");
        sessionId=created.id;
      }
      const windowsOrigin=await origins?.resolveOrigin(captured);
      if(start!==generation)return;
      let visualContext;
      if(visual!==undefined){
        if(!["camera","screen"].includes(visual?.source)||typeof visual.frame!=="string"||
          visual.frame.length>1400000||!/^\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(visual.frame)){
          throw Error("Invalid visual frame. Check the preview and try again.");
        }
        const turnId=crypto.randomUUID();
        const result=await (await request("POST","/screen/frames",{
          sessionId,frame:visual.frame,mode:"handle",turnId,
        })).json();
        if(start!==generation)return;
        if(result.turnId!==turnId||typeof result.frameId!=="string"||
          !/^[A-Za-z0-9_-]{1,128}$/.test(result.frameId)||!Number.isFinite(Date.parse(result.capturedAt))){
          throw Error("Jarvis could not confirm this frame.");
        }
        visualContext={source:visual.source,turnId,frameId:result.frameId,capturedAt:result.capturedAt};
      }
      origins?.confirmShare?.(captured);
      const payload={text,...(visualContext?{visualContext}:{}),engine:"pi",...(windowsOrigin?{windowsOrigin}:{}),...(captured?.share?{sharedScreenContext:captured.share}:{}),...(Number.isInteger(revision)?{draftRevision:revision}:{}),...(attachmentIds?.length?{attachmentIds}:{})};
      const response=await request("POST",base()+"/turns",payload,{Accept:"text/event-stream"},[],true);
      if(start!==generation){await response.body?.cancel();return;}
      detached=null;active={messageId:null};void pump(response,active);
    }finally{if(start===generation)opening=false;}
  }
  return {
    send:submit,
    async resume(){
      if(active||opening)return !!active;
      const start=generation;opening=true;
      try{
        let turn=detached;
        if(!turn){
          const {turns}=await(await request("GET","/conversation/turns/active")).json();
          turn=turns.find(t=>t.sessionId===sessionId)??(turns.length===1?turns[0]:null);
        }
        if(start!==generation||!turn||!valid(turn.sessionId)||!valid(turn.messageId))return false;
        const response=await request("GET","/conversation/sessions/"+turn.sessionId+"/turns/"+turn.messageId+"/events",undefined,{Accept:"text/event-stream"},[404],true);
        if(start!==generation){await response.body?.cancel();return false;}
        if(response.status===404){detached=null;await response.body?.cancel();return false;}
        sessionId=turn.sessionId; active={messageId:turn.messageId};void pump(response,active);return true;
      }finally{if(start===generation)opening=false;}
    },
    async stop(){
      if(!active?.messageId)throw new Error("Waiting for the server to acknowledge this turn.");
      await request("POST",base()+"/turns/"+active.messageId+"/cancel");
    },
    async steer(text,revision,expectedTurn){
      if(!valid(expectedTurn)||active?.messageId!==expectedTurn)
        throw new Error("That reply is no longer active. Your follow-up is still in the composer.");
      if(!active || typeof text!=="string" || !text.trim() || text.length>20000)throw new Error("Enter a follow-up to the active reply.");
      const result=await request("POST",base()+"/steer",{text,...(Number.isInteger(revision)?{draftRevision:revision}:{})},{"x-jarvis-turn-id":expectedTurn},[409]);
      if(result.status===409)throw new Error("That reply finished before the follow-up arrived. Your text is still here.");
      return result.json();
    },
    reset(){generation++;active=null;detached=null;sessionId=null;opening=false;},
  };
}
