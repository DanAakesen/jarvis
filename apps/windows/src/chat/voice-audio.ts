// Uses the same 24 kHz PCM capture and queued playback as the Jarvis web client.
import { devicePreferences } from "../ui/device-preferences";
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
  play(audio: string): void;
  stopPlayback(): void;
  hasPlayback(): boolean;
  setPlaybackStartedHandler(handler: () => void): void;
  setPlaybackEndedHandler(handler: () => void): void;
  setInputEndedHandler(handler: () => void): void;
  /** RMS level of decoded audio that is audible right now (0 when nothing is playing). */
  playbackLevel(): number;
  /** RMS level of the live, unmuted microphone input (0 when detached or muted). */
  inputLevel(): number;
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
  let playbackSamples: Float32Array<ArrayBuffer> | undefined;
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
  let inputEnded = () => {};
  const playing = new Set<AudioBufferSourceNode>();
  const startTimers = new Set<ReturnType<typeof setTimeout>>();

  const stopPlayback = () => {
    playbackGeneration += 1;
    for (const timer of startTimers) clearTimeout(timer);
    startTimers.clear();
    for (const sourceNode of playing) {
      try { sourceNode.stop(); } catch { /* Playback may have ended already. */ }
    }
    playing.clear();
    scheduledUntil = context?.currentTime ?? 0;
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
    play(encoded) {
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
      if (!playbackOutput) {
        playbackOutput = context.createAnalyser();
        playbackOutput.fftSize = 1024;
        playbackOutput.connect(context.destination);
        playbackSamples = new Float32Array(playbackOutput.fftSize);
      }
      const sourceNode = context.createBufferSource();
      sourceNode.buffer = buffer;
      sourceNode.connect(playbackOutput);
      const generation = playbackGeneration;
      sourceNode.onended = () => {
        if (generation !== playbackGeneration) return;
        playing.delete(sourceNode);
        if (playing.size === 0) playbackEnded();
      };
      const wasIdle = playing.size === 0;
      const startAt = Math.max(context.currentTime, scheduledUntil);
      sourceNode.start(startAt);
      scheduledUntil = startAt + buffer.duration;
      playing.add(sourceNode);
      if (wasIdle) {
        // A received chunk is not audible yet: report speaking when its scheduled start arrives.
        const timer = setTimeout(() => {
          startTimers.delete(timer);
          if (generation === playbackGeneration && playing.has(sourceNode)) playbackStarted();
        }, Math.max(0, (startAt - context.currentTime) * 1000));
        startTimers.add(timer);
      }
    },
    stopPlayback,
    hasPlayback: () => playing.size > 0,
    setPlaybackStartedHandler(handler) {
      playbackStarted = handler;
    },
    setPlaybackEndedHandler(handler) {
      playbackEnded = handler;
    },
    setInputEndedHandler(handler) {
      inputEnded = handler;
    },
    playbackLevel() {
      if (!playbackOutput || !playbackSamples || playing.size === 0) return 0;
      playbackOutput.getFloatTimeDomainData(playbackSamples);
      return rms(playbackSamples);
    },
    inputLevel: () => (processor && !muted ? currentInputLevel : 0),
    setMuted(value) {
      muted = value;
      stream?.getAudioTracks().forEach(track=>{track.enabled=!muted&&!!processor;});
      if (muted) currentInputLevel = 0;
    },
    closeInput,
    dispose() {
      closeInput();
      stopPlayback();
      playbackOutput?.disconnect();
      playbackOutput = undefined;
      playbackSamples = undefined;
      if (context) void context.close();
      context = undefined;
    },
  };
}
