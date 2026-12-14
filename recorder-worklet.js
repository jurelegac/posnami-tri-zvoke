// Snemalnik brez izgub: iz zvočne niti pobira surove vzorce (Float32) in jih v kosih
// pošilja glavni niti. Uporablja se za mikrofon (mono) in za izvoz ritma (stereo).
// Mikrofon ima "pre-roll": dokler ne snema, hrani zadnjih nekaj desetink sekunde, ki jih ob
// začetku snemanja doda na začetek – tako se začetek zvoka nikoli ne odreže.
class PcmTap extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.channels = options.processorOptions.channels;
    this.recording = false;
    this.ringSize = options.processorOptions.preRoll || 0;
    this.ring = Array.from({ length: this.channels }, () => new Float32Array(this.ringSize));
    this.ringPos = 0;
    this.ringFill = 0;
    this.reset();
    this.port.onmessage = (e) => {
      if (e.data === "start") {
        this.reset();
        this.takeRing();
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

  takeRing() {
    if (!this.ringFill) return;
    const start = (this.ringPos - this.ringFill + this.ringSize) % this.ringSize;
    for (let c = 0; c < this.channels; c++) {
      const out = new Float32Array(this.ringFill);
      for (let i = 0; i < this.ringFill; i++) out[i] = this.ring[c][(start + i) % this.ringSize];
      this.parts[c].push(out);
    }
    this.length += this.ringFill;
    this.ringFill = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input.length) {      // mikrofon zaprt: pre-roll izprazni
      this.ringFill = 0;
      return true;
    }
    if (!this.recording && this.ringSize) {
      const n = input[0].length;
      for (let c = 0; c < this.channels; c++) {
        const src = input[c] || input[0];
        for (let i = 0; i < n; i++) this.ring[c][(this.ringPos + i) % this.ringSize] = src[i];
      }
      this.ringPos = (this.ringPos + n) % this.ringSize;
      this.ringFill = Math.min(this.ringSize, this.ringFill + n);
    }
    if (this.recording) {
      for (let c = 0; c < this.channels; c++) this.parts[c].push((input[c] || input[0]).slice());
      this.length += input[0].length;
      if (this.length >= 16384) this.flush();
    }
    return true;
  }
}

registerProcessor("pcm-tap", PcmTap);
