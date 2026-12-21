// What the owner typed into a generated document's own form controls, kept in memory so an ordinary redraw does not lose it: a document whose
// view was released after it scrolled far away and is drawn again, or one that reloads after a refresh. Only what the document
// itself reported is kept (the prelude sends it from `input` and `change`), only controls the page can name again are restored, and
// nothing is written to disk. State held in the document's own scripts is not covered.
const limits={entries:200,controls:64,value:20000,total:100000,signature:8000};

/** Accepts the prelude's report only when it has the exact expected shape and size. `edited` is optional: the positions of the controls the person
 *  changed in a document that was not given its saved values (see `remember`). */
export function validSnapshot(data){
  if(!data||typeof data!=="object"||data.type!=="jarvis-state")return null;
  if(typeof data.sig!=="string"||data.sig.length>limits.signature||!Array.isArray(data.values)||data.values.length>limits.controls)return null;
  let total=0;
  for(const value of data.values){
    if(typeof value!=="string"||value.length>limits.value)return null;
    total+=value.length;
  }
  if(total>limits.total)return null;
  if(data.edited===undefined)return {sig:data.sig,values:[...data.values]};
  const count=data.values.length;
  if(!Array.isArray(data.edited)||data.edited.length>count||data.edited.some(at=>!Number.isInteger(at)||at<0||at>=count))return null;
  return {sig:data.sig,values:[...data.values],edited:[...data.edited]};
}

// A document that was never given its saved values reports every control, the ones the person left alone at the document's own defaults. Only the
// controls they edited replace what was kept, so an earlier edit is not lost to a default. Nothing else is added to what a report already holds.
function combine(before,snapshot){
  const {sig,values,edited}=snapshot;
  if(!Array.isArray(edited)||!before||before.sig!==sig||before.values.length!==values.length)return {sig,values};
  const theirs=new Set(edited),merged=values.map((value,at)=>theirs.has(at)?value:before.values[at]);
  return merged.reduce((sum,value)=>sum+value.length,0)>limits.total?null:{sig,values:merged};
}

/** One store per signed-in account: a different account starts empty and never sees another's values. */
export function createFrameStates(){
  let owner=null;
  const kept=new Map();
  const switchTo=who=>{if(who!==owner){kept.clear();owner=who;}};
  return {
    keep:switchTo,
    remember(who,key,snapshot){
      switchTo(who);
      const before=kept.get(key);
      kept.delete(key);
      // An empty signature means the document reported nothing it could safely keep.
      if(!snapshot.sig)return;
      const next=combine(before,snapshot);
      if(!next)return;
      kept.set(key,next);
      while(kept.size>limits.entries)kept.delete(kept.keys().next().value);
    },
    recall:(who,key)=>who===owner?kept.get(key)??null:null,
    forget(){kept.clear();owner=null;},
    size:()=>kept.size,
  };
}

export const frameStates=createFrameStates();
export const stateKey=(...parts)=>parts.join("|");
