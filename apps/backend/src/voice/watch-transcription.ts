import { z } from 'zod';
import { readBoundedJson } from '../proactive/sources/bounded-json.js';

export const SPEECH_AUTH_SCOPE = 'https://cognitiveservices.azure.com/.default';
const model = 'MAI-Transcribe-2.5';

export type WatchTranscriptionStage = 'token_requested' | 'token_acquired' |
  'transcription_requested' | 'transcription_response' | 'first_recognized';
export interface WatchTranscriptionDetail {
  readonly errorCode?: number;
  readonly language?: 'da' | 'en';
}
export type WatchTranscriptionStageListener = (
  stage: WatchTranscriptionStage, detail?: WatchTranscriptionDetail,
) => void;
export type WatchTranscriber = (audio: Buffer, signal: AbortSignal, stage?: WatchTranscriptionStageListener) => Promise<string>;

const transcriptionResult = z.object({
  combinedPhrases: z.array(z.object({ text: z.string() })),
  phrases: z.array(z.object({ locale: z.string().optional() })).optional(),
});

function speechEndpoint(runtimeEndpoint: string): URL {
  const resource = new URL(runtimeEndpoint);
  if (resource.protocol !== 'https:' || resource.port || resource.username || resource.password ||
      !resource.hostname.endsWith('.cognitiveservices.azure.com') ||
      !/^\/api\/projects\/[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(resource.pathname) || resource.search || resource.hash) {
    throw new TypeError('Foundry runtime endpoint must be a secure Azure AI resource URL');
  }
  return new URL('/speechtotext/transcriptions:transcribe?api-version=2025-10-15', resource.origin);
}

function waveAudio(pcm: Buffer): ArrayBuffer {
  // The Watch and iPhone upload signed little-endian 16-bit samples at 24 kHz, mono.
  const wave = Buffer.alloc(44 + pcm.length);
  wave.write('RIFF', 0);
  wave.writeUInt32LE(36 + pcm.length, 4);
  wave.write('WAVEfmt ', 8);
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20);
  wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(24_000, 24);
  wave.writeUInt32LE(48_000, 28);
  wave.writeUInt16LE(2, 32);
  wave.writeUInt16LE(16, 34);
  wave.write('data', 36);
  wave.writeUInt32LE(pcm.length, 40);
  pcm.copy(wave, 44);
  return Uint8Array.from(wave).buffer;
}

export function createAzureWatchTranscriber(
  runtimeEndpoint: string,
  getToken: (scope: string, signal: AbortSignal) => Promise<string>,
  fetcher: typeof fetch = fetch,
): WatchTranscriber {
  const endpoint = speechEndpoint(runtimeEndpoint);
  return async (audio, signal, stage = () => {}) => {
    signal.throwIfAborted();
    stage('token_requested');
    const tokenSignal = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    const token = await getToken(SPEECH_AUTH_SCOPE, tokenSignal);
    tokenSignal.throwIfAborted();
    if (!token || token.length > 10_000 || /[\r\n]/u.test(token)) throw new Error('Speech authentication unavailable');
    stage('token_acquired');

    const body = new FormData();
    body.set('audio', new Blob([waveAudio(audio)], { type: 'audio/wav' }), 'dictation.wav');
    // MAI is multilingual by default. Omit locales and all language hints.
    body.set('definition', JSON.stringify({ enhancedMode: { enabled: true, model } }));

    stage('transcription_requested');
    const response = await fetcher(endpoint, {
      method: 'POST', headers: { authorization: `Bearer ${token}` }, body, signal, redirect: 'error',
    });
    stage('transcription_response', response.ok ? undefined : { errorCode: response.status });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error('Speech transcription failed');
    }

    const result = transcriptionResult.parse(await readBoundedJson(response));
    const text = result.combinedPhrases.map(phrase => phrase.text.trim()).filter(Boolean).join(' ');
    if (text) {
      const language = result.phrases?.[0]?.locale?.split('-')[0]?.toLowerCase();
      stage('first_recognized', language === 'da' || language === 'en' ? { language } : undefined);
    }
    return text;
  };
}
