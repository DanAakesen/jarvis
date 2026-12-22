import { AsyncLocalStorage } from 'node:async_hooks';
import type { FastifyRequest } from 'fastify';

// Voice reaches tools through the owner's realtime socket, so Jarvis' own calls there carry the owner principal
// instead of the agent identity. The relay binds one call it received from the model to this async scope. The
// binding lives in process memory only: it is never read from arguments, headers or the browser, and it does not
// reach concurrent work on the same request such as reflex actions.
const modelToolCall = new AsyncLocalStorage<FastifyRequest>();

/** Runs one model-issued tool call on an owner-authenticated request. */
export function runModelToolCall<T>(request: FastifyRequest, run: () => Promise<T>): Promise<T> {
  return modelToolCall.run(request, run);
}

// The Decision fast path runs one chosen action on the owner's own Chat or Voice request. It is not a model call, and
// it may do slightly more than a direct owner call (move a Windows turn's app to a page or an advertised item).
const fastPathToolCall = new AsyncLocalStorage<FastifyRequest>();

/** Runs the one action the Decision fast path chose for this owner request. */
export function runFastPathToolCall<T>(request: FastifyRequest, run: () => Promise<T>): Promise<T> {
  return fastPathToolCall.run(request, run);
}

/** True only inside the fast path's own action on the authenticated owner's request. */
export function isFastPathToolCall(request: FastifyRequest): boolean {
  if (!request.principal || fastPathToolCall.getStore() !== request) return false;
  return request.principal.objectId.toLowerCase() === request.server.ownerObjectId.toLowerCase();
}

/**
 * True when the current async execution is inside a model-issued tool call (`runModelToolCall`),
 * regardless of whether the caller passed the original Fastify request or a derived/wrapped object
 * (`Object.create(request)`, `Proxy`, shallow copy). Use this for denial guards; keep
 * `isJarvisToolCall(request)` strict for privilege grants.
 */
export function isModelToolCallScopeActive(): boolean {
  return modelToolCall.getStore() !== undefined;
}

/** True for Jarvis' agent identity, or for a model-issued call made on behalf of the authenticated workspace owner. */
export function isJarvisToolCall(request: FastifyRequest): boolean {
  if (request.agentPrincipal) return true;
  if (!request.principal || modelToolCall.getStore() !== request) return false;
  return request.principal.objectId.toLowerCase() === request.server.ownerObjectId.toLowerCase();
}
