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

/**
 * The provider answers every response.create the relay sends (tool resume, typed reply, announcement) with response.created,
 * echoing the request's metadata as the Realtime API does, then response.done. Fixtures that drive their own responses
 * with bare response.done events must still acknowledge these, or the relay waits for an answer that never comes.
 */
export function acknowledgeResponseCreates<T extends WebSocket>(socket: T): T {
  let answered = 0;
  socket.on('message', (data) => {
    let event: { type?: unknown; response?: { metadata?: unknown } };
    try {
      event = JSON.parse(String(data)) as typeof event;
    } catch {
      return;
    }
    if (event.type !== 'response.create') return;
    answered += 1;
    const id = `resp_ack_${answered}`;
    const metadata = event.response?.metadata;
    socket.send(JSON.stringify({ type: 'response.created', response: { id, ...(metadata ? { metadata } : {}) } }));
    socket.send(JSON.stringify({ type: 'response.done', response: { id, status: 'completed' } }));
  });
  return socket;
}
