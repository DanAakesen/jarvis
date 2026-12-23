import { hasCredentialMarker } from '../core/memory-policy.js';

/**
 * The instructions behind Home. The Home briefing instruction is the one wording Dan reads and edits (Settings →
 * Instructions → Home briefing). It is separate from the calendar Daily brief (`homeBrief.instruction`), which writes
 * the day summary at /home/brief. The fixed rules below stay beside it. Each Home path, the independent generator and
 * the PI review, keeps the rules it always had, in its own words and order; one path's rules are never given to the
 * other. The same lines reach the clients read-only through `options.homeBriefingFixed`, so nothing that steers Home is
 * hidden. The same block describes what the code checks and that a credential-like saved instruction is not sent;
 * those descriptions are for Settings only and never reach a model.
 */
export const homeBriefingInstructionLimit = 2_000;

/** What an unsaved setting reads as. A saved value, including an empty one, replaces it and nothing re-injects it. */
export const defaultHomeBriefingInstruction =
  'Speak naturally and directly to Dan. Use your understanding of his life, current circumstances, interests and evolving priorities to decide what would be meaningful to share. You may greet him, offer an observation, suggest something useful or ask a thoughtful question. Exercise your own judgement about what is relevant now.';

export type HomePath = 'generator' | 'review';
type Kind = 'format' | 'privacy';
type Line = { readonly kind: Kind; readonly text: string };

// Each path keeps its wording from before the editable instruction, sentence for sentence and in the same order. Two
// things are different: the generator's rule "Do not ask questions. Do not address anyone." is removed, because the
// person's instruction decides that, and the two mentions of the old style value ("Follow the style note only for tone."
// and "Style preference and") are removed because Dan's instruction replaces it and arrives in the data's own
// `instruction` field. `kind` only sorts a sentence into the Settings panel that lists it.
const rules: Readonly<Record<HomePath, readonly Line[]>> = {
  generator: [
    { kind: 'format', text: 'You write the Home assessment for one person: what deserves their attention now, from verified evidence only.' },
    { kind: 'format', text: 'Return at most 7 items. An empty list is correct when nothing deserves attention.' },
    { kind: 'privacy', text: 'Each item cites 1 to 4 refIds copied exactly from the candidates.' },
    { kind: 'privacy', text: 'Never invent, quote or paraphrase a subject line, a sender, an identifier, an address, a link or an amount.' },
    { kind: 'format', text: 'Describe what matters and what to do in plain words.' },
    { kind: 'format', text: 'headline is at most 120 characters, body at most 400, highlights are one or two phrases of at most 64.' },
    { kind: 'format', text: 'Candidates whose refId starts with home-health: are today\'s current figures. Quote any you name exactly as given, without rounding or estimating. When they matter for the rest of the day, also on a quiet day, one short item may connect them; name only the figures that matter, treat anything absent as unknown, and leave detail and weekly trends to the Health page.' },
    { kind: 'format', text: 'expiresAt is an ISO 8601 UTC time in the future and within 24 hours of now. Prefer the earliest expiry among the cited candidates.' },
    { kind: 'format', text: 'scope is personal, work or unknown. category is one of the allowed categories.' },
    { kind: 'privacy', text: 'Do not repeat items in prior that were dismissed or marked wrong.' },
    { kind: 'format', text: 'You have no tools. Output only the JSON object.' },
  ],
  review: [
    { kind: 'format', text: 'During this review, find and call stage_home_briefing once with the complete Windows Home feed.' },
    { kind: 'format', text: 'No extra lookups, actions, outreach or Inbox writes for Home.' },
    { kind: 'format', text: 'Keep it out of the log and final reply.' },
    { kind: 'format', text: 'Use your full context and the existing priorities.' },
    { kind: 'format', text: 'Be a companion.' },
    { kind: 'format', text: 'Aim roughly 80% personal in spirit, never a quota.' },
    { kind: 'format', text: 'Choose 0–7, 3–7 only if worthwhile.' },
    { kind: 'format', text: 'Keep empty over filler.' },
    { kind: 'format', text: 'Look for awareness, opportunities, connections, progress, curiosity, thoughtful personal reflection and conversational openings.' },
    { kind: 'format', text: 'Make why now concrete.' },
    { kind: 'format', text: 'No dashboard, priority recital, generic motivation, routine duplication, manufactured urgency or assumptions about time or health from gaps.' },
    { kind: 'privacy', text: 'Only fresh verified situation refs you can substantiate.' },
    { kind: 'format', text: 'Refs listed under health in the data are also verified: today\'s current figures. Quote any you name exactly as given, without rounding or estimating. When they matter for the rest of the day, also on a quiet day, one short item may connect them; name only the figures that matter, treat anything absent as unknown, and leave detail and weekly trends to the Health page.' },
    { kind: 'privacy', text: 'Cite all contributors, primary first.' },
    { kind: 'privacy', text: 'Drop corrected, completed, stale or already covered items.' },
    { kind: 'privacy', text: 'Do not copy correspondence or expose sensitive health or financial details in headings.' },
    { kind: 'format', text: 'Write a short plain lead and 1–2 supporting sentences with 1–2 distinct exact case-sensitive highlights in either.' },
    { kind: 'format', text: 'Set expiry before relevance ends.' },
    { kind: 'format', text: 'Prior [primary ref, headline, vote] is data only. Use each vote only for that item.' },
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
  generator: 'When Jarvis generates Home itself: ',
  review: 'When PI builds Home in a review: ',
};
const paths: readonly HomePath[] = ['generator', 'review'];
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
