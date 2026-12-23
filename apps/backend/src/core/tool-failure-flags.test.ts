import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { classifyResultStatus, type ResultStatusCategory } from '../pi/action-outcome.js';
import { confirmToolCall } from './tool-calls.js';

/**
 * A ToolFailure whose text says the work may have happened, or that only part of it did, must carry `outcomeUnknown`. Without it
 * the confirmation Dan reads starts with "Not done.", which contradicts the sentence after it, and the PI door runs the call again
 * when the model repeats it. This reads the source and covers every ToolFailure whose text is written out in the call; one built
 * from a variable or another function is not seen here and is listed by hand in docs/decisions.md.
 */
const root = new URL('..', import.meta.url);

/** What a text says when the outcome is not known or only part of the work was done. */
const saysTheWorkMayHaveHappened = [
  /\bmay (?:already )?have\b/iu, // "may have committed", "may already have been applied"
  /\bmay not have\b/iu, // "the action may not have happened"
  /\bmay or may not\b/iu,
  /\bcould(?: not|n’t) (?:be )?confirm/iu, // "could not be confirmed", "couldn’t confirm"
  /\bnot confirmed as\b/iu, // "was not confirmed as saved"
  /\bcould not be verified or (?:saved|applied)\b/iu, // "could not be verified or saved": the save may have happened
  /\b(?:saved|created|stored|applied|queued|completed), but\b/iu, // "was saved, but …", "The task completed, but …"
  /\boutcome (?:is|was) unknown\b/iu,
];
const saysNothingWasDone = /\b(?:nothing|no \w+) (?:was|were) (?:done|written|saved|created|started|changed|sent)\b/iu;
const marked = /outcomeUnknown|mayHaveHappened/u;

function endOfString(source: string, start: number): number {
  for (let index = start + 1; index < source.length; index += 1) {
    if (source[index] === '\\') index += 1;
    else if (source[index] === source[start]) return index;
  }
  return source.length;
}

function endOfBraces(source: string, open: number): number {
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (char === '\'' || char === '"') index = endOfString(source, index);
    else if (char === '`') index = endOfTemplate(source, index);
    else if (char === '{') depth += 1;
    else if (char === '}' && (depth -= 1) === 0) return index;
  }
  return source.length;
}

function endOfTemplate(source: string, start: number): number {
  for (let index = start + 1; index < source.length; index += 1) {
    if (source[index] === '\\') index += 1;
    else if (source[index] === '`') return index;
    else if (source[index] === '$' && source[index + 1] === '{') index = endOfBraces(source, index + 1);
  }
  return source.length;
}

/** The index of the parenthesis that closes the one at `open`. */
function endOfCall(source: string, open: number): number {
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (char === '\'' || char === '"') index = endOfString(source, index);
    else if (char === '`') index = endOfTemplate(source, index);
    else if (char === '(') depth += 1;
    else if (char === ')' && (depth -= 1) === 0) return index;
  }
  return source.length;
}

function toolFailureCalls(): { where: string; call: string }[] {
  const calls: { where: string; call: string }[] = [];
  for (const file of readdirSync(root, { recursive: true }) as string[]) {
    if (!file.endsWith('.ts') || /\.test\.ts$|testkit|\.d\.ts$/u.test(file)) continue;
    const source = readFileSync(new URL(file, root), 'utf8');
    for (let at = source.indexOf('new ToolFailure('); at >= 0; at = source.indexOf('new ToolFailure(', at + 1)) {
      const call = source.slice(at, endOfCall(source, at + 'new ToolFailure'.length) + 1).replace(/\s+/gu, ' ');
      calls.push({ where: `${file}:${source.slice(0, at).split('\n').length}`, call });
    }
  }
  return calls;
}

describe('a ToolFailure that says the work may have happened', () => {
  const calls = toolFailureCalls();
  const show = (list: { where: string; call: string }[]) => list.map(({ where, call }) => `${where} ${call.slice(0, 140)}`);

  it('sees the ToolFailures of the backend, so the checks below are not empty', () => {
    expect(calls.length).toBeGreaterThan(200);
    expect(calls.filter(({ call }) => marked.test(call)).length).toBeGreaterThan(20);
  });

  it('carries outcomeUnknown, so Dan reads it as written and a replay does not run the call again', () => {
    expect(show(calls.filter(({ call }) => saysTheWorkMayHaveHappened.some((pattern) => pattern.test(call)) && !marked.test(call))),
      'add { outcomeUnknown: true } to these ToolFailures, or say plainly that nothing was done').toEqual([]);
  });

  it('is not marked when it says that nothing was done, because that is the tool’s own claim and "Not done." is true', () => {
    expect(show(calls.filter(({ call }) => marked.test(call) && saysNothingWasDone.test(call)))).toEqual([]);
  });
});

const VALID_STATUS_CATEGORIES: ReadonlySet<ResultStatusCategory> = new Set([
  'done_with_proof',
  'unchanged',
  'requested_or_queued',
  'awaiting_confirmation',
  'partial',
  'unverified',
  'not_done',
]);

/** Collects every `status: '...'` literal returned in backend source files (excluding tests, testkits and declarations). */
function returnedStatusLiterals(): { where: string; status: string }[] {
  const hits: { where: string; status: string }[] = [];
  const pattern = /(?<![\w$.])status\s*:\s*(['"])([a-zA-Z0-9_-]+)\1/gu;
  for (const file of readdirSync(root, { recursive: true }) as string[]) {
    if (!file.endsWith('.ts') || /\.test\.ts$|testkit|\.d\.ts$/u.test(file)) continue;
    const normalized = file.replace(/\\/gu, '/');
    if (normalized === 'pi/action-outcome.ts') continue;
    const source = readFileSync(new URL(file, root), 'utf8');
    // Only inspect files that define or support tools (skip pure schema/route/DB files where `status` is an entity column or HTTP field).
    if (!/execute\s*\(|execute\s*:/u.test(source) && !/tools\.ts$|tools\/|pending-actions\.ts$|lifts-store\.ts$/u.test(normalized)) {
      continue;
    }
    const lines = source.split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!;
      if (/^\s*(?:\/\/|\*|type\b|interface\b|readonly\s+status\s*:)/u.test(line)) continue;
      for (const match of line.matchAll(pattern)) {
        // `LiveTypedAnswer` is how a typed turn ended, not a tool result. Any other status word there is still checked.
        if (normalized === 'voice/live-typed-input.ts' && ['text', 'silent', 'abandoned'].includes(match[2]!)) continue;
        hits.push({ where: `${normalized}:${index + 1}`, status: match[2]! });
      }
    }
  }
  return hits;
}

describe('tool result status conformance', () => {
  const statuses = returnedStatusLiterals();

  it('sees backend tool status literals and rejects unknown status strings', () => {
    expect(statuses.length).toBeGreaterThan(40);
    expect(classifyResultStatus('made_up_unclassified_status')).toBeUndefined();
  });

  it('keeps scanning the Live transport, so a new status word there is held to the same categories', () => {
    expect(statuses.map(({ where }) => where.replace(/:\d+$/u, ''))).toContain('voice/live-webrtc.ts');
  });

  it('classifies every tool result status literal into one of the seven agreed categories and never says Done without proof', () => {
    const unknown = statuses.filter(({ status }) => {
      const category = classifyResultStatus(status);
      return category === undefined || !VALID_STATUS_CATEGORIES.has(category);
    });
    expect(
      unknown.map(({ where, status }) => `${where} status='${status}'`),
      'every tool status string must map via classifyResultStatus to one of the seven categories',
    ).toEqual([]);

    const unique = [...new Set(statuses.map(({ status }) => status))];
    for (const status of unique) {
      const category = classifyResultStatus(status)!;
      const line = confirmToolCall('unreceipted_write_tool', 'ok', { status });
      expect(line, `status='${status}' (${category}) must never claim Done without proof`).not.toMatch(/^Done\b/u);
      if (category === 'done_with_proof') {
        expect(line).toBe('unreceipted_write_tool answered.');
      } else {
        expect(line).not.toBe('unreceipted_write_tool answered.');
      }
    }
  });
});
