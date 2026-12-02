import { randomUUID } from "node:crypto";

// Advance a sequence only after the backend acknowledges its oldest batch.
export function preferenceOutbox({read, store, send}) {
  let tail=Promise.resolve();
  function serialized(action) {
    const next=tail.then(action);
    tail=next.catch(()=>{});
    return next;
  }
  async function flush(state) {
    let latest;
    while(state.pending.length) {
      const first=state.pending[0];
      latest=await send({clientId:state.clientId,sequence:first.sequence,operations:first.operations});
      if(latest.conflict) throw new Error("Notes sync needs sequence " + latest.conflict.expectedSequence + ". Earlier changes are retained.");
      if (!Number.isSafeInteger(latest.appliedSequence) || latest.appliedSequence < first.sequence) {
        throw new Error("The server did not acknowledge this Notes change. It will be retried.");
      }
      state={...state,next:Math.max(state.next,latest.appliedSequence+1),pending:state.pending.filter(batch=>batch.sequence>latest.appliedSequence)};
      await store(state);
    }
    return latest;
  }
  return {
    add(operations) {
      if(!Array.isArray(operations)||operations.length<1||operations.length>500) return Promise.reject(new Error("Invalid preference batch."));
      return serialized(async()=>{
        const state=(await read())??{clientId:randomUUID(),next:1,pending:[]};
        const updated={clientId:state.clientId,next:state.next+1,pending:[...state.pending,{sequence:state.next,operations}]};
        await store(updated);
        return flush(updated);
      });
    },
    retry(){return serialized(async()=>{const state=await read();return state && flush(state);});}
  };
}
