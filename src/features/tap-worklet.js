// Hands microphone audio to the encoder in 20 ms frames (960 samples at 48 kHz).
class Tap extends AudioWorkletProcessor {
  frame = new Float32Array(960);
  length = 0;

  process([input]) {
    for (const sample of input[0] ?? []) {
      this.frame[this.length++] = sample;
      if (this.length === this.frame.length) {
        this.port.postMessage(this.frame.slice());
        this.length = 0;
      }
    }
    return true;
  }
}
registerProcessor('tap', Tap);
