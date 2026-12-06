/**
 * Audio worklet that hands raw microphone samples to the page.
 *
 * Runs on the audio rendering thread. It writes nothing to its output, so it
 * can be connected to the destination (which keeps the graph running) without
 * the speaker hearing themselves.
 */
class AnnounceRecorder extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0]?.[0];
    // The engine reuses this buffer for the next block, so send a copy.
    if (channel?.length) this.port.postMessage(channel.slice());
    return true;
  }
}

registerProcessor('announce-recorder', AnnounceRecorder);
