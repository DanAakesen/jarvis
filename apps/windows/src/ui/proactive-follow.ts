// Follows one check, started by Check now or already running, until it ends. Every read of the check list is evidence; the follower only decides
// when the next read is due. It never sends a request that changes anything: starting a check is the one POST, and it happens before this begins.
export type Run={id:string;status:string};
/** The run being followed. `id` is null when the server accepted the check without naming it. */
export type Follow={id:string|null;seen:boolean;absent:number};
export type Verdict="wait"|"finished"|"gone";

/** Reads of a list that shows no run, with none ever seen running, before the follower stops waiting for it. */
export const absentReadsBeforeGone=3;
export const pollMs=10000,pollMaxMs=60000;

/** What a read of the check list says about the followed run. A run seen running that is no longer running has finished. */
export function judge(follow:Follow,runs:readonly Run[]):{verdict:Verdict;follow:Follow}{
  const mine=follow.id?runs.find(run=>run.id===follow.id):undefined;
  const active=mine?mine.status==="running":runs.some(run=>run.status==="running");
  if(active)return {verdict:"wait",follow:{...follow,seen:true,absent:0}};
  if(mine||follow.seen)return {verdict:"finished",follow};
  const absent=follow.absent+1;
  return {verdict:absent>=absentReadsBeforeGone?"gone":"wait",follow:{...follow,absent}};
}

/** The wait before the next read: the base delay, doubled for each failed read in a row, up to the maximum. */
export const followDelay=(failures:number,base=pollMs,max=pollMaxMs)=>Math.min(max,base*2**Math.min(failures,10));

export type Settled={runs:readonly Run[]}|{failed:true};
export type Timers={set:(run:()=>void,ms:number)=>unknown;clear:(handle:unknown)=>void};
export type FollowerOptions={
  /** Starts one read of the check list. Its answer comes back through `settled`. */
  ask:()=>void;
  /** Called once when the run has ended, or when the list never showed it. */
  done:(verdict:"finished"|"gone")=>void;
  visible:()=>boolean;
  base?:number;max?:number;
  timers?:Timers;now?:()=>number;
};

export function createFollower(options:FollowerOptions){
  const base=options.base??pollMs,max=options.max??pollMaxMs;
  const timers=options.timers??{set:(run,ms)=>setTimeout(run,ms),clear:handle=>clearTimeout(handle as ReturnType<typeof setTimeout>)};
  const now=options.now??Date.now;
  let follow:Follow|null=null,timer:unknown=null,paused=false,since:number|null=null,failures=0;

  const cancel=()=>{if(timer!==null){timers.clear(timer);timer=null;}};
  // A read that has not answered for the longest wait is treated as lost, so one stuck read cannot end the following.
  const reading=()=>since!==null&&now()-since<max;
  const request=()=>{since=now();options.ask();};
  function schedule(){
    cancel();
    if(!follow)return;
    if(!options.visible()){paused=true;return;}
    timer=timers.set(tick,followDelay(failures,base,max));
  }
  function tick(){
    timer=null;
    if(!follow)return;
    if(!options.visible()){paused=true;return;}
    // A slow read is waited for, not repeated.
    if(!reading())request();
    schedule();
  }
  function stop(){cancel();follow=null;paused=false;since=null;failures=0;}

  return {
    /** Starts following. A second call while one run is followed changes nothing. No read is sent here. */
    begin(next:Follow){
      if(follow)return false;
      follow=next;failures=0;paused=false;
      schedule();
      return true;
    },
    following:()=>follow!==null,
    /** The answer to a read of the check list, from this follower or from any other read of the same list. */
    settled(result:Settled){
      since=null;
      if(!follow)return;
      if("failed" in result){failures+=1;schedule();return;}
      failures=0;
      const next=judge(follow,result.runs);
      follow=next.follow;
      if(next.verdict==="wait"){schedule();return;}
      stop();
      options.done(next.verdict);
    },
    /** The window is visible again: a paused follower reads once now instead of waiting out its delay. */
    show(){
      if(!follow||!paused)return;
      paused=false;
      if(!reading())request();
      schedule();
    },
    stop
  };
}
