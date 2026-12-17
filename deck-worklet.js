// Gramofonska plošča: bere zvok naprej in nazaj pri poljubni hitrosti.
// Motor vrti ploščo s hitrostjo 1. Ko jo prst drži, položaj zvoka mehko sledi prstu,
// zato je hiter gib višji ton, gib nazaj predvaja nazaj, mirujoč prst pa utihne.
const FOLLOW_SEC = 0.02;    // kako tesno zvok sledi prstu (manj = hitreje, a bolj grobo)
const MOTOR_SEC = 0.06;     // zagon plošče, ko prst spusti
const BRAKE_SEC = 0.18;     // zaustavitev, ko se motor izklopi
const MAX_SPEED = 12;
const REPORT_BLOCKS = 4;    // kako pogosto sporoči položaj za sliko (4 × 128 vzorcev)

class Deck extends AudioWorkletProcessor {
  constructor() {
    super();
    this.data = null;
    this.ratio = 1;          // vzorcev posnetka na vzorec izhoda
    this.pos = 0;            // v vzorcih posnetka, brez ovijanja
    this.target = 0;
    this.speed = 0;
    this.motor = false;
    this.held = false;
    this.env = 0;            // kratka zatemnitev pred skokom, da ni klika
    this.jump = null;
    this.blocks = 0;
    this.port.onmessage = ({ data: m }) => {
      if (m.type === "load") this.jump = () => { this.data = m.data; this.ratio = m.sr / sampleRate; this.pos = this.target = 0; };
      if (m.type === "clear") this.jump = () => { this.data = null; this.pos = this.target = 0; };
      if (m.type === "cue") this.jump = ((load) => () => { load?.(); this.pos = this.target = 0; })(this.jump);
      if (m.type === "motor") this.motor = m.on;
      if (m.type === "hold") { this.held = true; this.target = this.pos; }
      if (m.type === "move") this.target += m.sec * sampleRate * this.ratio;
      if (m.type === "release") this.held = false;
    };
  }

  // Kubična interpolacija (Hermite): med vzorci ni šuma in prasketanja.
  read(pos) {
    const d = this.data, n = d.length;
    const i = Math.floor(pos), f = pos - i;
    const at = (k) => d[((k % n) + n) % n];
    const a = at(i - 1), b = at(i), c = at(i + 1), e = at(i + 2);
    const c1 = 0.5 * (c - a);
    const c2 = a - 2.5 * b + 2 * c - 0.5 * e;
    const c3 = 0.5 * (e - a) + 1.5 * (b - c);
    return ((c3 * f + c2) * f + c1) * f + b;
  }

  process(_, outputs) {
    const out = outputs[0][0];
    if (!this.motor && !this.held && !this.jump && Math.abs(this.speed) < 1e-4) { this.speed = 0; return true; }   // miruje
    const follow = FOLLOW_SEC * sampleRate;
    const kFollow = 4 / follow;                         // kritično dušeno: brez nihanja okrog prsta
    const kMotor = 1 / ((this.motor ? MOTOR_SEC : BRAKE_SEC) * sampleRate);
    const kEnv = 1 / (0.003 * sampleRate);
    for (let i = 0; i < out.length; i++) {
      if (this.jump) {
        this.env -= kEnv;
        if (this.env <= 0) { this.env = 0; this.jump(); this.jump = null; }
      } else if (this.env < 1) this.env = Math.min(1, this.env + kEnv);

      if (this.held) {
        const want = (this.target - this.pos) / this.ratio / follow;
        this.speed += (Math.max(-MAX_SPEED, Math.min(MAX_SPEED, want)) - this.speed) * kFollow;
      } else {
        this.speed += ((this.motor ? 1 : 0) - this.speed) * kMotor;
      }
      this.pos += this.speed * this.ratio;
      // počasna plošča je tišja, mirujoča pa tiha (kot igla v utoru)
      out[i] = this.data ? this.read(this.pos) * this.env * Math.min(1, Math.abs(this.speed) * 5) : 0;
    }
    if (++this.blocks >= REPORT_BLOCKS) {
      this.blocks = 0;
      this.port.postMessage({ sec: this.pos / this.ratio / sampleRate, speed: this.speed });
    }
    return true;
  }
}

registerProcessor("deck", Deck);
