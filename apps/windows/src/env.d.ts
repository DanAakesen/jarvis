type AppearanceTheme = { id:string; name:string; values:Record<string, string | number | boolean | null> };
/** A value of the Appearance profile. The saved themes (`themes`) are the one list. */
type AppearanceValue = string | number | boolean | null | AppearanceTheme[];
type AppearanceValues = Record<string, AppearanceValue>;
type AppearanceSchema = {type:string | string[]; enum?:string[]; minimum?:number; maximum?:number; pattern?:string};
type AppearanceProfile = { appearance:AppearanceValues; effective:AppearanceValues; options:{
  orbPresets:{id:string;label:string;primary:string}[]; fields:Record<string,AppearanceSchema>;
}};
type Edge = "left" | "right" | "top" | "bottom";
type ArtifactRect = { x: number; y: number; width: number; height: number };
/** The server's 409 draft_already_sent, validated in the transport. `exact` means this very revision was accepted (`messageId` then
 *  names that message, when the server says); otherwise a newer revision was sent and this text was not stored. A steered message has no turn. */
type DraftAlreadySent = { draftRevision:number; sentRevision:number; exact:boolean; messageId?:string; sessionId?:string; turnId?:string; inThisConversation?:boolean };
/** The server's 409 draft_already_sent with `reason:"superseded_composite"`, validated in the transport: this text was a draft plus the passages written after it, an earlier
 *  revision of the draft (`sentRevision`, message `sentMessageId`, which holds that earlier part only) was already sent and `currentRevision` is the draft that remains. `gap` is the
 *  number of revisions between what was sent and this text: with one, the earlier part is the draft before the last passage; with more, which words the earlier message holds is not known.
 *  Nothing was stored for this request. It is never evidence that this text was sent. */
type DraftSuperseded = { draftRevision:number; sentRevision:number; currentRevision:number; gap:number; sentMessageId:string; sentSessionId?:string };
/** The server's 409 submission_received for one Send or Steer press, validated in the transport against what this app posted, or the owner-scoped lookup of that press (contract ba8fd761e). It proves
 *  the message is stored, never answered (`answered`: a stored answer is located in its original History, never that anything succeeded). `kind` says which route stored it (a lost Steer retried as a Send names "steer"). */
type SubmissionReceived = { submissionId:string; kind:"turn"|"steer"; sessionId:string; messageId:string; sourceTurnId:string; turnId?:string; inThisConversation:boolean; answered?:boolean };
/** One owner-scoped lookup answer: a stored press, or nothing proven (`unknown`: absent, a mismatch, unavailable, stale or unreadable; never a refusal, a resend or a clear). */
type VoiceLookup = { state:"stored"; submissionId:string; kind:string; channel:string; sessionId:string; messageId:string; sourceTurnId:string; root:boolean; outcome:"answer_located"|"undispatched"|"stored_unknown"; answerMessageId?:string; dispatch?:"undispatched" } | { state:"unknown"; why:string };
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
    startVoice:(homeBriefingRef?:{id:string;revision:string})=>Promise<void>;
    pcSettings:()=>Promise<PcHostState>;
    changePcSettings:(patch:{controlPaused?:boolean;chrome?:boolean;wakeWord?:boolean})=>Promise<PcHostState>;
    onPcState:(callback:(state:PcHostState)=>void)=>()=>void;
    onPcWake:(callback:(at:string)=>void)=>()=>void;
    stopVoice:()=>Promise<void>;
    voiceFrame:(frame:Record<string,unknown>)=>void;
    sendVoiceText:(clientMessageId:string,text:string,signal?:{microphoneSuspended?:true;expectedMail?:import("./mail/mail-types").Selection})=>Promise<{status:"accepted";messageId:string}|{status:"rejected";reason:"invalid"|"not_ready"|"busy"|"unavailable"|"conflict"}|{status:"unconfirmed"}>;
    onVoiceEvent:(callback:(event:Record<string,unknown>)=>void)=>()=>void;
    stopVoiceWork:(callId:string,responseId:string)=>Promise<{status:"stopped"|"not_running"|"unconfirmed"}|{status:"rejected";reason:"not_ready"|"invalid"}>;
    readBrowserBookmarks:()=>Promise<import("./chat/BrowserBookmarks").BookmarkSnapshot>;
    panelBrowser:(id:string,action:"share"|"register"|"navigate"|"back"|"forward"|"reload"|"bounds"|"hide"|"close",value?:unknown)=>Promise<void>;
    onPanelBrowser:(cb:(event:{id:string;favicon?:string;operation?:"Reading"|"Interacting"|"Opening"|"";openUrl?:string;reveal?:string;revealUrl?:string;closed?:boolean;shared?:boolean;popup?:string;focused?:boolean;url?:string;title?:string;back?:boolean;forward?:boolean;loading?:boolean;error?:string})=>void)=>()=>void;
    openWebLink:(url:string)=>Promise<void>;
    downloadAttachment:(id:string,name:string,size:number)=>Promise<boolean>;
    prepareArtifact:(kind:"html"|"image"|"saved-image"|"attachment",id:string,theme?:{dark:boolean;ink:string;accent:string;surface:string},version?:number)=>Promise<{url:string;title?:string;version?:number;/** True only when the server itself said which revision it returned. */verified?:boolean}>;
    releaseArtifact:(url:string)=>Promise<void>;
    artifactViews?:{
      open:(input:{id:string;url:string;rect:ArtifactRect;token?:number})=>Promise<{id:string}>;
      place:(input:{id:string;rect:ArtifactRect;visible:ArtifactRect|null;occluded:boolean})=>Promise<boolean>;
      focus:(input:{id:string;direction:"forward"|"back"})=>Promise<boolean>;
      snapshot:(input:{id:string})=>Promise<string|null>;
      restore:(input:{id:string;sig:string;values:unknown[]})=>Promise<boolean>;
      theme:(input:{id:string;theme:{dark:boolean;ink:string;accent:string;surface:string}})=>Promise<boolean>;
      close:(input:{id:string;keep?:boolean;through?:number})=>Promise<{type:"jarvis-state";sig:string;values:unknown[];edited?:number[]}|null>;
      status:(input:{id:string})=>Promise<{exists:boolean;pending:boolean;loaded:boolean;busy:boolean;quiet:number}>;
      onState:(callback:(event:{id:string;state:"loaded"|"failed"|"gone"|"exit-forward"|"exit-back";token?:number})=>void)=>()=>void;
    };
    connectWorkspace:(lease:string)=>Promise<void>;
    disconnectWorkspace:(lease:string)=>Promise<void>;
    publishWorkspace:(lease:string,snapshot:import("@jarvis/contracts").WorkspaceSnapshot,surface:"widget"|"desktop")=>Promise<void>;
    acknowledgeWorkspace:(lease:string,id:string,applied:boolean,reason?:string)=>Promise<void>;
    publishUiNavigation:(lease:string,route:string|null,foreground:boolean)=>Promise<void>;
    acknowledgeUiNavigation:(lease:string,id:string,outcome:"applied"|"unsupported"|"unverified"|"stale"|"cancelled",route?:string,reason?:string)=>Promise<void>;
    onConnectivity?:(cb:(online:boolean)=>void)=>()=>void;
    onOfflineError?:(cb:()=>void)=>()=>void;
    onWorkspaceEvent:(cb:(event:{type:"ready"|"disconnected"|"command"|"cancel"|"ui-ready"|"ui-command"|"ui-cancel"|"map"|"board"|"now"|"settings_changed"|"job"|"conversation"|"mail_send_receipt"|"mail_tool_finished"|"tool_step";itemNames?:string[];incomplete?:boolean;step?:"tool-call-started"|"tool-call-finished"|"failed";toolName?:string;messageId?:string;status?:"opened_unverified"|"partial"|"not_completed";outcomeUnknown?:boolean;started?:boolean;source?:"chat"|"voice";activityId?:string;outcome?:"ok"|"refused"|"error";command?:import("@jarvis/contracts").WorkspaceCommand;navigation?:{commandId:string;route:string};id?:string;expiresAt?:number;delivery?:{id:string;artifactVersion:number};htmlDelivery?:boolean;trustedBlobHost?:string;accountId?:string;receipt?:{sendId:string;status:"queued"|"cancelled"|"sending"|"sent"|"failed"|"uncertain";cancelUntil:string;messageId?:string}})=>void)=>()=>void;
    loadLibraryDrafts:()=>Promise<{lease:string;data:import("./library/useRecovery").Drafts}>;
    storeLibraryDrafts:(lease:string,data:import("./library/useRecovery").Drafts)=>Promise<void>;
    workspace: <T>(operation:string,input?:Record<string,unknown>)=>Promise<T>;
    mail?: (operation:string,input?:Record<string,unknown>)=>Promise<{status:number;body?:unknown;bytes?:Uint8Array;mimeType?:string}>;
    /** The durable local copy of this owner's Mail (`electron/mailbox-blobs.mjs`); a lease from `begin` is needed for the rest. */
    mailbox?: (operation:string,input?:Record<string,unknown>)=>Promise<unknown>;
    mailSave?: (name:string,bytes:Uint8Array)=>Promise<boolean>;
    mailSelect?: (value:{accountId:string;threadId:string;messageId:string;revision:string}|null)=>Promise<void>;
    /** Remote pictures of an opened email: local addresses for them, served without the Jarvis session until `close`. */
    mailPictures?: {open:(urls:string[])=>Promise<{id:string;urls:string[]}>;close:(id:string)=>Promise<void>};
    uploadAttachment:(name:string,bytes:Uint8Array)=>Promise<{id:string;name:string;size:number}>;
    listDisplays:()=>Promise<{kind:"jarvis"|"screen";id:string;name:string}[]>;
    chooseDisplay:(id:string)=>Promise<void>;
    sendChat:(text:string,revision?:number,attachmentIds?:string[],visual?:{source:"camera"|"screen";frame:string},mailSelection?:{accountId:string;threadId:string;messageId:string;revision:string},homeBriefingRef?:{id:string;revision:string},submissionId?:string)=>Promise<void|{draftAlreadySent:DraftAlreadySent}|{draftSuperseded:DraftSuperseded}|{submissionReceived:SubmissionReceived}|{submissionConflict:{submissionId:string}}|{submissionUnproven:true}>;
    resumeChat:()=>Promise<boolean>;
    /** Looks for a Send or Steer press by its own id on the owner's reads after its answer was lost. A hit proves storage only; null proves nothing. */
    findChat:(submissionId:string)=>Promise<{submissionReceived:SubmissionReceived}|null>;
    /** The owner-scoped, read-only lookup of one typed Voice press by its id (contract ba8fd761e): `held` is the original Voice conversation (never the Chat that took over) and, when known, the root. */
    lookupVoice:(submissionId:string,held:{sessionId:string;root?:string})=>Promise<VoiceLookup>;
    stopChat:()=>Promise<void>;
    steerChat:(text:string,revision:number|undefined,id:string|null,explicitTarget?:string,submissionId?:string)=>Promise<{id:string;text:string;at:string}|{draftAlreadySent:DraftAlreadySent}|{draftSuperseded:DraftSuperseded}|{submissionReceived:SubmissionReceived}|{submissionConflict:{submissionId:string}}|{submissionUnproven:true}>;
    onChatEvent:(callback:(event:{turnId?:string;own?:boolean;echo?:"matched"|"absent"|"mismatch";name:string;data:Record<string,unknown> | null})=>void)=>()=>void;
    onAuthStage:(cb:(stage:"browser"|"exchanging"|"session"|"signed-in"|"failed")=>void)=>()=>void;
    account: () => Promise<{name:string} | null>;
    signIn: () => Promise<{name:string}>;
    signOut: (all?:boolean) => Promise<void>;
    appearance: (etag?:string) => Promise<{unchanged:true} | {data:AppearanceProfile;etag:string|null}>;
    saveAppearance: (changes:AppearanceValues) => Promise<void>;
    uploadBackdrop: (name:string,bytes:Uint8Array) => Promise<{revision:string}>;
    backdropImage: (revision:string,keep?:boolean) => Promise<string>;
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
    notify:(kind:"reply"|"approval"|"activity"|"reminder"|"clear",id?:string,collapsed?:boolean,summary?:string)=>void;
    onWidgetReply:(cb:(id:string)=>void)=>()=>void;
    onNotificationOpen:(cb:(event:{kind:"reply"|"approval"|"activity"|"reminder";id:string;decision?:"approve"|"reject";summary?:string})=>void)=>()=>void;
    onReveal: (callback: () => void) => () => void;
  };
  /** The Live call's controls (electron/live-trial-preload.cjs): present in the app, absent in a plain page (a browser, a check page without the preload). */
  jarvisLive?: {
    providePeer:(peer:{createOffer:(options?:{shares:("camera"|"screen")[];reserveVideo?:true})=>Promise<string|{sdp:string;share?:"camera"|"screen";reserveVideo?:true}>;applyAnswer:(sdp:string,options?:{video:boolean})=>Promise<void>;close:()=>void})=>void;
    start:(briefing?:{id:string;revision:string})=>Promise<{status:"started";mode:"live";video:boolean;share?:"camera"|"screen";reserved?:("camera"|"screen")[];sharing?:"taken"|"unavailable"}|{status:"started";mode:"realtime";fallback?:string}|{status:"refused";reason?:string;message?:string}|{status:"busy";mode?:string}|{status:"ended";mode?:string;reason?:string}>;
    stop:()=>Promise<{status:string;mode?:string}>;
    sendText:(clientMessageId:string,text:string,view?:{source:"camera"|"screen";frame:string;generation:number},expectedMail?:import("./mail/mail-types").Selection)=>Promise<{status:"accepted";messageId:string}|{status:"rejected";reason:"invalid"|"not_ready"|"busy"|"unavailable"|"conflict"}|{status:"unconfirmed"}>;
    stopSpeech:()=>Promise<unknown>;
    stopAllWork:()=>Promise<unknown>;
    stopWork:(delegationId:string)=>Promise<unknown>;
    stopRetained:(callId:string)=>Promise<unknown>;
    share:(source:"camera"|"screen",state:"started"|"stopped")=>Promise<unknown>;
    state:()=>Promise<{mode:string;doubts:string[]}>;
    settleFromHistory:()=>Promise<{status:"read"|"unavailable";verdicts:{id:string;status:"saved"|"conflict"|"not_found";messageId?:string;dispatch?:"undispatched"}[];answers?:{messageId:string;answerMessageId:string;sessionId:string}[]}>;
    forget:(clientMessageId:string)=>Promise<unknown>;
    onEvent:(callback:(event:Record<string,unknown>)=>void)=>()=>void;
  };
}

/** The app as the PC host: what the owner switched, and what is working right now. */
type PcHostState={controlPaused:boolean;chrome:boolean;wakeWord:boolean;wakeWordModelPath:string|null;installed:boolean;running:boolean;extension:boolean;listening:boolean;connected:boolean};
