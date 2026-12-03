export function registerNotifications({ipcMain,Notification,win,owns,setInteractive,icon}){
  const alerts=new Map();
  ipcMain.on("app:notify",(event,kind,id,collapsed)=>{
    if(!owns(event)||!["reply","approval","activity","reminder","clear"].includes(kind))return;
    if(kind==="clear"){for(const toast of alerts.values())toast.close();alerts.clear();return;}
    if(typeof id!=="string"||!id||id.length>256)return;
    if(kind==="reply" && collapsed===true && win.isVisible() && !win.isMinimized()){
      win.webContents.send("app:widget-reply",id);
      return;
    }
    if(!Notification.isSupported())return;
    if(kind!=="reply"&&kind!=="reminder"&&win.isFocused())return;
    const key=kind==="reminder"||kind==="reply"?kind+":"+id:kind;
    if(!alerts.has(key)&&alerts.size>=64){const oldest=alerts.keys().next().value;alerts.get(oldest)?.close();alerts.delete(oldest);}
    alerts.get(key)?.close();
    const toast=new Notification({title:"Jarvis",body:kind==="reminder"?"Task reminder":kind==="reply"?"New reply":kind==="activity"?"New activity":"A request needs your approval",silent:true,icon});
    alerts.set(key,toast);
    toast.once("click",()=>{
      if(win.isDestroyed()||alerts.get(key)!==toast)return;
      alerts.delete(key);
      if(win.isMinimized())win.restore();
      setInteractive(true);win.show();win.focus();
      win.webContents.send("app:notification-open",{kind,id});
    });
    toast.show();
  });
}
