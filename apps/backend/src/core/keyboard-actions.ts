export type KeySequence = readonly string[];

const namedKeys = new Set([
  'enter', 'tab', 'escape', 'esc', 'space', 'backspace', 'delete', 'insert', 'home', 'end',
  'pageup', 'pagedown', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright',
]);

const internalBrowserNamedKeys = new Set([
  'enter', 'tab', 'escape', 'esc', 'space', 'backspace', 'delete', 'home', 'end',
  'pageup', 'pagedown', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright',
]);

const commonKeySequences: readonly KeySequence[] = [
  ['Ctrl+P'], ['Ctrl+Shift+P'], ['Ctrl+L'], ['Ctrl+F'], ['Ctrl+S'], ['Ctrl+A'], ['Ctrl+W'],
  ['Ctrl+Enter'], ['Enter'], ['Tab'], ['Escape'], ['Backspace'], ['Delete'],
];

const internalBrowserCommonKeySequences: readonly KeySequence[] = [
  ['Tab'], ['Shift+Tab'], ['Escape'], ['Backspace'],
  ['Home'], ['End'], ['PageUp'], ['PageDown'],
  ['ArrowUp'], ['ArrowDown'], ['ArrowLeft'], ['ArrowRight'],
  ['Ctrl+A'],
];

const shortcutHints: Record<string, readonly string[]> = {
  vscode: ['Ctrl+P opens Quick Open', 'Ctrl+Shift+P opens the command palette'],
  code: ['Ctrl+P opens Quick Open', 'Ctrl+Shift+P opens the command palette'],
  spotify: ['Ctrl+L focuses Spotify search'],
  chrome: ['Ctrl+L focuses the address and search bar', 'Ctrl+F finds text on the page'],
  notepad: ['Ctrl+T opens a new blank tab'],
};

// In a document that was just made these would open a second one and leave the empty one behind.
const opensAnother = (chord: string): boolean => /^(?:ctrl\+(?:shift\+)?|shift\+ctrl\+)[nt]\b/iu.test(chord);

// A `+` chain is read as one chord, so a name is never cut into a shorter key.
const writtenKeys = /[\p{L}\p{N}_]+(?:\s*\+\s*(?:[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]))*/gu;
const modifierName = /^(?:ctrl|control|ctl|alt|altgr|shift|win|windows|cmd|command|meta|super|option|fn)$/iu;
const keyName = 'enter|tab|escape|esc|space|backspace|delete|insert|home|end|pageup|pagedown|' +
  'arrowup|arrowdown|arrowleft|arrowright|f(?:1[0-2]|[1-9])';
// Shortcuts written without `+`, and spaced key names. Reading part of one would press something else.
const unjoinedShortcut = new RegExp(
  String.raw`\b(?:(?:ctrl|control|ctl|alt|altgr|shift|cmd|fn)(?:\s*-\s*|\s+(?:(?:plus|and)\s+)?)(?:ctrl|alt|shift|${keyName}|[a-z0-9])` +
  String.raw`|(?:win|windows|command|meta|super|option)(?:\s*-\s*|\s+plus\s+)(?:${keyName}|[a-z0-9])` +
  String.raw`|(?:page|arrow)[\s-]+(?:up|down|left|right)|(?:up|down|left|right)[\s-]+arrow|back[\s-]+space)\b` +
  String.raw`|\b(?:ctrl|alt|altgr|cmd)\b(?!\s*\+)`,
  'iu',
);

/** The keys a request names, in order, or undefined when one of them cannot be sent as it is named. */
function namedChords(goal: string): string[] | undefined {
  if (unjoinedShortcut.test(goal)) return undefined;
  const chords: string[] = [];
  for (const [written] of goal.matchAll(writtenKeys)) {
    const parts = written.split(/\s*\+\s*/u);
    if (parts.length === 1) {
      if (written.length > 1 && parseChord(written)) chords.push(written);
      continue;
    }
    // "2+2" or "C++" names no shortcut.
    if (!parts.some((part) => modifierName.test(part) || (part.length > 1 && parseChord(part)))) continue;
    const chord = parts.join('+');
    const parsed = parseChord(chord);
    // The PC host takes at most three modifiers. Win with a named key, and Alt with Tab, Escape or Space, arrange or
    // switch windows. Those stay unoffered.
    if (!parsed || parsed.modifiers.length > 3 || !/^[a-z0-9]+$/iu.test(parsed.key) ||
        (parsed.modifiers.includes('Win') && parsed.key.length > 1) ||
        (parsed.modifiers.includes('Alt') && /^(?:tab|escape|esc|space)$/iu.test(parsed.key))) return undefined;
    chords.push(chord);
  }
  return chords;
}

// A "then" chain names one key per step. Only a "Close it:" label or the target app's name may introduce the first.
// Only the words: optional space on both sides of an optional mark would make a long gap take seconds to read.
const chainDelimiter = /\b(?:and\s+)?(?:then|followed by)\b/iu;
const closeLabel = /^(?:close|quit|exit|shut down)(?:\s+\p{L}{2,}){0,2}:\s*/iu;
const stepForm = /^(?:(?:press|hit)\s+(?!\s))?(.+?)[.!]?$/iu;

/** The steps of a chain, each without the punctuation and space that join it to its neighbours. */
function chainSteps(goal: string): string[] {
  return goal.split(chainDelimiter).map((step, at, steps) => {
    const rest = at ? step.replace(/^[,:]?\s*/u, '') : step;
    return at < steps.length - 1 ? rest.trimEnd().replace(/[.,;]$/u, '').trimEnd() : rest;
  });
}

/** Drops a leading "In <application>" for the app that receives the keys, and no other clause. */
function withoutAppName(goal: string, application: string): string {
  const name = `in ${application}`;
  const rest = goal.slice(name.length);
  const gap = /^(?:\s*,\s*|\s+)/u.exec(rest)?.[0];
  return gap && goal.slice(0, name.length).toLowerCase() === name.toLowerCase() ? rest.slice(gap.length) : goal;
}

/** The keys of a "then" chain, or undefined unless every step is exactly one key Jarvis can send as written. */
function chainedChords(goal: string): string[] | undefined {
  const steps = chainSteps(goal.trim().replace(closeLabel, ''));
  if (steps.length < 2) return undefined;
  const chords: string[] = [];
  for (const step of steps) {
    const written = stepForm.exec(step)?.[1]?.replace(/\s+/gu, ' ').replace(/ ?\+ ?/gu, '+');
    if (!written || namedChords(written)?.[0] !== written) return undefined;
    chords.push(written);
  }
  return chords;
}

export function commonShortcutsFor(application: string, newDocument = false): readonly string[] {
  const hints = shortcutHints[application.toLowerCase()] ?? [];
  return newDocument ? hints.filter((hint) => !opensAnother(hint)) : hints;
}

export function keySequencesFor(
  application: string,
  goal: string,
  newDocument = false,
): KeySequence[] {
  const candidates = [...commonKeySequences];
  for (const hint of commonShortcutsFor(application, newDocument)) {
    const sequence = hint.split(' ')[0]!;
    candidates.push([sequence]);
  }
  if (/\b(?:close|quit|exit|shut down)\b/iu.test(goal)) candidates.push(['Alt+F4']);

  const chain = chainedChords(withoutAppName(goal.trim(), application));
  if (chain) candidates.push(chain);
  return uniqueSequences(candidates.filter(sequence => isSafeKeySequence(
    sequence,
    /\b(?:close|quit|exit|shut down)\b/iu.test(goal),
  ) && !(newDocument && sequence.some(opensAnother))));
}

export function isSafeKeySequence(value: unknown, closeIntent: boolean): value is KeySequence {
  if (!Array.isArray(value) || value.length < 1 || value.length > 4) return false;
  return value.every(chord => {
    if (typeof chord !== 'string' || chord.length > 32) return false;
    const parsed = parseChord(chord);
    if (!parsed) return false;
    const { modifiers, key } = parsed;
    if ((modifiers.includes('Win') && key.toLowerCase() === 'l') ||
        (modifiers.includes('Ctrl') && modifiers.includes('Alt') && key.toLowerCase() === 'delete'))
      return false;
    return !(modifiers.includes('Alt') && key.toLowerCase() === 'f4' && !closeIntent);
  });
}

const keepsTextKeys = new Set([
  'escape', 'esc', 'home', 'end', 'pageup', 'pagedown', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright',
]);

/** The PC app's ChangesNoText: moving around, selecting all, copying and saving. Any other chord may write. */
export function changesNoText(keys: KeySequence): boolean {
  return keys.every((chord) => {
    const parsed = parseChord(chord);
    if (!parsed || !parsed.modifiers.every((modifier) => modifier === 'Ctrl' || modifier === 'Shift')) return false;
    const key = parsed.key.toLowerCase();
    return keepsTextKeys.has(key) || (parsed.modifiers.includes('Ctrl') && ['a', 'c', 's'].includes(key));
  });
}

export function isSaveKeySequence(keys: KeySequence): boolean {
  return keys.some((chord) => {
    const parsed = parseChord(chord);
    return parsed !== undefined && parsed.key.toLowerCase() === 's' && parsed.modifiers.includes('Ctrl') &&
      !parsed.modifiers.includes('Alt') && !parsed.modifiers.includes('Win');
  });
}

/** Narrower key allow-list matching the Windows internal browser client (shared tabs only). */
export function isSafeInternalBrowserKeySequence(value: unknown): value is KeySequence {
  if (!Array.isArray(value) || value.length < 1 || value.length > 4) return false;
  return value.every(chord => {
    if (typeof chord !== 'string' || chord.length > 32) return false;
    const parsed = parseChord(chord);
    if (!parsed) return false;
    const { modifiers, key } = parsed;
    const lowerKey = key.toLowerCase();
    if (modifiers.length === 1 && modifiers[0] === 'Ctrl') {
      return lowerKey === 'a' || lowerKey === 'enter';
    }
    if (modifiers.length === 0 || (modifiers.length === 1 && modifiers[0] === 'Shift')) {
      return (key.length === 1 && key.charCodeAt(0) >= 0x21 && key.charCodeAt(0) <= 0x7e) ||
        internalBrowserNamedKeys.has(lowerKey);
    }
    return false;
  });
}

export function internalBrowserKeySequencesFor(goal: string): KeySequence[] {
  const candidates: KeySequence[] = [...internalBrowserCommonKeySequences];
  if (chainDelimiter.test(goal)) {
    // A chain is offered only whole, never one of its keys alone.
    const chain = chainedChords(goal);
    if (chain) candidates.push(chain);
  } else {
    const named = namedChords(goal) ?? [];
    // One key the browser cannot send withholds the others, which would be only part of what was asked.
    if (named.every(chord => isSafeInternalBrowserKeySequence([chord]))) {
      candidates.push(...named.map(chord => [chord]));
    }
  }
  return uniqueSequences(candidates.filter(sequence => isSafeInternalBrowserKeySequence(sequence)));
}

export function isIrreversibleKeySequence(sequence: KeySequence): boolean {
  return sequence.some(chord => {
    const parsed = parseChord(chord);
    return parsed !== undefined && (
      parsed.key.toLowerCase() === 'delete' ||
      (parsed.key.toLowerCase() === 'enter' && parsed.modifiers.includes('Ctrl'))
    );
  });
}

/** Internal browser keys that require owner confirmation (Enter, Space, Delete, alone or with Shift/Ctrl). */
export function isInternalBrowserConfirmationKeySequence(sequence: KeySequence): boolean {
  return sequence.some(chord => {
    const parsed = parseChord(chord);
    if (!parsed) return false;
    const key = parsed.key.toLowerCase();
    return key === 'enter' || key === 'space' || key === 'delete';
  });
}

export function closeIntentFor(goal: string): boolean {
  return /\b(?:close|quit|exit|shut down)\b/iu.test(goal);
}

export function keySequenceChoiceOptions(sequences: readonly KeySequence[]): Record<string, string> {
  return Object.fromEntries(sequences.map((sequence, index) => [
    `keys_${index}`,
    sequence.join(' then '),
  ]));
}

export function keySequenceFromChoice(
  choice: string,
  sequences: readonly KeySequence[],
): KeySequence | undefined {
  const match = /^keys_(\d{1,2})$/u.exec(choice);
  return match ? sequences[Number(match[1])] : undefined;
}

function parseChord(chord: string): { modifiers: string[]; key: string } | undefined {
  const plusKey = chord === '+' || chord.endsWith('++');
  const parts = plusKey
    ? chord === '+' ? [] : chord.slice(0, -2).split('+')
    : chord.split('+');
  const modifiers: string[] = [];
  for (const part of parts.slice(0, plusKey ? parts.length : -1)) {
    const modifier = ({
      ctrl: 'Ctrl',
      alt: 'Alt',
      shift: 'Shift',
      win: 'Win',
    } as const)[part!.toLowerCase() as 'ctrl' | 'alt' | 'shift' | 'win'];
    if (!modifier || modifiers.includes(modifier)) return undefined;
    modifiers.push(modifier);
  }
  const key = plusKey ? '+' : parts.at(-1)!;
  const validKey = key.length === 1
    ? key.charCodeAt(0) >= 0x21 && key.charCodeAt(0) <= 0x7e
    : namedKeys.has(key.toLowerCase()) ||
      (/^f(?:[1-9]|1[0-2])$/iu.test(key));
  if (!validKey) return undefined;
  return { modifiers, key };
}

function uniqueSequences(sequences: readonly KeySequence[]): KeySequence[] {
  const seen = new Set<string>();
  return sequences.filter(sequence => {
    const key = JSON.stringify(sequence);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
