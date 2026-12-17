import type { WebSocket } from 'ws';

/**
 * A real realtime provider always sends response.created before response.done, and the relay binds a spoken utterance to a
 * response only at response.created. Fixture sockets that send a bare response.done get the same created event first, so the
 * relay is exercised along its real causal path. Cancelled completions are not preceded (they were created before the barge-in).
 */
export function withProviderResponseCreated<T extends WebSocket>(socket: T): T {
  const created = new Set<string>();
  const send = socket.send.bind(socket) as (data: unknown, ...rest: unknown[]) => void;
  (socket as unknown as { send: (data: unknown, ...rest: unknown[]) => void }).send = (data, ...rest) => {
    if (typeof data === 'string') {
      try {
        const event = JSON.parse(data) as { type?: unknown; response?: { id?: unknown; status?: unknown } };
        const id = typeof event.response?.id === 'string' ? event.response.id : undefined;
        if (id && event.type === 'response.created') created.add(id);
        if (id && event.type === 'response.done' && !created.has(id) && event.response?.status !== 'cancelled') {
          created.add(id);
          send(JSON.stringify({ type: 'response.created', response: { id } }));
        }
      } catch {
        // Not JSON: pass through untouched.
      }
    }
    send(data, ...rest);
  };
  return socket;
}
