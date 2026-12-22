// Only committed deltas accumulate. The relay owns history and final text.
export function inputCaptions(){
  let current:string|undefined, committed="";
  const retired=new Set<string>(), events=new Set<string>();
  function retire(){
    if(current){
      retired.add(current);
      if(retired.size>128)retired.delete(retired.values().next().value!);
    }
    current=undefined;
    committed="";
    events.clear();
  }
  function receive(event:Record<string,unknown>,speaking:boolean){
    const {type,itemId,eventId,delta,transcript}=event;
    const final=type==="jarvis.voice.input_transcript.completed";
    const provisional=type==="jarvis.voice.input_transcript.intermediate";
    const id=typeof itemId==="string"?itemId:"";
    const text=final||provisional?transcript:delta;
    if(typeof text!=="string"||retired.has(id)||(!id&&provisional))return;
    if(current!==undefined&&id&&current!==id){
      if(final)return;
      retire();
    }
    current??=id;
    // A new turn can start just before playback is cancelled. Keep its words off-screen until then.
    if(final){retire();return speaking?undefined:text;}
    if(typeof eventId==="string"&&eventId){
      const key=type+"/"+eventId;
      if(events.has(key))return;
      events.add(key);
      if(events.size>512)events.delete(events.values().next().value!);
    }
    if(provisional)return speaking?undefined:text;
    committed+=text;
    return speaking?undefined:committed;
  }
  return {receive,retire};
}
