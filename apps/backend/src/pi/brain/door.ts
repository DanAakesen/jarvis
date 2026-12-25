import { InMemoryTransport, LATEST_PROTOCOL_VERSION, type JSONRPCMessage, type McpServer } from '@modelcontextprotocol/server';

/** Builds the Jarvis tool door for one caller: the factory the HTTP route uses, so every check of that route applies. */
export type PiDoorFactory = (signal: AbortSignal) => McpServer;

export interface PiDoorTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export interface PiDoorSession {
  readonly tools: readonly PiDoorTool[];
  /** `callId` lets the door recognise the same request delivered again and answer it without running it twice. */
  call(name: string, args: Readonly<Record<string, unknown>>, callId: string): Promise<{ readonly text: string; readonly isError: boolean }>;
  close(): Promise<void>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Speaks JSON-RPC to the door inside the process, so no connector credential or network hop is involved. */
export async function openPiDoor(factory: PiDoorFactory, signal: AbortSignal): Promise<PiDoorSession> {
  signal.throwIfAborted();
  const [client, serverSide] = InMemoryTransport.createLinkedPair();
  const waiting = new Map<number, { resolve(value: unknown): void; reject(error: unknown): void }>();
  let nextId = 0;
  client.onmessage = (message: JSONRPCMessage) => {
    if ('method' in message || typeof message.id !== 'number') return;
    const pending = waiting.get(message.id);
    if (!pending) return;
    waiting.delete(message.id);
    if ('error' in message) pending.reject(new Error('The Jarvis tool door refused the request.'));
    else pending.resolve(message.result);
  };
  const door = factory(signal);
  await door.connect(serverSide);
  await client.start();

  const request = (method: string, params: Record<string, unknown>) => new Promise<unknown>((resolve, reject) => {
    signal.throwIfAborted();
    const id = nextId += 1;
    const abort = () => { waiting.delete(id); reject(signal.reason); };
    const done = <Value>(settle: (value: Value) => void) => (value: Value) => {
      signal.removeEventListener('abort', abort);
      settle(value);
    };
    signal.addEventListener('abort', abort, { once: true });
    waiting.set(id, { resolve: done(resolve), reject: done(reject) });
    void client.send({ jsonrpc: '2.0', id, method, params }).catch((error: unknown) => {
      waiting.delete(id);
      done(reject)(error);
    });
  });

  try {
    await request('initialize', {
      protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'jarvis-pi-direct', version: '1.0.0' },
    });
    await client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const listed = await request('tools/list', {});
    const tools = (isRecord(listed) && Array.isArray(listed.tools) ? listed.tools : []).flatMap((tool): PiDoorTool[] =>
      isRecord(tool) && typeof tool.name === 'string' && isRecord(tool.inputSchema)
        ? [{ name: tool.name, description: typeof tool.description === 'string' ? tool.description : '', inputSchema: tool.inputSchema }]
        : []);
    return {
      tools,
      async call(name, args, callId) {
        const result = await request('tools/call', { name, arguments: args, _meta: { callId } });
        const content = isRecord(result) && Array.isArray(result.content) ? result.content : [];
        return {
          text: content.flatMap((part) => isRecord(part) && part.type === 'text' && typeof part.text === 'string' ? [part.text] : [])
            .join('\n'),
          isError: isRecord(result) && result.isError === true,
        };
      },
      close: () => door.close(),
    };
  } catch (error) {
    await door.close().catch(() => undefined);
    throw error;
  }
}
