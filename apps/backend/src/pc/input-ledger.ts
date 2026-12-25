/**
 * Everything one request has sent to the PC, shared by every press loop and tool call in the same turn, so one
 * requested action has one effect even when its outcome cannot be verified. Only a definite refusal frees it.
 */
export type PcInput =
  | { kind: 'control'; app: string; role: string; name: string; index: number; after?: string | undefined }
  | { kind: 'point'; app: string; label: string; x: number; y: number; after?: string | undefined }
  | { kind: 'keys'; app: string; keys: string; after?: string | undefined }
  | { kind: 'text'; app: string; text: string; element?: string | undefined };

/** Which of the requested clicks this is, from 1, and how many the request asks for, as the model judged them. */
export interface PcClickStep {
  readonly number: number;
  readonly of: number;
}

export interface PcInputClaim {
  /** The PC definitely did not act. */
  release(): void;
  /** The input left for the PC and nothing can say whether it happened. */
  unconfirmed(): void;
}

export const maxPcRepeats = 10;
const nearbyPx = 24;

export const nameEdges = /^[\s.,:;!?"'“”‘’]+|[\s.,:;!?"'“”‘’]+$/gu;

// Only formatting may differ between two spellings of one name: case, spacing, end punctuation and a shortcut hint.
export const labelKey = (name: string): string => name.normalize('NFKC').toLowerCase()
  .replace(/\s*\((?:(?:ctrl|control|alt|shift|win|cmd)\+[^()]*|f\d{1,2})\)\s*$/u, '')
  .replace(/\s+/gu, ' ').replace(nameEdges, '');

const words = (label: string): string[] => labelKey(label).match(/[\p{L}\p{N}]+/gu) ?? [];

function near(one: Extract<PcInput, { kind: 'point' }>, other: Extract<PcInput, { kind: 'point' }>): boolean {
  if (Math.hypot(one.x - other.x, one.y - other.y) > nearbyPx) return false;
  const said = words(one.label);
  const known = words(other.label);
  return !said.length || !known.length || said.some((word) => known.includes(word));
}

const textKey = (text: string): string => text.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();

function sameInput(one: PcInput, other: PcInput): boolean {
  if (one.app !== other.app) return false;
  if (one.kind === 'text')
    return other.kind === 'text' && textKey(one.text) === textKey(other.text) &&
      (!one.element || !other.element || one.element === other.element);
  if (other.kind === 'text') return false;
  // A press that follows other typing is another step, such as sending the second of two messages.
  if (one.after !== undefined && other.after !== undefined && textKey(one.after) !== textKey(other.after))
    return false;
  if (one.kind === 'keys') return other.kind === 'keys' && one.keys === other.keys;
  if (other.kind === 'keys') return false;
  if (one.kind === 'control') {
    const name = labelKey(one.name);
    if (other.kind === 'point') return name !== '' && name === labelKey(other.label);
    return one.role === other.role && name === labelKey(other.name) && (name !== '' || one.index === other.index);
  }
  if (other.kind === 'control') return sameInput(other, one);
  const label = labelKey(one.label);
  return (label !== '' && label === labelKey(other.label)) || near(one, other);
}

/** One input as the planner is told it was already sent. */
export const describeInput = (input: PcInput): string => {
  if (input.kind === 'keys') return `sent keyboard input ${input.keys}`;
  if (input.kind === 'text') return 'entered the user-provided text';
  if (input.kind === 'point') return `click at "${input.label || 'an unnamed point'}" in the window picture`;
  return `click on observed ${input.role}${input.name ? ` "${input.name}"` : ''}`;
};

const nameOf = (input: PcInput): string =>
  input.kind === 'control' ? input.name || input.role : input.kind === 'point' ? input.label || 'that spot' : '';

export type PcInputBlock = 'repeat' | 'complete' | 'unverified' | 'interrupted';

export const interruptedInput =
  'Jarvis stopped sending input for this request, because the window changed or the mouse or keyboard was used.';

/** Why a claim was refused, in words for Dan. */
export function blockedMessage(input: PcInput, reason: PcInputBlock): string {
  if (reason === 'interrupted') return interruptedInput;
  if (reason === 'unverified')
    return 'Jarvis could not verify what it had already sent for this request, so it sent nothing more.';
  if (reason === 'complete')
    return `Jarvis already did what this request asked and did not ${
      input.kind === 'keys' ? 'send keys' : input.kind === 'text' ? 'type' : 'click'} again.`;
  if (input.kind === 'keys') return 'Jarvis already sent those keys for this request and did not send keys again.';
  if (input.kind === 'text') return 'Jarvis already typed that text for this request and did not type again.';
  return `Jarvis already clicked "${nameOf(input)}" for this request and did not click again.`;
}

export class PcInputLedger {
  private records: {
    input: PcInput; goal: string; limit: number; closes?: string | undefined; step?: PcClickStep | undefined;
  }[] = [];
  private doubtful = false;
  private locked = false;
  private stopped = false;

  /**
   * Reserves one input before it is sent. It runs without awaiting, so parallel calls cannot both claim it.
   * `times` is how often the request asks for this input, `completes` that this finishes it, and `step` which of the
   * requested clicks it is. A step goes out once, whatever its control is called or wherever it is by then.
   */
  claim(input: PcInput, goal: string, options: {
    times?: number | undefined; completes?: boolean | undefined; wholeRequest?: boolean | undefined;
    step?: PcClickStep | undefined;
  } = {}): PcInputClaim | PcInputBlock {
    if (this.stopped) return 'interrupted';
    const asked = textKey(goal);
    const refuse = (reason: PcInputBlock): PcInputBlock => {
      this.lock();
      return reason;
    };
    if (this.records.some((record) => record.closes === '' || record.closes === asked)) return refuse('complete');
    let step = options.step;
    if (step) {
      // Counted from Dan's whole message the steps hold for the turn, from one call's goal only for that goal.
      const counted = this.records.filter((record) => record.step && (options.wholeRequest || record.goal === asked));
      // The first count stands, so a later look at a changed window cannot ask for more clicks.
      step = { number: step.number, of: counted[0]?.step!.of ?? step.of };
      if (step.number > step.of) return refuse('complete');
      if (counted.some((record) => record.step!.number === step!.number)) return refuse('repeat');
    }
    const made = this.records.filter((record) => sameInput(record.input, input));
    const limit = made[0]?.limit ?? Math.min(Math.max(Math.trunc(options.times ?? 1) || 1, 1), maxPcRepeats);
    if (made.length >= limit) return refuse('repeat');
    if (this.locked) return 'unverified';
    // Typing never ends a request, or a wrong answer would block the press that sends it.
    const finishes = options.completes === true && input.kind !== 'text' && made.length + 1 >= limit;
    const record = {
      input, goal: asked, limit, step,
      // Read from Dan's whole message it ends the request; from one call's goal, only that goal.
      closes: finishes ? (options.wholeRequest ? '' : asked) : undefined,
    };
    this.records.push(record);
    return {
      release: () => {
        this.records = this.records.filter((other) => other !== record);
      },
      unconfirmed: () => {
        this.doubtful = true;
        this.lock();
      },
    };
  }

  /**
   * Once what was sent cannot be verified, the request sends nothing more: the same action can otherwise go out
   * again another way, such as by key or by the other kind of click, which nothing here can recognise.
   */
  lock(): void {
    if (this.records.length) this.locked = true;
  }

  /** Dan took over, or what Jarvis looked at is gone: nothing more goes out for this request, sent or not. */
  stop(): void {
    this.stopped = true;
  }

  get interrupted(): boolean {
    return this.stopped;
  }

  /** Whether this turn already sent the app something for the same goal. */
  sentFor(goal: string, app: string): boolean {
    const asked = textKey(goal);
    return this.records.some((record) => record.goal === asked && record.input.app === app);
  }

  /** An input left for the PC without an answer, so no later check of this request can call it complete. */
  get uncertain(): boolean {
    return this.doubtful;
  }

  history(): string[] {
    return this.records.slice(-20).map((record) => describeInput(record.input));
  }

  clickedLabels(): string[] {
    return this.records.flatMap(({ input }) => input.kind === 'control'
      ? [input.name || input.role]
      : input.kind === 'point' ? [input.label || `the point ${input.x},${input.y}`] : []);
  }
}
