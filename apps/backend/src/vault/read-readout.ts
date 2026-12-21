import { readoutText } from '../core/list-readout.js';
import type { JarvisTool } from '../core/tool-registry.js';

const maxName = 80;

/**
 * What Dan is told from a finished note read when the model wrote nothing: which note was read, and that it is empty when it is. What the
 * note says is its own text, so it is never spoken; the readout is evidence that the note was read and never the answer about it.
 */
export const vaultReadReadout: NonNullable<JarvisTool['readout']> = (result, _input, language = 'en') => {
  try {
    if (result === null || typeof result !== 'object' || Array.isArray(result)) return undefined;
    const { path, content } = result as { path?: unknown; content?: unknown };
    if (typeof path !== 'string' || typeof content !== 'string') return undefined;
    const name = readoutText(path.replace(/\.md$/iu, '').split('/').pop(), '', maxName);
    if (name === '') return undefined;
    const empty = content.trim() === '';
    return language === 'da'
      ? `Jeg har læst noten ${name}.${empty ? ' Den er tom.' : ''}`
      : `I read the note ${name}.${empty ? ' It is empty.' : ''}`;
  } catch {
    return undefined;
  }
};
