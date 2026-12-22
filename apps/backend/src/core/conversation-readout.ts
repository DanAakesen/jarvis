import { listReadout, type ReadoutLanguage } from './list-readout.js';

const sourceWords: Record<ReadoutLanguage, Record<string, string>> = {
  en: { chat: 'in chat', voice: 'by voice', phone: 'by phone' },
  da: { chat: 'i chat', voice: 'i tale', phone: 'i telefon' },
};
const speakerWords: Record<ReadoutLanguage, Record<string, string>> = {
  en: { dan: 'From you', jarvis: 'From me' },
  da: { dan: 'Fra dig', jarvis: 'Fra mig' },
};

/**
 * A message search is told by who said it and where, never by the excerpt: the excerpt is what was said and can hold anything. A page
 * with `hasMore` is told as cut off.
 */
export const conversationSearchReadout = listReadout({
  items: 'results',
  noun: { en: { one: 'message', many: 'messages' }, da: { one: 'besked', many: 'beskeder' } },
  describe: (item, language) => [
    typeof item.role === 'string' ? speakerWords[language][item.role] : undefined,
    typeof item.source === 'string' ? sourceWords[language][item.source] : undefined,
  ],
  more: ['hasMore'],
});

/** The files Dan sent, by name; the tool returns metadata only, and the list holds at most the 50 newest. */
export const attachmentListReadout = listReadout({
  items: 'attachments',
  noun: { en: { one: 'file', many: 'files' }, da: { one: 'fil', many: 'filer' } },
  describe: item => [item.name],
  bound: 50,
});
