import { Readable } from 'node:stream';
import { failureCopy } from '@jarvis/contracts';

const frameName = /^(?:id: [^\n]*\n)?event: ([a-z_]+)\n/u;
const errorFrame = (message: string): string => `event: error\ndata: ${JSON.stringify({ error: message })}\n\n`;
// A reattach replays the whole turn on one connection, and the web and iPhone readers stop one past 16 MiB. Unsaved
// progress keeps its 1 MiB. Whole saved replies share 13 MiB, which holds any one stored reply, and the remainder covers
// the words of later replies sent without their detail.
const progressByteLimit = 1024 * 1024;
const savedByteLimit = 13 * 1024 * 1024;
// Windows also refuses one event past 6 Mi JavaScript characters.
const eventUnitLimit = 6 * 1024 * 1024;
// Finished turns keep their replay for a late reattach. V8 holds a string at up to two bytes per character; past this the
// oldest saved ones give it up and a reattach reads history. Twenty turns this small stay under it, so they always keep theirs.
const finishedReplayByteLimit = 64 * 1024 * 1024;
const smallReplayBytes = 2 * 1024 * 1024;

/** One execution, multiple disposable transports. Completed replies also live in SQL history. */
export class RecoverableChat {
  readonly controller = new AbortController();
  private readonly frames: string[] = [];
  private readonly listeners = new Set<() => void>();
  private ended = false;
  private bytes = 0;
  private savedBytes = 0;
  private characters = 0;
  private overflowed = false;
  /** The `done` frame of a saved reply is published: nothing after it may call the turn failed. */
  private delivered = false;
  /** A confirmation card the reply's history does not carry. */
  private invited = false;
  private dropped = false;

  constructor(readonly sessionId: string, readonly messageId: string) {}

  get finished(): boolean { return this.ended; }

  /** The replay was given up, so this turn can no longer be reattached. */
  get released(): boolean { return this.dropped; }

  get heldBytes(): number { return this.characters * 2; }

  /** Gives up the replay only when history holds the whole reply and nobody is reading it. */
  release(): boolean {
    // An unsaved, failed or stopped turn has no `done`, and its words may exist nowhere else.
    if (!this.ended || !this.delivered || this.invited || this.listeners.size > 0 || this.heldBytes <= smallReplayBytes) return false;
    this.frames.length = 0;
    this.characters = 0;
    this.dropped = true;
    return true;
  }

  private keep(frame: string): void {
    this.frames.push(frame);
    this.characters += frame.length;
  }

  /** Append source-bound progress to the same ordered replay as the final reply. */
  publish(frame: string): boolean {
    if (this.ended || this.overflowed) return false;
    const name = frameName.exec(frame)?.[1];
    // A saved reply is never reported as failed afterwards: a late error frame is dropped, and `done` is always sent.
    if (this.delivered && name === 'error') return true;
    if (name === 'done' || name === 'continued' || name === 'interrupted') {
      this.keep(this.savedReply(frame));
      if (name === 'done') this.delivered = true;
    } else if ((this.bytes += Buffer.byteLength(frame)) > progressByteLimit) {
      this.overflowed = true;
      this.controller.abort();
      this.keep(errorFrame(failureCopy.reply_too_long.chat));
    } else {
      this.keep(frame);
      if (name === 'food_invitation') this.invited = true;
    }
    for (const wake of this.listeners) wake();
    return !this.overflowed;
  }

  /** A stored reply goes out whole while it fits. After that it keeps its words and id, and history has its detail. */
  private savedReply(frame: string): string {
    const bytes = Buffer.byteLength(frame);
    if (frame.length <= eventUnitLimit && this.savedBytes + bytes <= savedByteLimit) {
      this.savedBytes += bytes;
      return frame;
    }
    const start = frame.indexOf('\ndata: ') + '\ndata: '.length;
    const reply = JSON.parse(frame.slice(start)) as Record<string, unknown>;
    if (reply.blocks === undefined && reply.nativeResults === undefined) return frame;
    delete reply.blocks;
    delete reply.nativeResults;
    return `${frame.slice(0, start)}${JSON.stringify({ ...reply, detailOmitted: true })}\n\n`;
  }

  async run(source: AsyncIterable<string>): Promise<void> {
    try {
      for await (const frame of source) {
        if (!this.publish(frame)) break;
      }
    } catch (error) {
      if (!this.delivered) this.keep(errorFrame(failureCopy.cut_off.chat));
      throw error;
    } finally {
      this.ended = true;
      for (const wake of this.listeners) wake();
    }
  }

  stream(): Readable {
    const stream = new Readable({ read() {} });
    let cursor = 0;
    // Transport liveness is not a tool result and does not consume replay storage.
    const heartbeat = setInterval(() => {
      if (this.ended || stream.destroyed) { clearInterval(heartbeat); return; }
      if (stream.readableLength === 0) stream.push(': keepalive\n\n');
    }, 15_000);
    heartbeat.unref();
    const flush = () => {
      while (!stream.destroyed && cursor < this.frames.length) {
        if (!stream.push(this.frames[cursor++]!)) return;
      }
      if (this.ended && !stream.destroyed) {
        clearInterval(heartbeat);
        stream.push(null);
      }
    };
    stream._read = flush;
    this.listeners.add(flush);
    stream.once('close', () => {
      clearInterval(heartbeat);
      this.listeners.delete(flush);
    });
    flush();
    return stream;
  }
}

/** Oldest first, until finished turns hold no more than the limit. A running turn is neither counted nor touched. */
export function releaseFinishedReplays(turns: Iterable<RecoverableChat>): void {
  const finished = [...turns].filter(turn => turn.finished);
  let held = finished.reduce((total, turn) => total + turn.heldBytes, 0);
  for (const turn of finished) {
    if (held <= finishedReplayByteLimit) return;
    const bytes = turn.heldBytes;
    if (turn.release()) held -= bytes;
  }
}
