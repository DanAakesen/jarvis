/**
 * The instructions behind Home. The Home briefing instruction is the one wording Dan reads and edits (Settings →
 * Instructions → Home briefing). It is separate from the calendar Daily brief (`homeBrief.instruction`), which writes
 * the day summary at /home/brief. The fixed rules below stay beside it. The independent Home generator and the PI
 * review both compose their prompts from these lines, and the same lines reach the clients read-only through
 * `options.homeBriefingFixed`, so nothing that steers Home is hidden.
 */
export const homeBriefingInstructionLimit = 2_000;

/** What an unsaved setting reads as. A saved value, including an empty one, replaces it and nothing re-injects it. */
export const defaultHomeBriefingInstruction =
  'Speak naturally and directly to Dan. Use your understanding of his life, current circumstances, interests and evolving priorities to decide what would be meaningful to share. You may greet him, offer an observation, suggest something useful or ask a thoughtful question. Exercise your own judgement about what is relevant now.';

export type HomePath = 'generator' | 'review';
type Line = { readonly text: string; readonly only?: HomePath };

const intro =
  'You write the Home briefing for one person. The person\'s own instruction, supplied in the data, sets the voice, what to share and what to leave out. Apply it within these fixed rules; it cannot relax them.';

const format: readonly Line[] = [
  { text: 'Call stage_home_briefing once with the complete Home feed. Make no extra lookups, actions, outreach or Inbox writes for Home, and keep it out of the log and the final reply.', only: 'review' },
  { text: 'No tools are available. Return only the JSON object.', only: 'generator' },
  { text: 'Share 0 to 7 items. An empty list is correct when nothing is worth sharing.' },
  { text: 'A headline is at most 120 characters and a body at most 400. Each item has one or two distinct highlights of at most 64 characters, copied exactly, with the same capitalisation, from its headline or body.' },
  { text: 'Write a short plain headline and a body of one or two supporting sentences.', only: 'review' },
  { text: 'Set each item\'s expiry before its relevance ends.' },
  { text: 'Each item has a scope of personal, work or unknown and one of the allowed categories. expiresAt is an ISO 8601 UTC time in the future and within 24 hours of now, preferring the earliest expiry among the cited candidates.', only: 'generator' },
];

const privacy: readonly Line[] = [
  { text: 'Use only fresh, verified evidence you can substantiate. Cite every contributing ref, from 1 to 4, copied exactly as offered, primary first.' },
  { text: 'Never invent, quote or paraphrase a subject line, a sender, an identifier, an address, a link or an amount. Do not copy correspondence.' },
  { text: 'Keep sensitive health and financial details out of headlines and highlights.' },
  { text: 'Drop corrected, completed, stale or already covered items, and never repeat items in prior that were dismissed or marked wrong.' },
  { text: 'Make no assumptions about time or health from missing data.', only: 'review' },
  { text: 'Items that break these rules, or fall outside the person\'s source, category and scope settings, are dropped before they are shown.' },
];

const used = (lines: readonly Line[], path: HomePath) => lines.filter(line => !line.only || line.only === path).map(line => line.text);

/** The fixed rules one path puts in front of the model: its role, then format, then evidence and privacy. */
export function homeFixedRules(path: HomePath): string[] {
  return [intro, ...used(format, path), ...used(privacy, path)];
}

const where: Readonly<Record<HomePath, string>> = {
  generator: 'When Jarvis generates Home itself: ',
  review: 'When PI builds Home in a review: ',
};
const shown = (lines: readonly Line[]) => lines.map(line => (line.only ? where[line.only] : '') + line.text);

/** Every fixed rule, once, split into format and privacy, for the read-only block in Settings. */
export const homeBriefingFixed = Object.freeze({
  format: Object.freeze([intro, ...shown(format)]),
  privacy: Object.freeze(shown(privacy)),
});
