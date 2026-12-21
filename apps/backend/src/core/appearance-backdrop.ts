import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { backdropImageLimits, backdropImageRevisionPattern, isBackdropRevision } from '@jarvis/contracts';
import type { AppearanceBackdropStore } from '../database/appearance-backdrop-store.js';

const uploadRequestBytes = backdropImageLimits.uploadBytes + 64 * 1024;
const unsavedKeepMs = 60 * 60 * 1000;
const decodeError = 'The picture could not be read. Choose a PNG, JPEG or WebP picture.';

export class BackdropInputError extends Error {
  constructor(readonly statusCode: 400 | 413 | 415, message: string) {
    super(message);
    this.name = 'BackdropInputError';
  }
}

export interface BackdropImage {
  readonly revision: string;
  readonly bytes: Buffer;
  readonly width: number;
  readonly height: number;
}

function isPicture(bytes: Buffer): boolean {
  const png = bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const jpeg = bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const webp = bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
  return png || jpeg || webp;
}

/**
 * One safe, bounded JPEG for every device: orientation applied, metadata (including location) removed, transparency flattened,
 * and no larger than the longest edge the devices draw. The revision names the bytes, so a revision never changes content.
 */
export async function normalizeBackdropImage(bytes: Buffer): Promise<BackdropImage> {
  if (bytes.length === 0) throw new BackdropInputError(400, 'The picture is empty.');
  if (bytes.length > backdropImageLimits.uploadBytes) throw new BackdropInputError(413, 'The picture is larger than the 10 MB limit.');
  if (!isPicture(bytes)) throw new BackdropInputError(415, decodeError);
  try {
    const metadata = await sharp(bytes, { animated: false, failOn: 'error', limitInputPixels: backdropImageLimits.inputPixels }).metadata();
    if (!metadata.width || !metadata.height || metadata.width * metadata.height > backdropImageLimits.inputPixels) {
      throw new Error('Picture dimensions exceed the limit');
    }
    for (const quality of [82, 70, 58]) {
      const { data, info } = await sharp(bytes, { animated: false, failOn: 'error', limitInputPixels: backdropImageLimits.inputPixels })
        .rotate()
        .flatten({ background: '#808080' })
        .resize({ width: backdropImageLimits.longestEdge, height: backdropImageLimits.longestEdge, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality })
        .toBuffer({ resolveWithObject: true });
      if (data.length <= backdropImageLimits.storedBytes) {
        return { revision: createHash('sha256').update(data).digest('hex').slice(0, 32), bytes: data, width: info.width, height: info.height };
      }
    }
  } catch (error) {
    if (error instanceof BackdropInputError) throw error;
    throw new BackdropInputError(415, decodeError);
  }
  throw new BackdropInputError(413, 'The picture is too detailed to store. Choose a smaller one.');
}

/**
 * Removes pictures the saved choice no longer points at. A picture uploaded but not yet saved is kept for an hour,
 * so a second device that is still choosing is not interrupted. `removed` is a picture whose removal was already authorised.
 */
export async function pruneBackdropImages(
  store: AppearanceBackdropStore,
  keep: readonly (string | null | undefined)[],
  now: Date = new Date(),
  removed: string | null = null,
): Promise<void> {
  const kept = new Set(keep.filter((revision): revision is string => typeof revision === 'string'));
  if (removed && !kept.has(removed)) await store.delete(removed);
  for (const entry of await store.list()) {
    if (kept.has(entry.revision) || now.getTime() - entry.modifiedAt.getTime() < unsavedKeepMs) continue;
    await store.delete(entry.revision);
  }
}

/**
 * Why a saved choice may not point at this picture, or null when it may. A choice only ever names a picture the owner has already
 * stored, whoever saves it (an owner device or PI), so a revision is checked against the private store and never taken on trust.
 */
export async function backdropPictureProblem(
  store: AppearanceBackdropStore | null | undefined,
  revision: string | null | undefined,
): Promise<{ status: 400 | 503; error: string } | null> {
  if (revision == null) return null;
  if (!store) return { status: 503, error: 'Backdrop pictures are unavailable.' };
  if (!(await store.exists(revision))) return { status: 400, error: 'The picture is no longer available. Choose it again.' };
  return null;
}

/**
 * The saved picture a change would stop using, because it clears `backdrop-image` or names another picture, or null when the
 * change keeps it. Mode and colour changes, and any save that leaves `backdrop-image` out, never remove it.
 */
export function backdropPictureRemoved(
  saved: string | null | undefined,
  appearance: Readonly<Record<string, unknown>> | undefined,
): string | null {
  if (typeof saved !== 'string' || !appearance || !Object.hasOwn(appearance, 'backdrop-image')) return null;
  return appearance['backdrop-image'] === saved ? null : saved;
}

/**
 * After a save that touched the Backdrop: deletes `removed`, the picture the owner's own device cleared or replaced, or that PI
 * removed under the DELETE rule, and any unsaved upload older than an hour. A save that removed nothing passes null and so
 * deletes only abandoned uploads, never the saved picture. A failure here never fails the save.
 */
export async function pruneAfterBackdropSave(
  store: AppearanceBackdropStore | null | undefined,
  saved: string | null | undefined,
  removed: string | null | undefined,
  onFailure: () => void,
): Promise<void> {
  if (!store) return;
  await pruneBackdropImages(store, [saved], new Date(), removed ?? null).catch(onFailure);
}

const errorResponse = { type: 'object', properties: { error: { type: 'string' } }, required: ['error'], additionalProperties: false } as const;

export function registerAppearanceBackdropRoutes(
  app: FastifyInstance,
  /** The saved picture, or undefined when it cannot be known, in which case nothing is swept. */
  savedRevision: () => Promise<string | null | undefined>,
) {
  const store = () => app.appearanceBackdrop ?? null;
  const isOwner = (principal: { objectId: string } | null | undefined) =>
    principal?.objectId.toLowerCase() === app.ownerObjectId.toLowerCase();

  app.post('/settings/appearance/backdrop', {
    bodyLimit: uploadRequestBytes,
    schema: {
      response: {
        201: {
          type: 'object',
          properties: {
            revision: { type: 'string', pattern: backdropImageRevisionPattern },
            width: { type: 'integer' },
            height: { type: 'integer' },
            size: { type: 'integer' },
          },
          required: ['revision', 'width', 'height', 'size'],
          additionalProperties: false,
        },
        400: errorResponse, 403: errorResponse, 413: errorResponse, 415: errorResponse, 503: errorResponse,
      },
    },
  }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!isOwner(request.principal)) return reply.code(403).send({ error: 'Forbidden' });
    const pictures = store();
    if (!pictures) return reply.code(503).send({ error: 'Backdrop pictures are unavailable.' });
    let upload: Buffer | undefined;
    try {
      let count = 0;
      for await (const part of request.parts({ limits: { files: 1, fields: 0, parts: 1, fileSize: backdropImageLimits.uploadBytes } })) {
        if (part.type !== 'file' || ++count !== 1) return reply.code(400).send({ error: 'Upload exactly one picture.' });
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of part.file) {
          size += chunk.length;
          if (size > backdropImageLimits.uploadBytes) return reply.code(413).send({ error: 'The picture is larger than the 10 MB limit.' });
          chunks.push(Buffer.from(chunk));
        }
        if (part.file.truncated) return reply.code(413).send({ error: 'The picture is larger than the 10 MB limit.' });
        upload = Buffer.concat(chunks);
      }
      if (!upload) return reply.code(400).send({ error: 'Upload exactly one picture.' });
      const image = await normalizeBackdropImage(upload);
      await pictures.save(image.revision, image.bytes);
      // Saving the choice is a separate request, so a failed upload or a failed save never changes what is saved.
      const saved = await savedRevision();
      if (saved !== undefined) {
        await pruneBackdropImages(pictures, [saved, image.revision]).catch(() => {
          request.log.warn('appearance.backdrop_prune_failed');
        });
      }
      return reply.code(201).send({ revision: image.revision, width: image.width, height: image.height, size: image.bytes.length });
    } catch (error) {
      if (error instanceof BackdropInputError) return reply.code(error.statusCode).send({ error: error.message });
      if (error instanceof Error && error.name === 'RequestFileTooLargeError') {
        return reply.code(413).send({ error: 'The picture is larger than the 10 MB limit.' });
      }
      request.log.warn('appearance.backdrop_upload_failed');
      return reply.code(503).send({ error: 'The picture could not be stored. Try again.' });
    } finally {
      upload?.fill(0);
    }
  });

  app.get<{ Params: { revision: string } }>('/settings/appearance/backdrop/:revision', {
    schema: {
      params: {
        type: 'object',
        properties: { revision: { type: 'string', pattern: backdropImageRevisionPattern } },
        required: ['revision'],
        additionalProperties: false,
      },
    },
  }, async (request, reply) => {
    if (!isOwner(request.principal)) return reply.code(403).header('Cache-Control', 'no-store').send({ error: 'Forbidden' });
    const pictures = store();
    if (!pictures) return reply.code(503).header('Cache-Control', 'no-store').send({ error: 'Backdrop pictures are unavailable.' });
    if (!isBackdropRevision(request.params.revision)) return reply.code(404).header('Cache-Control', 'no-store').send({ error: 'Not found' });
    const bytes = await pictures.read(request.params.revision, AbortSignal.timeout(15_000));
    if (!bytes) return reply.code(404).header('Cache-Control', 'no-store').send({ error: 'Not found' });
    return reply.header('Content-Type', 'image/jpeg')
      .header('Cache-Control', 'private, max-age=31536000, immutable')
      .header('X-Content-Type-Options', 'nosniff')
      .send(bytes);
  });
}
