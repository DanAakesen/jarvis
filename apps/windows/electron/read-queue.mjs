import {setTimeout as sleep} from "node:timers/promises";

// Release slots at response headers so a live event stream never holds one.
export function readQueue({limit=4,now=Date.now,wait=sleep}={}) {
  let active=0,until=0;
  const queued=[];
  // `alone` keeps a read out of the shared cooldown: it neither waits for the other reads' 429 hold nor starts one, and a 429 is
  // answered to the caller as it came, not retried. Mail uses it: its page holds the account for the Retry-After itself and
  // refreshes once, so a limited read must not cost a second request or stall unrelated reads.
  return async function read(fetchRead,signal,{alone=false}={}) {
    signal?.throwIfAborted();
    if(active<limit) active++;
    else await new Promise(resolve=>queued.push(resolve));
    try {
      for(let attempt=0;;attempt++){
        while(!alone&&until>now()){
          const delay=until-now();
          if(delay>15000) throw Error("Jarvis is limiting requests. Try again in "+Math.ceil(delay/1000)+" seconds.");
          await wait(delay,undefined,{signal});
        }
        signal?.throwIfAborted();
        const response=await fetchRead();
        if(response.status!==429||alone)return response;
        const after=response.headers.get("retry-after")??"1";
        const delay=/^\d+$/.test(after)?Number(after)*1000:Date.parse(after)-now();
        until=Math.max(until,now()+Math.max(1000,Number.isFinite(delay)?delay:1000));
        if(attempt)return response;
        await response.body?.cancel();
      }
    } finally {
      if(queued.length)queued.shift()();
      else active--;
    }
  };
}
