import type { OwnerAction, ReadOwnerPlan } from './owner-plan.js';

/**
 * Everything one request has sent to the PC, shared by every press loop and tool call in the same turn, so one
 * requested action has one effect even when its outcome cannot be verified. Only a definite refusal frees it.
 */
export type PcInput =
  | { kind: 'control'; app: string; role: string; name: string; index: number; after?: string | undefined }
  | { kind: 'point'; app: string; label: string; x: number; y: number; after?: string | undefined }
  | { kind: 'keys'; app: string; keys: string; after?: string | undefined }
  | { kind: 'text'; app: string; text: string; element?: string | undefined };

/** What a click model says with a click: every click asked for, in order, and which of them this one is, from 1. */
export interface PcPlannedClick {
  readonly plan?: readonly string[] | undefined;
  readonly step?: number | undefined;
}

/** Decision picks a control and its count independently of the point proposal. */
export interface PcClickIntent {
  readonly intent?: OwnerIntent | undefined;
  readonly name: string | undefined;
  /** Dan's word for the control where it differs from the shown name, such as "seven" for "7". */
  readonly written?: string | undefined;
  /** The word of Dan's message Decision named for the control, whether or not it differs from the shown name. */
  readonly named?: string | undefined;
  readonly times: number;
  readonly completes: boolean | undefined;
  readonly bounds?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | undefined;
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

export const textKey = (text: string): string => text.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();

// A name of punctuation alone, such as a decimal point, keeps its own text.
export const planKey = (name: string): string => labelKey(name) || textKey(name);

// A digit and its English or Danish number word name one control, nothing else does.
const digitNames = new Map(['zero nul', 'one en et', 'two to', 'three tre', 'four fire', 'five fem', 'six seks',
  'seven syv', 'eight otte', 'nine ni'].flatMap((names, digit) => names.split(' ').map(name => [name, String(digit)])));
// Only after a digit does a trailing role word say no more than the digit: "7 button". Elsewhere "Save button" is a name.
const roleWords = new Set(['button', 'key', 'knap', 'knappen']);

const numeralKey = (name: string): string => {
  const key = planKey(name);
  const whole = digitNames.get(key);
  if (whole) return whole;
  const parts = key.split(' ');
  const digit = parts.length === 2 ? digitNames.get(parts[0]!) ?? (/^\d$/u.test(parts[0]!) ? parts[0] : undefined) : undefined;
  return digit && roleWords.has(parts[1]!) ? digit : key;
};

/**
 * Whether two names mean one control, also as a digit and its number word ("seven", "Syv", "7"), with or without a
 * trailing "button". Only for a name already chosen for a control; it is no way to find one.
 */
export const sameControlName = (one: string, other: string): boolean => numeralKey(one) === numeralKey(other);

const isClick = (input: PcInput): boolean => input.kind === 'control' || input.kind === 'point';

/** Whether this is the planned click. A listed control's role may follow either name. */
function isPlanned(input: PcInput, planned: string): boolean {
  if (input.kind === 'point') return sameControlName(input.label, planned);
  if (input.kind !== 'control') return false;
  const role = input.role.toLowerCase();
  return sameControlName(input.name, planned) || planKey(input.name) === `${planKey(planned)} ${role}` ||
    `${planKey(input.name)} ${role}` === planKey(planned);
}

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

export type PcInputBlock = 'repeat' | 'complete' | 'planned' | 'unplanned' | 'unverified' | 'interrupted';

export const interruptedInput =
  'Jarvis stopped sending input for this request, because the window changed or the mouse or keyboard was used.';
export const unverifiedInput =
  'Jarvis could not verify what it had already sent for this request, so it sent nothing more.';

/** Why a claim was refused, in words for Dan. */
export function blockedMessage(input: PcInput, reason: PcInputBlock): string {
  if (reason === 'interrupted') return interruptedInput;
  if (reason === 'unverified') return unverifiedInput;
  if (reason === 'complete')
    return `Jarvis already did what this request asked and did not ${
      input.kind === 'keys' ? 'send keys' : input.kind === 'text' ? 'type' : 'click'} again.`;
  if (reason === 'planned') return 'Jarvis already made every click this request asked for and did not click again.';
  if (reason === 'unplanned') return 'Jarvis did not click: that was not the next click this request asked for.';
  if (input.kind === 'keys') return 'Jarvis already sent those keys for this request and did not send keys again.';
  if (input.kind === 'text') return 'Jarvis already typed that text for this request and did not type again.';
  return `Jarvis already clicked "${nameOf(input)}" for this request and did not click again.`;
}

export type OwnerIntent =
  | { kind: 'order'; requested: readonly SourceSpan[]; excluded: readonly SourceSpan[] }
  | { kind: 'keys'; keys: string }
  | { kind: 'named' | 'description' | 'text' | 'scroll' | 'none' };

type SourceSpan = { start: number; end: number; value: string; operation?: 'click' | 'keys' };
type RequestedStep = {
  kind: 'click' | 'keys' | 'text' | 'scroll';
  target: string;
  source?: SourceSpan | undefined;
  times: number;
  completes: boolean | undefined;
  position: number;
  identity?: string | undefined;
};

/** Locate literal references without deciding what the words around them mean. */
export function ownerSpans(request: string, value: string): SourceSpan[] {
  return literalOwnerSpans(textKey(request), textKey(value));
}

// The verbatim reader needs offsets in the original message, before case or whitespace folding.
export function literalOwnerSpans(text: string, target: string): SourceSpan[] {
  const spans: SourceSpan[] = [];
  if (!target) return spans;
  const boundary = (index: number) => !/[\p{L}\p{N}]/u.test(text[index] ?? '');
  for (let at = text.indexOf(target); at >= 0; at = text.indexOf(target, at + target.length)) {
    if (boundary(at - 1) && boundary(at + target.length))
      spans.push({ start: at, end: at + target.length, value: target });
  }
  return spans;
}

/** One owner message, with the original references retained across changes of screen and tool goal.
 * Decision selects the operation. Only owner references and observations bind it to a specific step.
 */
export class PcActionPlan {
  private request?: string;
  private denied = false;
  private owner?: string;
  private sequence?: readonly OwnerAction[];

  /** `opened`: apps the PC proved it opened for this request. Their first mention asks for no further input. */
  constructor(readonly opened = new Set<string>()) {}

  private handled(ref: SourceSpan): boolean {
    return this.excluded.has(ref.start) || [...this.opened].some(app => {
      const done = ownerSpans(this.request ?? '', app)[0];
      return done !== undefined && ref.start < done.end && done.start < ref.end;
    });
  }

  // runAction serializes proposals for the turn. No retry gets a new interpretation.
  async prepare(request: string, read: ReadOwnerPlan, signal: AbortSignal): Promise<boolean> {
    if (this.owner !== undefined) return !this.denied && this.owner === request;
    this.owner = request;
    const answer = await read(request, signal).catch(() => undefined);
    if (!answer || answer.mode === 'none') this.refuse();
    if (answer?.mode === 'actions') {
      this.request = request;
      this.sequence = answer.actions.flatMap(step => Array<OwnerAction>(step.count).fill(step));
    }
    return !this.denied;
  }

  get expected() { return this.sequence?.[this.steps.length]; }

  // Never look in the accumulated references. A condition belongs to this step on this observation.
  conditionHolds(items: readonly { name: string }[]): boolean {
    const condition = this.expected?.whenVisible;
    return !condition || items.some(item => planKey(item.name) === planKey(condition.source));
  }

  completion(proposed?: boolean) {
    return this.sequence && this.steps.length + 1 < this.sequence.length ? false : proposed;
  }

  /** A rejected owner judgment belongs to this turn, even before a window or input is claimed. */
  refuse() { this.denied = true; }
  get refused() { return this.denied; }
  private readonly references = new Map<number, SourceSpan>();
  private readonly steps: RequestedStep[] = [];
  private readonly shortcuts = new Set<string>();
  private pending?: RequestedStep | undefined;
  private through = 0;
  private order?: Extract<OwnerIntent, { kind: 'order' }>;
  private readonly excluded = new Set<number>();

  observe(request: string, labels: readonly string[], shortcuts: readonly (readonly string[])[] = []): void {
    this.request ??= request;
    for (const sequence of shortcuts) this.shortcuts.add(textKey(sequence.join(' ')));
    const controls = new Set(labels.map(textKey));
    for (const name of [...labels, ...shortcuts.flat()]) {
      for (const span of ownerSpans(this.request, name)) {
        const current = this.references.get(span.start);
        if (!current || current.end < span.end || (current.end === span.end && controls.has(span.value)))
          this.references.set(span.start, { ...span, operation: controls.has(span.value) ? 'click' : 'keys' });
      }
    }
  }

  get active() { return this.request !== undefined; }

  get completedRequest() {
    return this.steps.at(-1)?.completes === true && !this.outstanding;
  }

  private remainingReferences() {
    const ordered = [...this.references.values()].filter(ref => ref.start >= this.through && !this.handled(ref))
      .sort((a, b) => a.start - b.start);
    let through = 0;
    return ordered.filter(ref => {
      if (ref.start < through) return false;
      through = ref.end;
      return true;
    });
  }

  private nextReference() { return this.remainingReferences()[0]; }

  /** Only owner spans, never a point model's list or PI's paraphrase. Preserve offsets for
   * identical occurrences. A later proposal cannot reclassify an excluded mention. */
  intentOptions(): Record<string, OwnerIntent> {
    const refs = this.remainingReferences();
    const options: Record<string, OwnerIntent> = {
      none: { kind: 'none' }, description: { kind: 'description' }, text: { kind: 'text' }, scroll: { kind: 'scroll' },
    };
    if (refs.length) options.ordered = { kind: 'order', requested: refs, excluded: [] };
    else options.named = { kind: 'named' };
    if (refs.length > 1 && refs.length <= maxPcRepeats && !this.order) {
      refs.forEach((ref, index) => {
        const others = refs.filter(other => other !== ref);
        options['only_' + index] = { kind: 'order', requested: [ref], excluded: others };
        if (refs.length > 2) options['except_' + index] = { kind: 'order', requested: others, excluded: [ref] };
      });
    }
    return options;
  }

  shortcutAfter(control: string): boolean {
    if (!this.request) return false;
    const source = ownerSpans(this.request, control).find(span => span.start >= this.through);
    return !!source && this.remainingReferences().some(ref => ref.start >= source.end && this.shortcuts.has(ref.value));
  }

  get expectsShortcut(): boolean {
    const next = this.nextReference();
    return this.steps.at(-1)?.completes === false && !!next && this.shortcuts.has(next.value);
  }

  private sourceOf(target: string) {
    return ownerSpans(this.request ?? '', target).find(span => span.start >= this.through && !this.handled(span));
  }

  /**
   * The shown name of a control that Dan named with its role, as in "7 button", when the screen shows only "7" at the
   * same place of his message. The press is then bound to the exact reference the screen gave, never to another place
   * or another word. Anything else, also a different occurrence, keeps Dan's own phrase.
   */
  reference(named: string, shown: string): string {
    if (this.sequence || !this.request || planKey(named) === planKey(shown) || !sameControlName(named, shown)) return named;
    const wanted = this.sourceOf(named);
    const seen = this.sourceOf(shown);
    if (!wanted || !seen || seen.start !== wanted.start || seen.end >= wanted.end) return named;
    return roleWords.has(textKey(this.request).slice(seen.end, wanted.end).trim()) ? shown : named;
  }

  // A changed index alone can be a redraw. Require a second requested occurrence
  // and two different members of the same host-verified group.
  distinctControl(name: string, identity: string): boolean {
    const next = this.order?.requested.find(ref => ref.start >= this.through);
    const previous = this.steps.filter(step => step.kind === 'click' && step.target === planKey(name));
    const requested = this.sequence ? this.expected?.kind === 'click' && planKey(this.expected.target) === planKey(name)
      : next?.operation === 'click' && next.value === textKey(name);
    return requested && previous.length > 0 &&
      previous.every(step => step.identity !== undefined && step.identity !== identity && step.times === 1);
  }

  private repeatAllowed(kind: RequestedStep['kind'], target: string, identity?: string) {
    const made = this.steps.filter(step => step.kind === kind && step.target === planKey(target) &&
      step.identity === identity);
    return made.length > 0 && made.length < made[0]!.times;
  }

  // Normalized offsets are for comparing references only. Every decision sees the full original request.
  private get hasRemainingWords() {
    return !!this.request && !!textKey(this.request).slice(this.through).replace(nameEdges, '');
  }

  get outstanding(): string | undefined {
    const last = this.steps.at(-1);
    if (!last) return undefined;
    if (this.sequence) return this.expected || this.pending || last.completes === false
      ? `Jarvis sent ${this.steps.length} input(s), but did not verify the rest of the request.` : undefined;
    const missingRepeat = this.steps.some(step => step.times > 1 && this.steps.filter(other =>
      other.kind === step.kind && other.target === step.target && other.identity === step.identity).length < step.times);
    const unresolved = this.order?.requested.some(span => span.start >= this.through) ||
      (last.completes === undefined && last.source && this.nextReference());
    if (last.completes === false || this.pending || missingRepeat || unresolved)
      return `Jarvis sent ${this.steps.length} input(s), but did not verify the rest of the request.`;
    return undefined;
  }

  /** A refused attempt can locate this same step again without getting a different edit or shortcut. */
  bind(kind: RequestedStep['kind'], target: string, times: number, completes?: boolean, identity?: string,
    evidence?: 'description' | 'independent', intent?: OwnerIntent, replace = false) {
    if (this.request === undefined) return true;
    const value = planKey(target);
    const previous = this.steps.at(-1);
    const position = this.steps.length;
    const authorizedRepeat = this.repeatAllowed(kind, target, identity);
    if (this.denied || !intent || intent.kind === 'none') {
      this.refuse();
      return false;
    }
    if (intent.kind === 'order') {
      if (!intent.requested.length || (kind !== 'keys' && kind !== 'click')) return false;
      if (!this.order) {
        this.order = intent;
        for (const ref of intent.excluded) this.excluded.add(ref.start);
      }
    } else if (intent.kind === 'named' || intent.kind === 'description') {
      if (kind !== 'click') return false;
    } else if (intent.kind !== kind || (intent.kind === 'keys' && intent.keys !== target)) return false;

    const next = this.nextReference();
    const source = this.sourceOf(target);
    if (this.pending && (this.pending.kind !== kind || this.pending.target !== value ||
        this.pending.identity !== identity || this.pending.times !== times)) return false;
    if (this.sequence) {
      const expected = this.expected;
      if (!expected || times !== expected.count) return false;
      const matches = kind === 'text' ? expected.kind === (replace ? 'replace' : 'text') && expected.target === target
        : kind === 'scroll' ? expected.kind === target
        : kind === 'keys' ? (expected.kind === 'keys' && expected.target === target) ||
          (expected.kind === 'outcome' && expected.proposedShortcut === target && intent.kind === 'keys')
        : expected.kind === 'description' ? intent.kind === 'description' && !!evidence
        : expected.kind === 'click' && planKey(expected.target) === value;
      if (!matches) return false;
      const sameOccurrence = this.sequence[position - 1] === expected;
      if (sameOccurrence && (previous?.identity !== identity || previous?.target !== value)) return false;
      if (!sameOccurrence && identity && this.steps.some(step => step.target === value && step.identity === identity))
        return false;
      this.pending = { kind, target: value, source, times, completes: this.completion(completes), position, identity };
      return true;
    }
    const expected = this.order?.requested.find(ref => ref.start >= this.through);
    if (expected && !authorizedRepeat &&
        (source?.start !== expected.start || source.end !== expected.end || kind !== expected.operation)) return false;
    if (this.order?.excluded.some(ref => ref.value === value) && !source && !authorizedRepeat) return false;
    if (intent.kind === 'named' && !source && !authorizedRepeat) return false;
    if (previous?.completes === true && !authorizedRepeat) return false;
    if (!authorizedRepeat && !source) {
      if (previous && !this.hasRemainingWords) return false;
      if (kind === 'keys' && (intent.kind !== 'keys' || this.expectsShortcut || (next && completes === undefined)))
        return false;
      if (kind === 'click' && !evidence) return false;
    }
    if (kind === 'text' && (!source || !this.request.includes(target))) return false;
    if (kind === 'click' && next && (!source || next.start < source.start) &&
        !authorizedRepeat && evidence !== 'description') return false;
    if (kind === 'keys' && source && next && next.start < source.start) return false;
    this.pending = { kind, target: value, source, times, completes, position, identity };
    return true;
  }

  sent(): void {
    if (!this.pending) return;
    this.steps.push(this.pending);
    if (this.pending.source) this.through = this.pending.source.end;
    this.pending = undefined;
  }
}

export class PcInputLedger {
  private records: {
    input: PcInput; goal: string; limit: number; identity?: string | undefined;
    /** The scope whose list this click was claimed under, so that list says how often it repeats. */
    listed?: string | undefined;
    closes?: string | undefined;
  }[] = [];
  /** The clicks each request was first said to ask for; '' holds the list read from Dan's whole message. */
  private readonly plans = new Map<string, readonly string[]>();
  private readonly intentions = new Map<string, Promise<PcClickIntent>>();
  private readonly pendingPoints = new Set<string>();
  private readonly edits = new Map<string, boolean>();
  readonly actions = new PcActionPlan();
  private actionTail?: Promise<void>;

  /** Resolve concurrent proposals in arrival order. Only the original request's pc_act calls queue here. */
  async runAction<T>(run: () => Promise<T>): Promise<T> {
    const earlier = this.actionTail;
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    this.actionTail = current;
    try {
      // The first call must record its held window synchronously, before any later tool takes over.
      if (earlier) await earlier;
      return await run();
    } finally {
      if (this.actionTail === current) delete this.actionTail;
      release();
    }
  }

  /** Even a successful subgoal can leave the original request unfinished. */
  get outstanding(): string | undefined {
    for (const [scope, targets] of this.plans) {
      const made = this.clicks(scope).length;
      if (made > 0 && made < targets.length)
        return `Jarvis made ${made} of ${targets.length} requested clicks. The remaining clicks are not verified.`;
    }
    return this.actions.outstanding;
  }

  selectedAll(app: string): boolean {
    const last = this.records.at(-1)?.input;
    return last?.kind === 'keys' && last.app === app && last.keys.toLowerCase() === 'ctrl+a';
  }

  refusedInsertion(app: string): boolean {
    return this.edits.get(app) === false && !this.records.some(record =>
      (record.input.kind === 'text' || record.input.kind === 'keys') && record.input.app === app);
  }

  private locked = false;
  private inputSealed = false;
  private stopped = false;
  // The PC app's count of Dan's own input when this request first reached it.
  private baseline: number | undefined;
  /** The window an unfinished run of this request works in. Another one in its place is a takeover, not a new target. */
  runWindow: string | undefined;

  get hasClicks(): boolean {
    return this.records.some(({ input }) => isClick(input));
  }

  /** While the first point remains unresolved, a retry may locate it again but cannot switch to another input. */
  expectPoint(goal: string, wholeRequest: boolean): void {
    this.pendingPoints.add(wholeRequest ? '' : textKey(goal));
  }

  awaitingPoint(goal: string): boolean {
    return !this.hasClicks && (this.pendingPoints.has('') || this.pendingPoints.has(textKey(goal)));
  }

  /** One decision even across concurrent calls, a rejected point, or a differently worded retry. */
  clickIntent(goal: string, wholeRequest: boolean, index: number,
    decide: () => Promise<PcClickIntent>): Promise<PcClickIntent> {
    const scope = JSON.stringify([wholeRequest ? '' : textKey(goal), index]);
    const decision = this.intentions.get(scope) ?? decide();
    this.intentions.set(scope, decision);
    return decision;
  }

  /** A retry of a refused write cannot promote it to a replacement. */
  sameEdit(app: string, replace: boolean): boolean {
    if (!this.edits.has(app)) this.edits.set(app, replace);
    return this.edits.get(app) === replace;
  }

  /**
   * Reserves one input before it is sent. It runs without awaiting, so parallel calls cannot both claim it.
   * `times` is how often the request asks for this input and `completes` that this finishes it. `planned` comes from
   * a click model's list of every click the request asks for: the first list stands, and clicks go out only in its
   * order, however a later look names a control or wherever it finds one.
   */
  claim(input: PcInput, goal: string, options: {
    times?: number | undefined; completes?: boolean | undefined; wholeRequest?: boolean | undefined;
    planned?: PcPlannedClick | undefined;
    identity?: string | undefined;
  } = {}): PcInputClaim | PcInputBlock {
    if (this.stopped) return 'interrupted';
    const asked = textKey(goal);
    const refuse = (reason: PcInputBlock): PcInputBlock => {
      this.lock();
      return reason;
    };
    if (this.records.some((record) => record.closes === '' || record.closes === asked)) return refuse('complete');
    // Read from Dan's whole message a list and an end hold for the turn, from one call's goal only for that goal.
    const scope = options.wholeRequest ? '' : asked;
    const clicked = this.clicks(scope);
    const given = options.planned;
    const plan = isClick(input)
      ? this.plans.get(scope) ??
        (given && (given.plan?.length ? given.plan : [input.kind === 'point' ? input.label : '']))
      : undefined;
    if (plan) {
      if (clicked.length >= plan.length) return refuse('planned');
      if ((given && (given.step ?? 1) !== clicked.length + 1) || !isPlanned(input, plan[clicked.length]!))
        return refuse('unplanned');
    }
    // A list says which of its clicks repeat; anything else goes out as often as it was asked for.
    const made = this.records.filter((record) => !(plan && record.listed === scope) && sameInput(record.input, input));
    if (input.kind === 'control' && made.length && (options.identity !== undefined || made[0]?.identity !== undefined)) {
      const current = options.identity;
      // Missing evidence, a new window, or any change to the set leaves continuity unknown.
      if (!current || made.some(record => !record.identity || record.identity.slice(0, 32) !== current.slice(0, 32)))
        return refuse('unverified');
      if (this.actions.distinctControl(input.name, current)) made.length = 0;
      else if (made.some(record => record.identity !== current)) return refuse('repeat');
    }
    const limit = made[0]?.limit ??
      (plan ? 1 : Math.min(Math.max(Math.trunc(options.times ?? 1) || 1, 1), maxPcRepeats));
    if (made.length >= limit) return refuse('repeat');
    if (this.locked) return 'unverified';
    // Typing never ends a request, or a wrong answer would block the press that sends it.
    const finishes = this.actions.completion(options.completes) === true && input.kind !== 'text' &&
      (plan ? clicked.length + 1 >= plan.length : made.length + 1 >= limit);
    const record = {
      input, goal: asked, limit, identity: options.identity, listed: plan ? scope : undefined, closes: finishes ? scope : undefined,
    };
    this.records.push(record);
    if (plan && !this.plans.has(scope)) this.plans.set(scope, [...plan]);
    return {
      release: () => {
        this.records = this.records.filter((other) => other !== record);
      },
      unconfirmed: () => this.seal(),
    };
  }

  /** After a refused claim nothing more is claimed, so what was refused cannot go out another way. */
  lock(): void {
    if (this.records.length) this.locked = true;
  }

  /**
   * Once something was sent whose outcome cannot be verified, the request sends no further input by any tool: the
   * same action can otherwise go out again another way, such as by key, which nothing here can recognise.
   */
  seal(): void {
    this.inputSealed = true;
    this.locked = true;
  }

  get sealed(): boolean {
    return this.inputSealed;
  }

  /** Dan took over, or what Jarvis looked at is gone: nothing more goes out for this request, sent or not. */
  stop(): void {
    this.stopped = true;
  }

  get interrupted(): boolean {
    return this.stopped;
  }

  /** Every answer carries the count; a later one that differs means Dan used his mouse or keyboard meanwhile. */
  observeUserInput(count: number): void {
    this.baseline ??= count;
    if (count !== this.baseline) this.stop();
  }

  /** The count the PC must still be at to act for this request. */
  get userInputSince(): number | undefined {
    return this.baseline;
  }

  /** The list this request's clicks follow, and how many of them are made. */
  planned(goal: string, wholeRequest: boolean):
  { readonly targets: readonly string[]; readonly made: number } | undefined {
    const scope = wholeRequest ? '' : textKey(goal);
    const targets = this.plans.get(scope);
    return targets && { targets, made: this.clicks(scope).length };
  }

  private clicks(scope: string) {
    return this.records.filter((record) => isClick(record.input) && (scope === '' || record.goal === scope));
  }

  /** Whether this turn already sent the app something for the same goal. */
  sentFor(goal: string, app: string): boolean {
    const asked = textKey(goal);
    return this.records.some((record) => record.goal === asked && record.input.app === app);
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
