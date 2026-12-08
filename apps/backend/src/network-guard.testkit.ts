import { Socket } from 'node:net';
import { afterEach } from 'vitest';

// Vitest setup file: a test may only connect to loopback servers it starts itself. A connection to any other host
// fails that socket with a clear error and fails the test even if the code under test swallows the error.
const marker = Symbol.for('jarvis.backend.test.networkGuard');
const loopbackHost = /^(?:localhost|[^.]+\.localhost|127(?:\.\d{1,3}){3}|::1|::|0\.0\.0\.0|::ffff:127(?:\.\d{1,3}){3})$/i;

interface Guard { hosts: string[] }
type Connect = typeof Socket.prototype.connect & { [marker]?: Guard };

function hostOf(args: unknown[]): string | undefined {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (first !== null && typeof first === 'object') {
    const { host, path } = first as { host?: unknown; path?: unknown };
    if (typeof path === 'string') return undefined;
    return typeof host === 'string' && host ? host : 'localhost';
  }
  if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) return typeof args[1] === 'string' ? args[1] : 'localhost';
  return undefined;
}

const original = Socket.prototype.connect as Connect;
if (!original[marker]) {
  const guard: Guard = { hosts: [] };
  const guarded = function (this: Socket, ...args: unknown[]) {
    const host = hostOf(args);
    if (host === undefined || loopbackHost.test(host)) return Reflect.apply(original, this, args);
    guard.hosts.push(host);
    const error = new Error(`Test tried to open a real outbound network connection to ${host}. Stub the call (inject a fake client or fetch); tests may only connect to loopback servers they start themselves.`);
    process.nextTick(() => this.destroy(error));
    return this;
  } as Connect;
  guarded[marker] = guard;
  Socket.prototype.connect = guarded;
}

const { hosts } = (Socket.prototype.connect as Connect)[marker] as Guard;
afterEach(() => {
  const blocked = [...new Set(hosts.splice(0))];
  if (blocked.length) throw new Error(`Real outbound network connection blocked: ${blocked.join(', ')}. Stub the call; tests may only connect to loopback servers they start themselves.`);
});
