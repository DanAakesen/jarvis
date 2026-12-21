import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import {
  chatTransition,
  sampleConversation,
  initialChat,
  isBusy,
  sampleTranscript,
} from "../../shared/chat.mjs";
import type { JarvisOrbState } from "../orb/orb-state";

import { localDate, type Task } from "../library/useLibrary";

import { mergeActivity, type ToolCall } from "./ToolActivity";
import { mailToolFinished, mailTurnSubmitted } from "../mail/useMailBackground";
import { getMailSelection } from "../mail/assist";
import { followUpRef, followUpSelection, forgetFollowUp } from "../home/briefing-store.mjs";
import { briefingStreamRefusal, isBriefingChatRefusal } from "../../shared/home-briefing-wire.mjs";
import {
  completeInsightTurn,
  emptyInsightsStore,
  recordPublicUpdate,
  recordToolInsight,
  startInsightTurn,
  voiceWorkInsights,
  type InsightsStore,
} from "./chat-insights";
import { devicePreferences } from "../ui/device-preferences";
import { callEnded } from "../ui/call-end";
import { useDesktopVoice, type LateReceipt, type ReplyUnavailable } from "./useDesktopVoice";
import { useLiveTrialVoice } from "./useLiveTrialVoice";
import { maxText, refusals, rejectionText, unconfirmedNotice } from "../../shared/voice-text-wire.mjs";
import { useAttachments } from "./useAttachments";
import { useSharedDraft } from "./useSharedDraft";
type OwnerMessage={id:string;role:string;text:string;at:string;blocks?:unknown[];toolCalls?:unknown[]};
/** Enter and Send never change a running reply. Nothing is posted and the whole draft stays, so the owner chooses: steer that
 *  reply by name, or send again once it has finished. Naming a device would claim more than the transport knows. */
export const busyNotice="A reply is still running. Your text is still here and was not sent. Choose Steer this reply to add it to that reply, or send it again when the reply has finished.";
export const startingNotice="A reply is still starting. Your text is still here and was not sent. Send it again when the reply has finished.";
export const staleReply="That reply changed or finished. Your text is still here and was not sent.";
function message(row:OwnerMessage,historical=false){
  return {...row,role:row.role==="dan"?"user":"assistant",historical};
}
import {dictatedText,type Insertion} from "./dictated-text";
export function usePreviewChat(tasks: Task[],owner:string|null) {
  const api=window.jarvisWindow;
  const [error,setError]=useState(""), [historyError,setHistoryError]=useState("");
  const [recovery,setRecovery]=useState("");
  const reconnect=useRef<()=>void>(()=>{});
  const [next,setNext]=useState<string|null>(null);
  const [cursorBusy,setCursorBusy]=useState(false);
  const activeOwner=useRef(owner);activeOwner.current=owner;
  const turn=useRef<string|null>(null);
  // The reply running now, as the composer shows it: its id, and whether this app started it (`own`) or only follows it.
  // Plain Send never steers either kind; only the explicit action below does, and only for this exact id.
  const runningRef=useRef<{id:string;own:boolean}|null>(null);
  const [running,setRunning]=useState<{id:string;own:boolean}|null>(null);
  const markActive=(id:string|null,own?:boolean)=>{
    const next=id===null?null:{id,own:own??(runningRef.current?.id===id?runningRef.current.own:true)};
    const was=runningRef.current;
    if(was?.id===next?.id&&was?.own===next?.own)return;
    runningRef.current=next;setRunning(next);
  };
  const sending=useRef(false),pending=useRef<string|null>(null),acceptedTurn=useRef<{id:string;text:string}|null>(null);
  const [activity,setActivity]=useState<string>("");
  const [tools,setTools]=useState<ToolCall[]>([]);
  const [insights,setInsights]=useState<InsightsStore>(emptyInsightsStore);
  const [insightPulse,setInsightPulse]=useState(0);
  const agenda = useRef(tasks);
  useEffect(() => {
    agenda.current = tasks;
  }, [tasks]);
  const [state, reduce] = useReducer(chatTransition, api?initialChat:sampleConversation);
  const renderDraft=useCallback((draft:string)=>reduce({type:"native-patch",patch:{draft}}),[]);
  const attachments=useAttachments(owner);
  const attachmentBatch=useRef<string[]>([]);
  const shared=useSharedDraft(owner,renderDraft);
  const sharedRef=useRef(shared);sharedRef.current=shared;
  const loaded=useRef(false), reading=useRef(false), again=useRef(false);
  const checkpoint=useRef<string|null>(null);
  const conversation=useRef(state);
  conversation.current=state;
  async function history(before?:string){
    if(!api||!owner)return;
    const generation=owner;
    if(reading.current){again.current ||= !before;return;}
    reading.current=true;
    if(before)setCursorBusy(true);
    try{
      const sync=!before&&loaded.current;
      const previous=checkpoint.current;
      const rows:OwnerMessage[]=[];
      let cursor=before, newest:string|null=null;
      // SSE may already have supplied the newest row. Only a complete
      // persisted page proves we have all intervening messages.
      for(;;){
        const data=await api.workspace<{messages:OwnerMessage[];nextCursor:string|null}>("history",{limit:50,before:cursor});
        if(activeOwner.current!==generation)return;
        newest ??= data.messages.at(-1)?.id ?? null;
        rows.push(...data.messages);
        if(!sync || !data.nextCursor){
          setNext(data.nextCursor);
          break;
        }
        if(previous && BigInt(data.nextCursor)<=BigInt(previous))break;
        if(cursor && BigInt(data.nextCursor)>=BigInt(cursor))throw Error("Chat history did not advance. Try reconnecting.");
        cursor=data.nextCursor;
      }
      if(!before)checkpoint.current=newest;
      setHistoryError("");
      reduce({type:"native-history",sync,checkpoint:previous,messages:rows.map(m=>message(m,true))});
      loaded.current=true;
    }catch(e){if(activeOwner.current===generation)setHistoryError(e instanceof Error?e.message:"Could not load history.");}
    finally{if(activeOwner.current===generation){reading.current=false;setCursorBusy(false);
      if(again.current){again.current=false;void history();}}}
  }
  useEffect(()=>{
    if(!api)return;
    again.current=loaded.current=reading.current=false;turn.current=null;markActive(null);checkpoint.current=null;
    reduce({type:"native-reset",owner});forgetFollowUp();acceptedTurn.current=null;uncertain.current=null;voiceSending.current=false;setTools([]);setInsights(emptyInsightsStore());setActivity("");setError("");setHistoryError("");setNext(null);pending.current=null;setRecovery("");
    if(!owner)return;
    let active=true;
    let lost=false, retryTimer=0, attempts=0, recovering=false;
    const recover=()=>{
      clearTimeout(retryTimer);
      if(!active||sending.current||recovering)return;
      recovering=true;
      const checking=lost;
      void api.resumeChat().then(found=>{
        if(active&&!found&&checking){
          lost=false;attempts=0;
          setRecovery("");
          if(conversation.current.messages.some((m:{id:string})=>m.id==="streaming")){
            reduce({type:"native-clear-partial"});
            setError("Live reply ended. Check the saved conversation before retrying.");
          }
          void history();
          sharedRef.current.refresh();
        }
      }).catch(()=>{
        if(active){
          lost=true;
          setRecovery("Could not reconnect. Check Chat before sending again.");
        }
      }).finally(()=>{recovering=false;});
    };
    reconnect.current=recover;
    const unsub=api.onChatEvent(({name,data,turnId,own})=>{
      if(!active)return;
      if(turnId){turn.current=turnId;markActive(turnId,own);}
      if(["done","error","superseded","disconnected"].includes(name)){turn.current=null;markActive(null);}
      if(name==="disconnected"){
        lost=true;pending.current=null;setActivity("");
        setInsights(prev=>completeInsightTurn(prev,{error:"The reply was interrupted. Reconnect to check its status."}));
        reduce({type:"native-patch",patch:{phase:"idle"}});
        setRecovery("The reply was interrupted. Reconnect to check its status.");
        if(attempts++===0)retryTimer=window.setTimeout(recover,900);
        return;
      }
      if(lost){lost=false;setRecovery("");clearTimeout(retryTimer);}
      if(["done","error","superseded"].includes(name))attempts=0;
      if(name==="user"||name==="continued"||name==="interrupted"||name==="done"){
        if(typeof data?.id!=="string"||typeof data.text!=="string")return;
        reduce({type:"native-message",message:message(data as OwnerMessage),continuing:name==="interrupted"||name==="continued"});
        if(name==="continued"||name==="interrupted"||name==="done")void history();
        if(name==="user"){
          acceptedTurn.current={id:data.id as string,text:data.text as string};
          setInsights(prev=>startInsightTurn(prev,data.id as string));
          setError("");if(pending.current!==null && pending.current.trim()===data.text.trim()){sharedRef.current.accepted(pending.current);attachments.clear(attachmentBatch.current);attachmentBatch.current=[];pending.current=null;}
        }
        if(name==="done"){
          setInsights(prev=>completeInsightTurn(prev,{replyId:data.id as string}));
          setActivity("");
        }
        if(name==="interrupted"){
          setInsights(prev=>completeInsightTurn(prev,{replyId:data.id as string,stopped:true}));
          setActivity("");
        }
      }else if(name==="delta" && typeof data?.text==="string"){reduce({type:"native-delta",text:data.text,at:new Date().toISOString()});}
      else if(name==="tool_activity" && data){
        setTools(prev=>mergeActivity(prev,data));
        mailToolFinished(data);
        setInsights(prev=>recordToolInsight(prev,data));
        setInsightPulse(n=>n+1);
        reduce({type:"native-patch",patch:{phase:"working"}});
      }
      else if(["commentary","acknowledgment","progress"].includes(name) && typeof data?.text==="string"){
        reduce({type:"native-progress",text:data.text});
        setInsights(prev=>recordPublicUpdate(prev,name as "commentary"|"acknowledgment"|"progress",data.text as string));
        setInsightPulse(n=>n+1);
        setActivity(data.text);
      }
      else if(["error","superseded"].includes(name)){
        // A Home message that went stale or unavailable after the turn began: this turn alone is refused. The owner's words
        // go back into an empty message box, nothing is sent again and the next turn is an ordinary one.
        const refusal=name==="error"?briefingStreamRefusal(data):null;
        const errText=refusal??(typeof data?.error==="string"?data.error:"The turn ended. Check conversation history.");
        if(refusal){
          const sent=acceptedTurn.current;
          if(sent&&turnId&&sent.id===turnId)sharedRef.current.restore(sent.text);
          pending.current=null;
        }
        setInsights(prev=>completeInsightTurn(prev,{error:errText}));
        setError(errText);
        reduce({type:"native-patch",patch:{phase:"idle"}});
      }
    });
    void history();
    recover();
    let timer=0, attach=false, failures=0, poll=0;
    const sync=()=>{
      if(timer)return;
      timer=window.setTimeout(()=>{
        timer=0;
        if(!active)return;
        if(sending.current){sync();return;}
        if(lost || attach && !conversation.current.voice && !isBusy(conversation.current.phase))recover();
        attach=false;
        void history();
        sharedRef.current.refresh();
      },180);
    };
    const off=api.onWorkspaceEvent(event=>{
      if(event.type==="conversation"||event.type==="ready"||event.type==="now"){
        attach ||= !!event.started || event.type==="ready";
        sync();
      }
    });
    // Steering, notifications and short completed turns may have no start
    // event. Probe one persisted row, then merge only when it is unknown.
    const probe=async()=>{
      try{
        if(!reading.current&&!sending.current){
          if(lost)recover();
          const data=await api.workspace<{messages:OwnerMessage[]}>("history",{limit:1});
          if(!active)return;
          const newest=data.messages[0];
          if(!loaded.current||failures||newest&&checkpoint.current!==newest.id){
            attach ||= newest?.role==="dan";
            sync();
          }
          failures=0;
        }
      }catch{failures=Math.min(3,failures+1);if(active&&failures===1)sync();}
      finally{
        if(active)poll=window.setTimeout(probe,document.hidden?30000:Math.min(30000,(isBusy(conversation.current.phase)?2000:6000)*2**failures));
      }
    };
    const visible=()=>{if(!document.hidden){attach=true;sync();}};
    window.addEventListener("focus",sync);window.addEventListener("online",visible);
    document.addEventListener("visibilitychange",visible);
    poll=window.setTimeout(probe,2000);
    return ()=>{
      active=false;clearTimeout(retryTimer);reconnect.current=()=>{};
      unsub();off();clearTimeout(timer);clearTimeout(poll);
      window.removeEventListener("focus",sync);window.removeEventListener("online",visible);
      document.removeEventListener("visibilitychange",visible);
    };
  },[api,owner]);
  const selection=useRef<Insertion|undefined>(undefined);
  const dictationResult=useRef<ReturnType<typeof dictatedText>|undefined>(undefined);
  const dictation=useRef<string|null>(null), finishingDictation=useRef(false);
  // Send pressed during dictation: the final transcript is submitted once, by the composer that asked, if this dictation and owner are still current.
  const submitDictation=useRef<{id:string;owner:typeof owner;run:(text:string)=>void}|null>(null);
  const draftNow=useRef(state.draft);draftNow.current=state.draft;
  useEffect(()=>{
    if(!api||!owner)return;
    const stop=api.onMediaStop(()=>{
      if(!dictation.current)return;
      dictation.current=null;finishingDictation.current=false;submitDictation.current=null;
      reduce({type:"cancel-capture"});
    });
    const off=api.onDictationEvent(({id,type,text})=>{
      if(id!==dictation.current)return;
      if(type==="partial")reduce({type:"transcript",text});
      if(type==="final"||type==="error"){
        const submit=submitDictation.current;
        dictation.current=null;finishingDictation.current=false;submitDictation.current=null;
        reduce({type:"cancel-capture"});
        if(type==="final"){
          const result=dictatedText(draftNow.current,text,selection.current);
          dictationResult.current=result;
          if(result.text.length<=20000){
            sharedRef.current.edit(result.text);
            if(submit&&submit.id===id&&submit.owner===activeOwner.current){
              if(text.trim())submit.run(result.text);
              else setError("No speech was heard, so nothing was sent.");
            }
          }
          else setError("Dictation exceeds the message limit. Shorten your draft and try again.");
        }
        else setError(text||"Windows could not finish dictation.");
      }
    });
    return ()=>{stop();off();if(dictation.current)void api.stopDictation(dictation.current,false).catch(()=>{});dictation.current=null;finishingDictation.current=false;submitDictation.current=null;};
  },[api,owner]);
  const voiceSending=useRef(false),uncertain=useRef<{id:string;text:string;at:number;lost?:boolean}|null>(null);
  const voiceCallbacks={
    patch:(patch:Record<string,unknown>)=>reduce({type:"native-patch",patch}),
    status:setActivity, error:setError, ended:()=>{callEnded();void history();},
    late:(receipt:LateReceipt)=>lateVoiceText(receipt),
    unavailable:(notice:ReplyUnavailable)=>reduce({type:"native-unavailable",...notice}),
    began:()=>reduce({type:"native-unavailable-clear"}),
    // The Live lookup located the answer's id: the notice clears only when that exact row shows in the original conversation, so History is read for it.
    answered:(found:{messageId:string;answerMessageId:string;sessionId:string})=>{reduce({type:"native-answer",...found});void history();}
  };
  const realtimeVoice=useDesktopVoice(owner,voiceCallbacks);
  // Only a Live press can be in doubt about a reply (shared/chat.mjs): its notices are marked, the Realtime ones above are not.
  const liveCallbacks={...voiceCallbacks,unavailable:(notice:ReplyUnavailable)=>reduce({type:"native-unavailable",...notice,live:true})};
  // The shipped Realtime controls. Where the Live trial is present (window.jarvisLive) Live is a separate, explicit start beside them (`liveEntry`, `startLive`).
  const voice=useLiveTrialVoice(owner,liveCallbacks,realtimeVoice);
  /** A typed message the server took: the draft goes (only if it is still that text) and the shared history shows the row once. */
  function voiceTextTaken(text:string){
    uncertain.current=null;
    reduce({type:"native-patch",patch:{voiceSend:null}});setError("");
    if(conversation.current.draft===text)shared.edit("");
    void history();window.setTimeout(()=>{if(conversation.current.voice)void history();},1500);
  }
  function lateVoiceText(receipt:LateReceipt){
    const held=uncertain.current;
    if(!held||held.id!==receipt.clientMessageId)return;
    if(receipt.status==="accepted")voiceTextTaken(held.text);
    else{uncertain.current=null;reduce({type:"native-patch",patch:{voiceSend:null}});setError(rejectionText(receipt.reason));}
  }
  // Typing in a live call is a message to that call, over its own session. It is never a Chat turn and never a steer, and
  // nothing falls back to Chat: a call that cannot take it leaves the draft where it is and says why.
  const sendVoice=async(text:string)=>{
    if(!api||!owner||voiceSending.current)return;
    const generation=owner,held=uncertain.current;
    if(!text.trim()||text.length>maxText){setError(refusals.invalid);return;}
    if(attachments.items.length){setError(refusals.attachments);return;}
    if(followUpRef(owner)){setError(refusals.followup);return;}
    // The same text again after an unconfirmed send reuses its id on the same connection, so the server can answer with the
    // original receipt. After the connection was lost the outcome is unknown: that id is never used again.
    const id=held&&!held.lost&&held.text===text?held.id:crypto.randomUUID();
    voiceSending.current=true;setError("");
    reduce({type:"native-patch",patch:{voiceSend:"sending"}});
    try{
      mailTurnSubmitted("voice");
      const result=await voice.sendText(id,text);
      if(activeOwner.current!==generation)return;
      if(result.stale){reduce({type:"native-patch",patch:{voiceSend:null}});setError(result.status==="unconfirmed"?unconfirmedNotice:result.message??refusals.changed);return;}
      if(result.status==="accepted")voiceTextTaken(text);
      else if(result.status==="rejected"){uncertain.current=null;reduce({type:"native-patch",patch:{voiceSend:null}});setError(rejectionText(result.reason));}
      else if(result.status==="unconfirmed"){uncertain.current={id,text,at:Date.now()};reduce({type:"native-patch",patch:{voiceSend:"unconfirmed"}});setError(unconfirmedNotice);void history();}
      else{
        // Nothing was sent. If the held message was sent on a connection that is gone, its outcome stays unknown: History may
        // still show it, and only Dan's next press sends the text again, under a new id.
        if(held&&result.message===refusals.unknown)uncertain.current={...held,lost:true};
        reduce({type:"native-patch",patch:{voiceSend:uncertain.current?"unconfirmed":null}});setError(result.message??refusals.connecting);
      }
    }finally{voiceSending.current=false;}
  };
  useEffect(()=>{
    const held=uncertain.current;
    if(!held)return;
    // History is the proof of an unconfirmed message: the same text from Dan, saved after it was sent.
    if(state.messages.some((m:{role:string;text:string;at?:string})=>m.role==="user"&&m.text?.trim()===held.text.trim()&&Date.parse(m.at??"")>=held.at-5000))voiceTextTaken(held.text);
  },[state.messages]);
  useEffect(()=>{if(!state.voice){uncertain.current=null;}},[state.voice]);
  const sendLive=async(text:string,steer=false,visual?:{source:"screen"|"camera";frame:string},mailSelection?:{accountId:string;threadId:string;messageId:string;revision:string},explicitTarget?:string)=>{
    if(!api||!owner||sending.current)return;
    const generation=owner;
    if(recovery){reconnect.current();return;}
    sending.current=true;setError("");let selected=0;
    try{
      const saved=await shared.flush(text);
      if(activeOwner.current!==generation)return;
      // Read after the draft was saved, so a reply that changed meanwhile is the one compared with the choice.
      const expectedTurn=turn.current;
      const revision=saved?.text===text?saved.revision:undefined;
      if(steer&&visual)throw Error("Wait for this reply to finish or stop sharing before steering.");
      // Only the explicit action steers, and only the exact reply Dan chose, if it is still the one running.
      if(steer&&explicitTarget!==expectedTurn)throw new Error(staleReply);
      if(steer&&attachments.items.length)throw new Error("Send attachments after the active reply finishes.");
      if(steer){
        const row=await api.steerChat(text,revision,expectedTurn,explicitTarget);
        if(activeOwner.current!==generation)return;
        setInsights(prev=>startInsightTurn(prev,row.id));
        reduce({type:"native-steer",message:{...row,role:"user"}});
        shared.accepted(text);
      }else{
        const batch=await attachments.prepare();
        if(activeOwner.current!==generation)return;
        attachmentBatch.current=batch.map(item=>item.key);
        pending.current=text;reduce({type:"native-patch",patch:{phase:"thinking"}});
        // A Home follow-up rides on this one turn, without any Mail selection; the Home message is dropped once the turn is accepted.
        const brief=followUpRef(owner);selected=followUpSelection();
        mailTurnSubmitted("chat");await api.sendChat(text,revision,batch.map(item=>item.id),visual,brief?undefined:mailSelection,brief??undefined);
        if(brief)forgetFollowUp(selected);
      }
    }catch(e){if(activeOwner.current===generation){const reason=e instanceof Error?e.message:"Could not send this message.";setError(reason);if(isBriefingChatRefusal(reason))forgetFollowUp(selected);if(!steer)reduce({type:"native-patch",patch:{phase:"idle"}});pending.current=null;}}
    finally{sending.current=false;}
  };
  const dispatch=(event:{type:string;text?:string;[key:string]:unknown})=>{
    if(event.type==="capture"&&event.input==="dictation"&&!dictation.current){
      selection.current=event.selection as Insertion|undefined;
      dictationResult.current=dictatedText(state.draft,"",selection.current);
    }
    if(!api&&event.type==="finish-dictation"){
      const result=dictatedText(state.draft,state.transcript,selection.current);
      dictationResult.current=result;
      reduce({type:"cancel-capture"});reduce({type:"draft",text:result.text.slice(0,4000)});
      if(typeof event.submit==="function"&&state.transcript.trim())(event.submit as (text:string)=>void)(result.text.slice(0,4000));
      return;
    }
    if(!api){
      if(event.type==="send"&&!isBusy(state.phase)&&String(event.text??state.draft).trim()){
        reduce({...event,attachments:attachments.items.map(i=>({id:i.key,name:i.file.name,size:i.file.size}))});attachments.clear(attachments.items.map(i=>i.key));
      } else reduce(event);
      return;
    }
    if(event.type==="draft"){shared.edit(String(event.text??""));return;}
    if(event.type==="send"){
      if(state.voice){void sendVoice(String(event.text??state.draft));return;}
      // Enter and Send never steer, even a reply this app started: while one is running nothing is posted and the draft stays as it is.
      if(isBusy(state.phase)){setError(runningRef.current?busyNotice:startingNotice);return;}
      void sendLive(String(event.text??state.draft),false,event.visual as Parameters<typeof sendLive>[2],(event.mailSelection??getMailSelection()??undefined) as Parameters<typeof sendLive>[3]);return;
    }
    // Stop belongs to a typed Chat turn. Voice has its own End control and is never stopped from here.
    if(event.type==="stop"){if(isBusy(state.phase))void api.stopChat().catch(e=>setError(e.message));return;}
    if(event.type==="retry"){void api.resumeChat().then(found=>{if(!found)void history();}).catch(e=>setError(e.message));return;}
    if(event.type==="voice"){if(event.active)void voice.start(event.homeBriefingRef as {id:string;revision:string}|undefined);else voice.stop();return;}
    // The explicit Live press: one deliberate start, never a wake, a briefing or the ordinary Voice press.
    if(event.type==="live"){if(event.active&&!state.voice)void voice.startLive();return;}
    if(event.type==="capture"&&event.input==="voice")return;
    if(event.type==="mute"&&state.voice){voice.mute(!state.muted);return;}
    if(event.type==="capture"&&event.input==="dictation"){
      if(dictation.current||!owner||state.voice)return;
      const id=crypto.randomUUID();dictation.current=id;finishingDictation.current=false;
      setError("");reduce(event);
      void api.startDictation(id,devicePreferences().language).catch(e=>{if(dictation.current===id){dictation.current=null;reduce({type:"cancel-capture"});setError(e.message);}});return;
    }
    if(dictation.current&&(event.type==="finish-dictation"||event.type==="cancel-capture")){
      const accept=event.type==="finish-dictation",id=dictation.current;
      // The latest press decides: Send asks for a submit, Stop and Cancel never do.
      submitDictation.current=accept&&typeof event.submit==="function"?{id,owner:activeOwner.current,run:event.submit as (text:string)=>void}:null;
      if(accept&&finishingDictation.current)return;
      finishingDictation.current=accept;
      if(!accept){dictation.current=null;reduce(event);}
      void api.stopDictation(id,accept).catch(e=>{if(dictation.current===id)submitDictation.current=null;setError(e.message);finishingDictation.current=false;});return;
    }
    reduce(event);
  };
  // The one way to steer a running reply, this app's own or one it follows. It names the reply the composer shows when it is
  // pressed and is refused if another one is running by then. Voice and ordinary Send never reach it.
  const steerReply=(target:string)=>{
    if(!api||!owner)return;
    void sendLive(conversation.current.draft,true,undefined,undefined,target);
  };
  useEffect(() => {
    if (api || state.phase !== "thinking") return;
    const request = state.request;
    const timer = window.setTimeout(
      () => dispatch({ type: "working", request }),
      1600,
    );
    return () => clearTimeout(timer);
  }, [state.phase, state.request]);
  useEffect(() => {
    if (api || state.phase !== "working") return;
    const request = state.request;
    const timer = window.setTimeout(
      () =>
        dispatch({
          type: "reply",
          request,
          agenda: agenda.current
            .filter((task) => !task.done && task.due === localDate())
            .map((task) => task.title + (task.time ? " at " + task.time : "")),
        }),
      2000,
    );
    return () => clearTimeout(timer);
  }, [state.phase, state.request]);
  useEffect(() => {
    if (api || state.phase !== "speaking") return;
    const request = state.request;
    const timer = window.setTimeout(
      () => dispatch({ type: "settle", request }),
      4200,
    );
    return () => clearTimeout(timer);
  }, [state.phase, state.request]);
  useEffect(() => {
    if (api || state.input === "typing") return;
    let count = 0;
    const words = sampleTranscript.split(" ");
    const timer = window.setInterval(() => {
      count += 1;
      const text = words.slice(0, count).join(" ");
      dispatch({ type: "transcript", text });
      if (count >= words.length) {
        clearInterval(timer);
        dispatch(
          state.input === "dictation"
            ? { type: "finish-dictation" }
            : { type: "send", text },
        );
      }
    }, 270);
    return () => clearInterval(timer);
  }, [state.input]);
  // A typed Chat turn and a Voice call are separate. Only `phase` (the typed turn) may be steered or stopped.
  const turnBusy = isBusy(state.phase);
  // The refusal to send during a reply describes that reply only; once it has finished the words can simply be sent.
  useEffect(()=>{if(!turnBusy)setError(current=>current===busyNotice||current===startingNotice?"":current);},[turnBusy]);
  const voicePhase = api ? state.voicePhase : state.phase;
  const voiceBusy = state.voice && isBusy(voicePhase);
  const busy = turnBusy || voiceBusy;
  const orbState: JarvisOrbState =
    state.messages.at(-1)?.id==="streaming" && !state.voice ? "speaking" : state.voice && voicePhase==="speaking" ? "speaking" : state.voice && voicePhase==="thinking" ? "thinking" : state.input !== "typing" && !state.muted
      ? "listening"
      : state.phase === "working"
        ? "tool"
        : state.phase === "thinking"
          ? "thinking"
          : state.phase === "speaking"
            ? "speaking"
            : "idle";
  const status =
    api && state.voice
      ? state.muted ? "Microphone muted" : voicePhase === "speaking" ? "Speaking" : voicePhase === "thinking" ? "Thinking" : "Listening"
      : state.input !== "typing"
      ? "Listening"
      : state.phase === "thinking"
        ? "Thinking"
        : state.phase === "working"
          ? "Working on your reply"
          : state.phase === "speaking"
            ? "Speaking"
            : state.phase === "stopped"
              ? "Reply stopped"
              : state.voice && state.muted
                ? "Voice paused"
                : "Ready when you are";
  const reason=(error || shared.error || historyError).replace(/^Error invoking remote method '[^']+': (?:Error: )?/,"");
  const offline=/could not reach the server/i.test(reason);
  const retrySync=recovery?reconnect.current:offline?()=>{
    if(error)setError("");
    shared.refresh();void history();
  }:undefined;
  const statusError=offline
    ? error?"Connection lost. Check Chat before sending again."
      : shared.error?"Draft sync paused. Your text stays here.":"Chat could not refresh. Retrying automatically."
    : reason;
  // When the current call started, for the timer of the bar a minimised call shows in the composer's place.
  const [voiceSince,setVoiceSince]=useState<number|null>(null);
  useEffect(()=>{setVoiceSince(state.voice?Date.now():null);},[state.voice]);
  // "Wake up Jarvis" heard by the PC host starts a voice session here.
  const wake=useRef(()=>{});
  wake.current=()=>{if(owner&&!state.voice)void voice.start();};
  useEffect(()=>window.jarvisWindow?.onPcWake?.(()=>wake.current()),[]);
  const voiceWork=useMemo(()=>state.voice?voiceWorkInsights(state.voiceWork):{items:[],active:false},[state.voice,state.voiceWork]);
  return { state, dispatch, voiceSince, dictationText:dictatedText(state.draft,state.transcript,selection.current).text,dictationResult, attachments, busy, turnBusy, foreignTurn:turnBusy&&running&&!running.own?running.id:null, runningTurn:turnBusy?running:null, steerReply, voiceWork, retrySync, levels:voice.levels, sharedTab:voice.sharedTab, stopSharing:voice.stopSharing, liveControls:state.liveCall?voice.controls:null, liveEntry:voice.liveEntry, orbState, status:activity || status, error:recovery||statusError, conflict:shared.conflict, chooseDraft:shared.choose, tools, insights, insightPulse, live:!!api, more:next&&!cursorBusy?()=>void history(next):null };
}
export type PreviewChat = ReturnType<typeof usePreviewChat>;
