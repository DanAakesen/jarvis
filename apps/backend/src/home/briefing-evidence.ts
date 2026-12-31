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

const passageKey = (text: string) => hash('sha256', text).slice(0, 16);

// One admitted wake only. Keep provider IDs and fingerprints out of serialized prompts, logs and durable state.
export class BriefingEvidence {
  readonly #identifiers = new Set<string>();
  readonly #mail: EvidencePolicy[] = [];
  readonly #shortQuotes = new Set<string>();
  readonly #passages = new Set<string>();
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

  // Full mail text is too long for the per-item subject index: no card may share a 24-character passage with it.
  mailText(value: string) {
    const text = normalizeEvidence(value);
    if (text.length >= 12 && text.length <= 300) this.correspondence(text);
    for (let i = 0; i + 20 <= text.length; i += 5) {
      if (this.#passages.size >= 131_072) { this.#overflow = true; return; }
      this.#passages.add(passageKey(text.slice(i, i + 20)));
    }
  }

  /**
   * PI's own mail and calendar reads, screened like the context readers' sections: no card quotes mail or names a provider
   * ID. Calendar titles stay quotable, since Dan's events are what Home talks about.
   */
  read(tool: string, result: unknown) {
    const mail = tool.startsWith('mail_');
    if (!mail && !tool.startsWith('calendar_')) return;
    const visit = (value: unknown, depth: number) => {
      if (!value || typeof value !== 'object' || depth > 6) return;
      for (const [key, field] of Object.entries(value)) {
        if (typeof field !== 'string') visit(field, depth + 1);
        else if (key === 'threadId') this.identifier(`gmail-thread:${field}`);
        else if (key === 'messageId' || (mail && key === 'id')) this.identifier(`gmail-message:${field}`);
        else if (key === 'eventId' || key === 'recurringEventId' || (!mail && key === 'id')) {
          this.identifier(`calendar-event:${field}`);
        } else if (mail && (key === 'subject' || key === 'snippet')) this.correspondence(field.slice(0, 300));
        else if (mail && (key === 'body' || key === 'text')) this.mailText(field);
      }
    };
    visit(result, 0);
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
    for (let i = 0; this.#passages.size && i + 20 <= normalized.length; i++) {
      if (this.#passages.has(passageKey(normalized.slice(i, i + 20)))) return true;
    }
    return copiesSubject(normalized, this.#mail) || [headline, body, text].some(value => {
      const part = normalizeEvidence(value);
      return part.length >= 12 && part.length < 24 && this.#shortQuotes.has(hash('sha256', part));
    });
  }
}
