import { hasCredentialMarker } from '../core/memory-policy.js';

/** A web or X result a Home look found itself. A card may cite it, and its follow-up carries it. */
export type HomeFinding = { refId: string; source: 'news' | 'x'; url: string; title: string; text?: string; date?: string };

type Row = { url?: unknown; title?: unknown; text?: unknown; date?: unknown; postedAt?: unknown; evidence?: { ref?: unknown } };

/** Reads `search_web` and `search_x` results, which already name each row's evidence ref. Kept short for the stored feed. */
export function homeFindings(tool: string, result: unknown): HomeFinding[] {
  const list = (result as { results?: unknown; posts?: unknown } | null)?.[tool === 'search_x' ? 'posts' : 'results'];
  if (!Array.isArray(list)) return [];
  return (list as (Row | null)[]).flatMap((row): HomeFinding[] => {
    const { url, evidence } = row ?? {};
    const title = tool === 'search_x' ? 'Post on X' : typeof row?.title === 'string' ? row.title : '';
    const text = typeof row?.text === 'string' ? row.text : '';
    const date = row?.date ?? row?.postedAt;
    if (typeof url !== 'string' || url.length > 500 || !/^https?:\/\//iu.test(url) || typeof evidence?.ref !== 'string' ||
        hasCredentialMarker(`${url} ${title} ${text}`)) return [];
    return [{
      refId: evidence.ref, source: tool === 'search_x' ? 'x' : 'news', url, title: title.slice(0, 120),
      ...(text ? { text: text.slice(0, 240) } : {}), ...(typeof date === 'string' ? { date: date.slice(0, 10) } : {}),
    }];
  });
}
