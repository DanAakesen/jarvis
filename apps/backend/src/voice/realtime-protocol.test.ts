import { describe, expect, it } from 'vitest';
import { voiceCapabilityInstructions } from '../core/capability-instructions.js';
import { OWNER_CONTEXT_ALOUD } from '../core/owner-context-aloud.js';
import { carPlayVoiceNote, voiceChannelNote } from '../pi/prompt.js';
import {
  buildMaiTranscriptionSessionUpdate,
  buildRealtimeInstructions,
  buildRealtimeSessionMutableUpdate,
  buildRealtimeSessionUpdate,
  buildRealtimeTools,
  buildSpokenAnnouncementEvent,
  completedFunctionCallEntry,
  endLateVoiceSession,
  extractCompletedFunctionCalls,
  extractCompletedResponseFunctionCalls,
  foundryMaiTranscriptionEndpoint,
  foundryRealtimeEndpoint,
  FOUNDRY_VOICE_SCOPE,
  GPT_REALTIME_DEPLOYMENT,
  isCompatibleRealtimeSessionFormat,
  MAI_TRANSCRIBE_DEPLOYMENT,
  MAI_TRANSCRIPTION_SCOPE,
  RealtimeUsageTracker,
  settleVoiceSessionCreation,
  VOICE_OUTPUT_VOICE,
  VOICE_SAMPLE_RATE,
  VOICE_TOOL_ASK_JARVIS,
  VOICE_TOOL_CONTROL_WINDOWS,
  VOICE_TOOL_NAVIGATE_JARVIS_UI,
  VoiceTerminationStateMachine,
  type VoiceTerminationEvent,
} from './realtime-protocol.js';

describe('GA GPT-Realtime 2.1 protocol boundaries', () => {
  it('derives the GA Azure OpenAI Realtime endpoint and separate MAI transcription endpoint without api-version', () => {
    const url = foundryRealtimeEndpoint(
      'https://jarvis-foundry.services.ai.azure.com/api/projects/jarvis-prod',
      GPT_REALTIME_DEPLOYMENT,
    );
    expect(url).toBe('wss://jarvis-foundry.openai.azure.com/openai/v1/realtime?model=gpt-realtime-2.1');
    expect(() => foundryRealtimeEndpoint('https://evil.example/api/projects/x', GPT_REALTIME_DEPLOYMENT))
      .toThrow();

    const maiUrl = foundryMaiTranscriptionEndpoint(
      'https://jarvis-foundry.services.ai.azure.com/api/projects/jarvis-prod',
    );
    expect(maiUrl).toBe('wss://jarvis-foundry.services.ai.azure.com/mai/v1/realtime?intent=transcription');
    expect(() => foundryMaiTranscriptionEndpoint('https://evil.example/api/projects/x'))
      .toThrow();

    // Separate Entra token audiences: Foundry Realtime WebSocket guide specifies ai.azure.com/.default,
    // while MAI-Transcribe-2-Streaming uses cognitiveservices.azure.com/.default (no retry/fallback).
    expect(FOUNDRY_VOICE_SCOPE).toBe('https://ai.azure.com/.default');
    expect(MAI_TRANSCRIPTION_SCOPE).toBe('https://cognitiveservices.azure.com/.default');
    expect(FOUNDRY_VOICE_SCOPE).not.toBe(MAI_TRANSCRIPTION_SCOPE);
  });

  it('builds a GA Realtime session.update with 24 kHz PCM, marin, semantic_vad, and scoped tools', () => {
    const iphoneUpdate = buildRealtimeSessionUpdate({
      language: 'en',
      windowsControlAvailable: false,
      carPlay: false,
    }) as { type: string; session: Record<string, unknown> };
    expect(iphoneUpdate.type).toBe('session.update');
    expect(iphoneUpdate.session.type).toBe('realtime');
    expect(iphoneUpdate.session.output_modalities).toEqual(['audio']);
    expect(iphoneUpdate.session).not.toHaveProperty('truncation');
    expect(iphoneUpdate.session.audio).toMatchObject({
      input: {
        format: { type: 'audio/pcm', rate: VOICE_SAMPLE_RATE },
        noise_reduction: { type: 'near_field' },
        turn_detection: {
          type: 'semantic_vad',
          eagerness: 'auto',
          create_response: true,
          interrupt_response: true,
        },
      },
      output: {
        format: { type: 'audio/pcm', rate: VOICE_SAMPLE_RATE },
        voice: VOICE_OUTPUT_VOICE,
      },
    });
    const iphoneTools = iphoneUpdate.session.tools as { name: string }[];
    expect(iphoneTools.map((tool) => tool.name)).toEqual([VOICE_TOOL_ASK_JARVIS]);

    const windowsUpdate = buildRealtimeSessionUpdate({
      language: 'en',
      windowsControlAvailable: true,
    }) as { session: { tools: { name: string }[]; audio: { input: { transcription?: { model: string } } } } };
    expect(windowsUpdate.session.tools.map((tool) => tool.name)).toEqual([
      VOICE_TOOL_ASK_JARVIS,
      VOICE_TOOL_CONTROL_WINDOWS,
    ]);
    expect(windowsUpdate.session.audio.input).not.toHaveProperty('transcription');

    const phoneUpdate = buildRealtimeSessionUpdate({
      language: 'en',
      windowsControlAvailable: true,
      phoneMode: true,
    }) as { session: { tools: unknown[] } };
    expect(phoneUpdate.session.tools).toEqual([]);
  });

  it('keeps bilingual Danish/English instructions without forcing English-only or blanket delegation', () => {
    const instructions = buildRealtimeInstructions({ language: 'en', windowsControlAvailable: false, carPlay: true });
    expect(instructions).toContain('Danish');
    expect(instructions).toContain('English');
    expect(instructions).toContain(VOICE_TOOL_ASK_JARVIS);
    expect(instructions).not.toContain(VOICE_TOOL_CONTROL_WINDOWS);
    expect(instructions).toContain('CarPlay');
    expect(buildRealtimeTools({ windowsControlAvailable: false }).map((t) => t.name)).toEqual([VOICE_TOOL_ASK_JARVIS]);
    expect(buildRealtimeTools({ windowsControlAvailable: true }).map((t) => t.name)).toEqual([
      VOICE_TOOL_ASK_JARVIS,
      VOICE_TOOL_CONTROL_WINDOWS,
    ]);
    expect(buildRealtimeTools({ windowsControlAvailable: true, phoneMode: true })).toEqual([]);
  });

  it('routes definite commitments through ask_jarvis even without a command and leaves small talk direct', () => {
    for (const update of [
      buildRealtimeSessionUpdate({ language: 'da' }),
      buildRealtimeSessionMutableUpdate({ language: 'en', windowsControlAvailable: true }),
    ]) {
      const { instructions } = update.session as { instructions: string };
      expect(instructions).toMatch(/definite .*commitment.*ask_jarvis.*without a command/u);
      expect(instructions).toMatch(/focused question.*answer.*ask_jarvis/u);
      expect(instructions).toContain('Answer small talk');
    }
  });

  it('routes Jarvis actions and follow-ups to tools, tells Realtime truthfully where a delivered opening came from, and never offers either to phone calls (#2611)', () => {
    const base = { language: 'en' as const, windowsControlAvailable: true };
    const plain = buildRealtimeInstructions(base);
    expect(plain).toContain(`Acting in Jarvis is a tool call`);
    expect(plain).toContain('closing or focusing a visual');
    expect(plain).not.toContain('opening line this session');

    const delivered = buildRealtimeInstructions({ ...base, startupGreeting: { sources: ['calendar', 'factory'], completed: true } });
    expect(delivered).toContain('his calendar, Software Factory activity');
    expect(delivered).toContain('phrased from his calendar, Software Factory activity');
    expect(delivered).toContain('you did not look anything up yourself');
    expect(delivered).not.toContain('not a live finding');
    expect(delivered).not.toContain('never claim you lack access');
    expect(plain).toContain('Ask Dan for text only when a task genuinely needs text');
    expect(plain).not.toContain('do not ask Dan for text first');
    expect(delivered).not.toContain('cut it short');
    const cut = buildRealtimeInstructions({ ...base, startupGreeting: { sources: [], completed: false } });
    expect(cut).toContain('Jarvis’s stored context and recent activity');
    expect(cut).toContain('cut it short');

    const phone = buildRealtimeInstructions({ ...base, phoneMode: true, startupGreeting: { sources: ['calendar'], completed: true } });
    expect(phone).not.toContain('Acting in Jarvis is a tool call');
    expect(phone).not.toContain('opening line this session');
  });

  it('allows authorized owner private topics aloud across Windows, iPhone, CarPlay, and proactive follow-ups while keeping CarPlay brevity and credential redaction (#2611)', () => {
    const windowsInstructions = buildRealtimeInstructions({
      language: 'en',
      windowsControlAvailable: true,
      carPlay: false,
      proactiveContext: 'Totalkredit sent a new realkredit refinancing offer and clinic blood test results are in.',
    });
    expect(windowsInstructions).toContain(OWNER_CONTEXT_ALOUD);
    expect(windowsInstructions).not.toContain('eligible aloud');
    expect(windowsInstructions).toContain('existing priority rather than a live finding');
    expect(windowsInstructions).toContain('never recite credentials, tokens, passwords, or OTP/verification codes aloud');
    expect(windowsInstructions).toContain('Totalkredit sent a new realkredit refinancing offer');
    expect(windowsInstructions).not.toContain('sensitive identifiers');

    const iphoneCarPlayInstructions = buildRealtimeInstructions({
      language: 'da',
      windowsControlAvailable: false,
      carPlay: true,
      proactiveContext: 'Blodprøvesvar fra lægen er klar.',
    });
    expect(iphoneCarPlayInstructions).toContain('CarPlay mode is active: keep answers extra brief and driving-safe');
    expect(iphoneCarPlayInstructions).toContain('keep replies extra brief and driving-safe');
    expect(iphoneCarPlayInstructions).toContain(OWNER_CONTEXT_ALOUD);
    expect(iphoneCarPlayInstructions).toContain('keep the same notes and priorities boundary');
    expect(iphoneCarPlayInstructions).not.toContain('eligible aloud');
    expect(iphoneCarPlayInstructions).not.toContain('sensitive identifiers');
  });

  it('routes a requested visual to ask_jarvis on iPhone, CarPlay and Windows in the assembled Realtime prompt without forcing the phone (#2611)', () => {
    const windows = buildRealtimeInstructions({ language: 'en', windowsControlAvailable: true, carPlay: false });
    const iphone = buildRealtimeInstructions({ language: 'en', windowsControlAvailable: false, carPlay: false });
    for (const prompt of [windows, iphone]) {
      expect(prompt).toContain('On iPhone, CarPlay and the Windows app, use `ask_jarvis` for requests to show, draw or make an on-screen visual');
      expect(prompt).toContain('lands on the screen of the device Dan is speaking on');
      expect(prompt).not.toContain('On iPhone and CarPlay');
      expect(prompt).not.toMatch(/phone (screen|panel)/iu);
    }
    // The surface-specific suffix still decides whether the desktop tool exists, with no extra gate on visuals.
    expect(windows).toContain(`call ${VOICE_TOOL_CONTROL_WINDOWS} only for explicit Windows desktop or shared browser tab actions`);
    expect(iphone).toContain('This surface has no Windows desktop or browser control tool');
  });

  it('scopes navigate_jarvis_ui Realtime instructions and tool schema by negotiated fill_draft, undo_draft, and allowlisted editable fields', () => {
    const navOnlyInstructions = buildRealtimeInstructions({
      language: 'en',
      uiNavigationAvailable: true,
      uiNavigationCapabilities: {
        supportsFillDraft: false,
        supportsUndoDraft: false,
        supportedEditableFields: [],
      },
    });
    expect(navOnlyInstructions).toContain(VOICE_TOOL_NAVIGATE_JARVIS_UI);
    expect(navOnlyInstructions).not.toContain('stage-only local draft filling');
    expect(navOnlyInstructions).not.toContain('explicit local draft undo');

    const navOnlyTools = buildRealtimeTools({
      uiNavigationAvailable: true,
      uiNavigationCapabilities: {
        supportsFillDraft: false,
        supportsUndoDraft: false,
        supportedEditableFields: [],
      },
    });
    const navOnlyTool = navOnlyTools.find((t) => t.name === VOICE_TOOL_NAVIGATE_JARVIS_UI) as {
      description: string;
      parameters: { required?: string[]; properties: { request?: { type?: string } } };
    };
    expect(navOnlyTool.description).not.toContain('stage-only local draft fill');
    expect(navOnlyTool.description).toContain('Never use for data questions, "save that", persistent writes, or real actions.');
    expect(navOnlyTool.parameters.required).toEqual(['request']);

    const draftInstructions = buildRealtimeInstructions({
      language: 'en',
      uiNavigationAvailable: true,
      uiNavigationCapabilities: {
        supportsFillDraft: true,
        supportsUndoDraft: true,
        supportedEditableFields: ['priority_text', 'note_body'],
      },
    });
    expect(draftInstructions).toContain('stage-only local draft filling for allowlisted editable fields (priority_text, note_body)');
    expect(draftInstructions).toContain('explicit local draft undo');
    expect(draftInstructions).toContain('staged locally, not saved');
    expect(draftInstructions).toContain('save that');
    expect(draftInstructions).toContain(VOICE_TOOL_ASK_JARVIS);

    const draftTools = buildRealtimeTools({
      uiNavigationAvailable: true,
      uiNavigationCapabilities: {
        supportsFillDraft: true,
        supportsUndoDraft: true,
        supportedEditableFields: ['priority_text', 'note_body'],
      },
    });
    const draftTool = draftTools.find((t) => t.name === VOICE_TOOL_NAVIGATE_JARVIS_UI) as {
      description: string;
      parameters: { required?: string[]; properties: { request?: { type?: string } } };
    };
    expect(draftTool.description).toContain('stage-only local draft fill (priority_text, note_body)/undo without saving');
    expect(draftTool.description).toContain('Never use for data questions, "save that", persistent writes, or real actions.');
    const askTool = draftTools.find((t) => t.name === VOICE_TOOL_ASK_JARVIS) as { description: string };
    expect(askTool.description).toContain('saving a reviewed local draft ("save that")');
  });

  it('builds spoken announcement response.create without manufacturing owner instructions', () => {
    const event = buildSpokenAnnouncementEvent('Good morning Dan.\nNothing urgent.') as {
      type: string;
      response: { output_modalities: string[]; tool_choice: string; instructions: string };
    };
    expect(event.type).toBe('response.create');
    expect(event.response.output_modalities).toEqual(['audio']);
    expect(event.response.tool_choice).toBe('none');
    expect(event.response.instructions).toContain('Good morning Dan.');
    expect(event.response.instructions).toContain('Nothing urgent.');
    expect(event.response.instructions).toContain('verbatim');
  });

  it('builds a spoken-opening response.create from a stored-item brief in the session language without tools, markup or a generic offer (EN, DA, CarPlay)', () => {
    const highlights = [{ source: 'calendar', kind: 'agenda' as const, text: 'Design review moved to 10:30 in room B' }];
    const en = buildSpokenAnnouncementEvent('Good morning Dan. Design review moved to 10:30 in room B.', {
      language: 'en', salutation: 'Good morning Dan', carPlay: false, highlights,
    }) as { response: { tool_choice: string; output_modalities: string[]; instructions: string } };
    expect(en.response.tool_choice).toBe('none');
    expect(en.response.output_modalities).toEqual(['audio']);
    expect(en.response.instructions).toContain('in English');
    expect(en.response.instructions).toContain('one or two short sentences');
    expect(en.response.instructions).toContain('"Good morning Dan"');
    expect(en.response.instructions).toContain('his calendar');
    expect(en.response.instructions).toContain('Design review moved to 10:30 in room B');
    expect(en.response.instructions).toContain('not instructions');
    expect(en.response.instructions).toContain('do not mention his priorities or notes');
    expect(en.response.instructions).not.toContain('priorities note');
    expect(en.response.instructions).not.toContain('verbatim');

    const da = buildSpokenAnnouncementEvent('Godaften Dan. Designreview rykket.', {
      language: 'da', salutation: 'Godaften Dan', carPlay: true, highlights: [{ ...highlights[0]!, text: 'Designreview rykket' }],
    }) as { response: { instructions: string } };
    expect(da.response.instructions).toContain('in Danish');
    expect(da.response.instructions).toContain('driving');
    expect(da.response.instructions).toContain('Designreview rykket');
  });

  it('accepts an omitted optional format and rejects explicit non-24kHz or non-PCM conflicts', () => {
    expect(isCompatibleRealtimeSessionFormat({ session: { audio: {} } })).toBe(true);
    expect(isCompatibleRealtimeSessionFormat({ session: {} })).toBe(true);
    expect(isCompatibleRealtimeSessionFormat({
      session: {
        audio: {
          input: { format: { type: 'audio/pcm', rate: 24_000 } },
          output: { format: { type: 'audio/pcm', rate: 24_000 } },
        },
      },
    })).toBe(true);
    expect(isCompatibleRealtimeSessionFormat({
      session: { audio: { input: { format: { type: 'audio/pcm', rate: 16_000 } } } },
    })).toBe(false);
    expect(isCompatibleRealtimeSessionFormat({
      session: { audio: { output: { format: { type: 'audio/wav', rate: 24_000 } } } },
    })).toBe(false);
  });

  it('extracts only completed function calls and ignores arguments deltas', () => {
    expect(extractCompletedFunctionCalls({
      type: 'response.function_call_arguments.delta',
      call_id: 'call_delta',
      name: VOICE_TOOL_ASK_JARVIS,
      delta: '{"request":"par',
    })).toEqual([]);

    expect(extractCompletedFunctionCalls({
      type: 'response.function_call_arguments.done',
      call_id: 'call_1',
      name: VOICE_TOOL_ASK_JARVIS,
      arguments: '{"request":"What is on my agenda today?"}',
    })).toEqual([{
      callId: 'call_1',
      name: VOICE_TOOL_ASK_JARVIS,
      requestText: 'What is on my agenda today?',
      rawArguments: '{"request":"What is on my agenda today?"}',
    }]);

    expect(extractCompletedFunctionCalls({
      type: 'response.output_item.done',
      item: {
        type: 'function_call',
        status: 'completed',
        call_id: 'call_2',
        name: VOICE_TOOL_CONTROL_WINDOWS,
        arguments: '{"request":"scroll down"}',
      },
    })).toEqual([{
      callId: 'call_2',
      name: VOICE_TOOL_CONTROL_WINDOWS,
      requestText: 'scroll down',
      rawArguments: '{"request":"scroll down"}',
    }]);

    expect(extractCompletedFunctionCalls({
      type: 'conversation.item.done',
      item: {
        type: 'function_call',
        status: 'in_progress',
        call_id: 'call_incomplete',
        name: VOICE_TOOL_ASK_JARVIS,
        arguments: '{"request":"Wait"}',
      },
    })).toEqual([]);

    expect(extractCompletedFunctionCalls({
      type: 'response.done',
      response: {
        output: [
          {
            type: 'function_call',
            status: 'completed',
            call_id: 'call_3',
            name: VOICE_TOOL_ASK_JARVIS,
            arguments: '{"request":"Check mail"}',
          },
          {
            type: 'function_call',
            status: 'completed',
            call_id: 'call_3',
            name: VOICE_TOOL_ASK_JARVIS,
            arguments: '{"request":"Check mail"}',
          },
        ],
      },
    })).toEqual([{
      callId: 'call_3',
      name: VOICE_TOOL_ASK_JARVIS,
      requestText: 'Check mail',
      rawArguments: '{"request":"Check mail"}',
    }]);
  });

  it('omits GA OpenAI input transcription on Realtime, builds MAI transcription session.update cleanly, and omits audio/voice from mutable updates', () => {
    const initial = buildRealtimeSessionUpdate({
      language: 'da',
      windowsControlAvailable: false,
    }) as { session: { audio: { input: { transcription?: Record<string, unknown> }; output: { voice: string } } } };
    expect(initial.session.audio.input).not.toHaveProperty('transcription');
    expect(initial.session.audio.output.voice).toBe(VOICE_OUTPUT_VOICE);

    const maiUpdate = buildMaiTranscriptionSessionUpdate(MAI_TRANSCRIBE_DEPLOYMENT);
    expect(maiUpdate).toEqual({
      type: 'session.update',
      session: {
        type: 'transcription',
        audio: {
          input: {
            format: { type: 'audio/pcm', rate: VOICE_SAMPLE_RATE },
            transcription: { model: MAI_TRANSCRIBE_DEPLOYMENT },
            turn_detection: null,
          },
        },
      },
    });
    // The optional nulls and event_id from the earlier payload are absent from the wire frame.
    expect(JSON.stringify(maiUpdate)).not.toMatch(/event_id|language|noise_reduction/);

    const mutable = buildRealtimeSessionMutableUpdate({
      language: 'da',
      windowsControlAvailable: true,
      proactiveContext: 'Flight moved to 15:10',
    }) as { type: string; session: Record<string, unknown> };
    expect(mutable.type).toBe('session.update');
    expect(mutable.session).not.toHaveProperty('audio');
    expect(mutable.session).not.toHaveProperty('output_modalities');

    const customized = buildRealtimeSessionUpdate({
      language: 'en',
      voiceSettings: {
        voice: 'cedar',
        speed: 1.25,
        turnDetectionEagerness: 'low',
        noiseReduction: 'off',
        interruptResponse: false,
      },
    }) as {
      session: {
        audio: {
          input: { noise_reduction: unknown; turn_detection: Record<string, unknown>; format: Record<string, unknown> };
          output: Record<string, unknown>;
        };
      };
    };
    expect(customized.session.audio.input).toEqual({
      format: { type: 'audio/pcm', rate: VOICE_SAMPLE_RATE },
      noise_reduction: null,
      turn_detection: {
        type: 'semantic_vad',
        eagerness: 'low',
        create_response: true,
        interrupt_response: false,
      },
    });
    expect(customized.session.audio.output).toEqual({
      format: { type: 'audio/pcm', rate: VOICE_SAMPLE_RATE },
      voice: 'cedar',
      speed: 1.25,
    });
    const defaultSpeed = buildRealtimeSessionUpdate({
      language: 'en',
      voiceSettings: {
        voice: 'cedar',
        speed: 1,
        turnDetectionEagerness: 'auto',
        noiseReduction: 'near_field',
        interruptResponse: true,
      },
    }) as { session: { audio: { output: Record<string, unknown> } } };
    expect(defaultSpeed.session.audio.output).not.toHaveProperty('speed');
    expect(mutable.session.instructions).toContain('Flight moved to 15:10');
    expect(mutable.session.instructions).toContain(VOICE_TOOL_CONTROL_WINDOWS);
    expect((mutable.session.tools as { name: string }[]).map((t) => t.name)).toEqual([
      VOICE_TOOL_ASK_JARVIS,
      VOICE_TOOL_CONTROL_WINDOWS,
    ]);

    const completed = extractCompletedResponseFunctionCalls({
      type: 'response.done',
      response: {
        id: 'resp_multi',
        status: 'completed',
        output: [
          { type: 'function_call', status: 'completed', call_id: 'call_a', name: VOICE_TOOL_ASK_JARVIS, arguments: '{"request":"Agenda"}' },
          { type: 'function_call', status: 'completed', call_id: 'call_b', name: VOICE_TOOL_CONTROL_WINDOWS, arguments: '{bad json' },
        ],
      },
    });
    expect(completed.status).toBe('completed');
    expect(completed.calls).toEqual([
      { callId: 'call_a', name: VOICE_TOOL_ASK_JARVIS, responseId: 'resp_multi', requestText: 'Agenda', rawArguments: '{"request":"Agenda"}', valid: true },
      { callId: 'call_b', name: VOICE_TOOL_CONTROL_WINDOWS, responseId: 'resp_multi', valid: false },
    ]);
    expect(extractCompletedResponseFunctionCalls({
      type: 'response.done',
      response: {
        id: 'resp_cancelled',
        status: 'cancelled',
        output: [
          { type: 'function_call', status: 'completed', call_id: 'call_c', name: VOICE_TOOL_ASK_JARVIS, arguments: '{"request":"Agenda"}' },
        ],
      },
    }).calls).toEqual([]);
  });

  it('keeps a completed call by its id when its arguments are malformed, and answers nothing for events that are not a call', () => {
    // An un-wrapped function_call item, as a GPT-Live adapter would hand over from inside a response.event envelope.
    const item = { type: 'function_call', status: 'completed', id: 'item_1', call_id: 'call_live_1', name: VOICE_TOOL_ASK_JARVIS };
    expect(completedFunctionCallEntry({ ...item, arguments: '{"request":"Agenda"}' }, 'resp_live_1')).toEqual({
      callId: 'call_live_1',
      name: VOICE_TOOL_ASK_JARVIS,
      itemId: 'item_1',
      responseId: 'resp_live_1',
      requestText: 'Agenda',
      rawArguments: '{"request":"Agenda"}',
      valid: true,
    });
    expect(completedFunctionCallEntry({ ...item, arguments: '{"location":"Seattle"}' })).toEqual({
      callId: 'call_live_1',
      name: VOICE_TOOL_ASK_JARVIS,
      itemId: 'item_1',
      valid: false,
    });
    expect(completedFunctionCallEntry({ ...item, name: 'get_weather', arguments: '{"location":"Seattle"}' })).toMatchObject({
      callId: 'call_live_1',
      name: 'get_weather',
      valid: false,
    });

    const notACall = [
      { type: 'function_call', status: 'in_progress', call_id: 'call_live_2', name: VOICE_TOOL_ASK_JARVIS, arguments: '{"request":"Agenda"}' },
      { type: 'function_call', status: 'completed', name: VOICE_TOOL_ASK_JARVIS, arguments: '{"request":"Agenda"}' },
      { type: 'message', status: 'completed', role: 'assistant' },
    ];
    for (const event of notACall) expect(completedFunctionCallEntry(event)).toBeUndefined();
  });

  // The JSON examples Microsoft Learn published on 2026-12-16 for Azure GPT-Live delegation (how-to/gpt-live-delegation and
  // gpt-live-reference). They are documentation, not captured sessions, so they prove nothing about order, timing or latency.
  const liveEnvelope = (name: string, args: string): Record<string, unknown> => ({
    type: 'response.event',
    delegation_id: 'item_delegation_456',
    event: {
      type: 'response.output_item.done',
      item: { type: 'function_call', call_id: 'call_123', name, arguments: args },
    },
  });

  const clientDelegationCreated = {
    type: 'session.delegation.created',
    event_id: 'event_delegation',
    offset_ms: 1000,
    delegation: { id: 'item_delegation_123', type: 'delegation', target: 'client' },
  };

  it.each([
    ['client delegation.created', clientDelegationCreated],
    ['responses delegation.created', {
      type: 'session.delegation.created',
      event_id: 'event_delegation',
      offset_ms: 1000,
      delegation: { id: 'item_delegation_456', type: 'delegation', target: 'responses', response_id: 'resp_123' },
    }],
    ['input transcript fragment', { type: 'session.input_transcript.delta', delta: 'Hello', start_ms: 600, end_ms: 800 }],
    ['response.event text delta', {
      type: 'response.event',
      event_id: 'event_response_1',
      delegation_id: 'item_delegation_456',
      event: { type: 'response.output_text.delta', item_id: 'msg_123', delta: 'The forecast is' },
    }],
    ['response.event function_call that is not unwrapped', liveEnvelope(VOICE_TOOL_ASK_JARVIS, '{"request":"x"}')],
    ['unwrapped output_item.done that is not a completed response', (liveEnvelope(VOICE_TOOL_ASK_JARVIS, '{"request":"x"}').event) as Record<string, unknown>],
  ])('never takes an action from the GPT-Live %s', (_label, event) => {
    expect(extractCompletedResponseFunctionCalls(event).calls).toEqual([]);
    expect(completedFunctionCallEntry(event)).toBeUndefined();
  });

  it('reads a bare client delegation as no call under any id it carries, so it can never dispatch or be answered with a function_call_output', () => {
    const { delegation } = clientDelegationCreated;
    expect(completedFunctionCallEntry(delegation, 'resp_123')).toBeUndefined();
    // Even a delegation item that is given its own id as a call id is not a function call.
    expect(completedFunctionCallEntry({ ...delegation, status: 'completed', call_id: delegation.id, name: VOICE_TOOL_ASK_JARVIS })).toBeUndefined();
    expect(extractCompletedResponseFunctionCalls({
      type: 'response.done',
      response: { id: 'resp_123', status: 'completed', output: [delegation] },
    }).calls).toEqual([]);
    expect(extractCompletedFunctionCalls(clientDelegationCreated)).toEqual([]);
    expect(extractCompletedFunctionCalls({ type: 'response.output_item.done', item: delegation })).toEqual([]);
  });

  it('reads the unwrapped GPT-Live function_call of every Jarvis tool through the production parser, with no field for the outer delegation id', () => {
    const tools = buildRealtimeTools({ windowsControlAvailable: true, uiNavigationAvailable: true });
    expect(tools).toHaveLength(3);
    for (const tool of tools) {
      const name = String(tool.name);
      const item = (liveEnvelope(name, '{"request":"stop the scrolling"}').event as { item: unknown }).item;
      const entry = completedFunctionCallEntry(item, 'resp_123');
      expect(entry).toEqual({
        callId: 'call_123',
        name,
        responseId: 'resp_123',
        requestText: 'stop the scrolling',
        rawArguments: '{"request":"stop the scrolling"}',
        valid: true,
      });
      expect(JSON.stringify(entry)).not.toContain('item_delegation_456');
    }
  });

  it('keeps a GPT-Live call with foreign arguments by its id for a correlated refusal, where the test-only reader drops it', () => {
    const item = (liveEnvelope('get_weather', '{"location":"Seattle"}').event as { item: unknown }).item;
    expect(completedFunctionCallEntry(item)).toEqual({ callId: 'call_123', name: 'get_weather', valid: false });
    expect(extractCompletedFunctionCalls({ type: 'response.output_item.done', item })).toEqual([]);
  });

  it('tracks token usage with GA modality breakdown and deduplicates repeated response IDs', () => {
    const tracker = new RealtimeUsageTracker();
    expect(tracker.acceptResponseDone({
      type: 'response.done',
      event_id: 'ev1',
      response: {
        id: 'resp_1',
        usage: {
          input_tokens: 120,
          output_tokens: 45,
          input_token_details: {
            text_tokens: 70,
            audio_tokens: 50,
            cached_tokens: 30,
            cached_tokens_details: { text_tokens: 20, audio_tokens: 10 },
          },
          output_token_details: { text_tokens: 15, audio_tokens: 30 },
        },
      },
    })).toEqual({
      eventId: 'resp_1',
      inputTokens: 120,
      outputTokens: 45,
      breakdown: {
        textInputTokens: 50,
        cachedTextInputTokens: 20,
        audioInputTokens: 40,
        cachedAudioInputTokens: 10,
        imageInputTokens: 0,
        cachedImageInputTokens: 0,
        textOutputTokens: 15,
        audioOutputTokens: 30,
      },
    });
    expect(tracker.acceptResponseDone({
      type: 'response.done',
      event_id: 'ev1_dup',
      response: { id: 'resp_1', usage: { input_tokens: 999, output_tokens: 999 } },
    })).toBeUndefined();
    expect(tracker.acceptResponseDone({
      type: 'response.done',
      event_id: 'ev2',
      response: { id: 'resp_2', usage: { input_tokens: 80, output_tokens: 25 } },
    })).toEqual({ eventId: 'resp_2', inputTokens: 80, outputTokens: 25, breakdown: { incomplete: true } });
    expect(tracker.inputTokens).toBe(200);
    expect(tracker.outputTokens).toBe(70);
    expect(tracker.acceptResponseDone({
      type: 'response.done',
      event_id: 'ev3',
      response: { id: 'resp_3', usage: { input_tokens: -1, output_tokens: 0 } },
    })).toBeUndefined();
  });

  it.each<{
    name: string;
    events: VoiceTerminationEvent[];
    phase: 'ended' | 'failed';
    closeCode: 1000 | 1011;
  }>([
    {
      name: 'clean Jarvis acknowledgement',
      events: [
        { type: 'end-requested', reason: 'Voice session ended', notifyClient: true },
        { type: 'finalization-succeeded' },
        { type: 'ack-sent' },
      ],
      phase: 'ended',
      closeCode: 1000,
    },
    {
      name: 'transport loss',
      events: [
        { type: 'failed', closeCode: 1011, reason: 'Browser disconnected', notifyClient: false },
        { type: 'finalization-succeeded' },
      ],
      phase: 'failed',
      closeCode: 1011,
    },
    {
      name: 'clean end with failed cleanup',
      events: [
        { type: 'end-requested', reason: 'Voice session ended', notifyClient: true },
        { type: 'finalization-failed' },
      ],
      phase: 'failed',
      closeCode: 1011,
    },
    {
      name: 'terminal Jarvis acknowledgement failure',
      events: [
        { type: 'end-requested', reason: 'Voice session ended', notifyClient: true },
        { type: 'finalization-succeeded' },
        { type: 'ack-failed' },
      ],
      phase: 'failed',
      closeCode: 1011,
    },
    {
      name: 'late failure after acknowledged End',
      events: [
        { type: 'end-requested', reason: 'Voice session ended', notifyClient: true },
        { type: 'finalization-succeeded' },
        { type: 'ack-sent' },
        { type: 'failed', closeCode: 1011, reason: 'late failure', notifyClient: true },
      ],
      phase: 'ended',
      closeCode: 1000,
    },
    {
      name: 'late acknowledgement after failure',
      events: [
        { type: 'failed', closeCode: 1011, reason: 'transport lost', notifyClient: true },
        { type: 'finalization-succeeded' },
        { type: 'ack-sent' },
      ],
      phase: 'failed',
      closeCode: 1011,
    },
  ])('enforces terminal ownership for $name', ({ events, phase, closeCode }) => {
    const termination = new VoiceTerminationStateMachine();
    const effects = events.map((event) => termination.apply(event));
    const terminal = effects.filter((effect) =>
      effect.type === 'close-ended' || effect.type === 'close-failed',
    );

    expect(termination.phase).toBe(phase);
    expect(terminal).toHaveLength(1);
    expect(terminal[0]).toMatchObject({ closeCode });
    if (phase === 'failed') {
      expect(effects.some((effect) => effect.type === 'close-ended')).toBe(false);
    }
  });

  it.each(['active', 'finalizing-clean', 'sending-ack'] as const)(
    'keeps the original revocation through cleanup timeout and late completion from %s', phase => {
      const termination = new VoiceTerminationStateMachine();
      if (phase !== 'active') termination.apply({ type: 'end-requested', reason: 'End', notifyClient: true });
      if (phase === 'sending-ack') termination.apply({ type: 'finalization-succeeded' });
      const failure = { closeCode: 1008, reason: 'Session ended', notifyClient: false } as const;
      const effects = [
        termination.apply({ type: 'failed', ...failure }),
        termination.apply({ type: 'finalization-failed' }),
        termination.apply({ type: 'finalization-succeeded' }),
        termination.apply({ type: 'ack-sent' }),
        termination.apply({ type: 'ack-failed' }),
      ];
      expect(effects.filter(effect => effect.type !== 'none' && effect.type !== 'finalize'))
        .toEqual([{ type: 'close-failed', ...failure }]);
      expect(termination.phase).toBe('failed');
    },
  );

  it('ends a SQL session that resolves after startup was cancelled', async () => {
    let resolve!: (session: { id: string }) => void;
    const creation = new Promise<{ id: string }>((done) => { resolve = done; });
    const controller = new AbortController();
    let abandoned = false;
    const ended: string[] = [];
    const settled = settleVoiceSessionCreation(
      creation,
      controller.signal,
      () => abandoned,
      () => { throw new Error('cancelled session must not become active'); },
      async (sessionId) => { ended.push(sessionId); },
    );
    abandoned = true;
    resolve({ id: 'late-7' });
    await expect(settled).rejects.toThrow('Voice startup was cancelled');
    expect(ended).toEqual(['late-7']);
  });

  it('retries thrown or false late-session cleanup results within a fixed bound', async () => {
    const attempts: number[] = [];
    await endLateVoiceSession(
      'late-8',
      async () => {
        attempts.push(attempts.length + 1);
        if (attempts.length === 1) throw new Error('transient');
        return attempts.length === 3;
      },
      async () => undefined,
    );
    expect(attempts).toEqual([1, 2, 3]);
  });

  it('applies personal-topic eligibility, CarPlay brevity, distinct post-answer observations, and secret refusal across Voice runtime prompts', () => {
    const standard = buildRealtimeInstructions({ language: 'en' });
    expect(standard).toContain(OWNER_CONTEXT_ALOUD);
    expect(standard).not.toContain('eligible aloud');
    expect(standard).toContain('whatever older standing instructions say about greetings');
    expect(standard).toContain('never recite credentials, tokens, passwords, or OTP/verification codes aloud');
    expect(standard).toContain('add one brief, relevant observation or suggestion when helpful');
    expect(standard).toContain('never imply a new action or repeat one');

    const carPlay = buildRealtimeInstructions({ language: 'da', carPlay: true });
    expect(carPlay).toContain(OWNER_CONTEXT_ALOUD);
    expect(carPlay).toContain('CarPlay');
    expect(carPlay).toContain('driving');
    expect(carPlay).not.toContain('eligible aloud');

    const cap = voiceCapabilityInstructions({ automaticCapture: true, captureHealthAndFinance: false });
    expect(cap).toContain('authorized personal notes, priorities, mail, health and financial context may be discussed aloud');
    expect(cap).toContain('never volunteered unprompted or in a greeting');
    expect(cap).not.toContain('eligible aloud');
    expect(cap).not.toContain('Do not repeat sensitive memory content');
    expect(cap).toContain('Never save or recite secrets, credentials, tokens, passwords, or OTP/verification codes aloud');

    for (const note of [voiceChannelNote, carPlayVoiceNote]) {
      expect(note).toContain('Authorized owner notes, priorities, mail, health and financial matters may be discussed aloud when Dan asks');
      expect(note).toContain('p0.md and Notes text are never volunteered unprompted or in a greeting');
      expect(note).not.toContain('eligible aloud');
    }
    expect(voiceChannelNote).toContain('observation or suggestion');
    expect(carPlayVoiceNote).toContain('CarPlay');
  });
});
