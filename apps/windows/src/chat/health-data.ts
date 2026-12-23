export const metrics = {
  training: {label:"Training", unit:"sessions"},
  steps: {label:"Steps", unit:"steps"},
  sleep: {label:"Sleep", unit:"h"},
  nutrition: {label:"Nutrition", unit:"kcal"},
} as const;
export type Metric = keyof typeof metrics;
export type Capture = "meal" | "workout" | "lift";
export const sessions: Record<string,string> = {
  chest_triceps_core:"Chest, triceps and core", back_biceps_core:"Back, biceps and core",
  arms_shoulders:"Arms and shoulders", legs_core:"Legs and core", cardio:"Cardio", other:"Other",
};
export type Month = {month:string; days:number; total:number; activeKcal?:number|null; measuredWorkouts?:number};
export type HealthHistory = {months:Month[]};
export type Meal = {id:string; name:string; occurredAt:string; kcal:number|null; protein?:number|null; carbs?:number|null; fat?:number|null};
/** `muscleGroups` are the groups trained in the workout; a workout logged before they existed has none and only its `sessionType`. */
export type Workout = {id:string; startedAt:string; sessionType:string; muscleGroups?:string[]; title?:string; durationMinutes?:number; note?:string; vault?:string};
/** A max lift. `isBest` is the server's mark on the best entry of an exercise. */
export type Lift = {id:string; performedAt:string; exerciseName:string; weightKg:number; reps:number; sets:number; vault?:string; isBest?:boolean};
/** The muscle groups of a workout, in the server's order. Cardio is one of them. */
export const muscleGroups = ["Chest","Back","Shoulders","Biceps","Triceps","Forearms","Core","Glutes","Quads","Hamstrings","Calves","Cardio"];
/** What a logged workout is called: its muscle groups, or the name of an older entry. */
export const workoutName = (w:Workout) => w.muscleGroups?.length ? w.muscleGroups.join(", ") : w.title || sessions[w.sessionType] || w.sessionType;
/** A training session's name: its logged muscle groups or title, else what kind of workout Apple Health says it was. */
export const sessionName = (session:{kind:string;name:string;logId?:unknown}, log:Map<string,Workout>) => {
  const entry = log.get(String(session.logId ?? ""));
  return entry ? workoutName(entry) : session.kind === "run" ? "Run" : session.kind === "gym" ? "Gym" : session.name.replace(/^HKWorkoutActivityType/, "");
};
export type Exercise = {exerciseName:string; exerciseKey:string; weightKg:number; reps:number; sets:number; performedAt:string};
export type MealPage = {items:Meal[];next?:{occurredAt:string;id:string}|null};
export type QueryPage<T> = {items:T[];coverage:{hasMore:boolean;next?:unknown};status:string};
export type Budget={localDate:string;protein?:{state:"ready"|"partial"|"unknown";targetGrams:number|null;eatenKnownGrams?:number|null;remainingGrams:number|null;unknownProteinMeals:number};kcal:{restingKcal:number|null;activeKcal:number|null;deficitKcal:number|null;eatenKcal:number|null;allowanceKcal:number|null;remainingKcal:number|null}};
export const number=(v:number)=>v.toLocaleString(undefined,{maximumFractionDigits:1});
export function localDate(d:Date) {
  return [d.getFullYear(),String(d.getMonth()+1).padStart(2,"0"),String(d.getDate()).padStart(2,"0")].join("-");
}
export const localTime=(iso:string)=>new Date(iso).toLocaleString(undefined,{month:"short",day:"numeric",hour:"numeric",minute:"2-digit"});
export function monthName(month:string, short=false) {
  return new Date(month+"-01T12:00:00").toLocaleDateString(undefined,{month:short?"short":"long",...(short?{}:{year:"numeric"})});
}
export function monthReport(value:HealthHistory) {
  return Array.isArray(value?.months) && value.months.every(m=>/^\d{4}-(0[1-9]|1[012])$/.test(m.month)&&Number.isInteger(m.days)&&m.days>0&&Number.isFinite(m.total));
}
export const quantity=(metric:Metric,m:Month)=>metric==="training"?m.total:m.total/m.days;
export const listReport=(value:{items:unknown[]})=>Array.isArray(value?.items);
export const budgetReport=(v:Budget)=>!!v?.kcal&&typeof v.localDate==="string";
export const since=(days:number)=>{const d=new Date();d.setDate(d.getDate()-days);return d.toISOString();};
const today=new Date();
const fixtureMeals:Meal[]=[{id:"sample-meal",name:"Lunch",occurredAt:since(0),kcal:520,protein:29}];
const fixtureWorkouts:Workout[]=[{id:"sample-workout",sessionType:"legs_core",muscleGroups:["Quads","Glutes","Core"],startedAt:since(1),durationMinutes:50,vault:"synced"}];
const fixtureLifts:Lift[]=[{id:"sample-lift",exerciseName:"Front squat",performedAt:since(1),weightKg:50,reps:8,sets:3},
  {id:"sample-lift-2",exerciseName:"Bench press",performedAt:since(12),weightKg:42.5,reps:6,sets:3},{id:"sample-lift-3",exerciseName:"Deadlift",performedAt:since(30),weightKg:80,reps:5,sets:3},
  {id:"sample-lift-4",exerciseName:"Front squat",performedAt:since(64),weightKg:47.5,reps:8,sets:3},{id:"sample-lift-5",exerciseName:"Bench press",performedAt:since(110),weightKg:40,reps:6,sets:3},
  {id:"sample-lift-6",exerciseName:"Front squat",performedAt:since(170),weightKg:45,reps:8,sets:3},{id:"sample-lift-7",exerciseName:"Deadlift",performedAt:since(215),weightKg:72.5,reps:5,sets:3}];
export const sampleMeals=():MealPage=>({items:[...fixtureMeals],next:null});
export const sampleWorkouts=()=>({items:[...fixtureWorkouts]});
export const sampleExercises=():{items:Exercise[]}=>{const seen=new Set<string>();return {items:fixtureLifts.filter(l=>!seen.has(l.exerciseName)&&seen.add(l.exerciseName)).map(l=>({exerciseName:l.exerciseName,exerciseKey:l.exerciseName.toLowerCase(),weightKg:l.weightKg,reps:l.reps,sets:l.sets,performedAt:l.performedAt}))};};
export const sampleLifts=():QueryPage<Lift>=>({items:[...fixtureLifts],coverage:{hasMore:false},status:"ok"});
export function sampleHistory(metric:Metric):HealthHistory {
  const values={training:[10,13,9,15,12,8],steps:[6840,7902,8410,7130,8960,7690],sleep:[7.1,7.3,6.8,7.4,7.1,7.6],nutrition:[2030,2140,1980,2070,2100,2015]};
  return {months:values[metric].map((value,index)=>{
    const date=new Date(today.getFullYear(),today.getMonth()-5+index,1);
    const days=index===5?today.getDate():24;
    return {month:localDate(date).slice(0,7),days,total:metric==="training"?value:value*days};
  })};
}
export function sampleBudget():Budget {
  const eaten=fixtureMeals.filter(m=>localDate(new Date(m.occurredAt))===localDate(today)).reduce((sum,m)=>sum+(m.kcal??0),0);
  return {localDate:localDate(today),
    protein:{state:"ready",targetGrams:180,eatenKnownGrams:138,remainingGrams:42,unknownProteinMeals:0},
    kcal:{restingKcal:1900,activeKcal:410,deficitKcal:200,eatenKcal:eaten,allowanceKcal:2110,remainingKcal:2110-eaten}};
}
export function sampleCapture(kind:Capture,body:Record<string,string|number|string[]>) {
  const id=String(body.idempotencyKey);
  if(kind==="meal"){
    if(!fixtureMeals.some(m=>m.id===id))fixtureMeals.unshift({id,name:"Manual meal",occurredAt:String(body.occurredAt),kcal:Number(body.energyKcal),protein:body.proteinGrams===undefined?null:Number(body.proteinGrams)});
    return {idempotencyKey:id,energyKcal:body.energyKcal,proteinGrams:body.proteinGrams};
  }
  if(kind==="workout"){
    if(!fixtureWorkouts.some(w=>w.id===id))fixtureWorkouts.unshift({id,sessionType:"other",muscleGroups:body.muscleGroups as unknown as string[],startedAt:String(body.startedAt),title:body.title as string|undefined,durationMinutes:body.durationMinutes as number|undefined,note:body.note as string|undefined,vault:"synced"});
  } else if(!fixtureLifts.some(l=>l.id===id))fixtureLifts.unshift({id,exerciseName:String(body.exerciseName),performedAt:String(body.performedAt),weightKg:Number(body.weightKg),reps:Number(body.reps),sets:Number(body.sets)});
  return {entry:{...(kind==="workout"?fixtureWorkouts:fixtureLifts).find(e=>e.id===id),workoutId:body.workoutId,id,vault:"synced"}};
}

export function sampleChange(entry:Lift|Workout,patch:Record<string,unknown>|null){
  const items = "sessionType" in entry ? fixtureWorkouts : fixtureLifts;
  const index=items.findIndex(item=>item.id===entry.id);
  if(index<0)throw new Error("Entry no longer exists.");
  if(patch)Object.assign(items[index],patch);
  else items.splice(index,1);
  return {entry:{...entry,...patch,deletedAt:patch?null:new Date().toISOString()}};
}

export type Period = "Day"|"Week"|"Month"|"All";
export type HealthRoute={metric:Metric;period:Period};
export type Row=Record<string,string|number|null>;
export const sources={training:"daily.health.workouts",steps:"daily.health.metrics",sleep:"daily.health.sleep",nutrition:"daily.nutrition.days"};
export const dayKey={training:"workout_date",steps:"metric_date",sleep:"sleep_date",nutrition:"meal_date"};
