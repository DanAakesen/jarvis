import {
  VOICE_TOOL_ASK_JARVIS,
  isVoiceServerToolName,
  type VoiceToolExecutor,
  type VoiceToolOutput,
  type VoiceToolSettlement,
} from './tool-contract.js';

/*
 * Voice tool policy shared by every Voice family. Pure and provider-neutral: no socket, no model, no timer, no words.
 *
 * Batch. A model hands Jarvis a set of calls at once (Realtime: the calls of one `response.done`; GPT-Live: the calls of one
 * nested Responses segment). Dan's request is one action, so a set that names more than one call of a kind, or more than one kind
 * of `ask_jarvis` / `control_windows` / `navigate_jarvis_ui`, is refused whole, before any call runs. An unsupported tool is no
 * kind and is refused on its own. This is the rule relay.ts applies today, stated once.
 *
 * Lane. PI runs one turn at a time per Voice session (`createPiVoiceTurns`: a second `run()` aborts the first, and `cancel()`
 * stops whatever runs). Two independent requests from Dan (different utterances, so different owner turns) must both be answered,
 * so the second `ask_jarvis` waits for the first instead of replacing it. That is not a new limit on what Dan may ask: nothing is
 * refused and both run. Waiting is not supersession. Only an explicit signal from the adapter's host (his barge-in, a stop, the
 * session ending) aborts a call, and that call alone: a call still queued is answered as never started, and the one running
 * keeps its result unless it was the one stopped. Nothing here decides whether two requests are related.
 */

/** What the model hears when a set is refused whole. One wording for every family. */
export const MIXED_OR_MULTIPLE_TOOL_REFUSAL: VoiceToolOutput = {
  ok: false,
  status: 'refused_ambiguous',
  message: 'Cannot execute mixed or multiple tool actions in one utterance. Ask for one action at a time.',
};

export type VoiceToolBatchPlan = 'run' | 'refuse_all';

/**
 * Whether the calls of one set may run. Every call counts, valid or not, so a malformed second call cannot be dodged by
 * counting only the valid ones, as in relay.ts.
 */
export function planVoiceToolBatch(calls: readonly { readonly name: string }[]): VoiceToolBatchPlan {
  const counts = new Map<string, number>();
  for (const { name } of calls) {
    if (isVoiceServerToolName(name)) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return counts.size > 1 || [...counts.values()].some(count => count > 1) ? 'refuse_all' : 'run';
}

const abandoned: VoiceToolSettlement = { kind: 'abandoned' };

/** Resolves true when the signal aborts. The returned stop must be called so no listener is left behind. */
export function whenAborted(signal: AbortSignal): { readonly aborted: Promise<true>; readonly stop: () => void } {
  let stop: () => void = () => undefined;
  const aborted = new Promise<true>(resolve => {
    if (signal.aborted) return resolve(true);
    const listener = () => resolve(true);
    signal.addEventListener('abort', listener, { once: true });
    stop = () => signal.removeEventListener('abort', listener);
  });
  return { aborted, stop };
}

/** What frees the lane for the call behind the one that holds it. */
export interface AskJarvisLaneOptions {
  /**
   * `settled` (default): the end of the running call's work, so the next request never overlaps work still unwinding, but it also
   * waits for work that is slow to honour an interruption. `aborted`: the abort of the running call, so Dan's next request starts
   * at once and the aborted work unwinds beside it, as when PI replaces a running turn (`createPiVoiceTurns.launch`). The aborted
   * call's own answer is withheld either way.
   */
  readonly freeLaneOn?: 'settled' | 'aborted';
}

/**
 * Gives a control call that could not act, and dispatched nothing, to PI as `ask_jarvis` under its own identity and Dan's own
 * words, once. It wraps the lane so the handed-off request queues behind a running PI turn instead of replacing it.
 */
export function handOffToPi(executor: VoiceToolExecutor): VoiceToolExecutor {
  return {
    async execute(run) {
      const settlement = await executor.execute(run);
      if (settlement.kind !== 'output' || !settlement.handOff) return settlement;
      if (run.signal.aborted || !run.isCurrent()) return abandoned;
      run.handedToPi?.();
      return executor.execute({ ...run, request: { ...run.request, tool: settlement.handOff } });
    },
  };
}

/**
 * Runs `ask_jarvis` calls one at a time, in arrival order. Other tools pass straight through. A call waiting its turn that is
 * aborted or no longer current is answered `abandoned` without reaching the executor, so nothing was dispatched for it. An
 * aborted waiter keeps its place until the work ahead of it has ended, so a call behind it never overlaps a PI turn that is
 * still winding down.
 */
export function serializeAskJarvis(executor: VoiceToolExecutor, options: AskJarvisLaneOptions = {}): VoiceToolExecutor {
  // Only ever resolves: it marks the end of the call ahead, however that call ended.
  let tail: Promise<void> = Promise.resolve();
  return {
    async execute(run) {
      if (run.request.tool !== VOICE_TOOL_ASK_JARVIS) return executor.execute(run);
      executor.arrive?.(run);
      const ahead = tail;
      let finished: () => void = () => undefined;
      tail = new Promise<void>(resolve => { finished = resolve; });
      const waiting = whenAborted(run.signal);
      let started = false;
      let stopWatching: () => void = () => undefined;
      try {
        const turn = await Promise.race([ahead.then(() => 'turn' as const), waiting.aborted.then(() => 'aborted' as const)]);
        waiting.stop();
        if (turn === 'aborted' || !run.isCurrent()) return abandoned;
        started = true;
        if (options.freeLaneOn === 'aborted') {
          if (run.signal.aborted) finished();
          else {
            run.signal.addEventListener('abort', finished, { once: true });
            stopWatching = () => run.signal.removeEventListener('abort', finished);
          }
        }
        return await executor.execute(run);
      } finally {
        stopWatching();
        waiting.stop();
        if (started) finished();
        else void ahead.then(finished);
      }
    },
  };
}
