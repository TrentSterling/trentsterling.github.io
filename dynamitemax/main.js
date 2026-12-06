const $ = id => document.getElementById(id);
const canvas = $('world'), message = $('message');
const miningMode = !new URLSearchParams(location.search).has('lab') && new URLSearchParams(location.search).get('scene') !== 'expedition';
const camera = { yaw: -4, pitch: 8, zoom: 1.25, panX: 2, panY: -1.6 };
const poseState = { ticks:0, facing:1, lastAcceptedThrowTick:-Infinity };
const diagnostics = window.__dm = {
  version: '0.2.0', ready: false, renderer: 'WebGPU', errors: [], adapterAttempts: [], camera,
  frames: 0, fps: 0, frameMs: 0, cpuSubmitMs: 0, visibleSlabs: 7,
  gamepad: { supported: typeof navigator.getGamepads === 'function', connected: false, id: '', mapping: '', index: -1 },
  audio: { scheduledThrows:0, scheduledExplosions:0, impactEvents:0, scheduledImpacts:0, activeVoices:0, maxVoices:8, muted:false, errors:[] },
  player: {}, simulationHz: 60, simulationDroppedSeconds: 0,
  snapshot() { return JSON.parse(JSON.stringify(this)); }
};
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
let mask = 15;
let activeBackend = null, frameRequest = 0, resizeObserver = null;
function updateDetails() {
  const d = diagnostics, adapter = d.adapter || {}, kb = n => `${((n || 0) / 1024).toFixed(1)} KiB`;
  const lines = [
    `Renderer: ${d.renderer} · Rust/WASM ${d.wasmExecuted ? 'executed' : 'starting'}`,
    ...(d.compatibilityReason ? [`Compatibility: ${d.compatibilityReason}`, 'Compatibility/software rendering verifies function, not hardware performance.'] : []),
    `Adapter: ${[adapter.vendor, adapter.architecture, adapter.description].filter(Boolean).join(' / ') || 'not reported'}`,
    `Adapter path: ${d.adapterPath || 'none available'}`,
    ...d.adapterAttempts.map(a => `  ${a.path}: ${a.result}`),
    `Fallback adapter: ${adapter.isFallbackAdapter == null ? 'not reported' : adapter.isFallbackAdapter ? 'yes' : 'no'}`,
    `Grid: ${(d.grid || []).join(' × ')} cells`,
    `Slabs: 1 m front + 1 m play + 1 m rear`,
    `Occupied front / play / rear: ${(d.occupiedPerSlab || []).map(n => n.toLocaleString()).join(' / ')}`,
    `Mesh: ${(d.quads || 0).toLocaleString()} quads`,
    `BOOM: ${d.boom?.[0]||0} blasts / ${d.fragments||0} active fragments / ${d.boom?.[5]||0} queued material cells / ${d.boom?.[6]||0} settled`,
    `Rust module: ${kb(d.wasmBytes)} raw`,
    `HTTP bodies (${d.transfer?.entryCount || 0}/${d.transfer?.expectedEntryCount || 5} entries): ${kb(d.transfer?.decodedBodyBytes)} decoded · ${kb(d.transfer?.encodedBodyBytes)} encoded`,
    `HTTP transfer incl. headers: ${kb(d.transfer?.transferBytes)}; zero can mean cache/unavailable`,
    `WASM linear memory: ${kb(d.wasmMemoryBytes)}`,
    `Terrain arena: ${kb(d.terrainBytes)}`,
    `GPU mesh: ${kb(d.gpuMeshBytes)}`,
    ...(d.software ? [`CPU raster: ${d.software.width} × ${d.software.height} · ${d.software.rasterMs.toFixed(1)} ms`, `CPU buffers: ${kb(d.software.bufferBytes)} · ${d.software.rasterFrames} rasterized / ${d.software.cachedFrames} cached frames`, 'CPU test rAF cadence is not renderer throughput or GPU validation.'] : []),
    `Meshing: ${(d.generationMs || 0).toFixed(1)} ms`,
    `CPU ${d.software ? 'frame work' : 'encode/submit'}: ${d.cpuSubmitMs.toFixed(2)} ms`,
    `Frame interval: ${d.frameMs.toFixed(2)} ms`,
    `Viewport: ${d.viewport?.width || 0} × ${d.viewport?.height || 0} px`,
    `Max: ${(d.player.x || 0).toFixed(2)} m X · ${(d.player.feetY || 0).toFixed(2)} m feet · ${d.player.grounded ? 'grounded' : 'airborne'}`,
    `Rust simulation: ${d.simulationHz} Hz · ${d.player.ticks || 0} ticks · ${d.simulationDroppedSeconds.toFixed(3)} s catch-up dropped`,
    `Controller: ${d.gamepad.connected ? d.gamepad.id : d.gamepad.supported ? 'not detected; press a controller button' : 'Gamepad API unavailable'}`,
    `Controller mapping: ${d.gamepad.connected ? d.gamepad.mapping || 'unmapped; camera input disabled' : 'standard Xbox layout'}`,
    'Xbox: left stick move · A jump · right stick camera · LT/RT zoom · Y reset view',
    `Frames: ${d.frames} · Errors: ${d.errors.length}`,
    'Frame interval and CPU submission are not GPU execution time.'
  ];
  $('diagnostic-values').textContent = lines.join('\n');
}
function fail(error) {
  diagnostics.errors.push(String(error?.message || error));
  diagnostics.ready = false;
  cancelAnimationFrame(frameRequest); resizeObserver?.disconnect(); activeBackend?.dispose(); activeBackend = null;
  message.hidden = false;
  const details = $('diagnostics');
  message.replaceChildren();
  const title = document.createElement('h2'), text = document.createElement('p');
  title.textContent = 'The renderer could not start';
  text.textContent = error?.message || String(error);
  message.append(title, text, details);
  if (diagnostics.rendererRequest !== 'software') {
    const link = document.createElement('a'), url = new URL(location.href);
    url.searchParams.set('renderer', 'software'); link.href = url.href;
    link.className = 'software-link'; link.textContent = 'Open CPU test mode';
    message.append(link);
  }
  details.open = true;
  $('performance').textContent = 'Renderer unavailable';
  updateDetails();
  console.error(error);
}
const shader = `
struct Camera { right: vec4f, up: vec4f, forward: vec4f, focus: vec4f, actor: vec4f, poseX: vec4f, poseY: vec4f, poseZ: vec4f }
@group(0) @binding(0) var<uniform> cam: Camera;
struct Output { @builtin(position) position: vec4f, @location(0) color: vec3f, @location(1) @interpolate(flat) slab: u32, @location(2) world: vec3f, @location(3) @interpolate(flat) actor: u32 }
@vertex fn vertex(@builtin(vertex_index) vi: u32, @location(0) data: vec4u) -> Output {
  let corners = array<vec2f,6>(vec2f(0,0),vec2f(1,0),vec2f(0,1),vec2f(0,1),vec2f(1,0),vec2f(1,1));
  let origin = vec3f(f32(data.x & 1023u),f32((data.x >> 10u) & 1023u),f32((data.x >> 20u) & 1023u));
  let ext = corners[vi] * vec2f(f32(data.y & 65535u), f32(data.y >> 16u));
  let dir = data.w & 7u;
  var offset = vec3f(ext.x,ext.y,0);
  if (dir < 2u) { offset = vec3f(0,ext.x,ext.y); }
  else if (dir < 4u) { offset = vec3f(ext.x,0,ext.y); }
  var world = (origin + offset) * 0.0625;
  if ((data.w & 32u) != 0u) { let p = vec4f(world,1); world = vec3f(dot(cam.poseX,p),dot(cam.poseY,p),dot(cam.poseZ,p)) + cam.actor.xyz; }
  let relative = world - cam.focus.xyz;
  var out: Output;
  out.position = vec4f(dot(relative,cam.right.xyz)*cam.right.w, dot(relative,cam.up.xyz)*cam.up.w, 0.4 + dot(relative,cam.forward.xyz)/128.0, 1);
  let rgb = vec3f(f32(data.z & 255u),f32((data.z >> 8u) & 255u),f32((data.z >> 16u) & 255u))/255.0;
  let shade = array<f32,6>(0.72,0.86,0.50,1.08,0.97,0.64);
  let corner = u32(corners[vi].x) + 2u * u32(corners[vi].y);
  let occlusion = f32((data.w >> (8u + 2u * corner)) & 3u);
  out.color = rgb * shade[dir] * (1.0 - 0.15 * occlusion);
  out.slab = (data.w >> 3u) & 3u;
  out.world = world; out.actor = data.w & 32u;
  return out;
}
@fragment fn fragment(input: Output) -> @location(0) vec4f {
  if ((u32(cam.focus.w) & (1u << input.slab)) == 0u) { discard; }
  // Dithered presentation of foreground occlusion; authoritative cells stay solid.
  let delta = input.world - (cam.actor.xyz + vec3f(0.4375,0.84375,0.3125));
  let ellipse = vec2f(dot(delta,cam.right.xyz)/0.75,dot(delta,cam.up.xyz)/1.15);
  // Include the closing plane of foreground cells ending at Z1.25.
  if (cam.actor.w > 0.5 && input.actor == 0u && input.world.z <= 1.25001 &&
      dot(delta,cam.forward.xyz) < 0.0 && dot(ellipse,ellipse) < 1.0) {
    let pixel = vec2u(input.position.xy);
    if (((pixel.x | pixel.y) & 1u) != 0u) { discard; }
  }
  return vec4f(input.color,1);
}`;

function syncControls() {
  for (const id of ['yaw', 'pitch', 'zoom']) $(id).value = camera[id];
  $('yaw-value').value = `${Math.round(camera.yaw)}°`;
  $('pitch-value').value = `${Math.round(camera.pitch)}°`;
  $('zoom-value').value = `${camera.zoom.toFixed(2)}×`;
}
for (const id of ['yaw', 'pitch', 'zoom']) $(id).oninput = e => { camera[id] = +e.target.value; syncControls(); };
$('camera-toggle').onclick = e => {
  const controls = $('camera-controls');
  controls.hidden = !controls.hidden;
  e.currentTarget.setAttribute('aria-expanded', String(!controls.hidden));
};
const slabButtons = [...document.querySelectorAll('[data-slab]')];
for (const button of slabButtons) button.onclick = () => {
  mask ^= 1 << +button.dataset.slab;
  button.setAttribute('aria-pressed', String(!!(mask & (1 << +button.dataset.slab))));
  diagnostics.visibleSlabs = mask & 7;
};
function resetCamera() {
  Object.assign(camera, miningMode?{yaw:0,pitch:3,zoom:.9,panX:0,panY:.6}:{ yaw: -4, pitch: 8, zoom: 1.25, panX: 2, panY: -1.6 });
  mask = 15; diagnostics.visibleSlabs = 7;
  for (const b of slabButtons) b.setAttribute('aria-pressed', 'true');
  syncControls();
}
$('reset').onclick = () => { resetCamera(); canvas.focus({ preventScroll: true }); inputFocused = true; };
let sandbox=false;
let miningDig=false,miningDown=false,miningRecall=false,miningBuy=false,padDig=false,padAimY=0,padRecallDown=false,padBuyDown=false,lastMineEvent=0;
let miningToast='', miningToastUntil=0;
function mineAction(kind){ if(kind==='recall')miningRecall=true;if(kind==='buy')miningBuy=true;inputFocused=true;canvas.focus({preventScroll:true});armAudio(); }
for(const [id,down] of [['dig',false],['dig-down',true]]) {
 const button=$(id);button.addEventListener('pointerdown',e=>{e.preventDefault();button.setPointerCapture(e.pointerId);miningDig=true;miningDown=down;inputFocused=true;armAudio();});
 for(const name of ['pointerup','pointercancel','lostpointercapture','blur'])button.addEventListener(name,()=>{miningDig=false;miningDown=false;});
 button.addEventListener('keydown',e=>{if(e.code==='Space'||e.code==='Enter'){e.preventDefault();miningDig=true;miningDown=down;inputFocused=true;}});
 button.addEventListener('keyup',()=>{miningDig=false;miningDown=false;});
}
$('recall').onclick=()=>mineAction('recall');$('upgrade').onclick=()=>mineAction('buy');
for(const id of ['dig','dig-down','recall','upgrade','mining-status'])$(id).hidden=!miningMode;

$('mode').hidden=miningMode;
$('mode').onclick=()=>{sandbox=!sandbox;$('mode').textContent=sandbox?'Play expedition':'Sandbox';canvas.focus({preventScroll:true});inputFocused=true;};
const heldKeys = new Set(), touchDirections = new Map();
const SIM_STEP = 1 / 60;
let throwQueued=false, gamepadThrowDown=false, audio=null, audioMaster=null, muted=false;
const soundVoices=new Set();
let lastImpactAudio=-Infinity;
let labReplay = null;
let playerCore = null, jumpQueued = false, gamepadAxis = 0, gamepadJumpDown = false;
let inputFocused = document.hasFocus(), simAccumulator = 0, simPrevious = 0;
// Local observations only: no reward state, networking or inference of enjoyment.
const playtest=diagnostics.playtest={schema:1,method:'Browser-sampled positions; not a deterministic route oracle',galleryEntries:0,galleryReturns:0,postArrivalThrows:0,worldResets:0,recoveries:0,approachesObserved:[],events:[],humanFunVerified:false};
let roomPreviousX=null,roomApproach=null,roomArrived=false,roomReturnEligible=false;
function roomEvent(kind,extra={}) {
  playtest.events.push({kind,tick:playerCore?.player_state(5)||0,...extra});
  if(playtest.events.length>32)playtest.events.shift();
}
function observeRoom() {
  const phase=playerCore?.expedition_state?.()||0;
  if(phase===0){roomArrived=false;roomReturnEligible=false;return;}
  if(phase===1&&!roomArrived){roomArrived=true;roomReturnEligible=true;playtest.galleryEntries++;roomEvent('idol-collected');}
  if(phase===2&&roomReturnEligible){roomReturnEligible=false;playtest.galleryReturns++;roomEvent('returned-with-idol');}
}

function clearMovementInput() {
  stopAudio();
  poseState.lastAcceptedThrowTick = -Infinity;
  miningDig=miningDown=miningRecall=miningBuy=padDig=false;padAimY=0;padRecallDown=padBuyDown=false;
  heldKeys.clear(); touchDirections.clear(); throwQueued=false; gamepadThrowDown=false; jumpQueued = false; gamepadAxis = 0; gamepadJumpDown = false;
  simAccumulator = 0; simPrevious = 0;
  for (const button of document.querySelectorAll('[data-move]')) button.setAttribute('aria-pressed', 'false');
}
function movementAxis() {
  let axis = gamepadAxis + (heldKeys.has('KeyD') || heldKeys.has('ArrowRight') ? 1 : 0) - (heldKeys.has('KeyA') || heldKeys.has('ArrowLeft') ? 1 : 0);
  for (const value of touchDirections.values()) axis += value;
  return clamp(axis, -1, 1);
}
function advancePlayer(now) {
  if (!playerCore) return;
  if (!simPrevious || !inputFocused || document.hidden) { simPrevious = now; simAccumulator = 0; return; }
  const elapsed = Math.max(0, (now - simPrevious) / 1000), bounded = Math.min(elapsed, .1);
  simPrevious = now; simAccumulator += bounded; diagnostics.simulationDroppedSeconds += elapsed - bounded;
  let steps = 0;
  while (simAccumulator >= SIM_STEP && steps < 5) {
    const command = labReplay ? labReplay.before([movementAxis(), jumpQueued ? 1 : 0, throwQueued ? 1 : 0]) : [movementAxis(), jumpQueued ? 1 : 0, throwQueued ? 1 : 0];
    if (!command) { simAccumulator = 0; return; }
    playerCore.player_tick(command[0], command[1]);
    if(miningMode){
      const ay=miningDown||heldKeys.has('KeyS')||heldKeys.has('ArrowDown')||padAimY>.5?-1:heldKeys.has('KeyW')||heldKeys.has('ArrowUp')||padAimY<-.5?1:0;
      const ax=ay?0:(Math.abs(command[0])>.1?Math.sign(command[0]):poseState.facing);
      playerCore.mining_tick((miningDig||padDig||heldKeys.has('KeyF')?1:0)|(miningRecall?2:0)|(miningBuy?4:0),ax,ay);
      miningRecall=miningBuy=false;
    }
    const poseTick=playerCore.player_state(5), poseVX=playerCore.player_state(2);
    if(poseTick<poseState.ticks)poseState.lastAcceptedThrowTick=-Infinity;
    poseState.ticks=poseTick;
    if(Math.abs(poseVX)>.05)poseState.facing=Math.sign(poseVX);
    if (command[2]) { const accepted=playerCore.boom_throw?.(); if(accepted){throwSound();poseState.lastAcceptedThrowTick=poseTick;diagnostics.throws=(diagnostics.throws||0)+1;if(roomArrived)playtest.postArrivalThrows++;} throwQueued=false; }
    throwQueued = false;
    playerCore.boom_tick?.();
    const impact=playerCore.boom_impact?.()||0;
    if(impact){diagnostics.audio.impactEvents++;impactSound(impact);}
    labReplay?.after();
    if(playerCore.stat?.(14)){jumpQueued=false;simAccumulator=0;return;}
    jumpQueued = false; simAccumulator -= SIM_STEP; steps++;
  }
  if (simAccumulator >= SIM_STEP) {
    const discarded = simAccumulator - simAccumulator % SIM_STEP;
    diagnostics.simulationDroppedSeconds += discarded; simAccumulator %= SIM_STEP;
  }
}
const moveKeys = new Set(['KeyA', 'KeyD', 'ArrowLeft', 'ArrowRight', 'Space', 'KeyG', 'KeyR', 'KeyF', 'KeyE', 'KeyU', 'KeyS', 'KeyW', 'ArrowUp', 'ArrowDown']);
window.addEventListener('keydown', event => {
  if (!moveKeys.has(event.code) || event.target.closest?.('input,select,textarea,[contenteditable="true"]')) return;
  if (event.code === 'Space' && event.target.closest?.('button')) return;
  event.preventDefault(); inputFocused = true;
  if (event.code === 'Space' && !heldKeys.has(event.code)) jumpQueued = true;
  if(event.code==='KeyG' && !heldKeys.has(event.code)) queueThrow();
  if(miningMode&&event.code==='KeyE'&&!heldKeys.has(event.code))mineAction('recall');
  if(miningMode&&event.code==='KeyU'&&!heldKeys.has(event.code))mineAction('buy');
  if(miningMode&&event.code==='KeyF')armAudio();
  if(event.code==='KeyR' && !heldKeys.has(event.code)) resetWorld();
  heldKeys.add(event.code);
});
window.addEventListener('keyup', event => heldKeys.delete(event.code));
window.addEventListener('blur', () => { inputFocused = false; clearMovementInput(); });
window.addEventListener('pagehide',stopAudio);
window.addEventListener('focus', () => { inputFocused = true; simPrevious = 0; });
document.addEventListener('visibilitychange', () => { clearMovementInput(); inputFocused = !document.hidden && document.hasFocus(); });
for (const button of document.querySelectorAll('[data-move]')) {
  button.addEventListener('pointerdown', event => {
    event.preventDefault(); inputFocused = true; button.setPointerCapture(event.pointerId);
    touchDirections.set(event.pointerId, +button.dataset.move); button.setAttribute('aria-pressed', 'true');
  });
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) button.addEventListener(name, event => {
    touchDirections.delete(event.pointerId);
    button.setAttribute('aria-pressed', String([...touchDirections.values()].includes(+button.dataset.move)));
  });
  button.addEventListener('keydown', event => {
    if (event.code !== 'Space' && event.code !== 'Enter') return;
    event.preventDefault(); inputFocused = true;
    touchDirections.set(`key${button.dataset.move}`, +button.dataset.move); button.setAttribute('aria-pressed', 'true');
  });
  const releaseKey = () => { touchDirections.delete(`key${button.dataset.move}`); button.setAttribute('aria-pressed', String([...touchDirections.values()].includes(+button.dataset.move))); };
  button.addEventListener('keyup', event => { if (event.code === 'Space' || event.code === 'Enter') releaseKey(); });
  button.addEventListener('blur', releaseKey);
}
$('jump').addEventListener('pointerdown', event => { event.preventDefault(); inputFocused = true; jumpQueued = true; });
$('jump').onclick = event => { if (event.detail === 0) { inputFocused = true; jumpQueued = true; } };
$('reset-max').onclick = () => { labReplay?.cancel(); playtest.recoveries++;roomEvent('safe-recovery');roomPreviousX=null;roomApproach=null;roomReturnEligible=false;if(miningMode)playerCore?.mining_tick(2,0,0);else playerCore?.player_reset(); clearMovementInput(); canvas.focus({ preventScroll: true }); inputFocused = true; activeBackend?.invalidate?.(); };
function stopAudio() {
  lastImpactAudio=-Infinity;
  for(const voice of [...soundVoices]) { try {voice.source.stop();} catch {} voice.source.disconnect();voice.gain.disconnect();soundVoices.delete(voice); }
  diagnostics.audio.activeVoices=0;
}
function audioFailure(error) {
  if(diagnostics.audio.errors.length<4)diagnostics.audio.errors.push(String(error?.message||error));
  stopAudio();
}
function armAudio() {
  if(muted)return;
  try {
    if(!audio && typeof window.AudioContext==='function') {
      audio=new AudioContext();audioMaster=audio.createGain();audioMaster.gain.value=1;audioMaster.connect(audio.destination);
    }
    const resumed=audio?.resume?.();resumed?.catch?.(audioFailure);
  } catch(error) {audioFailure(error);}
}
function soundVoice(source,gain,duration) {
  while(soundVoices.size>=8){const old=soundVoices.values().next().value;try{old.source.stop();}catch{}old.source.disconnect();old.gain.disconnect();soundVoices.delete(old);}
  const voice={source,gain};soundVoices.add(voice);diagnostics.audio.activeVoices=soundVoices.size;
  source.connect(gain);gain.connect(audioMaster);
  source.onended=()=>{source.disconnect();gain.disconnect();soundVoices.delete(voice);diagnostics.audio.activeVoices=soundVoices.size;};
  source.start(audio.currentTime);source.stop(audio.currentTime+duration);
}
function noiseVoice(duration,level) {
  const buffer=audio.createBuffer(1,Math.floor(audio.sampleRate*duration),audio.sampleRate),samples=buffer.getChannelData(0);
  let seed=12345;for(let i=0;i<samples.length;i++){seed=(Math.imul(seed,1664525)+1013904223)|0;samples[i]=(seed/2147483648)*(1-i/samples.length)**2;}
  const source=audio.createBufferSource(),gain=audio.createGain();source.buffer=buffer;gain.gain.value=level;soundVoice(source,gain,duration);
}
function throwSound() {
  if(!audio||muted||audio.state!=='running')return;
  try {
    const now=audio.currentTime,osc=audio.createOscillator(),gain=audio.createGain();osc.type='sine';osc.frequency.setValueAtTime(420,now);osc.frequency.exponentialRampToValueAtTime(170,now+.075);
    gain.gain.setValueAtTime(.0001,now);gain.gain.linearRampToValueAtTime(.065,now+.006);gain.gain.exponentialRampToValueAtTime(.0001,now+.09);soundVoice(osc,gain,.10);noiseVoice(.12,.045);
    diagnostics.audio.scheduledThrows++;
  } catch(error) {audioFailure(error);}
}
function impactSound(speed) {
  if(!audio||muted||audio.state!=='running'||speed<128||audio.currentTime-lastImpactAudio<.035)return;
  try {
    const now=audio.currentTime,strength=clamp(speed/768,0,1),osc=audio.createOscillator(),gain=audio.createGain();
    lastImpactAudio=now;osc.type='triangle';osc.frequency.setValueAtTime(520,now);osc.frequency.exponentialRampToValueAtTime(180,now+.028);
    gain.gain.setValueAtTime(.0001,now);gain.gain.linearRampToValueAtTime(.022+.035*strength,now+.002);gain.gain.exponentialRampToValueAtTime(.0001,now+.04);
    soundVoice(osc,gain,.045);noiseVoice(.035,.03*strength);diagnostics.audio.scheduledImpacts++;
  } catch(error) {audioFailure(error);}
}
function queueThrow() { throwQueued=true; inputFocused=true; armAudio(); }
function resetWorld(cancelReplay = true) { if(!playerCore)return; if(cancelReplay)labReplay?.cancel(); roomEvent('world-reset');playtest.worldResets++;roomPreviousX=null;roomApproach=null;roomArrived=false;roomReturnEligible=false;if(miningMode)playerCore.mining_start();else playerCore.world_reset(); poseState.facing=1;lastMineEvent=0; clearMovementInput(); diagnostics.resets=(diagnostics.resets||0)+1; canvas.focus({preventScroll:true});inputFocused=true; }
$('throw').addEventListener('pointerdown',e=>{e.preventDefault();queueThrow();});
$('throw').onclick=e=>{if(e.detail===0)queueThrow();};
$('reset-world').onclick=resetWorld;
$('sound').onclick=()=>{muted=!muted;diagnostics.audio.muted=muted;if(muted){if(audioMaster)audioMaster.gain.value=0;stopAudio();}else{armAudio();if(audioMaster)audioMaster.gain.value=1;}$('sound').textContent=muted?'Sound off':'Sound on';$('sound').setAttribute('aria-pressed',String(!muted));};
function explosionSound() {
  if(!audio||muted||audio.state!=='running')return;
  try {
    const now=audio.currentTime,osc=audio.createOscillator(),gain=audio.createGain();osc.type='triangle';osc.frequency.setValueAtTime(120,now);osc.frequency.exponentialRampToValueAtTime(28,now+.35);
    gain.gain.setValueAtTime(.32,now);gain.gain.exponentialRampToValueAtTime(.001,now+.45);soundVoice(osc,gain,.46);noiseVoice(.22,.2);diagnostics.audio.scheduledExplosions++;
  } catch(error) {audioFailure(error);}
}
const GAMEPAD_DEADZONE = .18;
let gamepadResetDown = false, gamepadWorldResetDown = false;
function stickAxis(value = 0) {
  const magnitude = Math.abs(value);
  return magnitude > GAMEPAD_DEADZONE ? Math.sign(value) * (magnitude - GAMEPAD_DEADZONE) / (1 - GAMEPAD_DEADZONE) : 0;
}
function pollGamepad(dt) {
  const state = diagnostics.gamepad;
  if(!inputFocused)padDig=false;
  if (!state.supported || !inputFocused) { gamepadAxis = 0; gamepadJumpDown = gamepadThrowDown = gamepadResetDown = gamepadWorldResetDown = false; return; }
  let pads;
  try { pads = navigator.getGamepads(); }
  catch { state.supported = false; gamepadAxis = 0; gamepadJumpDown = gamepadThrowDown = gamepadResetDown = gamepadWorldResetDown = false; updateDetails(); return; }
  let pad = null;
  for (const candidate of pads) {
    if (!candidate?.connected) continue;
    if (!pad || candidate.mapping === 'standard') pad = candidate;
    if (pad.mapping === 'standard') break;
  }
  if (state.index !== (pad?.index ?? -1) || state.id !== (pad?.id || '') || state.mapping !== (pad?.mapping || '')) {
    Object.assign(state, { connected: !!pad, id: pad?.id || '', mapping: pad?.mapping || '', index: pad?.index ?? -1 });
    gamepadResetDown = gamepadJumpDown = gamepadThrowDown = gamepadWorldResetDown = false;
    const hint = $('controller-hint');
    hint.hidden = !pad;
    document.querySelector('.play-hint').textContent = miningMode?(pad?.mapping==='standard'?'Xbox: stick move/aim / A jump / RB dig / X bomb / B recall / LB upgrade':'A/D move / Space jump / F dig / W/S lift or aim / G bomb / E recall / U upgrade'):pad?.mapping === 'standard' ? 'Xbox: stick move / A jump / X throw / Menu reset temple' : 'Move: A/D or arrows / Jump: Space / Throw: G / Reset: R';
    hint.textContent = pad?.mapping === 'standard' ? 'Xbox: left stick move · A jump · right stick camera · LT/RT zoom · Y reset view' : 'Controller mapping is unavailable for movement.';
    updateDetails();
  }
  if (!pad || pad.mapping !== 'standard') { padDig=false;padAimY=0;gamepadAxis = 0; gamepadJumpDown = gamepadThrowDown = gamepadResetDown = gamepadWorldResetDown = false; return; }
  const worldReset = !!pad.buttons[9]?.pressed;
  if (worldReset && !gamepadWorldResetDown) { resetWorld(); gamepadWorldResetDown = true; return; }
  gamepadWorldResetDown = worldReset;
  gamepadAxis = stickAxis(pad.axes[0]);
  if(miningMode){padDig=!!pad.buttons[5]?.pressed;padAimY=pad.axes[1]||0;const recall=!!pad.buttons[1]?.pressed,buy=!!pad.buttons[4]?.pressed;if(recall&&!padRecallDown)miningRecall=true;if(buy&&!padBuyDown)miningBuy=true;padRecallDown=recall;padBuyDown=buy;}
  const throwing=!!pad.buttons[2]?.pressed;if(throwing&&!gamepadThrowDown)queueThrow();gamepadThrowDown=throwing;
  const jump = !!pad.buttons[0]?.pressed;
  if (jump && !gamepadJumpDown) jumpQueued = true;
  gamepadJumpDown = jump;
  const reset = !!pad.buttons[3]?.pressed;
  if (reset && !gamepadResetDown) { gamepadResetDown = true; resetCamera(); return; }
  gamepadResetDown = reset;
  const rx = stickAxis(pad.axes[2]), ry = stickAxis(pad.axes[3]);
  const zoom = (pad.buttons[7]?.value || 0) - (pad.buttons[6]?.value || 0);
  if (!(rx || ry || Math.abs(zoom) > .02)) return;
  camera.yaw = clamp(camera.yaw + rx * dt * 45, -40, 40);
  camera.pitch = clamp(camera.pitch - ry * dt * 35, 0, 45);
  camera.zoom = clamp(camera.zoom * Math.exp(zoom * dt * 1.2), .65, 3);
  syncControls();
}
const pointers = new Map();
let gesture = null, viewScale = 1;
const pointerState = () => {
  const p = [...pointers.values()];
  return p.length > 1 ? { x: (p[0].x + p[1].x) / 2, y: (p[0].y + p[1].y) / 2, distance: Math.hypot(p[0].x-p[1].x,p[0].y-p[1].y) } : { ...p[0], distance: 0 };
};
canvas.addEventListener('pointerdown', e => {
  if(miningMode&&$('camera-controls').hidden){canvas.focus({preventScroll:true});inputFocused=true;return;}
  canvas.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  gesture = pointerState();
});
canvas.addEventListener('pointermove', e => {
  if (!pointers.has(e.pointerId)) return;
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  const next = pointerState(), dx = next.x - gesture.x, dy = next.y - gesture.y;
  if (pointers.size > 1 || e.shiftKey || e.buttons === 2) {
    camera.panX -= dx * viewScale;
    camera.panY += dy * viewScale;
    if (gesture.distance && next.distance) camera.zoom = clamp(camera.zoom * next.distance / gesture.distance, .65, 3);
  } else {
    camera.yaw = clamp(camera.yaw + dx * .18, -40, 40);
    camera.pitch = clamp(camera.pitch + dy * .15, 0, 45);
  }
  gesture = next; syncControls();
});
for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) canvas.addEventListener(event, e => {
  pointers.delete(e.pointerId); gesture = pointers.size ? pointerState() : null;
});
canvas.addEventListener('contextmenu', e => e.preventDefault());
canvas.addEventListener('wheel', e => {
  e.preventDefault(); camera.zoom = clamp(camera.zoom * Math.exp(-e.deltaY * .001), .65, 3); syncControls();
}, { passive: false });

async function requestAdapter() {
  const attempts = [
    ['high-performance', { powerPreference: 'high-performance' }],
    ['default', undefined],
    ['compatibility', { featureLevel: 'compatibility' }],
    ['software fallback', { forceFallbackAdapter: true }]
  ];
  for (const [path, options] of attempts) {
    try {
      const adapter = options ? await navigator.gpu.requestAdapter(options) : await navigator.gpu.requestAdapter();
      diagnostics.adapterAttempts.push({ path, result: adapter ? 'available' : 'no adapter' });
      if (adapter) { diagnostics.adapterPath = path; return adapter; }
    } catch (error) {
      diagnostics.adapterAttempts.push({ path, result: String(error.message || error) });
      if (!(error instanceof TypeError)) throw error;
    }
  }
  return null;
}
function captureTransfer() {
  const selected = new Map(), navigation = performance.getEntriesByType('navigation')[0];
  if (navigation) selected.set('index.html', navigation);
  for (const entry of performance.getEntriesByType('resource')) {
    const url = new URL(entry.name, location.href), name = url.pathname.split('/').pop();
    if (url.origin === location.origin && ['style.css', 'main.js', 'actor-pose.js', 'core.wasm', 'instant.wasm', 'soft.wasm', 'webgl2.js', 'software.js'].includes(name)) selected.set(name, entry);
  }
  const files = [...selected].map(([name, entry]) => ({ name, encodedBodySize: entry.encodedBodySize || 0, decodedBodySize: entry.decodedBodySize || 0, transferSize: entry.transferSize || 0 }));
  diagnostics.transfer = {
    files, entryCount: files.length, expectedEntryCount: diagnostics.renderer === 'WebGPU' ? 5 : 6,
    encodedBodyBytes: files.reduce((sum, file) => sum + file.encodedBodySize, 0),
    decodedBodyBytes: files.reduce((sum, file) => sum + file.decodedBodySize, 0),
    transferBytes: files.reduce((sum, file) => sum + file.transferSize, 0),
    note: 'Actual browser timing entries; zero bytes can mean cache or unavailable timing data.'
  };
}
async function createWebGPU(adapter, core, count, initialMesh) {
  const device = await adapter.requestDevice();
  let depth, vertices, uniform, context, disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true; depth?.destroy(); vertices?.destroy(); uniform?.destroy(); context?.unconfigure(); device.destroy();
  };
  try {
  const info = adapter.info || {};
  diagnostics.adapter = { vendor: info.vendor || '', architecture: info.architecture || '', device: info.device || '', description: info.description || '', isFallbackAdapter: diagnostics.adapterPath === 'software fallback' ? true : info.isFallbackAdapter ?? adapter.isFallbackAdapter ?? null };
  device.addEventListener('uncapturederror', e => { if (!disposed) fail(e.error); });
  device.lost.then(info => { if (!disposed && info.reason !== 'destroyed') fail(new Error(`WebGPU device lost: ${info.message}`)); });
  context = canvas.getContext('webgpu');
  if (!context) throw new Error('A WebGPU canvas context could not be created.');
  const format = navigator.gpu.getPreferredCanvasFormat();
  context.configure({ device, format, alphaMode: 'opaque' });
  const module = device.createShaderModule({ code: shader });
  const compilation = await module.getCompilationInfo();
  const errors = compilation.messages.filter(x => x.type === 'error');
  if (errors.length) throw new Error(errors.map(x => x.message).join('; '));
  diagnostics.shaderCompilationErrors = errors.length;
  const pipeline = await device.createRenderPipelineAsync({
    layout: 'auto',
    vertex: { module, entryPoint: 'vertex', buffers: [{ arrayStride: 16, stepMode: 'instance', attributes: [{ shaderLocation: 0, offset: 0, format: 'uint32x4' }] }] },
    fragment: { module, entryPoint: 'fragment', targets: [{ format }] },
    primitive: { topology: 'triangle-list', cullMode: 'none' },
    depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' }
  });
  vertices = device.createBuffer({ size: ((core.mesh_capacity?.()||core.stat(13)||65536)+core.effects_capacity()) * 16, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
  diagnostics.gpuMeshBytes = count * 16;
  device.queue.writeBuffer(vertices, 0, initialMesh);
  uniform = device.createBuffer({ size: 128, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const bind = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: uniform } }] });
  return {
    maxDimension: device.limits.maxTextureDimension2D,
    adapter: diagnostics.adapter,
    setMesh(mesh,n) {count=n;device.queue.writeBuffer(vertices,0,mesh);},
    resize(width, height) {
      depth?.destroy(); depth = device.createTexture({ size: [width, height], format: 'depth24plus', usage: GPUTextureUsage.RENDER_ATTACHMENT });
    },
    draw(data) {
    device.queue.writeBuffer(uniform, 0, data);
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view: context.getCurrentTexture().createView(), clearValue: { r: .042, g: .115, b: .137, a: 1 }, loadOp: 'clear', storeOp: 'store' }],
      depthStencilAttachment: { view: depth.createView(), depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'discard' }
    });
    pass.setPipeline(pipeline); pass.setBindGroup(0, bind); pass.setVertexBuffer(0, vertices); pass.draw(6, count); pass.end();
    device.queue.submit([encoder.finish()]);
    },
    dispose
  };
  } catch (error) { dispose(); throw error; }
}
async function start() {
  const began = performance.now();
  const { actorPose } = await import('./actor-pose.js');
  const poseEnabled = new URLSearchParams(location.search).get('pose') !== 'static';
  const requested = new URLSearchParams(location.search).get('renderer');
  const aoEnabled = new URLSearchParams(location.search).get('ao') !== 'off';
  diagnostics.ambientOcclusion = { enabled:aoEnabled, levels:4, strength:.15, nonzeroQuads:0, changesCollision:false };
  const prepareMesh = mesh => {let nonzero=0;for(let i=3;i<mesh.length;i+=4){if(mesh[i]&0xff00)nonzero++;if(!aoEnabled)mesh[i]&=~0xff00;}diagnostics.ambientOcclusion.nonzeroQuads=nonzero;return mesh;};
  const foregroundReveal = new URLSearchParams(location.search).get('occlusion') === 'reveal';
  diagnostics.foregroundReveal = { enabled: foregroundReveal, mode: 'foreground-dither', radiusMetres: [.75,1.15], retainedPixelFraction: .25, changesCollision: false };
  diagnostics.rendererRequest = ['webgpu', 'webgl2', 'software'].includes(requested) ? requested : 'auto';
  if (!navigator.gpu) diagnostics.adapterAttempts.push({ path: 'WebGPU API', result: 'not exposed' });
  const tuningQuery=new URLSearchParams(location.search);
  const movementPreset=tuningQuery.get('lab')==='replay' && ['instant','soft'].includes(tuningQuery.get('movement')) ? tuningQuery.get('movement') : 'baseline';
  diagnostics.movementPreset=movementPreset;
  const coreUrl=movementPreset==='baseline'?'./core.wasm':`./lab/movement/${movementPreset}.wasm`;
  const [adapter, response] = await Promise.all([requested !== 'webgl2' && requested !== 'software' && navigator.gpu ? requestAdapter() : null, fetch(coreUrl)]);
  if (!response.ok) throw new Error(`The Rust module could not be loaded (${response.status}).`);
  const bytes = await response.arrayBuffer();
  const { instance } = await WebAssembly.instantiate(bytes);
  const core = instance.exports;
  const generated = performance.now(), initStatus = core.init();
  if (initStatus !== 0) throw new Error(`Rust terrain initialization failed (${initStatus}).`);
  for (const name of ['player_reset', 'player_tick', 'player_state']) if (typeof core[name] !== 'function') throw new Error(`Rust movement export is missing: ${name}.`);
  playerCore = core; core.player_reset();
  if(miningMode){core.mining_start();Object.assign(camera,{yaw:0,pitch:3,zoom:.9,panX:0,panY:.6});syncControls();}
  if (new URLSearchParams(location.search).get('lab') === 'replay') {
    const { createReplay } = await import('./lab/replay.js');
    labReplay = window.__dmReplay = await createReplay(core, bytes, () => { resetWorld(false); activeBackend?.invalidate?.(); });
  }
  diagnostics.generationMs = performance.now() - generated;
  diagnostics.wasmBytes = bytes.byteLength;
  diagnostics.wasmMemoryBytes = core.memory.buffer.byteLength;
  diagnostics.wasmExecuted = true;
  const stats = Array.from({ length: 15 }, (_, i) => core.stat(i));
  diagnostics.grid = stats.slice(0, 3); diagnostics.metres = diagnostics.grid.map(x => x / 16);
  diagnostics.tileCount = stats[3]; diagnostics.mixedTiles = stats[4];
  diagnostics.occupiedPerSlab = stats.slice(5, 8); diagnostics.quadsPerSlab = stats.slice(8, 11);
  diagnostics.cosmeticQuads = stats[11]; diagnostics.terrainBytes = stats[12]; diagnostics.overflow = stats[14];
  let count = core.mesh_count();
  const initialMesh=prepareMesh(new Uint32Array(core.memory.buffer,core.mesh_ptr(),count*4).slice());
  diagnostics.quads = count; diagnostics.triangles = count * 2;
  captureTransfer();
  if (!adapter && requested === 'webgpu') throw new Error('Strict WebGPU mode: no adapter is available. Rust/WASM executed successfully; no compatibility renderer was loaded.');
  if (requested === 'software') {
    diagnostics.renderer = 'CPU software test';
    diagnostics.compatibilityReason = 'explicit CPU test mode; GPU rendering is not being exercised';
    const { createSoftware } = await import('./software.js');
    activeBackend = createSoftware(canvas, initialMesh, count);
    diagnostics.adapter = activeBackend.adapter; diagnostics.software = activeBackend.stats;
    diagnostics.adapterPath = 'CPU test rasterizer';
    const note = $('backend-note'); note.hidden = false; note.textContent = 'CPU functional QA · GPU unverified';
  } else if (adapter) activeBackend = await createWebGPU(adapter, core, count, initialMesh);
  else {
    diagnostics.renderer = 'WebGL2 compatibility';
    diagnostics.compatibilityReason = requested === 'webgl2' ? 'explicitly selected' : 'WebGPU adapter unavailable';
    const { createWebGL2 } = await import('./webgl2.js');
    activeBackend = createWebGL2(canvas, initialMesh, count, fail);
    diagnostics.adapter = activeBackend.adapter;
    diagnostics.adapterPath = 'WebGL2 compatibility';
    const note = $('backend-note'); note.hidden = false;
    note.textContent = diagnostics.adapter.isFallbackAdapter ? 'Software rendering · functional QA' : 'Compatibility path · hardware not qualified';
  }
  const backend = activeBackend;
  diagnostics.meshBytes = count * 16;
  diagnostics.gpuMeshBytes = diagnostics.software ? 0 : count * 16;
  diagnostics.drawCalls = diagnostics.software ? 0 : 1;
  captureTransfer();
  const data = new Float32Array(32), playerState = new Float32Array(9);
  let width = 0, height = 0, resizePending = true;
  resizeObserver = new ResizeObserver(() => { resizePending = true; }); resizeObserver.observe(canvas);
  const resize = () => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2), max = backend.maxDimension;
    const w = Math.max(1, Math.min(max, Math.round(canvas.clientWidth * dpr))), h = Math.max(1, Math.min(max, Math.round(canvas.clientHeight * dpr)));
    if (w !== width || h !== height) {
      width = canvas.width = w; height = canvas.height = h;
      backend.resize(width, height);
      diagnostics.viewport = { cssWidth: canvas.clientWidth, cssHeight: canvas.clientHeight, width, height, dpr };
      diagnostics.depthTextureEstimatedBytes = diagnostics.software ? 0 : width * height * 4;
    }
    resizePending = false;
  };
  const effects=document.createElement('canvas');effects.className='effects';document.body.append(effects);const paint=effects.getContext('2d');
  let meshRevision=-1, fxTick=-1, lastBlasts=0, flash=0, particles=[];
  let previous = 0, lastStats = 0, frameTotal = 0, cpuTotal = 0, samples = 0;
  const worldWidth = stats[0] / 16, worldHeight = stats[1] / 16;
  const render = now => {
    if (diagnostics.errors.length) return;
    if (resizePending) resize();
    pollGamepad(previous ? Math.min(Math.max((now - previous) / 1000, 0), .05) : 0);
    advancePlayer(now);
    if(core.stat(14)){
      diagnostics.overflow=core.stat(14);clearMovementInput();
      fail(new Error('Terrain mesh capacity exceeded. The game stopped before uploading incomplete geometry. Reset the temple to recover.'));
      message.querySelector('h2').textContent='The temple reached its mesh limit';
      const reset=document.createElement('button');reset.id='reset-after-overflow';reset.type='button';reset.textContent='Reset temple and reload';reset.onclick=()=>location.reload();message.insertBefore(reset,$('diagnostics'));$('diagnostics').open=false;
      return;
    }
    const cpuStart = performance.now();
    const tick=core.player_state(5), revision=core.world_revision();
    if(revision!==meshRevision||tick!==fxTick){
      count=core.mesh_count();const fxCount=core.effects_count();
      const combined=new Uint32Array((count+fxCount)*4);
      combined.set(new Uint32Array(core.memory.buffer,core.mesh_ptr(),count*4));
      combined.set(new Uint32Array(core.memory.buffer,core.effects_ptr(),fxCount*4),count*4);
      backend.setMesh(prepareMesh(combined),count+fxCount);meshRevision=revision;fxTick=tick;
      diagnostics.quads=count;diagnostics.fragments=core.boom_state(3);diagnostics.bombs=core.boom_state(2);
      diagnostics.boom=Array.from({length:12},(_,i)=>core.boom_state(i));diagnostics.worldRevision=revision;
      $('mesh').textContent=`${count.toLocaleString()} quads / ${diagnostics.renderer}`;
    }
    const blasts=core.boom_state(0);
    if(blasts>lastBlasts){flash=.3;explosionSound();const x=core.boom_state(8)/16,y=core.boom_state(9)/16,z=core.boom_state(10)/16;
      for(let i=0;i<42;i++){const a=i*2.39996;particles.push({x,y,z,vx:Math.cos(a)*(2+i%5),vy:Math.sin(a)*5+3,life:.6+i%7*.08});}particles=particles.slice(-168);
    } else if(blasts<lastBlasts){particles=[];flash=0;}lastBlasts=blasts;
    const aspect = width / height, yaw = camera.yaw * Math.PI / 180, pitch = camera.pitch * Math.PI / 180;
    const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
    const scale = 2 / (Math.max(worldHeight + 4, (worldWidth + 4) / aspect) / camera.zoom);
    viewScale = 2 / (scale * canvas.clientHeight);
    data.set([cy, 0, -sy, scale / aspect, sy * sp, cp, cy * sp, scale, sy * cp, -sp, cy * cp, 0, worldWidth / 2 + camera.panX, worldHeight / 2 + camera.panY, 1.5, mask]);
    for (let i = 0; i < 9; i++) playerState[i] = core.player_state(i);
    const pose = actorPose({ ...poseState, ticks:playerState[5], vx:playerState[2], grounded:!!playerState[4], enabled:poseEnabled });
    data.set(pose.rows,20);
    diagnostics.actorPose = { ...poseState, ticks:playerState[5], enabled:poseEnabled, mode:pose.mode, rows:pose.rows };
    data[11] = height;
    data[16] = playerState[6]; data[17] = playerState[7]; data[18] = playerState[8]; data[19] = foregroundReveal ? 1 : 0;
    Object.assign(diagnostics.player, { x: playerState[0], feetY: playerState[1], vx: playerState[2], vy: playerState[3], grounded: !!playerState[4], ticks: playerState[5] });
    observeRoom();
    const mine=miningMode?Array.from({length:10},(_,i)=>core.mining_state(i)):null;
    if(mine)diagnostics.mining={active:mine[0],cargo:mine[1],bank:mine[2],tier:mine[3],delivered:mine[4],won:mine[5],digs:mine[6],collected:mine[7],event:mine[8],serial:mine[9]};
    const mission=core.expedition_state?.()||0; diagnostics.expedition={phase:mission,sandbox};
    const objective=$('objective');
    const objectiveText=mine?(mine[5]?'Ancient engine recovered. Expedition complete!':(mine[7]&128)?'Engine secured. Recall to camp to complete the expedition.':mine[3]?'Break through deep rock. Recover the ancient engine.':mine[2]>=30?'Buy the carbide drill at camp (U / Buy drill).':mine[1]>=30?'Haul ready. Recall to sell, then buy the carbide drill.':mine[6]?'Mine copper. Recall to sell. Buy the carbide drill.':'Descend the lift (S / Dig down). Hold F to mine copper.') :sandbox?'Sandbox / unlimited dynamite':mission===0?'Recover the idol beyond the seal':mission===1?'Idol found. Return to the turquoise doorway.':'Idol recovered! Reset to try another route.';
    if(objective.textContent!==objectiveText)objective.textContent=objectiveText;
    if(mine){
      const text=`PACK ${mine[1]}  /  BANK ${mine[2]}  /  ${mine[3]?'CARBIDE DRILL':'PICKAXE'}`;
      if($('mining-status').textContent!==text)$('mining-status').textContent=text;
      $('upgrade').textContent=mine[3]?'Drill equipped':'Buy drill / 30';
      $('upgrade').disabled=!!mine[3];
      if(mine[9]!==lastMineEvent){lastMineEvent=mine[9];
        const labels={1:'',2:'Ore collected',3:'Ore sold at camp',4:'Carbide drill equipped',5:'Returned to camp',6:'Ancient engine recovered',7:'Hard rock: carbide drill required',8:'Return to camp to upgrade',9:'Sell 30 ore to buy the drill'};
        if(labels[mine[8]]){miningToast=labels[mine[8]];miningToastUntil=now+2000;}
        if(audio&&!muted&&audio.state==='running'){try{noiseVoice(.055,mine[8]===1?.018:.035);}catch{}}
      }
      $('mining-toast').textContent=now<miningToastUntil?miningToast:'';
    }

    const frameDt=previous?Math.min((now-previous)/1000,.05):0;
    flash=Math.max(0,flash-frameDt);if(flash>0&&!matchMedia('(prefers-reduced-motion: reduce)').matches){data[12]+=Math.sin(now*.14)*flash*.16;data[13]+=Math.cos(now*.17)*flash*.10;}
    backend.draw(data);
    const cw=canvas.clientWidth,ch=canvas.clientHeight;if(effects.width!==cw||effects.height!==ch){effects.width=cw;effects.height=ch;}
    paint.clearRect(0,0,cw,ch);
    const project=(x,y,z)=>{const dx=x-data[12],dy=y-data[13],dz=z-data[14];return [(1+(dx*data[0]+dy*data[1]+dz*data[2])*data[3])*cw/2,(1-(dx*data[4]+dy*data[5]+dz*data[6])*data[7])*ch/2];};
    for(const p of particles){p.life-=frameDt;p.x+=p.vx*frameDt;p.y+=p.vy*frameDt;p.vy-=14*frameDt;const q=project(p.x,p.y,p.z);paint.globalAlpha=Math.min(1,p.life*2);paint.fillStyle=p.life>.65?'#ffe5a0':'#d59950';paint.fillRect(q[0],q[1],3,3);}
    particles=particles.filter(p=>p.life>0);paint.globalAlpha=1;
    if(flash>0){const q=project(core.boom_state(8)/16,core.boom_state(9)/16,core.boom_state(10)/16);const radius=(.32-flash)*240+8;paint.strokeStyle=`rgba(255,218,142,${flash*2})`;paint.lineWidth=3;paint.beginPath();paint.arc(q[0],q[1],radius,0,Math.PI*2);paint.stroke();}
    if(!sandbox&&!miningMode){
      const target=project(mission===0?17:10.75,mission===0?3.7:2.9,1.35);
      paint.fillStyle=mission===0?'#ffe08a':'#79e5d0';paint.strokeStyle='#122a2e';paint.lineWidth=2;
      paint.beginPath();paint.moveTo(target[0],target[1]-12);paint.lineTo(target[0]+8,target[1]);paint.lineTo(target[0],target[1]+12);paint.lineTo(target[0]-8,target[1]);paint.closePath();paint.fill();paint.stroke();
    }
    if(miningMode){
      const down=miningDown||heldKeys.has('KeyS')||heldKeys.has('ArrowDown')||padAimY>.5,up=heldKeys.has('KeyW')||heldKeys.has('ArrowUp')||padAimY<-.5;
      const digging=miningDig||padDig||heldKeys.has('KeyF');
      if(digging){const from=project(playerState[0],playerState[1]+.8,1.1),to=project(playerState[0]+(down||up?0:poseState.facing*.8),playerState[1]+(down?-.25:up?1.95:.8),1.1);paint.strokeStyle='#ffe5a0';paint.lineWidth=3;paint.beginPath();paint.moveTo(from[0],from[1]);paint.lineTo(to[0],to[1]);paint.stroke();paint.fillStyle='#f6c861';paint.fillRect(to[0]-4,to[1]-4,8,8);}
      const shop=project(4,10.9,1.1);paint.font='bold 12px system-ui';paint.textAlign='center';paint.fillStyle='#9ee7d6';paint.fillText('CAMP / SELL + UPGRADE',shop[0],shop[1]);
    }
    diagnostics.cosmeticParticles=particles.length;
    if (diagnostics.errors.length) return;
    const cpuMs = performance.now() - cpuStart;
    if (previous && now > previous) { frameTotal += now - previous; cpuTotal += cpuMs; samples++; }
    previous = now; diagnostics.frames++;
    if (now - lastStats >= 750 && samples) {
      diagnostics.frameMs = frameTotal / samples; diagnostics.fps = 1000 / diagnostics.frameMs; diagnostics.cpuSubmitMs = cpuTotal / samples;
      $('performance').textContent = `${Math.round(diagnostics.fps)} ${diagnostics.software ? 'rAF/s' : 'FPS'} · ${diagnostics.frameMs.toFixed(1)} ms`;
      $('performance').title = diagnostics.software ? `Animation-frame cadence; unchanged images are reused. Last CPU raster ${diagnostics.software.rasterMs.toFixed(1)} ms. Not GPU or uncached rendering throughput.` : `Measured animation-frame interval; CPU encode/submit ${diagnostics.cpuSubmitMs.toFixed(2)} ms. Not GPU execution time.`;
      updateDetails();
      frameTotal = cpuTotal = samples = 0; lastStats = now;
    }
    if (!diagnostics.ready) {
      diagnostics.ready = true; diagnostics.startupMs = performance.now() - began;
      document.documentElement.dataset.ready = 'true'; message.hidden = true;
      $('mesh').textContent = `${count.toLocaleString()} quads · ${diagnostics.renderer}${diagnostics.adapter.isFallbackAdapter ? ' (software)' : ''}`;
      updateDetails();
    }
    frameRequest = requestAnimationFrame(render);
  };
  document.addEventListener('visibilitychange', () => { previous = 0; samples = frameTotal = cpuTotal = 0; });
  window.addEventListener('pagehide', event => {
    if (!event.persisted) { cancelAnimationFrame(frameRequest); resizeObserver.disconnect(); backend.dispose(); }
  });
  frameRequest = requestAnimationFrame(render);
}
syncControls();
start().catch(fail);
