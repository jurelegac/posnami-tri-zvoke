// Snemalnik brez izgub: iz zvočne niti pobira surove vzorce (Float32) in jih v kosih
// pošilja glavni niti. Uporablja se za mikrofon (mono) in za izvoz ritma (stereo).
class PcmTap extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.channels = options.processorOptions.channels;
    this.recording = false;
    this.reset();
    this.port.onmessage = (e) => {
      if (e.data === "start") {
        this.reset();
        this.recording = true;
      } else if (e.data === "stop") {
        this.recording = false;
        this.flush();
        this.port.postMessage({ done: true });
      }
    };
  }

  reset() {
    this.parts = Array.from({ length: this.channels }, () => []);
    this.length = 0;
  }

  flush() {
    if (!this.length) return;
    const chunk = this.parts.map((parts) => {
      const out = new Float32Array(this.length);
      let offset = 0;
      for (const p of parts) { out.set(p, offset); offset += p.length; }
      return out;
    });
    this.port.postMessage({ chunk }, chunk.map((a) => a.buffer));
    this.reset();
  }

  process(inputs) {
    const input = inputs[0];
    if (this.recording && input && input.length) {
      for (let c = 0; c < this.channels; c++) this.parts[c].push((input[c] || input[0]).slice());
      this.length += input[0].length;
      if (this.length >= 16384) this.flush();
    }
    return true;
  }
}

registerProcessor("pcm-tap", PcmTap);
