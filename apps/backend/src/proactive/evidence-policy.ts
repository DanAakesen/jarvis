import { createHash } from 'node:crypto';
import { suggestionScopeWord } from './policy.js';
import type { SourceFact, SourceId } from './types.js';

export type EvidencePolicy = {
  scope: 'personal' | 'work' | 'mixed' | 'unknown';
  subject?: string;
};

export const normalizeEvidence = (text: string) =>
  text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

const fingerprint = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);

// Every normalized 24-character quotation contains at least one of these 20-character spans.
// Retain at most 57 fingerprints from the bounded provider subject, never a second copy of its text.
export function subjectFingerprint(value: string, minimum = 12) {
  const subject = normalizeEvidence(value).slice(0, 300);
  if (subject.length < minimum) return '';
  const width = Math.min(20, subject.length);
  const spans: string[] = [];
  for (let i = 0; i + width <= subject.length; i += 5) spans.push(fingerprint(subject.slice(i, i + width)));
  return width + ':' + spans.join(',');
}

export function evidencePolicy(source: SourceId, fact: SourceFact): EvidencePolicy {
  const text = fact.label + ' ' + fact.text;
  const personal = fact.taskScope === 'personal' || suggestionScopeWord(text, 'personal');
  const work = fact.taskScope === 'work' || suggestionScopeWord(text, 'work');
  const scope = personal && work ? 'mixed' : personal ? 'personal' : work ? 'work' : 'unknown';
  const subject = source === 'mail' ? fact.mailSubjectFingerprint ?? subjectFingerprint(fact.text) : '';
  return { scope, ...(subject ? { subject } : {}) };
}

export function copiesSubject(normalized: string, evidence: Iterable<EvidencePolicy>) {
  const byWidth = new Map<number, Set<string>>();
  for (const { subject } of evidence) {
    if (!subject) continue;
    const [size, hashes] = subject.split(':');
    const width = Number(size);
    if (!hashes || !Number.isInteger(width) || width < 6 || width > 20) continue;
    const spans = byWidth.get(width) ?? new Set<string>();
    for (const hash of hashes.split(',')) spans.add(hash);
    byWidth.set(width, spans);
  }
  for (const [width, spans] of byWidth) {
    for (let i = 0; i + width <= normalized.length; i++) {
      if (width < 20 && ((i && normalized[i - 1] !== ' ') || (normalized[i + width] && normalized[i + width] !== ' '))) continue;
      if (spans.has(fingerprint(normalized.slice(i, i + width)))) return true;
    }
  }
  return false;
}
