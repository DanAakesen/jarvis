import { describe, expect, it } from 'vitest';
import {
  buildRealtimeTools,
  extractCompletedFunctionCalls,
  extractCompletedResponseFunctionCalls,
} from './realtime-protocol.js';

/*
 * Offline compatibility of the existing Realtime function-call parsers with the Azure GPT-Live delegation events.
 * Fixtures are the JSON examples Microsoft Learn published on 2026-12-16 (how-to/gpt-live-delegation and
 * gpt-live-reference); the function_call fixture only swaps the tool name and arguments. They are documentation,
 * not captured sessions, so they say nothing about event order, timing or latency. Azure only; direct OpenAI
 * documents a different surface.
 */
const CLIENT_DELEGATION_CREATED = {
  type: 'session.delegation.created',
  event_id: 'event_delegation',
  offset_ms: 1000,
  delegation: { id: 'item_delegation_123', type: 'delegation', target: 'client' },
};

const RESPONSES_DELEGATION_CREATED = {
  type: 'session.delegation.created',
  event_id: 'event_delegation',
  offset_ms: 1000,
  delegation: { id: 'item_delegation_456', type: 'delegation', target: 'responses', response_id: 'resp_123' },
};

const INPUT_TRANSCRIPT_DELTA = {
  type: 'session.input_transcript.delta',
  delta: 'Hello',
  start_ms: 600,
  end_ms: 800,
};

const OUTPUT_TEXT_DELTA_ENVELOPE = {
  type: 'response.event',
  event_id: 'event_response_1',
  delegation_id: 'item_delegation_456',
  event: { type: 'response.output_text.delta', item_id: 'msg_123', delta: 'The forecast is' },
};

function functionCallEnvelope(name: string, args: string): Record<string, unknown> {
  return {
    type: 'response.event',
    delegation_id: 'item_delegation_456',
    event: {
      type: 'response.output_item.done',
      item: { type: 'function_call', call_id: 'call_123', name, arguments: args },
    },
  };
}

describe('GPT-Live delegation events against the Realtime function-call parsers', () => {
  it.each([
    ['client delegation.created', CLIENT_DELEGATION_CREATED],
    ['responses delegation.created', RESPONSES_DELEGATION_CREATED],
    ['input transcript fragment', INPUT_TRANSCRIPT_DELTA],
    ['response.event text delta', OUTPUT_TEXT_DELTA_ENVELOPE],
    ['response.event function_call that is not unwrapped', functionCallEnvelope('ask_jarvis', '{"request":"x"}')],
  ])('yields no actionable call from %s', (_label, event) => {
    expect(extractCompletedFunctionCalls(event)).toEqual([]);
    expect(extractCompletedResponseFunctionCalls(event).calls).toEqual([]);
  });

  it('maps the unwrapped nested function_call of every Jarvis tool but has no field for the outer delegation id', () => {
    const tools = buildRealtimeTools({ windowsControlAvailable: true, uiNavigationAvailable: true });
    expect(tools).toHaveLength(3);
    for (const tool of tools) {
      const name = String(tool.name);
      const envelope = functionCallEnvelope(name, '{"request":"stop the scrolling"}');
      const [call, ...rest] = extractCompletedFunctionCalls(envelope.event as Record<string, unknown>);
      expect(rest).toEqual([]);
      expect(call).toMatchObject({ callId: 'call_123', name, requestText: 'stop the scrolling' });
      expect(JSON.stringify(call)).not.toContain('item_delegation_456');
    }
  });

  it('drops a delegated call whose arguments are not the Jarvis request shape without keeping its call id', () => {
    const envelope = functionCallEnvelope('get_weather', '{"location":"Seattle"}');
    expect(extractCompletedFunctionCalls(envelope.event as Record<string, unknown>)).toEqual([]);
  });
});
