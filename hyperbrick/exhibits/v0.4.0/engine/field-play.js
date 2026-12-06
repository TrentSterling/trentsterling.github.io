// Presentation helpers. Material and harvest ownership always stay in Rust.
export const FIXED_HZ = 120;
export const DEPOT = [6, 0, 4.6];
export const TRACTOR_START = [-1.45, 0, -2.3];
export const HARVEST_INTERVAL = 4;

export function forward(yaw) { return [Math.sin(yaw), 0, Math.cos(yaw)]; }
export function distanceXZ(a, b) { return Math.hypot(a[0] - b[0], a[2] - b[2]); }
export function cellPosition(p) { return p.map(v => Math.floor(v * 40)); }
export function toolPoint(position, yaw, radius, angle = 0) {
  const reach = Math.max(.65, Math.min(1.7, radius * .65));
  return [position[0] + Math.sin(yaw + angle) * reach, position[1] - .85,
    position[2] + Math.cos(yaw + angle) * reach];
}

// A complete arc is sampled by simulation ticks; each pair is a swept capsule.
// Render frames never determine which segment is cut.
export function swingAngle(progress) {
  const p = Math.max(0, Math.min(1, progress));
  return -.95 + 1.9 * (p * p * (3 - 2 * p));
}

// Fit the four sampled wheel contacts in local vehicle space. Derived pose only.
export function tractorGroundPose(heights) {
  if(heights.length!==4||!heights.every(Number.isFinite))throw Error('Four finite wheel contacts are required.');
  const rear=(heights[0]+heights[1])*.5,front=(heights[2]+heights[3])*.5;
  const left=(heights[0]+heights[2])*.5,right=(heights[1]+heights[3])*.5;
  const rise=(front-rear)/1.45,bank=(right-left)/1.26;
  return {height:(front+rear)*.5-rise*.035,pitch:Math.atan(rise),roll:Math.atan(bank)};
}

export function tractorProps(tractor, delivered = 0, canonicalBody = null) {
  const objects = [];
  const s = Math.sin(tractor.yaw), c = Math.cos(tractor.yaw);
  const pitch=tractor.pitch||0,roll=tractor.roll||0,cp=Math.cos(pitch),sp=Math.sin(pitch),cr=Math.cos(roll),sr=Math.sin(roll);
  const point = (x, y, z) => {
    const py=cp*y+sp*z,pz=cp*z-sp*y,px=cr*x-sr*py,ry=sr*x+cr*py;
    return [tractor.position[0]+c*px+s*pz,tractor.position[1]+ry,tractor.position[2]-s*px+c*pz];
  };
  const box = (x, y, z, sx, sy, sz, material) => objects.push({ position: point(x, y, z), size: [sx, sy, sz], material });
  // Historical generator 1/2 presentation remains stable for existing replays.
  const fill = (x, y, z, nx, ny, nz, mat, q = .18) => {
    for (let iz = 0; iz < nz; iz++) for (let iy = 0; iy < ny; iy++) for (let ix = 0; ix < nx; ix++)
      box(x + (ix - (nx - 1) / 2) * q, y + (iy - (ny - 1) / 2) * q, z + (iz - (nz - 1) / 2) * q, q, q, q, mat);
  };
  if (canonicalBody) objects.push(...canonicalBody);
  else {
  fill(0, .48, 0, 5, 2, 10, 9);
  fill(0, .86, .54, 5, 3, 6, 8);
  fill(0, 1.05, -.5, 4, 1, 3, 15);
  fill(0, 1.33, -.75, 4, 3, 1, 15);
  fill(-.32, 1.65, .65, 1, 6, 1, 9, .09);
  box(-.4, 1.06, 1.08, .17, .17, .12, 10);
  box(.4, 1.06, 1.08, .17, .17, .12, 10);
  for (const axle of [-.69, .76]) for (const side of [-1, 1]) {
    const radius = axle < 0 ? .51 : .34;
    const wheelY = radius;
    for (let i = 0; i < 16; i++) {
      const a = i * Math.PI / 8 + tractor.wheel;
      box(side * .63, wheelY + Math.sin(a) * radius * .78, axle + Math.cos(a) * radius * .78,
        .23, radius * .46, radius * .46, 15);
    }
    box(side * .78, wheelY, axle, .12, radius * .7, radius * .7, 13);
  }
  // Three metre mower header, with event-clock teeth and reel.
  for (let i = 0; i < 20; i++) {
    const x = -1.425 + i * .15;
    box(x, .22, 1.45, .15, .15, .45, 8);
    box(x, .15, 1.75 + (tractor.cutting ? .035 * Math.sin(tractor.wheel * 14 + i) : 0), .08, .08, .28, 9);
  }
  }
  // Generator 3's pad/posts are canonical farm cells. Delivered ownership is
  // reported by the HUD; no noninteractive crate is added over editable cells.
  if (canonicalBody) return objects;
  // Retained historical delivery markers for generation 1/2 captures.
  const crateHeight = .20 + Math.min(.45, delivered / 400000);
  objects.push({ position: [DEPOT[0], .04, DEPOT[2]], size: [2.5, .08, 1.8], material: 14 });
  objects.push({ position: [DEPOT[0] + .95, .42, DEPOT[2] + .5], size: [.10, .84, .10], material: 4 });
  objects.push({ position: [DEPOT[0] - .95, .42, DEPOT[2] + .5], size: [.10, .84, .10], material: 4 });
  objects.push({ position: [DEPOT[0], .8, DEPOT[2] + .5], size: [2, .1, .1], material: 4 });
  if (delivered) objects.push({ position: [DEPOT[0], crateHeight / 2 + .08, DEPOT[2]], size: [1.5, crateHeight, .85], material: 13 });
  return objects;
}

// Simple deterministic procedural audio. The event ledger uses simulation time.
export class FieldAudio {
  constructor() { this.context = null; this.enabled = true; this.events = []; this.sequence = 0; this.engine = null; }
  unlock() {
    if (!this.context) {
      const Audio = globalThis.AudioContext || globalThis.webkitAudioContext;
      if (!Audio) return;
      this.context = new Audio();
      this.master = this.context.createGain(); this.master.gain.value = .28;
      this.master.connect(this.context.destination);
    }
    this.context.resume().catch(() => {});
  }
  emit(kind, tick, strength = 1) {
    const event = { sequence: this.sequence++, kind, tick, seconds: tick / FIXED_HZ, strength };
    this.events.push(event);
    if (this.events.length > 16384) this.events.shift();
    if (!this.enabled || !this.context || this.context.state !== 'running') return;
    const ctx = this.context, at = ctx.currentTime;
    const length = kind === 'deliver' ? .46 : kind === 'cut' ? .14 : .10;
    const gain = ctx.createGain(); gain.connect(this.master);
    gain.gain.setValueAtTime(Math.min(1, .4 * strength), at);
    gain.gain.exponentialRampToValueAtTime(.001, at + length);
    if (kind === 'cut' || kind === 'land' || kind === 'step') {
      const buffer = ctx.createBuffer(1, Math.ceil(ctx.sampleRate * length), ctx.sampleRate);
      const data = buffer.getChannelData(0); let seed = (event.sequence * 1664525 + 1013904223) >>> 0;
      for (let i = 0; i < data.length; i++) { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; data[i] = ((seed >>> 8) / 8388608 - 1) * (1 - i / data.length); }
      const source = ctx.createBufferSource(); source.buffer = buffer;
      const filter = ctx.createBiquadFilter(); filter.type = 'bandpass';
      filter.frequency.value = kind === 'cut' ? 2100 : kind === 'land' ? 420 : 190;
      filter.Q.value = .6; source.connect(filter); filter.connect(gain); source.start(at); source.stop(at + length);
    } else {
      const osc = ctx.createOscillator(); osc.type = 'sine';
      osc.frequency.setValueAtTime(kind === 'deliver' ? 523.25 : 760, at);
      osc.frequency.exponentialRampToValueAtTime(kind === 'deliver' ? 1046.5 : 1100, at + length * .7);
      osc.connect(gain); osc.start(at); osc.stop(at + length);
    }
  }
  engineSound(active, speed = 0) {
    if (!this.context) return;
    if (!this.engine) {
      const oscillator = this.context.createOscillator(), gain = this.context.createGain();
      oscillator.type = 'sawtooth'; oscillator.frequency.value = 39;
      const filter = this.context.createBiquadFilter(); filter.type = 'lowpass'; filter.frequency.value = 170;
      oscillator.connect(filter); filter.connect(gain); gain.connect(this.master); gain.gain.value = 0; oscillator.start();
      this.engine = { oscillator, gain };
    }
    const t = this.context.currentTime;
    this.engine.gain.gain.setTargetAtTime(active && this.enabled ? .13 : 0, t, .10);
    this.engine.oscillator.frequency.setTargetAtTime(34 + Math.abs(speed) * 8, t, .12);
  }
  toggle() { this.enabled = !this.enabled; if (this.master) this.master.gain.value = this.enabled ? .28 : 0; return this.enabled; }
}
