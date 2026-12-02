import test from "node:test";
import assert from "node:assert/strict";
import {createVoiceTransport} from "../electron/voice-transport.mjs";
class Socket extends EventTarget {
  readyState=1; bufferedAmount=0; sent=[];
  send(data){this.sent.push(JSON.parse(data));}
  close(){this.readyState=3;this.dispatchEvent(new Event("close"));}
  receive(payload){this.dispatchEvent(new MessageEvent("message",{data:JSON.stringify(payload)}));}
}
test("an old failed connection cannot reset a new call and muted frames never reach the socket",async()=>{
  let reject;
  const socket=new Socket();
  const voice=createVoiceTransport({origin:"https://jarvis.example",emit:()=>{},connect:()=>socket,
    owner:()=>reject?Promise.resolve({token:"test"}):new Promise((_,r)=>reject=r)});
  try{
    const first=voice.start();
    voice.reset();await voice.start();
    reject(Error("Delayed failure"));await assert.rejects(first);
    socket.receive({type:"jarvis.session.ready"});
    voice.send({type:"jarvis.microphone.muted"});
    const frame={type:"jarvis.voice.input_audio.append",audio:"AAAA"};
    voice.send(frame);
    assert.equal(socket.sent.length,1);
    voice.send({type:"jarvis.microphone.active"});voice.send(frame);
    assert.deepEqual(socket.sent.at(-1),frame);
  }finally{voice.reset();}
});
function fixture(){
  const socket=new Socket(),events=[],connections=[];
  const voice=createVoiceTransport({origin:"https://jarvis.example",owner:async()=>({token:"example-token"}),emit:e=>events.push(e),connect:(url,protocols)=>{connections.push({url,protocols});return socket;}});
  return {socket,events,connections,voice};
}
test("only sends audio after session ready and only through the authenticated relay",async()=>{
  const {socket,connections,voice,events}=fixture();
  try{
    await voice.start();
    assert.deepEqual(connections,[{url:"wss://jarvis.example/voice",protocols:["jarvis.voice.v2","jarvis.auth.example-token"]}]);
    const frame={type:"jarvis.voice.input_audio.append",audio:"AAE="};
    voice.send(frame);assert.equal(socket.sent.length,0);
    socket.receive({type:"jarvis.session.ready",sessionId:"7"});voice.send(frame);voice.send({type:"arbitrary"});voice.send({...frame,audio:"!"});
    assert.deepEqual(socket.sent,[frame]);assert.deepEqual(events,[{type:"jarvis.session.ready",sessionId:"7"}]);
    voice.stop();voice.send(frame);
    assert.deepEqual(socket.sent.at(-1),{type:"jarvis.session.end"});
    socket.receive({type:"jarvis.session.ended"});assert.equal(events.at(-1).type,"ended");
  }finally{voice.reset();}
});
test("reset invalidates an in-flight sign-in lookup",async()=>{
  let release,opens=0;
  const voice=createVoiceTransport({origin:"https://jarvis.example",owner:()=>new Promise(r=>{release=r;}),emit:()=>{},connect:()=>{opens++;return new Socket();}});
  const attempt=voice.start();voice.reset();release({token:"old"});await attempt;assert.equal(opens,0);
});
