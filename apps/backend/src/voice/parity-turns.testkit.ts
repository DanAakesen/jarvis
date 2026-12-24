import { until, type LiveCall, type ParityWorld, type VoiceCall } from './parity-world.testkit.js';

/** How the parity suites tell that a Voice or Live turn is over before Dan says the next thing. */

export const collapse = (text: string) => text.replace(/\s+/gu, ' ').trim();

/**
 * The voice turn is over when PI finished and, when it spoke, everything that was said for it has been stored: GPT-Live's transcript
 * can be one message or two (progress note, answer), so the stored speech must hold the whole spoken text, and nothing more may be coming.
 */
export async function voiceTurn(world: ParityWorld, voice: VoiceCall, turns: number, speech = true): Promise<void> {
  await until(() => world.logs.filter(record => record.msg === 'voice.pi_turn').length >= turns, `voice turn ${turns} to finish`, 60_000);
  if (!speech) return;
  // The relay speaks before it logs, so speech that is still on its way arrives within moments of the log.
  const finishedAt = Date.now();
  const delegation = voice.delegations().at(-1)!;
  const spoken = () => collapse(voice.commentary().filter(part => part.delegationId === delegation).map(part => part.content).join(' '));
  const stored = () => collapse(world.store.messages.filter(message => message.role === 'jarvis').map(message => message.text).join(' '));
  try {
    await until(() => Date.now() - Math.max(finishedAt, voice.lastCommentaryAt()) > 300 && spoken() !== '' && stored().includes(spoken()), `the speech of turn ${turns} to be stored`, 60_000);
  } catch (error) {
    const relayLogs = world.logs.filter(record => String(record.msg).startsWith('voice.')).map(record => `${record.level}:${record.msg}`).join(', ');
    throw new Error(`${(error as Error).message}. Spoken: ${JSON.stringify(spoken())}. Stored: ${JSON.stringify(stored())}. Relay logs: ${relayLogs}`, { cause: error });
  }
}

/**
 * Live is finished with a turn when PI finished it and the model has been handed the `ask_jarvis` result. Live stores PI's confirmed answer from the
 * executor settlement, not from a provider transcript, so there is nothing further to wait for; the memory store takes that write within the
 * microtasks that precede the next poll.
 */
export async function liveTurn(world: ParityWorld, live: LiveCall, turns: number): Promise<void> {
  await until(
    () => world.logs.filter(record => record.msg === 'voice.pi_turn').length >= turns && live.outputs().length >= turns,
    `Live turn ${turns} to finish`, 60_000,
  );
}
