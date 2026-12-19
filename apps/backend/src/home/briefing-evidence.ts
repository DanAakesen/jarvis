import { hash } from 'node:crypto';
import { copiesSubject, normalizeEvidence, subjectFingerprint, type EvidencePolicy } from '../proactive/evidence-policy.js';
import { contentOf } from '../proactive/events/content.js';
import type { QueuedEvent } from '../proactive/events/types.js';
import type { PiProactiveEvidence } from '../pi/store.js';

export function containsIdentifier(text: string, normalized: string, id: string) {
  const token = normalizeEvidence(id);
  if (!token) return false;
  if ((' ' + normalized + ' ').includes(' ' + token + ' ')) return true;
  const opaque = id.slice(id.lastIndexOf(':') + 1);
  return opaque.length >= 8 && (/^(?:gmail-(?:message|thread)|calendar-event|travel-event):/iu.test(id) || /\d/u.test(opaque)) &&
    text.toLowerCase().includes(opaque.toLowerCase());
}

// One admitted wake only. Keep provider IDs and fingerprints out of serialized prompts, logs and durable state.
export class BriefingEvidence {
  readonly #identifiers = new Set<string>();
  readonly #mail: EvidencePolicy[] = [];
  readonly #shortQuotes = new Set<string>();
  #overflow = false;

  // Older direct callers may supply a rendered wake without the runner's source callbacks.
  static fromText(wake: string) {
    const evidence = new BriefingEvidence();
    for (const line of wake.split('\n')) {
      if (/^(?:Mail:|Subject:|From |Inbox )| \| mail:/iu.test(line)) {
        evidence.mailContent(line.split(' content=')[0]!.split(' detail=')[0]!);
        const content = line.split(' content=')[1]?.split(' detail=')[0];
        if (content) {
          try {
            const decoded: unknown = JSON.parse(content);
            if (typeof decoded === 'string') evidence.mailContent(decoded);
          } catch { /* The bounded line itself is still screened. */ }
        }
      }
      for (const match of line.matchAll(/"(subject|snippet|messageId|threadId|eventId|ref|identity)"\s*:\s*("(?:[^"\\]|\\.)*")/gu)) {
        let value: unknown;
        try { value = JSON.parse(match[2]!); } catch { continue; }
        if (match[1] === 'subject' || match[1] === 'snippet') evidence.correspondence(value);
        else evidence.identifier(value);
      }
    }
    return evidence;
  }

  identifier(value: unknown) {
    if (typeof value !== 'string' || !value) return;
    if (this.#identifiers.size >= 1024 || value.length > 1024) { this.#overflow = true; return; }
    this.#identifiers.add(value);
  }

  correspondence(value: unknown) {
    if (typeof value !== 'string' || !value) return;
    if (this.#mail.length >= 512) { this.#overflow = true; return; }
    // Event snippets can fill the 400-byte content limit. Overlap the two windows to cover their join.
    const normalized = normalizeEvidence(value);
    // A whole headline or body may quote fewer than the 24 characters covered by the rolling fingerprints.
    // Index just those short word sequences without keeping the words.
    if (normalized.length > 600) { this.#overflow = true; return; }
    for (let start = 0; start < normalized.length; start++) {
      if (start && normalized[start - 1] !== ' ') continue;
      for (let end = start + 12; end < start + 24 && end <= normalized.length; end++) {
        if (end === normalized.length || normalized[end] === ' ') {
          if (this.#shortQuotes.size >= 32_768) { this.#overflow = true; return; }
          this.#shortQuotes.add(hash('sha256', normalized.slice(start, end)));
        }
      }
    }
    for (const part of normalized.length > 300 ? [normalized, normalized.slice(-300)] : [normalized]) {
      const subject = subjectFingerprint(part, 6);
      if (subject) this.#mail.push({ scope: 'unknown', subject });
    }
  }

  // The event producer joins labelled fields with " | ". Ordinary pipes inside a field are data.
  mailContent(value: string) {
    this.correspondence(value);
    for (const part of value.split(/(?:^| \| )(?:Subject|Snippet): /iu).slice(1)) this.correspondence(part);
  }

  include(events: readonly QueuedEvent[], evidence: readonly PiProactiveEvidence[]) {
    for (const event of events) {
      this.identifier(event.id);
      for (const [key, value] of Object.entries(event.detail)) {
        if (key === 'ref' || key === 'identity' || key.endsWith('Id')) this.identifier(value);
      }
      if (event.source !== 'mail') continue;
      this.correspondence(event.detail.subject);
      this.correspondence(event.detail.snippet);
      this.mailContent(contentOf(event.detail) ?? '');
      this.correspondence(event.summary.replace(/^Inbox \w+: /u, '').split(' — ')[0]);
    }
    for (const ref of evidence) {
      for (const value of [ref.ref, ref.identity, ref.materialHash, ...(ref.names ?? [])]) this.identifier(value);
    }
    return this;
  }

  matches(headline: string, body: string) {
    if (this.#overflow) return true;
    const text = headline + ' ' + body;
    const normalized = normalizeEvidence(text);
    for (const id of this.#identifiers) if (containsIdentifier(text, normalized, id)) return true;
    return copiesSubject(normalized, this.#mail) || [headline, body, text].some(value => {
      const part = normalizeEvidence(value);
      return part.length >= 12 && part.length < 24 && this.#shortQuotes.has(hash('sha256', part));
    });
  }
}
