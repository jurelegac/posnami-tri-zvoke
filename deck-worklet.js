// Gramofonska plošča: bere zvok naprej in nazaj pri poljubni hitrosti.
// Motor predvaja zvok z naravno višino, zanka (loop) pa je dolga celo število dob, zato se
// ponavlja v taktu. Začetek zanke potrdi še skupna ura ("sync"), da se plošča po praskanju ujame z ritmom.
// Ko ploščo drži prst, položaj zvoka mehko sledi prstu: hiter gib je višji ton, gib nazaj
// predvaja nazaj, mirujoč prst utihne. Vsi položaji so v sekundah zvoka.
const FOLLOW_SEC = 0.02;    // kako tesno zvok sledi prstu (manj = hitreje, a bolj grobo)
const MOTOR_SEC = 0.06;     // zagon plošče, ko prst spusti
const BRAKE_SEC = 0.18;     // zaustavitev, ko se motor izklopi
const HAND_TURN_SEC = 1.8;  // koliko zvoka je v enem obratu z roko (kot LP pri 33⅓), enako v app.js
const MAX_SPEED = 12;
const EDGE_SEC = 0.003;     // zatemnitev pred skokom in na koncu zanke, da ni klika
const SYNC_TOL_SEC = 0.002; // manjšega odmika od takta ne popravlja
const ANGLE_SEC = 0.3;      // v tem času se pika po praskanju vrne na svoje mesto
const REPORT_BLOCKS = 4;    // kako pogosto sporoči kot za sliko (4 × 128 vzorcev)

const mod = (a, n) => ((a % n) + n) % n;

class Deck extends AudioWorkletProcessor {
  constructor() {
    super();
    this.data = null;
    this.sr = sampleRate;
    this.loop = 2;           // dolžina zanke
    this.turn = 4;           // trajanje obrata, ko vrti motor
    this.pos = 0;
    this.target = 0;
    this.speed = 0;
    this.angle = 0;          // v obratih
    this.angleOff = 0;
    this.motor = false;
    this.held = false;
    this.waiting = false;    // naložen zvok čaka na začetek dobe
    this.env = 1;
    this.jumps = [];         // skoki, ki se zgodijo v tišini med zatemnitvijo
    this.syncs = [];
    this.blocks = 0;
    this.port.onmessage = ({ data: m }) => this.on(m);
  }

  on(m) {
    if (m.type === "load") {
      this.jumps.push(() => {
        this.data = m.data;
        this.sr = m.sr;
        if (!m.keep) { this.pos = this.target = 0; this.waiting = m.wait && !this.held; }
      });
      if (!m.keep) this.syncs = [];
    }
    if (m.type === "clear") { this.jumps.push(() => { this.data = null; this.pos = this.target = 0; this.waiting = false; }); }
    if (m.type === "cue") {
      this.syncs = [];       // cue velja takoj, že napovedan začetek odpade
      this.jumps.push(() => { this.pos = this.target = 0; this.waiting = false; });
    }
    if (m.type === "tempo") {
      const set = (p) => { this.target += p - this.pos; this.pos = p; this.loop = m.loop; };
      const p = mod(this.pos, this.loop);
      if (p < m.loop) set(p);
      else this.jumps.push(() => set(mod(this.pos, m.loop)));
      this.turn = m.turn;
    }
    if (m.type === "sync") this.syncs.push(m);
    if (m.type === "wait") { this.syncs = []; this.waiting = !this.held; }
    if (m.type === "free") { this.syncs = []; this.waiting = false; }
    if (m.type === "motor") this.motor = m.on;
    if (m.type === "hold") { this.held = true; this.waiting = false; this.target = this.pos; }
    if (m.type === "move") this.target += m.sec;
    if (m.type === "release") this.held = false;
  }

  // Začetek zanke po skupni uri ob času m.time.
  sync(m, now) {
    if (this.held) return;
    this.angleOff = mod(m.angle - this.angle + 0.5, 1) - 0.5;
    if (this.waiting) {
      this.waiting = false;
      this.pos = this.target = now - m.time;
      return;
    }
    const off = mod(this.pos + this.loop / 2, this.loop) - this.loop / 2;
    if (Math.abs(off) < SYNC_TOL_SEC) return;
    this.jumps.push((t) => { this.pos = this.target = t - m.time; });
  }

  // Kubična interpolacija (Hermite): med vzorci ni šuma in prasketanja. Zunaj posnetka je tišina.
  read(sec) {
    const d = this.data, x = sec * this.sr;
    const i = Math.floor(x), f = x - i;
    if (i > d.length) return 0;
    const a = d[i - 1] || 0, b = d[i] || 0, c = d[i + 1] || 0, e = d[i + 2] || 0;
    const c1 = 0.5 * (c - a);
    const c2 = a - 2.5 * b + 2 * c - 0.5 * e;
    const c3 = 0.5 * (e - a) + 1.5 * (b - c);
    return ((c3 * f + c2) * f + c1) * f + b;
  }

  process(_, outputs) {
    const out = outputs[0][0];
    const idle = !this.motor && !this.held && Math.abs(this.speed) < 1e-4;
    if (idle) {                                         // miruje: skoke opravi takoj
      this.speed = 0;
      this.syncs = [];
      while (this.jumps.length) this.jumps.shift()(currentTime);
      return true;
    }
    const dt = 1 / sampleRate;
    const kFollow = 4 * dt / FOLLOW_SEC;                // kritično dušeno: brez nihanja okrog prsta
    const kMotor = dt / (this.motor ? MOTOR_SEC : BRAKE_SEC);
    const kEnv = dt / EDGE_SEC;
    const kAngle = dt / ANGLE_SEC;
    for (let i = 0; i < out.length; i++) {
      const now = currentTime + i * dt;
      while (this.syncs.length && now >= this.syncs[0].time) this.sync(this.syncs.shift(), now);
      if (this.jumps.length) {
        this.env -= kEnv;
        if (this.env <= 0) { this.env = 0; while (this.jumps.length) this.jumps.shift()(now); }
      } else if (this.env < 1) this.env = Math.min(1, this.env + kEnv);

      if (this.held) {
        const want = (this.target - this.pos) / FOLLOW_SEC;
        this.speed += (Math.max(-MAX_SPEED, Math.min(MAX_SPEED, want)) - this.speed) * kFollow;
        this.angle += this.speed * dt / HAND_TURN_SEC;
      } else {
        this.speed += ((this.motor ? 1 : 0) - this.speed) * kMotor;
        const fix = this.angleOff * kAngle;
        this.angleOff -= fix;
        this.angle += this.speed * dt / this.turn + fix;
      }
      if (this.waiting) { out[i] = 0; continue; }
      this.pos += this.speed * dt;
      if (!this.data) { out[i] = 0; continue; }
      const p = mod(this.pos, this.loop);
      // počasna plošča je tišja, mirujoča pa tiha (kot igla v utoru)
      out[i] = this.read(p) * this.env * Math.min(1, Math.abs(this.speed) * 5) * Math.min(1, (this.loop - p) / EDGE_SEC);
    }
    if (++this.blocks >= REPORT_BLOCKS) {
      this.blocks = 0;
      this.port.postMessage({ angle: this.angle, speed: this.speed, pos: mod(this.pos, this.loop) });
    }
    return true;
  }
}

registerProcessor("deck", Deck);
