import { z } from 'zod';
import { id, parse, type Handler } from '../http.ts';
import type { Runtime } from '../runtime.ts';
type Add=(method:string,path:string,handler:Handler,extra?:{noIdempotency?:boolean})=>void;
export function projectStatusRoutes(runtime:Runtime,add:Add):void {
  const service=runtime.projectStatus;
  const project=(params:Record<string,string>)=>parse(id,params.projectId);
  const target=(params:Record<string,string>)=>parse(id,params.targetId);
  const base='/api/projects/:projectId/status';
  add('GET',base,({params})=>service.snapshot(project(params)));
  add('POST',base+'/refresh',({params,body})=>{parse(z.object({}).strict(),body);return service.refresh(project(params));},{noIdempotency:true});
  add('PUT',base+'/targets/:targetId/monitoring',({params,body})=>service.setEnabled(project(params),target(params),parse(z.object({enabled:z.boolean()}).strict(),body).enabled),{noIdempotency:true});
  add('PUT',base+'/targets/:targetId/application',({params,body})=>{
    const input=parse(z.object({endpoint:z.string().min(1).max(2048),token:z.string().min(32).max(512).optional()}).strict(),body);
    return service.configure(project(params),target(params),input);
  },{noIdempotency:true});
  add('DELETE',base+'/targets/:targetId/application',({params})=>service.disconnect(project(params),target(params)),{noIdempotency:true});
  add('POST',base+'/application-task',({params,body,actor})=>{parse(z.object({}).strict(),body);return service.addApplicationTask(project(params),actor);});
}
