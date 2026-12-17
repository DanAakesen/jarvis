import { readFile } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import type { BlobClient } from '@azure/storage-blob';
import { isCodexModelCatalogue, type CodexModelCatalogue } from '@jarvis/contracts';

export const RUNNER_METADATA_CONTAINER = 'runner-metadata';
export const FOUNDRY_CODEX_MODELS_BLOB = 'codex-models.json';
export const SANDBOX_CODEX_MODELS_BLOB = 'sandbox-codex-models.json';

const MAX_BYTES = 128 * 1024;
const DEADLINE_MS = 5_000;
const CACHE_TTL_MS = 5 * 60_000;

export const codexSourceUnavailableReasons = [
  'not_configured', 'not_published', 'invalid', 'oversized', 'unavailable',
] as const;
export type CodexSourceUnavailableReason = typeof codexSourceUnavailableReasons[number];

export interface CodexCatalogueReadResult {
  readonly codex?: CodexModelCatalogue;
  readonly reason?: string;
  readonly reasonCode?: CodexSourceUnavailableReason;
}

export interface CodexCatalogueReader {
  read(options?: { fresh?: boolean }): Promise<CodexCatalogueReadResult>;
  invalidate?(): void;
}

export interface CodexCatalogueReaderOptions {
  readonly blob?: Pick<BlobClient, 'download'>;
  readonly localFilePath?: string;
  readonly now?: () => number;
}

export function parseRunnerCodexCatalogue(raw: unknown): CodexModelCatalogue | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const candidate = raw as Record<string, unknown>;
  const normalized: Record<string, unknown> = {
    source: candidate.source,
    codexCliVersion: candidate.codexCliVersion,
    ...(candidate.codexAcpVersion !== undefined ? { codexAcpVersion: candidate.codexAcpVersion } : {}),
    ...(candidate.generatedAt !== undefined ? { generatedAt: candidate.generatedAt } : {}),
    ...(candidate.publishedAt !== undefined ? { publishedAt: candidate.publishedAt } : {}),
    ...(candidate.runnerDigest !== undefined ? { runnerDigest: candidate.runnerDigest } : {}),
    models: candidate.models,
  };
  return isCodexModelCatalogue(normalized) ? structuredClone(normalized) : null;
}

async function readBlobText(blob: Pick<BlobClient, 'download'>): Promise<string | null> {
  const controller = new AbortController();
  let body: Readable | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      body?.destroy?.();
      reject(new Error('deadline'));
    }, DEADLINE_MS);
    timer.unref();
  });
  const work = async (): Promise<string | null> => {
    const response = await blob.download(0, undefined, {
      abortSignal: controller.signal,
      maxRetryRequests: 0,
    });
    body = response.readableStreamBody as Readable | undefined;
    if (!body) return null;
    if (controller.signal.aborted || (response.contentLength ?? 0) > MAX_BYTES) {
      body.destroy?.();
      return null;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of body) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
      bytes += buffer.length;
      if (bytes > MAX_BYTES) {
        controller.abort();
        body.destroy?.();
        return null;
      }
      chunks.push(buffer);
    }
    return Buffer.concat(chunks).toString('utf8');
  };
  try {
    return await Promise.race([work(), deadline]);
  } finally {
    if (timer) clearTimeout(timer);
    body?.destroy?.();
  }
}

export function createCodexCatalogueReader({
  blob,
  localFilePath,
  now = Date.now,
}: CodexCatalogueReaderOptions): CodexCatalogueReader {
  let cached: CodexCatalogueReadResult | undefined;
  let cachedAt = 0;
  let inFlight: Promise<CodexCatalogueReadResult> | undefined;
  let cacheGeneration = 0;

  async function load(): Promise<CodexCatalogueReadResult> {
    if (localFilePath) {
      try {
        const buffer = await readFile(localFilePath);
        if (buffer.byteLength > MAX_BYTES) {
          return { reason: 'Published Codex runner model catalogue exceeded size limit.', reasonCode: 'oversized' };
        }
        const parsed = parseRunnerCodexCatalogue(JSON.parse(buffer.toString('utf8')) as unknown);
        return parsed
          ? { codex: parsed }
          : { reason: 'Published Codex runner model catalogue was invalid.', reasonCode: 'invalid' };
      } catch {
        return { reason: 'Published Codex runner model catalogue is unavailable.', reasonCode: 'unavailable' };
      }
    }
    if (!blob) {
      return {
        reason: 'Runner metadata storage is not configured; Codex model discovery is unavailable.',
        reasonCode: 'not_configured',
      };
    }
    try {
      const text = await readBlobText(blob);
      if (text === null) {
        return {
          reason: 'Published Codex runner model catalogue was invalid or exceeded size limit.',
          reasonCode: 'invalid',
        };
      }
      const parsed = parseRunnerCodexCatalogue(JSON.parse(text) as unknown);
      return parsed
        ? { codex: parsed }
        : { reason: 'Published Codex runner model catalogue was invalid.', reasonCode: 'invalid' };
    } catch (error) {
      const status = typeof error === 'object' && error !== null
        ? (error as { statusCode?: unknown }).statusCode
        : undefined;
      if (status === 404) {
        return {
          reason: 'Published Codex runner model catalogue has not been published yet.',
          reasonCode: 'not_published',
        };
      }
      return { reason: 'Published Codex runner model catalogue is unavailable.', reasonCode: 'unavailable' };
    }
  }

  return {
    async read({ fresh = false } = {}): Promise<CodexCatalogueReadResult> {
      const currentTime = now();
      if (!fresh && cached && currentTime - cachedAt < CACHE_TTL_MS) {
        return cached;
      }
      if (inFlight) return inFlight;
      const generation = cacheGeneration;
      inFlight = (async () => {
        try {
          const result = await load();
          if (generation === cacheGeneration) {
            if (result.codex) {
              cached = result;
              cachedAt = now();
            } else {
              cached = undefined;
              cachedAt = 0;
            }
          }
          return result;
        } finally {
          if (generation === cacheGeneration) {
            inFlight = undefined;
          }
        }
      })();
      return inFlight;
    },
    invalidate() {
      cacheGeneration += 1;
      cached = undefined;
      cachedAt = 0;
      inFlight = undefined;
    },
  };
}
