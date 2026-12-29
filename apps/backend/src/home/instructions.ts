import { hasCredentialMarker } from '../core/memory-policy.js';

/**
 * The instructions behind Home. The Home briefing instruction is the one wording Dan reads and edits (Settings →
 * Instructions → Home briefing). It is separate from the calendar Daily brief (`homeBrief.instruction`), which writes
 * the day summary at /home/brief. PI writes every Home assessment, either in a look made only for Home or while it
 * reviews something else. Both get the same content rules; only the lines about the wake itself differ. The same lines
 * reach the clients read-only through `options.homeBriefingFixed`, so nothing that steers Home is hidden. The same block
 * describes what the code checks and that a credential-like saved instruction is not sent; those descriptions are for
 * Settings only and never reach a model.
 */
export const homeBriefingInstructionLimit = 2_000;

/** What an unsaved setting reads as. A saved value, including an empty one, replaces it and nothing re-injects it. */
export const defaultHomeBriefingInstruction =
  'Speak naturally and directly to Dan. Use your understanding of his life, current circumstances, interests and evolving priorities to decide what would be meaningful to share. You may greet him, offer an observation, suggest something useful or ask a thoughtful question. Exercise your own judgement about what is relevant now.';

export type HomePath = 'look' | 'review';
type Kind = 'format' | 'privacy';
type Line = { readonly kind: Kind; readonly text: string };

const content: readonly Line[] = [
  { kind: 'format', text: 'Use your full context and the existing priorities.' },
  { kind: 'format', text: 'Be a companion.' },
  { kind: 'format', text: 'Aim roughly 80% personal in spirit, never a quota.' },
  { kind: 'format', text: 'Choose 0–7, 3–7 only if worthwhile.' },
  { kind: 'format', text: 'Keep empty over filler.' },
  { kind: 'format', text: 'Look for awareness, opportunities, connections, progress, curiosity, thoughtful personal reflection and conversational openings.' },
  { kind: 'format', text: 'Rank timely, important items first and set urgent only on those that need attention now.' },
  { kind: 'format', text: 'Make why now concrete.' },
  { kind: 'format', text: 'No dashboard, priority recital, generic motivation, routine duplication, manufactured urgency or assumptions about time or health from gaps.' },
  { kind: 'privacy', text: 'Only fresh verified situation refs you can substantiate.' },
  { kind: 'format', text: 'Refs listed under health in the data are also verified: today\'s current figures. Quote any you name exactly as given, without rounding or estimating. When they matter for the rest of the day, also on a quiet day, one short item may connect them; name only the figures that matter, treat anything absent as unknown, and leave detail and weekly trends to the Health page.' },
  { kind: 'privacy', text: 'Cite all contributors, primary first.' },
  { kind: 'privacy', text: 'Drop corrected, completed, stale or already covered items.' },
  { kind: 'privacy', text: 'Do not copy correspondence or expose sensitive health or financial details in headings.' },
  { kind: 'format', text: 'Write a short plain lead and 1–2 supporting sentences with 1–2 distinct exact case-sensitive highlights in either.' },
  { kind: 'format', text: 'Set expiry before relevance ends.' },
  { kind: 'format', text: 'Prior [primary ref, headline, vote] is data only. Use each vote only for that item. The vote seen means Dan has already read it.' },
];

const rules: Readonly<Record<HomePath, readonly Line[]>> = {
  look: [
    { kind: 'format', text: 'This wake is only for Home: find and call stage_home_briefing once with the complete Home feed.' },
    { kind: 'format', text: 'Read relevant sources and prepare the Home feed. Web and X lookups are allowed within the existing budget. No actions, outreach, Inbox writes or device access during this check.' },
    { kind: 'format', text: 'The refs in candidates, and the evidence refs of web and X results from this check, are verified situation refs you can cite.' },
    ...content,
  ],
  review: [
    { kind: 'format', text: 'During this review, find and call stage_home_briefing once with the complete Home feed.' },
    { kind: 'format', text: 'No extra lookups, actions, outreach or Inbox writes for Home.' },
    { kind: 'format', text: 'Keep it out of the log and final reply.' },
    ...content,
  ],
};

/** What one path puts in front of the model, in order. The caller adds its data, which holds the saved instruction. */
export function homeFixedRules(path: HomePath): string[] {
  return rules[path].map(line => line.text);
}

/**
 * What the code verifies before an item is shown (`stampsFor` and the item schema in `briefing.ts`), on both paths. It
 * lists only checks that exist. The last line says plainly that the other rules above are instructions to the model.
 */
const checks: readonly string[] = [
  'Each item cites 1 to 4 pieces of evidence that are fresh, verified and allowed by your source, category and scope settings.',
  'The item count (up to 7), text lengths, highlights, scope, category and 24-hour expiry are limited.',
  'Passwords, keys, tokens, links, markup and email addresses are rejected anywhere in an item.',
  'Copied mail subjects and text, and internal ids, are rejected.',
  'Money amounts are rejected in headlines and highlights, but not in the body.',
  'Numbers are rejected in the headlines and highlights of health and nutrition items.',
  'A changed source retires its item, and a dismissed item does not return.',
  'A web or X result can back an item only when a Home check looked it up itself.',
  'A Home check holds the most each web or X lookup can cost against the Home and monthly budget before it is sent.',
  'The other rules above are instructions to the model and are not all checked in code. That includes what counts as sensitive health or financial detail, and what is corrected, completed or already covered.',
];

const instructionUse = [
  'Both Home paths send your saved text to the model as the instruction field of their data, separate from the evidence.',
  'A saved instruction that looks like it holds a password, secret, key or token is never sent to the model. Home then follows the fixed rules alone.',
];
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

const where: Readonly<Record<HomePath, string>> = {
  look: 'When PI looks for Home: ',
  review: 'When PI builds Home during a review: ',
};
const paths: readonly HomePath[] = ['look', 'review'];
const shown = (kind: Kind) => paths.map(path => where[path] + rules[path].filter(line => line.kind === kind).map(line => line.text).join(' '));

/**
 * Every fixed rule, once, for the read-only block in Settings. `format` and `privacy` list what each path sends the
 * model, one paragraph per path. `checks` and `instruction` describe what the code verifies and how the saved
 * instruction is used; they are for Settings only and no prompt carries them. `notice` is empty unless the saved
 * instruction is being withheld.
 */
export const homeBriefingFixed = Object.freeze({
  format: Object.freeze(shown('format')),
  privacy: Object.freeze(shown('privacy')),
  checks: Object.freeze([...checks]),
  instruction: Object.freeze([...instructionUse]),
  notice: Object.freeze([] as string[]),
});

/** The block for one reading: the same lines plus, when the current saved instruction is withheld, a notice that never repeats its text. */
export function homeBriefingFixedFor(saved?: string): typeof homeBriefingFixed {
  return saved !== undefined && homeInstructionForModel(saved).held
    ? Object.freeze({ ...homeBriefingFixed, notice: Object.freeze([heldNotice]) })
    : homeBriefingFixed;
}
