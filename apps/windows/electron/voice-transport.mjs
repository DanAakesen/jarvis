// The session credential and WebSocket stay in main. Only voice frames reach the renderer.
export function createVoiceTransport({ origin, owner, emit, origins, request, connect=(url,protocols)=>new WebSocket(url,protocols) }) {
  let socket=null, epoch=0, ready=false, ending=false, timer, reconnectTimer, attempts=0, running=false;
  let captured,wireOrigin,grant,muted=false;
  let vision,source,pending,upload;
  function cancelCapture(){pending=undefined;upload?.abort();upload=undefined;}
  function publishSource(){
    if(!ready||ending||socket?.readyState!==1)return;
    if(vision)socket.send(JSON.stringify({type:"jarvis.voice.visual.source",source}));
    else if(source)notify("jarvis.voice.visual.error");
  }
  async function caption(event){
    if(!pending||pending.id!==event.id||!source||!vision)return;
    const {id,question}=pending, ws=socket;
    cancelCapture();
    const controller=upload=new AbortController();
    let context;
    try{
      if(typeof event.frame!=="string"||event.frame.length>1400000||!event.frame.startsWith("/9j/"))throw Error();
      const response=await request("POST","/screen/frames",{sessionId:vision,turnId:id,question,frame:event.frame},
        {},[],false,AbortSignal.any([controller.signal,AbortSignal.timeout(12000)]));
      const {description,capturedAt}=await response.json();
      context={description,capturedAt};
    }catch{if(!controller.signal.aborted)notify("jarvis.voice.visual.error");}
    if(!controller.signal.aborted&&socket===ws&&ws.readyState===1&&!ending)
      ws.send(JSON.stringify({type:"jarvis.voice.visual.result",id,...context}));
  }
  const url=new URL("/voice",origin);
  if(url.protocol!=="https:")throw new Error("Voice requires a secure Jarvis server.");
  url.protocol="wss:";
  const notify=(type,extra={})=>emit({type,...extra});
  function reset(){
    cancelCapture();source=vision=undefined;
    captured=wireOrigin=grant=undefined;
    ++epoch;running=false;ending=false;ready=false;
    clearTimeout(timer);clearTimeout(reconnectTimer);
    const previous=socket;socket=null;
    try{previous?.close();}catch{}
  }
  function finish(type,message){
    reset();notify(type,message?{message}:{});
  }
  async function open(id){
    const value=await owner();
    const originForConnection=await origins?.resolveOrigin(captured);
    if(id!==epoch||!running)return;
    if(!value)throw new Error("Sign in to start voice.");
    grant=origins?.voiceTabGrant?.(captured);
    wireOrigin=originForConnection;
    const ws=connect(url.href,["jarvis.voice.v2","jarvis.auth."+value.token]);
    socket=ws;
    timer=setTimeout(()=>{if(socket===ws)ws.close();},65000);
    ws.addEventListener("message",e=>{
      if(socket!==ws || typeof e.data!=="string" || e.data.length>2_000_000)return;
      let event;try{event=JSON.parse(e.data);}catch{return;}
      if(!event || typeof event.type!=="string")return;
      if(event.type==="jarvis.session.ready"){
        if(ending)return;
        clearTimeout(timer);ready=true;attempts=0;
        vision=event.windowsVision&&originForConnection?event.sessionId:undefined;
        if(source)publishSource();
      } else if(event.type==="jarvis.voice.visual.request"){
        if(!source||event.source!==source||!vision||!ready||ending)return;
        cancelCapture();pending=event;
      } else if(event.type==="jarvis.session.ended"){finish("ended");return;}
      else if(event.type==="jarvis.session.failed"){
        if(event.retryable&&!ending)ws.close();else finish("failed","The voice service ended the session.");
        return;
      }
      if(ready&&!ending && (event.type.startsWith("jarvis.voice.")||event.type==="jarvis.session.ready"||event.type==="jarvis.visual_context"))emit(event);
    });
    ws.addEventListener("error",()=>{if(socket===ws)ws.close();});
    ws.addEventListener("close",e=>{
      if(socket!==ws)return;
      cancelCapture();vision=undefined;socket=null;ready=false;clearTimeout(timer);
      if(ending){finish("ended");return;}
      if(e.code===1008){finish("failed","Voice authorization failed. Check your account.");return;}
      reconnect(id);
    });
  }
  function reconnect(id){
    if(id!==epoch||!running||ending)return;
    if(++attempts>8){finish("failed","Voice could not reconnect.");return;}
    notify("reconnecting");
    reconnectTimer=setTimeout(()=>{void open(id).catch(()=>reconnect(id));},Math.min(10000,1000*2**(attempts-1)));
  }
  async function start(originAtClick){
    if(running)throw new Error("Voice is already open.");
    origins?.confirmShare?.(originAtClick);
    reset();captured=originAtClick;running=true;attempts=0;muted=false;
    const id=epoch;
    try{await open(id);}catch(error){if(epoch===id)reset();throw error;}
  }
  function send(event){
    if(event?.type==="jarvis.voice.visual.source"){
      cancelCapture();
      source=["screen","camera"].includes(event.source)?event.source:undefined;
      publishSource();return;
    }
    if(event?.type==="jarvis.voice.visual.result"){void caption(event);return;}
    if(!ready||ending||socket?.readyState!==1||!event)return;
    const type=event.type;
    if(type==="jarvis.voice.input_audio.append"){
      if(muted||typeof event.audio!=="string" || event.audio.length>96000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(event.audio) || socket.bufferedAmount>192000)return;
      socket.send(JSON.stringify({type,audio:event.audio,...(wireOrigin?{windowsOrigin:wireOrigin,...(grant?{windowsTabGrant:grant}:{})}:{})}));
      wireOrigin=undefined;
    }else if(type==="jarvis.voice.playback.completed"){
      if(typeof event.responseId!=="string" || !/^[A-Za-z0-9_-]{1,128}$/.test(event.responseId) || typeof event.audible!=="boolean")return;
      socket.send(JSON.stringify({type,responseId:event.responseId,audible:event.audible}));
    }else if(["jarvis.microphone.active","jarvis.microphone.muted"].includes(type)){
      muted=type==="jarvis.microphone.muted";
      socket.send(JSON.stringify({type}));
    }
  }
  function stop(){
    cancelCapture();
    if(!running)return;
    if(!socket||socket.readyState!==1){finish("ended");return;}
    if(ending)return;
    ending=true;ready=false;clearTimeout(timer);
    socket.send(JSON.stringify({type:"jarvis.session.end"}));
    timer=setTimeout(()=>finish("failed","Voice ended locally. The server did not confirm the end."),15000);
  }
  return {start,send,stop,reset};
}
