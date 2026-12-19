import { createHash } from 'node:crypto';
import { suggestionScopeWord } from './policy.js';
import type { SourceFact, SourceId } from './types.js';

export type EvidencePolicy = {
  scope: 'personal' | 'work' | 'mixed' | 'unknown';
  subject?: string;
};

export const normalizeEvidence = (text: string) =>
  text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

const fingerprint = (text: string) => text.length + ':' + createHash('sha256').update(text).digest('hex');

// Compute these on the trusted observation path. A later wake may have only a generic "Mail" label.
export function evidencePolicy(source: SourceId, fact: SourceFact): EvidencePolicy {
  const text = fact.label + ' ' + fact.text;
  const personal = fact.taskScope === 'personal' || suggestionScopeWord(text, 'personal');
  const work = fact.taskScope === 'work' || suggestionScopeWord(text, 'work');
  const scope = personal && work ? 'mixed' : personal ? 'personal' : work ? 'work' : 'unknown';
  const subject = source === 'mail' ? normalizeEvidence(fact.text.slice(fact.text.indexOf('|') + 1)) : '';
  return { scope, ...(subject.length >= 12 && subject.length <= 521 ? { subject: fingerprint(subject) } : {}) };
}

export function copiesSubject(normalized: string, subject: string) {
  const length = Number(subject.split(':')[0]);
  for (let i = 0; i + length <= normalized.length; i++) {
    if ((i === 0 || normalized[i - 1] === ' ') && fingerprint(normalized.slice(i, i + length)) === subject) return true;
  }
  return false;
}
