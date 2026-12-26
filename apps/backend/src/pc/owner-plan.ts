import { z } from 'zod';
import { maxPcRepeats } from './input-ledger.js';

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

/** A structurally valid answer can still cite absent, reused, reversed or excluded words. */
export function readOwnerResponse(request: string, content: string | undefined): OwnerResponse | undefined {
  if (!content) return undefined;
  let decoded: unknown;
  try { decoded = JSON.parse(content); } catch { return undefined; }
  const answer = plan.safeParse(decoded).data;
  if (!answer || answer.mode === 'none') return undefined;
  if (answer.mode === 'outcome') return answer.actions.length || answer.excluded.length ? undefined : answer;
  if (!answer.actions.length) return undefined;
  const excluded = answer.excluded.map(ref => locate(request, ref));
  let end = 0;
  for (const step of answer.actions) {
    const span = locate(request, step);
    if (!span || span.start < end || excluded.some(ref => !ref || (span.start < ref.end && ref.start < span.end)))
      return undefined;
    if (step.count < 1 || step.count > maxPcRepeats || !step.target.trim() || !step.source.includes(step.target))
      return undefined;
    // A literal chord has to be cited, an inferred one belongs to a separately cited outcome.
    if (step.kind === 'outcome' ? !step.proposedShortcut?.trim() : step.proposedShortcut !== null) return undefined;
    if (step.whenVisible) {
      const condition = locate(request, step.whenVisible);
      if (!condition || excluded.some(ref => !ref || (condition.start < ref.end && ref.start < condition.end)))
        return undefined;
    }
    end = span.end;
  }
  return answer;
}
