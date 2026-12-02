import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { isWorkspaceCommand, type WorkspaceCommand } from '@jarvis/contracts';
import type { ImageGenerator } from './openai-images.js';
import type { BackendModule } from '../modules.js';
import {
  WorkspaceArtifactNotFound,
  workspaceImageSizeLimit,
  type WorkspaceArtifactStore,
} from '../database/workspace-artifact-store.js';
import type { WorkspaceItemsStore } from '../database/workspace-items-store.js';
import { generatedViewValidationOptions, trustedBlobHostFromEnvironment } from './generated-view-validation.js';
import { chatReplySession, deliverChatWindow, isCarPlayVisualTurn } from './chat-blocks.js';
import { ToolFailure, ToolRefusal } from './tool-registry.js';

const promptLengthLimit = 4096;
const uploadBodyLimit = 7_100_000;
const jobTimeoutMs = 270_000;
const inputSchema = {
  type: 'object',
  properties: {
    prompt: { type: 'string', minLength: 1, maxLength: promptLengthLimit, pattern: '\\S' },
  },
  required: ['prompt'],
  additionalProperties: false,
} as const;

export interface ImageGenerationOptions {
  readonly generator: ImageGenerator;
  readonly artifacts: WorkspaceArtifactStore;
  readonly workspaceItems?: WorkspaceItemsStore;
  readonly timeoutMs?: number;
}

interface UploadBody {
  uploadKey: string;
  contentType: string;
  image: string;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function imageView(url: string, at: string) {
  return {
    version: 1 as const,
    title: 'Generated image',
    renderer: 'image' as const,
    source: { id: 'image_generation' as const, status: 'complete' as const, updatedAt: at, reason: '' },
    data: { images: [{ url, alt: 'Generated image' }] },
    actions: [],
  };
}

function imageTool(options: ImageGenerationOptions): BackendModule['tools'][number] {
  const timeoutMs = options.timeoutMs ?? jobTimeoutMs;
  return {
    name: 'image_generation',
    description: 'Use when Dan asks to generate an image. Show it in the current Chat reply or open it in the active voice workspace.',
    inputSchema,
    sensitive: true,
    async execute(input, request, requestSignal) {
      if (!request.agentPrincipal) throw new ToolRefusal('Only Jarvis can generate images.');
      if (!record(input) || Object.keys(input).length !== 1 || typeof input.prompt !== 'string' ||
          !input.prompt.trim() || input.prompt.length > promptLengthLimit) {
        throw new ToolRefusal('The image prompt must contain 1–4096 characters.');
      }
      const ownerObjectId = request.server.ownerObjectId;
      const sessionId = await chatReplySession(request);
      if (!sessionId && !isCarPlayVisualTurn() && !request.server.workspaceCommands.isConnected(ownerObjectId)) {
        throw new ToolRefusal('Open the signed-in conversation workspace before generating an image.');
      }

      const upload = options.artifacts.registerUpload(ownerObjectId);
      const timeoutController = new AbortController();
      const timeout = setTimeout(() => timeoutController.abort(), timeoutMs);
      const signal = AbortSignal.any([requestSignal, timeoutController.signal]);
      let saved = false;
      try {
        const image = await options.generator.generate(input.prompt, signal);
        signal.throwIfAborted();
        await options.artifacts.upload(upload.uploadKey, image.contentType, image.bytes, signal);
        saved = true;
        const promptSummary = input.prompt.replace(/\s+/gu, ' ').trim();
        await options.workspaceItems?.record(ownerObjectId, {
          id: `image:${upload.artifactId}`,
          kind: 'image',
          sourceId: upload.artifactId,
          title: Array.from(promptSummary).slice(0, 200).join('') || 'Generated image',
          promptSummary: Array.from(promptSummary).slice(0, 500).join('') || 'Generated image',
          createdAt: new Date().toISOString(),
        }, signal);
        const url = await options.artifacts.readUrl(upload.artifactId, ownerObjectId, signal);
        const view = imageView(url, new Date().toISOString());
        const command: WorkspaceCommand = {
          commandId: randomUUID(),
          operation: 'create',
          viewId: `image-${upload.artifactId.replaceAll('-', '')}`,
          view,
        };
        if (!isWorkspaceCommand(command, generatedViewValidationOptions(request.server))) {
          throw new ToolFailure(`Image artifact ${upload.artifactId} was saved, but its workspace view was invalid.`, { outcomeUnknown: true });
        }
        if (sessionId) return { artifactId: upload.artifactId, ...await deliverChatWindow(request.server, sessionId, command, signal) };
        try {
          await request.server.workspaceCommands.execute(ownerObjectId, command, signal);
        } catch {
          const reason = isCarPlayVisualTurn() ? 'saving its Chat visual could not be confirmed' : 'the active workspace could not display it';
          throw new ToolFailure(
            `Image artifact ${upload.artifactId} was saved, but ${reason}.`,
            { outcomeUnknown: true },
          );
        }
        return {
          artifactId: upload.artifactId,
          confirmation: isCarPlayVisualTurn() ? 'Generated image saved in Chat.' : `Generated image opened in the workspace. Artifact ID: ${upload.artifactId}.`,
        };
      } catch (error) {
        if (saved) {
          if (error instanceof ToolFailure) throw error;
          throw new ToolFailure(`Image artifact ${upload.artifactId} was saved, but could not be displayed. Do not regenerate it.`, { outcomeUnknown: true });
        }
        if (requestSignal.aborted) throw new ToolFailure('Image generation was cancelled.');
        if (timeoutController.signal.aborted) throw new ToolFailure('Image generation timed out.');
        if (error instanceof ToolFailure || error instanceof ToolRefusal) throw error;
        request.log.warn({ reason: 'artifact_storage_failed' }, 'image_generation.failed');
        throw new ToolFailure('Image generation failed while saving its artifact.');
      } finally {
        clearTimeout(timeout);
        options.artifacts.releaseUpload(upload.uploadKey);
      }
    },
  };
}

export function createImageGenerationModule(options: ImageGenerationOptions & {
  readonly artifacts: WorkspaceArtifactStore;
}): BackendModule {
  return {
    id: 'image-generation',
    tools: [imageTool(options)],
    registerRoutes: async (app: FastifyInstance) => {
      app.post<{ Body: UploadBody }>('/factory/workspace-artifacts/images', {
        config: { jarvisRunner: true },
        bodyLimit: uploadBodyLimit,
        schema: {
          body: {
            type: 'object',
            properties: {
              uploadKey: { type: 'string', minLength: 43, maxLength: 43, pattern: '^[A-Za-z0-9_-]{43}$' },
              contentType: { type: 'string', enum: ['image/png', 'image/jpeg'] },
              image: {
                type: 'string',
                minLength: 4,
                maxLength: Math.ceil(workspaceImageSizeLimit / 3) * 4,
                pattern: '^[A-Za-z0-9+/]+={0,2}$',
              },
            },
            required: ['uploadKey', 'contentType', 'image'],
            additionalProperties: false,
          },
        },
      }, async (request, reply) => {
        if (!request.runnerPrincipal) return reply.code(403).send({ error: 'Forbidden' });
        const bytes = Buffer.from(request.body.image, 'base64');
        if (bytes.toString('base64') !== request.body.image) {
          return reply.code(400).send({ error: 'Invalid image data' });
        }
        const controller = new AbortController();
        const abortOnRequest = () => controller.abort();
        const abortOnClose = () => { if (!reply.raw.writableEnded) controller.abort(); };
        request.raw.once('aborted', abortOnRequest);
        reply.raw.once('close', abortOnClose);
        try {
          const artifactId = await options.artifacts.upload(
            request.body.uploadKey,
            request.body.contentType,
            bytes,
            controller.signal,
          );
          reply.header('Cache-Control', 'no-store');
          return { artifactId };
        } catch {
          request.log.warn('workspace_artifact.image_upload_failed');
          return reply.code(503).send({ error: 'Workspace image upload failed' });
        } finally {
          request.raw.removeListener('aborted', abortOnRequest);
          reply.raw.removeListener('close', abortOnClose);
        }
      });
      app.get<{ Params: { artifactId: string } }>('/factory/workspace-artifacts/images/:artifactId', {
        schema: {
          params: {
            type: 'object',
            properties: {
              artifactId: {
                type: 'string',
                pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
              },
            },
            required: ['artifactId'],
            additionalProperties: false,
          },
        },
      }, async (request, reply) => {
        if (!request.principal) return reply.code(403).send({ error: 'Forbidden' });
        const controller = new AbortController();
        const abortOnRequest = () => controller.abort();
        const abortOnClose = () => { if (!reply.raw.writableEnded) controller.abort(); };
        request.raw.once('aborted', abortOnRequest);
        reply.raw.once('close', abortOnClose);
        try {
          const url = await options.artifacts.readUrl(
            request.params.artifactId,
            request.principal.objectId,
            controller.signal,
          );
          reply.header('Cache-Control', 'private, no-store');
          reply.header('Referrer-Policy', 'no-referrer');
          return { url, trustedBlobHost: trustedBlobHostFromEnvironment() };
        } catch (error) {
          if (error instanceof WorkspaceArtifactNotFound) {
            return reply.code(404).send({ error: 'Workspace image was not found' });
          }
          if (controller.signal.aborted) return reply.code(499).send({ error: 'Request cancelled' });
          request.log.warn('workspace_artifact.image_read_failed');
          return reply.code(503).send({ error: 'Workspace image is unavailable' });
        } finally {
          request.raw.removeListener('aborted', abortOnRequest);
          reply.raw.removeListener('close', abortOnClose);
        }
      });
    },
  };
}
