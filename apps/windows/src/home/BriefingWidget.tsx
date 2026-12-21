import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { ArrowClockwise, CaretLeft, CaretRight, ChatCircle, DotsThree, Microphone, Pause, Play, ThumbsDown, ThumbsUp, ArrowsOutSimple, X } from "@phosphor-icons/react";
import { LayoutHandles } from "../design/LayoutHandles";
import { Menu, MenuRow } from "../design/Menu";
import { still } from "../design/motion";
import type { WidgetControls } from "../design/Widget";
import { accents, dwellMs, reselect, stepIndex } from "./home-briefing.mjs";
import { briefingFor, currentFollowUp, followUpReady, quietWords, subscribeFollowUp, viewOf } from "./briefing-store.mjs";
import { briefingCall, useAwake } from "./BriefingPresence";
import { voiceModelMessages, voiceModels } from "../chat/voice-model";

type Item = { id: string; revision: string; headline: string; body: string; highlights: string[]; expiresAt: string; feedback: "up" | "down" | null };
type Run = { text: string; accent: boolean };
type State = import("./briefing-store.mjs").BriefingState;

const idle: State = { loading: false, refreshing: false, server: "empty", failure: null, items: [], generatedAt: null, readAt: null, pending: {}, notice: "", paused: false, coolUntil: 0, holdUntil: 0 };
const nothing = () => () => {};

function Text({ runs }: { runs: Run[] }) {
  return <>{runs.map((run, index) => run.accent ? <mark key={index} className="jv-briefing__mark">{run.text}</mark> : <Fragment key={index}>{run.text}</Fragment>)}</>;
}
type Room = { w: number; h: number };
/** The leaving message keeps the room the controls took while it was current, so its lines wrap as they did and never slide under the buttons while it fades. */
function Message({ item, ghost, room }: { item: Item; ghost?: boolean; room?: Room }) {
  const runs = accents(item);
  return <div className={"jv-briefing__msg" + (ghost ? " is-leaving" : " is-entering")} aria-hidden={ghost || undefined}>
    {ghost && room && room.w > 0 && <span className="jv-briefing__room" style={{ width: room.w, height: room.h }} />}
    <p className="jv-briefing__lead"><Text runs={runs.headline} /></p>
    {item.body && <p className="jv-briefing__body"><Text runs={runs.body} /></p>}
  </div>;
}

type Props = {
  account: string | null; controls: WidgetControls; reduced: boolean; voice: boolean;
  /** Both open a follow-up on the message that was in front of the owner, only after the server confirmed it is still current. */
  onChat: () => void; onVoice: (ref: { id: string; revision: string }) => void;
};

/** Home: one message at a time from Jarvis. Only text the server approved is drawn, as plain text. Each owner gets a fresh widget, so nothing of the last owner can be drawn, not even while it leaves. */
export function BriefingWidget(props: Props) {
  return <BriefingBody key={props.account ?? ""} {...props} />;
}

function BriefingBody({ account, controls, reduced, voice, onChat, onVoice }: Props) {
  const owned = account ? briefingFor(account, briefingCall) : null;
  const store = owned?.store;
  const state = useSyncExternalStore<State>(store?.subscribe ?? nothing, store?.getState ?? (() => idle));
  const frozen = useSyncExternalStore(subscribeFollowUp, currentFollowUp);
  // The Live host takes no Home message yet, so on a device that uses Live 1.2 Talk about this says so and starts nothing; Chat still continues the message.
  const liveVoice = useSyncExternalStore(voiceModels.subscribe, voiceModels.liveChosen);
  const { items } = state;
  const view = account ? viewOf(state) : "signin";
  const [selected, setSelected] = useState<string | null>(null), [bump, setBump] = useState(0);
  const [hover, setHover] = useState(false), [focus, setFocus] = useState(false), [menu, setMenu] = useState(false);
  const awake = useAwake(), [played, setPlayed] = useState(false);
  const [sweeping, setSweeping] = useState(false), [ghost, setGhost] = useState<{ item: Item; room: Room } | null>(null);
  const more = useRef<HTMLButtonElement>(null), tools = useRef<HTMLDivElement>(null), room = useRef<Room>({ w: 0, h: 0 });
  const last = useRef(0), shown = useRef<Item | null>(null), following = useRef(false);
  const index = reselect(items, selected, last.current);
  const item: Item | undefined = items[index];
  useEffect(() => { last.current = index; }, [index]);
  const count = items.length, editing = controls.editing;

  // One read when the widget is shown or the window comes back; the store decides whether its copy is still good. The Voice model is read again too, so the state of Talk about this follows the device's choice.
  useEffect(() => { if (store && awake) { void store.ensure(); voiceModels.refresh(); } }, [store, awake]);

  const go = useCallback((direction: number) => {
    if (!count) return;
    setSelected(items[stepIndex(index, count, direction)].id);
    setBump(n => n + 1);
  }, [count, items, index]);
  const pick = (to: number) => { setSelected(items[to].id); setBump(n => n + 1); };

  // Explicit pause is kept. With reduced motion nothing turns by itself unless the owner starts it.
  const wants = reduced ? played : !state.paused;
  const holds = !awake || editing || menu || hover || focus || voice || !!frozen;
  const playing = count > 1 && wants && !holds;
  useEffect(() => {
    if (!playing || !item) return;
    const timer = window.setTimeout(() => go(1), dwellMs(item));
    return () => window.clearTimeout(timer);
  }, [playing, item?.id, item?.revision, bump, go]);

  // A light crosses the accent words once while the message is read. Never with reduced motion, and never while the owner holds the page.
  const lit = !!item && accents(item).headline.concat(accents(item).body).some(run => run.accent);
  const calm = awake && !editing && !menu && !hover && !focus && !reduced && lit;
  useEffect(() => {
    if (!calm || !item) return;
    let off = 0;
    const timer = window.setTimeout(() => { setSweeping(true); off = window.setTimeout(() => setSweeping(false), 2200); }, dwellMs(item) / 3);
    return () => { window.clearTimeout(timer); window.clearTimeout(off); setSweeping(false); };
  }, [calm, item?.id, bump]);

  useLayoutEffect(() => {
    const before = shown.current;
    shown.current = item ?? null;
    if (before && item && before.id !== item.id && !still()) {
      setGhost({ item: before, room: room.current });
      const timer = window.setTimeout(() => setGhost(null), 360);
      return () => window.clearTimeout(timer);
    }
    setGhost(null);
  }, [item?.id]);
  // Declared after the effect above, so it still holds the size of the controls the leaving message was read beside.
  useLayoutEffect(() => { room.current = tools.current ? { w: tools.current.offsetWidth, h: tools.current.offsetHeight } : { w: 0, h: 0 }; });

  const pending = !!item && !!state.pending[item.id];
  const cooling = Date.now() < state.coolUntil;
  const act = (action: "up" | "down" | "dismiss") => { if (store && item) void store.act(item.id, action); };
  // A follow-up needs a live feed and a message that is still current: confirm reads it again, so a stale or cached message is never sent on.
  const follow = async (kind: "chat" | "voice") => {
    if (!owned || !item || following.current) return;
    // A device that uses Live 1.2 cannot take a Home message: say so, read nothing and start nothing (never another call).
    if (kind === "voice" && liveVoice) { owned.store.notify(voiceModelMessages.briefing); return; }
    following.current = true;
    try {
      const confirmed = await owned.store.confirm(item.id) as Item | null;
      if (!confirmed) { owned.store.notify("That message changed or cannot be confirmed right now."); return; }
      if (kind === "chat") { owned.handoff.begin(confirmed); onChat(); }
      else onVoice({ id: confirmed.id, revision: confirmed.revision });
    } finally { following.current = false; }
  };
  const ready = !!item && followUpReady(state, item, Date.now());
  const togglePlay = () => { if (reduced) setPlayed(!played); else store?.setPaused(!state.paused); };
  const refresh = () => { if (store) void store.refresh(); };
  const text = (event: React.MouseEvent) => {
    // Clicking the message continues in Chat, but selecting words to copy them does not.
    if (editing || !ready || (window.getSelection()?.toString() ?? "")) return;
    if ((event.target as HTMLElement).closest("button, a")) return;
    void follow("chat");
  };
  const retryable = view === "unavailable" || view === "offline" || view === "error";
  const issue = state.notice || (items.length && state.failure === "offline" ? "Offline. Showing the last message." : items.length && state.failure === "error" ? "Could not refresh Home." : "");

  return <div className={"jv-briefing__in" + (sweeping ? " is-sweeping" : "")} data-view={view}
    onPointerEnter={event => { if (event.pointerType !== "touch") setHover(true); }} onPointerLeave={() => setHover(false)}
    onFocus={event => { if (event.target.matches(":focus-visible")) setFocus(true); }}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocus(false); }}>
    {editing && <LayoutHandles page="Home" actions={controls} />}
    {/* The message starts at the top left and fills the card. The controls float at the top right inside the same flow, so the lines beside them are shorter and the lines below use the full width. */}
    <div className="jv-briefing__stage">
      {(count > 1 || !!item || !!account || !editing) && <div ref={tools} className="jv-briefing__tools" role="toolbar" aria-label="Home message">
        {count > 1 && <div className="jv-briefing__nav">
          <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Previous message" data-tip="Previous" onClick={() => go(-1)}><CaretLeft size={14} aria-hidden="true" /></button>
          <div className="jv-briefing__dots" role="group" aria-label="Messages">
            {items.map((other, at) => <button type="button" key={other.id} className="jv-briefing__dot" aria-label={`Message ${at + 1} of ${count}`} aria-current={at === index || undefined} onClick={() => pick(at)} />)}
          </div>
          <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Next message" data-tip="Next" onClick={() => go(1)}><CaretRight size={14} aria-hidden="true" /></button>
          <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label={wants ? "Pause rotation" : "Play rotation"} data-tip={wants ? "Pause" : "Play"} onClick={togglePlay}>
            {wants ? <Pause size={14} aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}</button>
        </div>}
        <div className="jv-briefing__act">
          {item && <>
            <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Good message" aria-pressed={item.feedback === "up"} data-tip="Good" disabled={pending} onClick={() => act("up")}><ThumbsUp size={14} weight={item.feedback === "up" ? "fill" : "regular"} aria-hidden="true" /></button>
            <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Not helpful" aria-pressed={item.feedback === "down"} data-tip="Not helpful" disabled={pending} onClick={() => act("down")}><ThumbsDown size={14} weight={item.feedback === "down" ? "fill" : "regular"} aria-hidden="true" /></button>
            <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Dismiss this message" data-tip="Dismiss" disabled={pending} onClick={() => act("dismiss")}><X size={14} aria-hidden="true" /></button>
            {ready && <span className="jv-briefing__split" aria-hidden="true" />}
            {ready && <button type="button" className="jv-icon-btn jv-icon-btn--sm jv-briefing__chat" aria-label="Continue in Chat" data-tip="Continue in Chat" onClick={() => void follow("chat")}><ChatCircle size={16} aria-hidden="true" /></button>}
            {ready && <button type="button" className="jv-icon-btn jv-icon-btn--sm jv-briefing__talk" aria-label={liveVoice && !voice ? "Talk about this, not available with Live 1.2" : "Talk about this"} aria-disabled={liveVoice || undefined}
              data-tip={voice ? "Voice is already open" : liveVoice ? voiceModelMessages.briefingTip : "Talk about this"} disabled={voice} onClick={() => void follow("voice")}><Microphone size={16} aria-hidden="true" /></button>}
          </>}
          {account && <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Look again" data-tip="Look again" aria-busy={state.refreshing || undefined} disabled={state.refreshing || cooling || !store}
            onClick={refresh}><ArrowClockwise size={14} className={state.refreshing ? "is-spinning" : undefined} aria-hidden="true" /></button>}
          {!editing && <button ref={more} type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Home options" aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu(!menu)}><DotsThree size={16} weight="bold" aria-hidden="true" /></button>}
        </div>
      </div>}
      {item
        ? <div className="jv-briefing__msgs" role="group" aria-label={count > 1 ? `Home message ${index + 1} of ${count}` : "Home message"} onClick={text} data-follow={ready && !editing ? "" : undefined}>
            {ghost && <Message item={ghost.item} ghost room={ghost.room} />}
            <Message key={item.id} item={item} />
          </div>
        : view === "loading"
          ? <div className="jv-briefing__wait" aria-busy="true" role="status" aria-label="Reading Home"><span className="jv-briefing__sketch" /><span className="jv-briefing__sketch is-short" /></div>
          : <div className="jv-briefing__quiet" role="status"><p>{quietWords[view]}</p>
              {retryable && <button type="button" className="jv-btn jv-btn--sm" disabled={Date.now() < (state.holdUntil ?? 0)} title={Date.now() < (state.holdUntil ?? 0) ? "Jarvis asked the app to wait before reading again." : undefined} onClick={() => void store?.retry()}><ArrowClockwise size={14} aria-hidden="true" />Retry</button>}</div>}
    </div>
    {issue && <p className="jv-briefing__issue" role="status"><span>{issue}</span>
      {state.notice && <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Dismiss message" onClick={() => store?.dismissNotice()}><X size={12} aria-hidden="true" /></button>}</p>}
    {menu && more.current && <Menu anchor={more.current} label="Home options" onClose={() => setMenu(false)}>
      <MenuRow icon={<ArrowsOutSimple size={16} aria-hidden="true" />} onSelect={() => { setMenu(false); controls.edit(); }}>Resize and move</MenuRow>
      <MenuRow icon={<X size={16} aria-hidden="true" />} onSelect={() => { setMenu(false); controls.remove(); }}>Remove from Home</MenuRow>
    </Menu>}
  </div>;
}
