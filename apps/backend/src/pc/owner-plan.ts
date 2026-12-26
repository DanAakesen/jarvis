import { z } from 'zod';
import { literalOwnerSpans, maxPcRepeats } from './input-ledger.js';

// Source is a verbatim fragment. Its one-based occurrence distinguishes identical mentions
// without asking a language model to count UTF-16 offsets.
const mention = z.strictObject({ source: z.string(), occurrence: z.int() });
const action = mention.extend({
  kind: z.enum(['click', 'description', 'keys', 'outcome', 'text', 'replace', 'scroll_up', 'scroll_down']),
  whenVisible: mention.nullable(),
  proposedShortcut: z.string().nullable(),
  target: z.string(),
  count: z.int(),
});
const plan = z.strictObject({
  mode: z.enum(['actions', 'outcome', 'none']),
  actions: z.array(action),
  excluded: z.array(mention),
});
export const ownerResponseSchema = { name: 'pc_owner_plan', schema: z.toJSONSchema(plan, { target: 'draft-7' }) };
export type OwnerResponse = z.infer<typeof plan>;
export type OwnerAction = z.infer<typeof action>;
export type ReadOwnerPlan = (request: string, signal: AbortSignal) => Promise<OwnerResponse | undefined>;

function locate(request: string, { source, occurrence }: z.infer<typeof mention>) {
  if (!source.trim() || occurrence < 1) return undefined;
  let start = -source.length;
  for (let i = 0; i < occurrence; ++i) {
    start = request.indexOf(source, start + source.length);
    if (start < 0) return undefined;
  }
  return { start, end: start + source.length };
}

type Span = { start: number; end: number };
const overlaps = (a: Span, b: Span) => a.start < b.end && b.start < a.end;
const citedLabel = (request: string, span: Span, value: string) =>
  literalOwnerSpans(request, value).some(hit => hit.start >= span.start && hit.end <= span.end);
const reject = (stage: string, reason: string, path = '') =>
  ({ interpretation: undefined, rejection: { stage, reason, path } });
const accept = (interpretation: OwnerResponse) => ({ interpretation, rejection: null });

/** Return the first failed invariant without retaining or logging any rejected content. */
export function decodeOwnerResponse(request: string, content: string | undefined) {
  if (!content) return reject('json', 'empty');
  let decoded: unknown;
  try { decoded = JSON.parse(content); } catch { return reject('json', 'invalid_json'); }
  const parsed = plan.safeParse(decoded);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    return reject('schema', issue.code, issue.path.join('.'));
  }
  const answer = parsed.data;
  if (answer.mode === 'none') return reject('mode', 'none');
  if (answer.mode === 'outcome') return answer.actions.length || answer.excluded.length
    ? reject('mode', 'outcome_with_references') : accept(answer);
  if (!answer.actions.length) return reject('mode', 'missing_actions');

  const excluded: Span[] = [];
  for (const [index, ref] of answer.excluded.entries()) {
    const span = locate(request, ref);
    if (!span) return reject('source', 'missing_occurrence', `excluded.${index}`);
    excluded.push(span);
  }
  let end = 0;
  for (const [index, step] of answer.actions.entries()) {
    const path = `actions.${index}`;
    const span = locate(request, step);
    if (!span) return reject('source', 'missing_occurrence', path);
    if (span.start < end) return reject('source', 'reused_or_reversed', path);
    if (excluded.some(ref => overlaps(span, ref))) return reject('source', 'excluded', path);
    if (step.count < 1 || step.count > maxPcRepeats) return reject('count', 'out_of_range', path);
    if (!step.target.trim() || !step.source.includes(step.target)) return reject('target', 'not_cited', path);
    // A standalone label elsewhere cannot validate a fragment of a different label at this occurrence.
    if ((step.kind === 'click' || step.kind === 'keys') && !citedLabel(request, span, step.target))
      return reject('target', 'partial_label', path);
    if (step.kind === 'outcome') {
      if (!step.proposedShortcut?.trim()) return reject('shortcut', 'missing_proposal', path);
    } else if (step.proposedShortcut !== null) return reject('shortcut', 'unexpected_proposal', path);
    if (step.whenVisible) {
      const condition = locate(request, step.whenVisible);
      if (!condition) return reject('condition', 'missing_occurrence', path);
      if (excluded.some(ref => overlaps(condition, ref))) return reject('condition', 'excluded', path);
      if (!citedLabel(request, condition, step.whenVisible.source)) return reject('condition', 'partial_label', path);
    }
    end = span.end;
  }
  return accept(answer);
}

export function readOwnerResponse(request: string, content: string | undefined): OwnerResponse | undefined {
  return decodeOwnerResponse(request, content).interpretation;
}
