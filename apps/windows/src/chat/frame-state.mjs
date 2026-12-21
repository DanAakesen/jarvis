// What the owner typed into a generated document's own form controls, kept in memory so an ordinary redraw does not lose it: a document whose
// view was released after it scrolled far away and is drawn again, or one that reloads after a refresh. Only what the document
// itself reported is kept (the prelude sends it from `input` and `change`), only controls the page can name again are restored, and
// nothing is written to disk. State held in the document's own scripts is not covered.
const limits={entries:200,controls:64,value:20000,total:100000,signature:8000};

/** Accepts the prelude's report only when it has the exact expected shape and size. */
export function validSnapshot(data){
  if(!data||typeof data!=="object"||data.type!=="jarvis-state")return null;
  if(typeof data.sig!=="string"||data.sig.length>limits.signature||!Array.isArray(data.values)||data.values.length>limits.controls)return null;
  let total=0;
  for(const value of data.values){
    if(typeof value!=="string"||value.length>limits.value)return null;
    total+=value.length;
  }
  return total>limits.total?null:{sig:data.sig,values:[...data.values]};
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
      kept.delete(key);
      // An empty signature means the document reported nothing it could safely keep.
      if(!snapshot.sig)return;
      kept.set(key,snapshot);
      while(kept.size>limits.entries)kept.delete(kept.keys().next().value);
    },
    recall:(who,key)=>who===owner?kept.get(key)??null:null,
    forget(){kept.clear();owner=null;},
    size:()=>kept.size,
  };
}

export const frameStates=createFrameStates();
export const stateKey=(...parts)=>parts.join("|");
