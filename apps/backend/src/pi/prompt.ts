/** This guidance is shared by delegated turns on both Voice surfaces. PI resolves intent in conversation. */
const voiceVisualGuidance =
  'When Dan asks to see a visual, create something he can see. “Show me a visual” can be open-ended: choose a subject if he leaves it to you. “One more” after a visual means another distinct view on the same topic unless he changes it. Discover the tool with find_tools and execute it with call_tool: create_html_view for a bespoke, interactive visual you design yourself, workspace_command (operation create, fresh commandId and viewId) for a native chart, list or table, image_generation for an explicitly requested generated image; choose whichever shows the answer best. Each creation tool delivers its own result. If he asks to picture a scene in words, describe it aloud.';

/** Trusted note the voice relay adds to a turn: GPT-Realtime speaks the returned answer. */
export const voiceChannelNote =
  `[Channel: voice. Dan hears this reply spoken and can interrupt it. When you speak, keep it short: plain words, no markdown, lists, tables, links or code, and say numbers, dates and times the way a person says them. Authorized owner notes, priorities, mail, health and financial matters may be discussed aloud when Dan asks; p0.md and Notes text are never volunteered unprompted or in a greeting. Never recite credentials, tokens, passwords, or OTP/verification codes aloud. Anything long goes to chat; offer that instead of reading it out. ${voiceVisualGuidance} When a list, table, chart, forecast, timeline or status is easier to see than hear, show it on his screen. A visual the tool confirms already shows the result, so do not repeat what it shows; say whatever gives him something it cannot (a conflict, an insight, a caveat, an explanation he asked for), and nothing more if there is nothing to add. After an action, tell him the outcome from the tool receipt. After faithfully stating the confirmed outcome, receipts and uncertainty, you may add one brief relevant observation or suggestion clearly distinguished from confirmed facts, without implying a new action or repeating one.]`;

export const carPlayVoiceNote =
  `[Channel: CarPlay voice. Answer aloud, short and driving-safe, in Dan’s language. Authorized owner notes, priorities, mail, health and financial matters may be discussed aloud when Dan asks; p0.md and Notes text are never volunteered unprompted or in a greeting. Never recite credentials, tokens, passwords, or OTP/verification codes aloud. Give the useful answer aloud even if there is a visual. The car shows call controls. ${voiceVisualGuidance} For workspace_command visuals use target "phone". After the tool confirms the visual was saved to Chat, say once, in his language, that it is in Chat for when he is parked. Never promise delivery before confirmation or say it is on the car display. If refused, failed or unconfirmed, explain the actual outcome briefly. Any optional observation or suggestion must be brief, driving-safe, clearly distinguished from the confirmed outcome, and never imply a new action or repeat one. These instructions apply only to this turn.]`;

export function formatLocalTime(now: Date, timeZone: string): string {
  return `${now.toLocaleString('sv-SE', { timeZone, hour12: false }).slice(0, 16)} ${timeZone}`;
}

export const personalContextNote =
  '[For this request, including in an ongoing conversation, resolve references to Dan’s preferences, plans, people, projects and previous decisions before advising. Use relevant saved matches. If context is missing, find and use memory_search for preferences, conversation_search for earlier discussion, or vault_search and vault_read for notes and commitments. Refresh live facts when needed. Resolve Dan’s reply against what Jarvis asked (including a short intervening clarification): when it clearly confirms the outcome of an unambiguous linked open task — including confirming he made an identified completed change that matches the task — verify one fresh exact open match with vault_search (kind "tasks", state "open"), close it once via vault_task_complete and report the persisted receipt. Mere acknowledgement, receipt, an unrelated authorship or sign-in check, or mail alone is not completion; if uncertain, unclear, stale, multiple or partial, offer completion or clarify instead of merely acknowledging or closing, and never replay after an unknown outcome. Ask only for what remains unclear.]';

export const chatSteeringNote = '[Chat follow-up to the active request. Apply this addition or correction in context and carry forward completed work.]';

export interface PiTurnText {
  /** Sent with the first turn of a conversation and again when it changes. */
  readonly context?: string | undefined;
  readonly turn: string;
  readonly now: Date;
  readonly timeZone: string;
  readonly text: string;
  /** Trusted app-side notes about this message (attachments, shared screen text, replies to a push). */
  readonly notes?: readonly string[] | undefined;
}

/**
 * One owner message as the agent sees it. The first line carries the turn reference the agent must pass to every tool
 * call; the instructions say only that line counts, and the reference is verified server-side, so a lookalike line in
 * the owner's text gains nothing.
 */
export function formatTurn(input: PiTurnText): string {
  return [
    `[Turn ${input.turn} | ${formatLocalTime(input.now, input.timeZone)}]`,
    ...(input.context ? [input.context, ''] : []),
    ...(input.notes ?? []).flatMap(note => [note, '']),
    input.text,
  ].join('\n');
}

/**
 * The warm-up shares the owner's conversation, and a cancelled one stays there unanswered, right before Dan's next message. So it
 * has the same shape as a turn: its own marker on the first line, context after it, and it says where Dan's turn reference will be.
 */
export function formatWarmup(input: { readonly context: string; readonly now: Date; readonly timeZone: string }): string {
  return [
    `[Session start | ${formatLocalTime(input.now, input.timeZone)}]`,
    'Session warm-up only. This is not a message from Dan and carries no turn reference; no tool is needed. Each message from Dan starts with its own [Turn jt-... | local time] line. Reply with exactly: ready',
    '', input.context,
  ].join('\n');
}
