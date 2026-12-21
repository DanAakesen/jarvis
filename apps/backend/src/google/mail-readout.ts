import { listReadout } from '../core/list-readout.js';
import type { JarvisTool } from '../core/tool-registry.js';

type Readout = NonNullable<JarvisTool['readout']>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const from = { en: 'from', da: 'fra' } as const;
const to = { en: 'to', da: 'til' } as const;

const mailSearch = listReadout({
  items: 'messages',
  noun: { en: { one: 'email', many: 'emails' }, da: { one: 'mail', many: 'mails' } },
  // Subject and sender only: the body is untrusted and the model reads it, never this fallback.
  describe: (message, language) => {
    const sender = isRecord(message.from) ? message.from : {};
    const who = typeof sender.name === 'string' && sender.name.trim() ? sender.name : sender.address;
    return [message.subject, typeof who === 'string' && who.trim() ? `${from[language]} ${who}` : undefined];
  },
});

/**
 * What Dan is told from a finished mail search when the model wrote no answer: how many emails matched and which, by subject and
 * sender. A thread read has no such answer (its answer is the message itself), so it says nothing.
 */
export const mailSearchReadout: Readout = (result, input, language) =>
  isRecord(input) && input.threadId !== undefined ? undefined : mailSearch(result, input, language);

/** The same for the draft list: how many drafts, and which by subject and recipient. */
export const mailDraftsReadout: Readout = listReadout({
  items: 'drafts',
  noun: { en: { one: 'draft', many: 'drafts' }, da: { one: 'kladde', many: 'kladder' } },
  describe: (draft, language) => [
    draft.subject,
    typeof draft.to === 'string' && draft.to.trim() ? `${to[language]} ${draft.to}` : undefined,
  ],
});
