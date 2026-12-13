import { picturePath } from './watch/picture.js';
import type { FastifyRequest } from 'fastify';
import { ToolFailure, ToolRefusal, type JarvisTool } from '../core/tool-registry.js';
import { isPiDispatch } from '../core/pi-authority.js';
import { PiAreaError, PI_AREAS, isPiPath, type PiAreaStore } from './area.js';
import { MANAGED_VAULT_MAP_PATH } from './managed-vault-map.js';

const defaultPageSize = 50;
const maxPageSize = 100;
const maxReadPageCharacters = 8_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function authorize(request: FastifyRequest, ownerObjectId: string): void {
  if (request.principal?.objectId.toLowerCase() === ownerObjectId.toLowerCase() || isPiDispatch(request)) return;
  throw new ToolRefusal('PI notes are not authorized.');
}

function translate(error: unknown): never {
  if (error instanceof ToolFailure || error instanceof ToolRefusal) throw error;
  if (error instanceof PiAreaError) {
    if (error.code === 'unavailable') throw new ToolFailure(error.message);
    throw new ToolRefusal(error.message.slice(0, 480));
  }
  throw new ToolFailure('PI notes are temporarily unavailable.');
}

/** Read-only access to the private PI operational store, separate from generic Vault search/read. */
export function createPiAreaTools(area: Pick<PiAreaStore, 'list' | 'read'>, ownerObjectId: string): JarvisTool[] {
  return [
    {
      name: 'pi_notes_list',
      description: 'List a page of PI private working notes, watches or decision logs from Jarvis storage. This reads the authoritative PI operational store, not Dan’s Vault. Choose Log, Notes or Watches; closed watches are optional. Pass nextOffset to continue. Use pi_note_read with an exact returned path to open one record in pages.',
      sensitive: true,
      execution: { defaultEffect: 'read' },
      inputSchema: {
        type: 'object',
        properties: {
          area: { type: 'string', enum: [...PI_AREAS] },
          closed: { type: 'boolean' },
          offset: { type: 'integer', minimum: 0, maximum: 100_000 },
          limit: { type: 'integer', minimum: 1, maximum: maxPageSize },
        },
        required: ['area'],
        additionalProperties: false,
      },
      execute: async (value: unknown, request: FastifyRequest, signal: AbortSignal) => {
        authorize(request, ownerObjectId);
        if (!isRecord(value) || Object.keys(value).some(key => !['area', 'closed', 'offset', 'limit'].includes(key)) ||
            typeof value.area !== 'string' || !(PI_AREAS as readonly string[]).includes(value.area) ||
            (value.closed !== undefined && typeof value.closed !== 'boolean') ||
            (value.closed === true && value.area !== 'Watches') ||
            (value.offset !== undefined && (!Number.isInteger(value.offset) || Number(value.offset) < 0 || Number(value.offset) > 100_000)) ||
            (value.limit !== undefined && (!Number.isInteger(value.limit) || Number(value.limit) < 1 || Number(value.limit) > maxPageSize))) {
          throw new ToolRefusal('Choose Log, Notes or Watches; closed is only valid for Watches.');
        }
        try {
          const files = await area.list(value.area as typeof PI_AREAS[number], signal, { closed: value.closed === true });
          const ordered = files.filter(f => f.path !== picturePath).sort((a, b) => b.path.localeCompare(a.path));
          const offset = typeof value.offset === 'number' ? value.offset : 0;
          const limit = typeof value.limit === 'number' ? value.limit : defaultPageSize;
          const paths = ordered.slice(offset, offset + limit).map(({ path }) => path);
          return {
            paths,
            count: paths.length,
            offset,
            nextOffset: offset + paths.length < ordered.length ? offset + paths.length : null,
            total: ordered.length,
            confirmation: paths.length ? `Read PI record paths ${offset + 1}–${offset + paths.length} of ${ordered.length}.` : 'No PI records were found in that area.',
          };
        } catch (error) { return translate(error); }
      },
    },
    {
      name: 'pi_note_read',
      description: 'Read a page of one PI private working note, watch or decision log from Jarvis operational storage. Supply an exact path from pi_notes_list; use offset from the prior result to read the next page until truncated is false. This is separate from owner-authored Vault notes and never reads the Git Vault copy.',
      sensitive: true,
      execution: { defaultEffect: 'read' },
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', minLength: 1, maxLength: 180 },
          offset: { type: 'integer', minimum: 0, maximum: 256_000 },
          limit: { type: 'integer', minimum: 1, maximum: maxReadPageCharacters },
        },
        required: ['path'],
        additionalProperties: false,
      },
      execute: async (value: unknown, request: FastifyRequest, signal: AbortSignal) => {
        authorize(request, ownerObjectId);
        if (!isRecord(value) || Object.keys(value).some(key => key !== 'path' && key !== 'offset' && key !== 'limit') ||
            typeof value.path !== 'string' || !isPiPath(value.path) || value.path.toLowerCase() === picturePath.toLowerCase() || value.path === MANAGED_VAULT_MAP_PATH ||
            (value.offset !== undefined && (!Number.isInteger(value.offset) || Number(value.offset) < 0 || Number(value.offset) > 256_000)) ||
            (value.limit !== undefined && (!Number.isInteger(value.limit) || Number(value.limit) < 1 || Number(value.limit) > maxReadPageCharacters))) {
          throw new ToolRefusal('Supply an exact PI record path from pi_notes_list.');
        }
        try {
          const note = await area.read(value.path, signal);
          if (!note) throw new ToolRefusal('That PI record does not exist.');
          const offset = typeof value.offset === 'number' ? value.offset : 0;
          const limit = typeof value.limit === 'number' ? value.limit : maxReadPageCharacters;
          if (offset > note.content.length) throw new ToolRefusal('The PI note offset is past the end of the record.');
          const content = note.content.slice(offset, offset + limit);
          const nextOffset = offset + content.length < note.content.length ? offset + content.length : null;
          return {
            path: value.path,
            content,
            sha: note.sha,
            offset,
            nextOffset,
            totalCharacters: note.content.length,
            truncated: nextOffset !== null,
            confirmation: nextOffset !== null ? `Read characters ${offset + 1}–${offset + content.length} of ${note.content.length}.` : `Read the complete PI record (${note.content.length} characters).`,
          };
        } catch (error) { return translate(error); }
      },
    },
  ];
}
