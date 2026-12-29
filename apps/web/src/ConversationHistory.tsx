import { RuntimeTestSelector, type RuntimeTestAvailability } from './RuntimeTestSelector';
import { RuntimeTestConversation } from './RuntimeTestConversation';
import { conversationDraftKey, conversationRecoveryKey, readConversationRecovery, saveConversationRecovery } from './conversation-recovery';
import { copySendDiagnostic, observeSendDiagnostic } from './send-diagnostic';
import { ReviewSummary } from './ReviewSummary';
import { Fragment, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { failureCopy } from '@jarvis/contracts';
import type { PublicClientApplication } from '@azure/msal-browser';
import { useLocation } from 'react-router-dom';
import { TaskWindowLink } from './TaskWindowLink';
import { LivePhrase, ToolCallChip, WorkingCore, type ToolState } from './ToolCallChip';
import { useJarvisActivity } from './activity-context';
import { PHONE_LAYOUT_MEDIA_QUERY } from './Workspace';
import type { PublicConfig } from '../config/public-config';
import { sharedScreenContext, type CameraController, type ScreenShareController } from './screen-sharing';
import { isCameraRequest, isScreenRequest } from './vision-request';
import { visualResultText, type VisualTurnContext } from './visual-context';
import { formatWatchBudget, useVisionWatch } from './vision-watch';
import { ConversationHandle } from './ConversationHandle';
import { ConversationMoreMenu, type MoreMenuAction } from './ConversationMoreMenu';
import { ConversationToast } from './ConversationToast';
import { CameraObservationToast } from './CameraPreview';
import { VoiceControls } from './VoiceControls';
import { useVoiceWorkspace } from './voice-workspace-state';
import { WorkspaceCommandContext } from './workspace-command-state';
import { conversationViewId, useConversationWindow } from './conversation-window-state';
import { MarkdownContent } from './MarkdownContent';
import { useConversationIntents } from './conversation-intents';
import { ComposerAttachments, MessageAttachments, PublicImageConfirmation } from './ChatAttachments';
import { ATTACHMENT_ACCEPT, MAX_ATTACHMENTS, publicPublicationImage, type ChatAttachment } from './chat-attachments';
import { useChatAttachments } from './useChatAttachments';
import { Loader } from './Loader';
import { ShellIcon } from './ShellIcon';
import { StateMessage } from './StateMessage';
import { formatDateTime } from './format/date-time';
import {
  createChatSession,
  loadRuntimeTestAvailability,
  loadActiveChatTurns,
  type RecoverableTurn,
  loadImageArtifactUrl,
  loadConversationHistory,
  sendChatTurn,
  steerChatTurn,
  AlreadyReceived,
  waitForChatSetup,
  type ChatMessage,
  type ChatFoodInvitation,
  type ChatSession,
  type RuntimeTestSession,
  type ConversationHistoryMessage,
  type ConversationHistoryPage,
  type ConversationHistoryToolCall,
} from './conversation-history';

const maxTaskId = 9_223_372_036_854_775_807n;
const missingAccessToken = async (): Promise<string> => {
  throw new Error('Your sign-in needs attention. Try again.');
};

type DictationResult = { isFinal: boolean; 0?: { transcript?: string } };
type DictationResultEvent = Event & { resultIndex: number; results: ArrayLike<DictationResult> };
type DictationErrorEvent = Event & { error: string };
type DictationRecognition = {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onstart: (() => void) | null;
  onresult: ((event: DictationResultEvent) => void) | null;
  onerror: ((event: DictationErrorEvent) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
};
type DictationWindow = Window & {
  SpeechRecognition?: new () => DictationRecognition;
  webkitSpeechRecognition?: new () => DictationRecognition;
};

type QueuedMessage = { recovery?: RecoverableTurn; id: number; text: string; attachments?: ChatAttachment[]; submissionId?: string };
const followThreshold = 32;
/** The iPhone's words for a press the server had already stored. */
const alreadySent = 'This draft was already sent. Nothing was sent twice.';
/** Why files left an unsent message: a stored message of Dan's already holds them. */
const sentEarlier = (names: readonly string[]) =>
  `${names.map((name) => `“${name}”`).join(' and ')} already went with your earlier message`;
const removedFromDraft = (names: readonly string[]) =>
  `Removed from this draft: ${sentEarlier(names)}. Attach ${names.length > 1 ? 'them' : 'it'} again to ask about ${names.length > 1 ? 'them' : 'it'}.`;
const heldBack = (names: readonly string[]) =>
  `Not sent: ${sentEarlier(names)}. Restore this to attach ${names.length > 1 ? 'them' : 'it'} again or send it without.`;

/** The unsent message survives moving between pages in this tab, for its own account; it is never sent anywhere.
 * `holds` names the failed message those words were restored from: one entry, so a failed write cannot separate them. */
function readDraft(key: string): { text: string; holds?: unknown } {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? '') as { text: string; holds?: unknown };
    if (typeof saved.text === 'string') return saved;
  } catch { /* Nothing readable was saved. */ }
  return { text: '' };
}

function writeDraft(key: string, text: string, holds: number | undefined) {
  try {
    if (text) sessionStorage.setItem(key, JSON.stringify({ text, holds }));
    else sessionStorage.removeItem(key);
  } catch { /* The draft then lasts only while the page is open. */ }
}

function ConversationIcon({ name }: { name: 'screen' | 'camera' | 'send' | 'latest' | 'attach' | 'microphone' | 'stop' }) {
  const common = { 'aria-hidden': true as const, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const };
  switch (name) {
    case 'screen':
      return <svg {...common}><rect x="3" y="4" width="18" height="13" rx="2" /><path d="M8 21h8m-4-4v4" /></svg>;
    case 'camera':
      return <svg {...common}><path d="M4 7h3l2-3h6l2 3h3a2 2 0 0 1 2 2v10H2V9a2 2 0 0 1 2-2Z" /><circle cx="12" cy="12" r="3" /></svg>;
    case 'send':
      return <svg {...common}>
        <path className="composer-send-trail" pathLength={1} d="M2.5 16.5h4M5.5 20.5h3" />
        <path d="M21 3 14.5 21l-3.7-7.8L3 9.5 21 3ZM10.8 13.2 21 3" />
      </svg>;
    case 'latest':
      return <svg {...common}><path d="M12 5v14m-6-6 6 6 6-6" /></svg>;
    case 'attach':
      return <svg {...common}><path d="m20 11.5-7.8 7.8a5 5 0 0 1-7.1-7.1l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4l7.8-7.8" /></svg>;
    case 'stop':
      return <svg {...common}><rect x="5" y="5" width="14" height="14" rx="2" /></svg>;
    case 'microphone':
      return <svg {...common}><rect x="9" y="2" width="6" height="13" rx="3" /><path d="M5 10v2a7 7 0 0 0 14 0v-2m-7 9v3m-4 0h8" /></svg>;
  }
}

type FailedTurn = QueuedMessage & {
  messageId?: string;
  error: string;
  partialReply: string;
  acknowledgment: string;
};

function relativeTime(at: string, now: number): string {
  const seconds = Math.round((Date.parse(at) - now) / 1000);
  const formatter = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
  if (Math.abs(seconds) < 60) return formatter.format(seconds, 'second');
  if (Math.abs(seconds) < 3600) return formatter.format(Math.round(seconds / 60), 'minute');
  if (Math.abs(seconds) < 86400) return formatter.format(Math.round(seconds / 3600), 'hour');
  return formatter.format(Math.round(seconds / 86400), 'day');
}

function asHistoryMessage(message: ChatMessage, attachments?: ChatAttachment[]): ConversationHistoryMessage {
  return {
    ...message,
    ...(attachments?.length ? { attachments } : {}),
    channel: 'chat',
    language: 'en',
    interrupted: false,
    voiceMinutes: null,
    toolCalls: [],
  };
}

function mergeMessages(current: ConversationHistoryMessage[], incoming: ConversationHistoryMessage[]) {
  const messages = new Map(current.map((message) => [message.id, message]));
  for (const message of incoming) messages.set(message.id, message);
  return [...messages.values()].sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }));
}

/** A stream copy never replaces a shown row: a replayed one can hold less than history already gave it. */
function addStreamed(current: ConversationHistoryMessage[], message: ConversationHistoryMessage) {
  return current.some((shown) => shown.id === message.id) ? current : mergeMessages(current, [message]);
}

/** The lower of two message ids, ignoring an absent one. */
function olderId(a: string | null | undefined, b: string | null | undefined) {
  return !a || (b && BigInt(b) < BigInt(a)) ? b : a;
}

/** Rows still to read back: those older than `before`, down to and including `through`. `since` is the newest row read
 * before this span's read began. */
interface UnreadSpan { before: string; through: string; since: string | null }

/** A reply newer than `since` ends a turn whose rows may have been read while it ran, so reading reaches back to it. */
function reachEndedTurns(page: ConversationHistoryPage, since: string | null, through: string | null | undefined) {
  if (since === null) return through;
  return page.messages.reduce((reach, row) => row.replyToTurnId && BigInt(row.id) > BigInt(since)
    ? olderId(reach, row.replyToTurnId) : reach, through);
}

function validTaskId(value: string | null): value is string {
  return value !== null && /^[1-9]\d{0,18}$/.test(value) && BigInt(value) <= maxTaskId;
}

function ConversationImageArtifact({
  getAccessToken,
  config,
  artifactId,
}: {
  getAccessToken: () => Promise<string>;
  config: PublicConfig;
  artifactId: string;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    void loadImageArtifactUrl(getAccessToken, config, artifactId, controller.signal)
      .then((imageUrl) => {
        if (active) setUrl(imageUrl);
      })
      .catch(() => {
        if (active && !controller.signal.aborted) setUnavailable(true);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [artifactId, getAccessToken, config]);

  if (unavailable) return <span role="status">Generated image is unavailable.</span>;
  if (!url) return <StateMessage variant="loading" loaderVariant="image" message="Loading generated image" />;
  return (
    <figure className="message-artifact">
      <img src={url} alt="Generated image" loading="lazy" />
      <figcaption>Generated image</figcaption>
    </figure>
  );
}

function isSharedBrowserRequest(text: string) {
  return /\b(?:do|act|use|fill|complete|submit|book|buy|purchase|send|delete|choose|select|find|search|compare|open|click|type|enter|apply)\b.{0,80}\b(?:here|this|that|it|these|those)\b|\b(?:here|this|that|it|these|those)\b.{0,80}\b(?:do|act|use|fill|complete|submit|book|buy|purchase|send|delete|choose|select|find|search|compare|open|click|type|enter|apply)\b/iu.test(text);

}

export function ConversationHistory({
  client,
  getAccessToken,
  config,
  historyRefresh = 0,
  children,
  screenShare,
  camera,
  composerVisible = true,
  phone = false,
}: {
  client: PublicClientApplication;
  getAccessToken?: () => Promise<string>;
  config: PublicConfig;
  historyRefresh?: number;
  children?: ReactNode;
  screenShare?: ScreenShareController;
  camera?: CameraController;
  phone?: boolean;
  composerVisible?: boolean;
}) {
  const tokenProvider = getAccessToken ?? missingAccessToken;
  const { onVoiceActiveChange } = useVoiceWorkspace();
  const conversationIntents = useConversationIntents();
  const [messages, setMessages] = useState<ConversationHistoryMessage[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>();
  const [loading, setLoading] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const [historyErrorId, setHistoryErrorId] = useState(0);
  const [historyErrorSource, setHistoryErrorSource] = useState<'latest' | 'older'>('latest');
  const [reload, setReload] = useState(0);
  const [reattach, setReattach] = useState(0);
  const [session, setSession] = useState<ChatSession | null>(null);
  const [runtimeSelectorOpen, setRuntimeSelectorOpen] = useState(false);
  const [runtimeAvailability, setRuntimeAvailability] = useState<RuntimeTestAvailability>({});
  const [runtimeAvailabilityError, setRuntimeAvailabilityError] = useState('');
  const [runtimeChecking, setRuntimeChecking] = useState(false);
  const [runtimeCheck, setRuntimeCheck] = useState(0);
  const [testSession, setTestSession] = useState<RuntimeTestSession | null>(null);
  const refreshRuntimeAvailability = () => {
    setRuntimeChecking(true);
    setRuntimeAvailability({});
    setRuntimeAvailabilityError('');
    setRuntimeCheck(value => value + 1);
  };
  useEffect(() => {
    if (!runtimeSelectorOpen) return;
    const controller = new AbortController();
    void loadRuntimeTestAvailability(tokenProvider, config, controller.signal).then(value => {
      if (!controller.signal.aborted) setRuntimeAvailability(value);
    }).catch(() => {
      if (!controller.signal.aborted) setRuntimeAvailabilityError('Could not check runtime availability. Try checking again.');
    }).finally(() => { if (!controller.signal.aborted) setRuntimeChecking(false); });
    return () => controller.abort();
  }, [config, runtimeSelectorOpen, runtimeCheck, tokenProvider]);
  // JarvisPage keys this chat by the active account but remounts it only when it next renders, and replies can
  // still arrive until then. Its rows, pending messages and requests stay with the account it was mounted for.
  const accountId = useCallback(() => client.getActiveAccount?.()?.homeAccountId ?? 'owner', [client]);
  const [owner] = useState(accountId);
  const isOwner = useCallback(() => accountId() === owner, [accountId, owner]);
  const ownerToken = useCallback(async () => {
    const assertOwner = () => { if (!isOwner()) throw new Error('The signed-in account changed.'); };
    assertOwner();
    const token = await tokenProvider();
    // The account can change while the token is on its way.
    assertOwner();
    return token;
  }, [isOwner, tokenProvider]);
  const sessionSetup = useRef<{ controller: AbortController; promise: Promise<ChatSession> } | null>(null);
  const ensureChatSession = useCallback((): Promise<ChatSession> => {
    if (session) return Promise.resolve(session);
    if (sessionSetup.current) return sessionSetup.current.promise;
    const controller = new AbortController();
    const promise = createChatSession(ownerToken, config, controller.signal).then((created) => {
      controller.signal.throwIfAborted();
      setSession(created);
      return created;
    }).catch((error: unknown) => {
      if (sessionSetup.current?.controller === controller) sessionSetup.current = null;
      throw error;
    });
    sessionSetup.current = { controller, promise };
    return promise;
  }, [config, session, ownerToken]);
  useEffect(() => () => { sessionSetup.current?.controller.abort(); sessionSetup.current = null; }, []);

  const { latestActivity, workText } = useJarvisActivity();
  // Tools used in the current chat turn, collected from runtime activity as they start and finish.
  const [liveTools, setLiveTools] = useState<{ id: string; tool: string; state: ToolState }[]>([]);
  const [seenActivity, setSeenActivity] = useState(latestActivity);
  if (latestActivity !== seenActivity) {
    setSeenActivity(latestActivity);
    if (latestActivity?.source === 'chat' &&
        (latestActivity.type === 'tool-call-started' || latestActivity.type === 'tool-call-finished')) {
      const event = latestActivity;
      setLiveTools((current) => {
        const state: ToolState = event.type === 'tool-call-started' ? 'running' : event.outcome;
        return current.some((tool) => tool.id === event.activityId)
          ? current.map((tool) => tool.id === event.activityId ? { ...tool, state } : tool)
          : [...current, { id: event.activityId, tool: event.toolName, state }].slice(-12);
      });
    }
  }
  const [sending, setSending] = useState(false);
  const recoveryKey = conversationRecoveryKey(config.backendUrl, owner);
  const draftKey = conversationDraftKey(config.backendUrl, owner);
  const [saved] = useState(() => readDraft(draftKey));
  const [draft, setDraft] = useState(saved.text);
  const draftValue = useRef(draft);
  const [recovered] = useState(() => readConversationRecovery(recoveryKey));
  const [queue, setQueue] = useState<QueuedMessage[]>(recovered.queue);
  const [queuePaused, setQueuePaused] = useState(recovered.queue.length > 0);
  const [recoveryUnavailable, setRecoveryUnavailable] = useState(false);
  const [activeMessage, setActiveMessage] = useState<QueuedMessage | null>(null);
  /** Corrections sent to the running reply that the server has not confirmed yet. */
  const [steers, setSteers] = useState<QueuedMessage[]>([]);
  const [failedTurns, setFailedTurns] = useState<FailedTurn[]>(recovered.failedTurns);
  const failedRef = useRef(failedTurns);
  const queueRef = useRef(queue);
  // The restored message the composer still holds, only if the record agrees: either write can have failed.
  const [held, setHeld] = useState(() => recovered.failedTurns.find((turn) =>
    turn.id === saved.holds && turn.text === saved.text && !turn.messageId)?.id);
  const heldRef = useRef(held);
  /** The failed message whose words were put back and not edited since. Its files are compared when that matters. */
  const hold = useCallback((id?: number) => {
    heldRef.current = id;
    setHeld(id);
  }, []);
  const editDraft = (value: string) => {
    if (value !== draftValue.current) hold();
    draftValue.current = value;
    setDraft(value);
  };
  /** The message the running reply answers. */
  const turnRoot = useRef<string | null>(null);
  useLayoutEffect(() => {
    failedRef.current = failedTurns;
    queueRef.current = queue;
    const pending = activeMessage ? [activeMessage, ...steers] : steers;
    const unavailable = !saveConversationRecovery(recoveryKey, { queue, failedTurns, pending });
    let active = true;
    queueMicrotask(() => { if (active) setRecoveryUnavailable(unavailable); });
    return () => { active = false; };
  }, [activeMessage, failedTurns, queue, recoveryKey, steers]);
  const [streamedText, setStreamedText] = useState('');
  const [streamedAcknowledgment, setStreamedAcknowledgment] = useState('');
  const [foodInvitation, setFoodInvitation] = useState<ChatFoodInvitation | null>(null);
  useEffect(() => {
    if (!foodInvitation) return;
    const timer = setTimeout(() => setFoodInvitation(null), Math.max(0, Date.parse(foodInvitation.expiresAt) - Date.now()));
    return () => clearTimeout(timer);
  }, [foodInvitation]);
  const [turnError, setTurnError] = useState('');
  const watchToken = useCallback(() => tokenProvider(), [tokenProvider]);
  const screenWatch = useVisionWatch(config, watchToken, screenShare, 'screen', session?.id ?? null, setTurnError);
  const [steering, setSteering] = useState(false);
  const [voiceActive, setVoiceActive] = useState(false);
  const stopCamera = camera?.stop;
  const cameraStopped = useCallback((message: string) => { stopCamera?.(); setTurnError(message); }, [stopCamera]);
  const refreshCameraObservations = useCallback(() => setReload(value => value + 1), []);
  const cameraWatch = useVisionWatch(config, watchToken, camera, 'camera', voiceActive ? null : session?.id ?? null, cameraStopped, refreshCameraObservations);
  useEffect(() => {
    if (!camera?.sharing || voiceActive || session) return;
    let cancelled = false;
    void ensureChatSession().catch(() => {
      if (!cancelled) cameraStopped('Video could not connect. Enable video to retry.');
    });
    return () => { cancelled = true; };
  }, [camera?.sharing, cameraStopped, ensureChatSession, session, voiceActive]);
  const [dictating, setDictating] = useState(false);
  const [dictationError, setDictationError] = useState('');
  const dictationRecognition = useRef<DictationRecognition | null>(null);
  const dictationStopRequested = useRef(false);
  const voiceStart = useRef<(() => void) | null>(null);
  const [voiceRefresh, setVoiceRefresh] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [atLatest, setAtLatest] = useState(true);
  const conversationWindow = useConversationWindow();
  // The rotating invitation is for an empty start; once Dan has written, it stays away.
  const [hasSent, setHasSent] = useState(false);
  // Counts accepted messages; the send icon takes off again on each one.
  const [sentCount, setSentCount] = useState(0);
  const workspaceCommands = useContext(WorkspaceCommandContext);
  const { key: locationKey, pathname: locationPath } = useLocation();
  const seenLocationKey = useRef(locationKey);
  const input = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const dragDepth = useRef(0);
  const [fileDrag, setFileDrag] = useState(false);
  const attachments = useChatAttachments(ownerToken, config);
  const { ready: readyFiles, uploading: uploadingFiles, take: takeFiles, restore: restoreFiles, discard: discardFiles, add: addFiles, isEmpty: noFiles,
    clearProblems: clearFileProblems } = attachments;
  const transcript = useRef<HTMLDivElement>(null);
  const followedTranscript = useRef<HTMLDivElement | null>(null);
  const inputBar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const textarea = input.current;
    const send = inputBar.current?.querySelector<HTMLButtonElement>('.composer-send');
    if (!phone || !composerVisible || voiceActive || !textarea || !send) return;
    return observeSendDiagnostic(textarea, send);
  }, [phone, composerVisible, voiceActive]);
  const followLatest = useRef(true);
  const wasBusy = useRef(false);
  const hasFocusedInput = useRef(false);
  const newestRead = useRef<string | null>(null);
  /** The turn that just ended, until history has read its rows back. */
  const unreadTurn = useRef<string | null>(null);
  const unreadSpans = useRef<UnreadSpan[]>([]);
  /** The cursor below the oldest row read; null once the first message is reached, undefined before any read. */
  const oldestCursor = useRef<string | null>(undefined);
  // "Load older" continues below the oldest row read.
  const reachedBack = useCallback((cursor: string | null) => {
    oldestCursor.current = oldestCursor.current === null || cursor === null ? null : olderId(oldestCursor.current, cursor);
    setNextCursor(oldestCursor.current);
  }, []);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  /** Each turn's final reply, as history has shown it. */
  const answered = useRef(new Map<string, ConversationHistoryMessage>());
  const releaseFiles = attachments.release;
  const holdsExactFiles = attachments.holdsExactly;
  /** A press the server holds is no longer unsent, nor are its words if the composer still holds them unchanged. */
  const settle = useCallback((rows: readonly Pick<ConversationHistoryMessage, 'id' | 'submissionId' | 'submissionKind'>[]) => {
    const stored = new Map(rows.flatMap((row) => row.submissionId ? [[row.submissionId, row] as const] : []));
    const receipt = (turn: FailedTurn) => !turn.messageId && turn.submissionId ? stored.get(turn.submissionId) : undefined;
    const sent = failedRef.current.filter(receipt);
    if (!sent.length) return;
    const restored = sent.find((turn) => turn.id === heldRef.current);
    if (restored) {
      hold();
      // With a file added or removed since, what is in the composer is a new draft.
      const files = (restored.attachments ?? []).map((file) => file.id);
      if (holdsExactFiles(files)) {
        draftValue.current = '';
        setDraft('');
        // It was sent as it stands, so its files leave with its words and nothing needs saying.
        releaseFiles(files);
      }
    }
    setFailedTurns((current) => current.flatMap((turn) => {
      const row = receipt(turn);
      if (!row) return [turn];
      // Until the reply is read the warning stays under the stored message. A correction has no reply of its own,
      // and a turn being followed now needs no warning.
      return row.submissionKind === 'turn' && row.id !== turnRoot.current ? [{ ...turn, messageId: row.id }] : [];
    }));
  }, [hold, holdsExactFiles, releaseFiles]);
  /** A stored message owns its uploads: no other unsent message may carry them. One that did is kept for Dan instead
   * of being sent, changed, without him. The same press keeps them, so an exact retry stays exact. */
  const releaseStored = useCallback((rows: readonly ConversationHistoryMessage[]) => {
    const owners = new Map(rows.flatMap((row) =>
      (row.attachments ?? []).map((file) => [file.id, row.submissionId] as const)));
    if (!owners.size) return;
    // `settle` has taken the files of a message that was simply sent, so a chip still here is one Dan meant to send.
    releaseFiles([...owners.keys()], removedFromDraft);
    const withhold = (turn: QueuedMessage): FailedTurn | null => {
      const taken = (turn.attachments ?? []).filter((file) => owners.has(file.id) &&
        !(turn.submissionId !== undefined && owners.get(file.id) === turn.submissionId));
      if (!taken.length) return null;
      return {
        ...turn, attachments: turn.attachments!.filter((file) => !taken.includes(file)),
        // Without them it is another message, so another press.
        submissionId: crypto.randomUUID(),
        error: heldBack(taken.map((file) => file.name)), partialReply: '', acknowledgment: '',
      };
    };
    const held = queueRef.current.flatMap((turn) => withhold(turn) ?? []);
    if (held.length) {
      setQueue((current) => current.filter((turn) => !held.some((entry) => entry.id === turn.id)));
      if (held.length === queueRef.current.length) setQueuePaused(false);
    }
    setFailedTurns((current) => {
      const next = current.map((turn) => (turn.messageId ? null : withhold(turn)) ?? turn);
      const added = held.filter((entry) => !current.some((turn) => turn.id === entry.id));
      return added.length || next.some((turn, index) => turn !== current[index]) ? [...next, ...added] : current;
    });
  }, [releaseFiles]);
  const showPage = useCallback((page: ConversationHistoryPage) => {
    for (const row of page.messages) if (row.replyToTurnId) answered.current.set(row.replyToTurnId, row);
    setMessages((current) => mergeMessages(current, page.messages));
    settle(page.messages);
    releaseStored(page.messages);
    // A turn whose outcome this tab lost is settled once history holds its final reply.
    setFailedTurns((current) => current.some((turn) => turn.messageId && answered.current.has(turn.messageId))
      ? current.filter((turn) => !turn.messageId || !answered.current.has(turn.messageId)) : current);
  }, [settle, releaseStored]);
  // A history page is cut at 8 MiB, so the latest one promises no particular row.
  const readHistory = useCallback(async () => {
    const read = async (before?: string) => {
      const page = await loadConversationHistory(ownerToken, config, before);
      if (mounted.current) {
        showPage(page);
        reachedBack(page.nextCursor);
      }
      return page;
    };
    const shown = newestRead.current;
    const turn = unreadTurn.current;
    const latest = await read();
    if (!mounted.current) return;
    setHistoryError('');
    // Read back to the rows already shown and an ended turn; a first read, to what its newest reply answered.
    const through = reachEndedTurns(latest, shown, olderId(shown ? String(BigInt(shown) + 1n)
      : [...latest.messages].reverse().find((message) => message.replyToTurnId)?.replyToTurnId, turn));
    if (through && latest.nextCursor && BigInt(latest.nextCursor) > BigInt(through)) {
      unreadSpans.current.unshift({ before: latest.nextCursor, through, since: shown });
    }
    // An empty conversation is joined up to id 0, so whatever arrives later is read back to its start.
    newestRead.current = latest.messages.at(-1)?.id ?? shown ?? (latest.nextCursor ? null : '0');
    if (unreadTurn.current === turn) unreadTurn.current = null;
    // A span shrinks as its pages arrive, so an interrupted read resumes without asking for them again.
    for (let span = unreadSpans.current[0]; span; span = unreadSpans.current[0]) {
      const page = await read(span.before);
      if (!mounted.current) return;
      const reach = reachEndedTurns(page, span.since, span.through) ?? span.through;
      if (!page.nextCursor || BigInt(page.nextCursor) <= BigInt(reach)) unreadSpans.current.shift();
      else if (BigInt(page.nextCursor) < BigInt(span.before)) {
        unreadSpans.current[0] = { ...span, before: page.nextCursor, through: reach };
      } else throw new Error('Jarvis returned an invalid conversation history response.');
    }
  }, [ownerToken, config, showPage, reachedBack]);
  const historyRead = useRef<Promise<void> | null>(null);
  const historyAgain = useRef(false);
  /** One history read runs at a time. A refresh asked for meanwhile is one more pass by it, so no page is read twice. */
  const syncHistory = useCallback(() => {
    historyAgain.current = true;
    historyRead.current ??= (async () => {
      try {
        while (historyAgain.current && mounted.current) {
          historyAgain.current = false;
          // A refresh asked for while a read was failing is its retry.
          await readHistory().catch((error: unknown) => { if (!historyAgain.current) throw error; });
        }
      } finally {
        historyRead.current = null;
      }
    })();
    return historyRead.current;
  }, [readHistory]);
  /** The reply of a turn whose replay was evicted, found by the chat's own history read. */
  const findReply = useCallback(async (sessionId: string, turnId: string) => {
    await historyRead.current?.catch(() => undefined);
    const below = oldestCursor.current;
    // A reply or question not read yet: read back to the turn. A read that already showed the reply refreshed its rows.
    if (!answered.current.has(turnId) || (below && BigInt(below) > BigInt(turnId))) {
      unreadTurn.current = olderId(unreadTurn.current, turnId) ?? turnId;
      await syncHistory().catch(() => undefined);
    }
    const reply = answered.current.get(turnId);
    if (reply?.sessionId !== sessionId) return undefined;
    const { id, role, text, model, at } = reply;
    return { id, sessionId, role, text, model, at };
  }, [syncHistory]);
  const nextQueueId = useRef(Math.max(0, ...recovered.queue.map(item => item.id), ...recovered.failedTurns.map(item => item.id)));
  // Uploads that have been part of a send, or came back from a saved message. They are never deleted from here.
  const sentFiles = useRef(new Set([...recovered.queue, ...recovered.failedTurns]
    .flatMap((turn) => turn.attachments ?? []).map((file) => file.id)));
  /** The server already had this press. Say so beside Dan's words until history shows how it was answered. */
  const noteReceived = useCallback((turn: QueuedMessage, sourceTurnId: string) => {
    setFailedTurns((current) => [...current, { ...turn, error: alreadySent, partialReply: '', acknowledgment: '' }]);
    unreadTurn.current ??= sourceTurnId;
    setReload((value) => value + 1);
  }, []);
  const turnInFlight = useRef(false);
  useEffect(() => { writeDraft(draftKey, draft, held); }, [draftKey, draft, held]);
  const dismissHistoryError = useCallback(() => setHistoryError(''), []);
  const turnController = useRef<AbortController | null>(null);
  const steeringWrite = useRef(Promise.resolve());
  const turnSession = useRef<ChatSession | null>(null);

  useEffect(() => () => { turnController.current?.abort(); }, []);
  const lastMessageId = messages.at(-1)?.id;
  const windowed = conversationWindow !== null || messages.length > 0 || sending || queue.length > 0 || failedTurns.length > 0 || activeMessage !== null || Boolean(turnError);
  const hosted = windowed && conversationWindow !== null;
  const setConversationAvailable = conversationWindow?.setAvailable;
  const setComposerHeight = conversationWindow?.setComposerHeight;
  useLayoutEffect(() => {
    const bar = inputBar.current;
    if (!bar || !setComposerHeight) return;
    if (!composerVisible) { setComposerHeight(0); return; }
    if (voiceActive) return;
    const measure = () => setComposerHeight(bar.offsetHeight);
    measure();
    if (typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    return () => observer.disconnect();
  }, [setComposerHeight, voiceActive, composerVisible]);
  useLayoutEffect(() => {
    if (!composerVisible && document.activeElement === input.current) input.current?.blur();
  }, [composerVisible]);
  useLayoutEffect(() => { setConversationAvailable?.(windowed); }, [setConversationAvailable, windowed]);
  useLayoutEffect(() => () => { setConversationAvailable?.(false); }, [setConversationAvailable]);
  const updateVoiceActive = useCallback((active: boolean) => {
    setVoiceActive(active);
    onVoiceActiveChange(active);
  }, [onVoiceActiveChange]);
  const stopDictation = useCallback(() => {
    const recognition = dictationRecognition.current;
    dictationRecognition.current = null;
    setDictating(false);
    recognition?.abort();
  }, []);
  // A chat hidden for another account drops its voice controls; end what they and dictation started.
  const hidden = !isOwner();
  useLayoutEffect(() => {
    if (!hidden) return;
    queueMicrotask(() => {
      stopDictation();
      updateVoiceActive(false);
    });
  }, [hidden, stopDictation, updateVoiceActive]);
  const toggleDictation = () => {
    if (dictationRecognition.current) {
      if (!dictationStopRequested.current) {
        dictationStopRequested.current = true;
        dictationRecognition.current.stop();
      }
      return;
    }
    const Recognition = (window as DictationWindow).SpeechRecognition ??
      (window as DictationWindow).webkitSpeechRecognition;
    if (!Recognition) {
      setDictationError("Dictation isn't supported in this browser.");
      return;
    }
    dictationStopRequested.current = false;
    setDictationError('');
    setDictating(true);
    const startRecognition = () => {
      const recognition = new Recognition();
      dictationRecognition.current = recognition;
      recognition.lang = navigator.language || 'en-US';
      recognition.continuous = true;
      recognition.interimResults = true;
      let base = draftValue.current;
      let rendered = base;
      let seenResults = 0;
      let firstResult = 0;
      recognition.onresult = (event) => {
        if (dictationRecognition.current !== recognition) return;
        // A typed edit or Send owns the draft. Never overwrite it with a replay
        // of results already displayed; new segments can still be dictated.
        if (draftValue.current !== rendered) {
          base = draftValue.current;
          firstResult = seenResults;
        }
        // Interim entries can disappear. Their indexes are then available for
        // new speech, so do not keep suppressing indexes beyond this snapshot.
        firstResult = Math.min(firstResult, event.results.length);
        seenResults = event.results.length;
        const parts: string[] = [];
        for (let index = firstResult; index < event.results.length; index += 1) {
          const text = event.results[index]?.[0]?.transcript?.trim();
          if (text) parts.push(text);
        }
        const text = parts.join(' ');
        // Results are a session snapshot: replace interim hypotheses instead of
        // appending them again when they become final or are replayed.
        rendered = `${base}${base && text && !/\s$/u.test(base) ? ' ' : ''}${text}`.slice(0, 20_000);
        editDraft(rendered);
      };
      recognition.onerror = (event) => {
        if (dictationRecognition.current !== recognition) return;
        // Silence is normal while toggled on. Explicit stop can emit aborted
        // before its final result; retain ownership until end in both cases.
        if (event.error === 'no-speech' || (dictationStopRequested.current && event.error === 'aborted')) return;
        dictationRecognition.current = null;
        setDictating(false);
        setDictationError(event.error === 'not-allowed' || event.error === 'service-not-allowed'
          ? 'Microphone permission was denied. Allow access and try Dictate again.'
          : 'Dictation could not start. Check microphone access and try again.');
        recognition.abort();
      };
      recognition.onend = () => {
        if (dictationRecognition.current !== recognition) return;
        dictationRecognition.current = null;
        if (dictationStopRequested.current) {
          setDictating(false);
        } else {
          // Browsers can end even continuous recognition during a pause. A new
          // instance isolates its result indexes and ignores late old callbacks.
          startRecognition();
        }
      };
      try {
        recognition.start();
      } catch {
        dictationRecognition.current = null;
        setDictating(false);
        setDictationError('Dictation could not start. Check microphone access and try again.');
      }
    };
    startRecognition();
  };
  const registerVoiceStart = useCallback((start: (() => void) | null) => {
    voiceStart.current = start ? () => {
      stopDictation();
      start();
    } : null;
  }, [stopDictation]);
  const dictationAvailable = Boolean((window as DictationWindow).SpeechRecognition ??
    (window as DictationWindow).webkitSpeechRecognition);

  useEffect(() => () => {
    const recognition = dictationRecognition.current;
    dictationRecognition.current = null;
    recognition?.abort();
  }, []);
  useLayoutEffect(() => {
    const textarea = input.current;
    if (!textarea || voiceActive) return;
    const grow = () => {
      textarea.style.height = 'auto';
      textarea.style.height = `${Math.min(textarea.scrollHeight, 160)}px`;
    };
    grow();
    if (typeof ResizeObserver !== 'function') return;
    let width = textarea.getBoundingClientRect().width;
    const observer = new ResizeObserver(() => {
      const nextWidth = textarea.getBoundingClientRect().width;
      if (nextWidth === width) return;
      width = nextWidth;
      grow();
    });
    observer.observe(textarea);
    return () => observer.disconnect();
  }, [draft, voiceActive]);

  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState !== 'hidden') setNow(Date.now());
    }, 30_000);
    return () => clearInterval(timer);
  }, []);

  useLayoutEffect(() => {
    const element = transcript.current;
    if (!element || !hosted || (phone && !voiceActive)) return;
    // A mask on the scrollport prevents bubble backdrops from sampling the room.
    // Apply the same viewport-aligned fade to painted items instead.
    let positions: { item: HTMLElement; top: number; bottom: number }[] = [];
    const update = () => {
      const scroll = element.scrollTop;
      for (const { item, top, bottom } of positions) {
        if (top - scroll < 64 && bottom - scroll > -64) {
          item.style.setProperty('--transcript-fade-start', `${scroll - top + 16}px`);
          item.dataset.transcriptFade = '';
        } else if (item.hasAttribute('data-transcript-fade')) {
          delete item.dataset.transcriptFade;
          item.style.removeProperty('--transcript-fade-start');
        }
      }
    };
    const measure = () => {
      const top = element.getBoundingClientRect().top;
      const scroll = element.scrollTop;
      const items = Array.from(element.querySelectorAll<HTMLElement>('.conversation-message, :scope > :not(.conversation-messages):not(:has(.conversation-message))'));
      positions = items.map(item => {
        const rect = item.getBoundingClientRect();
        return { item, top: rect.top - top + scroll, bottom: rect.bottom - top + scroll };
      });
      update();
    };
    let frame = 0;
    const trackEntrance = () => {
      const entering = element.getAnimations?.({ subtree: true }).some(animation =>
        'animationName' in animation && animation.animationName === 'conversation-enter' && animation.playState === 'running');
      if (entering) measure();
      else update();
      frame = entering ? requestAnimationFrame(trackEntrance) : 0;
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(trackEntrance);
    };
    const animationChanged = (event: AnimationEvent) => {
      if (event.animationName !== 'conversation-enter') return;
      measure();
      schedule();
    };
    element.addEventListener('animationstart', animationChanged);
    element.addEventListener('animationend', animationChanged);
    element.addEventListener('animationcancel', animationChanged);
    element.addEventListener('scroll', schedule, { passive: true });
    const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
    const watchChildren = () => {
      resize?.disconnect();
      resize?.observe(element);
      for (const child of element.children) resize?.observe(child);
      measure();
    };
    watchChildren();
    const mutation = new MutationObserver(watchChildren);
    mutation.observe(element, { childList: true, subtree: true, characterData: true });
    window.addEventListener('resize', measure);
    return () => {
      element.removeEventListener('scroll', schedule);
      element.removeEventListener('animationstart', animationChanged);
      element.removeEventListener('animationend', animationChanged);
      element.removeEventListener('animationcancel', animationChanged);
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', measure);
      resize?.disconnect();
      mutation.disconnect();
    };
  }, [hosted, conversationWindow?.element, phone, voiceActive]);

  useLayoutEffect(() => {
    // Follow new content only while Dan is reading the latest message; scrolling up keeps his place.
    // A newly mounted window (first history or reopened after Close) starts at the latest message.
    const element = transcript.current;
    if (!element || (!followLatest.current && element === followedTranscript.current)) return;
    followedTranscript.current = element;
    followLatest.current = true;
    element.scrollTop = element.scrollHeight;
  }, [lastMessageId, streamedText, foodInvitation, sending, queue.length, failedTurns.length, voiceActive, loading, conversationWindow?.element]);

  useLayoutEffect(() => {
    const element = transcript.current;
    if (!element) return;
    const follow = () => {
      if (followLatest.current) element.scrollTop = element.scrollHeight;
    };
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(follow) : null;
    // The transcript box keeps its size while a reply grows inside it, so watch the messages too.
    const watched = new Set<Element>();
    const watchChildren = () => {
      if (!observer) return;
      for (const child of Array.from(element.children)) {
        if (watched.has(child)) continue;
        watched.add(child);
        observer.observe(child);
      }
    };
    observer?.observe(element);
    watchChildren();
    const mutations = typeof MutationObserver === 'function'
      ? new MutationObserver(() => { watchChildren(); follow(); })
      : null;
    mutations?.observe(element, { childList: true, subtree: true, characterData: true });
    return () => {
      observer?.disconnect();
      mutations?.disconnect();
    };
  }, [conversationWindow?.element, voiceActive]);

  function updateFollow() {
    const element = transcript.current;
    if (!element) return;
    const latest = element.scrollHeight - element.scrollTop - element.clientHeight <= followThreshold;
    followLatest.current = latest;
    setAtLatest(latest);
  }

  // Typing, focusing the composer or opening the transcript brings the conversation to its latest message (Dan, 8 October).
  const showLatest = useCallback(() => {
    const element = transcript.current;
    followLatest.current = true;
    if (!element) return;
    const reduced = document.documentElement.dataset.motion === 'reduced' ||
      (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false);
    if (typeof element.scrollTo === 'function') element.scrollTo({ top: element.scrollHeight, behavior: reduced ? 'auto' : 'smooth' });
    else element.scrollTop = element.scrollHeight;
  }, []);
  const conversationShown = conversationWindow?.open ?? false;
  useEffect(() => {
    if (!conversationShown) return;
    const frame = requestAnimationFrame(showLatest);
    return () => cancelAnimationFrame(frame);
  }, [conversationShown, showLatest]);

  function jumpToLatest() {
    const element = transcript.current;
    followLatest.current = true;
    setAtLatest(true);
    if (!element) return;
    element.scrollTop = element.scrollHeight;
    element.focus({ preventScroll: true });
  }

  useEffect(() => {
    // Closing the history window must leave typing usable: focus returns to the composer, not the page.
    // The workspace may first focus its own heading, which only blurs once the empty workspace hides
    // during the next rendering update, so check after that update.
    if (!composerVisible || !hosted || conversationWindow?.element) return;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        if (!document.activeElement || document.activeElement === document.body) input.current?.focus({ preventScroll: true });
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [conversationWindow?.element, hosted, composerVisible]);

  const revealHistory = useCallback(() => {
    // History is a shared workspace view, so it returns through the same restore command Jarvis uses.
    if (!workspaceCommands || workspaceCommands.isViewVisible?.(conversationViewId)) return;
    workspaceCommands.dispatch({ commandId: 'conversation-reveal', operation: 'restore', viewId: conversationViewId });
  }, [workspaceCommands]);
  useEffect(() => {
    if (foodInvitation && sending) {
      revealHistory();
      showLatest();
    }
  }, [foodInvitation, sending, revealHistory, showLatest]);

  const shownFailure = useRef('');
  useEffect(() => {
    // Turn errors are shown in the history, so a new failure brings a closed or minimised window back.
    const failure = turnError || (failedTurns.length > 0 ? `failed-${failedTurns.at(-1)!.id}` : '');
    if (failure === shownFailure.current) return;
    shownFailure.current = failure;
    if (failure) revealHistory();
  }, [failedTurns, revealHistory, turnError]);

  useEffect(() => {
    // Choosing Conversation (home) on a computer brings a closed or minimised history back. Other pages, and every
    // page on a phone, leave it tucked away so the page Dan chose is not covered (Dan, 8 October).
    if (seenLocationKey.current === locationKey) return;
    seenLocationKey.current = locationKey;
    const phoneLayout = window.matchMedia?.(PHONE_LAYOUT_MEDIA_QUERY).matches ?? false;
    if (locationPath === '/' && !phoneLayout) revealHistory();
  }, [locationKey, locationPath, revealHistory]);

  useEffect(() => {
    const busy = voiceActive || sending;
    if (composerVisible && !busy && (!hasFocusedInput.current || wasBusy.current)) {
      input.current?.focus({ preventScroll: true });
      hasFocusedInput.current = true;
    }
    wasBusy.current = busy;
  }, [voiceActive, sending, composerVisible]);

  useEffect(() => {
    let active = true;
    void syncHistory().catch((reason: unknown) => {
      // A read refused because the account changed is not Dan's error to see when he returns.
      if (!active || !isOwner()) return;
      setHistoryError(reason instanceof Error ? reason.message : 'Jarvis could not load conversation history.');
      setHistoryErrorSource('latest');
      setHistoryErrorId((value) => value + 1);
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [isOwner, syncHistory, historyRefresh, voiceRefresh, reload]);

  function retry() {
    setLoading(true);
    setHistoryError('');
    setReload((value) => value + 1);
  }

  async function loadOlder() {
    if (!nextCursor || loadingOlder) return;
    setLoadingOlder(true);
    setHistoryError('');
    try {
      const page = await loadConversationHistory(ownerToken, config, nextCursor);
      showPage(page);
      reachedBack(page.nextCursor);
    } catch (reason) {
      setHistoryError(reason instanceof Error ? reason.message : 'Jarvis could not load older conversation history.');
      setHistoryErrorSource('older');
      setHistoryErrorId((value) => value + 1);
    } finally {
      setLoadingOlder(false);
    }
  }

  const submitText = useCallback((value: string, queueOnly = false, withFiles = false) => {
    if (voiceActive || (withFiles && uploadingFiles)) return;
    const hasFiles = withFiles && readyFiles > 0;
    const text = value.trim() || (hasFiles ? 'Please look at the attached files.' : '');
    if (!text) return;
    const screenRequest = isScreenRequest(text, screenShare?.sharing);
    const cameraRequest = Boolean(camera?.conversation && camera.sharing) ||
      (isCameraRequest(text) && !screenRequest);
    if (cameraRequest && !camera?.sharing) {
      setTurnError('Enable video in More before asking Jarvis to inspect a frame.');
      return;
    }
    if (withFiles) clearFileProblems();
    const files = hasFiles ? takeFiles() : [];
    draftValue.current = '';
    setDraft('');
    setTurnError('');
    const sent = files.map((file) => file.id).join();
    // Only the composer still holding a restored message, unchanged, is that press again. Anything else is a new one,
    // even with the same words and files.
    const restored = failedTurns.find((turn) => withFiles && turn.id === heldRef.current && turn.text === text &&
      (turn.attachments ?? []).map((file) => file.id).join() === sent);
    const submissionId = restored?.submissionId ?? crypto.randomUUID();
    if (restored) setFailedTurns((current) => current.filter((turn) => turn.id !== restored.id));
    hold();
    setHasSent(true);
    setSentCount((count) => count + 1);
    // A new message needs its reply visible: bring history back and follow the latest content.
    followLatest.current = true;
    setAtLatest(true);
    revealHistory();
    const queued: QueuedMessage = { id: ++nextQueueId.current, text, submissionId, ...(files.length ? { attachments: files } : {}) };
    const activeSession = turnSession.current;
    const rootId = turnRoot.current;
    // Steering carries text only, so a message with files waits in the queue instead.
    const visualRequest = cameraRequest || screenRequest || (screenShare?.sharing && isSharedBrowserRequest(text));
    if (sending && !queueOnly && activeSession && rootId && files.length === 0 && !visualRequest) {
      setSteering(true);
      setSteers((current) => [...current, queued]);
      const target = turnController.current;
      steeringWrite.current = steeringWrite.current.then(async () => {
        if (target !== turnController.current) {
          setQueue((current) => [...current, queued]);
          return;
        }
        const message = await steerChatTurn(ownerToken, config, activeSession, text, rootId, undefined, submissionId);
        setMessages((current) => mergeMessages(current, [asHistoryMessage(message)]));
      }).catch((reason: unknown) => {
        setSteering(false);
        if (reason instanceof AlreadyReceived) {
          noteReceived(queued, reason.sourceTurnId);
          return;
        }
        const error = reason instanceof Error ? reason.message : 'Jarvis could not steer the active reply.';
        if (error.includes('No active chat turn to steer')) {
          setQueue((current) => [...current, queued]);
        } else {
          setFailedTurns((current) => [...current, { ...queued, error, partialReply: '', acknowledgment: '' }]);
          if (!draftValue.current) {
            draftValue.current = text;
            setDraft(text);
            if (noFiles()) hold(queued.id);
          }
        }
      }).finally(() => setSteers((current) => current.filter((item) => item !== queued)));
      return;
    }
    setQueue((current) => [...current, queued]);
  }, [camera, config, clearFileProblems, failedTurns, hold, noFiles, noteReceived, readyFiles, revealHistory, screenShare?.sharing, sending, takeFiles, ownerToken, uploadingFiles, voiceActive]);

  useEffect(() => {
    const intent = conversationIntents.pending[0];
    if (!intent) return;
    const timer = window.setTimeout(() => {
      if (intent.type === 'message') submitText(intent.text);
      else document.querySelector<HTMLButtonElement>('[aria-label="Start voice"]')?.focus({ preventScroll: true });
      conversationIntents.consume(intent.id);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [conversationIntents, submitText]);

  function sendMessage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    submitText(draftValue.current, false, true);
  }

  /** An unsaved turn's words and files return together, and only to an untouched composer. */
  const restoreTurn = useCallback((turn: QueuedMessage) => {
    if (draftValue.current || !noFiles()) return;
    draftValue.current = turn.text;
    setDraft(turn.text);
    restoreFiles(turn.attachments ?? []);
    hold(turn.id);
  }, [hold, noFiles, restoreFiles]);

  // Files live only in the mounted composer: after a reload a restored message gets its files back, so it is whole.
  useEffect(() => {
    const turn = failedRef.current.find((entry) => entry.id === heldRef.current);
    if (turn?.attachments && turn.text === draftValue.current) restoreFiles(turn.attachments);
  }, [restoreFiles]);

  /** A file that was ever part of a send may belong to a stored message, so it is only detached, as on iPhone.
   * The server removes unsent uploads after a day. */
  const removeFile = (key: number) => {
    const id = attachments.items.find((item) => item.key === key)?.id;
    if (id && sentFiles.current.has(id)) releaseFiles([id]);
    else attachments.remove(key);
  };

  const runTurn = useCallback(async (queued: QueuedMessage) => {
    const { text } = queued;
    const queuedFiles = queued.attachments ?? [];
    for (const file of queuedFiles) sentFiles.current.add(file.id);
    const controller = new AbortController();
    turnController.current = controller;
    turnRoot.current = queued.recovery?.messageId ?? null;
    turnSession.current = null;
    turnInFlight.current = true;
    setSending(true);
    setLiveTools([]);
    setActiveMessage(queued.recovery ? null : queued);
    if (queued.recovery) setFailedTurns(current => current.filter(turn => turn.messageId !== queued.recovery!.messageId));
    setHistoryError('');
    setStreamedText('');
    setStreamedAcknowledgment('');
    setFoodInvitation(null);
    let userMessageSaved = Boolean(queued.recovery);
    let messageId: string | undefined = queued.recovery?.messageId;
    let soughtReply = false;
    let partialReply = '';
    let acknowledgment = '';
    let contextForTurn: string | undefined;
    let visualForTurn: VisualTurnContext | undefined;
    let sharedContextForTurn: { screenDescription: string; sharedWindowTitle?: string } | undefined;
    try {
      const screenRequest = !queued.recovery && isScreenRequest(text, screenShare?.sharing);
      const cameraRequest = !queued.recovery && (Boolean(camera?.conversation && camera.sharing) ||
        (isCameraRequest(text) && !screenRequest));
      if (cameraRequest && !camera?.sharing) {
        throw new Error('Enable video in More before asking Jarvis to inspect a frame.');
      }
      const activeSession = queued.recovery ? { id: queued.recovery.sessionId } : session
        ?? await waitForChatSetup(() => ensureChatSession(), controller.signal);
      controller.signal.throwIfAborted();
      setSession(activeSession);
      turnSession.current = activeSession;
      if (cameraRequest && camera?.sharing) {
        const inspectTurn = camera.inspectTurn;
        if (camera.conversation) {
          if (!inspectTurn) throw new Error('Camera conversation inspection is unavailable.');
          visualForTurn = await waitForChatSetup(() => inspectTurn(activeSession.id, text, controller.signal), controller.signal);
        } else {
          contextForTurn = (await waitForChatSetup(() => camera.inspect(activeSession.id, 'caller', controller.signal), controller.signal)).description;
        }
      } else if ((screenRequest || isSharedBrowserRequest(text)) && screenShare?.sharing) {
        const context = await waitForChatSetup(() => screenShare.inspect(activeSession.id, 'caller', controller.signal), controller.signal);
        contextForTurn = sharedScreenContext(context.description, context.sharedWindowTitle);
        if (isSharedBrowserRequest(text)) {
          sharedContextForTurn = {
            screenDescription: context.description,
            ...(context.sharedWindowTitle === undefined ? {} : { sharedWindowTitle: context.sharedWindowTitle }),
          };
        }
      }
      const attachmentIds = queuedFiles.length ? queuedFiles.map((file) => file.id) : undefined;
      const assistant = await sendChatTurn(
        ownerToken,
        config,
        activeSession,
        text,
        (message) => {
          userMessageSaved = true;
          messageId = message.id;
          turnRoot.current = message.id;
          setActiveMessage(null);
          settle([message]);
          setMessages((current) => current.some(saved => saved.id === message.id) ? current
            : mergeMessages(current, [asHistoryMessage(message, queuedFiles)]));
        },
        (delta) => {
          partialReply += delta;
          setStreamedText(partialReply);
        },
        () => {
          userMessageSaved = true;
        },
        contextForTurn,
        sharedContextForTurn,
        controller.signal,
        (message, interrupted) => {
          partialReply = '';
          acknowledgment = '';
          setStreamedAcknowledgment('');
          setMessages((current) => addStreamed(current, { ...asHistoryMessage(message), interrupted }));
          setStreamedText('');
          setSteering(false);
          setFoodInvitation(null);
        },
        attachmentIds,
        visualForTurn,
        (text) => {
          acknowledgment = text;
          partialReply = '';
          setStreamedAcknowledgment(text);
          setStreamedText('');
        },
        setFoodInvitation,
        queued.recovery?.messageId,
        () => {
          partialReply = '';
          acknowledgment = '';
          setStreamedText('');
          setStreamedAcknowledgment('');
        },
        (turnId) => {
          soughtReply = true;
          return findReply(activeSession.id, turnId);
        },
        queued.submissionId,
      );
      setMessages((current) => addStreamed(current.map(message => message.id === messageId && assistant.visualResult
        ? { ...message, visualResult: assistant.visualResult } : message), asHistoryMessage(assistant)));
      setStreamedText('');
      setStreamedAcknowledgment('');
      // A reply found in history was read after its turn ended; anything else still needs that read.
      if (!soughtReply) unreadTurn.current ??= messageId ?? null;
      setReload((value) => value + 1);
    } catch (reason) {
      if (reason instanceof AlreadyReceived) {
        // An earlier try of this press got through: show what was stored. Nothing was sent again.
        noteReceived(queued, reason.sourceTurnId);
        if (reason.running) setReattach((value) => value + 1);
        return;
      }
      const message = controller.signal.aborted
        ? failureCopy.stopped.chat
        : reason instanceof Error ? reason.message : failureCopy.cut_off.chat;
      setFailedTurns((current) => [...current, {
        ...queued,
        ...(messageId ? { messageId } : {}),
        error: message,
        partialReply,
        acknowledgment,
      }]);
      if (userMessageSaved) {
        setStreamedText('');
        setStreamedAcknowledgment('');
        if (!soughtReply) unreadTurn.current ??= messageId ?? null;
        setReload((value) => value + 1);
      } else if (isOwner()) {
        // Files only live in this mounted composer, so under another account the failed turn holds the whole message.
        restoreTurn(queued);
      }

    } finally {
      turnController.current = null;
      turnRoot.current = null;
      turnSession.current = null;
      setActiveMessage(null);
      setFoodInvitation(null);
      turnInFlight.current = false;
      setSending(false);
    }
  }, [session, config, camera, screenShare, restoreTurn, isOwner, ownerToken, ensureChatSession, findReply, settle, noteReceived]);

  useEffect(() => {
    if (queuePaused || sending || voiceActive || turnInFlight.current || queue.length === 0 || !isOwner()) return;
    const next = queue[0]!;
    setQueue((current) => current.filter((message) => message.id !== next.id));
    void runTurn(next);
  }, [queue, queuePaused, sending, voiceActive, runTurn, isOwner]);

  useEffect(() => {
    let active = true;
    const recover = () => {
      if (document.visibilityState === 'hidden') return;
      if (turnInFlight.current) return;
      void loadActiveChatTurns(tokenProvider, config).then(turns => {
        if (!active || turnInFlight.current || !turns[0] || !isOwner()) return;
        const turn = turns[0];
        void runTurn({ id: Date.now(), text: '', recovery: turn });
      }).catch(() => { /* History remains available; never resubmit a turn. */ });
    };
    recover();
    const onReturn = () => {
      if (document.visibilityState === 'hidden') return;
      setReload(value => value + 1);
      recover();
    };
    window.addEventListener('online', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      active = false;
      window.removeEventListener('online', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [tokenProvider, config, runTurn, isOwner, reattach]);

  function failedTurnFeedback(turn: FailedTurn) {
    // Dan's own Stop, and a press the server already had, are not failures, so they are a status and not an alert.
    const received = turn.error === alreadySent;
    const quiet = received || turn.error === failureCopy.stopped.chat;
    return (
      <li className="conversation-message" data-speaker="jarvis" key={turn.id} tabIndex={0}>
        <strong className="message-author visually-hidden">Jarvis</strong>
        {turn.acknowledgment && <p className="streaming-acknowledgment">{turn.acknowledgment}</p>}
        {turn.partialReply && <div className="interrupted-reply">
          <p>Partial reply, interrupted:</p>
          <MarkdownContent source={turn.partialReply} gfm />
        </div>}
        {quiet
          ? <p className="chat-status" role="status">{turn.error}</p>
          : <p className="chat-error" role="alert">{turn.error}</p>}
        {!turn.messageId && !received && !voiceActive && !composerHolds(turn) && <>
          <button className="secondary-button" type="button" disabled={composerInUse}
            onClick={() => { restoreTurn(turn); input.current?.focus(); }}>Restore message</button>
          {composerInUse && <p className="chat-status">Send or clear your current draft to restore this message.</p>}
        </>}
      </li>
    );
  }

  const composerInUse = Boolean(draft) || attachments.items.length > 0;
  const composerHolds = (turn: FailedTurn) => turn.id === held;

  const displayedVoiceUsage = new Set<string>();
  // Only Jarvis's newest reply carries the settled rim glow; while a turn runs, the live bubble has the running light.
  const latestJarvisId = [...messages].reverse().find((message) => message.role === 'jarvis')?.id;
  // Tool calls are recorded on Dan's turn, but they are Jarvis's work: show them on Jarvis's reply. A turn without a
  // reply (yet) gets a small Jarvis-side row of its own.
  const toolPlacement = (() => {
    const reply = new Map<string, ConversationHistoryToolCall[]>();
    const unanswered = new Map<string, ConversationHistoryToolCall[]>();
    let pending: ConversationHistoryToolCall[] = [];
    let pendingFrom: string | null = null;
    for (const message of messages) {
      if (message.role === 'dan') {
        if (pending.length && pendingFrom) unanswered.set(pendingFrom, pending);
        pending = [...message.toolCalls];
        pendingFrom = message.id;
      } else {
        const calls = [...pending, ...message.toolCalls];
        if (calls.length) reply.set(message.id, calls);
        pending = [];
        pendingFrom = null;
      }
    }
    if (pending.length && pendingFrom) unanswered.set(pendingFrom, pending);
    return { reply, unanswered };
  })();
  // Once a reply is delivered the tool chips go away (Dan, 22 October); only what the reply leaves behind stays:
  // a link to a task it created and an image it generated.
  const keptToolCalls = (calls: ConversationHistoryToolCall[] | undefined) =>
    (calls ?? []).filter((call) => validTaskId(call.taskId) || (call.tool === 'image_generation' && call.outcome === 'ok' && !!call.artifactId));
  const renderToolCalls = (calls: ConversationHistoryToolCall[]) => (
    <ul className="message-tools" aria-label="Tool results">
      {keptToolCalls(calls).map((call) => (
        <li key={call.id}>
          {validTaskId(call.taskId) && (
            <TaskWindowLink className="task-reference" taskId={call.taskId}>
              Task #{call.taskId}
            </TaskWindowLink>
          )}
          {call.tool === 'image_generation' && call.outcome === 'ok' && call.artifactId && (
            <ConversationImageArtifact getAccessToken={tokenProvider} config={config} artifactId={call.artifactId} />
          )}
        </li>
      ))}
    </ul>
  );

  // Sharing lives in the More menu (not the top bar); a live line above the composer shows what Jarvis can see.
  const captureActions: MoreMenuAction[] = [
    // Phone browsers cannot share the screen at all, so the option only appears where the browser supports it.
    ...(screenShare && typeof navigator.mediaDevices?.getDisplayMedia === 'function' ? [{
      id: 'share-screen',
      label: screenShare.sharing ? 'Stop sharing screen' : screenShare.starting ? 'Starting screen share…' : 'Share screen',
      icon: <ConversationIcon name="screen" />,
      onSelect: () => { if (screenShare.sharing) screenShare.stop(); else void screenShare.start(); },
      disabled: screenShare.starting,
    }] : []),
    ...(screenShare?.sharing && (session || screenWatch.watching) ? [{
      id: 'screen-watch',
      label: screenWatch.watching ? `Stop watching the screen${formatWatchBudget(screenWatch.budget) ? ` · ${formatWatchBudget(screenWatch.budget)}` : ''}` : 'Watch the screen',
      icon: <ConversationIcon name="screen" />,
      onSelect: () => { if (screenWatch.watching) screenWatch.stop(); else screenWatch.start(); },
    }] : []),
    ...(camera ? [{
      id: 'share-camera',
      ...(camera.sharing ? { description: cameraWatch.watching ? `Receiving camera updates · ${formatWatchBudget(cameraWatch.budget)}` : cameraWatch.budget ? 'Camera updates delayed; retrying…' : 'Connecting camera updates…' } : {}),
      label: camera.sharing ? 'Turn camera off' : camera.starting ? 'Starting camera…' : 'Enable video',
      icon: <ConversationIcon name="camera" />,
      onSelect: () => { if (camera.sharing) camera.stop(); else void camera.start(); },
      disabled: camera.starting,
    }] : []),
    ...(camera?.sharing && camera.switchCamera && navigator.maxTouchPoints > 0 ? [{
      id: 'switch-camera',
      label: camera.facing === 'environment' ? 'Use the front camera' : 'Use the back camera',
      icon: <ConversationIcon name="camera" />,
      onSelect: () => { void camera.switchCamera?.(); },
      disabled: camera.starting,
    }] : []),
  ];
  // Files, photos and screenshots join the same menu; paste and drop work without it. On a phone the system picker
  // offers the photo library, the camera and files.
  const [copyingDiagnostic, setCopyingDiagnostic] = useState(false);
  const [diagnosticFeedback, setDiagnosticFeedback] = useState<{ id: number; message: string; error: boolean } | null>(null);
  const copyDiagnostic = async () => {
    if (copyingDiagnostic) return;
    setCopyingDiagnostic(true);
    const result = await copySendDiagnostic();
    setCopyingDiagnostic(false);
    const messages = {
      copied: 'Send diagnostic copied. Share it only when you choose. Nothing was uploaded.',
      empty: 'No Send diagnostic is available yet. Try typing and tapping Send, then copy again.',
      unavailable: 'Clipboard access is unavailable in this browser. Nothing was copied or uploaded.',
      failed: 'Could not copy the Send diagnostic. Try Copy Send diagnostic again. Nothing was uploaded.',
    };
    setDiagnosticFeedback({ id: Date.now(), message: messages[result], error: result !== 'copied' });
  };
  const primaryActions: MoreMenuAction[] = [...(phone && !voiceActive ? [{
    id: 'copy-send-diagnostic',
    label: 'Copy Send diagnostic',
    description: 'Temporary: copies only tap, focus and viewport metadata. No message text or photos.',
    icon: <ShellIcon name="tasks" />,
    onSelect: () => { void copyDiagnostic(); },
    disabled: copyingDiagnostic,
  }] : []), {
    id: 'start-voice',
    label: 'Voice',
    icon: <ShellIcon name="status" />,
    onSelect: () => voiceStart.current?.(),
  }, {
    id: 'attach-file',
    label: 'Attach file or photo',
    icon: <ConversationIcon name="attach" />,
    onSelect: () => fileInput.current?.click(),
    fileInput: <input ref={fileInput} className="more-menu-file-input" type="file" disabled={attachments.full} multiple accept={ATTACHMENT_ACCEPT} tabIndex={-1}
      aria-label="Attach files" data-testid="attachment-input"
      onChange={(event) => {
        addFiles(Array.from(event.target.files ?? []));
        event.target.value = '';
      }} />,
    disabled: attachments.full,
    ...(attachments.full ? { description: `Up to ${MAX_ATTACHMENTS} files per message. Remove one to add another.` } : {}),
  }];
  const hasFiles = (event: { dataTransfer: DataTransfer | null }) => Array.from(event.dataTransfer?.types ?? []).includes('Files');
  const fileDragHandlers = voiceActive ? {} : {
    onDragEnter: (event: React.DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      dragDepth.current += 1;
      setFileDrag(true);
    },
    onDragOver: (event: React.DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    },
    onDragLeave: (event: React.DragEvent) => {
      if (!hasFiles(event)) return;
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (dragDepth.current === 0) setFileDrag(false);
    },
    onDrop: (event: React.DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      dragDepth.current = 0;
      setFileDrag(false);
      addFiles(Array.from(event.dataTransfer.files));
    },
  };

  const latestButton = !atLatest && (
    <button className="conversation-latest" type="button" onClick={jumpToLatest}>
      <ConversationIcon name="latest" />
      <span>Jump to latest</span>
    </button>
  );
  const transcriptContent = (
    <>
        {loading && messages.length === 0 ? (
         <StateMessage variant="loading" loaderVariant="lines" className="conversation-loading"
           message="Loading conversation history." />
        ) : historyError && messages.length === 0 ? (
         <StateMessage variant="error" className="conversation-history-error" message={historyError}
           actionLabel="Retry" actionClassName="history-button secondary-button" onAction={retry} />
        ) : messages.length === 0 && !sending && queue.length === 0 && failedTurns.length === 0 ? (
         conversationWindow ? <StateMessage variant="empty" className="conversation-empty" message="No messages yet." /> :
          <div className="conversation-greeting visually-hidden">
            {/* Dan, 8 October: no greeting card; screen readers still hear that the conversation is empty. */}
            <h2>What’s on your mind?</h2>
          </div>
        ) : (
          <>
            {nextCursor && (
              <button className="history-button secondary-button" type="button" onClick={() => void loadOlder()} disabled={loadingOlder} aria-busy={loadingOlder || undefined} aria-label={loadingOlder ? 'Loading older history…' : undefined}>
                <span className="button-label">Load older history</span>
                {loadingOlder && <span className="button-loading-indicator" aria-hidden="true"><Loader variant="inline" announce={false} label="Loading older history…" /></span>}
              </button>
            )}
            <ol className="conversation-messages" aria-label="Messages between Dan and Jarvis">
              {messages.map((message, index) => {
                const voiceUsageText = message.channel === 'voice' && message.voiceMinutes != null &&
                  !displayedVoiceUsage.has(message.sessionId)
                  ? ` · ${new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(message.voiceMinutes)} voice minutes`
                  : '';
                if (voiceUsageText) displayedVoiceUsage.add(message.sessionId);
                return (
                  <Fragment key={message.id}>
                  <li className="conversation-message" data-speaker={message.role} data-latest={message.id === latestJarvisId && !sending || undefined} tabIndex={0}>
                    <strong className="message-author visually-hidden">{message.role === 'dan' ? 'Dan' : 'Jarvis'}</strong>
                    {message.role === 'jarvis' && message.channel === 'chat'
                      ? <MarkdownContent source={message.text} gfm />
                      : message.role === 'jarvis' && /(?:^|\n)\s*(?:[-*]|\d+[.)])\s+(?:\*\*)?(?:Protein|Calories|Fat)(?:\*\*)?:/u.test(message.text)
                        ? <MarkdownContent source={message.text} gfm /> : <p>{message.text}</p>}
                    {message.interrupted && <p className="interrupted-label">Interrupted</p>}
                    {message.role === 'dan' && message.visualResult &&
                      <p className="message-visual-status">{visualResultText(message.visualResult)}</p>}
                    {message.attachments?.length ? <MessageAttachments getAccessToken={tokenProvider} config={config} attachments={message.attachments} /> : null}
                    {message.role === 'jarvis' && (() => {
                      const image = publicPublicationImage(message.text, messages.slice(0, index));
                      return image ? <PublicImageConfirmation getAccessToken={tokenProvider} config={config} attachment={image} /> : null;
                    })()}
                    {/* The time sits below the bubble and appears on hover; voice usage is read out to screen readers. */}
                    <div className="message-metadata">
                      <time dateTime={message.at} title={formatDateTime(message.at)}>
                        {relativeTime(message.at, now)}
                      </time>
                      {voiceUsageText && <span className="visually-hidden">{`Voice${voiceUsageText}`}</span>}
                    </div>
                    {message.role === 'jarvis' && keptToolCalls(toolPlacement.reply.get(message.id)).length > 0 && renderToolCalls(toolPlacement.reply.get(message.id)!)}
                  </li>
                  {failedTurns.filter((turn) => turn.messageId === message.id).map(failedTurnFeedback)}
                  {keptToolCalls(toolPlacement.unanswered.get(message.id)).length > 0 && (
                    <li className="conversation-message conversation-tools-only" data-speaker="jarvis">
                      <strong className="message-author visually-hidden">Jarvis</strong>
                      {renderToolCalls(toolPlacement.unanswered.get(message.id)!)}
                    </li>
                  )}
                  </Fragment>
                );
              })}
            </ol>
          </>
        )}

        {failedTurns.filter((turn) => !turn.messageId).map((turn) => (
          <ol className="conversation-messages" key={turn.id}>
            <li className="conversation-message" data-speaker="dan" tabIndex={0}>
              <strong className="message-author visually-hidden">Dan</strong>
              <p>{turn.text}</p>
              {turn.attachments?.length ? <p className="queued-state">{`${turn.attachments.length} ${turn.attachments.length === 1 ? 'file' : 'files'} attached`}</p> : null}
            </li>
            {failedTurnFeedback(turn)}
          </ol>
        ))}
        {activeMessage && <div className="conversation-message" data-speaker="dan">
          <strong className="message-author visually-hidden">Dan</strong>
          <p>{activeMessage.text}</p>
          {activeMessage.attachments?.length ? <MessageAttachments getAccessToken={tokenProvider} config={config} attachments={activeMessage.attachments} /> : null}
          <p className="queued-state">Sending</p>
        </div>}
        {sending && (
          // The live turn: Jarvis's bubble shows its working core while it thinks, each tool it uses as a line on a
          // trail, and then the streamed answer in the same bubble.
          <div className="conversation-message streaming-message live-turn" data-speaker="jarvis">
            <strong className="message-author visually-hidden">Jarvis</strong>
            {!streamedText && !streamedAcknowledgment && !foodInvitation && (
              <p className="live-turn-status">
                <WorkingCore />
                <LivePhrase key={liveTools.some((tool) => tool.state === 'running') ? 'working' : liveTools.length ? 'composing' : 'thinking'}
                  phase={liveTools.some((tool) => tool.state === 'running') ? 'working' : liveTools.length ? 'composing' : 'thinking'}
                  tool={[...liveTools].reverse().find((tool) => tool.state === 'running')?.tool ?? null} text={workText} />
                <span className="visually-hidden" role="status" aria-live="polite">Jarvis is thinking…</span>
              </p>
            )}
            {streamedAcknowledgment && (
              <p className="streaming-acknowledgment" aria-label="Jarvis's initial reply">
                {streamedAcknowledgment}
              </p>
            )}
            {foodInvitation && (
              <div className="streaming-food-invitation" role="status" aria-live="polite" aria-label="Food estimate awaiting your reply">
                <ReviewSummary text={foodInvitation.summary} />
                <p>Would you like to log this estimate? Reply here, or use the approval in Now. Nothing has been logged yet.</p>
              </div>
            )}
            {liveTools.length > 0 && (
              <ol className="live-turn-tools" aria-label="Tools Jarvis is using">
                {liveTools.map((tool) => (
                  <li key={tool.id} data-state={tool.state}><ToolCallChip tool={tool.tool} state={tool.state} /></li>
                ))}
              </ol>
            )}
            {streamedText && (
              <div className="streaming-reply" aria-label="Jarvis reply in progress">
                <MarkdownContent source={streamedText} streaming gfm />
                <span className="streaming-caret" aria-hidden="true" />
              </div>
            )}
            {steering && <p className="chat-status" role="status" aria-live="polite">Steering…</p>}
          </div>
        )}
        {turnError && (
          <div className="conversation-message" data-speaker="jarvis" tabIndex={0}>
            <strong className="message-author visually-hidden">Jarvis</strong>
            <p className="chat-error" role="alert">{turnError}</p>
          </div>
        )}
        {sending && streamedText && <p className="chat-status" role="status" aria-live="polite">Jarvis is replying…</p>}
        <p className={`queue-count${queue.length === 0 ? ' visually-hidden' : ''}`} aria-live="polite" aria-atomic="true">
          {`${queue.length} ${queue.length === 1 ? 'message' : 'messages'} queued`}
        </p>
        {recoveryUnavailable && <p className="chat-error" role="alert">This browser could not save chat recovery. Keep this tab open to retain queued messages and reply warnings.</p>}
        {queuePaused && queue.length > 0 && <div className="queue-recovery" role="status">
          <p>Unsent messages restored. Review them before sending.</p>
          <button className="secondary-button" type="button" onClick={() => setQueuePaused(false)}>Send queued messages</button>
        </div>}
        {queue.length > 0 && <ol className="conversation-messages queued-messages" aria-label="Queued messages">
          {queue.map((message) => (
            <li className="conversation-message" data-speaker="dan" key={message.id}>
              <div className="message-heading queued-heading">
                <strong className="message-author visually-hidden">Dan</strong>
                <p className="queued-state">Queued</p>
                <button className="queue-remove" type="button"
                  aria-label={`Remove queued message: ${message.text}`}
                  onClick={() => {
                    discardFiles((message.attachments ?? []).map((file) => file.id)
                      .filter((id) => !sentFiles.current.has(id)));
                    if (queue.length === 1) setQueuePaused(false);
                    setQueue((current) => current.filter((item) => item.id !== message.id));
                  }}>
                  <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                    <path d="m6 6 12 12M18 6 6 18" />
                  </svg>
                </button>
              </div>
              <p>{message.text}</p>
              {message.attachments?.length ? <p className="queued-state">{`${message.attachments.length} ${message.attachments.length === 1 ? 'file' : 'files'} attached`}</p> : null}
            </li>
          ))}
        </ol>}
    </>
  );

  // Every request is refused for another account, so anything arriving late is this account's own. None of it is
  // shown to another; if the account returns first, the chat is as it was.
  if (hidden) return null;

  return (
    <section className="conversation-history" data-turn-active={sending || undefined} aria-label="Conversation"
      data-history-hosted={hosted || undefined} data-file-drag={fileDrag || undefined} {...fileDragHandlers}>
      {runtimeSelectorOpen && <RuntimeTestSelector availability={runtimeAvailability}
        checking={runtimeChecking} onRefresh={refreshRuntimeAvailability}
        disabledReason={runtimeAvailabilityError || (sending || voiceActive ? 'Finish the current reply or voice conversation before opening a test.' : undefined)}
        onClose={() => setRuntimeSelectorOpen(false)} onStart={async runtime => {
          const created = await createChatSession(ownerToken, config, undefined, runtime);
          setTestSession({ ...created, runtimeTest: runtime });
        }} />}
      {testSession && <RuntimeTestConversation session={testSession} config={config} getAccessToken={ownerToken}
        onClose={() => setTestSession(null)} />}
      {/* Hosted history lives in the shared workspace window; this element keeps the overview mounted in place. */}
      <div ref={hosted ? undefined : transcript} className={hosted ? 'conversation-dock' : 'conversation-transcript'}
        hidden={voiceActive} tabIndex={hosted ? undefined : 0} aria-label={hosted ? undefined : 'Conversation history'}
        aria-busy={hosted ? undefined : loading || loadingOlder}
        onScroll={hosted ? undefined : updateFollow}>
      {hosted ? null : transcriptContent}
      {children}
      </div>
      {!hosted && windowed && latestButton}
      {hosted && conversationWindow.element && createPortal(
        <>
          <div ref={transcript} className="conversation-transcript" tabIndex={0} aria-label="Conversation history"
            aria-busy={loading || loadingOlder}
            onScroll={updateFollow}>
            {transcriptContent}
          </div>
          {latestButton}
        </>,
        conversationWindow.element,
      )}

      <div className="conversation-input-slot" hidden={!composerVisible} data-positioned={Boolean(conversationWindow?.position) || undefined}>
      <div ref={inputBar} className="conversation-input-stack"
        style={conversationWindow?.position ? {
          position: 'fixed', left: conversationWindow.position.left, top: conversationWindow.position.top,
          width: conversationWindow.position.width, maxWidth: 'none', margin: 0,
        } : undefined}>
      {!voiceActive && <div className="composer-feedback">
        {camera?.sharing && <p className="composer-status" role="status">{cameraWatch.watching
          ? `Receiving camera updates · ${formatWatchBudget(cameraWatch.budget)}` : cameraWatch.budget ? 'Camera updates delayed; retrying…' : 'Connecting camera updates…'}</p>}
        {(!dictationAvailable || dictating || dictationError) && <p id="dictation-status"
          className={dictating && !dictationError ? 'visually-hidden' : 'composer-status'}
          role={dictationError ? 'alert' : dictating ? 'status' : 'note'}>
          {dictationError || (dictating ? 'Listening. Tap Stop dictation to finish.' : "Dictation isn't supported in this browser.")}
        </p>}
        {screenShare?.error && <p className="composer-status chat-error" role="alert">{screenShare.error}</p>}
        {attachments.problems.map((problem) => <p key={problem} className="composer-status chat-error" role="alert">{problem}</p>)}
        {attachments.items.filter((item) => item.status === 'failed').map((item) => (
          <p key={item.key} className="composer-status chat-error" role="alert">{item.name}: {item.error}</p>
        ))}
      </div>}
      <div className={`conversation-input${voiceActive ? '' : ' luminous-glass'}`} data-voice-active={voiceActive}>
      {hosted && conversationWindow && !voiceActive && <ConversationHandle host={conversationWindow} />}
      <div className="conversation-actions">
      <VoiceControls
        client={client}
        getAccessToken={tokenProvider}
        config={config}
        {...(screenShare ? { screenShare } : {})}
        {...(camera ? { camera } : {})}
        onActiveChange={updateVoiceActive}
        onStartAvailable={registerVoiceStart}
        onSessionEnded={() => {
          screenShare?.stop();
          camera?.stop();
          setVoiceRefresh((value) => value + 1);
        }}
      />
      </div>
      <form id="conversation-composer" className="composer" hidden={voiceActive}
        onMouseDown={(event) => {
          if (!phone || event.button !== 0 || document.activeElement !== input.current ||
            !(event.target instanceof Element)) return;
          const control = event.target.closest('button');
          // iOS can deliver a later mouse-down even after Send pointer-down was
          // cancelled. Keep typing focus until the native click performs its action.
          if (control?.matches('[data-preserve-typing-focus], .composer-more > .more-menu-trigger')) {
            event.preventDefault();
          }
        }}
        onSubmit={(event) => void sendMessage(event)}>
        <label className="visually-hidden" htmlFor="message">Message Jarvis</label>
        <ComposerAttachments items={attachments.items} problems={attachments.problems} showErrors={false} onRemove={removeFile}
          getAccessToken={tokenProvider} config={config} />
        <textarea
          ref={input}
          id="message"
          name="message"
          rows={1}
          placeholder="Ask Jarvis"
          maxLength={20_000}
          value={draft}
          onChange={(event) => {
            if (!draftValue.current && event.target.value) showLatest();
            editDraft(event.target.value);
          }}
          onFocus={showLatest}
          onPaste={(event) => {
            // A pasted screenshot or copied file becomes an attachment; pasted text keeps its normal behavior.
            const files = Array.from(event.clipboardData?.files ?? []);
            if (files.length === 0 || event.clipboardData.getData('text/plain')) return;
            event.preventDefault();
            addFiles(files);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
              event.preventDefault();
              submitText(draftValue.current, true, true);
              return;
            }
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              submitText(draftValue.current, false, true);
            }
          }}
          aria-describedby="chat-guidance"
        />
        {/* The visible invitation; the native placeholder stays for assistive technology but is drawn transparent. */}
        {!draft && !hasSent && <span className="composer-prompt" aria-hidden="true">Ask Jarvis</span>}
        <ConversationMoreMenu topLayer className="composer-more"
          actions={[...captureActions, ...primaryActions]} align="start" icon="plus"
          onTestRuntime={() => { refreshRuntimeAvailability(); setRuntimeSelectorOpen(true); }} />
        {screenShare?.sharing && <>
          <span className="visually-hidden" role="status">Screen shared with Jarvis</span>
          <button className="composer-screen-stop" data-preserve-typing-focus type="button"
            aria-label="Stop recording" title="Stop sharing your screen with Jarvis"
            onClick={() => screenShare.stop()}>
            <ConversationIcon name="stop" />
          </button>
        </>}
        <button className="composer-dictate" data-preserve-typing-focus type="button" disabled={!dictationAvailable}
          aria-label={dictating ? 'Stop dictation' : 'Dictate'} aria-pressed={dictating}
          aria-describedby={`dictation-guidance${!dictationAvailable || dictating || dictationError ? ' dictation-status' : ''}`}
          title={!dictationAvailable ? "Dictation isn't supported in this browser." : dictating ? 'Stop dictation' : 'Dictate with your browser’s speech recognition'}
          onClick={toggleDictation}>
          <ConversationIcon name={dictating ? 'stop' : 'microphone'} />
        </button>
        <button className="composer-send" data-preserve-typing-focus type="submit" disabled={uploadingFiles || (!draft.trim() && readyFiles === 0)}
          onPointerDown={(event) => {
            // Keep the keyboard and dock steady until the native click submits.
            // Do not send on pointer-down: a dragged/cancelled press must remain cancellable.
            if (phone && event.button === 0 && document.activeElement === input.current) event.preventDefault();
          }}
          aria-label="Send" title={uploadingFiles ? 'Waiting for uploads to finish' : 'Send message'}>
          {/* A new key per message restarts the one-off take-off animation, even when sends follow each other quickly. */}
          <span className="composer-send-glyph" key={sentCount} data-sent={sentCount > 0 || undefined}>
            <ConversationIcon name="send" />
          </span>
        </button>
        {fileDrag && <p className="composer-drop-hint" aria-hidden="true">Drop files to attach them</p>}
        <p id="chat-guidance" className="visually-hidden">
          Enter to send or steer the active reply; Ctrl+Enter queues. Shift+Enter adds a new line.
        </p>
        <p id="dictation-guidance" className="visually-hidden">
          Dictation uses your browser’s speech-recognition service, which may process audio outside Jarvis. It adds text to this draft only.
        </p>
        {(screenShare?.inspecting || camera?.inspecting) &&
          <p className="composer-status" role="status">{camera?.inspecting ? 'Looking at camera…' : 'Looking at screen…'}</p>}
      </form>
      </div>
      </div>
      </div>
      {diagnosticFeedback && <ConversationToast notification={diagnosticFeedback}
        onDismiss={() => setDiagnosticFeedback(null)} voiceActive={voiceActive} />}
      {historyError && messages.length > 0 && (
        <ConversationToast notification={{ id: historyErrorId, message: historyError, error: true }}
          onDismiss={dismissHistoryError} voiceActive={voiceActive}
          action={{ label: 'Retry', onSelect: historyErrorSource === 'latest' ? retry : () => void loadOlder() }} />
      )}
      {!voiceActive && camera?.observationNotice &&
        <CameraObservationToast key={camera.observationNotice} message={camera.observationNotice} />}
    </section>
  );
}
