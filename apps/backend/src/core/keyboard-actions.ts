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
const opensAnother = (chord: string): boolean => /^ctrl\+(?:shift\+)?[nt]\b/iu.test(chord);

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

  const mentioned = [...goal.matchAll(
    /\b(?:Ctrl|Alt|Shift|Win)\s*\+\s*[A-Za-z0-9]|(?:Enter|Tab|Escape|Esc|Space|Backspace|Delete|Insert|Home|End|PageUp|PageDown|ArrowUp|ArrowDown|ArrowLeft|ArrowRight)\b/giu,
  )].map(match => match[0]!.replace(/\s+/gu, ''));
  if (/\b(?:then|followed by)\b/iu.test(goal) && mentioned.length >= 2 && mentioned.length <= 4) {
    candidates.push(mentioned);
  }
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
  const mentioned = [...goal.matchAll(
    /\b(?:Ctrl|Shift)\s*\+\s*(?:Enter|Tab|Escape|Esc|Space|Backspace|Delete|Home|End|PageUp|PageDown|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|[A-Za-z0-9])\b|\b(?:Enter|Tab|Escape|Esc|Space|Backspace|Delete|Home|End|PageUp|PageDown|ArrowUp|ArrowDown|ArrowLeft|ArrowRight)\b/giu,
  )].map(match => match[0]!.replace(/\s+/gu, ''));
  for (const chord of mentioned) candidates.push([chord]);
  if (/\b(?:then|followed by)\b/iu.test(goal) && mentioned.length >= 2 && mentioned.length <= 4) {
    candidates.push(mentioned);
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
