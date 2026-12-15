import { randomUUID } from 'node:crypto';
import type { VisualContext } from '../core/visual-context.js';

// One response per delegated utterance, scoped to this authenticated socket.
// The frame travels through /screen/frames and its budget, never the audio provider.
export class WindowsVoiceVision {
  private source: VisualContext['source'] | undefined;
  private pending: undefined | { id: string; finish: (context?: VisualContext) => void };

  get currentSource(): VisualContext['source'] | undefined {
    return this.source;
  }

  receive(event: Record<string, unknown>): boolean {
    if (event.type === 'jarvis.voice.visual.source') {
      this.pending?.finish();
      this.source = event.source === 'camera' || event.source === 'screen' ? event.source : undefined;
      return true;
    }
    if (event.type !== 'jarvis.voice.visual.result') return false;
    const pending = this.pending;
    if (!pending || event.id !== pending.id || !this.source) return true;
    if (typeof event.description !== 'string' || !event.description.trim() ||
        event.description.length > 12000 || typeof event.capturedAt !== 'string' ||
        !(Math.abs(Date.now() - Date.parse(event.capturedAt)) < 30000)) {
      pending.finish();
    } else {
      pending.finish({source:this.source, description:event.description, capturedAt:event.capturedAt});
    }
    return true;
  }

  capture(send: (event: Record<string, unknown>) => void, signal: AbortSignal, question: string) {
    const source = this.source;
    if (!source || signal.aborted) return undefined;
    this.pending?.finish();
    return new Promise<VisualContext | undefined>(resolve => {
      const id = randomUUID();
      const finish = (context?: VisualContext) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        this.pending = undefined;
        resolve(context ?? {source, capturedAt:new Date().toISOString(), description:'Shared frame unavailable for this request.'});
      };
      const cancel = () => finish();
      const timer = setTimeout(cancel, 14000);
      signal.addEventListener('abort', cancel, {once:true});
      this.pending = {id, finish};
      send({type:'jarvis.voice.visual.request',id,source,question:question.slice(0,500)});
    });
  }
}
