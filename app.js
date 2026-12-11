// Posnami tri zvoke – ritmični vzorčevalnik za otroke.
//
// Zgradba je kot v Abletonu: vsak posneti zvok je svoj kanal
//   glasovi (vzorec + ADSR) → filter → pošast → robot → vesolje → odmev → feedback → glasnost → master
// in vsak kanal ima še "send" v skupen return kanal z dvorano (reverb).
// Na koncu je master z limiterjem, zato skupni zvok nikoli ne popači.
// Vse nastavitve veljajo samo za izbran zvok; ostala dva se ne spremenita.
//
// Knjižnice: Tone.js (zvok), webaudio-controls (gumbi, drsniki). MIDI: Web MIDI API brskalnika.

const Tone = window.Tone;

// ================= Nastavitve =================
const DESIGN = { w: 320, h: 755 };      // velikost okvirja v Figmi
const MAX_REC_SEC = 3;                  // najdaljši posnetek
const STEPS = 8;
const BPM = { min: 30, max: 240, def: 30 };
const DEFAULT_DIV = 4;                  // 1/4
const OCTAVES = 3;                      // C1 … C7, začne pri C4
const MAX_VOICES = 8;                   // največ hkratnih glasov na kanal
const MIDI_ROOT = 60;                   // tipka C4 = originalna višina posnetka
const FADER_UNITY = 0.8;                // položaj drsnika za 0 dB (nad tem do +4 dB, kot v Abletonu)
const GRID = { left: 14, colGap: 38, dotTops: [253, 313, 373], volTops: [230, 286, 347] };
const NAMES = ["krog", "trikotnik", "kvadrat"];

// Vrtljivi gumbi izbranega zvoka. ADSR časi so eksponentni (kot v Abletonovem Simplerju).
const KNOBS = {
  attack:   { def: 0,    min: 0.001, max: 2 },
  decay:    { def: 0.5,  min: 0.005, max: 4 },
  sustain:  { def: 1 },
  release:  { def: 0.35, min: 0.005, max: 8 },
  pitch:    { def: 0 },                // poltoni -12 … +12
  filter:   { def: 0 },                // -1 lowpass … 0 brez … +1 highpass
  feedback: { def: 0 },                // 0 … 1
};
const expTime = (v, k) => k.min * Math.pow(k.max / k.min, v);

// Efekti: koliko "wet" ob vklopu (nazaj ni efekt v verigi, ampak obrnjen posnetek)
const FX_WET = { posast: 1, robot: 1, vesolje: 0.7, odmev: 0.35, dvorana: 0.55 };
const EFFECTS = ["odmev", "dvorana", "robot", "vesolje", "nazaj", "posast"];

// ================= Master in skupna dvorana =================
const transport = Tone.getTransport();
// Sekvencer načrtuje 200 ms vnaprej (kot medpomnilnik v Abletonu): kratki zastoji telefona
// (odpiranje mikrofona, obdelava posnetka) ne zamaknejo ritma. Dotiki in MIDI igrajo takoj.
Tone.getContext().lookAhead = 0.2;
// Limiter ujame glasnost, mehki clipper za njim še hitre vrhove, ki jih limiter ne ujame.
// Rezultat nikoli ne preseže 0 dBFS – tudi v izvoženem WAV.
const clipper = new Tone.WaveShaper((x) => {
  const a = Math.abs(x), knee = 0.85;
  return a <= knee ? x : Math.sign(x) * (knee + (1 - knee) * Math.tanh((a - knee) / (1 - knee)));
}, 4096).toDestination();
const limiter = new Tone.Limiter(-1).connect(clipper);
// "gate" ob stopu utiša tudi repke odmevov; masterBus ima rezervo za tri hkratne zvoke
const gate = new Tone.Gain(1).connect(limiter);
const masterBus = new Tone.Gain(0.8).connect(gate);
const reverb = new Tone.Reverb({ decay: 3.2, preDelay: 0.025, wet: 1 }).connect(masterBus);
const reverbIn = new Tone.Filter(220, "highpass").connect(reverb); // brez blata v nizkih tonih

// ================= Gradniki efektov =================
// Poveže zaporedje vozlišč; podpira Tone vozlišča in naše sestavljene efekte ({input, output}).
function link(...nodes) {
  for (let i = 0; i < nodes.length - 1; i++) {
    const to = nodes[i + 1];
    nodes[i].connect(to instanceof Tone.ToneAudioNode ? to : to.input);
  }
}

// Vklopljiv efekt: suh signal gre mimo, obdelan skozi verigo; "wet" ju mehko meša.
function switchable(chain) {
  const input = new Tone.Gain();
  const mix = new Tone.CrossFade(0);
  input.connect(mix.a);
  input.chain(...chain, mix.b);
  return { input, wet: mix.fade, connect: (n) => mix.connect(n) };
}

// Robot: obročna modulacija (glas × sinus 50 Hz) + kratek resonančni odmev = kovinski glas.
function makeRobot() {
  const ring = new Tone.Gain(0);
  new Tone.Oscillator(50, "sine").start().connect(ring.gain);
  const comb = new Tone.FeedbackCombFilter({ delayTime: 0.011, resonance: 0.55 });
  return switchable([ring, comb, new Tone.Gain(0.95)]);
}

// Pošast: 9 poltonov nižje, rahlo hripavo, poudarjeni nizki toni.
function makeMonster() {
  return switchable([
    new Tone.PitchShift({ pitch: -9, windowSize: 0.09 }),
    new Tone.Distortion({ distortion: 0.35, oversample: "2x" }),
    new Tone.EQ3({ low: 6, mid: 0, high: -8 }),
    new Tone.Filter(2800, "lowpass"),
  ]);
}

// Feedback: zanka zakasnitve (kot Abletonov Echo). Znotraj zanke sta filter in mehko
// nasičenje, zato se zvok pri velikem feedbacku nalaga in "poje", nikoli pa ne eksplodira.
function makeFeedback() {
  const input = new Tone.Gain();
  const output = new Tone.Gain();
  const send = new Tone.Gain(0);
  const delay = new Tone.Delay({ delayTime: 0.375, maxDelay: 2 });
  const sat = new Tone.WaveShaper((x) => Math.tanh(x), 2048); // tihi signal ×1, glasen se mehko omeji
  const loop = new Tone.Gain(0);
  input.connect(output);                                   // suh signal
  // enopolna filtra: nikjer ne ojačata, zato zanka pri vsaki ponovitvi zagotovo potemni in utihne
  const hp = new Tone.OnePoleFilter(150, "highpass");
  const lp = new Tone.OnePoleFilter(3200, "lowpass");
  input.chain(send, delay, hp, lp, sat);
  sat.connect(loop);
  loop.connect(delay);                                     // zanka
  sat.connect(output);
  let amount = 0, muted = false;
  const apply = () => {
    const a = muted ? 0 : amount;
    send.gain.rampTo(Math.min(1, a * 1.4), 0.05);
    loop.gain.rampTo(0.92 * Math.sqrt(a), 0.05);           // pri 100 % dolgo, a vedno ugasne
  };
  return {
    input,
    delay,
    connect: (n) => output.connect(n),
    set(v) { amount = v; apply(); },
    mute(m) { muted = m; apply(); },                       // stop: zanka se izprazni
  };
}

// ================= Kanali =================
function makeTrack(r) {
  const input = new Tone.Gain();
  const hp = new Tone.Filter({ type: "highpass", frequency: 20, rolloff: -24, Q: 0.9 });
  const lp = new Tone.Filter({ type: "lowpass", frequency: 20000, rolloff: -24, Q: 0.9 });
  const fx = {
    posast: makeMonster(),
    robot: makeRobot(),
    vesolje: new Tone.Phaser({ frequency: 0.5, octaves: 4, baseFrequency: 300, wet: 0 }),
    odmev: new Tone.FeedbackDelay({ delayTime: 0.3, feedback: 0.38, maxDelay: 2, wet: 0 }),
  };
  const feedback = makeFeedback();
  const fader = new Tone.Gain(faderGain(FADER_UNITY));
  const reverbSend = new Tone.Gain(0).connect(reverbIn);
  link(input, hp, lp, fx.posast, fx.robot, fx.vesolje, fx.odmev, feedback, fader, masterBus);
  fader.connect(reverbSend);                               // post-fader send

  return {
    r, input, hp, lp, fx, feedback, fader, reverbSend,
    fwd: null, rev: null,                // posnetek naprej in obrnjen
    voices: [],                          // bazen glasov (ovojnic)
    held: new Map(),                     // MIDI tipke, ki so pritisnjene
    loop: null, step: 0, els: {},
    ...defaults(),
  };
}

function defaults() {
  const knobs = {};
  for (const k in KNOBS) knobs[k] = KNOBS[k].def;
  return {
    knobs,
    steps: Array(STEPS).fill(true),      // v dizajnu so vsi krogci sivi = vklopljeni
    div: DEFAULT_DIV,
    bpm: BPM.def,
    octave: 0,
    volume: FADER_UNITY,
    on: {},                              // vklopljeni efekti
  };
}

// Drsnik 0 … 1 → ojačanje; kvadratna krivulja, da tišanje zveni enakomerno.
function faderGain(v) {
  return Math.pow(v / FADER_UNITY, 2);
}

const tracks = [0, 1, 2].map(makeTrack);
let selected = 0;

// ================= Vzorčevalnik: glasovi z ovojnico ADSR =================
function rate(t, note) {
  const semis = t.knobs.pitch + 12 * t.octave + note - MIDI_ROOT;
  return Math.min(32, Math.max(1 / 32, Math.pow(2, semis / 12)));
}

// Prost glas iz bazena; če so vsi zasedeni, vzame najstarejšega (kot polifonija v Abletonu).
function takeVoice(t, time) {
  let v = t.voices.find((x) => !x.src);
  if (!v && t.voices.length < MAX_VOICES) {
    v = { env: new Tone.AmplitudeEnvelope({ attackCurve: "linear" }).connect(t.input), src: null, start: 0 };
    t.voices.push(v);
  }
  if (!v) {
    v = t.voices.reduce((a, b) => (a.start <= b.start ? a : b));
    v.src.stop(time);                    // kratek fadeOut, brez klika
    v.src = null;
  }
  return v;
}

// Zaigra posnetek kanala. duration = dolžina note (ritem: en korak); brez nje drži do release().
function trigger(t, time, { note = MIDI_ROOT, velocity = 1, duration } = {}) {
  const buf = t.on.nazaj ? t.rev : t.fwd;
  if (!buf) return null;
  const v = takeVoice(t, time);
  const k = t.knobs;
  v.env.set({
    attack: expTime(k.attack, KNOBS.attack),
    decay: expTime(k.decay, KNOBS.decay),
    sustain: k.sustain,
    release: expTime(k.release, KNOBS.release),
  });
  const src = new Tone.ToneBufferSource({ url: buf, playbackRate: rate(t, note), fadeOut: 0.004 }).connect(v.env);
  src.onended = () => {
    src.dispose();
    if (v.src === src) v.src = null;
  };
  src.start(time);
  v.env.triggerAttack(time, velocity);
  v.src = src;
  v.note = note;
  v.start = time;
  if (duration != null) releaseVoice(v, time + duration);
  return v;
}

function releaseVoice(v, time) {
  if (!v.src) return;
  v.env.triggerRelease(time);
  v.src.stop(time + v.env.toSeconds(v.env.release) + 0.02);
}

function stopAll(t) {
  const now = Tone.immediate();
  t.voices.forEach((v) => { if (v.src) { v.env.triggerRelease(now); v.src.stop(now + 0.03); } });
  t.held.clear();
}

// Predogled (tap na lik, efekt, oktavo): cel posnetek z ovojnico.
function preview(t) {
  const buf = t.on.nazaj ? t.rev : t.fwd;
  if (buf) trigger(t, Tone.immediate(), { duration: buf.duration / rate(t, MIDI_ROOT) });
}

// ================= Sekvencer =================
// Vsak kanal ima svojo zanko: korak traja (60 / bpm) × (4 / delitev) sekund.
const stepSeconds = (t) => (60 / t.bpm) * (4 / t.div);

function updateTiming(t) {
  const s = stepSeconds(t);
  t.loop.interval = s;
  // odmev in feedback sledita tempu kanala (1/2 in 3/4 koraka)
  t.fx.odmev.delayTime.rampTo(Math.min(1.9, Math.max(0.05, s / 2)), 0.1);
  t.feedback.delay.delayTime.rampTo(Math.min(1.9, Math.max(0.05, s * 0.75)), 0.1);
}

tracks.forEach((t) => {
  t.loop = new Tone.Loop((time) => {
    const s = t.step;
    t.step = (s + 1) % STEPS;
    if (t.pending) swapSound(t, time);   // kvantizirano: nov zvok nastopi točno na korak
    const play = !!t.fwd && t.steps[s];
    if (play) trigger(t, time, { duration: stepSeconds(t) * 0.98 });
    Tone.getDraw().schedule(() => showStep(t, s, play), time);
  }, stepSeconds(t)).start(0);
  updateTiming(t);
});

// Zamenjava zvoka (kot "launch quantization" v Abletonu): nov posnetek čaka na naslednji
// korak kanala. Glasovi, ki že zvenijo, se izzvenijo s starim zvokom – brez reza in klika.
function swapSound(t, time) {
  const bufs = t.pending;
  t.pending = null;
  t.fwd = bufs.fwd;
  t.rev = bufs.rev;
  Tone.getDraw().schedule(() => {
    shapeEls[t.r].classList.add("has-sound");
    refreshRows();
  }, time);
}

function queueSound(r, bufs) {
  const t = tracks[r];
  t.pending = bufs;
  // ritem stoji (stop ali še ni zagnan) → takoj
  if (transport.state !== "started") swapSound(t, Tone.immediate());
}

// ================= Snemanje brez izgub (AudioWorklet) =================
// Mikrofon in izvoz ritma snemamo kot surove vzorce – brez stiskanja (opus/aac), ki ga
// uporablja brskalnikov MediaRecorder. Zato je posnetek čist in WAV res nestisnjen.
let micTap = null, mixTap = null, tapsReady = null;
const silent = new Tone.Gain(0).toDestination();

function makeTap(channels) {
  const node = Tone.getContext().createAudioWorkletNode("pcm-tap", {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
    channelCount: channels,
    channelCountMode: "explicit",
    processorOptions: { channels },
  });
  Tone.connect(node, silent);          // vozlišče mora biti v grafu, da ga brskalnik obdeluje
  let parts = [];
  let finish = null;
  node.port.onmessage = (e) => {
    if (e.data.chunk) parts.push(e.data.chunk);
    if (e.data.done && finish) {
      const len = parts.reduce((n, p) => n + p[0].length, 0);
      const out = Array.from({ length: channels }, (_, c) => {
        const a = new Float32Array(len);
        let o = 0;
        for (const p of parts) { a.set(p[c], o); o += p[c].length; }
        return a;
      });
      parts = [];
      finish(out);
      finish = null;
    }
  };
  return {
    node,
    start() { parts = []; node.port.postMessage("start"); },
    stop() { return new Promise((res) => { finish = res; node.port.postMessage("stop"); }); },
  };
}

function loadTaps() {
  // Neposredno prek audioWorklet: Tone.addAudioWorkletModule naloži le svoj modul.
  tapsReady ??= Tone.getContext().rawContext.audioWorklet.addModule("recorder-worklet.js").then(() => {
    micTap = makeTap(1);
    mixTap = makeTap(2);
    Tone.connect(clipper, mixTap.node);
  });
  return tapsReady;
}
loadTaps().catch((err) => console.warn(err));

// ================= Elementi =================
const $ = (id) => document.getElementById(id);
const appEl = $("app");
const shapeEls = [0, 1, 2].map((i) => $("shape" + i));
const recTimer = $("recTimer");
const mixTimer = $("mixTimer");
const bpmSlider = $("bpm");
const bpmInput = $("bpmInput");
const mixBtn = $("mixRec");
const toastEl = $("toast");
const knobEls = Object.fromEntries(Object.keys(KNOBS).map((k) => [k, $(k)]));
const fxEls = [...document.querySelectorAll(".fx")];
const divEls = [...document.querySelectorAll(".div-btn")];

let toastTimer;
function toast(msg, ms = 2200) {
  toastEl.textContent = msg;
  toastEl.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove("show"), ms);
}

function needsSound() {
  if (!tracks[selected].fwd) toast("Najprej posnemi zvok");
}

// ================= Zvok: zagon, iPhone =================
// iPhone: "playback" predvaja glasno na zvočnik tudi pri tihem stikalu; med snemanjem "play-and-record".
function setAudioSession(type) {
  try { if (navigator.audioSession) navigator.audioSession.type = type; } catch {}
}

let micRec = null;   // { track, t0, timeout } med snemanjem zvoka
let micBusy = false; // med odpiranjem mikrofona ali obdelavo posnetka
let mixRec = null;   // { t0 } med snemanjem ritma
let mic = null;      // { stream, src } – odprt samo med snemanjem

// Surov mikrofon brez glasovne obdelave: brez odpravljanja odmeva, šumov in samodejne
// glasnosti. Glasovna obdelava v telefonu namreč utiša predvajanje (ducking) – ritem
// mora med snemanjem igrati enako glasno.
async function openMic() {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
  });
  const src = Tone.getContext().rawContext.createMediaStreamSource(stream);
  src.connect(micTap.node);            // mikrofon NI povezan na zvočnike
  mic = { stream, src };
}

function closeMic() {
  if (!mic) return;
  mic.src.disconnect();
  mic.stream.getTracks().forEach((tr) => tr.stop());
  mic = null;
}
let resetGen = 0;    // poveča se ob resetu; nedokončana snemanja se nato zavržejo
let stopped = false; // gumb stop: ritem stoji, dokler ga ne pritisneš znova

async function ensureAudio() {
  if (!micRec && !micBusy) setAudioSession("playback");
  if (Tone.getContext().state !== "running") await Tone.start();
  if (!stopped && transport.state !== "started") transport.start("+0.05");
}

document.addEventListener("pointerdown", () => { ensureAudio(); enableMidi(); }, { capture: true });
document.addEventListener("contextmenu", (e) => e.preventDefault());

// ================= Mreža: glasnost, koraki, pikica =================
const grid = $("grid");
tracks.forEach((t, r) => {
  const vol = document.createElement("webaudio-slider");
  vol.className = "vol";
  vol.style.top = GRID.volTops[r] + "px";
  Object.entries({
    min: 0, max: 1, step: 0.005, value: FADER_UNITY,
    width: 290, height: 17, knobwidth: 5, knobheight: 17, ditchlength: 285,
    src: "img/vol-line.svg", knobsrc: "img/vol-knob.svg", tooltip: "",
  }).forEach(([k, v]) => vol.setAttribute(k, v));
  vol.setAttribute("aria-label", `Glasnost zvoka ${r + 1}`);
  vol.addEventListener("input", (e) => {
    t.volume = +e.target.value;
    t.fader.gain.rampTo(faderGain(t.volume), 0.02);
    toast(`glasnost ${NAMES[r]}: ${dbText(faderGain(t.volume))}`, 900);
  });
  onDoubleTap(vol, () => vol.setValue(FADER_UNITY, true));
  grid.appendChild(vol);
  t.els.vol = vol;

  t.els.steps = [];
  for (let s = 0; s < STEPS; s++) {
    const b = document.createElement("button");
    b.className = "step";
    b.style.left = GRID.left + s * GRID.colGap + "px";
    b.style.top = GRID.dotTops[r] + "px";
    b.setAttribute("aria-label", `Zvok ${r + 1}, korak ${s + 1}`);
    b.addEventListener("click", () => {
      t.steps[s] = !t.steps[s];
      b.classList.toggle("off", !t.steps[s]);
    });
    grid.appendChild(b);
    t.els.steps.push(b);
  }

  const ph = document.createElement("div");
  ph.className = "playhead";
  grid.appendChild(ph);
  t.els.playhead = ph;
  movePlayhead(t, 0);
});

function movePlayhead(t, step) {
  t.els.playhead.style.left = GRID.left + step * GRID.colGap + 7 + "px";
  t.els.playhead.style.top = GRID.dotTops[t.r] + 7 + "px";
}

function showStep(t, step, played) {
  movePlayhead(t, step);
  if (played) flash(t.els.steps[step], "hit");
}

function flash(el, cls) {
  el.classList.add(cls);
  setTimeout(() => el.classList.remove(cls), 90);
}

function refreshRows() {
  tracks.forEach((t) => t.els.playhead.classList.toggle("dim", !t.fwd));
}

function onDoubleTap(el, fn) {
  let last = 0;
  el.addEventListener("pointerdown", () => {
    const now = performance.now();
    if (now - last < 300) fn();
    last = now;
  });
}

// ================= Snemanje zvoka z mikrofonom =================
async function startMicRecording(r) {
  if (micRec || micBusy) return;
  micBusy = true;
  try {
    await ensureAudio();
    await loadTaps();
    setAudioSession("play-and-record");
    if (!mic) await openMic();
  } catch (err) {
    closeMic();
    micBusy = false;
    setAudioSession("playback");
    toast("Dovoli dostop do mikrofona");
    console.warn(err);
    return;
  }
  // star zvok igra naprej, dokler ga nov ne zamenja – glasba ne zastane
  micTap.start();
  micRec = { track: r, t0: performance.now(), timeout: setTimeout(stopMicRecording, MAX_REC_SEC * 1000) };
  micBusy = false;
  shapeEls[r].classList.add("recording");
  rerecEls[r].classList.add("recording");
  tickTimers();
}

async function stopMicRecording() {
  if (!micRec) return;
  const { track: r, timeout } = micRec;
  clearTimeout(timeout);
  micRec = null;
  micBusy = true;
  shapeEls[r].classList.remove("recording");
  rerecEls[r].classList.remove("recording");
  const gen = resetGen;
  try {
    const [data] = await micTap.stop();
    closeMic();                          // zapri mikrofon, da telefon predvaja na zvočnik
    setAudioSession("playback");
    if (gen !== resetGen) return;
    const bufs = prepareRecording(data, Tone.getContext().sampleRate);
    if (!bufs) { toast("Posnetek je prekratek"); return; }
    queueSound(r, bufs);
    select(r);
  } catch (err) {
    toast("Snemanje ni uspelo");
    console.warn(err);
  } finally {
    micBusy = false;
  }
}

// Obdelava posnetka kot v studiu:
// 1) odstrani enosmerno napetost (DC), 2) odreže tišino spredaj (zvok zaigra točno na korak)
// in zadaj, 3) največ 3 s, 4) normalizira na -1 dBFS (telefonski mikrofoni so tihi; največ +32 dB),
// 5) kratki prehodi na robovih, da ni klikov. Vrne posnetek naprej in obrnjenega (za "nazaj").
function prepareRecording(data, sr) {
  if (!data || data.length < sr * 0.02) return null;
  let mean = 0;
  for (const v of data) mean += v;
  mean /= data.length;
  let peak = 0;
  for (let i = 0; i < data.length; i++) {
    data[i] -= mean;
    peak = Math.max(peak, Math.abs(data[i]));
  }
  if (peak < 0.003) toast("Skoraj nič se ne sliši – govori bližje telefonu");

  let start = 0, end = data.length;
  if (peak > 0) {
    const thr = peak * 0.1;
    let first = data.findIndex((v) => Math.abs(v) > thr);
    let last = data.length - 1;
    while (last > first && Math.abs(data[last]) <= thr * 0.3) last--;
    start = Math.max(0, first - Math.round(sr * 0.01));          // 10 ms pred začetkom
    end = Math.min(data.length, last + Math.round(sr * 0.08));   // 80 ms izzvenevanja
  }
  const len = Math.max(1, Math.min(end - start, Math.round(MAX_REC_SEC * sr)));
  const gain = peak > 0 ? Math.min(0.891 / peak, 40) : 1;
  const fadeIn = Math.min(len >> 2, Math.round(sr * 0.003));
  const fadeOut = Math.min(len >> 2, Math.round(sr * 0.015));

  const ctx = Tone.getContext();
  const fwd = ctx.createBuffer(1, len, sr);
  const rev = ctx.createBuffer(1, len, sr);
  const f = fwd.getChannelData(0);
  const b = rev.getChannelData(0);
  for (let i = 0; i < len; i++) {
    let g = gain;
    if (i < fadeIn) g *= i / fadeIn;
    if (i >= len - fadeOut) g *= (len - 1 - i) / fadeOut;
    f[i] = data[start + i] * g;
    b[len - 1 - i] = f[i];
  }
  return { fwd: new Tone.ToneAudioBuffer(fwd), rev: new Tone.ToneAudioBuffer(rev) };
}

// Med snemanjem: tap na isti lik ali njegovo rdečo pikico ustavi snemanje.
function toggleRecording(r) {
  if (micRec) {
    if (micRec.track === r) stopMicRecording();
    else toast("Najprej ustavi trenutno snemanje");
    return true;
  }
  return micBusy;
}

// Tap na prazen lik = snemaj. Tap na posnet lik = izberi + predvajaj.
shapeEls.forEach((el, r) => {
  el.addEventListener("click", () => {
    if (toggleRecording(r)) return;
    if (!tracks[r].fwd) startMicRecording(r);
    else { select(r); preview(tracks[r]); }
  });
});

// Rdeč gumb nad - in + = posnemi nov zvok, ki zamenja trenutnega. Ritem teče naprej,
// vse nastavitve (ADSR, filter, efekti, tempo, koraki …) ostanejo.
const rerecEls = [...document.querySelectorAll(".rerec")];
rerecEls.forEach((el, r) => {
  el.addEventListener("click", () => {
    if (toggleRecording(r)) return;
    select(r);
    startMicRecording(r);
  });
});

// ================= Izbira zvoka =================
// Vsi gumbi in drsniki pokažejo nastavitve izbranega zvoka.
function select(r) {
  selected = r;
  const t = tracks[r];
  shapeEls.forEach((el, i) => el.classList.toggle("selected", i === r && !!tracks[i].fwd));
  for (const k in knobEls) knobEls[k].setValue(t.knobs[k], false);
  bpmSlider.setValue(t.bpm, false);
  bpmInput.value = t.bpm;
  divEls.forEach((el) => el.classList.toggle("on", +el.dataset.div === t.div));
  fxEls.forEach((el) => el.classList.toggle("on", !!t.on[el.dataset.fx]));
}

// ================= Vrtljivi gumbi =================
function applyKnob(t, k) {
  const v = t.knobs[k];
  if (k === "pitch") {
    t.voices.forEach((x) => { if (x.src) x.src.playbackRate.rampTo(rate(t, x.note), 0.02); });
  } else if (k === "filter") {
    // levo: lowpass 20 kHz → 150 Hz, desno: highpass 20 Hz → 3 kHz, sredina: brez filtra
    t.lp.frequency.rampTo(v < 0 ? 150 * Math.pow(20000 / 150, 1 + v) : 20000, 0.03);
    t.hp.frequency.rampTo(v > 0 ? 20 * Math.pow(150, v) : 20, 0.03);
  } else if (k === "feedback") {
    t.feedback.set(v);
  }
  // ADSR velja za vsak naslednji udarec (glej trigger)
}

function knobText(k, v) {
  const ms = (s) => (s < 1 ? Math.round(s * 1000) + " ms" : s.toFixed(2) + " s");
  switch (k) {
    case "attack": case "decay": case "release": return `${k} ${ms(expTime(v, KNOBS[k]))}`;
    case "sustain": return `sustain ${dbText(v)}`;
    case "pitch": return `pitch ${v > 0 ? "+" : ""}${v} pt`;
    case "filter":
      if (Math.abs(v) < 0.01) return "filter izklopljen";
      return v < 0 ? `lowpass ${hz(150 * Math.pow(20000 / 150, 1 + v))}` : `highpass ${hz(20 * Math.pow(150, v))}`;
    case "feedback": return `feedback ${Math.round(v * 100)} %`;
  }
}
const hz = (f) => (f >= 1000 ? (f / 1000).toFixed(1) + " kHz" : Math.round(f) + " Hz");
const dbText = (g) => (g <= 0.0001 ? "−∞ dB" : `${(20 * Math.log10(g)).toFixed(1)} dB`);

for (const k in knobEls) {
  const el = knobEls[k];
  el.addEventListener("input", (e) => {
    const t = tracks[selected];
    t.knobs[k] = +e.target.value;
    applyKnob(t, k);
    toast(knobText(k, t.knobs[k]), 1200);
  });
  el.addEventListener("change", needsSound);
  onDoubleTap(el, () => el.setValue(KNOBS[k].def, true));   // dvojni tap = privzeto
}

// ================= Tempo =================
function setBpm(v) {
  const t = tracks[selected];
  t.bpm = Math.min(BPM.max, Math.max(BPM.min, Math.round(v)));
  bpmInput.value = t.bpm;
  updateTiming(t);
}
bpmSlider.addEventListener("input", (e) => setBpm(+e.target.value));
bpmSlider.addEventListener("change", needsSound);

// Ročni vpis: tap na število, vpiši, potrdi z Enter (ali tapni drugam).
bpmInput.addEventListener("focus", () => bpmInput.select());
bpmInput.addEventListener("input", () => { bpmInput.value = bpmInput.value.replace(/\D/g, "").slice(0, 3); });
bpmInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") bpmInput.blur();
  if (e.key === "Escape") { bpmInput.value = tracks[selected].bpm; bpmInput.blur(); }
});
bpmInput.addEventListener("blur", () => {
  const v = parseInt(bpmInput.value, 10);
  if (Number.isNaN(v)) { bpmInput.value = tracks[selected].bpm; return; }
  if (v < BPM.min || v > BPM.max) toast(`bpm je lahko od ${BPM.min} do ${BPM.max}`);
  setBpm(v);
  bpmSlider.setValue(tracks[selected].bpm, false);
  needsSound();
});

// ================= Hitrost 1/1 … 1/8 =================
divEls.forEach((el) => {
  el.addEventListener("click", () => {
    const t = tracks[selected];
    t.div = +el.dataset.div;
    divEls.forEach((b) => b.classList.toggle("on", b === el));
    updateTiming(t);
    needsSound();
  });
});

// ================= Oktave =================
document.querySelectorAll(".oct").forEach((b) => {
  b.addEventListener("click", () => {
    const r = +b.dataset.track;
    const t = tracks[r];
    const o = Math.max(-OCTAVES, Math.min(OCTAVES, t.octave + +b.dataset.dir));
    if (o === t.octave) { toast(o > 0 ? "Višje ne gre (C7)" : "Nižje ne gre (C1)"); return; }
    t.octave = o;
    if (t.fwd) { select(r); preview(t); toast(`${NAMES[r]}: C${4 + o}`); }
    else toast(`${NAMES[r]}: C${4 + o} – najprej posnemi zvok`);
  });
});

// ================= Efekti =================
function applyEffect(t, name) {
  if (name === "nazaj") return;          // velja za vsak naslednji udarec
  const wet = t.on[name] ? FX_WET[name] : 0;
  const param = name === "dvorana" ? t.reverbSend.gain : t.fx[name].wet;
  param.rampTo(wet, 0.05);
}

fxEls.forEach((el) => {
  el.addEventListener("click", () => {
    const t = tracks[selected];
    if (!t.fwd) { toast("Najprej posnemi zvok"); return; }
    const name = el.dataset.fx;
    t.on[name] = !t.on[name];
    el.classList.toggle("on", t.on[name]);
    applyEffect(t, name);
    preview(t);                          // takoj zaslišiš, kako zveni
  });
});

// ================= MIDI =================
// Tipke igrajo izbran zvok (C4 = original), moč udarca = glasnost, spust tipke = release.
// Kolesce mod (CC1) vrti filter, pitch bend vrti pitch.
let midiAsked = false;
function enableMidi() {
  if (midiAsked || !navigator.requestMIDIAccess) return;   // iPhone/iPad: Safari MIDI ne podpira
  midiAsked = true;
  navigator.requestMIDIAccess().then((access) => {
    const attach = () => access.inputs.forEach((input) => { input.onmidimessage = onMidi; });
    attach();
    if (access.inputs.size) toast("MIDI: " + [...access.inputs.values()].map((i) => i.name).join(", "));
    access.onstatechange = (e) => {
      attach();
      if (e.port.type !== "input") return;
      if (e.port.state === "connected" && e.port.connection !== "open") toast("MIDI: " + e.port.name);
      if (e.port.state === "disconnected") toast("MIDI naprava odklopljena");
    };
  }).catch(() => {});
}

function onMidi(e) {
  const [status, d1, d2] = e.data;
  const cmd = status & 0xf0;
  if (cmd === 0x90 && d2 > 0) noteOn(d1, d2 / 127);
  else if (cmd === 0x80 || cmd === 0x90) noteOff(d1);
  else if (cmd === 0xb0 && d1 === 1) knobEls.filter.setValue(-1 + (2 * d2) / 127, true);
  else if (cmd === 0xe0) knobEls.pitch.setValue(Math.round((((d2 << 7) | d1) - 8192) / 8192 * 12), true);
}

function noteOn(note, vel) {
  const t = tracks[selected];
  if (!t.fwd) { toast("Najprej posnemi zvok"); return; }
  ensureAudio();
  noteOff(note);
  const v = trigger(t, Tone.immediate(), { note, velocity: Math.pow(vel, 1.3) });
  if (v) t.held.set(note, v);
  flash(shapeEls[selected], "hit");
}

function noteOff(note) {
  tracks.forEach((t) => {
    const v = t.held.get(note);
    if (v) { if (v.note === note) releaseVoice(v, Tone.immediate()); t.held.delete(note); }
  });
}

// ================= Snemanje ritma v WAV =================
mixBtn.addEventListener("click", async () => {
  await ensureAudio();
  try { await loadTaps(); } catch { toast("Ta brskalnik ne podpira snemanja"); return; }
  if (!mixRec) {
    mixTap.start();
    mixRec = { t0: performance.now() };
    mixBtn.classList.add("recording");
    tickTimers();
    return;
  }
  mixRec = null;
  mixBtn.classList.remove("recording");
  const gen = resetGen;
  const chans = await mixTap.stop();
  if (gen !== resetGen) return;
  if (!chans[0].length) { toast("Posnetek je prazen"); return; }
  download(new Blob([encodeWav(chans, Tone.getContext().sampleRate)], { type: "audio/wav" }), fileName());
  toast("WAV shranjen v Prenose");
});

// WAV 24 bit stereo, nestisnjen (studijska kakovost, odpre se v Abletonu in na telefonu).
function encodeWav(chans, sr) {
  const n = chans[0].length, nc = chans.length, block = nc * 3;
  const buf = new ArrayBuffer(44 + n * block);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, "RIFF"); v.setUint32(4, 36 + n * block, true); str(8, "WAVE");
  str(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, nc, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * block, true); v.setUint16(32, block, true); v.setUint16(34, 24, true);
  str(36, "data"); v.setUint32(40, n * block, true);
  let o = 44;
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < nc; c++) {
      const x = Math.round(Math.max(-1, Math.min(1, chans[c][i])) * 8388607);
      v.setUint8(o, x & 255); v.setUint8(o + 1, (x >> 8) & 255); v.setUint8(o + 2, (x >> 16) & 255);
      o += 3;
    }
  }
  return buf;
}

function fileName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `ritem-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.wav`;
}

function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

// ================= Stop =================
// Ustavi ritem, vse glasove in repke odmevov (feedback, odmev, dvorana).
// Ponoven pritisk nadaljuje od začetka vrstice.
const stopBtn = $("stop");
let unmuteTimer = null;

function stopPlayback() {
  stopped = true;
  transport.stop();
  gate.gain.rampTo(0, 0.08);
  tracks.forEach((t) => {
    stopAll(t);
    t.feedback.mute(true);
    t.fx.odmev.feedback.rampTo(0, 0.05);
    t.step = 0;
    movePlayhead(t, 0);
  });
  // ko se zanke izpraznijo, je izhod spet odprt (MIDI tipke igrajo tudi med stopom)
  clearTimeout(unmuteTimer);
  unmuteTimer = setTimeout(openGate, 2200);
  stopBtn.classList.add("on");
}

function openGate() {
  clearTimeout(unmuteTimer);
  tracks.forEach((t) => {
    t.feedback.mute(false);
    t.fx.odmev.feedback.rampTo(0.38, 0.05);
  });
  gate.gain.rampTo(1, 0.03);
}

function startPlayback() {
  stopped = false;
  openGate();
  tracks.forEach((t) => { t.step = 0; });
  if (transport.state !== "started") transport.start("+0.05");
  stopBtn.classList.remove("on");
}

stopBtn.addEventListener("click", () => {
  if (!stopped) { stopPlayback(); toast("Ustavljeno – stop še enkrat za nadaljevanje"); }
  else { startPlayback(); toast("Igra naprej"); }
});

// ================= Reset =================
// Pobriše posnetke in vrne vse nastavitve vseh treh zvokov na začetek; prekine snemanje.
$("reset").addEventListener("click", () => {
  resetGen++;
  if (micRec) {
    clearTimeout(micRec.timeout);
    micRec = null;
    micTap.stop();
    setAudioSession("playback");
  }
  closeMic();
  if (mixRec) {
    mixRec = null;
    mixTap.stop();
    mixBtn.classList.remove("recording");
  }
  micBusy = false;

  tracks.forEach((t, r) => {
    stopAll(t);
    t.fwd = t.rev = t.pending = null;
    Object.assign(t, defaults());
    t.step = 0;
    t.els.steps.forEach((el) => el.classList.remove("off"));
    t.els.vol.setValue(FADER_UNITY, false);
    t.fader.gain.rampTo(faderGain(FADER_UNITY), 0.03);
    for (const k in KNOBS) applyKnob(t, k);
    EFFECTS.forEach((name) => applyEffect(t, name));
    updateTiming(t);
    shapeEls[r].classList.remove("recording", "has-sound", "selected");
    rerecEls[r].classList.remove("recording");
    movePlayhead(t, 0);
  });
  startPlayback();                       // po resetu začne znova (prazno)
  select(0);
  recTimer.textContent = mixTimer.textContent = "00:00:00";
  refreshRows();
  toast("Vse je pobrisano");
});

// ================= Števci časa =================
function fmt(ms) {
  const cs = Math.floor(ms / 10);
  return [Math.floor(cs / 6000), Math.floor(cs / 100) % 60, cs % 100].map((n) => String(n).padStart(2, "0")).join(":");
}

let rafOn = false;
function tickTimers() {
  if (rafOn) return;
  rafOn = true;
  const loop = () => {
    const now = performance.now();
    if (micRec) recTimer.textContent = fmt(Math.min(now - micRec.t0, MAX_REC_SEC * 1000));
    if (mixRec) mixTimer.textContent = fmt(now - mixRec.t0);
    if (micRec || mixRec) requestAnimationFrame(loop);
    else rafOn = false;
  };
  requestAnimationFrame(loop);
}

// ================= Velikost zaslona (telefon, iPad) =================
// Dizajn povečamo, kolikor dopušča zaslon, in ga sredinimo. Drsniki in gumbi merijo pot prsta
// v zaslonskih pikah, zato jim občutljivost zmanjšamo za isti faktor – ročaj ostane pod prstom.
const draggables = [bpmSlider, ...Object.values(knobEls), ...tracks.map((t) => t.els.vol)];
function fitToScreen() {
  const vv = window.visualViewport;
  const s = Math.max(0.4, Math.min((vv ? vv.width : innerWidth) / DESIGN.w, (vv ? vv.height : innerHeight) / DESIGN.h));
  appEl.style.transform = `scale(${s})`;
  draggables.forEach((el) => { el.sensitivity = 1 / s; });
}
fitToScreen();
addEventListener("resize", fitToScreen);
if (window.visualViewport) visualViewport.addEventListener("resize", fitToScreen);

select(0);
refreshRows();

// ================= PWA =================
if ("serviceWorker" in navigator && location.protocol !== "file:") {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}

// Samo za preizkušanje (naslov s ?test): window.__rhythm.loadTestTone(0)
if (new URLSearchParams(location.search).has("test")) {
  window.__rhythm = {
    tracks, clipper, trigger, noteOn, noteOff, prepareRecording, queueSound,
    async loadTestTone(r, freq = 220 * (r + 1)) {
      const sr = Tone.getContext().sampleRate;
      const data = new Float32Array(Math.round(sr * 0.4));
      for (let i = 0; i < data.length; i++) data[i] = 0.05 * Math.sin((2 * Math.PI * freq * i) / sr) * Math.exp(-i / (sr * 0.15));
      Object.assign(tracks[r], prepareRecording(data, sr));
      shapeEls[r].classList.add("has-sound");
      select(r);
      refreshRows();
    },
  };
}
