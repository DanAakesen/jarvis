import { app, BrowserWindow } from "electron";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { guardExit } from "../electron/exit-guard.mjs";

app.setPath("userData", mkdtempSync(join(tmpdir(),"jarvis-guard-")));
app.on("window-all-closed",()=>{});
void run();
async function run() {
  await app.whenReady();
  const timer = setTimeout(()=>app.exit(2),30000);
  try {
    for (const dirty of [true,false]) {
      const win = new BrowserWindow({show:false,webPreferences:{backgroundThrottling:false}});
      await win.loadURL("http://127.0.0.1:5178/");
      await win.webContents.executeJavaScript(`(async()=>{
        const R=(await import('/node_modules/.vite/deps/react.js')).default;
        const D=(await import('/node_modules/.vite/deps/react-dom_client.js')).default;
        const {useExitGuard}=await import('/src/ui/useExitGuard.ts');
        const node=document.body.appendChild(document.createElement('section'));
        await new Promise(resolve=>{
          function Test(){
            useExitGuard(()=>${dirty});
            R.useLayoutEffect(()=>{resolve();},[]);
            return null;
          }
          window.jarvisWindow={};
          D.createRoot(node).render(R.createElement(Test));
        });
        delete window.jarvisWindow;
      })()`);
      let prompts=0;
      guardExit(win,{showMessageBoxSync:(_,options)=>{
        assert.equal(options.cancelId,0);
        return prompts++;
      }});
      if(dirty){
        const veto=new Promise(resolve=>win.webContents.once("will-prevent-unload",resolve));
        win.close();
        await veto;
        await new Promise(resolve=>setTimeout(resolve,100));
        assert.equal(win.isDestroyed(),false);
      }
      const closed=new Promise(resolve=>win.once("closed",resolve));
      win.close();
      await closed;
      assert.equal(prompts,dirty?2:0);
    }
    clearTimeout(timer);
    console.log("Keep working, leave anyway and clean exit passed.");
    app.exit(0);
  } catch(error) {
    console.error(error);
    app.exit(1);
  }
}
