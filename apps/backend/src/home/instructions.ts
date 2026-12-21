import { hasCredentialMarker } from '../core/memory-policy.js';

/**
 * The instructions behind Home. The Home briefing instruction is the one wording Dan reads and edits (Settings →
 * Instructions → Home briefing). It is separate from the calendar Daily brief (`homeBrief.instruction`), which writes
 * the day summary at /home/brief. The fixed rules below stay beside it. The independent Home generator and the PI
 * review both compose their prompts from these lines, and the same lines reach the clients read-only through
 * `options.homeBriefingFixed`, so nothing that steers Home is hidden. The same block says which rules the code checks
 * and that a credential-like saved instruction is not sent.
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
  { text: 'Items that fall outside the person\'s source, category and scope settings are dropped before they are shown.' },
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

/**
 * What the code verifies before an item is shown (`stampsFor` and the item schema in `briefing.ts`), on both paths. It
 * lists only checks that exist. The last line says plainly that the other rules above are instructions to the model.
 */
const checks: readonly string[] = [
  'Each item cites 1 to 4 pieces of evidence that are fresh, verified and allowed by your source, category and scope settings.',
  'The item count, lengths, highlights, scope, category and 24-hour expiry follow the format rules above.',
  'Passwords, keys, tokens, links, markup and email addresses are rejected anywhere in an item.',
  'Copied mail subjects and text, and internal ids, are rejected.',
  'Money amounts are rejected in headlines and highlights, but not in the body.',
  'Numbers are rejected in the headlines and highlights of health and nutrition items.',
  'A changed source retires its item, and a dismissed item does not return.',
  'The other rules above are instructions to the model and are not all checked in code. That includes what counts as sensitive health or financial detail, and what is corrected, completed or already covered.',
];

const instructionUse =
  'A saved instruction that looks like it holds a password, secret, key or token is never sent to the model. Home then follows the fixed rules alone.';
const heldNotice =
  'Not sent. Your saved instruction looks like it holds a password, secret, key or token, so Home ignores it and follows the fixed rules alone. Remove that wording and save again.';

/**
 * The saved instruction as the model reads it, for both Home paths. A credential marker is never sent, and the text is
 * otherwise passed through unchanged. `held` is true when a saved instruction was withheld, so Settings can say so.
 */
export function homeInstructionForModel(saved: string): { text: string; held: boolean } {
  const held = hasCredentialMarker(saved);
  return { text: held ? '' : saved.slice(0, homeBriefingInstructionLimit), held };
}

/**
 * Every fixed rule, once, for the read-only block in Settings: `format` and `privacy` are the lines both prompts carry,
 * `checks` and `instruction` explain what the code verifies and how the saved instruction is used, and `notice` is empty
 * unless the saved instruction is being withheld.
 */
export const homeBriefingFixed = Object.freeze({
  format: Object.freeze([intro, ...shown(format)]),
  privacy: Object.freeze(shown(privacy)),
  checks: Object.freeze([...checks]),
  instruction: Object.freeze([instructionUse]),
  notice: Object.freeze([] as string[]),
});

/** The block for one reading: the same lines plus, when the current saved instruction is withheld, a notice that never repeats its text. */
export function homeBriefingFixedFor(saved?: string): typeof homeBriefingFixed {
  return saved !== undefined && homeInstructionForModel(saved).held
    ? Object.freeze({ ...homeBriefingFixed, notice: Object.freeze([heldNotice]) })
    : homeBriefingFixed;
}
