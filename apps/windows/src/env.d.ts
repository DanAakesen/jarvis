type AppearanceTheme = { id:string; name:string; values:Record<string, string | number | boolean | null> };
/** A value of the Appearance profile. The saved themes (`themes`) are the one list. */
type AppearanceValue = string | number | boolean | null | AppearanceTheme[];
type AppearanceValues = Record<string, AppearanceValue>;
type AppearanceSchema = {type:string | string[]; enum?:string[]; minimum?:number; maximum?:number; pattern?:string};
type AppearanceProfile = { appearance:AppearanceValues; effective:AppearanceValues; options:{
  orbPresets:{id:string;label:string;primary:string}[]; fields:Record<string,AppearanceSchema>;
}};
type Edge = "left" | "right" | "top" | "bottom";
type WidgetSize = { width: number; height: number };
type Placement = {
  anchor: { x: number; y: number };
  side: "left" | "right";
  edge: Edge;
  dragging: boolean;
  resizing: boolean;
  size: WidgetSize | null;
  workArea: { x: number; y: number; width: number; height: number };
  bounds: { x: number; y: number; width: number; height: number };
};
interface Window {
  jarvisWindow?: {
    dictationLanguages:()=>Promise<string[]>;
    startDictation:(id:string,language?:string)=>Promise<void>;
    stopDictation:(id:string,accept:boolean)=>Promise<void>;
    onDictationEvent:(cb:(event:{id:string;type:string;text:string})=>void)=>()=>void;
    prepareCamera:()=>Promise<void>;
    onMediaStop:(cb:()=>void)=>()=>void;
    prepareMicrophone:()=>Promise<{id:string;title:string}|null>;
    startVoice:()=>Promise<void>;
    pcSettings:()=>Promise<PcHostState>;
    changePcSettings:(patch:{controlPaused?:boolean;chrome?:boolean;wakeWord?:boolean})=>Promise<PcHostState>;
    onPcState:(callback:(state:PcHostState)=>void)=>()=>void;
    onPcWake:(callback:(at:string)=>void)=>()=>void;
    stopVoice:()=>Promise<void>;
    voiceFrame:(frame:Record<string,unknown>)=>void;
    onVoiceEvent:(callback:(event:Record<string,unknown>)=>void)=>()=>void;
    readBrowserBookmarks:()=>Promise<import("./chat/BrowserBookmarks").BookmarkSnapshot>;
    panelBrowser:(id:string,action:"share"|"register"|"navigate"|"back"|"forward"|"reload"|"bounds"|"hide"|"close",value?:unknown)=>Promise<void>;
    onPanelBrowser:(cb:(event:{id:string;favicon?:string;operation?:"Reading"|"Interacting"|"Opening"|"";openUrl?:string;closed?:boolean;shared?:boolean;popup?:string;focused?:boolean;url?:string;title?:string;back?:boolean;forward?:boolean;loading?:boolean;error?:string})=>void)=>()=>void;
    openWebLink:(url:string)=>Promise<void>;
    downloadAttachment:(id:string,name:string,size:number)=>Promise<boolean>;
    prepareArtifact:(kind:"html"|"image"|"saved-image"|"attachment",id:string,theme?:{dark:boolean;ink:string;accent:string;surface:string})=>Promise<{url:string;title?:string}>;
    releaseArtifact:(url:string)=>Promise<void>;
    connectWorkspace:(lease:string)=>Promise<void>;
    disconnectWorkspace:(lease:string)=>Promise<void>;
    publishWorkspace:(lease:string,snapshot:import("@jarvis/contracts").WorkspaceSnapshot,surface:"widget"|"desktop")=>Promise<void>;
    acknowledgeWorkspace:(lease:string,id:string,applied:boolean,reason?:string)=>Promise<void>;
    onConnectivity?:(cb:(online:boolean)=>void)=>()=>void;
    onOfflineError?:(cb:()=>void)=>()=>void;
    onWorkspaceEvent:(cb:(event:{type:"ready"|"disconnected"|"command"|"cancel"|"map"|"board"|"now"|"job"|"conversation";started?:boolean;command?:import("@jarvis/contracts").WorkspaceCommand;id?:string;expiresAt?:number;trustedBlobHost?:string})=>void)=>()=>void;
    loadLibraryDrafts:()=>Promise<{lease:string;data:import("./library/useRecovery").Drafts}>;
    storeLibraryDrafts:(lease:string,data:import("./library/useRecovery").Drafts)=>Promise<void>;
    workspace: <T>(operation:string,input?:Record<string,unknown>)=>Promise<T>;
    uploadAttachment:(name:string,bytes:Uint8Array)=>Promise<{id:string;name:string;size:number}>;
    listDisplays:()=>Promise<{id:string;name:string}[]>;
    chooseDisplay:(id:string)=>Promise<void>;
    sendChat:(text:string,revision?:number,attachmentIds?:string[],visual?:{source:"camera"|"screen";frame:string})=>Promise<void>;
    resumeChat:()=>Promise<boolean>;
    stopChat:()=>Promise<void>;
    steerChat:(text:string,revision:number|undefined,id:string|null)=>Promise<{id:string;text:string;at:string}>;
    onChatEvent:(callback:(event:{turnId?:string;name:string;data:Record<string,unknown> | null})=>void)=>()=>void;
    onAuthStage:(cb:(stage:"browser"|"exchanging"|"session"|"signed-in"|"failed")=>void)=>()=>void;
    account: () => Promise<{name:string} | null>;
    signIn: () => Promise<{name:string}>;
    signOut: (all?:boolean) => Promise<void>;
    appearance: (etag?:string) => Promise<{unchanged:true} | {data:AppearanceProfile;etag:string|null}>;
    saveAppearance: (changes:AppearanceValues) => Promise<void>;
    getPlacement: () => Promise<Placement>;
    setFullApp: (value: boolean) => Promise<boolean>;
    titleDrag: (phase:"start"|"move"|"end")=>void;
    reportUnsaved?: (what: string) => void;
    updateState?: () => Promise<boolean>;
    applyUpdate?: () => Promise<boolean>;
    onUpdate?: (cb: (available: boolean) => void) => () => void;
    windowAction: (
      action: "minimize" | "maximize" | "close",
    ) => Promise<boolean>;
    appMenu: (name: "File" | "Edit" | "View" | "Help") => void;
    onMaximized: (callback: (maximized: boolean) => void) => () => void;
    onReturnToWidget: (callback: () => void) => () => void;
    setInteractive: (value: boolean) => void;
    beginDrag: () => void;
    endDrag: () => void;
    resizeWidget: (size: WidgetSize, active: boolean) => void;
    contextMenu: () => void;
    dockTo?: (edge: Edge) => void;
    onPlacement: (callback: (placement: Placement) => void) => () => void;
    onDismiss: (callback: () => void) => () => void;
    backgroundAlerts?:(enabled:boolean)=>void;
    notify:(kind:"reply"|"approval"|"activity"|"reminder"|"clear",id?:string,collapsed?:boolean)=>void;
    onWidgetReply:(cb:(id:string)=>void)=>()=>void;
    onNotificationOpen:(cb:(event:{kind:"reply"|"approval"|"activity"|"reminder";id:string})=>void)=>()=>void;
    onReveal: (callback: () => void) => () => void;
  };
}

/** The app as the PC host: what the owner switched, and what is working right now. */
type PcHostState={controlPaused:boolean;chrome:boolean;wakeWord:boolean;wakeWordModelPath:string|null;installed:boolean;running:boolean;extension:boolean;listening:boolean;connected:boolean};
