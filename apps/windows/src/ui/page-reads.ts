import {callEnds} from "./call-end.ts";
import {HealthStore} from "../health/health-store.ts";
// Only successful reports can satisfy an immediate return. Keep stale display copies separate.
const reusable=new Set(["factoryProjects","factoryBoard","factoryOverview","factoryTasks","factoryReleases","factoryTask","sleepTarget"]);
const reports=new Set(["calendar","usage","azureBill","status","factoryProjects","factoryBoard","factoryOverview","factoryTasks","factoryReleases",
  "homeBrief","workoutLog","healthQuery","nutritionBudget","trainingTargets","healthProgress","sleepTarget","graph",
  "factoryTask","factoryTaskStatus","factoryCleanup"]);
// A call books its usage when it ends, so a Usage estimate read before the end is not an answer afterwards. Azure charges post on their own schedule and are not per call, so they stay cached.
const callBound=new Set(["usage"]);
/** True when a read of this operation must be repeated after a call ends. */
export const endsWithCall=(operation:string)=>callBound.has(operation);
// Shown on return whatever their age and kept when a later read fails.
const lasting=(operation:string)=>operation.startsWith("factory")||operation==="sleepTarget";
const operationOf=(key:string)=>key.slice(0,key.indexOf(":"));
// Per-task reads come by the dozen, so they have their own share and cannot push other pages' copies out.
const perTask=(key:string)=>key.startsWith("factoryTask:")||key.startsWith("factoryTaskStatus:");
const sleepKey="sleepTarget:{}";
type Entry={started:number;failed?:boolean;data?:unknown;at:number;flight?:Promise<unknown>;joinable?:boolean;calls:number};
export class PageReads {
  readonly health: HealthStore;
  factoryRevision=0;
  sessionRevision=0;
  sequence=0;
  private entries=new Map<string,Entry>();
  private held=new Map<string,unknown>();
  private owner:string|null;
  private now:()=>number;
  private calls:()=>number;
  constructor(owner:string|null,now=()=>performance.now(),calls=callEnds){
    this.owner=owner;
    this.health=new HealthStore(owner);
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
  pending(key:string){
    return this.current(key)?.flight;
  }
  isCurrent(key:string,data:unknown){
    const row=this.current(key);
    return !!row&&!row.flight&&Number.isFinite(row.at)&&row.data===data;
  }
  private statusListeners=new Set<(slot:string)=>void>();
  subscribeStatus=(listener:(slot:string)=>void)=>{
    this.statusListeners.add(listener);
    return ()=>{this.statusListeners.delete(listener);};
  };
  private notifyStatus(key:string){
    if(key.startsWith("factoryTaskStatus:"))for(const listener of this.statusListeners)listener(key);
  }
  endSession(){
    this.sessionRevision++;
    this.goalSaved=undefined;
    this.invalidateFactory();
    this.health.discard();
  }
  invalidateFactory(){
    this.factoryRevision++;
    for(const [key,row] of this.entries)if(key.startsWith("factory")){
      // Detach old flights: they cannot settle this revision, even if the page is closed.
      this.entries.set(key,{started:row.started,data:row.data,at:-Infinity,calls:row.calls});
      this.notifyStatus(key);
    }
  }
  goalSaved?: (sleepHours?:number|null)=>void;
  sleepRevision=0;
  private sleepListeners=new Set<()=>void>();
  subscribeSleep=(listener:()=>void)=>{
    this.sleepListeners.add(listener);
    return ()=>{this.sleepListeners.delete(listener);};
  };
  // Detach the old flight immediately. Keep the last confirmed value for a remount or
  // a failed recheck, even when the server echo arrives after the save.
  invalidateSleep(hours?:number|null){
    this.sleepRevision++;
    const data=hours===undefined?this.entries.get(sleepKey)?.data:{targets:{sleepHours:hours}};
    if(data===undefined)this.entries.delete(sleepKey);
    else this.entries.set(sleepKey,{started:this.sequence,data,at:-Infinity,calls:this.calls()});
    for(const listener of this.sleepListeners)listener();
  }
  // Missing or superseded checks are pending, not failures. Only a settled failure is null.
  settledStatus<T>(key:string,valid:(v:T)=>boolean,since:number){
    const row=this.current(key);
    if(!row||row.flight||row.started<=since)return;
    return row.failed?null:this.peek(key,valid,30000);
  }
  // A selected task and its Floor row may share a status check started on this visit only.
  statusSince<T>(key:string,valid:(v:T)=>boolean,since:number){
    return this.settledStatus(key,valid,since)??undefined;
  }
  recent<T>(key:string,valid:(v:T)=>boolean){
    const row=this.current(key);
    if(!row||row.flight||!reusable.has(operationOf(key))||this.now()<row.at)return;
    const value=this.peek(key,valid,30000);
    if(!(value as {stale?:boolean}|undefined)?.stale)return value;
  }
  read<T>(key:string,load:()=>Promise<T>,valid:(v:T)=>boolean,force=false,after?:number):Promise<T>{
    if(!key)return load();
    const previous=this.current(key);
    // Hooks that refresh in the same turn share one forced read. A later forced read may follow another change, so it starts again.
    if(previous?.flight&&(after===undefined||previous.started>after)&&(!force||previous.joinable))return previous.flight as Promise<T>;
    const row:Entry={started:++this.sequence,data:previous?.data,at:previous?.at??0,calls:this.calls(),joinable:force};
    if(force)queueMicrotask(()=>{row.joinable=false;});
    this.entries.delete(key);
    const share=[...this.entries.keys()].filter(other=>perTask(other)===perTask(key));
    if(share.length>=48)this.entries.delete(share[0]);
    this.entries.set(key,row);
    const forget=()=>{row.failed=true;row.at=-Infinity;if(!lasting(operationOf(key)))row.data=undefined;};
    const flight=load().then(value=>{
      if(valid(value)){row.data=value;row.at=this.now();}
      else forget();
      return value;
    }).catch(error=>{forget();throw error;}).finally(()=>{
      row.flight=undefined;
      if(this.entries.get(key)===row){
        this.notifyStatus(key);
        if(key===sleepKey)for(const listener of this.sleepListeners)listener();
      }
    });
    row.flight=flight;
    this.notifyStatus(key);
    return flight;
  }
}
