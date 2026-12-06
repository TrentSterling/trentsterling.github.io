/** Rust/WASM canonical-state adapter. Rendering clipmaps are derived caches. */
import { selectNearPlantTiles, NEAR_TILE_PLANTS } from './plant-field.js';
import { CanonicalCommandQueue } from './canonical-commands.js';
import { SnapshotDeltaReceiver } from './snapshot-transport.js';
const CELL = 0.025;
const STATUS = {0:'ok',1:'Invalid world, brush or resource bounds.',2:'Edit capacity reached. The entire edit was rejected.',3:'Save validation failed. Current state was preserved.',4:'Inventory capacity reached. The entire edit was rejected.'};
export class WorldCore {
  static async load({worker=true}={}) {
    const response=await fetch(new URL('./hyperbrick_core.wasm',import.meta.url));
    if(!response.ok) throw new Error(`Rust core fetch failed (${response.status})`);
    const bytes=await response.arrayBuffer();
    const {instance}=await WebAssembly.instantiate(bytes,{});
    return new WorldCore(instance.exports,worker);
  }
  constructor(exports,enableWorker=true){
    this.api=exports;this.worker=null;this.pending=new Map();this.nextId=1;this.dirtyBoxes=[];this.clipCache=new Map();this.cachedHash=null;this.cacheEpoch=0;this.fieldEpoch=-1;this.structureEpoch=-1;this.groundEpoch=-1;this.protectedEnabled=false;this.sceneEnabled=false;this.groundEnabled=false;this.nearPlantMask=null;this.nearPlantCache=new Map();this.nearPlantCacheEpoch=-1;this.workerTransport={requests:0,snapshots:0,verifications:0,canonicalSaveBytes:0,commandBytes:0,derivedBytes:0,fullBaselines:0,recoveries:0,last:null};
    this.commands=new CanonicalCommandQueue();this.commandStamp=null;this.workerNeedsSync='initial baseline';this.workerBaselineId=0;this.workerAck=null;this.snapshotReceiver=new SnapshotDeltaReceiver();this.enableWorker=enableWorker;this.censusJob=null;this.censusTransport={requests:0,cancelled:0,canonicalSaveBytes:0,last:null};
    if(enableWorker && typeof Worker!=='undefined'){
      this.worker=new Worker(new URL('./world-worker.js',import.meta.url),{type:'module'});
      this.worker.onmessage=event=>{const {id,result,error,resyncRequired}=event.data;const task=this.pending.get(id);if(!task)return;this.pending.delete(id);try{if(error){const e=new Error(error);e.resyncRequired=!!resyncRequired;throw e;}if(task.ack){if(result?.ack?.epoch!==task.ack.epoch||result.ack.sequence!==task.ack.sequence||result.ack.baselineId!==task.ack.baselineId){const e=Error('Worker command acknowledgement does not match the submitted cursor.');e.resyncRequired=true;throw e;}}const decoded=result?.residency?this.snapshotReceiver.decode(result):result;if(task.ack&&(!this.workerAck||result.ack.baselineId>this.workerAck.baselineId||(result.ack.baselineId===this.workerAck.baselineId&&result.ack.sequence>=this.workerAck.sequence)))this.workerAck=result.ack;if(decoded?.transport){this.workerTransport.requests++;if(task.kind==='snapshot')this.workerTransport.snapshots++;if(task.kind==='verify')this.workerTransport.verifications++;this.workerTransport.canonicalSaveBytes+=decoded.transport.canonicalSaveBytes||0;this.workerTransport.commandBytes+=decoded.transport.commandBytes||0;this.workerTransport.derivedBytes+=decoded.transport.derivedTransferBytes||0;if(decoded.transport.fullBaseline)this.workerTransport.fullBaselines++;this.workerTransport.last=decoded.transport;}task.resolve(decoded);}catch(e){this.workerNeedsSync=String(e?.message||e);e.resyncRequired=true;task.reject(e);}};
      this.worker.onerror=event=>{const error=new Error(event.message||'World worker failed');for(const task of this.pending.values())task.reject(error);this.pending.clear();this.worker?.terminate();this.worker=null;};
    }
  }
  reset({seed=1337,side=4096,scene=0,generatorVersion=1}={}){
    const reset=generatorVersion>=3&&this.api.core_reset_reconstructed?this.api.core_reset_reconstructed:generatorVersion>=2&&this.api.core_reset_living?this.api.core_reset_living:this.api.core_reset;
    if(!reset(seed>>>0,side>>>0,scene>>>0))throw new Error(STATUS[this.api.core_meta(8)]||'Invalid world');
    this.newEpoch('world reset');
    return this.stats();
  }
  material(x,y,z){return this.api.core_material(x|0,y|0,z|0);}
  newEpoch(reason){this.cancelCensus();this.clipCache.clear();this.lastClipState=null;this.dirtyBoxes=[];this.cachedHash=null;this.nearPlantMask=null;this.nearPlantCache.clear();this.cacheEpoch++;this.commands.reset(this.cacheEpoch);this.commandStamp=this.canonicalStamp();this.workerNeedsSync=reason;}
  canonicalStamp(){return [0,1,2,3,4,13,14,17,18,20,21].map(k=>this.api.core_meta(k)).join('/');}
  checkCommandState(){if(!this.worker)return;const stamp=this.canonicalStamp();if(this.commandStamp!==null&&stamp!==this.commandStamp)this.workerNeedsSync='out-of-band canonical mutation';this.commandStamp=stamp;}
  recordCommand(op,args){if(!this.worker)return;this.commands.record(op,args);this.commandStamp=this.canonicalStamp();}
  edit(x,y,z,material){const p=[x|0,y|0,z|0],args=[...p,material>>>0];this.checkCommandState();this.api.core_edit(...args);this.recordCommand('edit',args);const r=this._report();if(r.changed)this.invalidate(p,p.map(v=>v+1));return r;}
  brush(cx,cy,cz,radiusCells,material,{harvestOnly=false}={}){
    const p=[cx|0,cy|0,cz|0],radius=Math.round(radiusCells)|0,args=[...p,radius,material>>>0,harvestOnly?1:0];this.checkCommandState();this.api.core_brush(...args);this.recordCommand('brush',args);const r=this._report();if(r.changed){const b=radius+1;this.invalidate(p.map(v=>v-b),p.map(v=>v+b+1));}return r;
  }
  _report(){
    const a=this.api;const count=a.core_meta(12);const raw=new Int32Array(a.memory.buffer,a.core_samples_ptr(),count*4).slice();const samples=[];
    for(let i=0;i<raw.length;i+=4)samples.push({cell:[raw[i],raw[i+1],raw[i+2]],position:[(raw[i]+.5)*CELL,(raw[i+1]+.5)*CELL,(raw[i+2]+.5)*CELL],material:raw[i+3]});
    const status=a.core_meta(8);return {changed:a.core_meta(5),removed:a.core_meta(6),added:a.core_meta(7),samples,status,message:STATUS[status]||'Unknown core status',stats:this.stats()};
  }
  raycast(origin,direction,maxDistance=12){
    const a=this.api;if(!a.core_raycast(...origin,...direction,maxDistance))return null;
    const h=new Float64Array(a.memory.buffer,a.core_hit_ptr(),11).slice();
    return {cell:Array.from(h.slice(0,3)),normal:Array.from(h.slice(3,6)),material:h[6],distance:h[7],position:Array.from(h.slice(8,11))};
  }
  save(){const a=this.api,length=a.core_save(),bytes=new Uint8Array(a.memory.buffer,a.core_transfer_ptr(),length).slice();this.cachedHash={revision:a.core_meta(3),tick:a.core_meta(14),value:new DataView(bytes.buffer,bytes.byteOffset+bytes.byteLength-8,8).getBigUint64(0,true).toString(16).padStart(16,'0')};return bytes;}
  load(bytes){
    if(!(bytes instanceof Uint8Array))bytes=new Uint8Array(bytes);
    if(!this.api.core_transfer_resize(bytes.length))throw new Error('Save exceeds the bounded edit capacity.');
    new Uint8Array(this.api.memory.buffer,this.api.core_transfer_ptr(),bytes.length).set(bytes);
    if(!this.api.core_load(bytes.length))throw new Error(STATUS[3]);
    this.newEpoch('canonical save loaded');return true;
  }
  invalidate(lo,hi,{cropsOnly=false}={}){this.dirtyBoxes.push({lo,hi,cropsOnly});}
  hash(forceFresh=false){const revision=this.api.core_meta(3),tick=this.api.core_meta(14);if(forceFresh||!this.cachedHash||this.cachedHash.revision!==revision||this.cachedHash.tick!==tick)this.cachedHash={revision,tick,value:BigInt.asUintN(64,this.api.core_hash()).toString(16).padStart(16,'0')};return this.cachedHash.value;}
  sweep(a,b,radiusCells,{harvestOnly=true}={}){if(!this.api.core_sweep)throw Error('This build has no swept-tool ABI.');a=a.map(v=>Math.round(v)|0);b=b.map(v=>Math.round(v)|0);const radius=Math.round(radiusCells)|0,args=[...a,...b,radius,harvestOnly?1:0];this.checkCommandState();this.api.core_sweep(...args);this.recordCommand('sweep',args);return this.sweepReport([a,b],radius,harvestOnly);}
  sweepReport(points,radius,harvestOnly){const report=this._report(),extent=radius+4;report.bounds={lo:[0,1,2].map(i=>Math.min(...points.map(p=>p[i]))-extent),hi:[0,1,2].map(i=>Math.max(...points.map(p=>p[i]))+extent+1)};if(harvestOnly){report.bounds.lo[1]=-640;report.bounds.hi[1]=512;}report.bounds.cropsOnly=harvestOnly;if(report.changed)this.invalidate(report.bounds.lo,report.bounds.hi,{cropsOnly:harvestOnly&&this.api.core_meta(13)>=2&&!!this.api.core_build_plant_field});return report;}
  sweepPath(points,radiusCells,{harvestOnly=true}={}){
    const a=this.api;if(!a.core_sweep_path)throw Error('This build has no swept-path ABI.');
    if(!Array.isArray(points)||points.length<1||points.length>65||points.some(p=>p?.length!==3||Array.from(p).some(v=>!Number.isFinite(v))))throw Error('Swept paths require 1–65 finite XYZ points.');
    points=points.map(p=>Array.from(p,v=>Math.round(v)|0));const radius=Math.round(radiusCells)|0;this.checkCommandState();
    if(!a.core_transfer_resize(points.length*12))throw Error('Swept path transfer could not be allocated.');
    const data=new DataView(a.memory.buffer,a.core_transfer_ptr(),points.length*12);
    points.forEach((p,i)=>p.forEach((v,j)=>data.setInt32(i*12+j*4,Math.round(v),true)));
    a.core_sweep_path(points.length,radius,harvestOnly?1:0);this.recordCommand('sweepPath',[points.length,radius,harvestOnly?1:0,...points.flat()]);
    return this.sweepReport(points,radius,harvestOnly);
  }
  step(ticks=1){if(!this.api.core_step)return 0;this.checkCommandState();const args=[ticks>>>0],n=this.api.core_step(...args);this.recordCommand('step',args);return n;}
  collect(position,radiusCells=120){if(!this.api.core_collect)return 0;this.checkCommandState();const args=[...position.map(v=>Math.round(v)|0),Math.round(radiusCells)|0],n=Number(this.api.core_collect(...args));this.recordCommand('collect',args);return n;}
  deliver(){if(!this.api.core_deliver)return 0;this.checkCommandState();const n=Number(this.api.core_deliver());this.recordCommand('deliver',[]);return n;}
  removeBox(lo,hi){const args=[...lo,...hi].map(v=>v|0);this.checkCommandState();this.api.core_remove_box(...args);this.recordCommand('removeBox',args);const r=this._report();if(r.changed)this.invalidate(args.slice(0,3),args.slice(3));return r;}
  ledger(){const a=this.api,stages=['airborne','settled','container','delivered'];const result={};for(let stage=0;stage<4;stage++){const materials=Array.from({length:17},(_,i)=>Number(a.core_ledger?.(i,stage)||0));result[stages[stage]]=materials.reduce((x,y)=>x+y,0);result[stages[stage]+'Materials']=materials;}return result;}
  census(){const a=this.api;if(!a.core_census)return null;a.core_census();const keys=['plantCount','terrainOccupied','plantOccupied','structureOccupied','totalOccupied','editedCells','editBytes','parcelCount'];return Object.fromEntries(keys.map((key,i)=>[key,Number(a.core_count(i))]));}
  cancelCensus(){if(!this.censusJob)return;const job=this.censusJob;this.censusJob=null;job.worker.terminate();this.censusTransport.cancelled++;this.censusTransport.last={...job.transport,phase:'cancelled'};job.resolve(null);}
  async censusAsync(){if(!this.enableWorker||typeof Worker==='undefined')return this.census();this.cancelCensus();const start=performance.now(),bytes=this.save(),canonicalSaveMs=performance.now()-start,cacheEpoch=this.cacheEpoch,revision=this.api.core_meta(3),worker=new Worker(new URL('./census-worker.js',import.meta.url),{type:'module'}),transport={canonicalSaveBytes:bytes.byteLength,canonicalSaveMs,cacheEpoch,revision,phase:'initializing'};this.censusTransport.requests++;this.censusTransport.canonicalSaveBytes+=bytes.byteLength;this.censusTransport.last=transport;return new Promise((resolve,reject)=>{const job={worker,resolve,reject,transport};this.censusJob=job;const finish=()=>{if(this.censusJob===job)this.censusJob=null;worker.terminate();};worker.onmessage=event=>{if(this.censusJob!==job)return;const data=event.data;if(data.phase){this.censusTransport.last={...transport,phase:data.phase};return;}finish();const stale=data.cacheEpoch!==this.cacheEpoch||data.revision!==this.api.core_meta(3);this.censusTransport.last={...transport,...data.transport,phase:data.error?'failed':stale?'discarded':'complete'};if(data.error)reject(Error(data.error));else resolve(stale?null:data.result);};worker.onerror=event=>{if(this.censusJob!==job)return;finish();this.censusTransport.last={...transport,phase:'failed'};reject(Error(event.message||'Census worker failed'));};try{worker.postMessage({bytes,cacheEpoch,revision},[bytes.buffer]);}catch(error){finish();reject(error);}});}
  plantPatch(box){const lo=box.lo||box.slice(0,3),hi=box.hi||box.slice(3);const x=Math.floor(lo[0]/4)*4,z=Math.floor(lo[2]/4)*4,xx=Math.ceil(hi[0]/4)*4,zz=Math.ceil(hi[2]/4)*4;return {records:this.plants([x,z,xx-x,zz-z]),bounds:[x,z,xx,zz],revision:this.api.core_meta(3),structures:!box.cropsOnly&&this.protectedEnabled?this.buildStructureBoxes([x,z,xx-x,zz-z]):null,ground:!box.cropsOnly&&this.groundEnabled?this.buildGroundOverrides([x,z,xx-x,zz-z]):null,field:this.api.core_meta(13)>=2&&this.api.core_build_plant_field?this.buildPlantField([x/4,z/4,(xx-x)/4,(zz-z)/4]):null};}
  buildStructureBoxes(bounds=null){
    const a=this.api;if(!a.core_build_structure_boxes||a.core_meta(13)<2||a.core_meta(2)!==0)return null;
    let [x,z,nx,nz]=bounds||[-512,-512,1024,1024];const hx=Math.ceil((x+nx)/8)*8,hz=Math.ceil((z+nz)/8)*8;x=Math.floor(x/8)*8;z=Math.floor(z/8)*8;nx=hx-x;nz=hz-z;
    const build=this.sceneEnabled?a.core_build_scene_boxes:a.core_build_structure_boxes;const count=build(x,z,nx,nz,1200000);if(a.core_structure_status())throw Error(`Protected structure cache failed atomically (status ${a.core_structure_status()}).`);
    return {records:new Float32Array(a.memory.buffer,a.core_structure_boxes_ptr(),count*8).slice(),bounds:[x,z,hx,hz],revision:a.core_meta(3),cacheEpoch:this.cacheEpoch};
  }
  buildPlantField(bounds=null){
    const a=this.api;if(!a.core_build_plant_field)return null;const side=a.core_meta(1),grid=side/4;
    const [gx,gz,nx,nz]=bounds||[-grid/2,-grid/2,grid,grid];
    const count=a.core_build_plant_field(gx,gz,nx,nz,1200000);
    if(count!==nx*nz)throw Error(`Canonical plant-field build failed atomically (status ${a.core_plant_field_status?.()??'unknown'}).`);
    let templates=null;if(!bounds&&a.core_meta(13)>=3&&a.core_plant_templates_ptr){const ptr=a.core_plant_templates_ptr(),length=a.core_plant_templates_len();templates=new Uint32Array(a.memory.buffer,ptr,length).slice();}
    return {side,templates,origin:[gx,gz],dims:[nx,nz],data:new Uint32Array(a.memory.buffer,a.core_plant_field_ptr(),count).slice(),exceptions:new Float32Array(a.memory.buffer,a.core_plant_exceptions_ptr(),a.core_plant_exceptions_len()).slice(),revision:a.core_meta(3),cacheEpoch:this.cacheEpoch};
  }
  buildGroundOverrides(bounds=null){
    const a=this.api;if(!a.core_build_ground_overrides||a.core_meta(13)<2||a.core_meta(2)!==0)return null;
    const side=a.core_meta(1),half=side/2;let [x,z,nx,nz]=bounds||[-half,-half,side,side];
    const hx=Math.min(half,Math.ceil((x+nx)/8)*8),hz=Math.min(half,Math.ceil((z+nz)/8)*8);x=Math.max(-half,Math.floor(x/8)*8);z=Math.max(-half,Math.floor(z/8)*8);if(hx<=x||hz<=z)return null;
    a.core_build_ground_overrides(x,z,hx-x,hz-z,300000,38400000);if(a.core_ground_overrides_status())throw Error(`Exact ground edit cache failed atomically (status ${a.core_ground_overrides_status()}).`);
    return {side,bounds:[x,z,hx,hz],headers:new Uint32Array(a.memory.buffer,a.core_ground_overrides_ptr(),a.core_ground_overrides_len()).slice(),payload:new Uint32Array(a.memory.buffer,a.core_ground_payload_ptr(),a.core_ground_payload_len()).slice(),revision:a.core_meta(3),cacheEpoch:this.cacheEpoch};
  }
  buildGroundField(){
    const a=this.api,side=a.core_meta(1),grid=side/4,count=a.core_build_ground_field(-grid/2,-grid/2,grid,grid);
    if(count!==grid*grid||a.core_ground_field_status())throw Error(`Exact ground baseline failed atomically (status ${a.core_ground_field_status()}).`);
    const field=new Uint32Array(a.memory.buffer,a.core_ground_field_ptr(),count).slice(),regionCount=a.core_scene_region_count();if(regionCount!==10)throw Error('Exact ground requires the matching ten-region scene profile.');
    const regions=Int32Array.from({length:regionCount*6},(_,i)=>a.core_scene_region(Math.floor(i/6),i%6)),palette=Uint32Array.from({length:11},(_,i)=>a.core_ground_palette(i));
    return {...this.buildGroundOverrides(),field,regions,palette};
  }
  buildPlants(camera,{halfExtentMetres=24}={}){const extent=Math.round(halfExtentMetres/CELL),ox=Math.floor((camera[0]/CELL-extent)/160)*160,oz=Math.floor((camera[2]/CELL-extent)/160)*160;return {records:this.plants([ox,oz,extent*2,extent*2]),bounds:[ox,oz,ox+extent*2,oz+extent*2],revision:this.api.core_meta(3)};}
  debris(maxRecords=65536){const a=this.api;if(!a.core_debris_prepare)return new Float32Array(0);const count=a.core_debris_prepare(maxRecords),ptr=a.core_debris_ptr();return new Float32Array(a.memory.buffer,ptr,count*16).slice();}
  plants(bounds,{maxRecords=1200000}={}){const a=this.api;if(!a.core_build_plants)return new Float32Array(0);const count=a.core_build_plants(...bounds,maxRecords);return new Float32Array(a.memory.buffer,a.core_plants_ptr(),count*8).slice();}
  stats(){const a=this.api;const foundationCells=Number(a.core_foundation_cells());const foundationOccupied=Number(a.core_foundation_occupied());const hashFresh=!!this.cachedHash&&this.cachedHash.revision===a.core_meta(3)&&this.cachedHash.tick===a.core_meta(14);return {
    seed:a.core_meta(0),side:a.core_meta(1),scene:a.core_meta(2),revision:a.core_meta(3),edits:a.core_meta(4),tick:a.core_meta(14),compressedBricks:a.core_meta(16),parcelCount:a.core_meta(17),contactEvents:a.core_meta(18),plantsTruncated:a.core_meta(19),
    foundationCells,foundationOccupied,foundationRemoved:foundationCells-foundationOccupied,
    inventory:Array.from({length:17},(_,i)=>Number(a.core_inventory(i))),canonicalBytes:a.core_meta(9),
    serializedWorldBytes:a.core_meta(21),maxSerializedWorldBytes:a.core_meta(22),wasmMemoryBytes:a.memory.buffer.byteLength,canonicalHash:this.cachedHash?.value??null,canonicalHashTick:this.cachedHash?.tick??null,canonicalHashRevision:this.cachedHash?.revision??null,canonicalHashFresh:hashFresh,canonicalHashStatus:hashFresh?'current':this.cachedHash?'stale':'not computed',
    countScope:a.core_meta(13)>=2?`Generator${a.core_meta(13)} independent plants; explicit census required for occupied totals`:'Exact legacy foundation count only',
    generatorVersion:a.core_meta(13)||1,apiVersion:a.core_version(),schemaVersion:a.core_meta(13)>=3?3:a.core_meta(13)>=2?2:a.core_version(),cellSize:CELL,editCapacity:a.core_meta(13)>=2?null:262144,workerTransport:this.workerTransport,censusTransport:this.censusTransport,
  };}
  async buildSnapshot(camera,{size=128,levels=6,renderHeight=720,aspect=16/9,environment='protected'}={}){
    const view=Array.isArray(camera)||ArrayBuffer.isView(camera)?Array.from(camera):{...camera,position:Array.from(camera.position)};
    if(!this.worker)return this.buildSnapshotSync(view,{size,levels,renderHeight,aspect,environment});
    const options={size,levels,renderHeight,aspect,environment};
    for(let attempt=0;attempt<2;attempt++){try{const result=await this.requestDerivedWorker({type:'snapshot',position:view,options,dirtyBoxes:this.dirtyBoxes.splice(0)});if(result.cacheEpoch===this.cacheEpoch){this.protectedEnabled=!!result.protectedProfile;this.sceneEnabled=!!result.sceneProfile;this.groundEnabled=!!result.groundProfile;}return result;}catch(error){if(!error.resyncRequired||attempt||!this.worker)throw error;this.workerTransport.recoveries++;}}
  }
  prepareWorkerSync(){
    this.checkCommandState();if(this.commands.sequence===0xffffffff){this.cacheEpoch++;this.commands.reset(this.cacheEpoch);this.workerNeedsSync='command sequence exhausted';}
    let packet=this.commands.drain(),fullReason=this.workerNeedsSync||(packet.requiresSync?packet.reason:null),bytes=null,saveMs=0,cursor;
    if(fullReason){const start=performance.now();bytes=this.save();saveMs=performance.now()-start;cursor=this.commands.syncPoint();this.workerBaselineId++;this.workerNeedsSync=null;packet=null;}else cursor={epoch:packet.epoch,sequence:packet.sequence};
    return {sync:{full:!!bytes,bytes,commands:packet?.bytes||null,cursor,baselineId:this.workerBaselineId},transport:{fullBaseline:!!bytes,fullBaselineReason:fullReason||null,canonicalSaveBytes:bytes?.byteLength||0,canonicalSaveMs:saveMs,commandBytes:packet?.packetBytes||0,commandCalls:packet?.callCount||0},revision:this.api.core_meta(3),cacheEpoch:this.cacheEpoch,canonicalMeta:[0,1,2,4,13,14,17,18,21].map(k=>this.api.core_meta(k))};
  }
  requestDerivedWorker(request){const id=this.nextId++,state=this.prepareWorkerSync(),transfer=[state.sync.bytes?.buffer,state.sync.commands?.buffer].filter(Boolean);return new Promise((resolve,reject)=>{this.pending.set(id,{resolve,reject,kind:request.type,ack:{...state.sync.cursor,baselineId:state.sync.baselineId}});try{this.worker.postMessage({id,...request,...state},transfer);}catch(error){this.pending.delete(id);this.workerNeedsSync='worker post failed';error.resyncRequired=true;reject(error);}});}
  async verifyWorker(){if(!this.worker)return {canonicalHash:this.hash(true),tick:this.api.core_meta(14),scope:'No worker exists.'};const expected=this.hash(true);const result=await this.requestDerivedWorker({type:'verify'});return {...result,expectedCanonicalHash:expected,matches:result.canonicalHash===expected};}
  buildSnapshotSync(view,{size=128,levels=6,renderHeight=720,aspect=16/9,transportOnly=false,environment='protected'}={}){
    const camera=Array.isArray(view)||ArrayBuffer.isView(view)?Array.from(view):Array.from(view.position);
    if(!Number.isInteger(size)||size<8||size>256||size%8||!Number.isInteger(levels)||levels<1||levels>7)throw new Error('Unsupported clipmap dimensions');
    if(camera.length!==3||camera.some(v=>!Number.isFinite(v)))throw new Error('Invalid camera coordinates');
    if(!['protected','scene','ground'].includes(environment))throw Error('Unknown environment presentation profile.');
    const a=this.api,farm=a.core_meta(13)>=2&&a.core_meta(2)===0;
    const groundProfile=environment==='ground'&&farm&&!!a.core_build_ground_field&&!!a.core_build_ground_overrides&&!!a.core_build_scene_boxes;
    if(environment==='ground'&&farm&&!groundProfile)throw Error('Exact-ground ABI is unavailable in this core build.');
    const maximumStep=levels>1?Math.max(2**(levels-1),2**Math.ceil(Math.log2(a.core_meta(1)/size))):1;
    const protectedProfile=farm&&!!a.core_build_clip_environment&&(groundProfile||maximumStep<=64),sceneProfile=protectedProfile&&(groundProfile||environment==='scene')&&!!a.core_build_scene_boxes&&!!a.core_build_clip_scene_environment;
    if(this.protectedEnabled!==protectedProfile||this.sceneEnabled!==sceneProfile||this.groundEnabled!==groundProfile){this.protectedEnabled=protectedProfile;this.sceneEnabled=sceneProfile;this.groundEnabled=groundProfile;this.structureEpoch=-1;this.groundEpoch=-1;this.clipCache.clear();this.lastClipState=null;}
    const start=performance.now();const pendingPlantBounds=this.dirtyBoxes.slice();let result=[],payloadBytes=0,headerBytes=0;this.cacheReused=0;this.cacheBuilt=0;
    const layouts=Array.from({length:groundProfile?0:levels},(_,level)=>{
      const outermost=levels>1&&level===levels-1;
      const step=outermost?Math.max(2**level,2**Math.ceil(Math.log2(this.api.core_meta(1)/size))):2**level;
      const snap=step*8;
      const originCells=outermost?[-size*step/2,Math.floor(-640/snap)*snap,-size*step/2]:camera.map((value,axis)=>{
        const desired=value/CELL-size*step*(axis===1?.6:.5);
        return Math.floor((axis===1?Math.min(desired,-8*step):desired)/snap)*snap;
      });
      return {origin:originCells.map(v=>v*CELL),originCells,dims:[size,size,size],step,cellSize:CELL*step};
    });
    const layoutKey=[size,levels,protectedProfile,sceneProfile,groundProfile,transportOnly,...layouts.flatMap(l=>[l.step,...l.originCells])].join('/'),terrainLayoutReused=this.lastClipState?.key===layoutKey&&this.lastClipState.cacheEntries===this.clipCache.size&&!pendingPlantBounds.some(b=>!b.cropsOnly);
    if(terrainLayoutReused){result=this.lastClipState.levels;headerBytes=this.lastClipState.headerBytes;payloadBytes=this.lastClipState.payloadBytes;this.cacheReused=layouts.length*(size/8)**3;}else{
      this.cacheLive=new Set();for(let level=0;level<layouts.length;level++){const l=layouts[level],built=this.buildLevelCached(l.originCells,size,l.step,level,!transportOnly);headerBytes+=built.headerBytes;payloadBytes+=built.payloadBytes;result.push({...l,headers:built.headers,payload:built.payload});}
      for(const key of this.clipCache.keys())if(!this.cacheLive.has(key))this.clipCache.delete(key);
    }
    const stats=this.stats();let plants=new Float32Array(0),plantBounds=null,nearTiles=null,nearPlantTiles=null,plantField=null,plantLod=null,plantFieldPatches=[],structureBoxes=null,structurePatches=[],groundField=null,groundPatches=[];let nearTilesBuilt=0,nearTilesReused=0;
    if(stats.generatorVersion>=2&&this.api.core_build_plants){
      if(this.api.core_build_plant_field){
        if(this.nearPlantCacheEpoch!==this.cacheEpoch){this.nearPlantCache.clear();this.nearPlantCacheEpoch=this.cacheEpoch;}
        const selected=selectNearPlantTiles(view,stats.side,{renderHeight,aspect},this.nearPlantMask),parts=[],liveTiles=new Set();if(stats.generatorVersion>=3){selected.selected=[];selected.mask.fill(0);}let length=0;nearPlantTiles=[];
        for(const tile of selected.selected){const bounds=[tile.gx*4,tile.gz*4,(tile.gx+NEAR_TILE_PLANTS)*4,(tile.gz+NEAR_TILE_PLANTS)*4],dirty=pendingPlantBounds.some(b=>bounds[0]<b.hi[0]&&bounds[2]>b.lo[0]&&bounds[1]<b.hi[2]&&bounds[3]>b.lo[2]);let entry=this.nearPlantCache.get(tile.id);if(!entry||dirty){const records=this.plants([bounds[0],bounds[1],bounds[2]-bounds[0],bounds[3]-bounds[1]]);if(this.api.core_meta(19))throw Error('Near plant tile exceeds the declared exact-box budget.');entry={id:tile.id,bounds,records};this.nearPlantCache.set(tile.id,entry);nearTilesBuilt++;}else nearTilesReused++;liveTiles.add(tile.id);nearPlantTiles.push(entry);parts.push(entry.records);length+=entry.records.length;}
        for(const id of this.nearPlantCache.keys())if(!liveTiles.has(id))this.nearPlantCache.delete(id);
        if(transportOnly)plants=null;else{plants=new Float32Array(length);let offset=0;for(const part of parts){plants.set(part,offset);offset+=part.length;}}
        nearTiles=selected.mask;this.nearPlantMask=nearTiles.slice();
        const grid=stats.side/4;plantBounds=[-stats.side/2,-stats.side/2,stats.side/2,stats.side/2];
        plantLod={profile:stats.generatorVersion>=3?'exact-catalogue-raybox-v1':'exact-template-raybox-v1',renderHeight,aspect,fovRadians:selected.view.fov,nearEnterMetres:selected.enterMetres,nearExitMetres:selected.exitMetres,nearTiles:selected.selected.length,nearTileSizeMetres:6.4,descriptorBytes:grid*grid*4,templateGeometryErrorMetres:0,nearWindHorizontalBoundMetres:Math.hypot(.008,.005),farWindDisplacementMetres:0,screenErrorQualification:'Actual image/ray fixtures required; threshold alone is not a pass.'};
        if(this.fieldEpoch!==this.cacheEpoch){plantField=this.buildPlantField();}else if(pendingPlantBounds.length){
          const gx=Math.max(-grid/2,Math.floor(Math.min(...pendingPlantBounds.map(b=>b.lo[0]))/4)),gz=Math.max(-grid/2,Math.floor(Math.min(...pendingPlantBounds.map(b=>b.lo[2]))/4)),hx=Math.min(grid/2,Math.ceil(Math.max(...pendingPlantBounds.map(b=>b.hi[0]))/4)),hz=Math.min(grid/2,Math.ceil(Math.max(...pendingPlantBounds.map(b=>b.hi[2]))/4));
          plantFieldPatches.push(this.buildPlantField([gx,gz,hx-gx,hz-gz]));
        }
      }else{
        const extent=960,ox=Math.floor((camera[0]/CELL-extent)/160)*160,oz=Math.floor((camera[2]/CELL-extent)/160)*160;
        plants=this.plants([ox,oz,extent*2,extent*2]);plantBounds=[ox,oz,ox+extent*2,oz+extent*2];
      }
    }
    if(protectedProfile){
      if(this.structureEpoch!==this.cacheEpoch)structureBoxes=this.buildStructureBoxes();
      else{const changed=pendingPlantBounds.filter(b=>!b.cropsOnly);if(changed.length){const x=Math.min(...changed.map(b=>b.lo[0])),z=Math.min(...changed.map(b=>b.lo[2])),hx=Math.max(...changed.map(b=>b.hi[0])),hz=Math.max(...changed.map(b=>b.hi[2]));structurePatches.push(this.buildStructureBoxes([x,z,hx-x,hz-z]));}}
    }
    if(groundProfile){
      if(this.groundEpoch!==this.cacheEpoch)groundField=this.buildGroundField();
      else{const changed=pendingPlantBounds.filter(b=>!b.cropsOnly);if(changed.length){const x=Math.min(...changed.map(b=>b.lo[0])),z=Math.min(...changed.map(b=>b.lo[2])),hx=Math.max(...changed.map(b=>b.hi[0])),hz=Math.max(...changed.map(b=>b.hi[2]));const patch=this.buildGroundOverrides([x,z,hx-x,hz-z]);if(patch)groundPatches.push(patch);}}
    }
    if(plantField)this.fieldEpoch=this.cacheEpoch;if(structureBoxes)this.structureEpoch=this.cacheEpoch;if(groundField)this.groundEpoch=this.cacheEpoch;this.dirtyBoxes=[];
    this.lastClipState={key:layoutKey,levels:result,headerBytes,payloadBytes,cacheEntries:this.clipCache.size};
    return {levels:result,stats,plants,plantBounds,nearTiles,nearPlantTiles,nearTilesBuilt,nearTilesReused,plantField,plantFieldPatches,plantLod,structureBoxes,structurePatches,protectedProfile,sceneProfile,groundProfile,groundField,groundPatches,terrainLayoutReused:!!terrainLayoutReused,cacheEpoch:this.cacheEpoch,cacheReusedBricks:this.cacheReused,cacheBuiltBricks:this.cacheBuilt,revision:stats.revision,buildMs:performance.now()-start,payloadBytes,headerBytes,
      cpuWasmBytes:this.api.memory.buffer.byteLength,globalCoverage:groundProfile||levels>1,outerStep:groundProfile?1:result.at(-1).step,lodPolicy:groundProfile?'Exact Rust ground descriptors and sparse edits, exact scene boxes, exact near plants and distant templates':plantLod?'Exact Rust near boxes plus exact ray-intersected distant templates and edited exceptions; coarse crops excluded':stats.generatorVersion>=2?'Exact Rust plant boxes in declared 48m detail square; coarse clipmaps outside; full projected-error gate pending':'Legacy sampled clipmaps'};
  }
  buildLevelCached(origin,size,step,level,materialize=true){
    const a=this.api,n=size/8,headers=materialize?new Uint32Array(n*n*n*4):null,chunks=[];let words=0;
    const build=this.protectedEnabled?(this.sceneEnabled?a.core_build_clip_scene_environment:a.core_build_clip_environment):a.core_meta(13)>=2&&a.core_build_plant_field&&a.core_build_clip_terrain?a.core_build_clip_terrain:a.core_build_clip;
    // First population remains one batched Rust call. Later views reuse world-keyed bricks.
    if(this.clipCache.size===0||!this.clipCache.has(`profile:${step}:${size}`)){
      if(!build(level,...origin,size,size,size,step))throw Error('Rust clipmap build rejected bounds.');
      const hs=new Uint32Array(a.memory.buffer,a.core_headers_ptr(),a.core_meta(10)).slice(),ps=new Uint32Array(a.memory.buffer,a.core_payload_ptr(),a.core_meta(11)).slice();
      for(let z=0;z<n;z++)for(let y=0;y<n;y++)for(let x=0;x<n;x++){
        const i=4*(x+n*(y+n*z)),lo=origin.map((v,k)=>v+[x,y,z][k]*8*step),key=`${step}:${lo.join(',')}`;
        this.clipCache.set(key,{mode:hs[i+1],material:hs[i+2],data:hs[i+1]===2?ps.slice(hs[i],hs[i]+128):null});this.cacheLive.add(key);this.cacheBuilt++;
      }
      this.clipCache.set(`profile:${step}:${size}`,{});this.cacheLive.add(`profile:${step}:${size}`);return {headers:materialize?hs:null,payload:materialize?ps:null,headerBytes:hs.byteLength,payloadBytes:ps.byteLength};
    }
    this.cacheLive.add(`profile:${step}:${size}`);
    for(let z=0;z<n;z++)for(let y=0;y<n;y++)for(let x=0;x<n;x++){
      const i=4*(x+n*(y+n*z)),lo=origin.map((v,k)=>v+[x,y,z][k]*8*step),hi=lo.map(v=>v+8*step),key=`${step}:${lo.join(',')}`;let cached=this.clipCache.get(key);
      const dirty=this.dirtyBoxes.some(b=>!b.cropsOnly&&lo.every((v,k)=>v<b.hi[k]&&hi[k]>b.lo[k]));
      if(!cached||dirty){
        if(!build(level,...lo,8,8,8,step))throw Error('Rust dirty-brick build rejected bounds.');
        const hs=new Uint32Array(a.memory.buffer,a.core_headers_ptr(),4).slice();cached={mode:hs[1],material:hs[2],data:hs[1]===2?new Uint32Array(a.memory.buffer,a.core_payload_ptr(),128).slice():null};this.clipCache.set(key,cached);this.cacheBuilt++;
      }else this.cacheReused++;
      this.cacheLive.add(key);if(materialize){headers[i]=words;headers[i+1]=cached.mode;headers[i+2]=cached.material;headers[i+3]=a.core_meta(3);}
      if(cached.data){if(materialize)chunks.push(cached.data);words+=128;}
    }
    const payload=materialize?new Uint32Array(words):null;let off=0;for(const c of chunks){payload.set(c,off);off+=128;}return {headers,payload,headerBytes:n*n*n*16,payloadBytes:words*4};
  }
  destroy(){this.cancelCensus();this.worker?.terminate();this.worker=null;for(const task of this.pending.values())task.reject(new Error('World disposed'));this.pending.clear();}
}
