import {callEnds} from "./call-end.ts";
// Short-lived presentation copies only. Never satisfy a fresh read from a snapshot.
const reports=new Set(["calendar","usage","azureBill","status","factoryProjects","factoryBoard","factoryOverview","factoryTasks","factoryReleases",
  "homeBrief","workoutLog","healthQuery","nutritionBudget","trainingTargets","healthProgress","sleepTarget","graph",
  "factoryTask","factoryTaskStatus","factoryCleanup"]);
// A call books its usage when it ends, so a Usage estimate read before the end is not an answer afterwards. Azure charges post on their own schedule and are not per call, so they stay cached.
const callBound=new Set(["usage"]);
/** True when a read of this operation must be repeated after a call ends. */
export const endsWithCall=(operation:string)=>callBound.has(operation);
// Shown on return whatever their age and kept when a later read fails. Every visit still reads them again.
const lasting=(operation:string)=>operation.startsWith("factory")||operation==="sleepTarget";
const operationOf=(key:string)=>key.slice(0,key.indexOf(":"));
// Per-task reads come by the dozen, so they have their own share and cannot push other pages' copies out.
const perTask=(key:string)=>key.startsWith("factoryTask:")||key.startsWith("factoryTaskStatus:");
type Entry={data?:unknown;at:number;flight?:Promise<unknown>;joinable?:boolean;calls:number};
export class PageReads {
  private entries=new Map<string,Entry>();
  private held=new Map<string,unknown>();
  private owner:string|null;
  private now:()=>number;
  private calls:()=>number;
  constructor(owner:string|null,now=()=>performance.now(),calls=callEnds){
    this.owner=owner;
    this.now=now;
    this.calls=calls;
  }
  key(account:string|null,operation:string,params:string){
    return account&&account===this.owner&&reports.has(operation)?operation+":"+params:"";
  }
  // A row started before the latest call ended is neither shown nor joined, whatever it later receives.
  private current(key:string){
    const row=this.entries.get(key);
    return row&&(!endsWithCall(operationOf(key))||row.calls===this.calls())?row:undefined;
  }
  /** Session memory for a view that builds its own snapshot. It is never written to disk and goes with the account. */
  hold<T>(account:string|null,key:string,make:()=>T):T{
    if(!account||account!==this.owner)return make();
    if(!this.held.has(key))this.held.set(key,make());
    return this.held.get(key) as T;
  }
  peek<T>(key:string,valid:(v:T)=>boolean,maxAge=lasting(operationOf(key))?Infinity:60000){
    const row=this.current(key);
    if(!row||row.data===undefined||this.now()-row.at>maxAge)return;
    const value=row.data as T;
    return valid(value)?value:undefined;
  }
  read<T>(key:string,load:()=>Promise<T>,valid:(v:T)=>boolean,force=false):Promise<T>{
    if(!key)return load();
    const previous=this.current(key);
    // Hooks that refresh in the same turn share one forced read. A later forced read may follow another change, so it starts again.
    if(previous?.flight&&(!force||previous.joinable))return previous.flight as Promise<T>;
    const row:Entry={data:previous?.data,at:previous?.at??0,calls:this.calls(),joinable:force};
    if(force)queueMicrotask(()=>{row.joinable=false;});
    this.entries.delete(key);
    const share=[...this.entries.keys()].filter(other=>perTask(other)===perTask(key));
    if(share.length>=48)this.entries.delete(share[0]);
    this.entries.set(key,row);
    const forget=()=>{if(!lasting(operationOf(key)))row.data=undefined;};
    const flight=load().then(value=>{
      if(valid(value)){row.data=value;row.at=this.now();}
      else forget();
      return value;
    }).catch(error=>{forget();throw error;}).finally(()=>{row.flight=undefined;});
    row.flight=flight;
    return flight;
  }
}
