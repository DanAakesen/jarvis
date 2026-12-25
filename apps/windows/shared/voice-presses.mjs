// The typed Voice messages whose outcome is not known, one entry per press. A press is one Send in a call; identical words typed again are another press with another id.
// Each entry is bound to what it was sent under: the signed-in owner, the conversation the call had confirmed, its own client message id and the box's typing count when it was made (its
// composer claim, never its words alone). Nothing here is settled by words or by time: an entry goes only when the server's receipt for that id says it took or refused it, or when
// the owner's own History holds the message under that id (matchVoicePress: kind `voice`, the same conversation, its own source, or the exact root when known). Storage only, never
// proof that anything was dispatched, answered or spoken. Nothing here sends anything again.
import { matchVoicePress, sameSubmissionId } from "./submission-history.mjs";
import { voiceExpectation } from "./submission-lookup.mjs";

/** @typedef {{id:string,text:string,owner:string,sessionId?:string,root?:string,edits:number,box:number,chat:number,live?:boolean,lost?:boolean,dispatch?:"undispatched"}} VoicePress */

/** @param {() => string} [mint] */
export function voiceKeeper(mint=()=>crypto.randomUUID()){
  /** @type {VoicePress[]} */
  let list=[];
  return {
    get all(){return list;},
    get count(){return list.length;},
    /**
     * The id for this Send. An untouched retry (the same owner, the box not typed into since, the same words) keeps the press's id, so the server can answer with the original receipt and never
     * acts twice. A Realtime press also needs the same conversation on a connection that still holds it. A `live` press keeps its id across calls: main repeats it exactly as it was first sent.
     * Anything else, also identical words typed again, is a new press with a new id.
     * @param {{owner:string,text:string,edits:number,session?:string}} now
     */
    claim(now){
      const same=list.find(p=>p.owner===now.owner&&p.edits===now.edits&&p.text===now.text&&(p.live||(!p.lost&&p.sessionId===now.session)));
      return same?{id:same.id,retry:true}:{id:mint(),retry:false};
    },
    /** Newest last, every distinct press kept: none is forgotten for a count, only by its own outcome or by `clear`. A press that is kept again (same id, either case) is replaced in place, not doubled. @param {VoicePress} press */
    keep(press){
      const at=list.findIndex(old=>sameSubmissionId(old.id,press.id));
      list=at<0?[...list,press]:list.map((old,i)=>i===at?press:old);
    },
    /** @param {string} id @param {string} owner */
    find(id,owner){return list.find(p=>p.owner===owner&&sameSubmissionId(p.id,id));},
    /** @param {string} id */
    drop(id){list=list.filter(p=>!sameSubmissionId(p.id,id));},
    /** The connection that carried these presses is gone (the call ended or reconnected): they stay findable in History and a Realtime id is never sent again. @param {string} [id] */
    lose(id){list=list.map(p=>id===undefined||sameSubmissionId(p.id,id)?{...p,lost:true}:p);},
    /**
     * Whether the box still belongs to this press when its message is found stored: it holds what the press left (`box` counts every change of the box, also by another device's draft), Dan
     * typed nothing since (`edits`) and no Chat Send was made since (`chat`). So words typed again, another device's newer draft and a Chat message made after the call all stay, and the words
     * never decide: identical words typed again are never cleared by an earlier press's receipt.
     * @param {VoicePress} press @param {{edits:number,box:number,chat:number}} now
     */
    owns(press,now){return press.edits===now.edits&&press.box===now.box&&press.chat===now.chat;},
    clear(){list=[];},
    /**
     * The presses of `owner` whose stored message `rows` (the owner's own History) holds. Absent ids, unknown kinds, other owners, other conversations and other roots prove nothing.
     * A press is marked `dispatch:"undispatched"` only when every row that holds it says its first writer never handed it to the model; otherwise the outcome is unknown, never "sent".
     * @param {unknown[]} rows @param {string} owner
     */
    proven(rows,owner){
      /** @type {VoicePress[]} */
      const found=[];
      for(const p of list){
        if(p.owner!==owner||p.sessionId===undefined)continue;
        const hits=rows.map(row=>matchVoicePress(row,{id:p.id,sessionId:p.sessionId,...(p.root!==undefined?{root:p.root}:{})})).filter(Boolean);
        if(hits.length)found.push(hits.every(hit=>hit?.dispatch==="undispatched")?{...p,dispatch:"undispatched"}:p);
      }
      return found;
    },
    /**
     * What to ask the lookup (shared/submission-lookup.mjs) for each press of `owner` whose conversation is known, oldest first: its id and what it expects (the ORIGINAL Voice
     * conversation, never the Chat that took over after the call). A press without a confirmed conversation is not asked about: nothing could hold the answer against anything.
     * @param {string} owner
     */
    askable(owner){
      return list.flatMap(p=>{const expect=p.owner===owner?voiceExpectation(p):null;return expect?[{id:p.id,expect}]:[];});
    },
    /**
     * Whether one lookup answer settles the press `id` of `owner`: a stored answer that names exactly this press (its id in either case, the Voice kind and channel, its original conversation,
     * and its own source or the exact root it joined), checked again here whatever the transport already checked. Returns the press, marked `dispatch:"undispatched"` only on the answer's
     * explicit mark, else null. Every other answer (unknown, stale, another account's press, another conversation) settles nothing and never clears, resends or redirects anything.
     * @param {unknown} result @param {string} id @param {string} owner
     */
    proved(result,id,owner){
      const p=list.find(old=>old.owner===owner&&sameSubmissionId(old.id,id));
      const expect=p?voiceExpectation(p):null;
      if(!p||!expect||!result||typeof result!=="object"||result.state!=="stored")return null;
      if(!sameSubmissionId(result.submissionId,p.id)||result.kind!=="voice"||result.channel!=="voice"||result.sessionId!==p.sessionId)return null;
      if(expect.sourceTurnId!==undefined?result.sourceTurnId!==expect.sourceTurnId:result.sourceTurnId!==result.messageId)return null;
      return result.dispatch==="undispatched"?/** @type {VoicePress} */({...p,dispatch:"undispatched"}):p;
    }
  };
}
