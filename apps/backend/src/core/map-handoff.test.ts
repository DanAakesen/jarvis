import Fastify from 'fastify';
import {describe,it,expect} from 'vitest';
import {registerMapHandoff} from './map-handoff.js';

describe('temporary map handoff',()=>{
  it('serves ranked matches only to the owner and accepts the phone that acknowledged the lookup',async()=>{
    const server=Fastify();
    const owner='owner-a';
    server.decorate('ownerObjectId',owner);
    server.decorate('workspaceCommands',{
      mapReady:()=>{},
      canShareMap:(id:string,_lookup:string,phone:string,count:number)=>id===owner&&phone==='phone-a'&&count===2
    } as never);
    server.addHook('onRequest',async req=>{req.principal={objectId:req.headers['x-fixture-owner']??owner} as never;});
    registerMapHandoff(server);
    const url='/now/workspace/maps/a44b17ad-15de-4c69-9722-94babaf29350';
    const places=['Closest','Second'].map((name,i)=>({name,address:name+' Road',latitude:55+i,longitude:9,straightLineMeters:100+i*50}));
    const payload={sessionId:'phone-a',places,jpeg:'/9j/AAAAAAAAAAAA/9k=',expiresAt:Date.now()+5000};
    try{
      expect((await server.inject({url})).statusCode).toBe(204);
      expect((await server.inject({method:'PUT',url,payload:{...payload,sessionId:'different'}})).statusCode).toBe(409);
      expect((await server.inject({method:'PUT',url,payload:{...payload,expiresAt:Date.now()-1}})).statusCode).toBe(410);
      expect((await server.inject({method:'PUT',url,payload})).statusCode).toBe(204);
      expect((await server.inject({url,headers:{'x-fixture-owner':'another-owner'}})).statusCode).toBe(403);
      const read=await server.inject({url});
      expect(read.headers['cache-control']).toContain('no-store');
      expect(read.json()).toEqual({places,jpeg:payload.jpeg,expiresAt:payload.expiresAt});
    }finally{await server.close();}
  });
});
