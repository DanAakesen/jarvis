// Uses the same 24 kHz PCM capture and queued playback as the Jarvis web client.
import { devicePreferences, subscribeDevicePreferences } from "../ui/device-preferences";
const SAMPLE_RATE = 24000;
export interface VoiceAudio {
  /** Creates or resumes browser audio; call synchronously from the user's start gesture. */
  prepare(): Promise<void>;
  /** Requests the microphone stream (native permission prompt) without sending any audio. */
  requestMicrophone(): Promise<void>;
  /** Connects the granted stream to the sender; never requests a new stream itself. */
  open(sendAudio: (audio: string) => void): Promise<void>;
  /** Stops sending but keeps the granted stream for a transport reconnect in the same session. */
  detachInput(): void;
  /** Queues PCM for playback. `tag` names the response it belongs to, so `drop` can remove just that response's audio. */
  play(audio: string, tag?: string): void;
  stopPlayback(): void;
  /** Removes the queued and playing audio of these responses and closes the gap, so later audio follows at once. */
  drop(tags: ReadonlySet<string>): void;
  /** The responses that have audio queued or playing right now; an entry leaves with its last chunk, so it never outgrows the queue. */
  tags(): ReadonlySet<string>;
  hasPlayback(): boolean;
  setPlaybackStartedHandler(handler: () => void): void;
  setPlaybackEndedHandler(handler: () => void): void;
  /** Called once when the last queued chunk of a reply has ended on its own, even while a later reply's audio is still queued behind it.
   *  Never for audio that was dropped or stopped, so it means that reply's own sound was heard to its end. */
  setReplyEndedHandler(handler: (tag: string) => void): void;
  setInputEndedHandler(handler: () => void): void;
  /** RMS level of decoded audio that is audible right now (0 when nothing is playing). */
  playbackLevel(): number;
  /** RMS level of the live, unmuted microphone input (0 when detached or muted). */
  inputLevel(): number;
  /** Whether the active capture is suspended by the system or the source right now, read live from the audio track's own `muted` state
   *  (never Dan's manual mute, which turns the track off instead). `true` only while the input is attached and every live audio track
   *  reports it; `false` on positive evidence that capture is running; `undefined` when there is no attached input, no live track or
   *  the track gives no such signal. Silence, an ended track and elapsed time never count. */
  captureSuspended(): boolean | undefined;
  setMuted(muted: boolean): void;
  closeInput(): void;
  dispose(): void;
}

function rms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let energy = 0;
  for (const sample of samples) energy += sample * sample;
  return Math.min(1, Math.sqrt(energy / samples.length) * 4);
}

export function browserAudio(): VoiceAudio {
  let context: AudioContext | undefined;
  let playbackOutput: AnalyserNode | undefined;
  let playbackGain: GainNode | undefined;
  let playbackSamples: Float32Array<ArrayBuffer> | undefined;
  let unsubscribeVolume: (() => void) | undefined;
  let stream: MediaStream | undefined;
  let source: MediaStreamAudioSourceNode | undefined;
  let processor: ScriptProcessorNode | undefined;
  let mute: GainNode | undefined;
  let muted = false;
  let currentInputLevel = 0;
  let inputGeneration = 0;
  let scheduledUntil = 0;
  let playbackGeneration = 0;
  let playbackStarted = () => {};
  let playbackEnded = () => {};
  let replyEnded: (tag: string) => void = () => {};
  let inputEnded = () => {};
  interface Chunk { tag: string | undefined; buffer: AudioBuffer; node: AudioBufferSourceNode; start: number }
  const queue: Chunk[] = [];
  const startTimers = new Set<ReturnType<typeof setTimeout>>();

  const stopPlayback = () => {
    playbackGeneration += 1;
    for (const timer of startTimers) clearTimeout(timer);
    startTimers.clear();
    for (const chunk of queue) {
      try { chunk.node.stop(); } catch { /* Playback may have ended already. */ }
    }
    queue.length = 0;
    scheduledUntil = context?.currentTime ?? 0;
  };

  const ensureOutput = (audioContext: AudioContext) => {
    if (playbackOutput) return playbackOutput;
    const output = audioContext.createAnalyser();
    output.fftSize = 1024;
    const gain = audioContext.createGain();
    const applyVolume = () => {
      gain.gain.value = Math.max(0, Math.min(1, devicePreferences().voiceVolume / 100));
    };
    applyVolume();
    unsubscribeVolume = subscribeDevicePreferences(applyVolume);
    output.connect(gain);
    gain.connect(audioContext.destination);
    playbackOutput = output;
    playbackGain = gain;
    playbackSamples = new Float32Array(output.fftSize);
    return output;
  };

  // Chunks are scheduled back to back; each one is a node that ends on its own.
  const schedule = (audioContext: AudioContext, buffer: AudioBuffer, tag: string | undefined): Chunk => {
    const node = audioContext.createBufferSource();
    node.buffer = buffer;
    node.connect(ensureOutput(audioContext));
    const chunk: Chunk = { tag, buffer, node, start: Math.max(audioContext.currentTime, scheduledUntil) };
    node.onended = () => {
      const index = queue.indexOf(chunk);
      if (index < 0) return;
      queue.splice(index, 1);
      if (chunk.tag !== undefined && !queue.some(other => other.tag === chunk.tag)) replyEnded(chunk.tag);
      if (queue.length === 0) playbackEnded();
    };
    node.start(chunk.start);
    scheduledUntil = chunk.start + buffer.duration;
    queue.push(chunk);
    return chunk;
  };

  // A received chunk is not audible yet: report speaking when its scheduled start arrives.
  const armStarted = (audioContext: AudioContext, chunk: Chunk) => {
    const generation = playbackGeneration;
    const timer = setTimeout(() => {
      startTimers.delete(timer);
      if (generation === playbackGeneration && queue.includes(chunk)) playbackStarted();
    }, Math.max(0, (chunk.start - audioContext.currentTime) * 1000));
    startTimers.add(timer);
  };

  const drop = (tags: ReadonlySet<string>) => {
    const audioContext = context;
    const doomed = (chunk: Chunk) => chunk.tag !== undefined && tags.has(chunk.tag);
    if (!audioContext || !queue.some(doomed)) return;
    const now = audioContext.currentTime;
    const keep = queue.filter(chunk => !doomed(chunk) && chunk.start <= now);
    const later = queue.filter(chunk => !doomed(chunk) && chunk.start > now);
    for (const chunk of queue) {
      if (keep.includes(chunk)) continue;
      try { chunk.node.stop(); } catch { /* Playback may have ended already. */ }
    }
    queue.length = 0;
    queue.push(...keep);
    scheduledUntil = keep.reduce((end, chunk) => Math.max(end, chunk.start + chunk.buffer.duration), now);
    const rescheduled = later.map(chunk => schedule(audioContext, chunk.buffer, chunk.tag));
    if (keep.length === 0 && rescheduled[0]) armStarted(audioContext, rescheduled[0]);
  };

  const detachInput = () => {
    stream?.getAudioTracks().forEach(track=>{track.enabled=false;});
    if (processor) processor.onaudioprocess = null;
    source?.disconnect();
    processor?.disconnect();
    mute?.disconnect();
    source = undefined;
    processor = undefined;
    mute = undefined;
    currentInputLevel = 0;
  };

  const closeInput = () => {
    inputGeneration += 1;
    detachInput();
    for (const track of stream?.getTracks() ?? []) {
      track.onended = null;
      track.stop();
    }
    stream = undefined;
  };

  return {
    async prepare() {
      context ??= new AudioContext();
      await context.resume();
      const output=devicePreferences().speaker;
      if(output){
        const sink=context as AudioContext & {setSinkId?:(id:string)=>Promise<void>};
        if(!sink.setSinkId)throw Error("This audio device cannot be selected. Choose Windows default.");
        await sink.setSinkId(output);
      }
    },
    async requestMicrophone() {
      if (stream?.getAudioTracks().some((track) => track.readyState === 'live')) return;
      const generation = inputGeneration;
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new DOMException('Microphone capture is unavailable in this browser.', 'NotSupportedError');
      }
      const input=devicePreferences().microphone;
      const audioStream = await navigator.mediaDevices.getUserMedia({ audio:input?{deviceId:{exact:input}}:true });
      if (generation !== inputGeneration) {
        // Voice ended while the permission prompt was open: discard the late grant immediately.
        for (const track of audioStream.getTracks()) track.stop();
        throw new DOMException('Voice stopped', 'AbortError');
      }
      stream = audioStream;
      for (const track of audioStream.getAudioTracks()) {
        track.enabled=false;
        track.onended = () => {
          if (stream !== audioStream) return;
          closeInput();
          inputEnded();
        };
      }
    },
    async open(sendAudio) {
      const audioContext = context;
      const audioStream = stream;
      if (!audioContext || audioContext.state === 'closed') throw new Error('Audio is not ready.');
      if (!audioStream) throw new Error('Microphone is not available.');
      detachInput();
      source = audioContext.createMediaStreamSource(audioStream);
      processor = audioContext.createScriptProcessor(4096, 1, 1);
      mute = audioContext.createGain();
      mute.gain.value = 0;
      processor.onaudioprocess = (event) => {
        event.outputBuffer.getChannelData(0).fill(0);
        if (muted) {
          currentInputLevel = 0;
          return;
        }
        const input = event.inputBuffer.getChannelData(0);
        if (input.length === 0) return;
        currentInputLevel = rms(input);
        const outputLength = Math.floor(input.length * SAMPLE_RATE / audioContext.sampleRate);
        const pcm = new Uint8Array(outputLength * 2);
        const view = new DataView(pcm.buffer);
        for (let index = 0; index < outputLength; index += 1) {
          const position = index * audioContext.sampleRate / SAMPLE_RATE;
          const before = Math.floor(position);
          const after = Math.min(before + 1, input.length - 1);
          const fraction = position - before;
          const sample = Math.max(-1, Math.min(1,
            (input[before] ?? 0) + ((input[after] ?? 0) - (input[before] ?? 0)) * fraction));
          view.setInt16(index * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
        }
        let binary = '';
        for (const byte of pcm) binary += String.fromCharCode(byte);
        sendAudio(btoa(binary));
      };
      audioStream.getAudioTracks().forEach(track=>{track.enabled=!muted;});
      source.connect(processor);
      processor.connect(mute);
      mute.connect(audioContext.destination);
    },
    detachInput,
    play(encoded, tag) {
      if (!context) return;
      let binary: string;
      try { binary = atob(encoded); } catch { return; }
      const byteLength = binary.length - (binary.length % 2);
      if (!byteLength) return;
      const pcm = new DataView(new ArrayBuffer(byteLength));
      for (let index = 0; index < byteLength; index += 1) {
        pcm.setUint8(index, binary.charCodeAt(index));
      }
      const buffer = context.createBuffer(1, byteLength / 2, SAMPLE_RATE);
      const samples = buffer.getChannelData(0);
      for (let index = 0; index < samples.length; index += 1) {
        samples[index] = pcm.getInt16(index * 2, true) / 0x8000;
      }
      const wasIdle = queue.length === 0;
      const chunk = schedule(context, buffer, tag);
      if (wasIdle) armStarted(context, chunk);
    },
    stopPlayback,
    drop,
    tags: () => new Set(queue.flatMap(chunk => (chunk.tag === undefined ? [] : [chunk.tag]))),
    hasPlayback: () => queue.length > 0,
    setPlaybackStartedHandler(handler) {
      playbackStarted = handler;
    },
    setPlaybackEndedHandler(handler) {
      playbackEnded = handler;
    },
    setReplyEndedHandler(handler) {
      replyEnded = handler;
    },
    setInputEndedHandler(handler) {
      inputEnded = handler;
    },
    playbackLevel() {
      if (!playbackOutput || !playbackSamples || queue.length === 0) return 0;
      playbackOutput.getFloatTimeDomainData(playbackSamples);
      return rms(playbackSamples);
    },
    inputLevel: () => (processor && !muted ? currentInputLevel : 0),
    captureSuspended() {
      if (!processor || muted) return undefined;
      const live = (stream?.getAudioTracks() ?? []).filter(track => track.readyState === 'live');
      if (live.length === 0 || live.some(track => typeof track.muted !== 'boolean')) return undefined;
      return live.every(track => track.muted);
    },
    setMuted(value) {
      muted = value;
      stream?.getAudioTracks().forEach(track=>{track.enabled=!muted&&!!processor;});
      if (muted) currentInputLevel = 0;
    },
    closeInput,
    dispose() {
      closeInput();
      stopPlayback();
      unsubscribeVolume?.();
      unsubscribeVolume = undefined;
      playbackOutput?.disconnect();
      playbackGain?.disconnect();
      playbackOutput = undefined;
      playbackGain = undefined;
      playbackSamples = undefined;
      if (context) void context.close();
      context = undefined;
    },
  };
}
