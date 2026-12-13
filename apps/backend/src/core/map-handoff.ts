import {isAppleMapsQuery} from '@jarvis/contracts';
import { EventEmitter, once } from 'node:events';
import type {FastifyInstance} from 'fastify';

declare module 'fastify' {
  interface FastifyInstance {
    /** The places the phone shared for one of its lookups, in ordinal order, without the picture or coordinates. */
    mapPlaces(lookupId: string, signal?: AbortSignal): Promise<MapPlaceDetails[] | undefined>;
  }
}

export interface SharedMapPlace {
  name:string;
  address:string;
  latitude:number;
  longitude:number;
  straightLineMeters?:number;
  distanceMeters?:number;
  travelSeconds?:number;
}
export type MapPlaceDetails = Pick<SharedMapPlace, 'name' | 'address' | 'travelSeconds'>;
/** The phone renders and uploads after acknowledging, with a 6-second upload timeout. */
const uploadWaitMs = 8_000;
export interface SharedMapCard {
  places:SharedMapPlace[];
  jpeg:string;
  expiresAt:number;
}
const range=(minimum:number,maximum:number)=>({type:'number',minimum,maximum});
const distance=range(0,1e9);
const cardSchema={
  type:'object', additionalProperties:false, required:['sessionId','places','jpeg','expiresAt'],
  properties:{
    sessionId:{type:'string',minLength:1,maxLength:100},
    expiresAt:{type:'number'},
    jpeg:{type:'string',minLength:16,maxLength:350000,pattern:'^/9j/[A-Za-z0-9+/]*={0,2}$'},
    places:{type:'array',minItems:1,maxItems:3,items:{
      type:'object',additionalProperties:false,required:['name','address','latitude','longitude'],
      properties:{name:{type:'string',minLength:1,maxLength:300},address:{type:'string',maxLength:650},
        latitude:range(-90,90),longitude:range(-180,180),straightLineMeters:distance,distanceMeters:distance,travelSeconds:distance}
    }}
  }
};

export function registerMapHandoff(app:FastifyInstance){
  const records=new Map<string,{card:SharedMapCard;timer:NodeJS.Timeout}>();
  const ready = new EventEmitter();
  // The phone acknowledges first, then renders and uploads the preview. Older phones may never upload.
  app.decorate('mapPlaces', async (lookupId: string, signal?: AbortSignal) => {
    const key = app.ownerObjectId + '/' + lookupId;
    if (signal && !records.has(key)) {
      try { await once(ready, key, { signal: AbortSignal.any([signal, AbortSignal.timeout(uploadWaitMs)]) }); }
      catch { signal.throwIfAborted(); return undefined; }
    }
    const card = records.get(key)?.card;
    if (!card || card.expiresAt <= Date.now()) return undefined;
    return card.places.map(({ name, address, travelSeconds }) => ({ name, address, ...(travelSeconds !== undefined ? { travelSeconds } : {}) }));
  });
  function expire(key:string){
    const entry=records.get(key);
    if(entry)clearTimeout(entry.timer);
    records.delete(key);
  }
  app.addHook('onClose',async()=>{for(const key of records.keys())expire(key);});
  app.post<{Body:{query:string;origin?:string}}>('/now/workspace/maps/nearest',{schema:{body:{
    type:'object',additionalProperties:false,required:['query'],properties:{
      query:{type:'string',minLength:1,maxLength:200},origin:{type:'string',minLength:1,maxLength:300}
    }
  }}},async(req,reply)=>{
    const owner=app.ownerObjectId;
    if(req.principal?.objectId.toLowerCase()!==owner.toLowerCase())return reply.code(403).send();
    const query={...req.body,nearest:true as const};
    if(!isAppleMapsQuery(query))return reply.code(400).send({error:'Invalid map search'});
    try{
      const receipt=await app.workspaceCommands.appleMaps(owner,query,false,AbortSignal.timeout(45000));
      if(!receipt.matches||!receipt.nearest)return reply.code(422).send({error:'The iPhone could not confirm a nearest match'});
      return reply.send({lookupId:receipt.lookupId});
    }catch{
      return reply.code(503).send({error:'Open Jarvis on the iPhone to run a nearest search'});
    }
  });
  const route='/now/workspace/maps/:lookupId';
  const params={type:'object',required:['lookupId'],properties:{lookupId:{type:'string',format:'uuid'}}};
  app.put<{Params:{lookupId:string};Body:SharedMapCard&{sessionId:string}}>(route,{bodyLimit:400000,schema:{params,body:cardSchema}},async(req,reply)=>{
    const owner=app.ownerObjectId;
    if(req.principal?.objectId.toLowerCase()!==owner.toLowerCase())return reply.code(403).send();
    const {lookupId}=req.params;
    const {sessionId,...card}=req.body;
    if(!app.workspaceCommands.canShareMap(owner,lookupId,sessionId,card.places.length))return reply.code(409).send();
    const key=owner+'/'+lookupId;
    const now=Date.now();
    const deadline=Math.min(card.expiresAt,now+300000,records.get(key)?.card.expiresAt??Infinity);
    if(deadline<=now)return reply.code(410).send();
    expire(key);
    if(records.size>=8)expire(records.keys().next().value!);
    const timer=setTimeout(()=>expire(key),deadline-now);
    timer.unref();
    records.set(key,{card:{...card,expiresAt:deadline},timer});
    ready.emit(key);
    app.workspaceCommands.mapReady(owner,lookupId);
    return reply.code(204).send();
  });
  app.get<{Params:{lookupId:string}}>(route,{schema:{params}},async(req,reply)=>{
    const owner=app.ownerObjectId;
    if(req.principal?.objectId.toLowerCase()!==owner.toLowerCase())return reply.code(403).send();
    const key=owner+'/'+req.params.lookupId;
    const item=records.get(key);
    reply.header('Cache-Control','private, no-store');
    if(!item||Date.now()>=item.card.expiresAt){expire(key);return reply.code(204).send();}
    return reply.send(item.card);
  });
}
