import { XMLParser } from 'fast-xml-parser';

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  cdataPropName: '#cdata',
});

export interface ParsedNewsItem {
  title: string;
  publishedAt: Date;
  identity?: string;
  /** The item's own https page, when the feed names one. */
  link?: string;
  /** The start of its summary or content as plain text, at most `EXCERPT_MAX_CHARS`. Used by both standing watches and news screening. */
  excerpt?: string;
}

const EXCERPT_MAX_CHARS = 600;

/** Feed text as one plain line: markup, entities and control characters removed, length bounded before and after. */
function plainExcerpt(value: string): string | undefined {
  const text = value.slice(0, 20_000)
    .replace(/<[^>]*>/gu, ' ')
    .replace(/&(?:nbsp|#160);/giu, ' ')
    .replace(/&(?:amp|lt|gt|quot|apos|#\d{1,6}|#x[\da-f]{1,6});/giu, (entity) => ({
      '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'",
    } as Record<string, string>)[entity.toLowerCase()] ?? ' ')
    .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  return text ? Array.from(text).slice(0, EXCERPT_MAX_CHARS).join('') : undefined;
}

function linkValue(value: unknown): string | undefined {
  for (const entry of asArray(value)) {
    const href = typeof entry === 'object' && entry !== null && !Array.isArray(entry)
      ? (entry as Record<string, unknown>)['@_href'] : textValue(entry);
    const rel = typeof entry === 'object' && entry !== null && !Array.isArray(entry)
      ? (entry as Record<string, unknown>)['@_rel'] : undefined;
    if (typeof href !== 'string' || (rel !== undefined && rel !== 'alternate')) continue;
    const trimmed = href.trim();
    if (trimmed.length <= 300 && /^https:\/\/[^\s]+$/u.test(trimmed)) return trimmed;
  }
  return undefined;
}

function asArray(value: unknown): unknown[] {
  return value === undefined ? [] : Array.isArray(value) ? value : [value];
}

function textValue(value: unknown): string | null {
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const text = record['#text'] ?? record['#cdata'];
  if (typeof text === 'string' || typeof text === 'number') return String(text);
  return null;
}

function dateValue(value: unknown): Date | null {
  const text = textValue(value);
  if (!text) return null;
  const timestamp = Date.parse(text);
  return Number.isFinite(timestamp) ? new Date(timestamp) : null;
}

function identityValue(record: Record<string, unknown>): string | undefined {
  for (const key of ['guid', 'id', 'link']) {
    const value = record[key];
    const candidate = textValue(value) ??
      (typeof value === 'object' && value !== null && !Array.isArray(value) &&
        typeof (value as Record<string, unknown>)['@_href'] === 'string'
        ? (value as Record<string, unknown>)['@_href'] as string
        : null);
    if (candidate?.trim()) return candidate.trim().slice(0, 1_000);
  }
  return undefined;
}

function entries(value: unknown, titleKey: string, dateKeys: string[], excerptKeys: string[], now: Date): ParsedNewsItem[] {
  const items: ParsedNewsItem[] = [];
  for (const entry of asArray(value)) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const title = textValue(record[titleKey]);
    const publishedAt = dateKeys.map((key) => dateValue(record[key])).find((date) => date !== null) ?? null;
    if (!title || !publishedAt || publishedAt.getTime() > now.getTime() + 60 * 60_000) continue;
    const identity = identityValue(record);
    const link = linkValue(record.link);
    const excerptSource = excerptKeys.map((key) => textValue(record[key])).find((text) => text?.trim());
    const excerpt = excerptSource ? plainExcerpt(excerptSource) : undefined;
    items.push({ title, publishedAt, ...(identity ? { identity } : {}), ...(link ? { link } : {}), ...(excerpt ? { excerpt } : {}) });
  }
  return items;
}

export function parseFeed(xml: string, now: Date): ParsedNewsItem[] | null {
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/iu.test(xml)) return null;

  let document: unknown;
  try {
    document = parser.parse(xml);
  } catch {
    return null;
  }
  if (typeof document !== 'object' || document === null || Array.isArray(document)) return null;
  const root = document as Record<string, unknown>;

  const rss = root.rss;
  if (typeof rss === 'object' && rss !== null && !Array.isArray(rss)) {
    const channel = (rss as Record<string, unknown>).channel;
    if (channel === '') return [];
    if (typeof channel !== 'object' || channel === null || Array.isArray(channel)) return null;
    return entries((channel as Record<string, unknown>).item, 'title', ['pubDate'], ['description'], now);
  }

  const feed = root.feed;
  if (typeof feed === 'object' && feed !== null && !Array.isArray(feed)) {
    return entries((feed as Record<string, unknown>).entry, 'title', ['published', 'updated'], ['summary', 'content'], now);
  }

  return null;
}
