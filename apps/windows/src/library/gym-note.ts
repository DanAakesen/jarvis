export const mobileLog = /^Personal\/Health\/Gym log\/(\d{4}-\d{2}-\d{2})-(\d{2})(\d{2})-(.+)\.md$/i;

type Source = { id: string; parts?: { head: string } | null; body: string };
type Lift = { exercise: string; weight: string; reps: string; sets: string };

// Accept partially typed field values so the editor survives clearing a number.
export function readLift(note: Source, index?:number) {
  if (!mobileLog.test(note.id) || !/^type: gym-log\r?$/m.test(note.parts?.head ?? "")) return;
  const lines = [...note.body.matchAll(/^- Lift: [^\r\n]*/gm)];
  if (index===undefined && lines.length !== 1) return;
  const line = lines[index??0];
  if(!line)return;
  const match = /^- Lift: (.*) · (.*?) kg × (.*?) × (.*)$/.exec(line[0]);
  if (!match) return;
  const [, exercise, weight, reps, sets] = match;
  const values: Lift = { exercise, weight, reps, sets };
  const before = note.body.slice(0, line.index);
  const after = note.body.slice(line.index + line[0].length);
  return {
    values,
    change(field: keyof Lift, value: string) {
      const v = { ...values, [field]: value };
      return before + "- Lift: " + v.exercise + " · " + v.weight + " kg × " + v.reps + " × " + v.sets + after;
    }
  };
}

export function readLifts(note:Source){
  return [...note.body.matchAll(/^- Lift: /gm)].flatMap((_,index)=>{
    const lift=readLift(note,index);
    return lift?[lift]:[];
  });
}
export const sessions=["chest","back","arms","legs","cardio"];
export const sessionTitle=(value:string)=>value[0].toUpperCase()+value.slice(1);
export function gymSession(note:Source) {
  const path=mobileLog.exec(note.id), head=note.parts?.head??"";
  if(!path||!/^type: gym-log\r?$/m.test(head)||!sessions.includes(path[4]))return;
  const name=/^session: (\w+)/m.exec(head)?.[1];
  const date=/^date: (\d{4}-\d\d-\d\d)/m.exec(head)?.[1];
  const time=/^time: (\d\d:\d\d)/m.exec(head)?.[1];
  if(!name||!sessions.includes(name)||!date||!time)return;
  return {name,date,time,filename:date+"-"+time.replace(":","")+"-"+name+".md",
    change(value:string,day:string,hour:string){
      return {
        head:head.replace(/^session: [^\r\n]+/m,"session: "+value)
          .replace(/^date: [^\r\n]+/m,"date: "+day).replace(/^time: [^\r\n]+/m,"time: "+hour),
        body:note.body.replace(/^- Session: [^\r\n]+/m,"- Session: "+sessionTitle(value))
          .replace(/^- Date: [^\r\n]+/m,"- Date: "+day+" "+hour)
      };
    }
  };
}

export function liftError(v: Lift) {
  if (!v.exercise.trim() || v.exercise.length > 80 || /[\x00-\x1f\x7f]/.test(v.exercise)) return "Enter an exercise name of up to 80 characters.";
  if (!/^\d+(\.\d+)?$/.test(v.weight) || !(+v.weight > 0 && +v.weight <= 1000)) return "Enter a weight above zero and up to 1,000 kg.";
  if (!/^\d+$/.test(v.reps) || !(+v.reps >= 1 && +v.reps <= 1000)) return "Enter 1 to 1,000 reps.";
  if (!/^\d+$/.test(v.sets) || !(+v.sets >= 1 && +v.sets <= 100)) return "Enter 1 to 100 sets.";
}
