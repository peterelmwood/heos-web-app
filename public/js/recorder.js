/**
 * Microphone recording straight to WAV.
 *
 * `MediaRecorder` would be less code, but it produces WebM/Opus or fragmented
 * MP4 depending on the browser, and HEOS speakers play neither from a URL. PCM
 * in a WAV container is the one thing every model accepts, so the samples are
 * captured raw and the 44-byte header is written here.
 */

/**
 * Whether this page may record at all.
 *
 * Browsers only expose the microphone to secure contexts: https, or http on
 * localhost. A phone opening the app by LAN address over plain http is not
 * one, and no permission prompt can change that.
 */
export function recordingSupport() {
  if (!window.isSecureContext) return { ok: false, reason: 'insecure' };
  if (!navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode) return { ok: false, reason: 'unsupported' };
  return { ok: true };
}

/** Encode mono float samples as 16-bit PCM WAV. */
export function encodeWav(chunks, sampleRate) {
  const length = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const view = new DataView(new ArrayBuffer(44 + length * 2));
  const ascii = (offset, text) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + length * 2, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, 'data');
  view.setUint32(40, length * 2, true);

  let offset = 44;
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i += 1, offset += 2) {
      const sample = Math.max(-1, Math.min(1, chunk[i]));
      view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
    }
  }
  return new Blob([view], { type: 'audio/wav' });
}

export class Recorder {
  constructor() {
    this.context = null;
    this.stream = null;
    this.chunks = [];
    this.samples = 0;
  }

  get recording() {
    return Boolean(this.context);
  }

  /**
   * Ask for the microphone and start capturing.
   *
   * @param {object} options
   * @param {number} options.maxSeconds stop automatically at this length
   * @param {(seconds: number, level: number) => void} [options.onProgress] level is 0–1
   * @param {() => void} [options.onLimit] called when `maxSeconds` is reached
   */
  async start({ maxSeconds, onProgress, onLimit }) {
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    });
    try {
      this.context = new AudioContext();
      await this.context.audioWorklet.addModule('/js/recorder-worklet.js');
    } catch (err) {
      this.#release();
      throw err;
    }

    this.chunks = [];
    this.samples = 0;
    const limit = maxSeconds * this.context.sampleRate;
    let hitLimit = false;

    const source = this.context.createMediaStreamSource(this.stream);
    const node = new AudioWorkletNode(this.context, 'announce-recorder');
    node.port.onmessage = ({ data }) => {
      if (hitLimit || !this.context) return;
      this.chunks.push(data);
      this.samples += data.length;
      let peak = 0;
      for (let i = 0; i < data.length; i += 1) peak = Math.max(peak, Math.abs(data[i]));
      onProgress?.(this.samples / this.context.sampleRate, peak);
      if (this.samples >= limit) {
        hitLimit = true;
        onLimit?.();
      }
    };
    source.connect(node);
    node.connect(this.context.destination);
  }

  /** Stop and return the recording, or null if nothing was captured. */
  async stop() {
    if (!this.context) return null;
    const sampleRate = this.context.sampleRate;
    const { chunks, samples } = this;
    await this.#release();
    if (!samples) return null;
    return { blob: encodeWav(chunks, sampleRate), seconds: samples / sampleRate };
  }

  async cancel() {
    await this.#release();
  }

  async #release() {
    for (const track of this.stream?.getTracks() ?? []) track.stop();
    this.stream = null;
    const context = this.context;
    this.context = null;
    this.chunks = [];
    this.samples = 0;
    await context?.close().catch(() => {});
  }
}
