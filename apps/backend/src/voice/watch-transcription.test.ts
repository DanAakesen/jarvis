import { describe, expect, it, vi } from 'vitest';
import { createAzureWatchTranscriber, SPEECH_AUTH_SCOPE } from './watch-transcription.js';

const endpoint = 'https://fixture.cognitiveservices.azure.com/api/projects/test';

describe('MAI dictation', () => {
  it.each([
    { text: 'Jeg går en tur med hunden.', locale: 'da-DK', language: 'da' },
    { text: 'I am taking the dog for a walk.', locale: 'en-US', language: 'en' },
  ])('transcribes $language without passing language options', async ({ text, locale, language }) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      combinedPhrases: [{ text }],
      phrases: [{ locale }],
    }));
    const token = vi.fn(async () => 'fixture-token');
    const stage = vi.fn();
    const signal = new AbortController().signal;
    const pcm = Buffer.from([1, 0, 0xff, 0xff]);
    const transcribe = createAzureWatchTranscriber(endpoint, token, fetcher);
    await expect(transcribe(pcm, signal, stage)).resolves.toBe(text);

    expect(token).toHaveBeenCalledWith(SPEECH_AUTH_SCOPE, expect.any(AbortSignal));
    const [url, options] = fetcher.mock.calls[0]!;
    expect(String(url)).toBe('https://fixture.cognitiveservices.azure.com/speechtotext/transcriptions:transcribe?api-version=2025-10-15');
    expect(options).toMatchObject({
      method: 'POST', headers: { authorization: 'Bearer fixture-token' }, signal, redirect: 'error',
    });
    const body = options!.body as FormData;
    expect(JSON.parse(body.get('definition') as string)).toEqual({ enhancedMode: { enabled: true, model: 'MAI-Transcribe-2.5' } });
    expect([...body.keys()]).toEqual(['audio', 'definition']);
    const file = body.get('audio') as File;
    const audio = Buffer.from(await file.arrayBuffer());
    expect(file.type).toBe('audio/wav');
    expect(audio.toString('ascii', 0, 4)).toBe('RIFF');
    expect(audio.readUInt32LE(4)).toBe(audio.length - 8);
    expect(audio.readUInt16LE(22)).toBe(1);
    expect(audio.readUInt32LE(24)).toBe(24_000);
    expect(audio.readUInt16LE(34)).toBe(16);
    expect(audio.readUInt32LE(40)).toBe(pcm.length);
    expect(audio.subarray(44)).toEqual(pcm);
    expect(stage.mock.calls).toEqual([
      ['token_requested'], ['token_acquired'], ['transcription_requested'],
      ['transcription_response', undefined], ['first_recognized', { language }],
    ]);
  });

  it('passes provider rejection without reading its body or logging the response text', async () => {
    const response = new Response('private provider text', { status: 429 });
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response);
    const stage = vi.fn();
    const transcribe = createAzureWatchTranscriber(endpoint, async () => 'fixture-token', fetcher);
    await expect(transcribe(Buffer.alloc(2), new AbortController().signal, stage)).rejects.toThrow('Speech transcription failed');
    expect(fetcher).toHaveBeenCalledOnce();
    expect(stage).toHaveBeenLastCalledWith('transcription_response', { errorCode: 429 });
    expect(JSON.stringify(stage.mock.calls)).not.toContain('private provider text');
  });

  it('avoids a provider request after cancellation and keeps an empty transcript empty', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ combinedPhrases: [] }));
    const transcribe = createAzureWatchTranscriber(endpoint, async () => 'fixture-token', fetcher);
    await expect(transcribe(Buffer.alloc(2), AbortSignal.abort())).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
    await expect(transcribe(Buffer.alloc(2), new AbortController().signal)).resolves.toBe('');
  });

  it('rejects endpoint paths and hosts outside the configured Foundry resource shape', () => {
    const token = async () => 'fixture-token';
    expect(() => createAzureWatchTranscriber('https://fixture.test/api/projects/test', token)).toThrow(TypeError);
    expect(() => createAzureWatchTranscriber('https://fixture.cognitiveservices.azure.com/other', token)).toThrow(TypeError);
  });
});
