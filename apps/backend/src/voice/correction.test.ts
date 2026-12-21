import { describe, expect, it, vi } from 'vitest';
import type { MailSnapshot } from '../google/mail-selection.js';
import type { WindowsTurnOrigin } from '../core/windows-origin.js';
import type { PiVoiceCorrectionTicket, PiVoiceTurns } from './pi-voice.js';
import { createVoiceCorrections, type VoiceCorrectionRequest, type VoiceLookupSlot } from './correction.js';

const ticket = { admission: 'admitted', outcome: new Promise(() => undefined), state: () => 'pending' } as unknown as PiVoiceCorrectionTicket;
const slot = (over: Partial<VoiceLookupSlot> = {}): VoiceLookupSlot => ({
  rootMessageId: 'root', callId: 'call_a', responseId: 'resp_a', sessionId: 'session', mail: undefined, ...over,
});
const origin = (grant: string): WindowsTurnOrigin => ({ clientId: 'client', ownerId: 'owner', surface: 'desktop', grant });
const harness = () => {
  const correct = vi.fn(() => ticket);
  const corrections = createVoiceCorrections({
    app: {} as never, ownerId: 'owner', ownerSessionId: 'owner-session', voiceScope: 'windows',
    piTurns: { correct } as unknown as PiVoiceTurns,
  });
  const advertised = new Set<string>();
  const isAdvertised = (callId: string, responseId: string) => advertised.has(`${callId}/${responseId}`);
  const request = (bound: VoiceLookupSlot, over: Partial<VoiceCorrectionRequest> = {}): VoiceCorrectionRequest => ({
    messageId: 'fix', slot: bound, advertised: isAdvertised, sessionId: 'session', currentSessionId: 'session', text: 'I meant Bergen',
    windowsOriginAtPress: origin('grant'), windowsOrigin: origin('grant'), carPlay: false, mail: undefined, ...over,
  });
  return { corrections, correct, advertised, request };
};

describe('correcting a running lookup', () => {
  it('binds only an advertised root that exactly one lookup started', () => {
    const { corrections, advertised } = harness();
    corrections.track(slot());
    corrections.track(slot({ callId: 'call_b', responseId: 'resp_b' }));
    expect(corrections.bind('root', () => false)).toEqual({ refused: 'no_running_turn' });
    advertised.add('call_a/resp_a');
    expect(corrections.bind('root', (call, response) => advertised.has(`${call}/${response}`))).toEqual({ slot: slot() });
    advertised.add('call_b/resp_b');
    expect(corrections.bind('root', (call, response) => advertised.has(`${call}/${response}`))).toEqual({ refused: 'ambiguous_root' });
    expect(corrections.bind('other', () => true)).toEqual({ refused: 'no_running_turn' });
  });

  it('offers a stored correction to the bound lookup once and never to anything else', () => {
    const { corrections, correct, advertised, request } = harness();
    corrections.track(slot());
    advertised.add('call_a/resp_a');
    const bound = corrections.bind('root', (call, response) => advertised.has(`${call}/${response}`));
    if (!('slot' in bound)) throw new Error('expected a bound lookup');
    expect(corrections.correct(request(bound.slot))).toEqual({ ticket });
    expect(correct).toHaveBeenCalledTimes(1);
    expect(correct).toHaveBeenCalledWith(expect.objectContaining({
      messageId: 'fix', rootMessageId: 'root', sessionId: 'session', windowsOrigin: origin('grant'),
    }));
    expect(corrections.correct(request(bound.slot))).toEqual({ refused: 'conflict' });
    expect(correct).toHaveBeenCalledTimes(1);
  });

  const changes: ReadonlyArray<readonly [string, (h: ReturnType<typeof harness>) => void, Partial<VoiceCorrectionRequest>, string]> = [
    ['the lookup settled while the words were being stored', (h) => { h.advertised.delete('call_a/resp_a'); }, {}, 'no_running_turn'],
    ['the call moved to another conversation', () => undefined, { currentSessionId: 'later' }, 'session_mismatch'],
    ['the tab grant changed', () => undefined, { windowsOrigin: origin('other') }, 'origin_mismatch'],
    ['the grant was stripped', () => undefined, { windowsOrigin: { ...origin('grant'), grant: undefined } as unknown as WindowsTurnOrigin }, 'origin_mismatch'],
    ['the Mail selection was replaced', () => undefined, { mail: { active: () => true } as unknown as MailSnapshot }, 'origin_mismatch'],
  ];
  it.each(changes)('offers nothing when %s', (_name, change, over, reason) => {
    const h = harness();
    h.corrections.track(slot());
    h.advertised.add('call_a/resp_a');
    const bound = h.corrections.bind('root', (call, response) => h.advertised.has(`${call}/${response}`));
    if (!('slot' in bound)) throw new Error('expected a bound lookup');
    change(h);
    expect(h.corrections.correct(h.request(bound.slot, over))).toEqual({ refused: reason });
    expect(h.correct).not.toHaveBeenCalled();
  });

  it('offers nothing once the lookup is no longer tracked', () => {
    const { corrections, correct, advertised, request } = harness();
    const untrack = corrections.track(slot());
    advertised.add('call_a/resp_a');
    const bound = corrections.bind('root', (call, response) => advertised.has(`${call}/${response}`));
    if (!('slot' in bound)) throw new Error('expected a bound lookup');
    untrack();
    expect(corrections.correct(request(bound.slot))).toEqual({ refused: 'no_running_turn' });
    expect(correct).not.toHaveBeenCalled();
  });
});
