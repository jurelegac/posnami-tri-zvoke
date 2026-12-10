// Ustvarjalec ritmov – posnami tri zvoke in iz njih sestavi ritem.
// Knjižnice: Tone.js (zvok), webaudio-controls (gumba, drsniki), WEBMIDI.js (MIDI), audiobuffer-to-wav (izvoz WAV).
import toWav from "https://esm.sh/audiobuffer-to-wav@1.0.0";

const Tone = window.Tone;

// ---------------- Nastavitve ----------------
const MAX_REC_SEC = 3;          // najdaljši posnetek zvoka
const STEPS = 8;                // krogcev v vrstici
const LONG_PRESS_MS = 600;      // dolg pritisk na lik = posnemi znova
const GRID = { left: 38, colGap: 35, rowTops: [243, 286, 329] }; // iz Figme
const DEFAULT_BPM = 30;
const MIN_BPM = 30, MAX_BPM = 240;
const DEFAULT_VOL = 1;          // ročaj v Figmi je čisto zgoraj = polna glasnost
const OCTAVES = 3;              // oktava zvoka: od C1 (−3) do C7 (+3), začne pri C4
const MIDI_ROOT = 60;           // tipka C4 zaigra zvok v originalni višini
const EFFECTS = ["odmev", "dvorana", "robot", "vesolje", "nazaj", "posast"];

// ---------------- Stanje ----------------
// Takt Transporta je stalen; vsak zvok ima svoj bpm in svojo zanko (glej Sekvencer).
const transport = Tone.getTransport();
transport.bpm.value = 120;

// Limiter prepreči popačenje, ko zaigrajo vsi trije zvoki hkrati.
const master = new Tone.Limiter(-1).toDestination();

const tracks = [0, 1, 2].map(() => {
  const hp = new Tone.Filter({ type: "highpass", frequency: 20, rolloff: -24 });
  const lp = new Tone.Filter({ type: "lowpass", frequency: 20000, rolloff: -24 });
  const player = new Tone.Player({ fadeIn: 0.003, fadeOut: 0.02, volume: 0 });

  // Efekti so vedno povezani; vklop/izklop = mešanje "wet" 0 ↔ 1 (brez prekinitev zvoka).
  const fx = {
    posast: makeMonster(),
    robot: makeRobot(),
    vesolje: new Tone.Phaser({ frequency: 0.6, octaves: 4, baseFrequency: 300, wet: 0 }),
    odmev: new Tone.FeedbackDelay({ delayTime: 0.25, feedback: 0.45, wet: 0 }),
    dvorana: new Tone.Reverb({ decay: 3.5, preDelay: 0.02, wet: 0 }),
  };
  const vol = new Tone.Gain(volGain(DEFAULT_VOL)); // glasnost kanala (drsnik levo od vrstice)
  const chain = [player, hp, lp, fx.posast, fx.robot, fx.vesolje, fx.odmev, fx.dvorana, vol, master];
  chain.slice(1).forEach((n, i) => chain[i].connect(n.input ?? n));
  return {
    player, hp, lp, fx, vol,
    volume: DEFAULT_VOL,            // 0 … 1, položaj drsnika
    on: {},                         // kateri efekti so vklopljeni
    bpm: DEFAULT_BPM,               // vsak zvok ima svoj bpm
    step: 0,
    hasSound: false,
    steps: Array(STEPS).fill(true), // v dizajnu so vsi krogci sivi = vklopljeni
    div: 4,                         // privzeto 1/4
    pitch: 0,                       // poltoni, -12 … +12
    octave: 0,                      // 0 = C4, +1 = C5, -1 = C3 …
    filter: 0,                      // -1 (lowpass) … 0 (brez) … +1 (highpass)
    els: {},
  };
});

let selected = 0;
let micRec = null;   // { track, t0, timeout } med snemanjem zvoka
let micBusy = false; // med odpiranjem mikrofona ali obdelavo posnetka
let mixRec = null;   // { t0 } med snemanjem ritma
let mic = null, micRecorder = null;
let resetGen = 0;    // poveča se ob resetu; nedokončana snemanja se nato zavržejo

const mixRecorder = new Tone.Recorder();
Tone.getDestination().connect(mixRecorder);

// ---------------- Elementi ----------------
const $ = (id) => document.getElementById(id);
const shapeEls = [0, 1, 2].map((i) => $("shape" + i));
const recTimer = $("recTimer");
const mixTimer = $("mixTimer");
const bpmSlider = $("bpm");
const bpmInput = $("bpmInput");
const pitchKnob = $("pitch");
const filterKnob = $("filter");
const mixBtn = $("mixRec");
const toastEl = $("toast");

// ---------------- Pomožne ----------------
let toastTimer;
function toast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove("show"), 2200);
}

// Drsnik 0 … 1 → ojačanje. Kvadrat, da se tišanje sliši enakomerno;
// privzeti položaj (0,83) = polna glasnost, čisto zgoraj = malo glasneje (+3 dB).
function volGain(v) {
  return v * v;
}

// Efekt z vklopom: suh signal gre mimo, obdelan skozi verigo; "wet" (0 … 1) ju meša.
function makeSwitchable(chainNodes) {
  const input = new Tone.Gain();
  const mix = new Tone.CrossFade(0);
  input.connect(mix.a);
  input.chain(...chainNodes, mix.b);
  return { input, output: mix, wet: mix.fade, connect: (n) => mix.connect(n) };
}

// Robot: obročna modulacija (glas × sinus 50 Hz, kot pri filmskih robotih)
// + kratek odmev z resonanco, ki da kovinski, "pločevinast" zven.
function makeRobot() {
  const ring = new Tone.Gain(0);
  new Tone.Oscillator(50, "sine").start().connect(ring.gain);
  const comb = new Tone.FeedbackCombFilter({ delayTime: 0.011, resonance: 0.55 });
  const boost = new Tone.Gain(1.6);
  return makeSwitchable([ring, comb, boost]);
}

// Pošast: glas za 9 poltonov nižje, rahlo popačen, s poudarjenimi nizkimi toni.
function makeMonster() {
  const shift = new Tone.PitchShift({ pitch: -9, windowSize: 0.09 });
  const growl = new Tone.Distortion({ distortion: 0.35, oversample: "2x" });
  const bass = new Tone.EQ3({ low: 6, mid: 0, high: -8 });
  const tone = new Tone.Filter({ type: "lowpass", frequency: 2800 });
  return makeSwitchable([shift, growl, bass, tone]);
}

function fmt(ms) {
  const cs = Math.floor(ms / 10);
  const mm = Math.floor(cs / 6000);
  const ss = Math.floor(cs / 100) % 60;
  const c = cs % 100;
  return [mm, ss, c].map((n) => String(n).padStart(2, "0")).join(":");
}

// iPhone (Safari 16.4+): način "playback" predvaja glasno na zvočnik tudi pri
// vklopljenem tihem stikalu; med snemanjem preklopimo na "play-and-record".
function setAudioSession(type) {
  try { if (navigator.audioSession) navigator.audioSession.type = type; } catch {}
}

async function ensureAudio() {
  if (!micRec && !micBusy) setAudioSession("playback");
  if (Tone.getContext().state !== "running") await Tone.start();
  if (transport.state !== "started") transport.start("+0.05");
}

// Prvi dotik kjerkoli zbudi zvok (brskalniki zahtevajo dejanje uporabnika).
document.addEventListener("pointerdown", () => { ensureAudio(); }, { capture: true });
document.addEventListener("contextmenu", (e) => e.preventDefault());

// ---------------- Mreža korakov ----------------
const grid = $("grid");
tracks.forEach((t, r) => {
  const top = GRID.rowTops[r];
  t.els.steps = [];
  for (let s = 0; s < STEPS; s++) {
    const b = document.createElement("button");
    b.className = "step";
    b.style.left = GRID.left + s * GRID.colGap + "px";
    b.style.top = top + "px";
    b.setAttribute("aria-label", `Zvok ${r + 1}, korak ${s + 1}`);
    b.addEventListener("click", () => {
      t.steps[s] = !t.steps[s];
      b.classList.toggle("off", !t.steps[s]);
    });
    grid.appendChild(b);
    t.els.steps.push(b);
  }
  // Drsnik glasnosti (navpičen, iz knjižnice webaudio-controls)
  const v = document.createElement("webaudio-slider");
  v.className = "vol";
  v.style.top = top + "px";
  Object.entries({
    direction: "vert", min: 0, max: 1, step: 0.01, value: DEFAULT_VOL,
    width: 17, height: 23, knobwidth: 17, knobheight: 5, ditchlength: 18,
    sensitivity: 0.4, src: "img/fader-line.svg", knobsrc: "img/fader-knob.svg", tooltip: "",
  }).forEach(([k, val]) => v.setAttribute(k, val));
  v.setAttribute("aria-label", `Glasnost zvoka ${r + 1}`);
  v.addEventListener("input", (e) => {
    t.volume = +e.target.value;
    t.vol.gain.rampTo(volGain(t.volume), 0.03);
  });
  // dvojni tap vrne glasnost na privzeto
  let lastTap = 0;
  v.addEventListener("pointerdown", () => {
    const now = performance.now();
    if (now - lastTap < 300) v.setValue(DEFAULT_VOL, true);
    lastTap = now;
  });
  grid.appendChild(v);
  t.els.vol = v;

  const ph = document.createElement("div");
  ph.className = "playhead";
  grid.appendChild(ph);
  t.els.playhead = ph;


  movePlayhead(r, 0);
});

function movePlayhead(r, step) {
  const ph = tracks[r].els.playhead;
  // rdeča pikica na sredini sivega krogca (nad vrsticami so gumbi za hitrost)
  ph.style.left = GRID.left + step * GRID.colGap + 7 + "px";
  ph.style.top = GRID.rowTops[r] + 7 + "px";
}

function refreshRows() {
  tracks.forEach((t, r) => {
    t.els.playhead.classList.toggle("dim", !t.hasSound);
  });
}

// ---------------- Sekvencer ----------------
// Vsak zvok ima svojo zanko: en korak traja (60 / bpm) × (4 / delitev) sekund,
// npr. pri 120 bpm in 1/4 je korak dolg pol sekunde.
function stepSeconds(t) {
  return (60 / t.bpm) * (4 / t.div);
}

tracks.forEach((t, r) => {
  t.loop = new Tone.Loop((time) => {
    const step = t.step;
    t.step = (t.step + 1) % STEPS;
    const play = t.hasSound && t.steps[step] && !(micRec && micRec.track === r);
    if (play) playAt(t, time);
    Tone.getDraw().schedule(() => {
      movePlayhead(r, step);
      if (play) {
        const el = t.els.steps[step];
        el.classList.add("hit");
        setTimeout(() => el.classList.remove("hit"), 90);
      }
    }, time);
  }, stepSeconds(t)).start(0);
});

// Predogled (tap) lahko pade pred že načrtovan udarec ritma; Tone.js takrat
// vrže napako, zato zagon ujamemo – zvok bo vseeno zaigral ob naslednjem koraku.
function playAt(t, time) {
  try { t.player.start(time); } catch { /* prekrivanje z načrtovanim udarcem */ }
}

function updateLoop(t) {
  t.loop.interval = stepSeconds(t);
}

// ---------------- Snemanje zvoka z mikrofonom ----------------
async function startMicRecording(r) {
  if (micRec || micBusy) return;
  micBusy = true;
  try {
    if (!mic) {
      mic = new Tone.UserMedia();
      micRecorder = new Tone.Recorder();
      mic.connect(micRecorder); // mikrofon NI povezan na zvočnike (brez odmeva)
    }
    setAudioSession("play-and-record");
    if (mic.state !== "started") await mic.open();
  } catch (err) {
    micBusy = false;
    toast("Dovoli dostop do mikrofona");
    console.warn(err);
    return;
  }
  micRecorder.start();
  micRec = {
    track: r,
    t0: performance.now(),
    timeout: setTimeout(stopMicRecording, MAX_REC_SEC * 1000),
  };
  micBusy = false;
  tracks[r].player.stop();
  shapeEls[r].classList.add("recording");
  tickTimers();
}

async function stopMicRecording() {
  if (!micRec) return;
  const { track: r, timeout } = micRec;
  clearTimeout(timeout);
  micRec = null;
  micBusy = true;
  shapeEls[r].classList.remove("recording");
  const gen = resetGen;
  try {
    const blob = await micRecorder.stop();
    mic.close(); // zapri mikrofon, da telefon predvaja na zvočnik in ne na slušalko
    setAudioSession("playback");
    const raw = await Tone.getContext().decodeAudioData(await blob.arrayBuffer());
    const buf = new Tone.ToneAudioBuffer(prepareRecording(raw));
    if (gen !== resetGen) { micBusy = false; return; } // med obdelavo je bil pritisnjen reset
    const t = tracks[r];
    t.player.buffer = buf;
    t.player.reverse = !!t.on.nazaj; // nov posnetek obdrži efekt "nazaj"
    t.hasSound = true;
    shapeEls[r].classList.add("has-sound");
    shapeEls[r].classList.remove("empty");
    select(r);
    refreshRows();
  } catch (err) {
    toast("Snemanje ni uspelo");
    console.warn(err);
  }
  micBusy = false;
}

// Surov signal mikrofona je na telefonih zelo tih (Tone.js izklopi obdelavo zvoka).
// Zato posnetek: 1) odreže tišino na začetku (da zvok zaigra točno na korak) in na koncu,
// 2) skrajša na 3 s, 3) ojača tako, da je vrh pri 0,95 (največ 40×, da ne ojačamo samega šuma).
function prepareRecording(raw) {
  const sr = raw.sampleRate;
  const chans = [...Array(raw.numberOfChannels).keys()].map((c) => raw.getChannelData(c));
  let peak = 0;
  for (const d of chans) for (const v of d) peak = Math.max(peak, Math.abs(v));
  if (peak < 0.002) toast("Skoraj nič se ne sliši – govori bližje telefonu");

  let start = 0;
  let end = raw.length;
  if (peak > 0) {
    const thr = peak * 0.1;
    let first = raw.length;
    let last = 0;
    for (const d of chans) {
      for (let i = 0; i < first; i++) if (Math.abs(d[i]) > thr) { first = i; break; }
      for (let i = d.length - 1; i > last; i--) if (Math.abs(d[i]) > thr * 0.3) { last = i; break; }
    }
    start = Math.max(0, first - Math.round(sr * 0.01)); // 10 ms pred začetkom zvoka
    if (start >= raw.length) start = 0;
    // tišino na koncu odrežemo (pomembno za efekt "nazaj"), pustimo 80 ms izzvenevanja
    end = Math.min(raw.length, Math.max(last + Math.round(sr * 0.08), start + 1));
  }
  const len = Math.max(1, Math.min(end - start, Math.round(MAX_REC_SEC * sr)));
  const gain = peak > 0 ? Math.min(0.95 / peak, 40) : 1;

  const out = Tone.getContext().createBuffer(chans.length, len, sr);
  chans.forEach((d, c) => {
    const o = out.getChannelData(c);
    for (let i = 0; i < len; i++) o[i] = d[start + i] * gain;
  });
  return out;
}

// Tap na prazen lik = snemaj / ustavi. Tap na posnet lik = izberi + predvajaj.
// Dolg pritisk na posnet lik = posnemi znova.
shapeEls.forEach((el, r) => {
  let pressTimer = null;
  let longPressed = false;

  el.addEventListener("pointerdown", () => {
    longPressed = false;
    clearTimeout(pressTimer);
    if (tracks[r].hasSound && !micRec) {
      pressTimer = setTimeout(() => {
        longPressed = true;
        startMicRecording(r);
      }, LONG_PRESS_MS);
    }
  });
  const cancel = () => clearTimeout(pressTimer);
  el.addEventListener("pointerleave", cancel);
  el.addEventListener("pointercancel", cancel);

  el.addEventListener("pointerup", () => {
    clearTimeout(pressTimer);
    if (longPressed) return;
    if (micRec) {
      if (micRec.track === r) stopMicRecording();
      else toast("Najprej ustavi trenutno snemanje");
      return;
    }
    if (micBusy) return;
    if (!tracks[r].hasSound) startMicRecording(r);
    else {
      select(r);
      playAt(tracks[r]);
    }
  });
});

shapeEls.forEach((el) => el.classList.add("empty"));

// ---------------- Izbira zvoka, pitch, filter ----------------
function select(r) {
  selected = r;
  shapeEls.forEach((el, i) => el.classList.toggle("selected", i === r && tracks[i].hasSound));
  const t = tracks[r];
  pitchKnob.setValue(t.pitch, false);
  filterKnob.setValue(t.filter, false);
  bpmSlider.setValue(t.bpm, false);
  bpmInput.value = t.bpm;
  fxEls.forEach((el) => el.classList.toggle("on", !!t.on[el.dataset.fx]));
  divEls.forEach((el) => el.classList.toggle("on", +el.dataset.div === t.div));
}

function applyPitch(t) {
  // Višji ton = hitrejše predvajanje (kot pri gramofonu) – za otroke najbolj zabavno.
  t.player.playbackRate = Math.pow(2, (t.pitch + 12 * t.octave) / 12);
}

function applyFilter(t) {
  const v = t.filter;
  // levo: lowpass 20 kHz → 200 Hz, desno: highpass 20 Hz → 2 kHz, sredina: brez filtra
  const lp = v < 0 ? 200 * Math.pow(100, 1 + v) : 20000;
  const hp = v > 0 ? 20 * Math.pow(100, v) : 20;
  t.lp.frequency.rampTo(lp, 0.05);
  t.hp.frequency.rampTo(hp, 0.05);
}

function needsSound() {
  if (!tracks[selected].hasSound) toast("Najprej posnemi zvok");
}

pitchKnob.addEventListener("input", (e) => {
  const t = tracks[selected];
  t.pitch = +e.target.value;
  applyPitch(t);
});
filterKnob.addEventListener("input", (e) => {
  const t = tracks[selected];
  t.filter = +e.target.value;
  applyFilter(t);
});
pitchKnob.addEventListener("change", needsSound);
filterKnob.addEventListener("change", needsSound);

// Dvojni tap na gumb ga vrne na sredino.
[pitchKnob, filterKnob].forEach((k) => {
  let last = 0;
  k.addEventListener("pointerdown", () => {
    const now = performance.now();
    if (now - last < 300) {
      k.setValue(0, true);
    }
    last = now;
  });
});

// ---------------- Hitrost 1/1 … 1/8 ----------------
// Velja za izbran zvok; izbran gumb je črn.
const divEls = [...document.querySelectorAll(".div-btn")];
divEls.forEach((el) => {
  el.addEventListener("click", () => {
    const t = tracks[selected];
    t.div = +el.dataset.div;
    divEls.forEach((b) => b.classList.toggle("on", b === el));
    updateLoop(t);
    needsSound();
  });
});

// ---------------- Oktave ----------------
// − in + nad likom premakneta zvok za oktavo (velja za ritem in za MIDI tipke).
const NAMES = ["krog", "trikotnik", "kvadrat"];
document.querySelectorAll(".oct").forEach((b) => {
  b.addEventListener("click", () => {
    const r = +b.dataset.track;
    const t = tracks[r];
    const o = Math.max(-OCTAVES, Math.min(OCTAVES, t.octave + +b.dataset.dir));
    if (o === t.octave) {
      toast(o > 0 ? "Višje ne gre (C7)" : "Nižje ne gre (C1)");
      return;
    }
    t.octave = o;
    applyPitch(t);
    if (t.hasSound) {
      select(r);
      playAt(t);
      toast(`${NAMES[r]}: C${4 + o}`);
    } else {
      toast(`${NAMES[r]}: C${4 + o} – najprej posnemi zvok`);
    }
  });
});

// ---------------- BPM ----------------
// Drsnik spreminja bpm izbranega zvoka.
function setBpm(v) {
  const t = tracks[selected];
  t.bpm = Math.min(MAX_BPM, Math.max(MIN_BPM, Math.round(v)));
  bpmInput.value = t.bpm;
  updateLoop(t);
}
bpmSlider.addEventListener("input", (e) => setBpm(+e.target.value));
bpmSlider.addEventListener("change", needsSound);

// Ročni vpis: tap na število, vpiši, potrdi z Enter (ali tapni drugam).
bpmInput.addEventListener("focus", () => bpmInput.select());
bpmInput.addEventListener("input", () => {
  bpmInput.value = bpmInput.value.replace(/\D/g, "").slice(0, 3);
});
bpmInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") bpmInput.blur();
  if (e.key === "Escape") { bpmInput.value = tracks[selected].bpm; bpmInput.blur(); }
});
bpmInput.addEventListener("blur", () => {
  const v = parseInt(bpmInput.value, 10);
  if (Number.isNaN(v)) { bpmInput.value = tracks[selected].bpm; return; }
  if (v < MIN_BPM || v > MAX_BPM) toast(`bpm je lahko od ${MIN_BPM} do ${MAX_BPM}`);
  setBpm(v);
  bpmSlider.setValue(tracks[selected].bpm, false);
  needsSound();
});

// ---------------- Efekti ----------------
// Tap vklopi/izklopi efekt za izbran zvok; vklopljen gumb ima rdečo pikico nad sabo.
const fxEls = [...document.querySelectorAll(".fx")];

function applyEffect(t, name) {
  const on = !!t.on[name];
  if (name === "nazaj") {
    t.player.reverse = on; // posnetek se predvaja od konca proti začetku
    return;
  }
  t.fx[name].wet.rampTo(on ? (name === "odmev" ? 0.5 : name === "dvorana" ? 0.6 : 1) : 0, 0.05);
}

fxEls.forEach((el) => {
  el.addEventListener("click", () => {
    const t = tracks[selected];
    if (!t.hasSound) {
      toast("Najprej posnemi zvok");
      return;
    }
    const name = el.dataset.fx;
    t.on[name] = !t.on[name];
    el.classList.toggle("on", t.on[name]);
    applyEffect(t, name);
    playAt(t); // takoj zaslišiš, kako zveni
  });
});

// ---------------- Snemanje ritma v WAV ----------------
mixBtn.addEventListener("click", async () => {
  await ensureAudio();
  if (!mixRec) {
    if (!Tone.Recorder.supported) {
      toast("Ta brskalnik ne podpira snemanja");
      return;
    }
    mixRecorder.start();
    mixRec = { t0: performance.now() };
    mixBtn.classList.add("recording");
    tickTimers();
    return;
  }
  mixRec = null;
  mixBtn.classList.remove("recording");
  const gen = resetGen;
  try {
    const blob = await mixRecorder.stop();
    if (gen !== resetGen) return;
    const raw = await Tone.getContext().decodeAudioData(await blob.arrayBuffer());
    normalize(raw);
    const wav = toWav(raw);
    download(new Blob([wav], { type: "audio/wav" }), fileName());
    toast("WAV shranjen v Prenose");
  } catch (err) {
    toast("Shranjevanje ni uspelo");
    console.warn(err);
  }
});

// Brskalnikov snemalnik stisne zvok (opus/aac), kar lahko malo preseže 1.0 –
// pred zapisom WAV vrh znižamo na 0,98, da ni popačenja.
function normalize(buf) {
  let peak = 0;
  for (let c = 0; c < buf.numberOfChannels; c++) {
    for (const v of buf.getChannelData(c)) peak = Math.max(peak, Math.abs(v));
  }
  if (peak <= 0.98) return;
  const g = 0.98 / peak;
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < d.length; i++) d[i] *= g;
  }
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

// ---------------- Reset: vse na začetek ----------------
// Pobriše posnete zvoke, vklopi vse korake, oktave na C4, bpm na 30,
// pitch in filter na sredino, izklopi efekte in prekine snemanje (brez shranjevanja).
$("reset").addEventListener("click", () => {
  resetGen++;
  if (micRec) {
    clearTimeout(micRec.timeout);
    micRec = null;
    micRecorder.stop().catch(() => {});
    mic.close();
    setAudioSession("playback");
  }
  if (mixRec) {
    mixRec = null;
    mixRecorder.stop().catch(() => {});
    mixBtn.classList.remove("recording");
  }
  micBusy = false;

  tracks.forEach((t, r) => {
    t.player.stop();
    t.hasSound = false;
    t.steps.fill(true);
    t.els.steps.forEach((el) => el.classList.remove("off"));
    t.octave = 0;
    t.div = 4;
    t.pitch = 0;
    t.filter = 0;
    applyPitch(t);
    applyFilter(t);
    t.bpm = DEFAULT_BPM;
    t.volume = DEFAULT_VOL;
    t.vol.gain.rampTo(volGain(DEFAULT_VOL), 0.03);
    t.els.vol.setValue(DEFAULT_VOL, false);
    t.step = 0;
    updateLoop(t);
    EFFECTS.forEach((name) => { t.on[name] = false; applyEffect(t, name); });
    shapeEls[r].classList.remove("recording", "has-sound", "selected");
    shapeEls[r].classList.add("empty");
    movePlayhead(r, 0);
  });
  select(0);
  recTimer.textContent = "00:00:00";
  mixTimer.textContent = "00:00:00";
  refreshRows();
  toast("Vse je pobrisano");
});

// ---------------- MIDI ----------------
// Tipke na MIDI klaviaturi igrajo izbran zvok v različnih višinah (C4 = original),
// moč udarca določa glasnost. Kolesce "mod" (CC1) vrti filter, "pitch bend" pitch.
const midiBox = $("midiBox");
const midiName = $("midiName");
const midiSupported = !!navigator.requestMIDIAccess && !!window.WebMidi;
let midiReady = false;

function refreshMidi() {
  const inputs = midiReady ? WebMidi.inputs : [];
  midiName.textContent = inputs.map((i) => i.name).join(", ");
  midiBox.classList.toggle("connected", inputs.length > 0);
  inputs.forEach(attachMidi);
}

const attached = new WeakSet();
function attachMidi(input) {
  if (attached.has(input)) return;
  attached.add(input);
  input.addListener("noteon", (e) => playNote(e.note.number, e.note.attack));
  input.addListener("controlchange", (e) => {
    if (e.controller.number === 1) filterKnob.setValue(-1 + 2 * e.rawValue / 127, true);
  });
  input.addListener("pitchbend", (e) => pitchKnob.setValue(e.value * 12, true));
}

// Vsaka tipka dobi svoj kratek predvajalnik, zato lahko zaigraš več tipk hkrati.
function playNote(note, velocity) {
  const t = tracks[selected];
  if (!t.hasSound) { toast("Najprej posnemi zvok"); return; }
  ensureAudio();
  const g = new Tone.Gain(0.25 + 0.75 * velocity).connect(t.hp);
  const src = new Tone.ToneBufferSource({
    url: t.player.buffer, // že obrnjen, če je vklopljen efekt "nazaj"
    playbackRate: Math.pow(2, (t.pitch + 12 * t.octave + note - MIDI_ROOT) / 12),
    fadeIn: 0.003,
    fadeOut: 0.02,
  }).connect(g);
  src.onended = () => { src.dispose(); g.dispose(); };
  src.start();
  const el = shapeEls[selected];
  el.classList.add("midi-hit");
  setTimeout(() => el.classList.remove("midi-hit"), 90);
}

async function enableMidi() {
  if (!midiSupported) return false;
  try {
    await WebMidi.enable();
    midiReady = true;
    WebMidi.addListener("connected", refreshMidi);
    WebMidi.addListener("disconnected", refreshMidi);
    refreshMidi();
    return true;
  } catch (err) {
    console.warn(err);
    return false;
  }
}

// Kjer je dovoljenje že dano (ali ga ni treba), se MIDI vklopi sam.
// Sicer ga vklopi tap na okvirček.
if (midiSupported && navigator.permissions) {
  navigator.permissions.query({ name: "midi" })
    .then((p) => { if (p.state === "granted") enableMidi(); })
    .catch(() => {});
}

midiBox.addEventListener("click", async () => {
  if (!midiSupported) {
    toast("Ta brskalnik ne podpira MIDI (na iPhonu ne deluje)");
    return;
  }
  if (!midiReady && !(await enableMidi())) {
    toast("Dovoli dostop do MIDI naprav");
    return;
  }
  toast(WebMidi.inputs.length ? "MIDI: " + midiName.textContent : "Priključi MIDI napravo");
});

// ---------------- Števci časa ----------------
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

select(0);
refreshRows();

// ---------------- Velikost zaslona (telefon, iPad) ----------------
// Dizajn 320 × 603 povečamo, kolikor dopušča zaslon (po širini ali višini), in ga sredinimo.
// Drsniki in gumbi merijo pot prsta v zaslonskih pikah, zato jim občutljivost
// zmanjšamo za isti faktor – ročaj tako ostane pod prstom.
const appEl = $("app");
const draggables = [bpmSlider, pitchKnob, filterKnob, ...tracks.map((t) => t.els.vol)];
draggables.forEach((el) => { el.dataset.baseSens = el.getAttribute("sensitivity") || 1; });

function fitToScreen() {
  const vv = window.visualViewport;
  const w = vv ? vv.width : innerWidth;
  const h = vv ? vv.height : innerHeight;
  const s = Math.max(0.5, Math.min(w / 320, h / 603));
  appEl.style.transform = `scale(${s})`;
  draggables.forEach((el) => { el.sensitivity = el.dataset.baseSens / s; });
}
fitToScreen();
addEventListener("resize", fitToScreen);
addEventListener("orientationchange", () => setTimeout(fitToScreen, 300));
if (window.visualViewport) visualViewport.addEventListener("resize", fitToScreen);

// ---------------- PWA ----------------
if ("serviceWorker" in navigator && location.protocol !== "file:") {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}

// Za preizkus brez mikrofona: window.__rhythm.loadTestTone(0)
window.__rhythm = {
  tracks, transport, prepareRecording, playNote, fitToScreen,
  async loadTestTone(r, freq = 440 + r * 220) {
    const buf = await Tone.Offline(() => {
      const o = new Tone.Oscillator(freq, "triangle").toDestination();
      o.start(0).stop(0.25);
    }, 0.3);
    tracks[r].player.buffer = buf;
    tracks[r].hasSound = true;
    shapeEls[r].classList.add("has-sound");
    shapeEls[r].classList.remove("empty");
    select(r);
    refreshRows();
  },
};
