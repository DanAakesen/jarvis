import { registerNotifications } from "./notifications.mjs";
import {appUserModelId, toastActivatorClsid} from "../shared/windows-identity.mjs";
import { guardExit } from "./exit-guard.mjs";
import { readDanBookmarks } from "./chrome-bookmarks.mjs";
import { registerPanelBrowser } from "./panel-browser.mjs";
import { externalWebUrl } from "../shared/markdown-links.mjs";
import { createArtifactStore } from "./artifact-store.mjs";
import { createMailPictures } from "./mail-pictures.mjs";
import { allowsRequest, artifactScheme, guardOwnerFrames, permissionGuards } from "./artifact-guard.mjs";
import { createArtifactViews, registerArtifactViews } from "./artifact-view.mjs";
import { registerOwnerService } from "./owner-service.mjs";
import { registerLiveTrial } from "./live-trial-main.mjs";
import {
  app,
  BrowserWindow, Tray,
  View,
  WebContentsView,
  session,
  ipcMain,
  screen,
  shell,
  Menu,
  globalShortcut,
  powerMonitor,
  Notification,
  protocol,
  dialog,
  nativeTheme,
} from "electron";
import { existsSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { basename, dirname, resolve } from "node:path";
import { validWidgetSize } from "../shared/resize.mjs";
import { newerRelease } from "./update-check.mjs";
import { registerAppZoom, zoomAction } from "./app-zoom.mjs";
import { createPcHost } from "./pc-host.mjs";
import { spawn } from "node:child_process";
import {
  createWindowChrome,
  installTitlebarDoubleClick,
  setExactBounds,
} from "./window-chrome.mjs";
import {
  readDockPreference,
  restoreDock,
  saveDockPreference,
} from "./dock-preference.mjs";
import {orbDrag} from "./orb-drag.mjs";
import {
  nativeEnvelope,
  nearestDock,
  fullAppBounds,
  widgetLayout,
  EDGES,
} from "../shared/geometry.mjs";
import {useSoftwareVideoEncoder} from "./video-encoding.mjs";
protocol.registerSchemesAsPrivileged([artifactScheme]);
useSoftwareVideoEncoder(app);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const development = !app.isPackaged && process.env.JARVIS_WINDOWS_DEV === "1";
// Keep the existing preview profile (including Mini/Orb preference) when branding the app.
const userData = app.isPackaged ? resolve(app.getPath("appData"), "@jarvis", "windows") : app.getPath("userData");
mkdirSync(userData, { recursive: true });
app.setName("Jarvis");
app.setPath("userData", userData);
const dockPreferenceFile = resolve(userData, "window-placement.json");
if (process.platform === "win32") {
  app.setAppUserModelId(appUserModelId);
  app.setToastActivatorCLSID(toastActivatorClsid);
}
let win;
let displayId;
let dock = { edge: "right", ratio: 0.42 };
let placement;
let dragTimer;
let drag;
let interactive = true;
let fullApp = false;
let windowChrome;
let widgetSize = null;
let resizing = false;
let placementWarningShown = false;
function rememberDock() {
  if (displayId === undefined) return;
  try {
    saveDockPreference(dockPreferenceFile, {
      displayId,
      ...dock,
      size: widgetSize,
    });
  } catch (error) {
    console.warn("Could not remember Jarvis position:", error.message);
    if (!placementWarningShown && win && !win.isDestroyed()) {
      placementWarningShown = true;
      void dialog.showMessageBox(win, {
        type: "warning",
        message: "This position could not be saved",
        detail:
          "Jarvis can still move normally. The next launch may use its previous position. Check that the app's local settings folder is writable.",
        buttons: ["OK"],
      });
    }
  }
}
function place() {
  if (!win || win.isDestroyed()) return;
  const display =
    screen.getAllDisplays().find((item) => item.id === displayId) ??
    screen.getPrimaryDisplay();
  displayId = display.id;
  if (fullApp) {
    if (windowChrome?.isMaximized()) windowChrome.fit();
    else win.setBounds(fullAppBounds(display.workArea), false);
    return;
  }
  const layout = nativeEnvelope(
    display.workArea,
    dock.edge,
    dock.ratio,
    widgetSize,
  );
  placement = {
    ...layout,
    dragging: !!drag?.moved,
    resizing,
    size: widgetSize,
    workArea: display.workArea,
  };
  win.setBounds(layout.bounds, false);
  win.webContents.send("widget:placement-changed", placement);
}
function setInteractive(value) {
  // The full app is a normal window. Widget margin hit testing must never
  // make its native draggable title bar or resize edges click-through.
  if (fullApp || resizing) value = true;
  if (!win || win.isDestroyed() || interactive === value) return;
  interactive = value;
  win.setIgnoreMouseEvents(!value, { forward: true });
}
function stopDrag() {
  if (!dragTimer) return;
  clearInterval(dragTimer);
  dragTimer = undefined;
  drag?.end();
  drag=undefined;
}
function contextMenu() {
  const items = EDGES.map((edge) => ({
    label: edge[0].toUpperCase() + edge.slice(1),
    type: "radio",
    checked: dock.edge === edge,
    click: () => {
      dock = { edge, ratio: 0.5 };
      place();
      rememberDock();
    },
  }));
  Menu.buildFromTemplate([
    { label: "Dock to edge", submenu: items },
    {
      label: "Show options",
      click: () => {
        win.show();
        win.focus();
        win.webContents.send("widget:reveal");
      },
    },
    { label: "Collapse", click: () => win.webContents.send("widget:dismiss") },
    { type: "separator" },
    { label: "Quit Jarvis", click: () => app.quit() },
  ]).popup({ window: win });
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => {
    if (win) {
      win.show();
      win.focus();
      win.webContents.send("widget:reveal");
    }
  });
  app
    .whenReady()
    .then(async () => {
      let saved = null;
      try {
        saved = readDockPreference(dockPreferenceFile);
      } catch (error) {
        console.warn("Could not read Jarvis position:", error.message);
      }
      const restored = restoreDock(
        saved,
        screen.getAllDisplays(),
        screen.getPrimaryDisplay().id,
      );
      displayId = restored.displayId;
      dock = { edge: restored.edge, ratio: restored.ratio };
      widgetSize = restored.size ?? null;
      const layout = nativeEnvelope(
        screen.getAllDisplays().find((display) => display.id === displayId)
          .workArea,
        dock.edge,
        dock.ratio,
        widgetSize,
      );
      win = new BrowserWindow({
        ...layout.bounds,
        title: "Jarvis Widget",
        icon: resolve(root, "public/jarvis.ico"),
        frame: false,
        transparent: true,
        resizable: false,
        maximizable: false,
        hasShadow: false,
        alwaysOnTop: true,
        skipTaskbar: false,
        show: false,
        backgroundColor: "#00000000",
        webPreferences: {
          preload: resolve(root, "electron/preload.cjs"),
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
          webSecurity: true,
          spellcheck: false,
          backgroundThrottling: false,
        },
      });
      win.on("hide",()=>win.webContents.setBackgroundThrottling(true));
      win.on("show",()=>win.webContents.setBackgroundThrottling(false));
      const executableDir=dirname(process.execPath);
      const privateLauncher=resolve(executableDir,"../JarvisLauncher.exe");
      const relaunch=app.isPackaged&&/^release-[A-F0-9]{24}$/i.test(basename(executableDir))&&existsSync(privateLauncher)?privateLauncher:process.execPath;
      if(process.platform==="win32")win.setAppDetails({
        appId:"com.jarvis.windows",appIconPath:app.isPackaged?process.execPath:resolve(root,"public/jarvis.ico"),appIconIndex:0,
        relaunchDisplayName:"Jarvis",
        relaunchCommand:app.isPackaged ? '"'+relaunch+'"' : '"'+process.execPath+'" "'+root+'"',
      });
      const ownerContents = win.webContents;
      const isOwnerContents = contents =>
        contents === ownerContents && !ownerContents.isDestroyed() && !!win && !win.isDestroyed();
      const owns = event =>
        isOwnerContents(event.sender) && event.senderFrame === ownerContents.mainFrame;
      ipcMain.handle("app:open-web-link",async(event,value)=>{
        const url=externalWebUrl(value);
        if(!owns(event)||!url)throw new Error("Unsupported link.");
        await shell.openExternal(url);
      });
      registerNotifications({ipcMain,Notification,win,owns,setInteractive,icon:resolve(root,"public/jarvis.ico")});
      ipcMain.handle("panel:bookmarks", event => {
        if (!owns(event) || !fullApp) throw Error("Open desktop Chat to see bookmarks.");
        return readDanBookmarks();
      });
      const browserPanel=registerPanelBrowser({window:win,owns,allowed:()=>fullApp,profile:()=>ownerService.browserKey(),onShareChange:()=>ownerService.voiceContextChanged(),ipcMain,userData,
        scale:()=>screen.getDisplayMatching(win.getBounds()).scaleFactor});
      app.on("will-quit",()=>browserPanel.shutdown());
      const artifacts=createArtifactStore();
      // The owner window serves stored pictures and an open email's pictures only; a generated document is served to the views that draw it (artifact-view.mjs).
      const mailPictures=createMailPictures();
      protocol.handle("jarvis-artifact",request=>mailPictures.has(request.url)?mailPictures.serve(request):artifacts.serve(request,{documents:false}));
      let artifactViews;
      // The app is the PC host: it acts on the PC for Jarvis, in place of the old PC bridge.
      const toWindow=(channel,value)=>{ if (win && !win.isDestroyed()) win.webContents.send(channel, value); };
      const pcHost=createPcHost({userData,appVersion:app.getVersion(),emit:value=>toWindow("owner:pc-state",value),onWake:at=>toWindow("owner:pc-wake",at)});
      void pcHost.registerChromeHost().catch(()=>{});
      // The Live call host is part of every package: this is the supported host for the Voice model choice. Whether Dan can pick Live is decided by the server (voice settings) and by
      // this host's presence, never by the package. Registering it starts nothing: a call starts only when Dan selected Live 1.2 and presses Voice.
      win.webContents.session.registerPreloadScript({type:"frame",filePath:resolve(root,"electron/live-trial-preload.cjs")});
      const ownerService=registerOwnerService({ owns, userData, artifacts, mailPictures, liveTrial: registerLiveTrial, closeDocuments:()=>artifactViews?.clear(), pcHost, resetPanel:browserPanel.reset, panelDecision:browserPanel.runDecision, panelPassage:browserPanel.resolvePassage, sharedTab:browserPanel.sharedContext, revokeShare:browserPanel.revokeShare, jarvisSource:()=>win?.getMediaSourceId(), monitors:screen, send: (channel, value) => { if (win && !win.isDestroyed()) win.webContents.send(channel, value); } });
      windowChrome = createWindowChrome(
        win,
        () => screen.getDisplayMatching(win.getBounds()).workArea,
        (maximized) => win.webContents.send("app:maximized", maximized),
      );
      if (process.platform === "win32")
        installTitlebarDoubleClick(win, () => fullApp, windowChrome);
      const appZoom = registerAppZoom({ contents: win.webContents, file: resolve(userData, "window-zoom.json"), desktop: () => fullApp });
      // Every generated document is drawn in a view of its own (see artifact-view.mjs), so the window keeps normal WebRTC for Voice.
      artifactViews = createArtifactViews({
        WebContentsView, View, session, window: win, artifacts,
        send: (channel, value) => toWindow(channel, value),
        keys: (input) => {
          const action = zoomAction(input);
          if (!action) return false;
          appZoom.change(action);
          return true;
        },
      });
      registerArtifactViews({ ipcMain, owns, views: artifactViews });
      win.once("closed", () => void artifactViews.clear());
      ipcMain.handle("widget:placement", (event) =>
        owns(event) ? placement : null,
      );
      ipcMain.handle("widget:full-app", (event, value) => {
        if (!owns(event) || typeof value !== "boolean")
          throw new Error("Invalid window mode");
        stopDrag();
        resizing = false;
        fullApp = value;
        captionSize = undefined;
        if(!value)browserPanel.hideAll();
        if (!value) windowChrome.restore();
        win.setResizable(value);
        win.setMaximizable(value);
        win.setTitle(
          value ? "Jarvis" : "Jarvis Widget",
        );
        setInteractive(true);
        win.setAlwaysOnTop(!value);
        appZoom.apply();
        place();
        win.focus();
        return value;
      });
      let captionDrag;
      // The size the window is meant to have while it is moved. It is read once and set again with every move:
      // moving alone lets Windows round the size up on a scaled display (125%, 150%), so the window grew for as
      // long as the title bar was held. It is kept between moves too, and read again only after a real resize.
      let captionSize;
      win.on("will-resize",()=>{captionSize=undefined;});
      ipcMain.on("app:title-drag",(event,phase)=>{
        if(!owns(event)||!fullApp)return;
        const cursor=screen.getCursorScreenPoint();
        if(phase==="start"){
          const bounds=win.getBounds();
          captionDrag={fraction:(cursor.x-bounds.x)/bounds.width,y:cursor.y-bounds.y};
        } else if(phase==="move"&&captionDrag){
          if(windowChrome.isMaximized())captionSize=undefined;
          windowChrome.restore();
          const {width,height}=captionSize??=win.getBounds();
          setExactBounds(win,{x:Math.round(cursor.x-width*captionDrag.fraction),y:cursor.y-captionDrag.y,width,height});
        } else captionDrag=undefined;
      });
      // A build installed while Jarvis runs is offered in the title bar; taking it restarts Jarvis through the launcher, which starts the newest build.
      let updateOffered = !!newerRelease(executableDir);
      setInterval(() => {
        const next = !!newerRelease(executableDir);
        if (next !== updateOffered && win && !win.isDestroyed()) { updateOffered = next; win.webContents.send("app:update", next); }
      }, 10000).unref();
      ipcMain.handle("app:update-state", event => owns(event) && updateOffered);
      ipcMain.handle("app:update-apply", event => {
        if (!owns(event) || !newerRelease(executableDir) || !existsSync(privateLauncher)) return false;
        // The launcher starts once Jarvis really quits. If the close question keeps Jarvis open, the restart is dropped and the button comes back.
        const start = () => spawn(privateLauncher, [], { detached: true, stdio: "ignore" }).unref();
        app.once("will-quit", start);
        app.quit();
        // Only a window that is still there means the quit was called off. When it is gone, Jarvis is on its way out: the restart stays, and the timer must not hold the quit up.
        setTimeout(() => { if (win && !win.isDestroyed()) { app.off("will-quit", start); win.webContents.send("app:update", true); } }, 4000).unref();
        return true;
      });
      ipcMain.handle("app:window-action", (event, action) => {
        if (!owns(event) || !fullApp) return false;
        if (action === "minimize") win.minimize();
        else if (action === "maximize") { captionSize = undefined; windowChrome.toggle(); }
        else if (action === "close") win.close();
        return win && !win.isDestroyed() ? windowChrome.isMaximized() : false;
      });
      ipcMain.on("app:menu", (event, name) => {
        if (!owns(event) || !fullApp) return;
        const menus = {
          File: [
            {
              label: "Back to widget",
              click: () => win.webContents.send("app:return-to-widget"),
            },
            { type: "separator" },
            {
              label: "Close window",
              accelerator: "Alt+F4",
              click: () => win.close(),
            },
          ],
          Edit: [
            { role: "undo" },
            { role: "redo" },
            { type: "separator" },
            { role: "cut" },
            { role: "copy" },
            { role: "paste" },
            { role: "selectAll" },
          ],
          View: [
            {
              label: windowChrome.isMaximized()
                ? "Restore window"
                : "Maximize window",
              click: () => windowChrome.toggle(),
            },
          ],
          Help: [
            {
              label: "About Jarvis",
              click: () =>
                dialog.showMessageBox(win, {
                  type: "info",
                  title: "Jarvis for Windows",
                  message: "Jarvis for Windows",
                  detail:
                    "Jarvis for Windows · Desktop and floating widget. Sign in to use your shared conversation, notes and tasks.",
                  buttons: ["Close"],
                }),
            },
          ],
        };
        if (Object.hasOwn(menus, name))
          Menu.buildFromTemplate(menus[name]).popup({ window: win });
      });
      ipcMain.on("widget:interactive", (event, value) => {
        if (owns(event) && typeof value === "boolean" && !dragTimer)
          setInteractive(value);
      });
      ipcMain.on("widget:menu", (event) => {
        if (owns(event)) contextMenu();
      });
      // The widget's own menu docks to a chosen edge, as the orb's context menu does.
      ipcMain.on("widget:dock", (event, edge) => {
        if (!owns(event) || fullApp || dragTimer || resizing || !EDGES.includes(edge))
          return;
        dock = { edge, ratio: 0.5 };
        place();
        rememberDock();
      });
      ipcMain.on("widget:drag-start", (event) => {
        if (!owns(event) || dragTimer || fullApp || resizing) return;
        setInteractive(true);
        drag=orbDrag(screen.getCursorScreenPoint(),point=>{
          const display = screen.getDisplayNearestPoint(point);
          displayId = display.id;
          dock = nearestDock(point, display.workArea);
          place();
        },()=>{place();rememberDock();});
        dragTimer=setInterval(()=>drag?.sample(screen.getCursorScreenPoint()),16);
      });
      ipcMain.on("widget:drag-end", (event) => {
        if (!owns(event))return;
        if(drag?.moved)drag.sample(screen.getCursorScreenPoint());
        stopDrag();
      });
      ipcMain.on("widget:resize", (event, size, active) => {
        if (
          !owns(event) ||
          fullApp ||
          dragTimer ||
          typeof active !== "boolean" ||
          !validWidgetSize(size)
        )
          return;
        const area =
          screen.getAllDisplays().find((display) => display.id === displayId)
            ?.workArea ?? screen.getPrimaryDisplay().workArea;
        // A tall panel may have been lifted above its resting anchor. Start
        // resizing from the visible header so shrinking never drags it down.
        if (
          active &&
          !resizing &&
          placement &&
          ["left", "right"].includes(dock.edge)
        ) {
          const frame = widgetLayout(
            placement.bounds,
            placement.anchor,
            placement.side,
            "open",
            dock.edge,
            size.height - 64,
            size.width,
          );
          dock.ratio =
            (placement.bounds.y + frame.y + 32 - area.y) / area.height;
        }
        widgetSize = {
          width: Math.round(
            Math.min(Math.max(360, size.width), area.width - 16),
          ),
          height: Math.round(
            Math.min(Math.max(320, size.height), area.height - 16),
          ),
        };
        resizing = active;
        setInteractive(true);
        place();
        if (!active) rememberDock();
      });
      guardOwnerFrames(win.webContents);
      artifacts.arm();
      win.webContents.session.setDisplayMediaRequestHandler((request,done)=>{
        if(!isOwnerContents(ownerContents)||request.frame!==ownerContents.mainFrame||!request.videoRequested||request.audioRequested)return done({});
        const video=ownerService.takeDisplay();
        done(video?{video}:{});
      });
      const permissions=permissionGuards({isOwnerContents,ownerUrl:()=>ownerContents.getURL(),canShare:()=>ownerService.canShare(),
        canUseCamera:()=>ownerService.canUseCamera(),canUseMicrophone:()=>ownerService.canUseMicrophone()});
      for(const event of ["lock-screen","suspend"]){
        powerMonitor.on(event,ownerService.stopMedia);
        win.once("closed",()=>powerMonitor.off(event,ownerService.stopMedia));
      }
      win.webContents.session.setPermissionRequestHandler(permissions.request);
      win.webContents.session.setPermissionCheckHandler(permissions.check);
      win.webContents.on("render-process-gone",ownerService.close);
      win.once("closed",ownerService.close);
      win.webContents.session.webRequest.onBeforeRequest(
        (details, callback) => {
          callback({ cancel: !allowsRequest(details.url, { artifacts, pictures: mailPictures, development }) });
        },
      );
      win.on("blur", () => {
        stopDrag();
        if (resizing) {
          resizing = false;
          place();
          rememberDock();
        }
      });
      guardExit(win, dialog, ipcMain);
      let tray,quitting=false;
      // The tray mark is transparent, so it takes the ink that shows on the taskbar of the current Windows theme.
      const trayIcon=()=>resolve(root,"public/jarvis-tray-on-"+(nativeTheme.shouldUseDarkColors?"dark":"light")+".ico");
      nativeTheme.on("updated",()=>tray?.setImage(trayIcon()));
      const reveal=()=>{win.show();win.focus();};
      app.on("before-quit",()=>{quitting=true;});
      ipcMain.on("app:background-alerts",(event,value)=>{
        if(!owns(event))return;
        if(value===true&&!tray){
          tray=new Tray(trayIcon());
          tray.setToolTip("Jarvis");
          tray.on("click",reveal);
          tray.setContextMenu(Menu.buildFromTemplate([
            {label:"Open Jarvis",click:reveal},
            {label:"Quit Jarvis and stop alerts",click:()=>app.quit()}
          ]));
        }else if(value===false&&tray){
          if(!win.isVisible())reveal();
          tray.destroy();tray=undefined;
        }
      });
      win.on("close", (event) => {
        if(tray&&!quitting){
          event.preventDefault();
          ownerService.stopMedia();
          win.hide();
        }
        quitting=false;
        stopDrag();
        rememberDock();
      });
      win.on("session-end", rememberDock);
      win.on("closed", () => {
        clearInterval(dragTimer);
        win = undefined;
      });
      screen.on("display-removed", () => place());
      screen.on("display-metrics-changed", () => place());
      place();
      if (development) await win.loadURL("http://127.0.0.1:5178/?native=1");
      else
        await win.loadFile(resolve(root, "dist/index.html"), {
          query: { native: "1" },
        });
      appZoom.apply();
      win.showInactive();
      globalShortcut.register("CommandOrControl+Alt+J", () => {
        setInteractive(true);
        win.show();
        win.focus();
        win.webContents.send("widget:reveal");
      });
    })
    .catch((error) => {
      console.error("Could not start Jarvis widget:", error.message);
      app.quit();
    });
  app.on("will-quit", () => {
    clearInterval(dragTimer);
    globalShortcut.unregisterAll();
  });
  app.on("window-all-closed", () => app.quit());
}
