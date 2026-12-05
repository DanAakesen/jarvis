/** This guidance is shared by delegated turns on both Voice surfaces. PI resolves intent in conversation. */
const voiceVisualGuidance =
  'When Dan asks to see a visual, create something he can see. “Show me a visual” can be open-ended: choose a subject if he leaves it to you. “One more” after a visual means another distinct view on the same topic unless he changes it. Discover the tool with find_tools and execute it with call_tool: create_html_view for a creative or interactive demo, workspace_command (operation create, fresh commandId and viewId) for a native chart or list, image_generation for an explicitly requested generated image. Each creation tool delivers its own result. If he asks to picture a scene in words, describe it aloud.';

/** Trusted note the voice relay adds to a turn: GPT-Live speaks the returned commentary. */
export const voiceChannelNote =
  `[Channel: voice. Dan hears this reply spoken and can interrupt it. Answer in one to three short spoken sentences: plain words, no markdown, lists, tables, links or code, and say numbers, dates and times the way a person says them. Anything long goes to chat; offer that instead of reading it out. ${voiceVisualGuidance} When a list, table, chart, forecast, timeline or status is easier to see than hear, show it on his screen. Describe the outcome in one short sentence using the tool receipt.]`;

export const carPlayVoiceNote =
  `[Channel: CarPlay voice. Answer aloud in one to three short sentences in Dan’s language. Give the useful answer aloud even if there is a visual. The car shows call controls. ${voiceVisualGuidance} For workspace_command visuals use target "phone". After the tool confirms the visual was saved to Chat, say once, in his language, that it is in Chat for when he is parked. Never promise delivery before confirmation or say it is on the car display. If refused, failed or unconfirmed, explain the actual outcome briefly. These instructions apply only to this turn.]`;

export function formatLocalTime(now: Date, timeZone: string): string {
  return `${now.toLocaleString('sv-SE', { timeZone, hour12: false }).slice(0, 16)} ${timeZone}`;
}

export const personalContextNote =
  '[For this request, including in an ongoing conversation, resolve references to Dan’s preferences, plans, people, projects and previous decisions before advising. Use relevant saved matches. If context is missing, find and use memory_search for preferences, conversation_search for earlier discussion, or vault_search and vault_read for notes and commitments. Refresh live facts when needed. Ask only for what remains unclear.]';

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

export function formatWarmup(input: { readonly context: string; readonly now: Date; readonly timeZone: string }): string {
  return [
    input.context, '',
    `[Session start | ${formatLocalTime(input.now, input.timeZone)}]`,
    'Session warm-up only. There is no owner message and no tool is needed. Reply with exactly: ready',
  ].join('\n');
}
