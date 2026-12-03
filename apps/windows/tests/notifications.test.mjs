import {EventEmitter} from "node:events";
import test from "node:test";
import assert from "node:assert/strict";
import {registerNotifications} from "../electron/notifications.mjs";

test("desktop replies retain individual chat targets and a visible collapsed widget handles its own replies",()=>{
  const ipcMain=new EventEmitter(), toasts=[],events=[];
  class Notification extends EventEmitter{
    static isSupported(){return true;}
    constructor(options){super();this.options=options;}
    show(){toasts.push(this);}
    close(){this.closed=true;}
  }
  let focused=false;
  let minimized=true;
  const win={isDestroyed:()=>false,isFocused:()=>focused,isVisible:()=>true,isMinimized:()=>minimized,
    restore:()=>events.push("restore"),show(){},focus(){},webContents:{send:(...args)=>events.push(args)}};
  registerNotifications({ipcMain,Notification,win,owns:e=>e==="owner",setInteractive(){},icon:"orb"});
  const send=(kind,id,collapsed)=>ipcMain.emit("app:notify","owner",kind,id,collapsed);
  ipcMain.emit("app:notify","browser","reply","1");
  send("reply","private-first");
  send("reply","private-next");
  assert.equal(toasts.length,2);
  assert.deepEqual(toasts[1].options,{title:"Jarvis",body:"New reply",silent:true,icon:"orb"});
  toasts[0].emit("click");
  toasts[1].emit("click");
  assert.deepEqual(events,["restore",["app:notification-open",{kind:"reply",id:"private-first"}],
    "restore",["app:notification-open",{kind:"reply",id:"private-next"}]]);
  focused=true;
  minimized=false;
  send("reply","bubble",true);
  assert.deepEqual(events.pop(),["app:widget-reply","bubble"]);
  assert.equal(toasts.length,2);
  send("reply","3");send("reminder","4");send("reminder","5");
  minimized=true;send("reply","hidden-widget",true);
  assert.equal(toasts.length,6);
  send("clear");
  for(const alert of toasts.slice(2)){assert(alert.closed);alert.emit("click");}
  assert.equal(events.length,4);
});
