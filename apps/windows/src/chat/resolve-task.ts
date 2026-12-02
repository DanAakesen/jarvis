import type {Project} from "./factory-data";
import {resolveFactory} from "./factory-navigation";

export async function resolveTask(id:string) {
  const api=window.jarvisWindow;
  const sample=api?null:await import("./factory-data");
  const projects=api?await api.workspace<Project[]>("factoryProjects",{}):sample!.sampleProjects();
  return resolveFactory({taskId:id},projects,
    async id=>api?api.workspace("factoryTask",{id,eventLimit:"1"}):sample!.sampleDetail(id),
    async()=>{throw Error("Missing task ID.");});
}
