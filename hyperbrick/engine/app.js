import { WorldCore } from './world.js';
import { VoxelRenderer } from './renderer.js';
import { CinemaCapture, rgbaToPng } from './capture.js';
import { runBenchmark } from './benchmark.js';
import { verifyGpuRays } from './verification.js';
import { worldKey, readWorld, writeWorld, hashBytes, saveBlob } from './persistence.js';
import { FieldAudio, DEPOT, TRACTOR_START, FIXED_HZ, HARVEST_INTERVAL, distanceXZ, cellPosition, toolPoint, swingAngle, tractorProps, tractorGroundPose } from './field-play.js';
import { canonicalTractorProps, raycastTractor, editTractor, tractorMaterialAt } from './tractor-asset.js';
import { FARM_VIEWS, cameraFromLook } from './visual-fixtures.js';
import { LivingSession } from './living/session.mjs';
import { mountHarvestHUD } from './living/hud.mjs';
import { encodePortable, decodePortable, stageRestore } from './living/checkpoint.mjs';
import { QUALITY_PRESETS } from './quality.js';
const $ = id => document.getElementById(id);
const names = ['Air','Grass','Soil','Stone','Timber','Leaves','Sand','Water','Red brick','Metal','Light','Wildflower','Wheat stalk','Golden grain','Plaster','Slate','Path'];
const CELL = .025, VERSION = '0.5.2', MAX_UNDO_BYTES = 256*1024*1024;
let uiBound = false, forceCPU = new URLSearchParams(location.search).get('reference') === '1';
let world, renderer, snapshot, currentSlot, busy = false, buildPending = false, buildPromise = null, buildAnchor = null, buildAngles = null, buildSerial = 0;
let play = false, fly = false, job = false, tool = 'harvest', target = null, saveTimer, toastTimer, autosavePending = false, saveFailure = null;
let state = { seed:1337, side:8192, scene:0, generatorVersion:3 };
let livingSession=null,livingHUD=null;
const undoProgress=new WeakMap();
let camera = { position:[0,1.65,-3.5], yaw:.45, pitch:-.08 }, vy = 0;
let simulationTime = 0, tick = 0, accumulator = 0, lastTime = 0, lastHud = 0, lastTarget = 0, lastToolMs = -1000, lastCutAudioTick = -100, adaptiveHeight = 720;
let buildInfo = null, frameTimes = [], fpsFrames = 0, fpsTime = 0, measuredFps = 0, debts = 0, cpuMs = 0;
let latestBenchmark = null, cinema = null, undo = [], debris = new Float32Array(0), lastDiagnostic = {}, census = null, censusState = 'idle';
let saveGeneration=0,saving=false,savePromise=null,lastDurableAt=performance.now(),lastDebrisRevision=-1;
let heldCut = false, lastCutPoint = null, cutPath = [], cutPathInputMs = null, lastCutTick = -100, swing = null, swingStarted = -100, cutMode = 'continuous';
let lastPropsTick = -100, lastCollectTick = -100, lastFootTick = -100, lastCutFeedback = -100, strokes = 0;
let ledger = { airborne:0, settled:0, container:0, delivered:0 }, cutLatencies = [], pendingCuts = [], completedCuts = [], latencyDropped = 0, inFlightCutSamples = 0;
let matterDirty = false, propsDirty = false, ledgerStamp = null;
let lastPropsKey = null;
const appTiming = { schema:'hyperbrick-main-thread-timing-v1', frames:0, submittedFrames:0, phases:{}, lastFrame:null, samples:[], scope:'Synchronous main-thread application work. Frame samples include fixed simulation, interaction, presentation preparation, render submission and HUD; exclude asynchronous workers, GPU execution, browser compositor and other event-loop tasks. Named phase totals can overlap and must not be added.' };
let tractor = { position:TRACTOR_START.slice(), yaw:0, wheel:0, speed:0, mounted:false, cutting:true };
const audio = new FieldAudio(), keys = new Set();
let touchMove = [0,0], drag = null, moveTouch = null, touchLook = null;
const isTouch = matchMedia('(pointer:coarse)').matches;
function toast(message, duration=3200) { $('toast').textContent=message; $('toast').hidden=false; clearTimeout(toastTimer); toastTimer=setTimeout(()=>$('toast').hidden=true,duration); }
function status(message, progress) { $('boot-status').textContent=message; if(progress!=null)$('boot-progress').style.width=progress+'%'; }
function errorMessage(err) { return err?.message || String(err); }
function vecNorm(v) { const n=Math.hypot(...v)||1; return v.map(x=>x/n); }
function basis(c=camera) { const cp=Math.cos(c.pitch); return { position:c.position.slice(), forward:[Math.sin(c.yaw)*cp,Math.sin(c.pitch),Math.cos(c.yaw)*cp], right:[Math.cos(c.yaw),0,-Math.sin(c.yaw)], up:[-Math.sin(c.yaw)*Math.sin(c.pitch),cp,-Math.cos(c.yaw)*Math.sin(c.pitch)], fov:Math.PI/3 }; }
function sunVector() { const a=Number($('sun-angle').value)*Math.PI/180; return vecNorm([-.58*Math.cos(a),Math.sin(a),-.81*Math.cos(a)]); }
function playEnvironment() { return state.generatorVersion>=2&&state.scene===0?'ground':'protected'; }
function updateWorldEdition() {
  if($('world-generation'))$('world-generation').value=String(state.generatorVersion);
  if($('world-edition-note'))$('world-edition-note').textContent=state.generatorVersion===3?'The rebuilt farm uses its own save. Your earlier field remains available above.':'Your earlier field and its saved damage are preserved.';
}
function params(extra={}) { const ground=!!snapshot?.groundProfile,reference=$('traversal').value==='dda'; return { camera:basis(), time:simulationTime, sun:sunVector(), quality:{ shadows:$('shadows').checked, ao:$('ambient').checked, maxSteps:reference?(ground?2048:768):(ground?512:384), shadowSteps:ground?128:96 }, selection:target&&play&&tool!=='inspect'&&!tractor.mounted?{ position:target.position, radius:Math.max(.5,Number($('brush-size').value))*CELL, normal:target.normal, material:target.material, mode:tool }:null, mode:$('traversal').value, ...extra }; }
function chooseResolution() { if(job)return; const choice=$('resolution').value; let h=choice==='adaptive'?(forceCPU?180:adaptiveHeight):choice==='native'?Math.min(2160,Math.round(innerHeight*devicePixelRatio)):Number(choice); let w=Math.max(forceCPU?96:320,Math.round(h*innerWidth/innerHeight)); w=Math.min(w,forceCPU?320:3840); if(forceCPU){h=Math.min(h,180);$('resolution').disabled=true;} renderer.resize(w,h); if(snapshot&&!busy)rebuild(true).catch(()=>{}); }
function currentStats() { try { return world.stats(); } catch { return {}; } }
function occupiedString(value) { const n=Number(value||0); return n>=1e9?(n/1e9).toFixed(3)+' B':n>=1e6?(n/1e6).toFixed(2)+' M':n.toLocaleString(); }
function setSaved(text,pending=false) { $('save-status').textContent=text; $('save-dot').classList.toggle('pending',pending); }
function recordAppPhase(name,started,detail={}) {
  const ms=Math.max(0,performance.now()-started),previous=appTiming.phases[name];
  appTiming.phases[name]={calls:(previous?.calls||0)+1,totalMs:(previous?.totalMs||0)+ms,maxMs:Math.max(previous?.maxMs||0,ms),lastMs:ms,...detail};
  return ms;
}
function readLedger() {
  if(!world)return ledger;
  const a=world.api,epoch=world.cacheEpoch,revision=a.core_meta(3),debrisRevision=a.core_meta(20);
  if(ledgerStamp?.world===world&&ledgerStamp.epoch===epoch&&ledgerStamp.revision===revision&&ledgerStamp.debrisRevision===debrisRevision)return ledger;
  const started=performance.now();
  if(a.core_ledger){const totals=[0,0,0,0];for(let m=1;m<17;m++)for(let stage=0;stage<4;stage++)totals[stage]+=Number(a.core_ledger(m,stage));ledger={airborne:totals[0],settled:totals[1],container:totals[2],delivered:totals[3]};}
  else ledger={airborne:0,settled:0,container:currentStats().inventory?.reduce((a,b)=>a+b,0)||0,delivered:0};
  ledgerStamp={world,epoch,revision,debrisRevision};recordAppPhase('ledger',started);
  return ledger;
}
async function saveCurrent(quiet=false) {
  if(!world)return;
  clearTimeout(saveTimer);
  if(saving)return savePromise;
  saving=true;
  const serializationStarted=performance.now(),bytes=world.save(), revision=world.api.core_meta(3), generation=saveGeneration, key=currentSlot;
  recordAppPhase('saveSerialize',serializationStarted,{bytes:bytes.byteLength});
  const c={position:camera.position.slice(),yaw:camera.yaw,pitch:camera.pitch,fly,tractor:{...tractor,position:tractor.position.slice()},cutMode,tick,strokes};
  setSaved('Saving your field…',true);
  savePromise=(async()=>{
    try{
      if(typeof livingSession!=='undefined'&&livingSession)await livingSession.persist(livingSession.capture(bytes));
      else await writeWorld(key,bytes,c);
      if(key===currentSlot&&revision===world.api.core_meta(3)&&generation===saveGeneration){
        autosavePending=false;saveFailure=null;lastDurableAt=performance.now();setSaved('Field saved');
      }else if(key===currentSlot)setSaved('Checkpoint saved · live changes pending',true);
      if(!quiet)toast('Field saved. Export keeps a copy outside this browser.');
    }catch(e){
      saveFailure=errorMessage(e);setSaved('Unsaved · export a copy',true);toast('Save failed: '+saveFailure,7000);throw e;
    }finally{saving=false;savePromise=null;}
  })();
  return savePromise;
}
// Called with simulation paused before switching slots, importing, or starting a job.
async function flushDurableWorld(){if(savePromise)await savePromise;if(autosavePending)await saveCurrent(true);}
async function discardOldView(){
  buildSerial++;buildPending=false;
  if(buildPromise)try{await buildPromise;}catch{}
  buildSerial++;buildPending=false;buildAnchor=null;snapshot=null;
  lastDiagnostic.abandonedCutSamples=(lastDiagnostic.abandonedCutSamples||0)+pendingCuts.length+completedCuts.length;pendingCuts=[];completedCuts=[];
}
function resetEventClock(){
  lastCutTick=tick-HARVEST_INTERVAL;lastCollectTick=tick-18;lastFootTick=tick-100;lastPropsTick=tick-100;
  lastCutFeedback=tick-100;lastCutAudioTick=tick-100;swingStarted=tick-100;lastDebrisRevision=-1;
  ledgerStamp=null;audio.events.length=0;audio.sequence=0;
  lastPropsKey=null;
}
function refreshCensus(){
  if(!world?.censusAsync)return;census=null;censusState='pending';
  const epoch=world.cacheEpoch,revision=world.api.core_meta(3);$('refresh-census').disabled=true;
  world.censusAsync().then(value=>{
    if(epoch!==world.cacheEpoch)return;
    const current=revision===world.api.core_meta(3)&&value;
    census=current?value:null;censusState=current?'complete':'changed';$('refresh-census').disabled=false;updateHud(performance.now(),true);
  }).catch(e=>{if(epoch!==world.cacheEpoch)return;lastDiagnostic.censusError=errorMessage(e);censusState='failed';$('refresh-census').disabled=false;updateHud(performance.now(),true);});
}

function queueSave() { saveGeneration++;autosavePending=true;setSaved('Saving soon…',true);clearTimeout(saveTimer);saveTimer=setTimeout(()=>saveCurrent(true).catch(()=>{}),900); }
function refreshLivingHUD(){
  if(!livingSession||!livingHUD||!$('living-panel')?.open)return;
  livingHUD.render(livingSession.state,livingSession.available(camera.position));
}
async function dispatchLiving(command){
  if(busy||job||!livingSession)return;
  busy=true;release();
  try{
    await flushDurableWorld();
    const result=await livingSession.dispatch(command,tractor.mounted?tractor.position:camera.position);
    undo=[];$('undo-button').disabled=true;
    if(result?.worldChanged){await discardOldView();tick=world.api.core_meta(14)||0;simulationTime=tick/FIXED_HZ;resetEventClock();recoverObstructedSave();}
    lastPropsKey=null;ledgerStamp=null;syncMatter();syncProps(true);queueSave();
    if(command.type==='deliver')toast(`Sold ${Number(result.units).toLocaleString()} material units${result.completed?' · contract complete!':''}`,4000);
    if(command.type==='purchase-wide')toast('4.8 m cutter wings fitted. Their cells are fully destructible.',4000);
    if(command.type==='set-mode')toast(command.mode==='sandbox'?'Independent sandbox loaded. All equipment is free.':'Campaign restored with its own money and world.');
    if(command.type==='accept-contract')toast('Contract accepted. Harvest golden wheat, collect it, then sell at the barn.');
    if(command.type==='set-mode'||command.type==='purchase-wide')await rebuild(true);
    refreshLivingHUD();
  }catch(e){
    toast('Progression: '+errorMessage(e),7000);refreshLivingHUD();
    // A rejected transaction may have restored a canonical checkpoint into a
    // new epoch. Never leave presentation attached to the failed candidate.
    await discardOldView();lastPropsKey=null;ledgerStamp=null;syncMatter();syncProps(true);
    try{await rebuild(true);}catch(viewError){toast('View recovery: '+errorMessage(viewError),7000);}
  }
  finally{busy=false;}
}
async function openLivingSession(reset=false,mode='campaign',importing=false){
  livingSession?.close();livingSession=null;
  if(world.api.core_meta(13)!==3)return;
  const session=new LivingSession(world,{isAtDepot:()=>distanceXZ(tractor.mounted?tractor.position:camera.position,DEPOT)<2.4,onChange:()=>refreshLivingHUD(),
    getView:()=>({position:camera.position.slice(),yaw:camera.yaw,pitch:camera.pitch,fly,tractor:{...tractor,position:tractor.position.slice(),pitch:tractor.pitch||0,roll:tractor.roll||0},cutMode,strokes}),
    setView:c=>{if(!c)return;camera={position:c.position.slice(),yaw:c.yaw,pitch:c.pitch};fly=!!c.fly;tractor={...tractor,...c.tractor,position:c.tractor.position.slice(),mounted:false,speed:0};cutMode=c.cutMode||'continuous';strokes=c.strokes||0;vy=0;}});
  session.mode=mode;await session.open({reset,installSandbox:!importing});livingSession=session;
  tick=world.api.core_meta(14)||0;simulationTime=tick/FIXED_HZ;
}
// Canonical steps, ownership and audio still run at their original 120 Hz call
// boundaries. Only the derived view is coalesced: intermediate packets cannot
// be displayed and must not be rebuilt/uploaded for every catch-up tick.
function syncMatter() { matterDirty=true; }
function syncProps(force=false) { if(!renderer?.uploadProps||(!force&&tick-lastPropsTick<2))return;lastPropsTick=tick;propsDirty=true; }
function flushPresentation() {
  if(!world||!renderer||(!matterDirty&&!propsDirty))return;
  const started=performance.now();
  readLedger();
  if(matterDirty){
    const prepare=performance.now();
    const packed=world.api.core_debris_prepare?world.debris():new Float32Array(0);
    recordAppPhase('debrisPrepare',prepare,{records:packed.length/16,bytes:packed.byteLength});
    const upload=performance.now();renderer.uploadDebris(packed);
    recordAppPhase('debrisUpload',upload,{records:packed.length/16,bytes:packed.byteLength});
    debris=packed;matterDirty=false;
  }
  if(propsDirty){const upload=performance.now();const key=[world.cacheEpoch,...tractor.position,tractor.yaw,tractor.pitch||0,tractor.roll||0,state.generatorVersion===3?world.api.core_tractor_edit_count?.():tractor.wheel,tractor.cutting,ledger.delivered].join('/');if(key!==lastPropsKey){renderer.uploadProps(tractorProps(tractor,ledger.delivered,canonicalTractorProps(world,tractor)));lastPropsKey=key;}propsDirty=false;recordAppPhase('propsPrepareAndUpload',upload);}
  recordAppPhase('presentation',started);
}
async function loadWorld(next,{reset=false}={}) {
  if(busy||job)return;busy=true;release();
  try {
    if(world&&currentSlot)await flushDurableWorld();
    await discardOldView();
    state={seed:next.seed>>>0,side:Number(next.side),scene:Number(next.scene),generatorVersion:next.generatorVersion||3};
    currentSlot=worldKey(state);world.reset(state);camera={position:[0,1.65,-3.5],yaw:.45,pitch:-.08};vy=0;fly=false;simulationTime=0;tick=0;
    tractor={position:TRACTOR_START.slice(),yaw:0,wheel:0,speed:0,mounted:false,cutting:true};undo=[];debris=new Float32Array(0);lastCutPoint=null;cutPath=[];cutPathInputMs=null;swing=null;heldCut=false;strokes=0;census=null;
    if(!reset){const saved=await readWorld(currentSlot);if(saved){world.load(new Uint8Array(saved.bytes));if(saved.camera){const c=saved.camera;camera={position:c.position,yaw:c.yaw,pitch:c.pitch};fly=!!c.fly;if(c.tractor)tractor={...tractor,...c.tractor,mounted:false,speed:0};cutMode=c.cutMode||cutMode;strokes=c.strokes||0;}setSaved('Your saved field is back');}else setSaved('A fresh field');}else queueSave();
    if(typeof openLivingSession==='function')await openLivingSession(reset);
    state.generatorVersion=world.api.core_meta(13)||1;tick=world.api.core_meta(14)||0;simulationTime=tick/FIXED_HZ;resetEventClock();
    $('scene').value=String(state.scene);$('world-scale').value=String(state.side);$('world-seed').value=state.seed;$('legacy-world').checked=state.generatorVersion===1;
    updateWorldEdition();
    $('undo-button').disabled=true;buildAnchor=null;snapshot=null;buildSerial++;recoverObstructedSave();syncMatter();syncProps(true);
    await rebuild(true);updateHud(performance.now(),true);
    refreshCensus();
  } catch(e) { setSaved('World load failed; prior save preserved',true);throw e; } finally {busy=false;}
}
async function rebuild(force=false) {
  if(!world)return;if(buildPromise){buildPending=true;return buildPromise;}
  const serial=++buildSerial,p=camera.position.slice(),angles=[camera.yaw,camera.pitch],view=basis();$('world-busy').hidden=false;
  buildPromise=(async()=>{try{
    const snap=await world.buildSnapshot(view,{size:128,levels:Number($('lod-levels').value),renderHeight:renderer.height,aspect:renderer.width/renderer.height,environment:playEnvironment()});
    if(serial!==buildSerial)return;
    // Never publish an older view over a newer one. New edits schedule another build.
    if(snapshot&&snap.revision<snapshot.revision){buildPending=true;return;}
    if(snap.revision!==world.api.core_meta(3))buildPending=true;
    snap.worldSideCells=state.side;snap.foundationDepth=640;
    renderer.uploadWorld(snap);snapshot=snap;buildAnchor=p;buildAngles=angles;lastDiagnostic.buildMs=snap.buildMs;lastDiagnostic.logicalRevision=snap.revision;
    $('lod-levels').disabled=!!snap.groundProfile;$('lod-levels').title=snap.groundProfile?'Golden acre keeps exact terrain across the world. LOD rings apply to the other environments.':'';
    // Renderer rejects stale plant revisions independently of terrain publication.
    const ready=pendingCuts.filter(c=>snap.revision>=c.revision);pendingCuts=pendingCuts.filter(c=>snap.revision<c.revision);
    for(const c of ready){c.fullSnapshotRevision=snap.revision;c.fullUploadSubmittedMs=performance.now();completedCuts.push(c);}
  }catch(e){toast('Field update failed: '+errorMessage(e),6000);lastDiagnostic.buildError=errorMessage(e);throw e;}finally{buildPromise=null;$('world-busy').hidden=true;}})();
  await buildPromise;if(buildPending){buildPending=false;if(!busy)queueMicrotask(()=>rebuild(true).catch(()=>{}));}
}
function recoverCamera(){camera={position:[0,1.65,-3.5],yaw:.45,pitch:-.08};vy=0;tractor.mounted=false;buildAnchor=null;rebuild().catch(()=>{});}
function worldSolidCell(x,y,z){if(state.generatorVersion===3&&world.api.core_solid_at)return !!world.api.core_solid_at(x,y,z);const m=world.material(x,y,z);return m!==0&&![5,7,11,12,13].includes(m);}
function solidCell(x,y,z,includeTractor=!tractor.mounted){return worldSolidCell(x,y,z)||(includeTractor&&!!tractorMaterialAt(world,tractor,[(x+.5)*CELL,(y+.5)*CELL,(z+.5)*CELL]));}
function solid(x,y,z){return solidCell(Math.floor(x/CELL),Math.floor(y/CELL),Math.floor(z/CELL));}
function blocked(x,feet,z,r=.18,height=1.65){for(const dx of[-r,r])for(const dz of[-r,r])for(const h of[.10,height*.5,height-.1])if(solid(x+dx,feet+h,z+dz))return true;return false;}
// A complete support plane catches low steps at the leading foot edge and keeps
// the trailing edge supported when leaving them. Sampling only the centre (or
// at 10 cm above the feet) lets the body enter the barn floor before it rises.
function footprintBlocked(x,y,z,r=.18){
  const yy=Math.floor(y/CELL),x0=Math.floor((x-r+.00001)/CELL),x1=Math.floor((x+r-.00001)/CELL),z0=Math.floor((z-r+.00001)/CELL),z1=Math.floor((z+r-.00001)/CELL);
  for(let zz=z0;zz<=z1;zz++)for(let xx=x0;xx<=x1;xx++){if(solidCell(xx,yy,zz))return true;}
  return false;
}
// Substeps are at most half a voxel. Only the newly entered face can contain
// a new horizontal collision, so scan it completely without rescanning the
// entire body volume. This also catches narrow posts and beams between probes.
function leadingBodyBlocked(x,feet,z,axis,from,r=.18,height=1.65){
  const to=axis===0?x:z,sign=Math.sign(to-from),offset=sign*(r-.00001),face=Math.floor((to+offset)/CELL);
  if(!sign||face===Math.floor((from+offset)/CELL))return false;
  const across=axis===0?z:x,lo=Math.floor((across-r+.00001)/CELL),hi=Math.floor((across+r-.00001)/CELL);
  const bottom=Math.floor((feet+.002)/CELL),top=Math.floor((feet+height-.00001)/CELL);
  for(let y=bottom;y<=top;y++)for(let v=lo;v<=hi;v++){
    if(axis===0?solidCell(face,y,v):solidCell(v,y,face))return true;
  }
  return false;
}
function walkStepHeight(x,feet,z){
  for(let y=Math.floor((feet+.25)/CELL);y>=Math.floor(feet/CELL);y--){
    if(!footprintBlocked(x,(y+.5)*CELL,z))continue;
    const top=(y+1)*CELL+.001;
    return top-feet<=.25+.00001&&bodyClear(x,top,z,.18)?top:null;
  }
  return null;
}
function terrainHeight(x,z,from=9){for(let y=Math.floor(from/CELL);y>=-640;y--){if(worldSolidCell(Math.floor(x/CELL),y,Math.floor(z/CELL)))return(y+1)*CELL;}return-16;}
function physics(dt){
  if(!play||job||busy||document.querySelector('dialog[open]'))return;
  tick++;simulationTime=tick/FIXED_HZ;
  if(world.api.core_step){const landed=Number(world.step(1)),debrisRevision=world.api.core_meta(20);if(debrisRevision!==lastDebrisRevision){lastDebrisRevision=debrisRevision;syncMatter();}if(landed){syncMatter();queueSave();audio.emit('land',tick,Math.min(1.3,.35+landed/12));}}
  let f=(keys.has('KeyW')?1:0)-(keys.has('KeyS')?1:0)-touchMove[1],r=(keys.has('KeyD')?1:0)-(keys.has('KeyA')?1:0)+touchMove[0];
  if(tractor.mounted){
    f=Math.max(-1,Math.min(1,f));r=Math.max(-1,Math.min(1,r));
    const targetSpeed=f*(keys.has('ShiftLeft')||keys.has('ShiftRight')?8:5.5),accel=f?3.6:6;
    tractor.speed+=Math.sign(targetSpeed-tractor.speed)*Math.min(Math.abs(targetSpeed-tractor.speed),accel*dt);
    tractor.yaw+=r*Math.min(1.1,Math.abs(tractor.speed)*.28)*dt*(tractor.speed<0?-1:1);
    const dx=Math.sin(tractor.yaw)*tractor.speed*dt,dz=Math.cos(tractor.yaw)*tractor.speed*dt;
    const substeps=Math.max(1,Math.ceil(Math.max(Math.abs(dx),Math.abs(dz))/(CELL/2)));
    for(let n=0;n<substeps;n++){if(!blocked(tractor.position[0]+dx/substeps,tractor.position[1]+.15,tractor.position[2]+dz/substeps,.7,1.4)){tractor.position[0]+=dx/substeps;tractor.position[2]+=dz/substeps;}else{tractor.speed=0;break;}}
    if(tick%4===0){const sy=Math.sin(tractor.yaw),cy=Math.cos(tractor.yaw);
      const heights=[[-.63,-.69],[.63,-.69],[-.63,.76],[.63,.76]].map(([x,z])=>terrainHeight(tractor.position[0]+cy*x+sy*z,tractor.position[2]-sy*x+cy*z,tractor.position[1]+.7));
      const pose=tractorGroundPose(heights);tractor.position[1]=pose.height;tractor.pitch=pose.pitch;tractor.roll=pose.roll;
    }
    const edge=state.side*CELL*.5-.8;tractor.position[0]=Math.max(-edge,Math.min(edge,tractor.position[0]));tractor.position[2]=Math.max(-edge,Math.min(edge,tractor.position[2]));tractor.wheel+=tractor.speed*dt/.5;
    const yawError=Math.atan2(Math.sin(tractor.yaw-camera.yaw),Math.cos(tractor.yaw-camera.yaw));camera.yaw+=yawError*Math.min(1,dt*5);
    camera.position=[tractor.position[0]-Math.sin(tractor.yaw)*4.2,tractor.position[1]+2.9,tractor.position[2]-Math.cos(tractor.yaw)*4.2];camera.pitch=-.28;
    if(tractor.cutting&&Math.abs(tractor.speed)>.05){const p=[tractor.position[0]+Math.sin(tractor.yaw)*1.5,tractor.position[1]+.8,tractor.position[2]+Math.cos(tractor.yaw)*1.5];appendCutPoint(p);if(tick-lastCutTick>=HARVEST_INTERVAL)flushCutPath(typeof livingSession!=='undefined'&&livingSession?livingSession.radius():60);}
    else if(cutPath.length>1)flushCutPath(typeof livingSession!=='undefined'&&livingSession?livingSession.radius():60);
    if(tick-lastCollectTick>=18){collectMaterial(true);lastCollectTick=tick;}
  }else{
    const length=Math.max(1,Math.hypot(f,r));f/=length;r/=length;
    const speed=(keys.has('ShiftLeft')||keys.has('ShiftRight')?6:3.4)*(fly?1.6:1);
    const dx=(Math.sin(camera.yaw)*f+Math.cos(camera.yaw)*r)*speed*dt,dz=(Math.cos(camera.yaw)*f-Math.sin(camera.yaw)*r)*speed*dt;
    if(fly){camera.position[0]+=dx;camera.position[2]+=dz;camera.position[1]+=((keys.has('KeyE')||keys.has('Space')?1:0)-(keys.has('KeyQ')?1:0))*speed*dt;vy=0;}
    else{
      let feet=camera.position[1]-1.65;
      for(const[axis,d]of[[0,dx],[2,dz]]){if(!d)continue;const count=Math.max(1,Math.ceil(Math.abs(d)/(CELL/2))),step=d/count;for(let n=0;n<count;n++){
        const p=camera.position.slice();p[axis]+=step;
        if(!leadingBodyBlocked(p[0],feet,p[2],axis,camera.position[axis])&&!footprintBlocked(p[0],feet+.002,p[2]))camera.position[axis]+=step;
        else{const raised=vy<=0?walkStepHeight(p[0],feet,p[2]):null;if(raised===null)break;camera.position[axis]+=step;feet=raised;}
      }}
      vy=Math.max(-40,vy-9.81*dt);let nextFeet=feet;const fall=vy*dt,verticalSteps=Math.max(1,Math.ceil(Math.abs(fall)/(CELL/2)));
      for(let n=0;n<verticalSteps;n++){const candidate=nextFeet+fall/verticalSteps;
        const ground=footprintBlocked(camera.position[0],candidate,camera.position[2]);
        if(vy<=0&&ground){nextFeet=(Math.floor(candidate/CELL)+1)*CELL+.001;vy=keys.has('KeyJ')?4.4:0;break;}
        if(vy>0&&footprintBlocked(camera.position[0],candidate+1.65-.00001,camera.position[2])){vy=0;break;}nextFeet=candidate;
      }
      camera.position[1]=nextFeet+1.65;
      if((Math.abs(f)+Math.abs(r))>.05&&vy===0&&tick-lastFootTick>Math.round(62/speed)){audio.emit('step',tick,.24);lastFootTick=tick;}
    }
    if(tool==='harvest'&&cutMode==='continuous'&&heldCut){const p=toolPoint(camera.position,camera.yaw,Number($('brush-size').value)*CELL);appendCutPoint(p);if(tick-lastCutTick>=HARVEST_INTERVAL)flushCutPath(Number($('brush-size').value));}
    if(swing){const progress=(tick-swing.start)/42,point=toolPoint(camera.position,camera.yaw,Number($('brush-size').value)*CELL,swingAngle(progress));appendCutPoint(point);if(tick-lastCutTick>=HARVEST_INTERVAL||progress>=1)flushCutPath(Number($('brush-size').value));if(progress>=1){swing=null;cutPath=[];lastCutPoint=null;}}
    if(keys.has('KeyE')&&!fly&&tick-lastCollectTick>=18){interact(true);lastCollectTick=tick;}
  }
  const bound=state.side*CELL*.5-.8;camera.position[0]=Math.max(-bound,Math.min(bound,camera.position[0]));camera.position[2]=Math.max(-bound,Math.min(bound,camera.position[2]));camera.position[1]=Math.min(35,camera.position[1]);
  if(camera.position[1]<-18)recoverCamera();
  if(tick%12===0)audio.engineSound(tractor.mounted,tractor.speed);
  if(tick%2===0)syncProps();
}
function pushUndo(bytes){
  if(typeof livingSession!=='undefined'&&livingSession&&typeof undoProgress!=='undefined')undoProgress.set(bytes,livingSession.snapshotState());
  undo.push(bytes);let retained=undo.reduce((sum,item)=>sum+item.byteLength,0);
  while(undo.length>8||retained>MAX_UNDO_BYTES)retained-=undo.shift().byteLength;
  $('undo-button').disabled=!undo.length;
  $('undo-button').title=`${undo.length} action${undo.length===1?'':'s'} available · ${(retained/1048576).toFixed(1)} MiB history`;
}
function rememberUndo(){const started=performance.now();pushUndo(world.save());recordAppPhase('undoSerialize',started,{retainedBytes:undo.reduce((sum,item)=>sum+item.byteLength,0)});}
function performHarvest(from,to,radius,path=[from,to]){
  if(radius<=0)return false;
  if(!world.api.core_sweep)return;
  const began=performance.now(),a=cellPosition(from),b=cellPosition(to);
  const result=state.generatorVersion===1?world.brush(...b,Math.min(64,Math.round(radius)),0,{harvestOnly:true}):world.sweepPath(path.map(cellPosition),Math.round(radius),{harvestOnly:true});
  recordAppPhase('harvestCanonical',began,{changed:result.changed,pathPoints:path.length});
  if(result.status){toast(result.message,5000);heldCut=false;swing=null;if(tractor.mounted)tractor.cutting=false;return false;}
  if(!result.changed)return;
  strokes++;lastCutFeedback=tick;syncMatter();queueSave();
  const measurement={inputMs:cutPathInputMs??began,mutationStartedMs:began,mutationMs:performance.now(),cacheEpoch:world.cacheEpoch,revision:result.stats.revision,changed:result.changed,radius:radius*CELL,tick,pathPoints:path.length};
  pendingCuts.push(measurement);if(pendingCuts.length>2048){pendingCuts.shift();latencyDropped++;}
  const plantStarted=performance.now();if(result.bounds&&renderer.patchPlants)renderer.patchPlants(world.plantPatch(result.bounds));measurement.plantUploadSubmittedMs=performance.now();recordAppPhase('harvestPlantPatch',plantStarted);
  if(tick-lastCutAudioTick>=8){audio.emit('cut',tick,Math.min(1.3,.55+result.removed/18000));lastCutAudioTick=tick;}
  rebuild(true).catch(()=>{});updateHud(performance.now(),true);
}
function beginCut(inputMs=performance.now()){
  if(typeof inputMs!=='number'||!Number.isFinite(inputMs))inputMs=performance.now();
  if(!play||job||busy)return;audio.unlock();
  if(tractor.mounted){endCut();tractor.cutting=!tractor.cutting;lastCutPoint=null;toast(tractor.cutting?'Mower lowered · 3 m swath':'Mower raised');return;}
  if(tool!=='harvest'){useTool();return;}
  if(swing)return;rememberUndo();lastCutPoint=null;cutPath=[];cutPathInputMs=inputMs;swingStarted=tick;
  if(cutMode==='swing'){const p=toolPoint(camera.position,camera.yaw,Number($('brush-size').value)*CELL,-.95);swing={start:tick,previous:p};cutPath=[p];flushCutPath(Number($('brush-size').value));}
  else{heldCut=true;const p=toolPoint(camera.position,camera.yaw,Number($('brush-size').value)*CELL);cutPath=[p];flushCutPath(Number($('brush-size').value));}
}
function appendCutPoint(p){
  if(!cutPath.length){cutPathInputMs=performance.now();cutPath.push(lastCutPoint||p);}
  if(cutPathInputMs===null)cutPathInputMs=performance.now();
  const prior=cutPath.at(-1);if(p.some((v,i)=>v!==prior[i]))cutPath.push(p);
}
function flushCutPath(radius){
  if(!cutPath.length)return;
  const last=cutPath.at(-1);if(performHarvest(cutPath[0],last,radius,cutPath)===false){cutPath=[];lastCutPoint=null;return;}lastCutPoint=last;
  if(swing)swing.previous=last;
  cutPath=[last];cutPathInputMs=null;lastCutTick=tick;
}
function endCut(){
  if(heldCut&&world&&play&&!tractor.mounted)appendCutPoint(toolPoint(camera.position,camera.yaw,Number($('brush-size').value)*CELL));
  if(cutPath.length>1)flushCutPath(tractor.mounted?(typeof livingSession!=='undefined'&&livingSession?livingSession.radius():60):Number($('brush-size').value));
  heldCut=false;lastCutPoint=null;cutPath=[];cutPathInputMs=null;
}

function toggleCutMode(){cutMode=cutMode==='continuous'?'swing':'continuous';endCut();swing=null;$('cut-mode').textContent=cutMode==='continuous'?'Continuous':'Broad swing';$('cut-mode').setAttribute('aria-pressed',String(cutMode==='swing'));toast(cutMode==='continuous'?'Hold to clear a wide, continuous path.':'Click to sweep a broad arc.');}
function selectTool(next){endCut();tool=next;swing=null;for(const option of $('brush-size').options||[])option.disabled=next==='harvest'?Number(option.value)<10:Number(option.value)>64;if(next==='harvest'&&Number($('brush-size').value)<10)$('brush-size').value='10';if(next!=='harvest'&&Number($('brush-size').value)>64)$('brush-size').value='60';for(const b of document.querySelectorAll('[data-tool]')){const active=b.dataset.tool===next;b.classList.toggle('active',active);b.setAttribute('aria-pressed',String(active));}$('material-control').hidden=next!=='build';$('hand-tool').dataset.tool=next;}
function aim(){if(!world||!play){target=null;$('target-label').hidden=true;return;}const direction=basis().forward;target=world.raycast(camera.position,direction,12);const body=raycastTractor(world,tractor,camera.position,direction,target?.distance??12);if(body&&(!target||body.distance<target.distance))target=body;$('target-label').hidden=!target||tractor.mounted;if(target)$('target-label').textContent=tool==='inspect'?`${target.object==='tractor'?'Tractor · ':''}${names[target.material]} · ${target.cell.join(', ')} · ${target.distance.toFixed(2)} m`:names[target.material];}
async function useTool(alternate=false){
  if(job||busy||!play)return;aim();if(!target)return;
  if(tool==='harvest'&&!alternate){beginCut();return;}
  if(tool==='inspect'&&!alternate){toast(`${names[target.material]} · canonical cell ${target.cell.join(', ')}`);return;}
  const now=performance.now();if(now-lastToolMs<110)return;lastToolMs=now;
  const brush=Math.min(64,Number($('brush-size').value));let cell=target.cell.slice(),mat=0;
  if(tool==='build'&&!alternate){mat=Number($('build-material').value);cell=cell.map((v,i)=>v+(target.localNormal||target.normal)[i]*Math.max(1,Math.floor(brush*.75)));}
  if(target.object==='tractor'){
    rememberUndo();const result=editTractor(world,cell,brush,mat);
    if(result.changed){lastPropsKey=null;syncProps(true);syncMatter();queueSave();rebuild(true).catch(()=>{});audio.emit('cut',tick,.6);toast(`${result.removed.toLocaleString()} tractor cells recovered. Damage stays with the vehicle.`);}
    else if(result.status)toast(result.message);return;
  }
  performExcavation(cell,brush,mat,now);
}
function performExcavation(cell,brush,mat,inputMs=performance.now()){
  rememberUndo();const began=performance.now(),result=world.brush(...cell,brush,mat,{harvestOnly:false});
  recordAppPhase('excavationCanonical',began,{changed:result.changed,radiusCells:brush});
  if(result.changed){
    const measurement={kind:'excavation',inputMs,mutationStartedMs:began,mutationMs:performance.now(),cacheEpoch:world.cacheEpoch,revision:result.stats.revision,changed:result.changed,radius:brush*CELL,tick};
    pendingCuts.push(measurement);if(pendingCuts.length>2048){pendingCuts.shift();latencyDropped++;}
    // The ordered worker rebuild already returns exact plants, structures and
    // ground for this revision. Rebuilding them synchronously here duplicates
    // the expensive excavation work and blocks input before the worker starts.
    syncMatter();queueSave();
    rebuild(true).catch(()=>{});audio.emit('cut',tick,.6);swingStarted=tick;updateHud(performance.now(),true);
  }else if(result.status)toast(result.message);
  return result;
}
function collectMaterial(auto=false){
  if(!world.api.core_collect)return 0;
  const p=tractor.mounted?tractor.position:camera.position;
  const at=[p[0],tractor.mounted?p[1]+.3:p[1]-1.3,p[2]];
  const count=world.collect(cellPosition(at),tractor.mounted?112:96);
  if(count){syncMatter();queueSave();audio.emit('collect',tick,.5);if(!auto)toast(`Collected ${count.toLocaleString()} voxels.`,1800);updateHud(performance.now(),true);}
  else if(!auto)toast(ledger.airborne?'Let the cuttings land, then collect.':'Move closer to settled cuttings.');
  return count;
}
function interact(quiet=false){
  if(!play||job||busy)return;audio.unlock();readLedger();const p=tractor.mounted?tractor.position:camera.position;
  if(distanceXZ(p,DEPOT)<2.4&&ledger.container){if(typeof livingSession!=='undefined'&&livingSession){dispatchLiving({type:'deliver'});return;}rememberUndo();const count=world.deliver();syncMatter();syncProps(true);queueSave();audio.emit('deliver',tick);toast(`Delivered ${count.toLocaleString()} voxels. The next field is yours.`,4000);updateHud(performance.now(),true);return;}
  collectMaterial(quiet);
}
function bodyClear(x,feet,z,r=.22,height=1.65,includeTractor=!tractor.mounted){
  const lo=[Math.floor((x-r)/CELL),Math.floor((feet+.002)/CELL),Math.floor((z-r)/CELL)];
  const hi=[Math.floor((x+r-.00001)/CELL),Math.floor((feet+height-.00001)/CELL),Math.floor((z+r-.00001)/CELL)];
  for(let y=lo[1];y<=hi[1];y++)for(let zz=lo[2];zz<=hi[2];zz++)for(let xx=lo[0];xx<=hi[0];xx++){
    if(solidCell(xx,y,zz,includeTractor))return false;
  }
  return true;
}
function safeStandingPoint(origin,yaw,minRadius=.35){
  const edge=state.side*CELL*.5-.35;
  for(const radius of[minRadius,1.4,1.9,2.5,3.2])for(const turn of[Math.PI/2,-Math.PI/2,Math.PI,0,Math.PI/4,-Math.PI/4,Math.PI*.75,-Math.PI*.75]){
    const x=origin[0]+Math.sin(yaw+turn)*radius,z=origin[2]+Math.cos(yaw+turn)*radius;
    if(Math.abs(x)>edge||Math.abs(z)>edge)continue;
    const feet=terrainHeight(x,z,origin[1]+.5)+.001;
    if(Math.abs(feet-origin[1])>.65||!bodyClear(x,feet,z,.22,1.65,true))continue;
    return[x,feet,z];
  }
  return null;
}
function recoverObstructedSave(reason='Saved player overlapped solid geometry'){
  if(fly||bodyClear(camera.position[0],camera.position[1]-1.65,camera.position[2]))return false;
  const before=camera.position.slice(),feet=[before[0],before[1]-1.65,before[2]];
  let safe=safeStandingPoint(feet,camera.yaw),method='nearby ground';
  // Undo can restore metres of excavated ground around the player. In that
  // case a nearby step at the old foot height cannot escape the restored soil.
  if(!safe){
    const edge=state.side*CELL*.5-.35;
    for(const radius of[0,.35,1.4,3.2]){
      for(const turn of(radius?[0,Math.PI/2,Math.PI,-Math.PI/2]:[0])){
        const x=before[0]+Math.sin(camera.yaw+turn)*radius,z=before[2]+Math.cos(camera.yaw+turn)*radius;
        if(Math.abs(x)>edge||Math.abs(z)>edge)continue;
        const top=terrainHeight(x,z,35)+.001;
        if(top+1.65>35||!bodyClear(x,top,z))continue;
        safe=[x,top,z];method='clear surface above restored geometry';break;
      }
      if(safe)break;
    }
  }
  if(!safe){lastDiagnostic.cameraRecovery={reason,before,failed:true};toast('Restored ground surrounds the player. Press F to fly clear.',6000);return null;}
  camera.position=[safe[0],safe[1]+1.65,safe[2]];vy=0;
  if(tractor.mounted){tractor.mounted=false;tractor.speed=0;audio.engineSound(false);}
  lastDiagnostic.cameraRecovery={reason,method,before,after:camera.position.slice()};
  setSaved('Field restored · moved to clear ground');return true;
}
function toggleTractor(){
  if(!play||job||busy)return;audio.unlock();endCut();swing=null;lastCutPoint=null;
  if(tractor.mounted){tractor.speed=0;const safe=safeStandingPoint(tractor.position,tractor.yaw,1.4);if(!safe){toast('No room to step out. Drive into an open patch.');return;}tractor.mounted=false;camera.position=[safe[0],safe[1]+1.65,safe[2]];camera.yaw=tractor.yaw;camera.pitch=-.06;audio.engineSound(false);toast('Back on foot. Hand tool ready.');}
  else{tractor.position=[camera.position[0],terrainHeight(camera.position[0],camera.position[2],camera.position[1]),camera.position[2]];tractor.yaw=camera.yaw;tractor.mounted=true;tractor.speed=0;fly=false;rememberUndo();toast('Tractor ready · W/S drive · A/D steer · Space mower · T dismount',5000);}
  syncProps(true);queueSave();updateHud(performance.now(),true);
}
async function undoEdit(){
  if(!undo.length||busy||job)return;
  busy=true;
  try{
    endCut();swing=null;const previous=undo.pop();world.load(previous);if(typeof livingSession!=='undefined'&&livingSession){const progress=undoProgress.get(previous);if(progress){if(progress.worldId!==livingSession.worldId||progress.mode!==livingSession.mode)await openLivingSession(true,progress.mode,true);livingSession.restoreState(progress);}else await openLivingSession(true);}await discardOldView();
    const s=currentStats();state={seed:s.seed,side:s.side,scene:s.scene,generatorVersion:s.generatorVersion||world.api.core_meta(13)||1};currentSlot=worldKey(state);
    tick=world.api.core_meta(14)||0;simulationTime=tick/FIXED_HZ;resetEventClock();
    const recovered=recoverObstructedSave('Undo restored solid geometry around the player');
    $('undo-button').disabled=!undo.length;syncMatter();syncProps(true);queueSave();await rebuild(true);refreshCensus();
    toast(recovered===null?'Last action undone · press F to fly clear of restored ground.':recovered?'Last action undone · moved to clear ground above restored material.':'Last action undone, including material ownership.');
  }finally{busy=false;}
}
function enter(){play=true;$('intro').hidden=true;$('world-panel').hidden=true;$('world-button').classList.remove('active');$('world-button').setAttribute('aria-expanded','false');audio.unlock();$('viewport').focus();if(!isTouch){try{const p=$('viewport').requestPointerLock({unadjustedMovement:false});if(p?.catch)p.catch(()=>toast('Drag to look. Hold Space to cut.'));}catch{toast('Drag to look. Hold Space to cut.');}}}
function release(){keys.clear();touchMove=[0,0];endCut();swing=null;tractor.speed=0;for(const p of[drag,touchLook])if(p&&$('viewport').hasPointerCapture(p.id))$('viewport').releasePointerCapture(p.id);drag=null;touchLook=null;document.exitPointerLock?.();document.body.classList.remove('pointer-locked');audio.engineSound(false);}
function openDialog(id){release();$(id).showModal();if(id==='diagnostics-dialog')renderDiagnostics();if(id==='cinema-dialog')listCaptureSessions();}
function toggleFly(){if(tractor.mounted){toggleTractor();if(tractor.mounted)return;}fly=!fly;vy=0;endCut();$('movement-mode').textContent=fly?'FLY':'WALK';$('fly-button').innerHTML=(fly?'Walk':'Fly')+' <kbd>F</kbd>';toast(fly?'Flight enabled · E / Q rise and descend':'Back on foot.');}
function quantile(sorted,q){return sorted[Math.min(sorted.length-1,Math.floor(q*(sorted.length-1)))]||0;}
function updateHud(now,force=false){
  if(!force&&now-lastHud<350)return;lastHud=now;const stats=currentStats(),rs=renderer?.stats||{};readLedger();
  $('fps').textContent=rs.completedFps?Math.round(rs.completedFps):'—';$('frame-time').textContent=rs.completedFps?(1000/rs.completedFps).toFixed(1):'—';
  const gpu=rs.gpuMs??rs.gpuTimeMs;$('gpu-time').textContent=Number.isFinite(gpu)?gpu.toFixed(1):'n/a';$('resident-memory').textContent=(((rs.bufferBytes||0)+(rs.renderBytes||0))/1048576).toFixed(1);
  $('logical-count').textContent=occupiedString(census?.totalOccupied??stats.foundationOccupied??stats.foundationCells);$('logical-count').title=String(census?.totalOccupied??stats.foundationOccupied??stats.foundationCells);$('count-label').textContent=census?'Occupied cells at census':'Occupied foundation';$('count-note').textContent=census?'Exact terrain, crops and structures at the last census. Resident geometry and active material are counted separately.':'Exact solid-foundation control. Scenery and LOD copies are excluded.';$('plant-count').textContent=census?Number(census.plantCount).toLocaleString():state.generatorVersion===1?'Legacy field':censusState==='pending'?'Counting…':censusState==='changed'?'Field changed · recount':'Count available below';$('edit-count').textContent=Number(stats.edits||0).toLocaleString();$('inventory-count').textContent=ledger.container.toLocaleString()+' voxels';
  $('world-file-size').textContent=stats.maxSerializedWorldBytes?`${(stats.serializedWorldBytes/1048576).toFixed(2)} / ${stats.maxSerializedWorldBytes/1048576} MiB`:'Legacy format';
  $('coordinates').textContent=camera.position.map(v=>v.toFixed(1)).join(' / ')+' m';$('movement-mode').textContent=tractor.mounted?'TRACTOR':fly?'FLY':'WALK';
  $('tractor-button').classList.toggle('active',tractor.mounted);$('tractor-button').setAttribute('aria-pressed',String(tractor.mounted));
  $('cargo-amount').textContent=ledger.container.toLocaleString();$('settled-amount').textContent=ledger.settled.toLocaleString();$('delivered-amount').textContent=ledger.delivered.toLocaleString();$('airborne-amount').textContent=ledger.airborne.toLocaleString();
  const position=tractor.mounted?tractor.position:camera.position,nearDepot=distanceXZ(position,DEPOT)<2.4;
  $('interact-button').textContent=nearDepot&&ledger.container?'Deliver · E':'Collect · E';
  $('field-hint').textContent=nearDepot&&ledger.container?'Press E to deliver your cargo':ledger.settled?'Hold E near cuttings to collect':ledger.airborne?'Watch the cuttings land':tractor.mounted?'Drive through wheat. The mower cuts a 3 m path.':cutMode==='continuous'?'Hold click or Space to cut · E collect · T tractor':'Click or Space for a broad swing · E collect · T tractor';
  $('delivery-distance').textContent=nearDepot?'DELIVERY PAD':`${Math.round(distanceXZ(position,DEPOT))} m to delivery`;
  $('cut-mode').textContent=cutMode==='continuous'?'Continuous':'Broad swing';
  $('hand-tool').hidden=!play||tractor.mounted||tool==='inspect';$('tractor-cockpit').hidden=!tractor.mounted;$('tractor-speed').textContent=(Math.abs(tractor.speed)*3.6).toFixed(0)+' km/h';
  if(rs.lastError)lastDiagnostic.gpuError=rs.lastError;
}
function diagnosticReceipt(){readLedger();world?.hash(true);const rs=renderer?.stats||{},s=currentStats();return{schema:'hyperbrick-diagnostics-v3',version:VERSION,build:buildInfo,at:new Date().toISOString(),world:s,census,canonicalCellMeters:CELL,frameRate:rs.completedFps||0,submissionRate:measuredFps,rafIntervalsAtSubmissionMs:frameTimes.slice(),frameRateMeaning:'Completed renderer frames per wall second. CPU reference is not GPU performance.',cpuSubmitMs:cpuMs,cpuSubmitMeaning:'Synchronous renderer.render call only; see mainThread for complete application frame work.',mainThread:appTiming,presentation:{pendingMatter:matterDirty,pendingProps:propsDirty,packedDebrisBytes:debris.byteLength},renderer:rs,resident:{environment:snapshot?.groundProfile?'ground':snapshot?.sceneProfile?'scene':'protected',levels:snapshot?.levels?.length,headerBytes:snapshot?.headerBytes,payloadBytes:snapshot?.payloadBytes,buildMs:snapshot?.buildMs,lodPolicy:snapshot?.lodPolicy,plantLod:snapshot?.plantLod},camera,simulation:{tick,hz:FIXED_HZ,seconds:simulationTime,droppedWallSeconds:debts,debrisRecords:debris.length/16,ledger,debrisAuthority:'Rust grouped material; visual proxies own zero additional units'},interaction:{cutMode,strokes,tractor,cutLatencies,pendingCutSamples:pendingCuts.length+completedCuts.length+inFlightCutSamples,inFlightCutSamples,latencyDropped,latencyScope:'Cut-handler entry (including undo serialization) to renderer completion of immutable component revisions in the same world epoch; not OS event time or display scanout; hardware unqualified'},audioEvents:audio.events.slice(),persistence:{slot:currentSlot,unsaved:autosavePending,error:saveFailure,undoEntries:undo.length,undoBytes:undo.reduce((sum,item)=>sum+item.byteLength,0),undoByteLimit:MAX_UNDO_BYTES},environment:{userAgent:navigator.userAgent,devicePixelRatio,crossOriginIsolated},notes:['Occupied foundation is a control, not the varied ten-billion qualification.','Logical plants and concurrently rendered plant boxes are separate counts.','RTX 5070 performance and external playtests remain unverified.'],...lastDiagnostic};}
function renderDiagnostics(){const r=diagnosticReceipt(),fields={'Runtime':'Rust + WebAssembly','Renderer':r.renderer.backend,'Adapter':r.renderer.deviceName||r.renderer.adapter?.description||'See exported receipt','Output':`${$('viewport').width} × ${$('viewport').height}`,'Generator':r.world.generatorVersion,'Persistent edits':r.world.edits,'Airborne material':ledger.airborne,'Settled material':ledger.settled,'Cargo':ledger.container,'Delivered':ledger.delivered,'Last main-thread frame':Number(r.mainThread.lastFrame?.totalCpuMs||0).toFixed(1)+' ms','GPU complete frame':Number.isFinite(r.renderer.gpuMs)?r.renderer.gpuMs.toFixed(1)+' ms':'Not available','GPU terrain only':Number.isFinite(r.renderer.gpuTraceMs)?r.renderer.gpuTraceMs.toFixed(1)+' ms':'Not available','Debris render proxies':r.simulation.debrisRecords,'Authoritative parcels':r.world.parcelCount??'Not available','Last cache build':Number(r.resident.buildMs||0).toFixed(1)+' ms','Simulation':`${tick} ticks · 120 Hz`,'Persistence':autosavePending?'Live changes pending':'Saved checkpoint','Last GPU error':r.renderer.lastError||'None reported'};const dl=$('diagnostic-details');dl.replaceChildren();for(const[k,v]of Object.entries(fields)){const dt=document.createElement('dt'),dd=document.createElement('dd');dt.textContent=k;dd.textContent=String(v);dl.append(dt,dd);}}
function cinematicCamera(t,duration=10,baseCamera=camera){const base=baseCamera.position,angle=baseCamera.yaw-.45+(t/Math.max(.001,duration))*.9,radius=3.5;const center=[base[0]+Math.sin(baseCamera.yaw)*3.5,Math.max(.8,base[1]-.35),base[2]+Math.cos(baseCamera.yaw)*3.5];const position=[center[0]-Math.sin(angle)*radius,base[1]+.25+Math.sin(t/Math.max(1,duration)*Math.PI)*.65,center[2]-Math.cos(angle)*radius];const dir=vecNorm(center.map((x,i)=>x-position[i]));return {position,forward:dir,right:vecNorm([dir[2],0,-dir[0]]),up:vecNorm([-dir[0]*dir[1],dir[0]*dir[0]+dir[2]*dir[2],-dir[2]*dir[1]]),fov:Math.PI/3};}
async function inspectAsset(){if(job||busy)return;const view=FARM_VIEWS[$('asset-view').value];if(!view)return;release();camera=cameraFromLook(view.position,view.look);tractor.mounted=false;tractor.speed=0;fly=true;vy=0;play=true;$('intro').hidden=true;for(const dialog of document.querySelectorAll('dialog[open]'))dialog.close();await rebuild(true);syncProps(true);flushPresentation();toast(view.label+' · fly to inspect, use Excavate for local damage.');}
async function ensureReadyForJob(){release();job=true;try{if(buildPromise)await buildPromise;await flushDurableWorld();flushPresentation();document.body.classList.add('capture-running');}catch(e){job=false;throw e;}}
function finishJob(){job=false;document.body.classList.remove('capture-running');chooseResolution();lastTime=performance.now();accumulator=0;}
async function screenshot(){
  if(job||!renderer)return;
  await ensureReadyForJob();toast('Rendering native 3840 × 2160 image…',10000);
  try{
    const view=basis(),photo=await world.buildSnapshot(view,{size:256,levels:6,renderHeight:2160,aspect:16/9,environment:playEnvironment()});
    photo.worldSideCells=state.side;photo.foundationDepth=640;
    renderer.resize(3840,2160);renderer.uploadWorld(photo);renderer.render(params({camera:view,selection:null}));
    const pixels=await renderer.readPixels(),blob=await rgbaToPng(pixels.data,pixels.width,pixels.height);
    saveBlob(blob,'HYPERBRICK-4K-'+Date.now()+'.png');toast('Native 4K image exported.');
  }catch(e){toast('Photo failed: '+errorMessage(e),7000);}
  finally{if(snapshot)renderer.uploadWorld(snapshot);finishJob();}
}
function updateCaptureEstimate(){const fps=Number($('capture-fps').value);$('capture-estimate').textContent=(Number($('capture-duration').value)*fps).toLocaleString()+' frames';$('capture-rate-summary').textContent=fps+' FPS output · fixed timeline';}
async function startCapture(resumeSession=null){if(job)return;const contract=resumeSession?.contract;if(contract){$('capture-resolution').value=String(contract.height);$('capture-duration').value=String(contract.totalFrames/contract.fps);$('capture-samples').value=String(contract.samples);$('capture-fps').value=String(contract.fps);$('capture-format').value=contract.format;}const h=Number($('capture-resolution').value),w=h*16/9,duration=Number($('capture-duration').value),samples=Number($('capture-samples').value),fps=Number($('capture-fps').value);await ensureReadyForJob();cinema=new CinemaCapture();$('start-capture').disabled=true;$('cancel-capture').hidden=false;$('capture-progress').hidden=false;$('capture-downloads').replaceChildren();const priorDebris=debris.slice();try{const bytes=world.save(),worldHash=await hashBytes(bytes);const metadata=contract?.metadata||{version:VERSION,environment:playEnvironment(),worldHash,seed:state.seed,side:state.side,scene:state.scene,camera:JSON.parse(JSON.stringify(camera)),sun:sunVector(),backend:renderer.stats.backend,deviceName:renderer.stats.deviceName,build:buildInfo,quality:params().quality,mode:$('traversal').value,canonicalTick:tick,analyticDebris:Array.from({length:priorDebris.length/16},(_,i)=>Array.from(priorDebris.subarray(i*16,(i+1)*16))),frameClock:`frameIndex/${fps}`,authority:'Frozen Rust canonical world; GPU analytic debris evaluated from fixed initial state',audio:'Video only; no audio track'};if(metadata.worldHash!==worldHash)throw Error('Resume requires the original world state. Import the matching world save first.');if(metadata.backend!==renderer.stats.backend)throw Error('Resume requires the original renderer backend.');const initialTime=metadata.canonicalTick/120;const captureSnapshot=await world.buildSnapshot(basis(metadata.camera),{size:256,levels:6,renderHeight:h,aspect:w/h,environment:metadata.environment||'protected'});captureSnapshot.worldSideCells=state.side;captureSnapshot.foundationDepth=640;renderer.uploadWorld(captureSnapshot);renderer.uploadDebris(new Float32Array(metadata.analyticDebris.flat()));renderer.resize(w,h);const result=await cinema.run({width:w,height:h,fps,duration,samples,format:$('capture-format').value,metadata,checkpoint:true,resumeSessionId:resumeSession?.id,renderFrame:async({time,jitter})=>{const c=cinematicCamera(time,duration,metadata.camera);c.jitterPx=jitter;renderer.render(params({camera:c,time:initialTime+time,sun:metadata.sun,quality:metadata.quality,mode:metadata.mode,selection:null}));return renderer.readPixels();},onProgress:p=>{const done=p.completedFrames??p.frame??p.frames??0,total=p.totalFrames??Math.round(duration*fps);$('capture-progress').value=done/total;$('capture-status').textContent=`${done} / ${total} frames · ${p.phase||'rendering'} · timeline stays at ${fps} FPS`;}});for(const[blob,name,label]of[[result.blob,result.filename,'Download video / frames'],[result.manifestBlob,result.filename+'.manifest.json','Download manifest']]){const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=name;a.textContent=label;$('capture-downloads').append(a);}$('capture-status').textContent=`${result.manifest.status==='complete'?'Complete':'Partial capture preserved'}: ${result.manifest.completedFrames} / ${result.manifest.requestedFrames} frames. ${result.manifest.error||'Download your take below.'}`;lastDiagnostic.lastCapture=result.manifest;toast(result.manifest.status==='complete'?'Cinematic export is ready.':'Completed frames preserved. Resume from Saved capture sessions.');}catch(e){$('capture-status').textContent='Capture stopped: '+errorMessage(e);toast(errorMessage(e),7000);}finally{$('start-capture').disabled=false;$('cancel-capture').hidden=true;renderer.uploadDebris(priorDebris);if(snapshot)renderer.uploadWorld(snapshot);finishJob();cinema=null;listCaptureSessions();}}
async function benchmark(){if(renderer.stats.backend==='Rust CPU reference'){$('benchmark-results').textContent='GPU architecture timing requires a GPU adapter. This session is the Rust CPU reference preview. Native shader validation is available in the build evidence.';return;}if(job)return;await ensureReadyForJob();$('run-benchmark').disabled=true;$('bench-progress').hidden=false;const h=Number($('bench-resolution').value),frames=Number($('bench-frames').value);try{const hash=await hashBytes(world.save());const result=await runBenchmark({renderer,width:h*16/9,height:h,frames,metadata:{version:VERSION,worldHash:hash,scene:state,environment:snapshot?.groundProfile?'ground':snapshot?.sceneProfile?'scene':'protected',plantLod:snapshot?.plantLod,quality:{...params().quality,maxSteps:snapshot?.groundProfile?2048:768},adapter:renderer.stats.adapter,canonicalTick:tick,residencyPolicy:'Frozen live-world geometry for both architectures; original plant LOD selection resolution is recorded separately from benchmark output.'},renderFrame:({frameIndex,time,mode,width,height})=>{renderer.resize(width,height);renderer.render(params({camera:cinematicCamera(time,frames/60),time,mode,selection:null,quality:{...params().quality,maxSteps:snapshot?.groundProfile?2048:768}}));},onProgress:p=>{$('bench-progress').value=p.progress??((p.completedFrames??0)/(p.totalFrames??frames*2));}});latestBenchmark=result;displayBenchmark(result);$('export-benchmark').disabled=false;toast('Comparison complete. Raw measurements are ready.');}catch(e){$('benchmark-results').textContent='Benchmark failed: '+errorMessage(e);toast(errorMessage(e),7000);}finally{$('run-benchmark').disabled=false;finishJob();}}
function displayBenchmark(result){const div=$('benchmark-results');div.replaceChildren();const table=document.createElement('table');const head=document.createElement('tr');for(const t of['Architecture','Median ms','P95 ms','Frames']){const th=document.createElement('th');th.textContent=t;head.append(th);}table.append(head);for(const run of result.runs||[]){const tr=document.createElement('tr');const s=run.summary||run;for(const v of[run.mode??run.name,Number(s.medianMs??s.p50??s.median??0).toFixed(2),Number(s.p95Ms??s.p95??0).toFixed(2),s.count??s.frames??run.samples?.length??run.rows?.length??'—']){const td=document.createElement('td');td.textContent=String(v);tr.append(td);}table.append(tr);}div.append(table);const p=document.createElement('p');p.className='small-note';p.textContent=(result.comparison?.status==='quality-failed'?'Quality gate failed. ':'')+(result.comparison?.reason||result.error||'Submitted-frame latency includes CPU submission and GPU completion. Compare raw data at equal settings.');div.append(p);}

async function listCaptureSessions(){const target=$('capture-sessions');try{const sessions=await CinemaCapture.listSessions();target.replaceChildren();if(!sessions.length){target.textContent='No saved capture sessions.';return;}for(const session of sessions.slice(0,8)){const row=document.createElement('div');row.className='capture-session';const label=document.createElement('p');label.className='small-note';label.textContent=`${session.contract.width} × ${session.contract.height} · ${session.completedFrames}/${session.contract.totalFrames} frames · ${session.status}`;const button=document.createElement('button');button.textContent=session.status==='complete'?'Recover download':'Resume capture';button.onclick=()=>startCapture(session);row.append(label,button);target.append(row);}}catch(e){target.textContent='Capture checkpoints unavailable: '+errorMessage(e);}}

async function exportWorldFile(){
  if(busy||job)return;busy=true;release();
  try{await flushDurableWorld();const blob=livingSession?await encodePortable(await livingSession.capture()):new Blob([world.save()],{type:'application/octet-stream'});saveBlob(blob,`HYPERBRICK-${state.scene}-${state.seed}.${livingSession?'hbp':'hbx'}`);}
  catch(e){toast('Export failed: '+errorMessage(e),7000);throw e;}finally{busy=false;}
}
async function importWorldFile(file){
  if(busy||job)return;
  busy=true;release();
  const message=$('file-status');message.hidden=false;message.textContent='Checking world file…';
  lastDiagnostic.lastImport={name:file.name,bytes:file.size,status:'checking'};
  let accepted=false;
  try{
    if(file.size>256*1024*1024)throw Error('World import exceeds the 256 MiB bounded input limit.');
    await flushDurableWorld();
    let bytes=new Uint8Array(await file.arrayBuffer()),paired=null;const previous=world.save();
    if(file.name.toLowerCase().endsWith('.hbp')){
      const record=await decodePortable(bytes);
      paired=await stageRestore(record,async b=>{const candidate=await WorldCore.load({worker:false});try{candidate.load(b);return{bytes:b,worldId:`v${candidate.api.core_meta(13)}:${candidate.api.core_meta(0)}:${candidate.api.core_meta(1)}:${candidate.api.core_meta(2)}`,delivered:Array.from({length:16},(_,i)=>BigInt.asUintN(64,candidate.api.core_ledger(i+1,3)).toString())};}finally{candidate.destroy();}});
      bytes=paired.candidate.bytes;
    }
    world.load(bytes);accepted=true;pushUndo(previous);if(typeof openLivingSession==='function')await openLivingSession(true,paired?.state.mode||'campaign',true);
    if(paired){livingSession.restoreState(paired.state);livingSession.setView(paired.view);}
    await discardOldView();
    const s=world.stats();state={seed:s.seed,side:s.side,scene:s.scene,generatorVersion:s.generatorVersion||world.api.core_meta(13)||1};currentSlot=worldKey(state);
    tick=world.api.core_meta(14)||0;simulationTime=tick/FIXED_HZ;resetEventClock();
    const bound=state.side*CELL*.5-.8;camera.position[0]=Math.max(-bound,Math.min(bound,camera.position[0]));camera.position[2]=Math.max(-bound,Math.min(bound,camera.position[2]));
    $('scene').value=String(state.scene);$('world-scale').value=String(state.side);$('world-seed').value=state.seed;$('legacy-world').checked=state.generatorVersion===1;updateWorldEdition();$('undo-button').disabled=false;
    recoverObstructedSave();syncMatter();syncProps(true);readLedger();queueSave();await flushDurableWorld();
    lastDiagnostic.lastImport={name:file.name,bytes:file.size,status:'durable',hash:world.hash(true),ledger:{...ledger},edits:s.edits};
    message.textContent=`Imported and saved: ${Number(s.edits).toLocaleString()} edits · ${ledger.delivered.toLocaleString()} delivered.`;
    toast('World imported and saved. Your edits and material are intact.');
    await rebuild(true);refreshCensus();updateHud(performance.now(),true);
  }catch(err){
    const status=accepted?'Import loaded; follow-up failed':'Import rejected; prior world preserved';
    message.textContent=status+': '+errorMessage(err);lastDiagnostic.lastImport={...lastDiagnostic.lastImport,status:accepted?'loaded_with_error':'rejected',error:errorMessage(err)};
    toast(message.textContent,7000);
  }finally{busy=false;}
}
function bindUI(){
  for(const b of document.querySelectorAll('[data-tool]'))b.onclick=()=>selectTool(b.dataset.tool);
  $('enter-world').onclick=enter;$('retry-boot').onclick=()=>location.reload();
  $('reference-preview').onclick=()=>{forceCPU=true;world?.destroy();renderer?.destroy();$('boot-error').hidden=true;boot();};
  $('brand-home').onclick=e=>{e.preventDefault();openDialog('help-dialog');};
  $('help-button').onclick=()=>openDialog('help-dialog');$('lab-button').onclick=()=>openDialog('lab-dialog');$('cinema-button').onclick=()=>openDialog('cinema-dialog');$('diagnostics-button').onclick=()=>openDialog('diagnostics-dialog');
  $('world-button').onclick=()=>{release();const open=$('world-panel').hidden;$('world-panel').hidden=!open;$('world-button').classList.toggle('active',open);$('world-button').setAttribute('aria-expanded',String(open));};
  for(const b of document.querySelectorAll('.close-panel'))b.onclick=()=>{$(b.dataset.panel).hidden=true;$('world-button').classList.remove('active');};
  for(const b of document.querySelectorAll('.modal-close'))b.onclick=()=>b.closest('dialog').close();
  for(const d of document.querySelectorAll('dialog'))d.addEventListener('click',e=>{if(e.target===d){const r=d.getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)d.close();}});
  $('cut-mode').onclick=toggleCutMode;$('tractor-button').onclick=toggleTractor;$('interact-button').onclick=()=>interact();
  $('audio-button').onclick=()=>{audio.unlock();$('audio-button').textContent=audio.toggle()?'Sound on':'Sound off';};
  $('refresh-census').onclick=refreshCensus;$('fly-button').onclick=toggleFly;$('undo-button').onclick=()=>undoEdit().catch(e=>toast(errorMessage(e)));
  $('save-world').onclick=()=>saveCurrent().catch(()=>{});
  $('export-world').onclick=()=>exportWorldFile().catch(()=>{});
  $('import-world').onclick=()=>$('import-file').click();
  $('import-file').onchange=async e=>{const file=e.target.files[0];if(file)await importWorldFile(file);e.target.value='';};
  $('apply-world').onclick=()=>loadWorld({seed:Number($('world-seed').value)>>>0,side:Number($('world-scale').value),scene:Number($('scene').value),generatorVersion:$('legacy-world').checked?1:Number($('world-generation')?.value||3)}).catch(e=>toast(errorMessage(e),7000));
  if($('world-generation'))$('world-generation').onchange=()=>{$('legacy-world').checked=$('world-generation').value==='1';};
  if($('inspect-asset'))$('inspect-asset').onclick=()=>inspectAsset().catch(e=>toast(errorMessage(e)));
  $('reset-world').onclick=()=>openDialog('confirm-dialog');$('confirm-reset').onclick=async()=>{try{await exportWorldFile();$('confirm-dialog').close();await loadWorld(state,{reset:true});}catch{}};
  const applyQuality=name=>{const p=QUALITY_PRESETS[name];if(!p)return;$('quality-preset').value=name;$('resolution').value=p.height;$('shadows').checked=p.shadows;$('ambient').checked=p.ao;try{localStorage.setItem('hyperbrick-quality',name);}catch{}if(renderer)chooseResolution();};
  $('quality-preset').onchange=()=>applyQuality($('quality-preset').value);
  try{applyQuality(localStorage.getItem('hyperbrick-quality')||'standard');}catch{}
  $('resolution').onchange=()=>{$('quality-preset').value='custom';chooseResolution();};$('lod-levels').onchange=()=>rebuild(true).catch(e=>toast(errorMessage(e)));$('sun-angle').oninput=()=>$('sun-value').textContent=$('sun-angle').value+'°';
  $('fullscreen-button').onclick=async()=>{try{if(document.fullscreenElement)await document.exitFullscreen();else await document.documentElement.requestFullscreen();}catch(e){toast(errorMessage(e));}};
  $('screenshot-button').onclick=screenshot;$('start-capture').onclick=()=>startCapture();$('cancel-capture').onclick=()=>cinema?.cancel();$('capture-duration').onchange=$('capture-fps').onchange=updateCaptureEstimate;
  $('run-benchmark').onclick=benchmark;$('export-benchmark').onclick=()=>saveBlob(new Blob([JSON.stringify(latestBenchmark,null,2)],{type:'application/json'}),'HYPERBRICK-benchmark.json');
  $('verify-gpu').onclick=async()=>{if(renderer.stats.backend==='Rust CPU reference'){$('gpu-verification').textContent='GPU comparison requires a GPU adapter. This is the Rust CPU reference.';return;}if(job)return;await ensureReadyForJob();$('verify-gpu').disabled=true;$('gpu-verification').textContent='Comparing exact GPU hits with Rust…';try{const receipt=await verifyGpuRays({world,renderer,snapshot});lastDiagnostic.rayVerification=receipt;$('gpu-verification').textContent=(receipt.passed?'PASS':'FAIL')+' · '+receipt.runs.map(r=>`${r.mode}: ${r.passed}/${r.rays}`).join(' · ');}catch(e){$('gpu-verification').textContent='Verification failed: '+errorMessage(e);}finally{$('verify-gpu').disabled=false;finishJob();}};
  $('download-diagnostics').onclick=()=>saveBlob(new Blob([JSON.stringify(diagnosticReceipt(),null,2)],{type:'application/json'}),'HYPERBRICK-diagnostics.json');
  window.addEventListener('resize',()=>renderer&&chooseResolution());
  document.addEventListener('pointerlockchange',()=>{document.body.classList.toggle('pointer-locked',document.pointerLockElement===$('viewport'));if(!document.pointerLockElement)endCut();});
  document.addEventListener('keydown',e=>{
    const inputMs=performance.now();
    if(e.code==='Escape'){release();return;}
    if(['INPUT','SELECT','TEXTAREA'].includes(e.target.tagName)||document.querySelector('dialog[open]'))return;
    if(['Space','KeyW','KeyA','KeyS','KeyD','KeyQ','KeyE','KeyT','KeyV'].includes(e.code))e.preventDefault();
    keys.add(e.code);if(e.repeat)return;
    if(e.code==='KeyF')toggleFly();if(e.code==='KeyZ')undoEdit().catch(()=>{});if(e.code==='KeyT')toggleTractor();if(e.code==='KeyV')toggleCutMode();if(e.code==='KeyE'&&!fly)interact(true);
    if(e.code==='Space'&&!fly)beginCut(inputMs);
    if(/^Digit[1-4]$/.test(e.code))selectTool(['harvest','dig','build','inspect'][Number(e.code.slice(-1))-1]);
  });
  document.addEventListener('keyup',e=>{keys.delete(e.code);if(e.code==='Space')endCut();});
  window.addEventListener('blur',release);
  document.addEventListener('visibilitychange',()=>{release();if(document.hidden&&autosavePending)saveCurrent(true).catch(()=>{});lastTime=performance.now();accumulator=0;});
  window.addEventListener('pagehide',()=>{if(autosavePending)saveCurrent(true).catch(()=>{});});
  const canvas=$('viewport');canvas.addEventListener('contextmenu',e=>e.preventDefault());canvas.addEventListener('pointercancel',release);
  canvas.addEventListener('lostpointercapture',()=>{drag=null;touchLook=null;endCut();});
  canvas.addEventListener('pointerdown',e=>{
    const inputMs=performance.now();
    if(job||busy)return;if(!play){enter();return;}audio.unlock();
    if(e.pointerType==='touch'){if(e.clientX>innerWidth*.35){touchLook={id:e.pointerId,x:e.clientX,y:e.clientY};canvas.setPointerCapture(e.pointerId);}return;}
    if(document.pointerLockElement===canvas){if(e.button===2)useTool(true);else beginCut(inputMs);return;}
    drag={id:e.pointerId,x:e.clientX,y:e.clientY,start:performance.now(),moved:false,button:e.button};canvas.setPointerCapture(e.pointerId);if(e.button===2)useTool(true);else if(e.button===0)beginCut(inputMs);
  });
  canvas.addEventListener('pointermove',e=>{
    let dx=0,dy=0;if(document.pointerLockElement===canvas){dx=e.movementX;dy=e.movementY;}
    else if(touchLook?.id===e.pointerId){dx=e.clientX-touchLook.x;dy=e.clientY-touchLook.y;touchLook.x=e.clientX;touchLook.y=e.clientY;}
    else if(drag?.id===e.pointerId){dx=e.clientX-drag.x;dy=e.clientY-drag.y;drag.x=e.clientX;drag.y=e.clientY;if(Math.abs(dx)+Math.abs(dy)>1)drag.moved=true;}else return;
    if(!tractor.mounted){camera.yaw+=dx*.0025;camera.pitch=Math.max(-1.45,Math.min(1.45,camera.pitch-dy*.0025));}
  });
  canvas.addEventListener('pointerup',e=>{if(drag?.id===e.pointerId)drag=null;if(touchLook?.id===e.pointerId)touchLook=null;endCut();});
  if(isTouch){$('touch-controls').hidden=false;const pad=$('move-pad');pad.onpointerdown=e=>{moveTouch=e.pointerId;pad.setPointerCapture(e.pointerId);};pad.onpointermove=e=>{if(moveTouch!==e.pointerId)return;const r=pad.getBoundingClientRect();touchMove=[Math.max(-1,Math.min(1,(e.clientX-r.left-r.width/2)/35)),Math.max(-1,Math.min(1,(e.clientY-r.top-r.height/2)/35))];pad.firstElementChild.style.transform=`translate(${touchMove[0]*28}px,${touchMove[1]*28}px)`;};pad.onpointerup=pad.onpointercancel=()=>{touchMove=[0,0];moveTouch=null;pad.firstElementChild.style.transform='';};$('touch-action').onpointerdown=beginCut;$('touch-action').onpointerup=endCut;$('touch-action').onpointercancel=endCut;$('touch-jump').onclick=()=>interact();}
}
function animateTool(){
  const age=(tick-swingStarted)/FIXED_HZ,cutAge=(tick-lastCutFeedback)/FIXED_HZ;
  const swingPose=swing?Math.sin(Math.min(1,(tick-swing.start)/42)*Math.PI):heldCut?.32+Math.sin(simulationTime*15)*.14:Math.max(0,1-age/.32)*.3;
  const bob=play&&(keys.has('KeyW')||keys.has('KeyS'))?Math.sin(simulationTime*9)*4:Math.sin(simulationTime*1.8)*1.3;
  $('hand-tool').style.transform=`translate(${swingPose*-130}px,${bob+swingPose*28}px) rotate(${-swingPose*32}deg)`;
  $('crosshair').classList.toggle('cut-hit',cutAge<.12);
  $('tractor-cockpit').style.setProperty('--wheel',`${(keys.has('KeyA')?-35:keys.has('KeyD')?35:0)}deg`);
}
function trackCutCompletion(){
  if(!completedCuts.length)return;
  // Preserve the exact component revisions submitted by this frame. Reading
  // live renderer stats after asynchronous completion can credit a later edit.
  const stamp=renderer.lastSubmission;
  if(!stamp){lastDiagnostic.latencyStampUnavailable=true;latencyDropped+=completedCuts.length;completedCuts=[];return;}
  const submission=Object.freeze({...stamp}),batch=[],waiting=[];
  for(const cut of completedCuts){
    if(cut.cacheEpoch!==world.cacheEpoch){lastDiagnostic.abandonedCutSamples=(lastDiagnostic.abandonedCutSamples||0)+1;continue;}
    if(submission.cacheEpoch===cut.cacheEpoch&&submission.validThroughRevision>=cut.revision)batch.push(cut);
    else waiting.push(cut);
  }
  completedCuts=waiting;
  if(!batch.length)return;
  const submittedMs=performance.now();let completion;
  try{completion=renderer.waitForIdle?.();}catch(e){lastDiagnostic.latencyCompletionError=errorMessage(e);latencyDropped+=batch.length;return;}
  inFlightCutSamples+=batch.length;
  Promise.resolve(completion).then(()=>{
    const completedMs=performance.now();
    for(const cut of batch){
      if(cut.cacheEpoch!==world.cacheEpoch){lastDiagnostic.abandonedCutSamples=(lastDiagnostic.abandonedCutSamples||0)+1;continue;}
      cut.frame=submission.frame;cut.submission=submission;cut.submittedMs=submittedMs;cut.completedMs=completedMs;
      cut.completeLatencyMs=completedMs-cut.inputMs;cutLatencies.push(cut);
    }
    if(cutLatencies.length>2048){latencyDropped+=cutLatencies.length-2048;cutLatencies.splice(0,cutLatencies.length-2048);}
  }).catch(e=>{lastDiagnostic.latencyCompletionError=errorMessage(e);latencyDropped+=batch.length;})
    .finally(()=>{inFlightCutSamples-=batch.length;});
}
function frame(now){
  requestAnimationFrame(frame);
  if(!renderer||!snapshot||job||document.hidden){lastTime=now;return;}
  const frameStarted=performance.now(),phases={};
  const raw=lastTime?(now-lastTime)/1000:1/60;lastTime=now;const dt=Math.min(.1,raw);if(raw>.1)debts+=raw-.1;
  let phaseStarted=performance.now();
  accumulator+=dt;let steps=0;while(accumulator>=1/FIXED_HZ&&steps<12){physics(1/FIXED_HZ);accumulator-=1/FIXED_HZ;steps++;}
  phases.physicsMs=recordAppPhase('physics',phaseStarted,{steps});phaseStarted=performance.now();
  if(now-lastTarget>70){aim();lastTarget=now;}
  if(play&&buildAnchor&&!buildPromise&&!busy){const d=Math.max(Math.abs(camera.position[0]-buildAnchor[0]),Math.abs(camera.position[2]-buildAnchor[2]),Math.abs(camera.position[1]-buildAnchor[1]));const turn=buildAngles?Math.max(Math.abs(Math.atan2(Math.sin(camera.yaw-buildAngles[0]),Math.cos(camera.yaw-buildAngles[0]))),Math.abs(camera.pitch-buildAngles[1])):Math.PI;if(d>2||turn>Math.PI/12)rebuild().catch(()=>{});}
  phases.aimAndStreamingMs=recordAppPhase('aimAndStreaming',phaseStarted);phaseStarted=performance.now();
  animateTool();
  if(autosavePending&&!saving&&now-lastDurableAt>4000){lastDurableAt=now;saveCurrent(true).catch(()=>{});}
  phases.toolAndSaveMs=recordAppPhase('toolAndSave',phaseStarted);
  if(renderer.canSubmit===false){phaseStarted=performance.now();updateHud(now);phases.hudMs=recordAppPhase('hud',phaseStarted);recordFrameTiming(frameStarted,raw,steps,false,phases);return;}
  phaseStarted=performance.now();flushPresentation();phases.presentationMs=performance.now()-phaseStarted;
  const start=performance.now();renderer.render(params());cpuMs=performance.now()-start;
  phases.renderSubmitMs=cpuMs;phaseStarted=performance.now();
  trackCutCompletion();
  frameTimes.push(raw*1000);if(frameTimes.length>300)frameTimes.shift();fpsFrames++;fpsTime+=raw;
  if(fpsTime>=1){measuredFps=fpsFrames/fpsTime;fpsFrames=0;fpsTime=0;if($('resolution').value==='adaptive'&&play&&!forceCPU){const completed=renderer.stats.completedFps||measuredFps;const next=completed<30?Math.max(540,adaptiveHeight-90):completed>62?Math.min(1080,adaptiveHeight+90):adaptiveHeight;if(next!==adaptiveHeight){adaptiveHeight=next;chooseResolution();}}}
  updateHud(now);
  phases.completionAndHudMs=recordAppPhase('completionAndHud',phaseStarted);recordFrameTiming(frameStarted,raw,steps,true,phases);
}
function recordFrameTiming(started,interval,steps,submitted,phases){
  const sample={frame:++appTiming.frames,rendererFrame:renderer.stats.frame,cacheEpoch:world.cacheEpoch,tick,submitted,wallIntervalMs:interval*1000,steps,totalCpuMs:Math.max(0,performance.now()-started),...phases};
  if(submitted)appTiming.submittedFrames++;appTiming.lastFrame=sample;appTiming.samples.push(sample);if(appTiming.samples.length>180)appTiming.samples.shift();
}
async function boot(){
  if(!uiBound){bindUI();uiBound=true;livingHUD=mountHarvestHUD($('living-content'),{dispatch:dispatchLiving,onError:e=>toast(errorMessage(e)),devlogHref:'chronicle/'});$('living-button').onclick=()=>{openDialog('living-panel');refreshLivingHUD();};}
  try{
    status('Waking the Rust world…',12);world=await WorldCore.load();try{buildInfo=await(await fetch('engine/build.json')).json();}catch{}
    status('Opening the graphics device…',25);
    if(forceCPU){const{CpuReferenceRenderer}=await import('./renderer-cpu.js');renderer=await CpuReferenceRenderer.create($('viewport'));}
    else try{renderer=await VoxelRenderer.create($('viewport'));}catch(gpuError){if(!/adapter|WebGPU is unavailable/.test(errorMessage(gpuError)))throw gpuError;const{WebGLVoxelRenderer}=await import('./renderer-gl.js');renderer=await WebGLVoxelRenderer.create($('viewport'));lastDiagnostic.webgpuUnavailable=errorMessage(gpuError);}
    $('engine-label').textContent=renderer.stats.backend==='Rust CPU reference'?'RUST CPU REFERENCE · NO GPU':'RUST / WASM / '+renderer.stats.backend.toUpperCase();
    if(forceCPU){$('screenshot-button').disabled=true;$('screenshot-button').title='Native 4K requires a GPU renderer.';$('capture-resolution').value='180';for(const o of $('capture-resolution').options)o.disabled=Number(o.value)>360;$('capture-duration').value='1';updateCaptureEstimate();$('run-benchmark').disabled=true;$('run-benchmark').textContent='GPU adapter required';$('verify-gpu').disabled=true;}
    renderer.onError=e=>{lastDiagnostic.gpuError=errorMessage(e);toast('Graphics: '+errorMessage(e),7000);};chooseResolution();
    status('Growing the living field…',48);await loadWorld(state);status('Preparing your first view…',90);
    flushPresentation();renderer.render(params());await renderer.waitForIdle?.();if(renderer.stats.lastError)throw Error(renderer.stats.lastError);
    $('boot-progress').style.width='100%';$('app-ui').hidden=false;$('boot').hidden=true;lastTime=performance.now();requestAnimationFrame(frame);window.__HYPERBRICK_VERSION=VERSION;
  }catch(e){console.error('HYPERBRICK startup',e);$('boot-status').textContent='The engine could not start.';$('boot-error').hidden=false;$('boot-error').querySelector('p').textContent=errorMessage(e);$('reference-preview').hidden=!/WebGPU|WebGL2|adapter/.test(errorMessage(e));$('boot-progress').style.width='0%';}
}
boot();
