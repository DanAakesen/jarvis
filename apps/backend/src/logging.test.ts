import { readdirSync, readFileSync } from 'node:fs';
import { Writable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { ownerSessionAuditReasons } from './auth/session/audit.js';
import { browserVerificationFailureReasons } from './core/browser-agent.js';
import { foundryJsonCompletionFailureReasons } from './core/approval-interpreter-foundry.js';
import {
  createLogger, createTelemetry, errorClassName, isRegisteredLogEvent, safeErrorFields, safeHistoricalLogFields,
} from './logging.js';

const sdk = vi.hoisted(() => ({
  config: { enableUseDiskRetryCaching: true }, initialize: vi.fn(),
  trackTrace: vi.fn(), flush: vi.fn(async () => {}), shutdown: vi.fn(async () => {}),
}));
const construct = vi.hoisted(() => vi.fn());
vi.mock('applicationinsights', () => ({
  TelemetryClient: class { constructor(...args: unknown[]) { construct(...args); return sdk; } },
}));

describe('structured log export', () => {
  it('exports only fixed Mail list stages, reasons and bounded counters to stdout, telemetry and historical logs', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({logLevel:'info'},sink,output);
    const expected = {stage:'thread',reason:'rate-limit',rows:30,hydrated:4,vanished:1,reused:0,profileMs:100,listMs:100,durationMs:300,calls:35,units:1211,budget:true};
    const privateFields = {accountId:'private',query:'private',headers:'private',subject:'private',err:'private',threadId:'private'};
    logger.info({...privateFields,...expected},'mail.list');
    logger.info({...privateFields,stage:'private',reason:['quota','private'],rows:201,profileMs:-1,hydrated:0.5,listMs:600001},'mail.list');
    expect(safeHistoricalLogFields({...expected,...privateFields,msg:'mail.list'})).toEqual(expected);
    expect(JSON.parse(records[0]!)).toEqual({...expected,msg:'mail.list',service:'jarvis-backend',time:expect.any(Number),level:30});
    expect(JSON.parse(records[1]!)).toEqual({msg:'mail.list',service:'jarvis-backend',time:expect.any(Number),level:30});
    expect(sink.trackTrace.mock.calls[0]![0].properties).toEqual({service:'jarvis-backend',...expected});
    expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('private');
  });
  it('exports only the failed format and reason of a refused draft', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({logLevel:'info'},sink,output);
    const expected = {gap:'alternative',parts:['html:too_large','text:unsupported_encoding']};
    const privateFields = {draftId:'private',accountId:'private',subject:'private',to:'private',err:'private'};
    logger.warn({...privateFields,...expected},'mail.draft_unreadable');
    logger.warn({gap:'private',parts:['text:private','private:incomplete','friend@example.org',{text:'private'}]},'mail.draft_unreadable');
    logger.warn({parts:'private'},'mail.draft_unreadable');
    expect(JSON.parse(records[0]!)).toEqual({...expected,msg:'mail.draft_unreadable',service:'jarvis-backend',time:expect.any(Number),level:40});
    expect(JSON.parse(records[1]!)).toEqual({parts:[],msg:'mail.draft_unreadable',service:'jarvis-backend',time:expect.any(Number),level:40});
    expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toMatch(/private|example\.org/u);
    expect(sink.trackTrace.mock.calls[0]![0].properties).toEqual({service:'jarvis-backend',...expected});
  });
  it.each(['mail.detail','mail.presentation'])('exports only the closed source, reason and bounded counters of a %s read', msg => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const logger = createLogger({logLevel:'info'},{ ...sdk, trackTrace: vi.fn() },output);
    const expected = {reason:'throttled',source:'shared',durationMs:120,calls:3,units:122,budget:false};
    logger.info({...expected,accountId:'private',threadId:'private',messageId:'private',subject:'private',rows:7},msg);
    logger.info({reason:'private',source:'private',units:1e6,calls:-1,budget:'yes',durationMs:600001},msg);
    expect(JSON.parse(records[0]!)).toEqual({...expected,msg,service:'jarvis-backend',time:expect.any(Number),level:30});
    expect(JSON.parse(records[1]!)).toEqual({msg,service:'jarvis-backend',time:expect.any(Number),level:30});
  });
  it('exports only allowlisted Watch transcription stages and timings', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    logger.info({ stage: 'completed', durationMs: 42, status: 'failure', reason: 'provider_cancelled',
      audio: 'private', token: 'private', text: 'private' }, 'watch_transcription.stage');
    logger.info({ stage: 'private', durationMs: -1, status: 'private', reason: 'private' }, 'watch_transcription.stage');
    logger.info({ stage: 'deadline_exceeded', lastStage: 'recognizer_started', audioBytes: 96_000, audioMs: 2_000,
      errorCode: 4, durationMs: 20_000, transcript: 'private' }, 'watch_transcription.stage');
    logger.info({ stage: 'audio_received', lastStage: 'private', audioBytes: -1, audioMs: 1.5 }, 'watch_transcription.stage');
    logger.info({ stage: 'recognizer_start_timeout', lastStage: 'service_connected', durationMs: 6_000 }, 'watch_transcription.stage');
    expect(JSON.parse(records[2]!)).toMatchObject({ stage: 'deadline_exceeded', lastStage: 'recognizer_started',
      audioBytes: 96_000, audioMs: 2_000, errorCode: 4, durationMs: 20_000 });
    expect(JSON.parse(records[4]!)).toMatchObject({ stage: 'recognizer_start_timeout', lastStage: 'service_connected' });
    expect(JSON.parse(records[3]!)).not.toHaveProperty('audioBytes');
    expect(JSON.parse(records[3]!)).not.toHaveProperty('lastStage');
    expect(JSON.parse(records[0]!)).toMatchObject({ msg: 'watch_transcription.stage', stage: 'completed',
      durationMs: 42, status: 'failure', reason: 'provider_cancelled' });
    expect(JSON.parse(records[1]!)).toEqual({
      level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'watch_transcription.stage',
    });
    expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('private');
  });

  it('exports bounded voice startup diagnostics to stdout and telemetry without payload content', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    logger.info({
      language: 'en', closedBy: 'relay', closeCode: 4010, durationMs: 15_000,
      toolCount: 2, totalBytes: 4096,
      stages: [{ stage: 'proactive_context_loaded', elapsedMs: 5, instructions: 'private' },
        { stage: 'upstream_open', elapsedMs: 10, instructions: 'private' },
        { stage: 'private', elapsedMs: 20 }, { stage: 'session_updated', elapsedMs: -1 }],
      events: ['session.created', 'private', 'session.created', 'error'],
      largestTools: [{ name: 'list_projects', bytes: 300, parameters: 'private' },
        { name: 'private tool content', bytes: 20 }, { name: 'invalid', bytes: Infinity }],
      transcript: 'private', instructions: 'private', arguments: 'private', payload: 'private',
    }, 'voice.session_summary');
    const expected = {
      language: 'en', closedBy: 'relay', closeCode: 4010, durationMs: 15_000,
      toolCount: 2, totalBytes: 4096,
      stages: [{ stage: 'proactive_context_loaded', elapsedMs: 5 }, { stage: 'upstream_open', elapsedMs: 10 }],
      events: ['session.created', 'error'], largestTools: [{ name: 'list_projects', bytes: 300 }],
    };
    expect(JSON.parse(records[0]!)).toMatchObject({ msg: 'voice.session_summary', ...expected });
    expect(sink.trackTrace).toHaveBeenCalledWith(expect.objectContaining({
      message: 'voice.session_summary', properties: { service: 'jarvis-backend', ...expected },
    }));
    logger.warn({
      language: 'da', stage: 'proactive_context', lastStage: 'proactive_context_loaded',
      elapsedMs: 1_600, timeoutMs: 1_500, reason: 'private',
    }, 'voice.stage_timeout');
    expect(JSON.parse(records[1]!)).toMatchObject({
      msg: 'voice.stage_timeout', language: 'da', stage: 'proactive_context',
      lastStage: 'proactive_context_loaded', elapsedMs: 1_600, timeoutMs: 1_500,
    });
    logger.info({ stage: 'private', elapsedMs: NaN, language: 'private', closedBy: 'private' }, 'voice.session_stage');
    expect(JSON.parse(records[2]!)).toEqual({
      level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'voice.session_stage',
    });
    expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('private');
  });

  it('registers settings refresh failures without exporting settings or provider payloads', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    const privateFields = {
      identity: 'Synthetic private identity.',
      settings: { description: 'Synthetic private settings.' },
      providerResponse: 'Synthetic provider response.',
      err: new Error('Synthetic provider error.'),
    };
    logger.warn({ ...privateFields, kind: 'transport', statusCode: 503 }, 'voice.settings_refresh_failed');
    logger.warn(privateFields, 'voice.identity_settings_unavailable');

    expect(records.map((record) => JSON.parse(record))).toEqual([
      {
        level: 40, time: expect.any(Number), service: 'jarvis-backend', kind: 'transport', statusCode: 503,
        msg: 'voice.settings_refresh_failed',
      },
      { level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: 'voice.identity_settings_unavailable' },
    ]);
    expect(sink.trackTrace.mock.calls.map(([trace]) => trace)).toEqual([
      {
        message: 'voice.settings_refresh_failed', severity: 'Warning',
        properties: { service: 'jarvis-backend', kind: 'transport', statusCode: 503 },
      },
      {
        message: 'voice.identity_settings_unavailable', severity: 'Warning',
        properties: { service: 'jarvis-backend' },
      },
    ]);
    expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('Synthetic');
  });

  it('exports only rung names, outcomes, counts, sizes and timings for the voice tool budget', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const logger = createLogger({ logLevel: 'info' }, undefined, output);
    logger.warn({
      language: 'en', rung: 'R5', toolCount: 100, toolBytes: 90_000, instructionsBytes: 9_000, frameBytes: 99_500,
      outcome: 'timeout', elapsedMs: 6_000, instructions: 'private', tools: [{ name: 'private' }],
    }, 'voice.tool_budget_attempt');
    logger.info({ language: 'en', rung: 'private', remembered: true, attempts: 2, arguments: 'private' }, 'voice.tool_budget_selected');
    logger.warn({ language: 'en', attempts: 5, payload: 'private' }, 'voice.tool_budget_exhausted');
    logger.info({ language: 'en', closedBy: 'relay', closeCode: 4010, toolBudgetRung: null, toolBudgetAttempts: 5 }, 'voice.session_summary');
    expect(records.map((record) => JSON.parse(record))).toEqual([
      expect.objectContaining({
        msg: 'voice.tool_budget_attempt', language: 'en', rung: 'R5', toolCount: 100, toolBytes: 90_000,
        instructionsBytes: 9_000, frameBytes: 99_500, outcome: 'timeout', elapsedMs: 6_000,
      }),
      expect.objectContaining({ msg: 'voice.tool_budget_selected', language: 'en', remembered: true, attempts: 2 }),
      expect.objectContaining({ msg: 'voice.tool_budget_exhausted', language: 'en', attempts: 5 }),
      expect.objectContaining({ msg: 'voice.session_summary', toolBudgetRung: null, toolBudgetAttempts: 5 }),
    ]);
    expect(JSON.parse(records[1]!)).not.toHaveProperty('rung');
    expect(records.join('')).not.toContain('private');
  });

  it('exports voice request tracing as ids and lengths and never the transcript', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const logger = createLogger({ logLevel: 'info' }, undefined, output);
    const text = { transcript: 'private words', text: 'private words', delta: 'private' };
    logger.info({
      ...text, delegationId: 'delegate_1', groupId: 'input_abc', offsetMs: 900, textLength: 31,
      reusedGroup: true, outcome: 'attached', language: 'en',
    }, 'voice.delegation_received');
    logger.info({
      ...text, groupId: 'input_abc', delegationId: 'delegate_1', textLength: 31, quietMs: 640,
      reason: 'delegated', language: 'en',
    }, 'voice.owner_group_persisted');
    logger.info({ ...text, delegationId: 'delegate_1', groupId: 'input_abc', waitedMs: 3_001 }, 'voice.did_not_catch');
    logger.info({ ...text, delegationId: 'delegate 1', groupId: 'input_abc', textLength: 31 }, 'voice.pi_turn_started');
    const [received, persisted, missed, started] = records.map((record) => JSON.parse(record));
    expect(received).toMatchObject({
      msg: 'voice.delegation_received', delegationId: 'delegate_1', groupId: 'input_abc', offsetMs: 900,
      textLength: 31, reusedGroup: true, outcome: 'attached', language: 'en',
    });
    expect(persisted).toMatchObject({ msg: 'voice.owner_group_persisted', reason: 'delegated', quietMs: 640 });
    expect(missed).toMatchObject({ msg: 'voice.did_not_catch', waitedMs: 3_001 });
    expect(started).toMatchObject({ msg: 'voice.pi_turn_started', textLength: 31 });
    expect(started).not.toHaveProperty('delegationId');
    expect(records.join('')).not.toContain('private');
  });

  it('exports the activity trail and the upstream error code and never the words or message', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const logger = createLogger({ logLevel: 'info' }, undefined, output);
    const text = { transcript: 'private words', text: 'private words', delta: 'private', message: 'private words' };
    logger.info({
      ...text, state: 'speaking', reason: 'output_audio', sinceLastMs: 1_250, outputActive: true, piBusy: false,
      delegationPending: false, language: 'en',
    }, 'voice.activity_published');
    logger.info({ ...text, state: 'listening', reason: 'delegation_settled' }, 'voice.activity_published');
    logger.info({ ...text, state: 'private', reason: 'private', sinceLastMs: -1 }, 'voice.activity_published');
    logger.warn({
      ...text, failure: 'provider_error', errorType: 'server_error', errorCode: 'rate_limit_exceeded',
      param: 'session.audio[0]', upstreamMessage: 'private words', language: 'en',
    }, 'voice.upstream_event_error');
    logger.warn({ errorType: 'private words', errorCode: 'private words', param: 'private words' },
      'voice.upstream_event_error');
    const [published, settled, rejected, error, rejectedError] = records.map((record) => JSON.parse(record));
    expect(published).toMatchObject({
      msg: 'voice.activity_published', state: 'speaking', reason: 'output_audio', sinceLastMs: 1_250,
      outputActive: true, piBusy: false, delegationPending: false, language: 'en',
    });
    expect(settled).toMatchObject({ msg: 'voice.activity_published', state: 'listening', reason: 'delegation_settled' });
    expect(rejected).toEqual({
      level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'voice.activity_published',
    });
    expect(error).toMatchObject({
      msg: 'voice.upstream_event_error', failure: 'provider_error', errorType: 'server_error',
      errorCode: 'rate_limit_exceeded', param: 'session.audio[0]',
    });
    expect(error).not.toHaveProperty('upstreamMessage');
    expect(rejectedError).toEqual({
      level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: 'voice.upstream_event_error',
    });
    expect(records.join('')).not.toContain('private');
  });

  it('exports the typed Send busy reason and drops anything outside the fixed list', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const logger = createLogger({ logLevel: 'info' }, undefined, output);
    logger.info({ outcome: 'busy', scope: 'iphone', busyReason: 'mic_input', text: 'private words' }, 'voice.typed_input');
    logger.info({ outcome: 'busy', scope: 'iphone', busyReason: 'private words' }, 'voice.typed_input');
    logger.info({ outcome: 'accepted', releasedNoSpeech: 1, releasedProviderQuiet: 'private words' }, 'voice.typed_input');
    logger.info({ outcome: 'accepted', releasedStalledSpeech: true }, 'voice.typed_input');
    logger.info({ outcome: 'accepted', releasedStalledSpeech: 'private words' }, 'voice.typed_input');
    logger.info({ outcome: 'accepted', releasedSuspendedSpeech: true }, 'voice.typed_input');
    logger.info({ outcome: 'accepted', releasedSuspendedSpeech: 'private words' }, 'voice.typed_input');
    const [busy, unknown, accepted, stalled, stalledText, suspended, suspendedText] = records.map((record) => JSON.parse(record));
    expect(busy).toMatchObject({ msg: 'voice.typed_input', outcome: 'busy', scope: 'iphone', busyReason: 'mic_input' });
    expect(unknown).not.toHaveProperty('busyReason');
    expect(accepted).toMatchObject({ outcome: 'accepted', releasedNoSpeech: 1 });
    expect(accepted).not.toHaveProperty('releasedProviderQuiet');
    expect(stalled).toMatchObject({ outcome: 'accepted', releasedStalledSpeech: true });
    expect(stalledText).not.toHaveProperty('releasedStalledSpeech');
    expect(suspended).toMatchObject({ outcome: 'accepted', releasedSuspendedSpeech: true });
    expect(suspendedText).not.toHaveProperty('releasedSuspendedSpeech');
    expect(records.join('')).not.toContain('private');
  });

  it('exports only counts and the language for a stopped lookup, a covered result, an unsaved typed turn and a correction', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const logger = createLogger({ logLevel: 'info' }, undefined, output);
    logger.info({ stopped: 2, callId: 'call_private', language: 'da', channel: 'voice' }, 'voice.work_stopped');
    logger.info({ covered: 1, text: 'private words', language: 'en' }, 'voice.resume_covered');
    logger.warn({ failure: 'private failure', language: 'en' }, 'voice.typed_press_unsaved');
    logger.warn({ outcome: 'unrecorded', failure: 'private failure', messageId: 'private', language: 'da' }, 'voice.typed_press_undispatched');
    logger.info({ outcome: 'already_saved', textLength: 5, messageId: 'private' }, 'voice.typed_input');
    logger.info({ admission: 'admitted', outcome: 'too_late', reason: 'turn_ended', round: 2, text: 'private words', rootMessageId: 'private', language: 'en' }, 'voice.typed_correction');
    const [stopped, covered, unsaved, undispatched, saved, correction] = records.map((record) => JSON.parse(record));
    expect(correction).toEqual({
      level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'voice.typed_correction',
      admission: 'admitted', outcome: 'too_late', reason: 'turn_ended', round: 2, language: 'en',
    });
    expect(stopped).toEqual({ level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'voice.work_stopped', stopped: 2, language: 'da' });
    expect(covered).toEqual({ level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'voice.resume_covered', covered: 1, language: 'en' });
    expect(unsaved).toEqual({ level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: 'voice.typed_press_unsaved', language: 'en' });
    expect(undispatched).toEqual({ level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: 'voice.typed_press_undispatched', outcome: 'unrecorded', language: 'da' });
    expect(saved).toMatchObject({ msg: 'voice.typed_input', outcome: 'already_saved', textLength: 5 });
    expect(records.join('')).not.toContain('private');
  });

  it('exports only the estimated playback durations, the reason and whether the device played anything', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const logger = createLogger({ logLevel: 'info' }, undefined, output);
    logger.info({
      reason: 'speech_started', queuedMs: 5_000, playedMs: 1_000, remainingMs: 4_000, replies: 2, language: 'en',
      responseId: 'voice_private', transcript: 'private words',
    }, 'voice.playback_interrupted');
    logger.info({
      audible: true, queuedMs: 5_000, remainingMs: 0, overrunMs: 120, language: 'da', delta: 'private audio',
    }, 'voice.playback_receipt');
    logger.info({ reason: 'private words', queuedMs: -1, playedMs: 1.5, remainingMs: '4000' }, 'voice.playback_interrupted');
    logger.info({ reason: 'speech_started', state: 'interrupted' }, 'voice.activity_published');
    const [interrupted, receipt, invalid, activity] = records.map((record) => JSON.parse(record));
    expect(interrupted).toMatchObject({
      msg: 'voice.playback_interrupted', reason: 'speech_started', queuedMs: 5_000, playedMs: 1_000, remainingMs: 4_000, replies: 2, language: 'en',
    });
    expect(receipt).toMatchObject({
      msg: 'voice.playback_receipt', audible: true, queuedMs: 5_000, remainingMs: 0, overrunMs: 120, language: 'da',
    });
    expect(invalid).not.toHaveProperty('reason');
    expect(invalid).not.toHaveProperty('queuedMs');
    expect(invalid).not.toHaveProperty('playedMs');
    expect(invalid).not.toHaveProperty('remainingMs');
    expect(activity).toMatchObject({ msg: 'voice.activity_published', state: 'interrupted', reason: 'speech_started' });
    expect(records.join('')).not.toContain('private');
  });

  it('exports only fixed probe names, counts, sizes and timings', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const logger = createLogger({ logLevel: 'info' }, undefined, output);
    logger.info({
      probe: 'reduced_plus_copies', toolCount: 122, toolBytes: 108_462, instructionsBytes: 19_626,
      frameBytes: 129_098, outcome: 'timeout', elapsedMs: 8_000,
      toolName: 'private_tool', tools: [{ name: 'private_tool' }], instructions: 'private instructions',
      payload: 'private payload', arguments: { secret: true },
    }, 'voice.tool_budget_probe');
    logger.warn({
      probe: 'private probe', toolCount: 3, toolBytes: 4, instructionsBytes: 5, frameBytes: 6,
      outcome: 'ready', elapsedMs: 7, toolName: 'private_tool',
    }, 'voice.tool_budget_probe');
    expect(records.map((record) => JSON.parse(record))).toEqual([
      expect.objectContaining({
        msg: 'voice.tool_budget_probe', probe: 'reduced_plus_copies', toolCount: 122, toolBytes: 108_462,
        instructionsBytes: 19_626, frameBytes: 129_098, outcome: 'timeout', elapsedMs: 8_000,
      }),
      expect.objectContaining({
        msg: 'voice.tool_budget_probe', toolCount: 3, toolBytes: 4, instructionsBytes: 5,
        frameBytes: 6, outcome: 'ready', elapsedMs: 7,
      }),
    ]);
    expect(JSON.parse(records[1]!)).not.toHaveProperty('probe');
    expect(records.join('')).not.toContain('private');
  });

  it('exports only the reason code and duration for Gym log vault logs', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    logger.warn({ reason: 'vault_write_failed', durationMs: 25, path: 'Personal/Health/Gym log/private.md', note: 'private note' }, 'daily.gym_log');
    expect(JSON.parse(records[0]!)).toEqual({
      level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: 'daily.gym_log', reason: 'vault_write_failed', durationMs: 25,
    });
    expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('private');
  });

  it('exports only code, IDs, counts and duration for proactive todo writer logs', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    const runId = '11111111-1111-4111-8111-111111111111';
    const itemId = '22222222-2222-4222-8222-222222222222';
    logger.warn({
      runId, reason: 'todo_added', itemIds: [itemId], count: 1, durationMs: 25,
      text: 'private todo text', path: 'private/path.md',
    }, 'proactive.todo_writer');
    const fields = { runId, reason: 'todo_added', itemIds: [itemId], count: 1, durationMs: 25 };
    expect(JSON.parse(records[0]!)).toEqual({
      level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: 'proactive.todo_writer', ...fields,
    });
    expect(sink.trackTrace).toHaveBeenLastCalledWith(expect.objectContaining({
      message: 'proactive.todo_writer', properties: { service: 'jarvis-backend', ...fields },
    }));
    expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('private');
  });

  it('keeps only the closed goal and reason of a dropped Home goal, and no goal on other events', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    const privateFields = {
      reqId: '28d1efca-d8d7-4090-8822-9105c58652ad', route: '/private', value: 'private', err: new Error('private'),
    };
    for (const goal of ['nutrition', 'training', 'sleep']) {
      for (const reason of ['failed', 'timeout']) {
        logger.warn({ ...privateFields, goal, reason }, 'health.home_goal_unavailable');
        expect(JSON.parse(records.at(-1)!)).toEqual({
          level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: 'health.home_goal_unavailable', goal, reason,
        });
        expect(sink.trackTrace).toHaveBeenLastCalledWith(expect.objectContaining({
          message: 'health.home_goal_unavailable', properties: { service: 'jarvis-backend', goal, reason },
        }));
      }
    }
    logger.warn({ goal: 'private weight goal', reason: 'private timeout text' }, 'health.home_goal_unavailable');
    logger.warn({ goal: ['sleep', 'private'], reason: { private: true } }, 'health.home_goal_unavailable');
    for (const record of records.slice(-2)) {
      expect(JSON.parse(record)).toEqual({
        level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: 'health.home_goal_unavailable',
      });
    }
    expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('private');
    for (const msg of ['daily.gym_log', 'request.failed', 'backend.event']) {
      expect(safeHistoricalLogFields({ msg, goal: 'sleep' })).not.toHaveProperty('goal');
    }
  });

  it('exports only allowlisted fields for reminder planning logs', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    logger.info({
      runId: null, reason: 'vault_push_planned', count: 1, durationMs: 25,
      text: 'private task text', path: 'private/path.md',
    }, 'proactive.reminder_plan');
    const fields = { runId: null, reason: 'vault_push_planned', count: 1, durationMs: 25 };
    expect(JSON.parse(records[0]!)).toEqual({
      level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'proactive.reminder_plan', ...fields,
    });
    expect(sink.trackTrace).toHaveBeenLastCalledWith(expect.objectContaining({
      message: 'proactive.reminder_plan', properties: { service: 'jarvis-backend', ...fields },
    }));
    expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('private');
  });

  it('exports only content-free browser verification failure diagnostics and accepts every browserVerificationFailureReason', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    for (const reason of browserVerificationFailureReasons) {
      logger.warn({
        surface: 'internal_browser',
        model: 'gpt-6.1-terra',
        reason,
        statusCode: 400,
        errorClass: 'TimeoutError',
        url: 'https://private.example/secret?token=abc',
        title: 'Private Page',
        goal: 'Private Goal',
        body: 'Private provider error body',
      }, 'browser_do.verification_failed');
    }
    logger.warn({ surface: 'private', model: 'bad model name', reason: 'private', statusCode: 99, errorClass: 'bad class!' }, 'browser_do.verification_failed');
    const parsed = records.map((r) => JSON.parse(r) as Record<string, unknown>);
    expect(parsed.slice(0, browserVerificationFailureReasons.length).map((r) => r.reason)).toEqual([...browserVerificationFailureReasons]);
    expect(parsed[0]).toMatchObject({
      msg: 'browser_do.verification_failed',
      surface: 'internal_browser',
      model: 'gpt-6.1-terra',
      statusCode: 400,
      errorClass: 'TimeoutError',
    });
    expect(parsed.at(-1)).toEqual({
      level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: 'browser_do.verification_failed',
    });
    expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toMatch(/private|secret|token/iu);
  });

  it('exports only safe reason and surface fields for browser_do.opened_unverified', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    const sensitive = {
      url: 'https://private.example/secret?token=abc',
      title: 'Private Page',
      goal: 'Private Goal',
    };
    logger.warn({ reason: 'fast_path_stopped', surface: 'internal_browser', ...sensitive }, 'browser_do.opened_unverified');
    logger.warn({ reason: 'decision_unavailable', surface: 'shared_internal_browser', ...sensitive }, 'browser_do.opened_unverified');
    logger.warn({ reason: 'private', surface: 'private', ...sensitive }, 'browser_do.opened_unverified');
    expect(records.map((r) => JSON.parse(r))).toEqual([
      { level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: 'browser_do.opened_unverified', reason: 'fast_path_stopped', surface: 'internal_browser' },
      { level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: 'browser_do.opened_unverified', reason: 'decision_unavailable', surface: 'shared_internal_browser' },
      { level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: 'browser_do.opened_unverified' },
    ]);
    expect(sink.trackTrace).toHaveBeenCalledWith(expect.objectContaining({
      message: 'browser_do.opened_unverified',
      properties: { service: 'jarvis-backend', reason: 'fast_path_stopped', surface: 'internal_browser' },
    }));
    expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toMatch(/private|secret|token/iu);
  });

  it('exports Windows browser frames and Voice context updates only by fixed kind, outcome and duration (#2553)', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    const sensitive = { tabId: 'web-private', url: 'https://private.example/secret', grant: 'secret-grant', title: 'Private Page' };
    logger.info({ kind: 'open', outcome: 'timeout', ms: 10_023, ...sensitive }, 'windows_browser.operation');
    logger.info({ kind: 'inspect', outcome: 'tab_limit', ms: 12, ...sensitive }, 'windows_browser.operation');
    logger.info({ kind: 'open', outcome: 'load_failed', ms: 6_698, ...sensitive }, 'windows_browser.operation');
    logger.info({ kind: 'open', outcome: 'expired', ms: 9_990, ...sensitive }, 'windows_browser.operation');
    logger.info({ kind: 'open', outcome: 'superseded', ms: 420, ...sensitive }, 'windows_browser.operation');
    logger.info({ kind: 'open', outcome: 'client_cancelled', ms: 310, ...sensitive }, 'windows_browser.operation');
    logger.info({ kind: 'open', outcome: 'cancelled', ms: 205, ...sensitive }, 'windows_browser.operation');
    logger.info({ kind: 'private', outcome: 'private', ms: -1, ...sensitive }, 'windows_browser.operation');
    logger.info({ outcome: 'refused', language: 'da', windowsTabGrant: 'secret-grant', ...sensitive }, 'voice.windows_context');
    logger.info({ outcome: 'private', ...sensitive }, 'voice.windows_context');
    const base = { level: 30, time: expect.any(Number), service: 'jarvis-backend' };
    expect(records.map((r) => JSON.parse(r))).toEqual([
      { ...base, msg: 'windows_browser.operation', kind: 'open', outcome: 'timeout', ms: 10_023 },
      { ...base, msg: 'windows_browser.operation', kind: 'inspect', outcome: 'tab_limit', ms: 12 },
      { ...base, msg: 'windows_browser.operation', kind: 'open', outcome: 'load_failed', ms: 6_698 },
      { ...base, msg: 'windows_browser.operation', kind: 'open', outcome: 'expired', ms: 9_990 },
      { ...base, msg: 'windows_browser.operation', kind: 'open', outcome: 'superseded', ms: 420 },
      { ...base, msg: 'windows_browser.operation', kind: 'open', outcome: 'client_cancelled', ms: 310 },
      { ...base, msg: 'windows_browser.operation', kind: 'open', outcome: 'cancelled', ms: 205 },
      { ...base, msg: 'windows_browser.operation' },
      { ...base, msg: 'voice.windows_context', outcome: 'refused', language: 'da' },
      { ...base, msg: 'voice.windows_context' },
    ]);
    expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toMatch(/private|secret/iu);
  });

  it('exports Windows control refusals and Voice routing diagnostics only as flags, a closed source and a bounded count (#2611)', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    const sensitive = { messageId: 'secret-message', viewId: 'secret-view', title: 'Secret Title', text: 'secret words', ownerId: 'secret-owner' };
    logger.warn({ piTurn: true, originBound: true, messageIdValid: true, ownerRequestBound: false, ownerMatches: true, ...sensitive }, 'windows.control_refused');
    logger.warn({ piTurn: 'secret', originBound: 'secret' }, 'windows.control_refused');
    logger.warn({ channel: 'voice', announcementSource: 'greeting', waitingOwnerInputs: 2, ...sensitive }, 'voice.owner_input_waiting_on_announcement_binding');
    logger.warn({ channel: 'secret', announcementSource: 'secret words', waitingOwnerInputs: 1_000_000 }, 'voice.owner_input_waiting_on_announcement_binding');
    logger.info({
      channel: 'voice', language: 'da', toolCalls: 0, windowsControlAvailable: true, uiNavigationAvailable: false,
      greetingNoteApplied: true, ...sensitive,
    }, 'voice.owner_turn_answered_without_tool');
    logger.info({ channel: 'voice', language: 'secret', toolCalls: 7, greetingNoteApplied: 'secret' }, 'voice.owner_turn_answered_without_tool');
    logger.info({ channel: 'voice', outcome: 'ok', windowsBinding: 'authenticated', ...sensitive }, 'voice.pi_turn');
    logger.info({ channel: 'voice', outcome: 'ok', windowsBinding: 'secret words' }, 'voice.pi_turn');
    logger.info({ channel: 'voice', outcome: 'failed', answeredFromResult: true, ...sensitive }, 'voice.pi_turn');
    logger.info({ channel: 'voice', outcome: 'failed', answeredFromResult: 'secret words' }, 'voice.pi_turn');
    const base = { time: expect.any(Number), service: 'jarvis-backend' };
    expect(records.map((r) => JSON.parse(r))).toEqual([
      { ...base, level: 40, msg: 'windows.control_refused', piTurn: true, originBound: true, messageIdValid: true, ownerRequestBound: false, ownerMatches: true },
      { ...base, level: 40, msg: 'windows.control_refused' },
      { ...base, level: 40, msg: 'voice.owner_input_waiting_on_announcement_binding', channel: 'voice', announcementSource: 'greeting', waitingOwnerInputs: 2 },
      { ...base, level: 40, msg: 'voice.owner_input_waiting_on_announcement_binding' },
      {
        ...base, level: 30, msg: 'voice.owner_turn_answered_without_tool', channel: 'voice', language: 'da', toolCalls: 0,
        windowsControlAvailable: true, uiNavigationAvailable: false, greetingNoteApplied: true,
      },
      { ...base, level: 30, msg: 'voice.owner_turn_answered_without_tool', channel: 'voice' },
      { ...base, level: 30, msg: 'voice.pi_turn', channel: 'voice', outcome: 'ok', windowsBinding: 'authenticated' },
      { ...base, level: 30, msg: 'voice.pi_turn', channel: 'voice', outcome: 'ok' },
      { ...base, level: 30, msg: 'voice.pi_turn', channel: 'voice', outcome: 'failed', answeredFromResult: true },
      { ...base, level: 30, msg: 'voice.pi_turn', channel: 'voice', outcome: 'failed' },
    ]);
    expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toMatch(/secret/iu);
    expect(sink.trackTrace).toHaveBeenCalledWith(expect.objectContaining({ message: 'windows.control_refused' }));
  });

  it.each([
    { event: 'image_generation.failed', fields: { reason: 'provider_http_error', status: 429 } },
  ])('exports only safe generation diagnostics for $event', ({ event, fields }) => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    logger.warn({ ...fields, prompt: 'private prompt', content: 'private response', key: 'private credential' }, event);
    expect(JSON.parse(records[0]!)).toEqual({ level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: event, ...fields });
    expect(sink.trackTrace).toHaveBeenLastCalledWith(expect.objectContaining({ message: event, properties: { service: 'jarvis-backend', ...fields } }));
    logger.warn({ reason: 'private reason', status: -1, outputTokens: Infinity }, event);
    expect(JSON.parse(records[1]!)).toEqual({ level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: event });
    expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('private');
  });

  it.each([
    ['pi.stream_failed', { reason: 'http_rate_limited', code: 'http_429', status: 429, round: 2, attempt: 3, providerMessage: 'Token rate limit reached.', retryAfterMs: 7000 }],
    ['pi.stream_retry', { reason: 'foundry_response_failed', event: 'response.failed', code: 'rate_limit_exceeded', round: 2, attempt: 1, retryAfterMs: 10, delayMs: 750 }],
    ['pi.stream_failed', { reason: 'foundry_response_failed', event: 'response.failed', code: 'server_error', attempt: 2, elapsedMs: 3960, firstEventMs: 120, sawText: false, sawTool: false, sawOutput: false, previousCancelled: true }],
    ['pi.stream_failed', { reason: 'stream_broke', attempt: 1, elapsedMs: 32_000, firstEventMs: 80, sawText: true, sawTool: false, sawOutput: true, previousCancelled: false }],
    ['pi.stream_failed', { reason: 'cancel_no_response_id', attempt: 1, elapsedMs: 900, sawText: false, sawTool: false, sawOutput: false, previousCancelled: false }],
    ['pi.stream_retry', { reason: 'stream_ended_without_completed', attempt: 1, elapsedMs: 900, sawText: false, sawTool: false, sawOutput: false, previousCancelled: false }],
    ['pi.mcp_list_failed', { server: 'azure', code: 'unreachable', status: 503, elapsedMs: 1200 }],
    ['pi.mcp_call_failed', { server: 'github', tool: 'get_issue', code: 'tool_user_error', elapsedMs: 2500 }],
  ])('exports only the safe fields of %s and strips everything else', (event, fields) => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    logger.info({
      ...fields, prompt: 'private prompt', text: 'private reply', arguments: { q: 'private' }, token: 'private token', message: 'private provider message',
    }, event);
    expect(JSON.parse(records[0]!)).toEqual({ level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: event, ...fields });
    expect(sink.trackTrace).toHaveBeenLastCalledWith(expect.objectContaining({ message: event, properties: { service: 'jarvis-backend', ...fields } }));
    logger.info({
      reason: 'private reason', event: 'private event', code: 'not a code!', server: 'bad server', tool: 'bad/tool', status: 99,
      attempt: 4, round: 9, providerMessage: 'private provider text', retryAfterMs: -1, delayMs: Infinity,
      elapsedMs: -1, firstEventMs: Infinity, sawText: 'yes', previousCancelled: 1,
    }, event);
    expect(JSON.parse(records[1]!)).toEqual({ level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: event });
    expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('private');
  });

  it('exports only the bounded shape of a pi.harness_item and drops everything else', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    const fields = {
      trigger: 'rejected_item', attempt: 1, itemType: 'mcp_approval_request', name: 'read_file', serverLabel: 'jarvis', itemStatus: 'in_progress',
      hasCallId: false, hasId: true, argumentsLength: 17, eventTypes: ['response.created', 'response.output_item.added'], itemTypes: ['mcp_approval_request'],
      elapsedMs: 661, firstEventMs: 120, sawText: true, sawTool: true, sawOutput: true, previousCancelled: true,
    };
    logger.info({ ...fields, arguments: '{"q":"private"}', output: 'private output', id: 'private id', url: 'https://private.example' }, 'pi.harness_item');
    expect(JSON.parse(records[0]!)).toEqual({ level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'pi.harness_item', ...fields });
    expect(sink.trackTrace).toHaveBeenLastCalledWith(expect.objectContaining({ message: 'pi.harness_item', properties: { service: 'jarvis-backend', ...fields } }));
    logger.info({
      trigger: 'private trigger', itemType: 'Has Spaces', name: 'https://private.example/x', serverLabel: 'a'.repeat(65), itemStatus: 'UPPER',
      hasCallId: 'yes', hasId: 1, argumentsLength: -1, attempt: 4, elapsedMs: Infinity,
      eventTypes: ['ok.type', 'private event', 'https://private.example', 'x'.repeat(65), 42, ...Array.from({ length: 40 }, () => 'fine')],
      itemTypes: 'private',
    }, 'pi.harness_item');
    const dropped = JSON.parse(records[1]!);
    expect(dropped).toEqual({
      level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'pi.harness_item',
      eventTypes: ['ok.type', ...Array.from({ length: 24 }, () => 'fine')],
    });
    expect(records[1]).not.toContain('private');
    logger.info({ argumentsLength: 1.5, itemType: '' }, 'pi.harness_item');
    expect(JSON.parse(records[2]!)).toEqual({ level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'pi.harness_item' });
  });

  it('exports a pi.harness_item harness_call with owner, rule and key names only, and the rounds and native calls of pi.turn', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    const fields = {
      trigger: 'harness_call', attempt: 1, round: 2, classification: 'client_owned', rule: 'last_item_unanswered', outcome: 'answered_task_client_owned', argumentKeys: ['description', 'agent_type', 'prompt.v-2'],
      itemType: 'function_call', name: 'task', hasCallId: true, hasId: true, argumentsLength: 40,
    };
    logger.info({ ...fields, arguments: '{"prompt":"private"}', output: 'private output', call_id: 'private id' }, 'pi.harness_item');
    expect(JSON.parse(records[0]!)).toEqual({ level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'pi.harness_item', ...fields });
    expect(sink.trackTrace).toHaveBeenLastCalledWith(expect.objectContaining({ message: 'pi.harness_item', properties: { service: 'jarvis-backend', ...fields } }));
    logger.info({
      trigger: 'harness_call', round: 9, outcome: 'executed shell', classification: 'executed', rule: 'because',
      argumentKeys: ['ok_key', 'has space', 'https://private.example/x', 'Upper', 'k'.repeat(33), '', 7, null, ...Array.from({ length: 20 }, (_, index) => `k${index}`)],
    }, 'pi.harness_item');
    expect(JSON.parse(records[1]!)).toEqual({
      level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'pi.harness_item', trigger: 'harness_call',
      argumentKeys: ['ok_key', ...Array.from({ length: 11 }, (_, index) => `k${index}`)],
    });
    logger.info({ trigger: 'harness_call', argumentKeys: 'private', round: 0 }, 'pi.harness_item');
    expect(JSON.parse(records[2]!)).toEqual({ level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'pi.harness_item', trigger: 'harness_call' });
    expect(records.slice(1).join('')).not.toContain('private');
    logger.info({ channel: 'chat', outcome: 'ok', rounds: 3, clientItems: 2, nativeCalls: 1, azureCatalogue: 'idle' }, 'pi.turn');
    logger.info({ channel: 'chat', outcome: 'ok', rounds: 9, clientItems: -1, nativeCalls: 1.5 }, 'pi.turn');
    logger.info({ reason: 'client_tool_round_limit', attempt: 1 }, 'pi.stream_failed');
    expect(JSON.parse(records[3]!)).toMatchObject({ rounds: 3, clientItems: 2, nativeCalls: 1 });
    expect(JSON.parse(records[4]!)).toEqual({ level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'pi.turn', channel: 'chat', outcome: 'ok' });
    expect(JSON.parse(records[5]!)).toMatchObject({ reason: 'client_tool_round_limit' });
  });

  it('exports only the context attachment and resend bits and an opaque conversation prefix on pi.turn', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const logger = createLogger({ logLevel: 'info' }, { ...sdk, trackTrace: vi.fn() }, output);
    logger.info({
      channel: 'chat', outcome: 'ok', contextAttached: true, contextResent: false, sessionPrefix: 'a1b2c3d4',
      context: 'private owner context', text: 'private user text', invalidPrefix: 'private-id',
    }, 'pi.turn');
    expect(JSON.parse(records[0]!)).toEqual({
      level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'pi.turn',
      channel: 'chat', outcome: 'ok', contextAttached: true, contextResent: false, sessionPrefix: 'a1b2c3d4',
    });
    logger.info({ channel: 'chat', outcome: 'ok', contextAttached: 'yes', contextResent: 'yes', sessionPrefix: 'not-safe' }, 'pi.turn');
    expect(JSON.parse(records[1]!)).toEqual({
      level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'pi.turn', channel: 'chat', outcome: 'ok',
    });
    expect(records.join('')).not.toContain('private');
  });

  it('exports only a fixed failure kind and a short failure detail on pi.turn', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const logger = createLogger({ logLevel: 'info' }, { ...sdk, trackTrace: vi.fn() }, output);
    logger.info({ channel: 'voice', outcome: 'failed', failureKind: 'reply_not_written', failureDetail: 'no_final_reply' }, 'pi.turn');
    expect(JSON.parse(records[0]!)).toEqual({
      level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'pi.turn',
      channel: 'voice', outcome: 'failed', failureKind: 'reply_not_written', failureDetail: 'no_final_reply',
    });
    logger.info({ channel: 'voice', outcome: 'failed', failureKind: 'a private sentence', failureDetail: 'private text with spaces' }, 'pi.turn');
    expect(JSON.parse(records[1]!)).toEqual({
      level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'pi.turn', channel: 'voice', outcome: 'failed',
    });
  });

  it('exports only counts and fixed words about the last response on pi.turn, and drops anything else', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const logger = createLogger({ logLevel: 'info' }, { ...sdk, trackTrace: vi.fn() }, output);
    const shape = {
      finalStatus: 'completed', finalReason: 'max_output_tokens', finalOutputItems: 2, finalMessages: 1, finalTextParts: 0, finalRefusals: 1,
      finalMessagePhases: ['commentary', 'final_answer'], finalTextFrom: ['stream', 'item_done'], finalEvents: ['response.output_text.delta', 'response.completed'],
    };
    logger.info({ channel: 'chat', outcome: 'failed', ...shape }, 'pi.turn');
    expect(JSON.parse(records[0]!)).toMatchObject(shape);
    logger.info({
      channel: 'chat', outcome: 'failed', finalStatus: 'Some private sentence', finalReason: 'a private reason', finalOutputItems: -1, finalMessages: 1.5, finalTextParts: 1e9, finalRefusals: '1',
      finalMessagePhases: ['private text', 7, 'final_answer'], finalTextFrom: ['item_done', 'a reply', 'prompt'], finalEvents: ['Private Event', 'response.completed'],
    }, 'pi.turn');
    const kept = JSON.parse(records[1]!) as Record<string, unknown>;
    expect(kept).toMatchObject({ finalMessagePhases: ['final_answer'], finalTextFrom: ['item_done'], finalEvents: ['response.completed'] });
    for (const key of ['finalStatus', 'finalReason', 'finalOutputItems', 'finalMessages', 'finalTextParts', 'finalRefusals']) expect(kept).not.toHaveProperty(key);
    // A token-shaped value is not a known word: an id or a name the provider chose must not pass for one.
    const sentinels = ['resp_0f3a9c1d2b7e4a65', 'msg_private-id.1', 'sk-live-private-token', 'rent_due_on_friday', 'response.private_token'];
    logger.info({
      channel: 'chat', outcome: 'failed', failureDetail: sentinels[0], finalStatus: sentinels[1], finalReason: sentinels[2],
      finalMessagePhases: [sentinels[3], 'final_answer'], finalEvents: [sentinels[4], 'response.completed', ...sentinels],
    }, 'pi.turn');
    const sentinelRecord = JSON.parse(records[2]!) as Record<string, unknown>;
    expect(sentinelRecord).toMatchObject({ finalMessagePhases: ['final_answer'], finalEvents: ['response.completed'] });
    for (const key of ['failureDetail', 'finalStatus', 'finalReason']) expect(sentinelRecord).not.toHaveProperty(key);
    for (const sentinel of sentinels) expect(records[2]).not.toContain(sentinel);
    // The safe category the gateway maps unknowns to is kept.
    logger.info({ channel: 'chat', outcome: 'failed', failureDetail: 'other', finalStatus: 'other', finalReason: 'other', finalMessagePhases: ['other'], finalEvents: ['other'] }, 'pi.turn');
    expect(JSON.parse(records[3]!)).toMatchObject({ failureDetail: 'other', finalStatus: 'other', finalReason: 'other', finalMessagePhases: ['other'], finalEvents: ['other'] });
    // The same fields on another event are not exported.
    logger.info({ channel: 'voice', outcome: 'ok', ...shape }, 'voice.pi_turn');
    expect(JSON.parse(records[4]!)).not.toHaveProperty('finalStatus');
    expect(JSON.parse(records[4]!)).not.toHaveProperty('finalTextFrom');
  });

  it('exports only the bounded fields of a weather.phase and drops places, queries and anything else', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    const fields = { phase: 'forecast', outcome: 'http_status', status: 429, attempt: 2, elapsedMs: 3012, host: 'open-meteo-forecast' };
    logger.info({
      ...fields, location: 'Private Town', name: 'private', latitude: 55.1, longitude: 12.3, url: 'https://private.example/?q=private', body: 'private body', reqId: 'private',
    }, 'weather.phase');
    expect(JSON.parse(records[0]!)).toEqual({ level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'weather.phase', ...fields });
    expect(sink.trackTrace).toHaveBeenLastCalledWith(expect.objectContaining({ message: 'weather.phase', properties: { service: 'jarvis-backend', ...fields } }));
    logger.info({ phase: 'Private Town', outcome: 'private', status: 99, attempt: 3, elapsedMs: -1, host: 'private.example' }, 'weather.phase');
    logger.info({ phase: 'home_location', outcome: 'ok', status: 200.5, elapsedMs: Infinity }, 'weather.phase');
    expect(JSON.parse(records[1]!)).toEqual({ level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'weather.phase' });
    expect(JSON.parse(records[2]!)).toEqual({ level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'weather.phase', phase: 'home_location', outcome: 'ok' });
    expect(records.join('')).not.toContain('private');
  });

  it('exports only surface and noteAppended on pi.unbacked_action_claim', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    logger.warn({ surface: 'message_dan', noteAppended: false, text: 'private message', tool: 'private' }, 'pi.unbacked_action_claim');
    logger.warn({ surface: 'private', noteAppended: 'yes' }, 'pi.unbacked_action_claim');
    expect(JSON.parse(records[0]!)).toEqual({
      level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: 'pi.unbacked_action_claim',
      surface: 'message_dan', noteAppended: false,
    });
    expect(JSON.parse(records[1]!)).toEqual({
      level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: 'pi.unbacked_action_claim',
    });
    expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('private');
  });

  it('exports only the bounded fields of a pi.mcp_tool and never arguments, results or the turn reference', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    const fields = {
      tool: 'calendar_create_event', outcome: 'ok', elapsedMs: 8012, resultBytes: 1234, truncated: false, duplicate: true,
      sameArgsRepeat: true, replayCheck: 'id_reused', metaKeys: ['progressToken', 'x-ms/call-id.v2:a'], turnHash: '0a1b2c3d',
      channel: 'voice', provider: 'az_',
    };
    logger.info({
      ...fields, arguments: { title: 'private' }, result: 'private result', text: 'private text', turn: 'jt-AAAAAAAAAAAAAAAAAAAAAA', reqId: 'private',
      requestId: 17, callId: 'private-call', meta: { call_id: 'private-call' },
    }, 'pi.mcp_tool');
    expect(JSON.parse(records[0]!)).toEqual({ level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'pi.mcp_tool', ...fields });
    expect(sink.trackTrace).toHaveBeenLastCalledWith(expect.objectContaining({ message: 'pi.mcp_tool', properties: { service: 'jarvis-backend', ...fields } }));
    for (const channel of ['chat', 'wake', 'smoke']) for (const provider of ['local', 'gh_']) for (const replayCheck of ['on', 'no_id']) {
      logger.info({ ...fields, channel, provider, replayCheck }, 'pi.mcp_tool');
      expect(JSON.parse(records.at(-1)!)).toMatchObject({ channel, provider, replayCheck });
    }
    const before = records.length;
    logger.info({
      tool: 'bad/tool', outcome: 'private outcome', elapsedMs: -1, resultBytes: 1.5, truncated: 'yes', duplicate: 1, sameArgsRepeat: 'true',
      replayCheck: 'private check', metaKeys: 'private', turnHash: 'jt-AAAAAAAAAAAAAAAAAAAAAA', channel: 'private channel', provider: 'private provider',
    }, 'pi.mcp_tool');
    logger.info({
      tool: 'x'.repeat(65), turnHash: '0A1B2C3D', elapsedMs: Infinity, resultBytes: 2 ** 40, provider: 'github', replayCheck: 'off',
      metaKeys: ['has space', 'private value!', 'k'.repeat(65), '', 7, null, { a: 1 }],
    }, 'pi.mcp_tool');
    for (const record of records.slice(before)) {
      expect(JSON.parse(record)).toEqual({ level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'pi.mcp_tool' });
    }
    // Only well-formed key names stay, and at most twelve of them.
    logger.info({
      metaKeys: ['ok-key', 'has space', ...Array.from({ length: 20 }, (_, index) => `k${index}`)],
    }, 'pi.mcp_tool');
    expect(JSON.parse(records.at(-1)!)).toEqual({
      level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'pi.mcp_tool',
      metaKeys: ['ok-key', ...Array.from({ length: 11 }, (_, index) => `k${index}`)],
    });
    expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toMatch(/private|jt-/u);
  });

  it('keeps the tool count and Azure catalogue on pi.turn and drops an unknown catalogue state', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const logger = createLogger({ logLevel: 'info' }, undefined, output);
    logger.info({ channel: 'chat', outcome: 'failed', totalMs: 3960, toolCount: 0, azureCatalogue: 'not_searched', actionCount: 2, prompt: 'private prompt' }, 'pi.turn');
    logger.info({ channel: 'chat', outcome: 'ok', toolCount: -1, azureCatalogue: 'private state' }, 'pi.turn');
    expect(JSON.parse(records[0]!)).toEqual({
      level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'pi.turn',
      channel: 'chat', outcome: 'failed', totalMs: 3960, toolCount: 0, azureCatalogue: 'not_searched',
    });
    expect(JSON.parse(records[1]!)).toEqual({ level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'pi.turn', channel: 'chat', outcome: 'ok' });
    expect(records.join('')).not.toContain('private');
  });

  it('exports where a proactive check failed and the class of what was thrown, and never the message', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    const runId = '11111111-1111-4111-8111-111111111111';
    const fields = { runId, reason: 'internal_error', stage: 'run_finish', errorClass: 'RequestError' };
    logger.warn({ ...fields, message: 'private message', stack: 'private stack', err: new Error('private error') }, 'proactive.failed');
    expect(JSON.parse(records[0]!)).toEqual({ level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: 'proactive.failed', ...fields });
    expect(sink.trackTrace).toHaveBeenLastCalledWith(expect.objectContaining({ message: 'proactive.failed', properties: { service: 'jarvis-backend', ...fields } }));
    logger.warn({ reason: 'internal_error', stage: 'private stage', errorClass: 'Private message with spaces' }, 'proactive.failed');
    logger.warn({ reason: 'internal_error', stage: 'event_tick', errorClass: `${'A'.repeat(65)}` }, 'proactive.failed');
    expect(JSON.parse(records[1]!)).toEqual({ level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: 'proactive.failed', reason: 'internal_error' });
    expect(JSON.parse(records[2]!)).toEqual({ level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: 'proactive.failed', reason: 'internal_error', stage: 'event_tick' });
    expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('private');
  });

  it('names a thrown value by its class and nothing else', () => {
    class RequestError extends Error {}
    class Odd extends Error { constructor() { super('private'); this.name = 'Private message'; } }
    expect(errorClassName(new RequestError('private text'))).toBe('RequestError');
    expect(errorClassName(new TypeError('private'))).toBe('TypeError');
    expect(errorClassName(new DOMException('private', 'AbortError'))).toBe('DOMException');
    expect(errorClassName(new Odd())).toBe('Odd');
    expect(errorClassName(new (class { })() as never)).toBe('Object');
    expect(errorClassName('private string')).toBe('string');
    expect(errorClassName(undefined)).toBe('undefined');
    expect(errorClassName(null)).toBe('null');
    expect(errorClassName(Object.assign(new Error('x'), { constructor: { name: 'not an identifier!' } }))).toBe('Error');
  });

  it.each([
    ['pi.brain_tick', { outcome: 'daily_cap', queued: 7, wakesToday: 12, nextDueInSec: 129_600, spendMonthDkk: 14.2 }],
    ['pi.brain_tick', { outcome: 'daily_budget', refusedBy: 'daily_allowance', spendTodayDkk: 2.4, allowanceTodayDkk: 2.8 }],
    ['pi.brain_state', { enabled: false, paused: true }],
    ['pi.brain_state', { reason: 'unreadable' }],
    ['pi.reflection', { outcome: 'completed', messages: 8, memoriesSaved: 1, profileChanged: true, vaultMap: 'not_selected' }],
    ['pi.reflection', { outcome: 'held', reason: 'budget_exhausted' }],
    ['pi.reflection', { outcome: 'failed', reason: 'reflection_memories_invalid' }],
    ['pi.brain', { reason: 'scheduled_done', trigger: 'manual', events: 0, sent: 1, tools: 4, pending: 2, costDkk: 0.1234 }],
    ['pi.brain', { reason: 'action_receipt_stored', actions: 2, notification: 'queued' }],
    ['pi.brain', { reason: 'background_off', trigger: 'scheduled' }],
    ['pi.brain', { reason: 'done', events: 1, sent: 0, tools: 2, holdCode: 'no_match' }],
    ['pi.brain_run', {
      outcome: 'ok', firstTextMs: 900, totalMs: 4000, inputTokens: 12_000, cachedTokens: 9_000, outputTokens: 300, estimated: false, costDkk: 0.12,
      tools: 3, activationId: '11111111-1111-4111-8111-111111111111', activationType: 'event', activationSource: 'watch', stateRevision: 7,
      staleSourceCount: 0, actionCount: 1, pushCount: 1,
    }],
    ['pi.stream_cancelled', { reqId: '11111111-1111-4111-8111-111111111111', round: 2, attempt: 1 }],
    ['pi.brain_run', {
      outcome: 'timeout', stage: 'stream', headersReceived: true, firstEventMs: 42, sawModelActivity: true, round: 2,
      attempt: 1, mcpRequests: 3, mcpCompleted: 2, errorDetail: 'brain_deadline', cancelConfirmed: true,
    }],
    ['pi.brain_run', { outcome: 'ok', tools: 2, holdCode: 'no_match', refusalCodes: 'no_match,text_invalid' }],
  ])('exports only the fixed words and numbers of %s and strips everything else', (event, fields) => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    logger.info({
      ...fields, summary: 'private summary', title: 'private title', text: 'private message to Dan', error: 'private error', arguments: { q: 'private' },
    }, event);
    expect(JSON.parse(records[0]!)).toEqual({ level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: event, ...fields });
    expect(sink.trackTrace).toHaveBeenLastCalledWith(expect.objectContaining({ message: event, properties: { service: 'jarvis-backend', ...fields } }));
    logger.info({
      outcome: 'private outcome', reason: 'private reason', trigger: 'private', enabled: 'yes', paused: 1, queued: -1, wakesToday: 1.5,
      nextDueInSec: Infinity, spendMonthDkk: Number.NaN, events: -1, sent: 1.5, tools: 'many', pending: -2, costDkk: Infinity,
      firstTextMs: -1, totalMs: Number.NaN, inputTokens: 1.5, cachedTokens: -1, outputTokens: 'x', estimated: 'no', activationId: 'private id',
      activationType: 'private', activationSource: 'Private Source!', stateRevision: -1, staleSourceCount: 1e9, actionCount: 1.5, pushCount: -1,
      holdCode: 'private code', refusalCodes: 'no_match,private', vaultMap: 'private map',
      reqId: 'private', stage: 'private', errorDetail: 'private', round: -1, attempt: 4, mcpRequests: -1, mcpCompleted: 1.5,
      headersReceived: 'yes', firstEventMs: -1, sawModelActivity: 1, cancelConfirmed: 'no',
    }, event);
    expect(JSON.parse(records[1]!)).toEqual({ level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: event });
    expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('private');
  });

  it.each([
    ['pi.turn_record_failed', { kind: 'brain' }],
    ['pi.usage_record_failed', { kind: 'warm' }],
    ['pi.situation_stale_failed', { activationId: '11111111-1111-4111-8111-111111111111' }],
    ['pi.home_briefing_unavailable', { stage: 'prepare' }],
    ...['published', 'skipped', 'superseded', 'unavailable'].map(outcome =>
      ['pi.home_briefing', { activationId: '11111111-1111-4111-8111-111111111111', outcome }] as const),
    ['pi.mark_warm_failed', {}],
    ['pi.conversation_cleanup_failed', { kind: 'brain', reason: 'timeout' }],
    ['pi.smoke_failed', { code: 'pi_timeout' }],
    ['pi.watches', { reason: 'watch_index_refresh_failed' }],
    ['proactive.reminder_tick', { reason: 'provider_unavailable', count: 3, durationMs: 840 }],
    ['proactive.reminder_tick', { reason: 'delivery_failed_event_unavailable', durationMs: 12 }],
    ['proactive.alert', {
      runId: '11111111-1111-4111-8111-111111111111', reason: 'daily_cap', count: 2, classes: 'calendar_clash,deadline_24h', durationMs: 12,
    }],
    ['proactive.events', { reason: 'delivery_failed', events: 3, outreach: 0, dropped: 1 }],
    ['proactive.events', { reason: 'event_enqueue_failed', source: 'alert' }],
    ['proactive.events_disabled', { reason: 'model_not_configured' }],
    ['proactive.event_model_failed', { reason: 'invalid_json', outputTokens: 120 }],
    ['proactive.event_producer', { reason: 'source_poll_failed', source: 'weather' }],
    ['proactive.event_producer', { reason: 'source_observe_failed', source: 'todos', stage: 'observe', sqlNumber: 547 }],
    ['proactive.event_producer', { reason: 'source_observe_failed', source: 'calendar', stage: 'observe', sourceState: 'ok', failure: 'conflict' }],
    ['proactive.event_source', { reason: 'timeout', source: 'mail' }],
    ['proactive.billing', { reason: 'daily_cost_retry', scope: 'subscription', failure: 'cost_query', kind: 'http', retryScope: 'shared', statusCode: 429, attempt: 2, retryAfterMs: 600_000, delayMs: 600_000 }],
    ['proactive.billing', { reason: 'daily_cost_fallback', unsettled: 1 }],
    ['proactive.billing', { reason: 'daily_cost_recovered', unsettled: 0 }],
    ['pi.priority', { reason: 'scorer_failed', failure: 'unavailable' }],
    ['pi.priority', { policyVersion: 3, waiting: 12, closed: 4, collapsed: 2, model: 6, fallback: 0, deferred: 0 }],
    ['voice.live_entry.offer', { scope: 'windows', outcome: 'ready', epoch: 2, video: false, videoDirection: 'inactive' }],
    ['voice.live_entry.orphan_reported', { scope: 'iphone' }],
    ['voice.live_entry.orphan_closed', { outcome: 'closed', reason: 'close_requested', seconds: 46.2, attempts: 2 }],
    ['voice.live_entry.orphan_unconfirmed', { outcome: 'unconfirmed', why: 'no_confirmation' }],
    ['voice.live_entry.orphan_unconfirmed', { outcome: 'unconfirmed', why: 'attach_rejected', httpStatus: 503, attempts: 4 }],
    ['voice.live_entry.orphan_attempt', { outcome: 'unconfirmed', attempt: 2, why: 'attach_timeout', stage: 'upgrade', tokenMs: 12 }],
    ['voice.live_entry.sideband', { outcome: 'dropped', epoch: 1, closeCode: 1006 }],
    ['voice.live_entry.sideband', { outcome: 'reattach_failed', epoch: 1, attempt: 3, why: 'attach_rejected', httpStatus: 503, stage: 'upgrade', tokenMs: 0 }],
    ['voice.live_entry.epoch_ended', { reason: 'hangup', epoch: 1, closeSent: true, callSeconds: 216.4 }],
    ['voice.live_entry.session_usage', { epoch: 1, seconds: 120 }],
    ['voice.live_entry.session_closed', { reason: 'remote_hangup', epoch: 1, seconds: 41.5, callSeconds: 41.2 }],
    ['voice.live_entry.session_closed', { reason: 'unknown', epoch: 1 }],
    ['voice.live_entry.error', { where: 'sideband', failure: 'TypeError' }],
    ['voice.live_entry.typed_saved', { outcome: 'created', why: 'pinned' }],
    ['voice.live_entry.typed_saved', { outcome: 'replayed' }],
    ['voice.live_entry.typed_saved', { outcome: 'replayed', dispatch: 'undispatched' }],
    ['voice.live_entry.typed_undispatched', { outcome: 'stored' }],
    ['voice.live_entry.typed_undispatched', { outcome: 'unavailable', reason: 'answered' }],
    ['voice.live_entry.typed_undispatched_failed', { failure: 'TypeError' }],
    ['voice.live_entry.typed_refused', { outcome: 'conflict', reason: 'conversation' }],
    ['voice.live_entry.typed_answer', { outcome: 'existing' }],
    ['voice.live_entry.device_stop', { outcome: 'recorded' }],
    ['voice.live_entry.device_stop_not_sent', { failure: 'TypeError' }],
    ['voice.live_entry.typed_picture', { outcome: 'image_accepted', captionMs: 420 }],
    ['voice.live_entry.typed_stop', { outcome: 'refused', why: 'unknown_turn' }],
    ['voice.live_entry.typed_handoff', { outcome: 'refused', reason: 'invalid_request', epoch: 2 }],
    ['voice.live_entry.typed_handoff', { outcome: 'not_delivered', why: 'session_changed', epoch: 1 }],
    ['voice.live_entry.typed_delegation', { outcome: 'refused', epoch: 1 }],
    ['voice.live_entry.typed_speech', { outcome: 'no_model_speech_seen', why: 'dan_spoke_first', epoch: 1 }],
    ['voice.live_entry.proactive_context_unavailable', { failure: 'timeout' }],
    ['voice.live_entry.offer', { scope: 'windows', outcome: 'denied', reason: 'windows_context_unavailable' }],
    ['voice.live_entry.windows_context', { scope: 'windows', outcome: 'bound', why: 'shared_tab' }],
    ['voice.live_entry.offer', { scope: 'iphone', outcome: 'denied', reason: 'stale_briefing' }],
    ['voice.live_entry.home_briefing', { scope: 'iphone', outcome: 'stale', where: 'ask' }],
    ['voice.live_entry.answer_stored', { outcome: 'stored' }],
    ['voice.live_entry.answer_stored', { outcome: 'failed', failure: 'TypeError' }],
    ['voice.live_entry.speech_stored', { outcome: 'failed', failure: 'TypeError' }],
    ['voice.live_entry.speech_stored', { outcome: 'limit' }],
    ['voice.live_entry.speech_stored', { outcome: 'voiced_answer', scope: 'iphone', transcriptGapMs: 984 }],
    ['voice.live_entry.shared_view', { stage: 'share', epoch: 1, source: 'camera', state: 'started' }],
    ['voice.live_entry.shared_view', { stage: 'delegation', epoch: 1, target: 'responses', sharing: 'screen', inputFragments: 0, sinceInputMs: 500 }],
    ['voice.live_entry.shared_view', { stage: 'call', epoch: 1, tool: 'watch_for_change', sharing: 'both', inputFragments: 2 }],
    ['voice.live_entry.shared_view', { stage: 'result', epoch: 1, tool: 'report_observation', source: 'camera', then: 'respond', watch: true, status: 'not_recorded', reason: 'not_sharing' }],
    ['voice.live_entry.shared_view', { stage: 'spoke', epoch: 1, after: 'report_observation', ms: 820 }],
    ['voice.live_entry.shared_view', { stage: 'overlap', epoch: 1, sharing: 'screen', ranOnMs: 4_200, spokeMs: 900 }],
    ['voice.live_entry.shared_view', { stage: 'delegation', epoch: 1, target: 'responses', sharing: 'camera', inputFragments: 1, offsetMs: 6_900, inputAudioMs: 7_000 }],
    ['voice.live_entry.shared_view', { stage: 'late_input', epoch: 1, behindMs: 600 }],
    ['proactive.tibo_stream', { state: 'credits_required' }],
    ['proactive.tibo_stream', { state: 'connected', gapMs: 18004 }],
    ['proactive.tibo_stream', { state: 'rate_limited', refusal: 'request', httpStatus: 429, remaining: 0, reset: 12345 }],
    ['proactive.tibo_stream', { state: 'catchup_completed', queries: 3, returned: 2, processed: 1, matched: 1 }],
    ['proactive.tibo_stream', { state: 'checkpoint_error', cause: 'database', sqlNumber: 1205, sqlClass: 13, sqlState: 51, sqlLine: 1 }],
    ['proactive.tibo_stream', {
      state: 'stream_counts', openMs: 1_800_000, keepalives: 90, lines: 3, unreadable: 0, ignored: 0, rejected: 1, unknownRules: 0,
      unmatched: 0, duplicates: 0, eligible: 1, filtered: 1, dropped: 1, noteFallback: 1, rejectedCreatedAtForm: 1, rejectedMatchingRulesForm: 1,
    }],
  ])('exports only the own words and numbers of %s and strips everything else', (event, fields) => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    logger.warn({
      ...fields, prompt: 'private prompt', text: 'private reply', title: 'private title', endpoint: 'private endpoint',
      message: 'private message', error: 'private error',
    }, event);
    expect(JSON.parse(records[0]!)).toEqual({ level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: event, ...fields });
    expect(sink.trackTrace).toHaveBeenLastCalledWith(expect.objectContaining({ message: event, properties: { service: 'jarvis-backend', ...fields } }));
    logger.warn({
      kind: 'private kind', activationId: 'private id', code: 'private code', reason: 'private reason', source: 'Private Source',
      outcome: 'private outcome', stage: 'private stage',
      classes: 'private,deadline_24h', state: 'private token', runId: 'private run', count: -1, events: 1.5, outreach: Infinity, dropped: Number.NaN,
      outputTokens: 'x', durationMs: -5, rejected_private_path: 1, rejectedOther: 'private value',
    }, event);
    expect(JSON.parse(records[1]!)).toEqual({ level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: event });
    expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('private');
  });

  it('drops a Live close diagnostic that is out of range or not a number, and any word outside the fixed vocabulary', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const logger = createLogger({ logLevel: 'info' }, { ...sdk, trackTrace: vi.fn() }, output);
    logger.warn({
      attempt: 0, attempts: 11, httpStatus: 99, closeCode: 5000, seconds: -1, callSeconds: 86_401, closeSent: 'yes', reason: 'Session fs_abc123', why: 'attach rejected', tokenMs: 1.5,
    }, 'voice.live_entry.orphan_attempt');
    logger.warn({ attempt: 10, attempts: 10, httpStatus: 599, closeCode: 4999, seconds: 12.34, callSeconds: 86_400, closeSent: false }, 'voice.live_entry.session_closed');
    expect(JSON.parse(records[0]!)).toEqual({ level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: 'voice.live_entry.orphan_attempt' });
    expect(JSON.parse(records[1]!)).toEqual({
      level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: 'voice.live_entry.session_closed',
      attempt: 10, attempts: 10, httpStatus: 599, closeCode: 4999, seconds: 12.3, callSeconds: 86_400, closeSent: false,
    });
  });

  it('keeps the error class, trigger, alert classes and activation of a log read back, and still drops other identifiers and text', () => {
    const activationId = '22222222-2222-4222-8222-222222222222';
    const runId = '11111111-1111-4111-8111-111111111111';
    expect(safeHistoricalLogFields({
      msg: 'proactive.failed', runId, reason: 'internal_error', stage: 'run_finish', errorClass: 'RequestError', message: 'private',
    })).toEqual({ reason: 'internal_error', stage: 'run_finish', errorClass: 'RequestError' });
    expect(safeHistoricalLogFields({
      msg: 'pi.brain', reason: 'scheduled_done', trigger: 'manual', events: 2, costDkk: 0.2, text: 'private',
    })).toEqual({ reason: 'scheduled_done', trigger: 'manual', events: 2, costDkk: 0.2 });
    expect(safeHistoricalLogFields({ msg: 'pi.brain', reason: 'action_receipt_stored', actions: 2, notification: 'queued', text: 'private' }))
      .toEqual({ reason: 'action_receipt_stored', actions: 2, notification: 'queued' });
    expect(safeHistoricalLogFields({
      msg: 'pi.brain', reason: 'done', holdCode: 'no_match', text: 'private',
    })).toEqual({ reason: 'done', holdCode: 'no_match' });
    expect(safeHistoricalLogFields({
      msg: 'pi.brain_run', outcome: 'ok', holdCode: 'text_invalid', refusalCodes: 'no_match,text_invalid',
      stage: 'complete', round: 1, attempt: 1, firstEventMs: 9, mcpRequests: 3, mcpCompleted: 3, sawModelActivity: true, cancelConfirmed: false,
    })).toEqual({ outcome: 'ok', holdCode: 'text_invalid', refusalCodes: 'no_match,text_invalid' });
    expect(safeHistoricalLogFields({
      msg: 'pi.brain_run', outcome: 'ok', holdCode: 'Dan was told about the mail', refusalCodes: 'no_match,anything else',
    })).toEqual({ outcome: 'ok' });
    expect(safeHistoricalLogFields({
      msg: 'pi.brain_run', outcome: 'ok', totalMs: 900, activationId, activationType: 'event', activationSource: 'watch', text: 'private',
    })).toEqual({ outcome: 'ok', totalMs: 900, activationId, activationType: 'event', activationSource: 'watch' });
    expect(safeHistoricalLogFields({
      msg: 'pi.situation_stale_failed', activationId,
    })).toEqual({ activationId });
    expect(safeHistoricalLogFields({
      msg: 'pi.home_briefing', activationId, outcome: 'published', body: 'private', refIds: ['private'],
    })).toEqual({ activationId, outcome: 'published' });
    expect(safeHistoricalLogFields({
      msg: 'pi.home_briefing_unavailable', stage: 'prepare', activationId, outcome: 'published',
    })).toEqual({ stage: 'prepare' });
    expect(safeHistoricalLogFields({
      msg: 'proactive.alert', runId, reason: 'daily_cap', classes: 'calendar_clash,deadline_24h', count: 2, durationMs: 12,
    })).toEqual({ reason: 'daily_cap', classes: 'calendar_clash,deadline_24h', count: 2, durationMs: 12 });
  });

  it.each(['github', 'reminder', 'calendar', 'alert', 'worker', 'mail', 'timer', 'manual', 'watch', 'mixed'])(
    'keeps %s as the activation source of a wake, in the export and in a log read back', (source) => {
      const records: string[] = [];
      const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
      const logger = createLogger({ logLevel: 'info' }, undefined, output);
      const fields = { outcome: 'ok', activationType: 'event', activationSource: source };
      logger.info(fields, 'pi.brain_run');
      expect(JSON.parse(records[0]!)).toEqual({ level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'pi.brain_run', ...fields });
      expect(safeHistoricalLogFields({ msg: 'pi.brain_run', ...fields })).toEqual(fields);
    },
  );

  it('exports only allowlisted fields for PI settings events and strips private diagnostics', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    const reqId = '11111111-1111-4111-8111-111111111111';

    logger.info({
      agent: 'jarvis-pi', previousVersion: '4', version: '5', model: 'gpt-5.4-mini', reasoningEffort: 'medium',
      instructions: 'private instructions', token: 'private-token', providerResponse: { secret: 'private-body' },
    }, 'pi.settings_updated');
    expect(JSON.parse(records[0]!)).toEqual({
      level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'pi.settings_updated',
      agent: 'jarvis-pi', previousVersion: '4', version: '5', model: 'gpt-5.4-mini', reasoningEffort: 'medium',
    });
    expect(sink.trackTrace).toHaveBeenLastCalledWith(expect.objectContaining({
      message: 'pi.settings_updated',
      properties: {
        service: 'jarvis-backend', agent: 'jarvis-pi', previousVersion: '4', version: '5',
        model: 'gpt-5.4-mini', reasoningEffort: 'medium',
      },
    }));
    expect(safeHistoricalLogFields({
      msg: 'pi.settings_updated', agent: 'jarvis-pi', previousVersion: '4', version: '5',
      model: 'gpt-5.4-mini', reasoningEffort: 'medium', instructions: 'private',
    })).toEqual({ model: 'gpt-5.4-mini', reasoningEffort: 'medium' });

    logger.info({
      agent: 'jarvis-pi', version: '5', model: 'gpt-5.4-mini', reasoningEffort: 'low',
      previousVersion: '4', instructions: 'private instructions',
    }, 'pi.settings_synced');
    expect(JSON.parse(records[1]!)).toEqual({
      level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'pi.settings_synced',
      agent: 'jarvis-pi', version: '5', model: 'gpt-5.4-mini', reasoningEffort: 'low',
    });

    logger.info({
      agent: 'jarvis-pi', reason: 'unavailable', err: new Error('private-error'), endpoint: 'https://private.example',
    }, 'pi.settings_sync_failed');
    expect(JSON.parse(records[2]!)).toEqual({
      level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'pi.settings_sync_failed',
      agent: 'jarvis-pi', reason: 'unavailable',
    });
    expect(safeHistoricalLogFields({
      msg: 'pi.settings_sync_failed', agent: 'jarvis-pi', reason: 'unavailable', message: 'private',
    })).toEqual({ reason: 'unavailable' });

    logger.info({
      agent: 'private agent', previousVersion: 'bad version', version: 'bad/version',
      model: 'private model', reasoningEffort: 'private',
    }, 'pi.settings_updated');
    expect(JSON.parse(records[3]!)).toEqual({
      level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'pi.settings_updated',
    });

    logger.info({
      agent: 'jarvis-pi', reason: 'private upstream error text',
    }, 'pi.settings_sync_failed');
    expect(JSON.parse(records[4]!)).toEqual({
      level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'pi.settings_sync_failed',
      agent: 'jarvis-pi',
    });

    for (const [index, event] of (['pi.settings_read_failed', 'pi.settings_update_failed'] as const).entries()) {
      logger.warn({
        reqId, kind: 'http', statusCode: 503,
        err: new Error('private-failure'), body: 'private-body', authorization: 'Bearer private',
      }, event);
      expect(JSON.parse(records[5 + index]!)).toEqual({
        level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: event,
        reqId, kind: 'http', statusCode: 503,
      });
      expect(sink.trackTrace).toHaveBeenLastCalledWith(expect.objectContaining({
        message: event,
        properties: { service: 'jarvis-backend', reqId, kind: 'http', statusCode: 503 },
      }));
    }

    logger.info({
      channel: 'chat', outcome: 'ok', configuredModel: 'gpt-6.2-sol', configuredEffort: 'medium',
      instructions: 'private',
    }, 'pi.turn');
    expect(JSON.parse(records[7]!)).toEqual({
      level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'pi.turn',
      channel: 'chat', outcome: 'ok', configuredModel: 'gpt-6.2-sol', configuredEffort: 'medium',
    });
    logger.info({
      channel: 'chat', outcome: 'ok', configuredModel: 'private model', configuredEffort: 'private',
    }, 'pi.turn');
    expect(JSON.parse(records[8]!)).toEqual({
      level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'pi.turn',
      channel: 'chat', outcome: 'ok',
    });

    expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('private');
  });

  it('registers every pi.*, proactive.* and voice.live_entry.* event the backend emits, so none is exported as a bare backend.event', () => {
    const root = new URL('.', import.meta.url);
    const literal = /['"`]((?:pi|proactive|voice\.live_entry)\.[a-z][a-z0-9_]*)['"`]/gu;
    const unregistered = new Set<string>();
    for (const file of readdirSync(root, { recursive: true }) as string[]) {
      if (!file.endsWith('.ts') || /\.(?:test|testkit)\.ts$/u.test(file)) continue;
      for (const [, event] of readFileSync(new URL(file, root), 'utf8').matchAll(literal)) {
        if (!isRegisteredLogEvent(event!)) unregistered.add(event!);
      }
    }
    expect([...unregistered]).toEqual([]);
  });

  it.each(['internal_error', 'hook_failed', 'private-provider-text'])(
    'exports only the allowlisted proactive reason code and run ID: %s', (reason) => {
      const records: string[] = [];
      const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
      const sink = { ...sdk, trackTrace: vi.fn() };
      const logger = createLogger({ logLevel: 'info' }, sink, output);
      const runId = '11111111-1111-4111-8111-111111111111';
      logger.warn({ runId, reason, text: 'private-source', title: 'private-title', guidance: 'private-guidance' }, 'proactive.failed');
      const fields = { runId, ...(reason === 'internal_error' ? { reason } : {}) };
      expect(JSON.parse(records[0]!)).toEqual({
        level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: 'proactive.failed', ...fields,
      });
      expect(sink.trackTrace).toHaveBeenLastCalledWith(expect.objectContaining({
        message: 'proactive.failed', properties: { service: 'jarvis-backend', ...fields },
      }));
      expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('private');
    },
  );

  it.each([
    'Background job visibility read failed',
    'Background job dismissal failed',
    'Background job dismissal import failed',
  ])('exports the registered job failure without private diagnostics: %s', (event) => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    logger.error({ err: new Error('private-database-error'), jobId: 'private-job-id' }, event);
    expect(JSON.parse(records[0]!)).toEqual({
      level: 50, time: expect.any(Number), service: 'jarvis-backend', msg: event,
    });
    expect(sink.trackTrace).toHaveBeenLastCalledWith(expect.objectContaining({
      message: event, properties: { service: 'jarvis-backend' },
    }));
    expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('private');
  });

  it.each([
    ['chat_identity', 'degraded', 'identity_reply'],
    ['chat_no_timestamp', 'degraded', 'capture_time_invented'],
    ['chat_capabilities', 'down', 'capabilities_discovery_missing'],
    ['chat_capabilities', 'down', 'capabilities_discovery_wrong'],
    ['chat_capabilities', 'down', 'capabilities_discovery_failed'],
    ['chat_capabilities', 'down', 'capabilities_receipt_incomplete'],
    ['chat_capabilities', 'down', 'capabilities_reply_incomplete'],
    ['chat_canary', 'down', 'acceptance_check_failed'],
    ...['chat_canary', 'chat_identity', 'chat_capabilities', 'chat_github_read', 'chat_jobs',
      'chat_navigation', 'chat_no_timestamp', 'chat_plain_approval']
      .map((id) => [id, 'down', 'rate_limit_exceeded']),
    ['chat_jobs', 'down', 'jobs_unavailable'],
    ['chat_navigation', 'down', 'navigation_refusal_missing'],
    ['chat_plain_approval', 'down', 'plain_approval_failed'],
    ['agent_contract', 'down', 'Agent settings have an invalid shape.'],
  ])('exports only the safe %s smoke reason %s/%s to stdout and telemetry', (checkId, status, reason) => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output).child({
      token: 'private-token', reply: 'private-reply', err: new Error('private-error'),
    });
    const fields = { checkId, status, reason };
    logger.info({
      ...fields, prompt: 'private-prompt', arguments: { private: 'input' }, result: 'private-result',
    }, 'system.smoke_check');
    expect(JSON.parse(records[0]!)).toEqual({
      level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'system.smoke_check', ...fields,
    });
    expect(sink.trackTrace).toHaveBeenLastCalledWith(expect.objectContaining({
      message: 'system.smoke_check', properties: { service: 'jarvis-backend', ...fields },
    }));
    expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('private');
  });

  it('drops unknown, cross-check and non-failure smoke reasons at both export boundaries', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    const cases = [
      [{ checkId: 'private-check', status: 'down', reason: 'identity_reply' }, {}],
      [{ checkId: 'chat_identity', status: 'private-status', reason: 'identity_reply' }, { checkId: 'chat_identity' }],
      [{ checkId: 'chat_identity', status: 'degraded', reason: 'capabilities_discovery_missing' },
        { checkId: 'chat_identity', status: 'degraded' }],
      [{ checkId: 'chat_capabilities', status: 'down', reason: 'private-provider-text' },
        { checkId: 'chat_capabilities', status: 'down' }],
      [{ checkId: 'chat_identity', status: 'ok', reason: 'identity_reply' }, { checkId: 'chat_identity', status: 'ok' }],
      [{ checkId: 'chat_identity', status: 'unknown', reason: 'identity_reply' }, { checkId: 'chat_identity', status: 'unknown' }],
      [{ checkId: 'chat_identity', status: 'degraded', reason: { toString: () => 'identity_reply' } },
        { checkId: 'chat_identity', status: 'degraded' }],
      [{ checkId: 'chat_identity', status: 'degraded', reason: 'identity_reply\nprivate' },
        { checkId: 'chat_identity', status: 'degraded' }],
    ];
    for (const [input, expected] of cases) {
      logger.info({ ...input, body: 'private-body', toolCalls: 'private-calls' }, 'system.smoke_check');
      expect(JSON.parse(records.at(-1)!)).toEqual({
        level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'system.smoke_check', ...expected,
      });
      expect(sink.trackTrace).toHaveBeenLastCalledWith(expect.objectContaining({
        message: 'system.smoke_check', properties: { service: 'jarvis-backend', ...expected },
      }));
    }
    expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('private');
  });

  it.each(['factory.board_read_failed', 'factory.board_project_lookup_failed'])(
    'exports only allowlisted board diagnostics for %s to stdout and telemetry', (event) => {
      const records: string[] = [];
      const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
      const sink = { ...sdk, trackTrace: vi.fn() };
      const logger = createLogger({ logLevel: 'info' }, sink, output).child({
        token: 'private-token', issueBody: 'private-body', err: new Error('private-error'),
      });
      const reasons = ['request_failed', 'timeout', 'cancelled', 'transport_failed', 'invalid_response',
        'response_too_large', 'result_limit', 'incomplete_response', 'invalid_token_lifetime',
        'invalid_token_permissions', 'unexpected'];
      for (const stage of ['project', 'token', 'source', 'task', 'release', 'response']) {
        for (const reason of reasons) {
          const fields = { stage, reason, status: 403, stale: false };
          logger.warn({ ...fields, body: 'private-response', message: 'private-message', repo: 'private-repo' }, event);
          expect(JSON.parse(records.at(-1)!)).toEqual({
            level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: event, ...fields,
          });
          expect(sink.trackTrace).toHaveBeenLastCalledWith(expect.objectContaining({
            message: event, properties: { service: 'jarvis-backend', ...fields },
          }));
        }
      }
      for (const status of [99, 600, 403.5, '403', null, Infinity, NaN]) {
        logger.warn({ stage: 'private-stage', reason: 'private-reason', status, stale: 'private-stale' }, event);
        expect(JSON.parse(records.at(-1)!)).toEqual({
          level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: event,
        });
        expect(sink.trackTrace).toHaveBeenLastCalledWith(expect.objectContaining({
          properties: { service: 'jarvis-backend' },
        }));
      }
      expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('private');
    },
  );

  it.each(['factory.board_phase', 'factory.board_read_timing', 'factory.board_invalidated'])(
    'exports only allowlisted fields for %s', (event) => {
      const records: string[] = [];
      const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
      const sink = { ...sdk, trackTrace: vi.fn() };
      const logger = createLogger({ logLevel: 'info' }, sink, output);
      const reqId = '00000000-0000-0000-0000-000000000000';
      const fields = event === 'factory.board_phase'
          ? { reqId, route: '/factory/board', stage: 'response', part: 'assemble', durationCensored: true }
        : event === 'factory.board_read_timing'
            ? { reqId, route: '/factory/board', outcome: 'success', cachePath: 'shared_wait',
              stale: false, cacheElapsedMs: 42, statusCode: 200 }
          : { reqId, origin: 'task_event', projectId: '42', version: 3, scope: 'all_projects' };
      logger.info(fields, event);
      expect(JSON.parse(records[0]!)).toEqual({
        level: 30, time: expect.any(Number), service: 'jarvis-backend', ...fields, msg: event,
      });
      logger.info({
        ...fields,
        route: 'https://private.example/path?token=secret',
        stage: 'private-stage',
        durationMs: 60_001,
        cacheElapsedMs: 60_001,
        cacheElapsedCensored: true,
        outcome: 'private-outcome',
        cachePath: 'private-path',
        stale: 'private-stale',
        statusCode: 600,
        origin: 'private-origin',
        projectId: 'private-project',
        version: Number.MAX_SAFE_INTEGER,
        scope: 'private-scope',
        repo: 'private-repo',
        body: 'private-body',
        headers: { authorization: 'private-token' },
      }, event);
      expect(JSON.parse(records[1]!)).toEqual({
        level: 30, time: expect.any(Number), service: 'jarvis-backend', reqId,
        ...(event === 'factory.board_phase'
          ? { part: 'assemble', durationCensored: true }
          : event === 'factory.board_read_timing' ? { cacheElapsedCensored: true } : {}),
        msg: event,
      });
      expect(sink.trackTrace).toHaveBeenCalledTimes(2);
      expect(sink.trackTrace).toHaveBeenLastCalledWith(expect.objectContaining({
        message: event,
        properties: {
          service: 'jarvis-backend', reqId,
          ...(event === 'factory.board_phase'
            ? { part: 'assemble', durationCensored: true }
            : event === 'factory.board_read_timing' ? { cacheElapsedCensored: true } : {}),
        },
      }));
      expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('private');
    },
  );

  it('exports unavailable board duration markers without numeric values', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    logger.info({
      reqId: '00000000-0000-0000-0000-000000000000',
      stage: 'source',
      durationMs: Number.NaN,
      durationUnavailable: true,
    }, 'factory.board_phase');
    logger.info({
      reqId: '00000000-0000-0000-0000-000000000000',
      cacheElapsedMs: Number.NaN,
      cacheElapsedUnavailable: true,
    }, 'factory.board_read_timing');

    expect(JSON.parse(records[0]!)).toEqual({
      level: 30, time: expect.any(Number), service: 'jarvis-backend',
      reqId: '00000000-0000-0000-0000-000000000000',
      stage: 'source',
      durationUnavailable: true,
      msg: 'factory.board_phase',
    });
    expect(JSON.parse(records[1]!)).toEqual({
      level: 30, time: expect.any(Number), service: 'jarvis-backend',
      reqId: '00000000-0000-0000-0000-000000000000',
      cacheElapsedUnavailable: true,
      msg: 'factory.board_read_timing',
    });
    expect(sink.trackTrace).toHaveBeenNthCalledWith(1, expect.objectContaining({
      message: 'factory.board_phase',
      properties: expect.objectContaining({ durationUnavailable: true }),
    }));
    expect(sink.trackTrace).toHaveBeenNthCalledWith(2, expect.objectContaining({
      message: 'factory.board_read_timing',
      properties: expect.objectContaining({ cacheElapsedUnavailable: true }),
    }));
  });

  it('names the WebSocket plugin warning without exporting framework error details', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    logger.warn({
      err: Object.assign(new Error('private-url private-credential'), { code: 'ERR_HTTP_SOCKET_ASSIGNED' }),
      url: 'private-url',
    }, 'websocket upgrade failed');
    expect(JSON.parse(records[0]!)).toEqual({
      level: 40, time: expect.any(Number), service: 'jarvis-backend',
      msg: 'connection.upgrade_failed', kind: 'protocol',
    });
    expect(sink.trackTrace).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      message: 'connection.upgrade_failed', severity: 'Warning',
      properties: { service: 'jarvis-backend', kind: 'protocol' },
    }));
    expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('private');
  });

  it.each(['chat', 'voice'])('exports visual path metadata for %s without identifiers or content', (channel) => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output).child({
      reqId: '00000000-0000-0000-0000-000000000000',
    });
    const fields = { path: 'image', reason: 'image_accepted', channel, latencyMs: 42, captionMs: 20 };
    logger.info({
      ...fields, frameId: 'private-frame', turnId: 'private-turn', sessionId: '41', messageId: '42',
      image: 'private-image', description: 'private-description', question: 'private-question',
      text: 'private-text', url: 'https://example.com/private', method: 'POST', route: '/private',
      responseTime: 42, statusCode: 200, port: 3000, error: new Error('private-error'),
    }, 'visual.path');
    expect(JSON.parse(records[0]!)).toEqual({
      level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'visual.path', ...fields,
    });
    expect(sink.trackTrace).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      message: 'visual.path', properties: { service: 'jarvis-backend', ...fields },
    }));
    expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('private');
  });

  it('exports reply delivery outcome without message, preview or device identifiers', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    createLogger({ logLevel: 'info' }, sink, output).info({
      outcome: 'retry',
      attempt: 2,
      statusCode: 503,
      sessionId: '41',
      messageId: '42',
      preview: 'private preview',
      deviceToken: 'private-device-token',
    }, 'reply_notification.delivery_outcome');
    expect(JSON.parse(records[0]!)).toEqual({
      level: 30, time: expect.any(Number), service: 'jarvis-backend',
      msg: 'reply_notification.delivery_outcome',
      outcome: 'retry', attempt: 2, statusCode: 503,
    });
    expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('private');
  });

  it.each([
    'image_attached', 'image_request_accepted', 'image_context_limit',
    'image_accepted', 'image_rejected', 'image_timeout', 'image_unavailable',
    'frame_unavailable', 'frame_missing', 'budget_exhausted', 'budget_unavailable', 'legacy_agent',
    'image_input_unverified', 'timeout', 'daily_limit', 'frame_rate_limited', 'capture_failed',
    'camera_off', 'permission_denied', 'not_supported', 'session_ended', 'vision_failed',
  ])('exports only the explicit visual reason %s', (reason) => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    createLogger({ logLevel: 'info' }, sink, output).info({ path: 'caption', reason }, 'visual.path');
    expect(JSON.parse(records[0]!)).toEqual({
      level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'visual.path', path: 'caption', reason,
    });
    expect(sink.trackTrace).toHaveBeenCalledWith(expect.objectContaining({
      message: 'visual.path', properties: { service: 'jarvis-backend', path: 'caption', reason },
    }));
  });

  it('rejects arbitrary visual metadata and invalid timings at both export boundaries', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    for (const latencyMs of [-1, 600_001, Infinity, -Infinity, NaN, '42', null, undefined]) {
      logger.info({ path: 'private', reason: 'arbitrary_code', channel: 'voice-invalid', latencyMs, captionMs: latencyMs }, 'visual.path');
      expect(JSON.parse(records.at(-1)!)).toEqual({
        level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'visual.path',
      });
      expect(sink.trackTrace).toHaveBeenLastCalledWith(expect.objectContaining({
        message: 'visual.path', properties: { service: 'jarvis-backend' },
      }));
    }
    for (const latencyMs of [0, 42.5, 600_000]) {
      logger.info({ latencyMs, captionMs: latencyMs }, 'visual.path');
      expect(JSON.parse(records.at(-1)!)).toHaveProperty('latencyMs', latencyMs);
      expect(JSON.parse(records.at(-1)!)).toHaveProperty('captionMs', latencyMs);
      expect(sink.trackTrace).toHaveBeenLastCalledWith(expect.objectContaining({
        properties: { service: 'jarvis-backend', latencyMs, captionMs: latencyMs },
      }));
    }
  });

  it('exports tool argument diagnostics without argument content or unsafe metadata', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    logger.info({
      tool: 'repo_search', keyword: 'additionalProperties', property: 'extra', instancePath: '/view/data/events/0/at',
      arguments: { query: 'private-query' }, body: 'private-body', message: 'private-message',
      route: '/private', statusCode: 400, error: new Error('private-error'),
    }, 'tool.invalid_arguments');
    const fields = { tool: 'repo_search', keyword: 'additionalProperties', property: 'extra', instancePath: '/view/data/events/0/at' };
    expect(JSON.parse(records[0]!)).toEqual({
      level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'tool.invalid_arguments', ...fields,
    });
    expect(sink.trackTrace).toHaveBeenCalledWith(expect.objectContaining({
      message: 'tool.invalid_arguments', properties: { service: 'jarvis-backend', ...fields },
    }));
    logger.info({ tool: 'private/tool', keyword: 'private-keyword', property: 'private\nproperty', instancePath: '/private\npath' }, 'tool.invalid_arguments');
    expect(sink.trackTrace).toHaveBeenLastCalledWith(expect.objectContaining({
      message: 'tool.invalid_arguments', properties: { service: 'jarvis-backend' },
    }));
    expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('private');
  });

  it('exports a failed tool call as its error class only, never its message', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    const fields = {
      tool: 'calendar_create', failureClass: 'dropped', effect: 'action',
      errorName: 'TypeError', causeName: 'SocketError', causeCode: 'UND_ERR_SOCKET',
      sqlNumber: 8016, sqlClass: 16, sqlState: 2, sqlLine: 1,
    };
    logger.warn({ ...fields, message: 'private-message', arguments: { title: 'private-title' }, error: new Error('private-error') }, 'tool.execution_failed');
    expect(JSON.parse(records[0]!)).toEqual({ level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: 'tool.execution_failed', ...fields });
    expect(sink.trackTrace).toHaveBeenCalledWith(expect.objectContaining({
      message: 'tool.execution_failed', properties: { service: 'jarvis-backend', ...fields },
    }));
    logger.warn({
      tool: 'private/tool', failureClass: 'private', effect: 'private', errorName: 'Bearer secret', errorCode: 'has spaces',
      causeName: 'private-name', causeCode: 'private-code', sqlNumber: -1, sqlClass: 99, sqlState: 1.5, sqlLine: 'private',
      sqlProcedure: 'private_procedure',
    }, 'tool.execution_failed');
    expect(JSON.parse(records[1]!)).toEqual({ level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: 'tool.execution_failed' });
    expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('private');
  });

  it('exports only the family, verdict and path of an interpreted approval and never the words', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    logger.info({
      event: 'approval.interpreted', family: 'calendar', verdict: 'approve', path: 'model',
      reply: 'private-reply', summary: 'private-summary', text: 'private-text', error: new Error('private-error'),
    }, 'approval.interpreted');
    const fields = { family: 'calendar', verdict: 'approve', path: 'model' };
    expect(JSON.parse(records[0]!)).toEqual({
      level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'approval.interpreted', ...fields,
    });
    expect(sink.trackTrace).toHaveBeenCalledWith(expect.objectContaining({
      message: 'approval.interpreted', properties: { service: 'jarvis-backend', ...fields },
    }));
    logger.info({ family: 'private-family', verdict: 'private-verdict', path: 'private-path' }, 'approval.interpreted');
    expect(JSON.parse(records[1]!)).toEqual({
      level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'approval.interpreted',
    });
    expect(sink.trackTrace).toHaveBeenLastCalledWith(expect.objectContaining({
      message: 'approval.interpreted', properties: { service: 'jarvis-backend' },
    }));
    expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('private');
  });

  it('exports only allowlisted reason, statusCode and model for foundry.json_completion_failed', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    expect(isRegisteredLogEvent('foundry.json_completion_failed')).toBe(true);
    for (const reason of foundryJsonCompletionFailureReasons) {
      logger.warn({
        reason, statusCode: 400, model: 'gpt-6-luna',
        prompt: 'private-prompt', reply: 'private-reply', proposal: 'private-proposal',
        body: 'private-body', token: 'private-token', error: new Error('private-error'),
      }, 'foundry.json_completion_failed');
      const expected = { reason, statusCode: 400, model: 'gpt-6-luna' };
      expect(JSON.parse(records.at(-1)!)).toEqual({
        level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: 'foundry.json_completion_failed', ...expected,
      });
      expect(sink.trackTrace).toHaveBeenLastCalledWith(expect.objectContaining({
        message: 'foundry.json_completion_failed', properties: { service: 'jarvis-backend', ...expected },
      }));
    }
    logger.warn({
      reason: 'private-reason', statusCode: 99, model: 'bad model name',
    }, 'foundry.json_completion_failed');
    expect(JSON.parse(records.at(-1)!)).toEqual({
      level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: 'foundry.json_completion_failed',
    });
    expect(safeHistoricalLogFields({
      msg: 'foundry.json_completion_failed', reason: 'http_error', statusCode: 400, model: 'gpt-6-luna',
      body: 'private-body', prompt: 'private-prompt',
    })).toEqual({ reason: 'http_error', statusCode: 400, model: 'gpt-6-luna' });
    expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('private');
  });

  it.each([
    'sandbox_heartbeat.poll_failed', 'sandbox_heartbeat.configuration_missing',
    'budget_alert.check_failed', 'task_event_archive.failed', 'project_policy.confirmation_failed',
    'dispatcher.operation_failed', 'github.checks_loop_recovery_failed', 'pc.status_update_failed',
    'google.refresh_token_expired_alert_unavailable', 'google.refresh_token_expired_alert_persistence_failed',
    'google.calendar_batch_item_failed',
    'telemetry.close_failed', 'usage.billing_refresh_failed',
  ])('exports %s with only bounded failure diagnostics', (event) => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    logger.warn({
      kind: 'http', statusCode: 403, body: 'body-secret', token: 'token-secret',
      url: 'https://example.com/url-secret', err: new Error('error-secret'),
      operation: 'operation-secret', method: 'GET', port: 3000, responseTime: 42,
    }, event);
    expect(JSON.parse(records[0]!)).toEqual({
      level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: event, kind: 'http', statusCode: 403,
    });
    expect(sink.trackTrace).toHaveBeenCalledWith(expect.objectContaining({
      message: event, properties: { service: 'jarvis-backend', kind: 'http', statusCode: 403 },
    }));
    for (const statusCode of [99, 600, 403.5, '403', null, Infinity, NaN]) {
      logger.warn({ kind: 'kind-secret', statusCode }, event);
      expect(JSON.parse(records.at(-1)!)).toEqual({
        level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: event,
      });
      expect(sink.trackTrace).toHaveBeenLastCalledWith(expect.objectContaining({
        message: event, properties: { service: 'jarvis-backend' },
      }));
    }
    expect(records.join('')).not.toContain('secret');
    expect(JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('secret');
  });

  it('says once per budget check whether it worked, with a fixed step or outcome and no amounts (#2518)', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const logger = createLogger({ logLevel: 'info' }, undefined, output);
    logger.warn({ kind: 'http', statusCode: 400, reason: 'cost_query', currency: 'XXX', amount: 123 }, 'budget_alert.check_failed');
    logger.warn({ kind: 'internal', reason: 'unexpected_currency: XXX' }, 'budget_alert.check_failed');
    logger.info({ outcome: 'below_threshold', attempts: 2, currentSpend: 123, currency: 'XXX' }, 'budget_alert.checked');
    logger.info({ outcome: 'spent 123 XXX', attempts: 123 }, 'budget_alert.checked');
    const base = { level: expect.any(Number), time: expect.any(Number), service: 'jarvis-backend' };
    expect(records.map(record => JSON.parse(record) as unknown)).toEqual([
      { ...base, msg: 'budget_alert.check_failed', kind: 'http', statusCode: 400, reason: 'cost_query' },
      { ...base, msg: 'budget_alert.check_failed', kind: 'internal' },
      { ...base, msg: 'budget_alert.checked', outcome: 'below_threshold', attempts: 2 },
      { ...base, msg: 'budget_alert.checked' },
    ]);
  });

  it('says which Usage part and Azure step failed, and nothing private (#2546)', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const logger = createLogger({ logLevel: 'info' }, undefined, output);
    logger.warn({
      kind: 'http', statusCode: 429, part: 'bill', period: '30d', reason: 'cost_query', served: 'none',
      amount: 123.45, currency: 'XXX', scope: '/subscriptions/secret', message: 'secret',
    }, 'usage.billing_refresh_failed');
    logger.warn({ kind: 'http', statusCode: 429, part: 'subscription', reason: 'cost_cooldown', served: 'stale',
      scope: 'secret', amount: 123.45 }, 'usage.billing_refresh_failed');
    logger.warn({ kind: 'internal', part: 'secret', period: 'secret', reason: 'cost_query: secret', served: 'secret' },
      'usage.billing_refresh_failed');
    const base = { level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: 'usage.billing_refresh_failed' };
    expect(records.map(record => JSON.parse(record) as unknown)).toEqual([
      { ...base, kind: 'http', statusCode: 429, part: 'bill', period: '30d', reason: 'cost_query', served: 'none' },
      { ...base, kind: 'http', statusCode: 429, part: 'subscription', reason: 'cost_cooldown', served: 'stale' },
      { ...base, kind: 'internal' },
    ]);
    expect(records.join('')).not.toMatch(/secret|123\.45|XXX/u);
  });

  it('says a Usage report went out without its Live section with only the error class (#2634)', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const logger = createLogger({ logLevel: 'info' }, undefined, output);
    logger.warn({ failure: 'RequestError', message: 'secret', providerSessionId: 'sess_secret', err: new Error('secret') }, 'usage.live_unavailable');
    logger.warn({ failure: 'Invalid name: secret' }, 'usage.live_unavailable');
    const base = { level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: 'usage.live_unavailable' };
    expect(records.map(record => JSON.parse(record) as unknown)).toEqual([{ ...base, failure: 'RequestError' }, base]);
    expect(records.join('')).not.toContain('secret');
  });

  it.each(['http', 'auth', 'timeout', 'aborted', 'transport', 'protocol', 'internal'])(
    'retains the safe error kind %s and HTTP status boundaries', (kind) => {
      expect(safeErrorFields({ kind, statusCode: 100, message: 'message-secret' })).toEqual({ kind, statusCode: 100 });
      expect(safeErrorFields({ kind, status: 599, body: 'body-secret' })).toEqual({ kind, statusCode: 599 });
    },
  );

  it('classifies unknown errors without exporting their names, messages or invalid status codes', () => {
    for (const error of [null, undefined, 'secret', new Error('secret'),
      { kind: 'secret', name: 'secret', statusCode: 999 }, { statusCode: '403' }, { statusCode: 403.5 }]) {
      expect(safeErrorFields(error)).toEqual({ kind: 'internal' });
    }
    expect(safeErrorFields(new DOMException('secret', 'TimeoutError'))).toEqual({ kind: 'timeout' });
    expect(safeErrorFields(new DOMException('secret', 'AbortError'))).toEqual({ kind: 'aborted' });
  });

  it.each(['skipped', 'fresh', 'renewed', 'failed', 'uncertain'])(
    'exports the %s renewal outcome and bounded diagnostics without provider details',
    (outcome) => {
      const records: string[] = [];
      const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
      const sink = { ...sdk, trackTrace: vi.fn() };
      const logger = createLogger({ logLevel: 'info' }, sink, output);
      const details = { outcome, kind: 'http', statusCode: 404 };
      logger.info({
        ...details, body: 'body-secret', token: 'token-secret', err: new Error('error-secret'),
      }, 'credentials.codex_renewal');
      logger.info({ outcome: 'outcome-secret', kind: 'kind-secret', statusCode: 999 }, 'credentials.codex_renewal');
      expect(JSON.parse(records[0]!)).toMatchObject({ ...details, msg: 'credentials.codex_renewal' });
      expect(sink.trackTrace).toHaveBeenCalledWith(expect.objectContaining({
        message: 'credentials.codex_renewal', properties: { service: 'jarvis-backend', ...details },
      }));
      expect(sink.trackTrace).toHaveBeenLastCalledWith(expect.objectContaining({
        properties: { service: 'jarvis-backend' },
      }));
      expect(records.join('')).not.toContain('secret');
      expect(JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('secret');
    },
  );

  it('exports only bounded embedding usage and timing metadata', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    logger.info({
      outcome: 'ok', durationMs: 20, inputTokens: 35,
      text: 'private-note', embedding: [1, 2, 3],
    }, 'memory.embedding');
    expect(JSON.parse(records[0]!)).toMatchObject({
      msg: 'memory.embedding', outcome: 'ok', durationMs: 20, inputTokens: 35,
    });
    expect(sink.trackTrace).toHaveBeenCalledWith(expect.objectContaining({
      message: 'memory.embedding',
      properties: { service: 'jarvis-backend', outcome: 'ok', durationMs: 20, inputTokens: 35 },
    }));
    expect(records.join('')).not.toContain('private-note');
    expect(JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('private-note');
  });

  it.each(['credential_unavailable', 'session_persistence_failed', 'foundry_start_rejected',
    'foundry_start_failed', 'recovery_start_failed'])('exports the dispatcher start failure reason %s', (reason) => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    logger.warn({ taskId: '7', reason, request: 'prompt-secret', error: 'error-secret' }, 'dispatcher.start_failed');
    logger.warn({ taskId: 'task-secret', reason: 'reason-secret' }, 'dispatcher.start_failed');
    expect(JSON.parse(records[0]!)).toMatchObject({ msg: 'dispatcher.start_failed', taskId: '7', reason });
    expect(sink.trackTrace).toHaveBeenCalledWith(expect.objectContaining({
      message: 'dispatcher.start_failed', properties: { service: 'jarvis-backend', taskId: '7', reason },
    }));
    expect(records.join('')).not.toContain('secret');
    expect(JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('secret');
  });

  it('logs a meal estimate as outcome, model and tokens only', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const logger = createLogger({ logLevel: 'info' }, undefined, output);
    const fields = { outcome: 'estimated', model: 'gpt-6-luna', inputTokens: 900, outputTokens: 120 };
    logger.info({ ...fields, image: 'private-image', name: 'private-meal', energyKcal: 640 }, 'health.meal_estimate');
    expect(JSON.parse(records[0]!)).toEqual({ level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'health.meal_estimate', ...fields });
  });

  it('exports watch metadata without images, summaries, comments, or watch instructions', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    const fields = { source: 'camera', noteworthy: true, spoke: false, latencyMs: 42, cost: 0.0009 };
    logger.info({ ...fields, image: 'private-image', summary: 'private-summary', speak: 'private-comment',
      instructions: 'private-instructions' }, 'vision.watch');
    logger.info({ source: 'private-source', noteworthy: 'private-value', cost: -1, latencyMs: Infinity }, 'vision.watch');
    expect(JSON.parse(records[0]!)).toMatchObject({ ...fields, msg: 'vision.watch' });
    expect(JSON.parse(records[1]!)).not.toHaveProperty('cost');
    expect(JSON.parse(records[1]!)).not.toHaveProperty('source');
    expect(sink.trackTrace).toHaveBeenCalledWith(expect.objectContaining({
      message: 'vision.watch', properties: { service: 'jarvis-backend', ...fields },
    }));
    expect(records.join('')).not.toContain('private');
    expect(JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('private');
  });
  it('exports only a known decision provider on reflex decisions and unavailability warnings', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const logger = createLogger({ logLevel: 'info' }, { ...sdk, trackTrace: vi.fn() }, output);
    logger.info({ source: 'chat', provider: 'microsoft', reason: 'http_503' }, 'reflex.decision');
    logger.info({ source: 'chat', provider: 'provider-secret' }, 'reflex.decision');
    logger.warn({ provider: 'jev', token: 'token-secret' }, 'decision.provider_unavailable');
    logger.warn({ provider: 'provider-secret' }, 'decision.provider_unavailable');
    expect(JSON.parse(records[0]!)).toMatchObject({ msg: 'reflex.decision', provider: 'microsoft', reason: 'http_503' });
    expect(JSON.parse(records[1]!)).not.toHaveProperty('provider');
    expect(JSON.parse(records[2]!)).toMatchObject({ msg: 'decision.provider_unavailable', provider: 'jev' });
    expect(JSON.parse(records[3]!)).not.toHaveProperty('provider');
    expect(records.join('')).not.toContain('secret');
  });
  it.each(['chat', 'voice-partial', 'voice-final'])('exports bounded %s reflex decisions without transcripts or arguments', (source) => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    const decision = {
      source, addressed: true, intent: 'action', tool: 'workspace_command', confidence: '>0.8',
      completeCommand: true, executed: true, reason: 'http_503', latencyMs: 42,
    };
    logger.info({ ...decision, transcript: 'transcript-secret', arguments: { title: 'title-secret' } }, 'reflex.decision');
    expect(JSON.parse(records[0]!)).toMatchObject({ ...decision, msg: 'reflex.decision' });
    expect(sink.trackTrace).toHaveBeenCalledWith(expect.objectContaining({
      message: 'reflex.decision', properties: { service: 'jarvis-backend', ...decision },
    }));
    logger.info({
      source: 'source-secret', intent: 'intent-secret', tool: 'tool-secret', confidence: 'confidence-secret',
      addressed: 'addressed-secret', completeCommand: 1, executed: 'executed-secret',
      reason: 'http_999', latencyMs: 600_001,
    }, 'reflex.decision');
    expect(JSON.parse(records[1]!)).not.toHaveProperty('latencyMs');
    expect(JSON.parse(records[1]!)).not.toHaveProperty('reason');
    logger.info({ reason: 'billing' }, 'reflex.decision');
    expect(JSON.parse(records[2]!)).toHaveProperty('reason', 'billing');
    const gates = {
      reason: 'app_opens_selected', appIntent: '≥0.9', appIndependent: '0.8–0.9', appTogether: '0.5–0.8', appOnly: '<0.5',
      appCount: 'missing', appsCounted: 2, appsNamed: 1, appsUnsure: 0, appsHeld: 1, appSteps: 2,
    };
    logger.info(gates, 'reflex.decision');
    expect(JSON.parse(records[3]!)).toMatchObject(gates);
    logger.info({ appTogether: 'band-secret', appCount: 0.93, appsNamed: 'name-secret', appsUnsure: 256 }, 'reflex.decision');
    for (const field of ['appTogether', 'appCount', 'appsNamed', 'appsUnsure']) {
      expect(JSON.parse(records[4]!)).not.toHaveProperty(field);
    }
    logger.info({ step: 2, state: 'blocked', ms: 12, app: 'app-secret' }, 'app.open_step');
    expect(JSON.parse(records[5]!)).toMatchObject({ step: 2, state: 'blocked', ms: 12 });
    logger.info({ step: 300, state: 'state-secret', ms: 600_001 }, 'app.open_step');
    for (const field of ['step', 'state', 'ms']) expect(JSON.parse(records[6]!)).not.toHaveProperty(field);
    expect(records.join('')).not.toContain('secret');
    expect(JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('secret');
  });

  it('stays offline without configuration', async () => {
    expect(await createTelemetry()).toBeUndefined();
    expect(construct).not.toHaveBeenCalled();
  });
  it('exports bounded foreground timings, with the tool correlation hash on Voice only', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    const waits = { queuedMs: 2, prepareMs: 19, captureWaitMs: 3, proactiveWaitMs: 1,
      historyWaitMs: 5, decisionWaitMs: 10, directActionMs: 20 };
    const offsets = { memoryStatus: 'matched', memoryMatches: 1, memoryUsageOverlap: true,
      admittedMs: 1, budgetReadyMs: 2, conversationReadyMs: 3, memoryReadyMs: 5, contextReadyMs: 6, activationReadyMs: 7,
      firstSendMs: 8, firstStreamEventMs: 10, firstToolItemMs: 12, firstAnswerTextMs: 60, responseDoneMs: 65, settledMs: 70 };
    logger.info({ ...waits, text: 'secret' }, 'voice.ask_dispatch');
    logger.info({ state: 'selected', batched: true, literalSelection: 'secret' }, 'app.literal_write');
    logger.info({ channel: 'voice', ...offsets, turnHash: 'ab129aae', input: 'secret' }, 'pi.turn');
    logger.info({ channel: 'chat', ...offsets, turnHash: 'ab129aae' }, 'pi.turn');
    logger.info({ queuedMs: -1, historyWaitMs: 'secret', decisionWaitMs: 600_001 }, 'voice.ask_dispatch');
    logger.info({ channel: 'voice', firstToolItemMs: 1.5, firstSendMs: 'secret', turnHash: 'secret' }, 'pi.turn');
    logger.info({ channel: 'chat', memoryReadyMs: -1, firstAnswerTextMs: 'secret', settledMs: 600_001,
      memoryStatus: 'secret', memoryMatches: 5, memoryUsageOverlap: 'secret' }, 'pi.turn');
    logger.info({ channel: 'voice', transport: 'live', transcript: 'secret' }, 'voice.pi_turn');
    logger.info({ channel: 'voice', transport: 'secret' }, 'voice.pi_turn');
    logger.info({ outcome: 'answer_unconfirmed', transcriptGapMs: 100 }, 'voice.live_entry.speech_stored');
    for (const transcriptGapMs of [-1, 0.1, 600_001, 'secret']) {
      logger.info({ outcome: 'voiced_answer', transcriptGapMs }, 'voice.live_entry.speech_stored');
    }
    const base = { level: 30, time: expect.any(Number), service: 'jarvis-backend' };
    expect(records.map(record => JSON.parse(record))).toEqual([
      { ...base, msg: 'voice.ask_dispatch', ...waits },
      { ...base, msg: 'app.literal_write', state: 'selected', batched: true },
      { ...base, msg: 'pi.turn', channel: 'voice', ...offsets, turnHash: 'ab129aae' },
      { ...base, msg: 'pi.turn', channel: 'chat', ...offsets },
      { ...base, msg: 'voice.ask_dispatch' }, { ...base, msg: 'pi.turn', channel: 'voice' },
      { ...base, msg: 'pi.turn', channel: 'chat' },
      { ...base, msg: 'voice.pi_turn', channel: 'voice', transport: 'live' },
      { ...base, msg: 'voice.pi_turn', channel: 'voice' },
      { ...base, msg: 'voice.live_entry.speech_stored', outcome: 'answer_unconfirmed' },
      ...Array(4).fill({ ...base, msg: 'voice.live_entry.speech_stored', outcome: 'voiced_answer' }),
    ]);
    expect(JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('secret');
  });
  it('exports only bounded pc_act step metadata', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    const step = { step: 4, action: 'blocked', outcome: 'refused', reason: 'name_missing' };
    logger.info({
      ...step,
      goal: 'goal-secret',
      target: 'target-secret',
      text: 'typed-secret',
      screenshot: 'image-secret',
    }, 'pc_act.step');
    logger.info({ step: 21, action: 'unknown-secret', outcome: 'unknown-secret', reason: 'unknown-secret' }, 'pc_act.step');

    expect(JSON.parse(records[0]!)).toMatchObject({ ...step, msg: 'pc_act.step' });
    expect(JSON.parse(records[1]!)).toMatchObject({ msg: 'pc_act.step' });
    expect(JSON.parse(records[1]!)).not.toHaveProperty('reason');
    expect(sink.trackTrace).toHaveBeenCalledWith(expect.objectContaining({
      message: 'pc_act.step', properties: { service: 'jarvis-backend', ...step },
    }));
    expect(records.join('')).not.toContain('secret');
    expect(JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('secret');
  });
  it('exports why a text was not written as codes and counts only', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    const stop = {
      reason: 'low_confidence', newDocument: true, quotedValues: 1, multiline: true,
      action: 'type', confidence: 0.4, controls: 12,
    };

    logger.info({ ...stop, confidence: 0.4012, goal: 'goal-secret', text: 'typed-secret' }, 'pc_act.document_stop');
    logger.info({ reason: 'reason-secret', action: 'action-secret', controls: 'count-secret' }, 'pc_act.document_stop');

    expect(JSON.parse(records[0]!)).toMatchObject({ ...stop, msg: 'pc_act.document_stop' });
    expect(sink.trackTrace).toHaveBeenCalledWith(expect.objectContaining({
      message: 'pc_act.document_stop', properties: { service: 'jarvis-backend', ...stop },
    }));
    expect(records.join('')).not.toContain('secret');
    expect(JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('secret');
  });
  it('exports vault counts and top-level folders without paths or note content', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    logger.info({
      outcome: 'ok', added: 3, changed: 1, removed: 2, folders: ['Work', 'Customers', 'Work'],
      path: 'Work/private-note.md', content: 'note-secret',
    }, 'vault.index');
    logger.info({
      outcome: 'ok', folder: 'Customers', path: 'Customers/private-note.md', content: 'note-secret',
    }, 'vault.write');
    logger.info({ outcome: 'error', failed: 2, path: 'Work/private-note.md', content: 'note-secret' }, 'vault.title_backfill');
    logger.info({ outcome: 'error', reason: 'embedding_lookup_failed', path: 'Work/private-note.md', error: 'note-secret' }, 'vault.index');
    logger.info({ outcome: 'error', reason: 'note-secret' }, 'vault.index');

    expect(JSON.parse(records[0]!)).toMatchObject({
      outcome: 'ok', added: 3, changed: 1, removed: 2, folders: ['Work', 'other'], msg: 'vault.index',
    });
    expect(JSON.parse(records[1]!)).toMatchObject({ outcome: 'ok', folder: 'other', msg: 'vault.write' });
    expect(JSON.parse(records[2]!)).toMatchObject({ outcome: 'error', failed: 2, msg: 'vault.title_backfill' });
    expect(JSON.parse(records[3]!)).toMatchObject({ outcome: 'error', reason: 'embedding_lookup_failed', msg: 'vault.index' });
    expect(sink.trackTrace).toHaveBeenCalledWith(expect.objectContaining({
      message: 'vault.index', properties: { service: 'jarvis-backend', outcome: 'error', reason: 'embedding_lookup_failed' },
    }));
    expect(sink.trackTrace).toHaveBeenCalledWith(expect.objectContaining({
      message: 'vault.title_backfill', properties: { service: 'jarvis-backend', outcome: 'error', failed: 2 },
    }));
    expect(records.join('')).not.toContain('private-note');
    expect(records.join('')).not.toContain('note-secret');
    expect(JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('note-secret');
  });
  it('exports inbox outcomes without titles, paths or note content', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const logger = createLogger({ logLevel: 'info' }, { ...sdk, trackTrace: vi.fn() }, output);
    logger.info({ action: 'close', outcome: 'ok', path: 'Inbox/2026-11-15 Private idea.md', content: 'note-secret' }, 'inbox.write');
    logger.warn({ tool: 'inbox_capture', outcome: 'error', title: 'Private idea' }, 'inbox.tool');
    expect(JSON.parse(records[0]!)).toMatchObject({ action: 'close', outcome: 'ok', msg: 'inbox.write' });
    expect(JSON.parse(records[1]!)).toMatchObject({ tool: 'inbox_capture', outcome: 'error', msg: 'inbox.tool' });
    expect(records.join('')).not.toContain('Private idea');
    expect(records.join('')).not.toContain('note-secret');
  });
  it('uses an isolated manual SDK client, disables disk persistence and initializes it', async () => {
    const client = await createTelemetry('offline-test-string');
    expect(client).toBe(sdk);
    expect(construct).toHaveBeenCalledWith('offline-test-string', { useGlobalProviders: false });
    expect(sdk.config.enableUseDiskRetryCaching).toBe(false);
    expect(sdk.initialize).toHaveBeenCalledOnce();
  });
  it('filters arbitrary log arguments and child bindings before stdout and telemetry', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const logger = createLogger({ logLevel: 'debug' }, sdk, output);
    logger.child({ authorization: 'binding-secret', reqId: 'request-secret' }).info({ level: 'level-secret', time: 'time-secret', headers: { cookie: 'cookie-secret' }, token: 'token-secret', err: new Error('error-secret'), method: 'method-secret', route: '/health?token=query-secret' }, 'message-secret');
    logger.debug({ statusCode: 200 }, 'request.completed');
    expect(records).toHaveLength(2);
    expect(records.join('')).not.toContain('secret');
    expect(JSON.stringify(sdk.trackTrace.mock.calls)).not.toContain('secret');
    expect(sdk.trackTrace).toHaveBeenCalledWith(expect.objectContaining({ message: 'request.completed', severity: 'Verbose' }));
  });
  it('exports only an allowlisted reason, route, status and session prefix for owner session audit events', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    const reqId = '11111111-2222-4333-8444-555555555555';
    const secrets = {
      token: 'js.token-leak', secret: 'value-leak', authorization: 'authorization-leak',
      hash: 'hash-leak', cause: new Error('cause-leak'), err: new Error('error-leak'),
      deviceLabel: 'label-leak', ownerObjectId: 'owner-leak',
    };
    for (const reason of ownerSessionAuditReasons) {
      logger.child({ reqId }).warn({
        reason, method: 'GET', route: '/me', statusCode: 401, sessionPrefix: 'AbCd-_09', ...secrets,
      }, 'owner_session.rejected');
    }
    expect(records).toHaveLength(ownerSessionAuditReasons.length);
    ownerSessionAuditReasons.forEach((reason, index) => {
      expect(JSON.parse(records[index]!)).toEqual({
        level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: 'owner_session.rejected',
        reqId, reason, method: 'GET', route: '/me', statusCode: 401, sessionPrefix: 'AbCd-_09',
      });
    });
    expect(sink.trackTrace).toHaveBeenCalledTimes(ownerSessionAuditReasons.length);
    expect(sink.trackTrace).toHaveBeenCalledWith(expect.objectContaining({
      message: 'owner_session.rejected',
      properties: {
        service: 'jarvis-backend', reqId, reason: 'forbidden', method: 'GET', route: '/me', statusCode: 401,
        sessionPrefix: 'AbCd-_09',
      },
    }));

    logger.info({ sessionPrefix: 'AbCd-_09', evicted: 1, ...secrets }, 'owner_session.created');
    logger.info({ scope: 'current', sessionPrefix: 'AbCd-_09', ...secrets }, 'owner_session.revoked');
    logger.info({ scope: 'all', count: 3, ...secrets }, 'owner_session.revoked');
    logger.warn({ sessionPrefix: 'AbCd-_09', ...secrets }, 'owner_session.refresh_failed');
    logger.warn({ outcome: 'table_missing', count: 4, ...secrets }, 'owner_session.boot_revoke');
    const tail = records.slice(ownerSessionAuditReasons.length).map((record) => JSON.parse(record) as unknown);
    expect(tail).toEqual([
      expect.objectContaining({ msg: 'owner_session.created', sessionPrefix: 'AbCd-_09', evicted: 1 }),
      expect.objectContaining({ msg: 'owner_session.revoked', scope: 'current', sessionPrefix: 'AbCd-_09' }),
      expect.objectContaining({ msg: 'owner_session.revoked', scope: 'all', count: 3 }),
      expect.objectContaining({ msg: 'owner_session.refresh_failed', sessionPrefix: 'AbCd-_09' }),
      expect.objectContaining({ msg: 'owner_session.boot_revoke', outcome: 'table_missing', count: 4 }),
    ]);
    expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('leak');
  });
  it('exports the throttled reason with its 429 status, no session identifier and nothing else', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    const token = `js.${'A'.repeat(22)}.${'B'.repeat(43)}`;
    expect(ownerSessionAuditReasons).toContain('throttled');
    logger.warn({
      reason: 'throttled', method: 'GET', route: '/me', statusCode: 429, retryAfter: 17, body: 'body-leak',
      token, sessionId: `A${'B'.repeat(21)}`, err: new Error('error-leak'),
    }, 'owner_session.rejected');
    expect(records.map((record) => JSON.parse(record) as unknown)).toEqual([{
      level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: 'owner_session.rejected',
      reason: 'throttled', method: 'GET', route: '/me', statusCode: 429,
    }]);
    expect(sink.trackTrace).toHaveBeenCalledWith(expect.objectContaining({
      message: 'owner_session.rejected',
      properties: { service: 'jarvis-backend', reason: 'throttled', method: 'GET', route: '/me', statusCode: 429 },
    }));
    const exported = records.join('') + JSON.stringify(sink.trackTrace.mock.calls);
    expect(exported).not.toContain('leak');
    expect(exported).not.toContain(token);
    expect(exported).not.toContain('retryAfter');
  });
  it('drops unknown reasons and malformed identifiers from owner session audit events', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const logger = createLogger({ logLevel: 'info' }, undefined, output);
    const token = `js.${'A'.repeat(22)}.${'B'.repeat(43)}`;
    logger.warn({
      reason: 'token-reason-leak', method: 'TRACE', route: `/me?token=${token}`, statusCode: 99,
      sessionPrefix: token, scope: 'everything', count: 101, evicted: -1,
    }, 'owner_session.rejected');
    logger.info({ sessionPrefix: 'short', count: 1.5, evicted: Number.NaN }, 'owner_session.created');
    expect(records.map((record) => JSON.parse(record) as unknown)).toEqual([
      { level: 40, time: expect.any(Number), service: 'jarvis-backend', msg: 'owner_session.rejected' },
      { level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'owner_session.created' },
    ]);
    expect(records.join('')).not.toContain('leak');
    expect(records.join('')).not.toContain(token);
  });
  it('keeps serving and reports export failure to stdout without recursion', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn(() => { throw new Error('export-secret'); }) };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    expect(() => logger.info('request.started')).not.toThrow();
    expect(sink.trackTrace).toHaveBeenCalledOnce();
    expect(records.join('')).toContain('telemetry.export_failed');
    expect(records.join('')).not.toContain('export-secret');
  });
  it.each([200, 404, null])('exports safe heartbeat decisions with HTTP status %s', (httpStatus) => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const logger = createLogger({ logLevel: 'info' }, sdk, output);
    const decision = { sandboxSessionId: '7', invocationId: 'invocation-1', httpStatus, decision: 'idle_expired' };
    logger.info({
      ...decision, token: 'token-secret', error: 'provider-secret', question: 'question-secret',
    }, 'sandbox_heartbeat.decision');
    expect(JSON.parse(records[0]!)).toMatchObject({ ...decision, msg: 'sandbox_heartbeat.decision' });
    expect(sdk.trackTrace).toHaveBeenCalledWith(expect.objectContaining({
      message: 'sandbox_heartbeat.decision', properties: { service: 'jarvis-backend', ...decision },
    }));
    expect(records.join('')).not.toContain('secret');
    expect(JSON.stringify(sdk.trackTrace.mock.calls)).not.toContain('secret');
  });
  it('rejects arbitrary heartbeat fields and decision text', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const logger = createLogger({ logLevel: 'info' }, sdk, output);
    logger.info({
      sandboxSessionId: 'session-secret', invocationId: 'invocation\nsecret',
      httpStatus: 'status-secret', decision: 'decision-secret',
    }, 'sandbox_heartbeat.decision');
    expect(records.join('')).not.toContain('secret');
    expect(sdk.trackTrace).toHaveBeenCalledWith(expect.objectContaining({
      message: 'sandbox_heartbeat.decision', properties: { service: 'jarvis-backend' },
    }));
  });
  it('exports only bounded task-reconciliation decisions', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const logger = createLogger({ logLevel: 'info' }, sdk, output);
    const decision = {
      taskId: '42', sandboxSessionId: '7', invocationId: 'invocation-1',
      status: 'completed', decision: 'needs_attention',
    };
    logger.info({ ...decision, reason: 'provider-secret', prompt: 'prompt-secret' }, 'task_reconciliation.decision');
    expect(JSON.parse(records[0]!)).toMatchObject({ ...decision, msg: 'task_reconciliation.decision' });
    expect(sdk.trackTrace).toHaveBeenCalledWith(expect.objectContaining({
      message: 'task_reconciliation.decision',
      properties: { service: 'jarvis-backend', ...decision },
    }));
    expect(records.join('')).not.toContain('secret');
    expect(JSON.stringify(sdk.trackTrace.mock.calls)).not.toContain('secret');
  });
  it('rejects arbitrary task-reconciliation identifiers and decision text', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const logger = createLogger({ logLevel: 'info' }, sdk, output);
    logger.info({
      taskId: 'task-secret', sandboxSessionId: 'session-secret', invocationId: 'invocation\nsecret',
      status: 'status-secret', decision: 'decision-secret',
    }, 'task_reconciliation.decision');
    expect(records.join('')).not.toContain('secret');
    expect(sdk.trackTrace).toHaveBeenCalledWith(expect.objectContaining({
      message: 'task_reconciliation.decision', properties: { service: 'jarvis-backend' },
    }));
  });
  it('exports only allowlisted chat and memory timing fields', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const logger = createLogger({ logLevel: 'info' }, sdk, output);
    logger.info({
      phase: 'jev', durationMs: 123.4, text: 'prompt-secret',
    }, 'chat.latency');
    logger.info({
      outcome: 'ok', durationMs: 45.6, query: 'memory-secret',
    }, 'memory.embedding');
    for (const phase of [
      'turn_first_token', 'turn_answer_text', 'turn_complete', 'chat_history_verification', 'chat_context',
      'tool_catalogue', 'settings', 'turn_context', 'prompt_build', 'model_first_delta',
      'model_coordination', 'model_request', 'model_to_first_delta', 'agent_pre_model',
      'agent_first_delta', 'agent_auth', 'session_start', 'model_auth_max', 'model_request_max',
    ]) {
      logger.info({ phase, durationMs: 234.5, text: 'prompt-secret' }, 'chat.latency');
    }

    expect(JSON.parse(records[0]!)).toMatchObject({
      phase: 'jev', durationMs: 123.4, msg: 'chat.latency',
    });
    expect(JSON.parse(records[1]!)).toMatchObject({
      outcome: 'ok', durationMs: 45.6, msg: 'memory.embedding',
    });
    expect(records.slice(2).map((record) => JSON.parse(record).phase)).toEqual([
      'turn_first_token', 'turn_answer_text', 'turn_complete', 'chat_history_verification', 'chat_context',
      'tool_catalogue', 'settings', 'turn_context', 'prompt_build', 'model_first_delta',
      'model_coordination', 'model_request', 'model_to_first_delta', 'agent_pre_model',
      'agent_first_delta', 'agent_auth', 'session_start', 'model_auth_max', 'model_request_max',
    ]);
    expect(records.slice(2).map((record) => JSON.parse(record).durationMs))
      .toEqual(Array(19).fill(234.5));
    expect(records.join('')).not.toContain('secret');
    expect(JSON.stringify(sdk.trackTrace.mock.calls)).not.toContain('secret');
  });
  it.each(['model_auth_max', 'model_request_max'])('rejects invalid %s log durations', (phase) => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) {
      records.push(chunk.toString());
      done();
    } });
    const logger = createLogger({ logLevel: 'info' }, sdk, output);
    for (const durationMs of [-1, 600001, Infinity, -Infinity, NaN, '4', null]) {
      logger.info({ phase, durationMs, text: 'private-content' }, 'chat.latency');
    }
    for (const record of records) {
      expect(JSON.parse(record)).toMatchObject({ phase, msg: 'chat.latency' });
      expect(JSON.parse(record)).not.toHaveProperty('durationMs');
    }
    expect(records.join('')).not.toContain('private-content');
    expect(JSON.stringify(sdk.trackTrace.mock.calls)).not.toContain('private-content');
    expect(sdk.trackTrace.mock.calls.every(([event]) =>
      event.message !== 'chat.latency' || !Object.hasOwn(event.properties!, 'durationMs'))).toBe(true);
  });
  it('exports only allowlisted hosted-agent session diagnostics', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const logger = createLogger({ logLevel: 'info' }, sdk, output);
    logger.info({
      sessionIdUsed: true, sessionStartType: 'cold', platformMs: 12.5,
      provisioningMs: 20, containerMs: 300, agentMs: 42.5, fallbackReason: 'http_400',
      owner: 'owner-secret', agentSessionId: 'session-secret', text: 'prompt-secret',
    }, 'chat.agent_session');
    logger.info({
      sessionIdUsed: 'true', sessionStartType: 'unknown', platformMs: 600_001,
      provisioningMs: -1, containerMs: Infinity, agentMs: '3',
      fallbackReason: 'private-reason', owner: 'owner-secret',
    }, 'chat.agent_session');

    expect(JSON.parse(records[0]!)).toMatchObject({
      msg: 'chat.agent_session', sessionIdUsed: true, sessionStartType: 'cold',
      platformMs: 12.5, provisioningMs: 20, containerMs: 300, agentMs: 42.5,
      fallbackReason: 'http_400',
    });
    expect(JSON.parse(records[1]!)).toEqual({
      level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'chat.agent_session',
    });
    expect(records.join('') + JSON.stringify(sdk.trackTrace.mock.calls)).not.toContain('secret');
  });
  it('exports bounded chat and voice failure diagnostics', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const logger = createLogger({ logLevel: 'info' }, sdk, output);
    logger.warn({ failure: 'Chat agent unavailable (HTTP 400)', prompt: 'prompt-secret' }, 'conversation.reply_failed');
    logger.warn({ closeCode: 1008, failure: 'Policy violation', language: 'da', token: 'token-secret' }, 'voice.upstream_closed');
    logger.warn({ failure: 'bad\nsecret', httpStatus: 401, language: 'en' }, 'voice.upstream_error');
    logger.warn({ failure: 'Database timeout', language: 'en', context: 'private' }, 'voice.proactive_context_unavailable');
    logger.warn({ failure: 'Identity unavailable', token: 'token-secret' }, 'voice.credential_refresh_failed');
    logger.warn({
      stage: 'connect', cause: 'mai_handshake_rejected', httpStatus: 404, closeCode: 1011, attempts: 1, elapsedMs: 391,
      sessionCreated: false, audioSent: false, retryable: false, appendsSent: 0, finalsUnmatched: 0, waitOutcome: 'unavailable',
      groupsBound: 1, dispatches: 0, language: 'en',
      providerErrorType: 'invalid_request_error', providerErrorCode: 'unknown_parameter',
      providerErrorParam: 'session.audio.input.transcription.language', providerErrorStatus: '400',
      text: 'Delete my notes', token: 'token-secret', providerMessage: 'AADSTS70011 secret', failure: 'raw provider text',
    }, 'voice.mai_transcription_failed');
    logger.warn({
      stage: 'Bearer abc', cause: 'provider said no', httpStatus: 99999, closeCode: 12, attempts: -1, waitOutcome: 'x', sessionCreated: 'yes',
      providerErrorType: 'free text from provider', providerErrorCode: 'item_abc123', providerErrorParam: 'session.secret',
      providerErrorStatus: 418,
    }, 'phone.mai_transcription_failed');
    logger.warn({ stage: 'token', cause: 'mai_token_unavailable', failure: 'AADSTS secret' }, 'voice.mai_credential_refresh_failed');
    logger.warn({
      stage: 'ready', waitOutcome: 'timeout', waitMs: 1500, groupFinalized: false, groupFailed: false, commitsSent: 1,
      finalsReceived: 0, dispatches: 0, language: 'da', transcript: 'Slet alt', url: 'wss://secret.example/ws', token: 'token-secret',
    }, 'voice.mai_wait_outcome');
    logger.info({
      stage: 'connect', cause: 'mai_handshake_rejected', httpStatus: 404, attempts: 1, dispatches: 0, groupFinalized: 'yes',
      language: 'en', text: 'Delete my notes',
    }, 'voice.mai_session_summary');
    expect(JSON.parse(records[0]!)).toMatchObject({ msg: 'conversation.reply_failed', failure: 'Chat agent unavailable (HTTP 400)' });
    expect(JSON.parse(records[1]!)).toMatchObject({ msg: 'voice.upstream_closed', closeCode: 1008, failure: 'Policy violation', language: 'da' });
    expect(JSON.parse(records[2]!)).toMatchObject({ msg: 'voice.upstream_error', httpStatus: 401, language: 'en' });
    expect(JSON.parse(records[2]!).failure).toBeUndefined();
    expect(JSON.parse(records[3]!)).toMatchObject({
      msg: 'voice.proactive_context_unavailable', failure: 'Database timeout', language: 'en',
    });
    expect(JSON.parse(records[4]!)).toMatchObject({
      msg: 'voice.credential_refresh_failed', failure: 'Identity unavailable',
    });
    expect(JSON.parse(records[5]!)).toMatchObject({
      msg: 'voice.mai_transcription_failed', stage: 'connect', cause: 'mai_handshake_rejected', httpStatus: 404,
      closeCode: 1011, attempts: 1, elapsedMs: 391, sessionCreated: false, audioSent: false, retryable: false,
      waitOutcome: 'unavailable', groupsBound: 1, dispatches: 0, language: 'en',
      providerErrorType: 'invalid_request_error', providerErrorCode: 'unknown_parameter',
      providerErrorParam: 'session.audio.input.transcription.language', providerErrorStatus: '400',
    });
    for (const dropped of ['text', 'token', 'providerMessage', 'failure']) {
      expect(JSON.parse(records[5]!)[dropped]).toBeUndefined();
    }
    const invalid = JSON.parse(records[6]!);
    expect(invalid.msg).toBe('phone.mai_transcription_failed');
    for (const dropped of [
      'stage', 'cause', 'httpStatus', 'closeCode', 'attempts', 'waitOutcome', 'sessionCreated',
      'providerErrorType', 'providerErrorCode', 'providerErrorParam', 'providerErrorStatus',
    ]) {
      expect(invalid[dropped]).toBeUndefined();
    }
    expect(JSON.parse(records[7]!)).toMatchObject({ msg: 'voice.mai_credential_refresh_failed', stage: 'token', cause: 'mai_token_unavailable' });
    expect(JSON.parse(records[7]!).failure).toBeUndefined();
    expect(JSON.parse(records[8]!)).toMatchObject({
      msg: 'voice.mai_wait_outcome', stage: 'ready', waitOutcome: 'timeout', waitMs: 1500, groupFinalized: false,
      groupFailed: false, commitsSent: 1, finalsReceived: 0, dispatches: 0, language: 'da',
    });
    for (const dropped of ['transcript', 'url', 'token']) expect(JSON.parse(records[8]!)[dropped]).toBeUndefined();
    expect(JSON.parse(records[9]!)).toMatchObject({
      msg: 'voice.mai_session_summary', stage: 'connect', cause: 'mai_handshake_rejected', httpStatus: 404, dispatches: 0,
    });
    expect(JSON.parse(records[9]!).groupFinalized).toBeUndefined();
    expect(JSON.parse(records[9]!).text).toBeUndefined();
    expect(records.join('')).not.toContain('Slet alt');
    expect(records.join('')).not.toContain('secret.example');
    expect(records.join('')).not.toContain('secret');
    expect(records.join('')).not.toContain('Bearer');
    expect(records.join('')).not.toContain('Delete my notes');
  });
  it('exports only bounded voice reflex metrics and never transcript content', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const logger = createLogger({ logLevel: 'info' }, sdk, output);
    logger.info({
      language: 'en',
      partialTranscriptionDeltas: 2,
      speechRecognitionHypotheses: 3,
      stablePartialClauses: 1,
      firstActionLatencyMs: 12.34,
      speechToFirstWordMs: null,
      speechToFirstAudioMs: 13.56,
      transcript: 'transcript-secret',
      userMessage: 'message-secret',
    }, 'voice.reflex_metrics');
    const metric = {
      language: 'en',
      partialTranscriptionDeltas: 2,
      speechRecognitionHypotheses: 3,
      stablePartialClauses: 1,
      firstActionLatencyMs: 12.34,
      speechToFirstWordMs: null,
      speechToFirstAudioMs: 13.56,
      msg: 'voice.reflex_metrics',
    };
    expect(JSON.parse(records[0]!)).toMatchObject(metric);
    expect(sdk.trackTrace).toHaveBeenCalledWith(expect.objectContaining({
      message: 'voice.reflex_metrics',
      properties: {
        service: 'jarvis-backend',
        language: 'en',
        partialTranscriptionDeltas: 2,
        speechRecognitionHypotheses: 3,
        stablePartialClauses: 1,
        firstActionLatencyMs: 12.34,
        speechToFirstWordMs: null,
        speechToFirstAudioMs: 13.56,
      },
    }));
    expect(records.join('')).not.toContain('secret');
    expect(JSON.stringify(sdk.trackTrace.mock.calls)).not.toContain('secret');
  });
  it('exports only allowlisted voice-turn and PC command timing metadata', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);
    const turn = {
      turnId: 'd96ed776-15d3-4b3a-ae7b-69c6289cce58',
      transcriptCompletedMs: 12.5,
      jevDecisionMs: 35,
      tools: [{ name: 'pc_open', startedMs: 36, finishedMs: 52, outcome: 'ok', arguments: 'arguments-secret' }],
      firstAudioDeltaMs: 53,
      responseDoneMs: 61,
    };
    logger.info({ ...turn, transcript: 'transcript-secret', toolArguments: 'arguments-secret' }, 'voice.turn_timing');
    logger.info({
      command: 'browser_act', outcome: 'refused', roundTripMs: 42,
      arguments: 'arguments-secret', url: 'url-secret',
    }, 'pc.command_timing');

    expect(JSON.parse(records[0]!)).toMatchObject({
      ...turn,
      tools: [{ name: 'pc_open', startedMs: 36, finishedMs: 52, outcome: 'ok' }],
      msg: 'voice.turn_timing',
    });
    expect(JSON.parse(records[0]!).tools).toEqual([
      { name: 'pc_open', startedMs: 36, finishedMs: 52, outcome: 'ok' },
    ]);
    expect(JSON.parse(records[1]!)).toMatchObject({
      command: 'browser_act', outcome: 'refused', roundTripMs: 42, msg: 'pc.command_timing',
    });
    expect(sink.trackTrace.mock.calls.map(([trace]) => trace.message))
      .toEqual(['voice.turn_timing', 'pc.command_timing']);
    expect(records.join('')).not.toContain('secret');
    expect(JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('secret');
  });

  it('exports only allowlisted voice.control_timing codes and strips IDs, payloads, URLs, labels, and client clocks', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);

    const outcomes = [
      'completed', 'missing', 'ambiguous', 'unsupported', 'stale', 'refused',
      'failed', 'unverified', 'no_match', 'decision_unavailable', 'cancelled', 'superseded',
    ] as const;
    for (const outcome of outcomes) {
      logger.info({
        revision: 2,
        deltaToDecisionMs: -45,
        decisionMs: 110,
        outcome,
        clientTimingNegotiated: true,
        quietShortened: false,
        prepReused: true,
        itemId: 'item-secret',
        sessionId: 'session-secret',
        url: 'https://secret.example/',
        label: 'Secret Label',
        clientClockMs: 99999,
      }, 'voice.control_timing');
    }
    // Omitted durations remain absent (no invented zeros) and unrecognized legacy outcomes are dropped.
    logger.info({ revision: 1, outcome: 'cancelled', clientTimingNegotiated: true }, 'voice.control_timing');
    logger.info({ revision: 1, outcome: 'intercepted', clientTimingNegotiated: true }, 'voice.control_timing');

    for (let i = 0; i < outcomes.length; i += 1) {
      const parsed = JSON.parse(records[i]!) as Record<string, unknown>;
      expect(parsed).toMatchObject({
        revision: 2,
        deltaToDecisionMs: -45,
        decisionMs: 110,
        outcome: outcomes[i],
        clientTimingNegotiated: true,
        quietShortened: false,
        prepReused: true,
        msg: 'voice.control_timing',
      });
      for (const forbidden of ['itemId', 'sessionId', 'url', 'label', 'clientClockMs', 'decisionToDispatchMs', 'dispatchToReceiptMs']) {
        expect(parsed).not.toHaveProperty(forbidden);
      }
    }
    const omittedLog = JSON.parse(records[outcomes.length]!) as Record<string, unknown>;
    expect(omittedLog.outcome).toBe('cancelled');
    expect(omittedLog).not.toHaveProperty('deltaToDecisionMs');
    expect(omittedLog).not.toHaveProperty('decisionMs');

    const droppedOutcomeLog = JSON.parse(records[outcomes.length + 1]!) as Record<string, unknown>;
    expect(droppedOutcomeLog).not.toHaveProperty('outcome');

    expect(records.join('')).not.toContain('secret');
    expect(records.join('')).not.toContain('Secret');
    expect(records.join('')).not.toContain('clientClockMs');
    expect(JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('secret');
    expect(JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('clientClockMs');
  });

  it('allowlists configuredModel and configuredEffort on pi.brain_run and costStatus on pi.turn while dropping unsafe values', () => {
    const records: string[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
    const sink = { ...sdk, trackTrace: vi.fn() };
    const logger = createLogger({ logLevel: 'info' }, sink, output);

    logger.info({
      outcome: 'ok', configuredModel: 'gpt-6.2-sol', configuredEffort: 'high',
      feedbackContext: 'wrong', feedbackSources: 'mail,calendar',
      prompt: 'private wake prompt', text: 'private wake reply',
    }, 'pi.brain_run');
    logger.info({
      outcome: 'ok', configuredModel: 'bad model with spaces', configuredEffort: 'turbo',
      feedbackContext: 'private feedback', feedbackSources: 'private sources',
      prompt: 'private wake prompt',
    }, 'pi.brain_run');
    logger.info({
      channel: 'chat', outcome: 'ok', configuredModel: 'gpt-6-custom', configuredEffort: 'medium',
      costStatus: 'unverified', prompt: 'private chat prompt',
    }, 'pi.turn');
    logger.info({
      channel: 'chat', outcome: 'ok', costStatus: 'verified',
    }, 'pi.turn');
    logger.info({
      channel: 'chat', outcome: 'ok', costStatus: 'guessed',
    }, 'pi.turn');

    const [brainValid, brainInvalid, turnUnverified, turnVerified, turnInvalid] = records.map((record) => JSON.parse(record));
    expect(brainValid).toMatchObject({
      msg: 'pi.brain_run', outcome: 'ok', configuredModel: 'gpt-6.2-sol', configuredEffort: 'high',
      feedbackContext: 'wrong', feedbackSources: 'mail,calendar',
    });
    expect(brainInvalid).toEqual({
      level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'pi.brain_run', outcome: 'ok',
    });
    expect(turnUnverified).toMatchObject({
      msg: 'pi.turn', channel: 'chat', outcome: 'ok', configuredModel: 'gpt-6-custom', configuredEffort: 'medium',
      costStatus: 'unverified',
    });
    expect(turnVerified).toMatchObject({ msg: 'pi.turn', channel: 'chat', outcome: 'ok', costStatus: 'verified' });
    expect(turnInvalid).toEqual({
      level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'pi.turn', channel: 'chat', outcome: 'ok',
    });
    expect(records.join('') + JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('private');
  });
});
