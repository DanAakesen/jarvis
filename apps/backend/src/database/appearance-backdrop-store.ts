import type { ContainerClient } from '@azure/storage-blob';
import { isBackdropRevision } from '@jarvis/contracts';

const blobPrefix = 'appearance/backdrop/';
const timeoutMs = 30_000;

export interface AppearanceBackdropEntry {
  readonly revision: string;
  readonly modifiedAt: Date;
}

/** The owner's uploaded backdrop pictures, each saved once under the revision that names its bytes. */
export interface AppearanceBackdropStore {
  save(revision: string, bytes: Buffer): Promise<void>;
  read(revision: string, signal?: AbortSignal): Promise<Buffer | null>;
  exists(revision: string): Promise<boolean>;
  list(): Promise<readonly AppearanceBackdropEntry[]>;
  delete(revision: string): Promise<void>;
}

function checked(revision: string): string {
  if (!isBackdropRevision(revision)) throw new TypeError('Invalid backdrop revision');
  return revision;
}

export class AzureAppearanceBackdropStore implements AppearanceBackdropStore {
  constructor(private readonly container: ContainerClient) {}

  private blob(revision: string) {
    return this.container.getBlockBlobClient(`${blobPrefix}${checked(revision)}`);
  }

  async save(revision: string, bytes: Buffer): Promise<void> {
    await this.blob(revision).uploadData(bytes, {
      abortSignal: AbortSignal.timeout(timeoutMs),
      blobHTTPHeaders: { blobContentType: 'image/jpeg', blobCacheControl: 'private, no-store' },
    });
  }

  async read(revision: string, signal?: AbortSignal): Promise<Buffer | null> {
    const abortSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
    try {
      return await this.blob(revision).downloadToBuffer(undefined, undefined, { abortSignal });
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode === 404) return null;
      throw error;
    }
  }

  async exists(revision: string): Promise<boolean> {
    return this.blob(revision).exists({ abortSignal: AbortSignal.timeout(timeoutMs) });
  }

  async list(): Promise<readonly AppearanceBackdropEntry[]> {
    const entries: AppearanceBackdropEntry[] = [];
    for await (const item of this.container.listBlobsFlat({ prefix: blobPrefix, abortSignal: AbortSignal.timeout(timeoutMs) })) {
      const revision = item.name.slice(blobPrefix.length);
      if (isBackdropRevision(revision)) entries.push({ revision, modifiedAt: item.properties.lastModified });
    }
    return entries;
  }

  async delete(revision: string): Promise<void> {
    await this.blob(revision).deleteIfExists({ abortSignal: AbortSignal.timeout(timeoutMs) });
  }
}

export function createMemoryAppearanceBackdropStore(now: () => Date = () => new Date()): AppearanceBackdropStore & {
  readonly pictures: Map<string, { bytes: Buffer; modifiedAt: Date }>;
} {
  const pictures = new Map<string, { bytes: Buffer; modifiedAt: Date }>();
  return {
    pictures,
    async save(revision, bytes) { pictures.set(checked(revision), { bytes: Buffer.from(bytes), modifiedAt: now() }); },
    async read(revision) {
      const picture = pictures.get(checked(revision));
      return picture ? Buffer.from(picture.bytes) : null;
    },
    async exists(revision) { return pictures.has(checked(revision)); },
    async list() { return [...pictures].map(([revision, { modifiedAt }]) => ({ revision, modifiedAt })); },
    async delete(revision) { pictures.delete(checked(revision)); },
  };
}
