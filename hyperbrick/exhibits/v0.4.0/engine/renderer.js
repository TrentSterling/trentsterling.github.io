import {refreshMemory} from './memory-stats.js';
import {ResidentAtlas,mergeRanges,diffRanges} from './resident-atlas.js';
import {PlantAtlas} from './plant-atlas.js';
import {PlantFieldAtlas,visibleFieldTiles} from './plant-field.js';
import {ExactBoxAtlas} from './exact-box-atlas.js';
import {GroundAtlas,GROUND_INFO_WORDS} from './ground-atlas.js';
import {captureSubmission,acceptWorldUpload,acknowledgeWorldComponents} from './submission-stamp.js';
import {recordCpuPhase,recordGpuTiming,submittedDrawWork,RecordUploadCache,GPU_FRAME_SCOPE} from './render-profile.js';
/* HYPERBRICK WebGPU renderer. GPU presentation is separate from canonical Rust state. */
const CELL_METRES = 0.025;
const PARAM_BYTES = 432;
const ceil4 = n => Math.max(4, (n + 3) & ~3);
const normalise = (v, fallback = [0, 1, 0]) => {
  const length = Math.hypot(...v);
  return length > 1e-8 ? v.map(x => x / length) : fallback;
};

export class VoxelRenderer {
  static async create(canvas) {
    if (!navigator.gpu) throw new Error('WebGPU is unavailable in this browser. Use a current WebGPU-capable browser in a secure context.');
    let adapter = null;
    const attempts = [
      { label: 'high-performance', options: { powerPreference: 'high-performance' } },
      { label: 'default', options: {} },
      { label: 'low-power', options: { powerPreference: 'low-power' } },
      { label: 'standard fallback adapter', options: { forceFallbackAdapter: true } },
      { label: 'compatibility feature level', options: { featureLevel: 'compatibility' } }
    ];
    const adapterAttempts = [];
    for (const attempt of attempts) {
      try { adapter = await navigator.gpu.requestAdapter(attempt.options); adapterAttempts.push({ mode: attempt.label, available: Boolean(adapter) }); }
      catch (error) { adapterAttempts.push({ mode: attempt.label, available: false, error: error.message }); }
      if (adapter) break;
    }
    if (!adapter) throw new Error('No WebGPU adapter is available after standard default, low-power, software-fallback and compatibility requests. Browser policy or graphics support may limit this device.');
    const timestamps = adapter.features.has('timestamp-query');
    const device = await adapter.requestDevice({ requiredFeatures: timestamps ? ['timestamp-query'] : [] });
    const renderer = new VoxelRenderer(canvas, adapter, device, timestamps);
    renderer.stats.adapterAttempts = adapterAttempts;
    try { await renderer.initialise(); } catch (error) { renderer.destroy(); throw error; }
    return renderer;
  }

  constructor(canvas, adapter, device, timestamps) {
    this.canvas = canvas; this.adapter = adapter; this.device = device;
    this.hasTimestamps = timestamps; this.width = 0; this.height = 0; this.frame = 0;
    this.params = new ArrayBuffer(PARAM_BYTES); this.f32 = new Float32Array(this.params); this.u32 = new Uint32Array(this.params);
    this.levels = []; this.atlas=new ResidentAtlas();this.plantAtlas=new PlantAtlas();this.fieldAtlas=new PlantFieldAtlas();this.structureAtlas=new ExactBoxAtlas();this.structureCount=0;this.fieldReady=false;this.fieldExceptionCount=0;this.nearMask=null;this.plantCount=0;this.propCount=0;this.debrisCount = 0; this.destroyed = false; this.inFlight = 0; this.completedWindowFrames = 0; this.completedWindowStart = performance.now();
    this.stats = { backend: 'WebGPU', adapter: {}, gpuTraceMs: null, gpuMs: null, gpuGeometryMs:null, gpuDisplayMs:null, gpuTimingScope:GPU_FRAME_SCOPE, timestampSupported: timestamps,
      uploadedBytes: 0, geometryBytes: 0, renderBytes: 0, frame: 0, lastError: null, deviceLost: false,
      width: 0, height: 0, mode: 'hierarchical', levelCount: 0, coarseApproximations: true, queuedFrames: 0, completedFrames: 0, completedFps: 0 };
    const info = adapter.info || {};
    this.stats.adapter = { vendor: info.vendor || 'Not disclosed', architecture: info.architecture || '', device: info.device || '', description: info.description || '', isFallbackAdapter: adapter.isFallbackAdapter ?? null };
    this.stats.deviceName = info.description || [info.vendor, info.architecture].filter(Boolean).join(' ') || 'Browser WebGPU adapter';
    this.stats.isFallbackAdapter = adapter.isFallbackAdapter ?? null;
    this.stats.limits = { maxStorageBufferBindingSize: device.limits.maxStorageBufferBindingSize, maxBufferSize: device.limits.maxBufferSize, maxTextureDimension2D: device.limits.maxTextureDimension2D };
    device.addEventListener('uncapturederror', event => this.fail(event.error.message));
    device.lost.then(info => {
      if (this.destroyed) return;
      this.stats.deviceLost = true; this.fail(`GPU device lost: ${info.message || info.reason}. Reload to reconstruct GPU resources from the saved world.`);
    });
  }

  fail(message) { this.stats.lastError = String(message); if (typeof this.onError === 'function') this.onError(String(message)); }

  get canSubmit() { return !this.stats.deviceLost && !this.groundRetryBlocked && this.inFlight < 2; }

  async initialise() {
    this.context = this.canvas.getContext('webgpu');
    if (!this.context) throw new Error('The canvas could not create a WebGPU context.');
    this.format = navigator.gpu.getPreferredCanvasFormat();
    this.context.configure({ device: this.device, format: this.format, alphaMode: 'opaque' });
    const [traceCode, blitCode, boxCode, fieldCode, groundCode, contactCode, sceneShadowCode] = await Promise.all(['trace.wgsl', 'blit.wgsl','boxes.wgsl','plant-field.wgsl','ground.wgsl','contact-light.wgsl','scene-shadow.wgsl'].map(async name => {
      const response = await fetch(new URL(name, import.meta.url));
      if (!response.ok) throw new Error(`Shader ${name} could not be loaded (${response.status}).`);
      return response.text();
    }));
    const traceModule = await this.compile('Clipmap trace', traceCode);
    const blitModule = await this.compile('Display', blitCode);
    const debrisModule = await this.compile('Analytic debris', DEBRIS_SHADER);
    const boxModule=await this.compile('Canonical plant boxes',boxCode);
    const fieldModule=await this.compile('Exact distant plant templates',fieldCode);
    const groundModule=await this.compile('Exact canonical ground',groundCode);
    const contactModule=await this.compile('Current surface contact lighting',contactCode);
    const sceneShadowModule=await this.compile('Canonical farm directional shadows',sceneShadowCode);
    this.device.pushErrorScope('validation');
    this.sceneShadowPipeline=await this.device.createRenderPipelineAsync({label:'HYPERBRICK canonical directional shadow',layout:'auto',vertex:{module:sceneShadowModule,entryPoint:'vertex'},primitive:{topology:'triangle-list',cullMode:'none'},depthStencil:{format:'depth24plus',depthWriteEnabled:true,depthCompare:'less'}});
    this.contactPipeline=await this.device.createComputePipelineAsync({label:'HYPERBRICK bounded surface contact lighting',layout:'auto',compute:{module:contactModule,entryPoint:'main'}});
    this.tracePipeline = await this.device.createComputePipelineAsync({ label: 'HYPERBRICK hierarchical DDA', layout: 'auto', compute: { module: traceModule, entryPoint: 'main' } });
    this.probePipeline = await this.device.createComputePipelineAsync({ label: 'HYPERBRICK GPU ray fixture', layout: 'auto', compute: { module: traceModule, entryPoint: 'probe' } });
    this.groundPipeline=await this.device.createComputePipelineAsync({label:'HYPERBRICK exact ground hierarchy',layout:'auto',compute:{module:groundModule,entryPoint:'main'}});
    this.groundProbePipeline=await this.device.createComputePipelineAsync({label:'HYPERBRICK exact ground ray fixture',layout:'auto',compute:{module:groundModule,entryPoint:'probe'}});
    this.blitPipeline = await this.device.createRenderPipelineAsync({ label: 'HYPERBRICK display', layout: 'auto', vertex: { module: blitModule, entryPoint: 'vertex' }, fragment: { module: blitModule, entryPoint: 'fragment', targets: [{ format: this.format }] }, primitive: { topology: 'triangle-list' } });
    const debrisLayout = this.device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform', minBindingSize: PARAM_BYTES } },
      { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } }
    ] });
    this.debrisPipeline = await this.device.createRenderPipelineAsync({ label: 'HYPERBRICK analytic debris', layout: this.device.createPipelineLayout({ bindGroupLayouts: [debrisLayout] }), vertex: { module: debrisModule, entryPoint: 'vertex' }, fragment: { module: debrisModule, entryPoint: 'fragment', targets: [{ format: 'rgba8unorm' },{format:'rgba8unorm'}] }, primitive: { topology: 'triangle-list', cullMode: 'none' }, depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' } });
    this.boxPipeline=await this.device.createRenderPipelineAsync({label:'HYPERBRICK exact plant geometry',layout:this.device.createPipelineLayout({bindGroupLayouts:[debrisLayout]}),vertex:{module:boxModule,entryPoint:'vertex'},fragment:{module:boxModule,entryPoint:'fragment',targets:[{format:'rgba8unorm'},{format:'rgba8unorm'}]},primitive:{topology:'triangle-list',cullMode:'none'},depthStencil:{format:'depth24plus',depthWriteEnabled:true,depthCompare:'less'}});
    const fieldLayout=this.device.createBindGroupLayout({entries:[
      {binding:0,visibility:GPUShaderStage.VERTEX|GPUShaderStage.FRAGMENT,buffer:{type:'uniform',minBindingSize:PARAM_BYTES}},
      {binding:1,visibility:GPUShaderStage.VERTEX,buffer:{type:'read-only-storage'}},
      {binding:2,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:'unfilterable-float',viewDimension:'2d'}},
      {binding:3,visibility:GPUShaderStage.VERTEX,buffer:{type:'read-only-storage'}},
      {binding:4,visibility:GPUShaderStage.FRAGMENT,buffer:{type:'read-only-storage'}}
    ]});
    this.fieldPipeline=await this.device.createRenderPipelineAsync({label:'HYPERBRICK exact template impostors',layout:this.device.createPipelineLayout({bindGroupLayouts:[fieldLayout]}),vertex:{module:fieldModule,entryPoint:'vertex'},fragment:{module:fieldModule,entryPoint:'fragment',targets:[{format:'rgba8unorm'},{format:'rgba8unorm'}]},primitive:{topology:'triangle-list',cullMode:'none'},depthStencil:{format:'depth24plus',depthWriteEnabled:true,depthCompare:'less'}});
    const validation = await this.device.popErrorScope();
    if (validation) throw new Error(validation.message);
    this.uniform = this.device.createBuffer({ label: 'HYPERBRICK camera / clipmaps', size: PARAM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.headerBuffer = this.storage('Empty brick directory', new Uint32Array(4));
    this.payloadBuffer = this.storage('Empty brick payload', new Uint32Array(1));
    this.debrisBuffer = this.storage('Empty debris', new Float32Array(16));
    this.plantBuffer=this.storage('Empty plants',new Float32Array(8));this.propsBuffer=this.storage('Empty props',new Float32Array(8));
    this.templateBuffer=this.storage('Legacy plant templates',new Uint32Array(1));this.fieldBuffer=this.storage('Empty plant field',new Uint32Array(1));this.nearMaskBuffer=this.storage('Empty near mask',new Uint32Array(1));this.fieldExceptionBuffer=this.storage('Empty edited plant exceptions',new Float32Array(8));
    this.structureBuffer=this.storage('Empty protected structures',new Float32Array(8));
    this.sceneShadowTexture=this.device.createTexture({label:'Canonical farm directional shadow',size:[2048,2048],format:'depth24plus',usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING});this.shadowSampler=this.device.createSampler({compare:'less-equal',minFilter:'nearest',magFilter:'nearest'});this.stats.shadowMapBytes=2048*2048*4;this.stats.shadowMap={resolution:2048,lightSpaceExtentMetres:64,edgeFadeStartMetres:27.52,scope:'Canonical static scene and tractor geometry; vegetation receives shadows, screen contact covers small visible occluders.'};
    if (this.hasTimestamps) {
      this.querySet = this.device.createQuerySet({ type: 'timestamp', count: 10 });
      this.queryResolve = this.device.createBuffer({ size: 80, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
      this.queryRead = this.device.createBuffer({ size: 80, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    }
    this.resize(Math.max(64, this.canvas.width || 960), Math.max(64, this.canvas.height || 540));
  }

  async compile(label, code) {
    const module = this.device.createShaderModule({ label, code });
    const info = await module.getCompilationInfo();
    const errors = info.messages.filter(m => m.type === 'error');
    if (errors.length) throw new Error(`${label}: ${errors.map(m => `${m.lineNum}:${m.linePos} ${m.message}`).join('\n')}`);
    return module;
  }

  storage(label, data) {
    const size = ceil4(data.byteLength);
    if (size > this.device.limits.maxStorageBufferBindingSize || size > this.device.limits.maxBufferSize) throw new Error(`${label} exceeds this adapter's legal single-binding capacity (${size} bytes). Reduce the resident profile.`);
    const buffer = this.device.createBuffer({ label, size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    if (data.byteLength) this.device.queue.writeBuffer(buffer, 0, data.buffer, data.byteOffset, data.byteLength);
    return buffer;
  }

  updateStorage(name,data,ranges,label){
    const required=ceil4(data.byteLength),capacity=this[name+'Capacity']||0;let uploaded=0;
    if(required>capacity){
      const size=Math.max(required,Math.min(2**Math.ceil(Math.log2(required)),this.device.limits.maxStorageBufferBindingSize,this.device.limits.maxBufferSize));
      if(size>this.device.limits.maxStorageBufferBindingSize||size>this.device.limits.maxBufferSize)throw Error(label+' exceeds queried adapter limits.');
      const previous=this[name],next=this.device.createBuffer({label,size,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST});
      try{if(data.byteLength)this.device.queue.writeBuffer(next,0,data.buffer,data.byteOffset,data.byteLength);}catch(error){next.destroy();throw error;}this[name]=next;this[name+'Capacity']=size;uploaded=data.byteLength;
      this.device.queue.onSubmittedWorkDone().then(()=>previous?.destroy()).catch(()=>previous?.destroy());
    }else for(const[start,length]of mergeRanges(ranges)){if(length){this.device.queue.writeBuffer(this[name],start*4,data.buffer,data.byteOffset+start*4,length*4);uploaded+=length*4;}}
    return uploaded;
  }
  uploadWorld(snapshot){
    if(!acceptWorldUpload(this,snapshot))return 0;
    const started=performance.now();
    const packed=this.atlas.build(snapshot);
    let uploaded=this.updateStorage('headerBuffer',packed.headers,packed.headerRanges,'Stable brick directory');
    uploaded+=this.updateStorage('payloadBuffer',packed.payload,packed.payloadRanges,'Stable brick payload slots');
    this.levels=packed.metadata;this.worldSide=snapshot.worldSideCells||snapshot.stats?.side||4096;this.foundationDepth=snapshot.foundationDepth??640;this.scene=snapshot.stats?.scene??0;this.worldRevision=snapshot.revision;
    const worldKey=[snapshot.stats?.seed,this.worldSide,this.scene,snapshot.stats?.generatorVersion,snapshot.cacheEpoch??0].join('/');
    if(worldKey!==this.plantWorldKey){this.plantWorldKey=worldKey;this.plantAtlas=new PlantAtlas();this.plantBounds=null;this.nearMask=null;if(this.fieldAtlas?.epoch!==(snapshot.cacheEpoch??0)){this.fieldAtlas=new PlantFieldAtlas();this.fieldReady=false;this.fieldExceptionCount=0;this.stats.fieldDescriptorBytes=0;this.stats.fieldExceptionBytes=0;this.stats.nearMaskBytes=0;}}
    if(snapshot.plantField)uploaded+=this.uploadPlantField(snapshot.plantField,{full:true});for(const patch of snapshot.plantFieldPatches||[])uploaded+=this.uploadPlantField(patch);
    if(!snapshot.protectedProfile){this.structureCount=0;this.structureAtlas=new ExactBoxAtlas();this.stats.structureBytes=0;this.stats.structureBoxes=0;}
    if(snapshot.structureBoxes)uploaded+=this.uploadStructures(snapshot.structureBoxes,{full:true});for(const patch of snapshot.structurePatches||[])uploaded+=this.uploadStructures(patch);
    if(snapshot.plants)uploaded+=this.uploadPlants({records:snapshot.plants,bounds:snapshot.plantBounds,revision:snapshot.revision,nearTiles:snapshot.nearTiles},{full:true});
    if(snapshot.plantTiles)uploaded+=this.uploadPlantTiles(snapshot.plantTiles);
    this.stats.exactGroundProfile=!!snapshot.groundProfile;this.pendingGroundWorld=snapshot.groundProfile?{cacheEpoch:snapshot.cacheEpoch??0,revision:snapshot.revision,worldStats:{terrainBytes:packed.headers.byteLength+packed.payload.byteLength,plantLod:snapshot.plantLod,protectedStructureProfile:!!snapshot.protectedProfile,expandedSceneProfile:!!snapshot.sceneProfile,workerTransport:snapshot.transport,levelCount:this.levels.length,lodPolicy:snapshot.lodPolicy}}:null;
    if(snapshot.groundField)uploaded+=this.uploadGround(snapshot.groundField,{full:true});for(const patch of snapshot.groundPatches||[])uploaded+=this.uploadGround(patch);if(this.groundUploadNeedsFull&&snapshot.groundProfile)uploaded+=this.uploadGround(null);if(!snapshot.groundProfile){this.groundRetryBlocked=false;this.groundUploadNeedsFull=false;}this.stats.exactGroundProfile=!!snapshot.groundProfile;this.stats.expandedSceneProfile=!!snapshot.sceneProfile;
    this.stats.terrainBytes=packed.headers.byteLength+packed.payload.byteLength;this.stats.plantLod=snapshot.plantLod;this.stats.protectedStructureProfile=!!snapshot.protectedProfile;this.stats.workerTransport=snapshot.transport;
    this.stats.geometryBytes=packed.headers.byteLength+packed.payload.byteLength+(this.stats.plantBytes||0)+(this.stats.fieldDescriptorBytes||0)+(this.stats.fieldExceptionBytes||0)+(this.stats.structureBytes||0)+(this.nearMask?.byteLength||0);this.stats.bufferBytes=this.stats.geometryBytes+PARAM_BYTES+(this.stats.debrisBytes||64)+(this.stats.propBytes||0);this.stats.uploadedBytes+=uploaded;
    this.stats.lastWorldUploadBytes=uploaded;this.stats.lastChangedBricks=packed.changedBricks;this.stats.lastReusedBricks=packed.reusedBricks;this.stats.cacheBuiltBricks=snapshot.cacheBuiltBricks;this.stats.cacheReusedBricks=snapshot.cacheReusedBricks;
    this.stats.levelCount=this.levels.length;this.stats.heightBoundBytes=packed.heightWords*4;this.stats.worldRevision=snapshot.revision;this.stats.lodPolicy=snapshot.lodPolicy;acknowledgeWorldComponents(this,snapshot);this.pendingGroundWorld=null;refreshMemory(this,'WebGPU');this.rebind();recordCpuPhase(this,'worldUpload',started,{uploadedBytes:uploaded});return uploaded;
  }
  uploadPlants(patch,{full=true}={}){
    let uploaded=patch.field?this.uploadPlantField(patch.field):0;if(patch.structures)uploaded+=this.uploadStructures(patch.structures);
    const update=this.plantAtlas.update(patch.records,patch.bounds,patch.revision,{full});if(update.ignored){if(patch.ground)uploaded+=this.uploadGround(patch.ground);return uploaded;}
    uploaded+=this.updateStorage('plantBuffer',update.data,update.ranges,'Exact canonical plant boxes');this.plantCount=update.count;
    if(patch.nearTiles){uploaded+=this.updateStorage('nearMaskBuffer',patch.nearTiles,diffRanges(this.nearMask||new Uint32Array(0),patch.nearTiles),'Resident exact-plant tile mask');this.nearMask=patch.nearTiles.slice();this.stats.nearMaskBytes=patch.nearTiles.byteLength;}
    if(full)this.plantBounds=patch.bounds;this.stats.plantBoxes=update.visibleBoxes;this.stats.plantBytes=update.data.byteLength;this.stats.visiblePlantRevision=patch.revision;this.rebindDebris();if(patch.ground)uploaded+=this.uploadGround(patch.ground);this.stats.lastPlantUploadBytes=uploaded;refreshMemory(this,'WebGPU');return uploaded;
  }
  uploadPlantField(patch,{full=false}={}){
    this.fieldAtlas??=new PlantFieldAtlas();const update=this.fieldAtlas.update(patch,{full});if(update.ignored)return 0;
    let uploaded=this.updateStorage('fieldBuffer',update.data,update.ranges,'Canonical plant template descriptors');
    if(update.templatesChanged)uploaded+=this.updateStorage('templateBuffer',update.templates,[[0,update.templates.length]],'Canonical botanical template catalog');this.stats.plantTemplateBytes=update.templates.byteLength;
    uploaded+=this.updateStorage('fieldExceptionBuffer',update.exceptions.data,update.exceptions.ranges,'Exact edited plant exceptions');
    this.fieldExceptionCount=update.exceptions.count;this.fieldReady=update.ready;
    this.stats.fieldDescriptorBytes=update.data.byteLength;this.stats.fieldExceptionBytes=update.exceptions.data.byteLength;this.stats.fieldExceptionBoxes=update.exceptions.visibleBoxes;this.stats.fieldRevision=update.revision;this.stats.lastFieldUploadBytes=uploaded;
    refreshMemory(this,'WebGPU');this.rebindDebris();return uploaded;
  }
  uploadPlantTiles(batch){const update=this.plantAtlas.updateTiles(batch);if(update.ignored)return 0;let uploaded=this.updateStorage('plantBuffer',update.data,update.ranges,'Exact changed plant tiles');this.plantCount=update.count;if(batch.nearTiles){uploaded+=this.updateStorage('nearMaskBuffer',batch.nearTiles,diffRanges(this.nearMask||new Uint32Array(0),batch.nearTiles),'Resident exact-plant tile mask');this.nearMask=batch.nearTiles.slice();this.stats.nearMaskBytes=batch.nearTiles.byteLength;}this.plantBounds=batch.bounds;this.stats.plantBoxes=update.visibleBoxes;this.stats.plantBytes=update.data.byteLength;this.stats.visiblePlantRevision=batch.revision;this.stats.lastPlantUploadBytes=uploaded;this.stats.lastPlantVisitedEntries=update.visitedEntries;refreshMemory(this,'WebGPU');this.rebindDebris();return uploaded;}
  uploadStructures(patch,{full=false}={}){this.structureAtlas??=new ExactBoxAtlas();const update=this.structureAtlas.update(patch,{full});if(update.ignored)return 0;const bytes=this.updateStorage('structureBuffer',update.data,update.ranges,'Exact protected structure bricks');this.structureCount=update.count;this.stats.structureBytes=update.data.byteLength;this.stats.structureBoxes=update.visibleBoxes;this.stats.structureRevision=update.revision;this.stats.lastStructureUploadBytes=bytes;refreshMemory(this,'WebGPU');this.rebindDebris();return bytes;}
  uploadGround(patch,{full=false}={}){
    this.groundAtlas??=new GroundAtlas({maxBufferBytes:Math.min(this.device.limits.maxStorageBufferBindingSize,this.device.limits.maxBufferSize)});
    let update=patch?this.groundAtlas.update(patch,{full}):this.groundAtlas.current();if(update.ignored&&!this.groundUploadNeedsFull)return 0;if(this.groundUploadNeedsFull)update=this.groundAtlas.current();this.groundReady=update.ready;if(!update.ready)return 0;
    try{
    let uploaded=0;const write=(name,data,ranges,label)=>uploaded+=this.updateStorage(name,data,ranges,label);
    write('groundFieldBuffer',update.field,update.full?[[0,update.field.length]]:[],'Exact Rust ground descriptors');
    write('groundBoundsBuffer',update.bounds,update.boundsRanges,'Conservative ground height hierarchy');
    write('groundDirectoryBuffer',update.table,update.tableRanges,'Exact ground override directory');
    write('groundPayloadABuffer',update.payloadA,update.payloadARanges,'Exact ground override payload A');
    write('groundPayloadBBuffer',update.payloadB,update.payloadBRanges,'Exact ground override payload B');
    if(!this.groundInfoBuffer)this.groundInfoBuffer=this.device.createBuffer({label:'Ground field and hierarchy layout',size:GROUND_INFO_WORDS*4,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});
    if(update.full||!this.groundInfoCopy||update.info.some((v,i)=>v!==this.groundInfoCopy[i])){this.device.queue.writeBuffer(this.groundInfoBuffer,0,update.info);this.groundInfoCopy=update.info.slice();uploaded+=update.info.byteLength;}
    Object.assign(this.stats,{groundFieldBytes:update.field.byteLength,groundBoundsBytes:update.bounds.byteLength,groundDirectoryBytes:update.table.byteLength,groundPayloadBytes:update.payloadA.byteLength+update.payloadB.byteLength,groundInfoBytes:update.info.byteLength,groundRevision:update.revision,groundOverrideBricks:update.residentBricks,lastGroundUploadBytes:uploaded,lastGroundChangedBricks:update.changedBricks});
    this.groundReady=true;this.groundUploadNeedsFull=false;this.groundRetryBlocked=false;this.rebindGround();refreshMemory(this,'WebGPU');return uploaded;
    }catch(error){this.groundReady=false;this.groundUploadNeedsFull=true;throw error;}
  }
  rebindGround(){
    if(!this.groundReady||!this.output||!this.groundPipeline)return;
    const names=['groundFieldBuffer','groundBoundsBuffer','groundDirectoryBuffer','groundPayloadABuffer','groundPayloadBBuffer'];
    this.groundGroup=this.cachedBindGroup('groundGroup',[this.groundPipeline,this.uniform,...names.map(n=>this[n]),this.output,this.distanceTexture,this.groundInfoBuffer],()=>({layout:this.groundPipeline.getBindGroupLayout(0),entries:[
      {binding:0,resource:{buffer:this.uniform}},...names.map((name,i)=>({binding:i+1,resource:{buffer:this[name]}})),{binding:6,resource:this.output.createView()},{binding:7,resource:this.distanceTexture.createView()},{binding:8,resource:{buffer:this.groundInfoBuffer}}
    ]}));
  }
  patchPlants(patch){const started=performance.now(),n=this.uploadPlants(patch,{full:false});this.stats.uploadedBytes+=n;recordCpuPhase(this,'plantPatch',started,{uploadedBytes:n});return n;}
  uploadProps(objects){
    const started=performance.now(),records=new Float32Array(objects.length*8);objects.forEach((o,i)=>records.set([...o.position,...o.size.map(v=>v*.5),o.material||9,o.id??0],i*8));
    this.propsUploadCache??=new RecordUploadCache(8);const update=this.propsUploadCache.update(records);let uploaded;
    try{uploaded=this.updateStorage('propsBuffer',update.data,update.ranges,'Presentation props');}catch(error){this.propsUploadCache.invalidate();throw error;}
    if(uploaded>0)this.propGeneration=(this.propGeneration||0)+1;this.propCount=objects.length;this.stats.propBytes=records.byteLength;this.stats.uploadedBytes+=uploaded;this.stats.lastPropUploadBytes=uploaded;refreshMemory(this,'WebGPU');this.rebindDebris();recordCpuPhase(this,'propsUpload',started,{uploadedBytes:uploaded});return uploaded;
  }
  uploadDebris(records){
    if(!(records instanceof Float32Array)||records.length%16||records.length>65536*16)throw Error('Material parcels require at most 65,536 sixteen-float records.');
    const started=performance.now();this.debrisUploadCache??=new RecordUploadCache(16);const update=this.debrisUploadCache.update(records);let uploaded;
    try{uploaded=this.updateStorage('debrisBuffer',update.data,update.ranges,'Analytic material parcels');}catch(error){this.debrisUploadCache.invalidate();throw error;}
    this.debrisCount=records.length/16;this.debrisVertices=36;for(let i=15;i<records.length;i+=16)if(records[i]<0){this.debrisVertices=180;break;}this.stats.debrisVerticesPerInstance=this.debrisVertices;this.stats.debrisCount=this.debrisCount;this.stats.debrisBytes=records.byteLength;this.stats.uploadedBytes+=uploaded;this.stats.lastDebrisUploadBytes=uploaded;refreshMemory(this,'WebGPU');this.rebindDebris();recordCpuPhase(this,'debrisUpload',started,{uploadedBytes:uploaded,comparedBytes:update.comparedBytes});return uploaded;
  }

  resize(width, height) {
    width = Math.max(1, Math.round(width)); height = Math.max(1, Math.round(height));
    const limit = this.device.limits.maxTextureDimension2D;
    if (width > limit || height > limit) throw new Error(`Requested image ${width}×${height} exceeds texture limit ${limit}.`);
    if (this.width === width && this.height === height) return;
    const previous = [this.output, this.contactOutput, this.objectDistance, this.distanceTexture, this.rasterDepth];
    this.output = this.device.createTexture({ label: 'Native render output', size: [width, height], format: 'rgba8unorm', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.RENDER_ATTACHMENT });
    this.contactOutput=this.device.createTexture({label:'Current surface contact lighting',size:[width,height],format:'rgba8unorm',usage:GPUTextureUsage.STORAGE_BINDING|GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_SRC});
    this.distanceTexture = this.device.createTexture({ label: 'Voxel hit distance', size: [width, height], format: 'r32float', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING });
    this.objectDistance=this.device.createTexture({label:'Current geometry packed linear distance',size:[width,height],format:'rgba8unorm',usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING});
    this.rasterDepth = this.device.createTexture({ label: 'Debris depth', size: [width, height], format: 'depth24plus', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    this.width = width; this.height = height; this.canvas.width = width; this.canvas.height = height;
    this.stats.width = width; this.stats.height = height; this.stats.renderBytes = width * height * 20+this.stats.shadowMapBytes;
    this.rebind();
    this.device.queue.onSubmittedWorkDone().then(() => previous.forEach(x => x?.destroy())).catch(() => previous.forEach(x => x?.destroy()));
  }

  rebind() {
    if (!this.output || !this.uniform) return;
    this.traceGroup = this.cachedBindGroup('traceGroup',[this.tracePipeline,this.uniform,this.headerBuffer,this.payloadBuffer,this.output,this.distanceTexture],()=>({ layout: this.tracePipeline.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: this.uniform } }, { binding: 1, resource: { buffer: this.headerBuffer } },
      { binding: 2, resource: { buffer: this.payloadBuffer } }, { binding: 3, resource: this.output.createView() },
      { binding: 4, resource: this.distanceTexture.createView() }
    ] }));
    this.blitGroup = this.cachedBindGroup('blitGroup',[this.blitPipeline,this.contactOutput],()=>({ layout: this.blitPipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: this.contactOutput.createView() }] }));
    this.contactGroup=this.cachedBindGroup('contactGroup',[this.contactPipeline,this.uniform,this.output,this.distanceTexture,this.objectDistance,this.contactOutput,this.sceneShadowTexture,this.shadowSampler],()=>({layout:this.contactPipeline.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:this.uniform}},{binding:1,resource:this.output.createView()},{binding:2,resource:this.distanceTexture.createView()},{binding:3,resource:this.objectDistance.createView()},{binding:4,resource:this.contactOutput.createView()},{binding:5,resource:this.sceneShadowTexture.createView()},{binding:6,resource:this.shadowSampler}]}));
    this.rebindDebris();this.rebindGround();
  }

  cachedBindGroup(name,resources,descriptor){this.bindGroupResources??=new Map();const previous=this.bindGroupResources.get(name);if(previous&&previous.length===resources.length&&resources.every((v,i)=>v===previous[i]))return this[name];const group=this.device.createBindGroup(descriptor());this.bindGroupResources.set(name,resources);this.stats.bindGroupsCreated=(this.stats.bindGroupsCreated||0)+1;return group;}

  rebindDebris(){
    if(!this.distanceTexture||!this.uniform||!this.debrisBuffer)return;
    const group=(name,pipeline,buffer)=>this.cachedBindGroup(name,[pipeline,this.uniform,buffer,this.distanceTexture],()=>({layout:pipeline.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:this.uniform}},{binding:1,resource:{buffer}},{binding:2,resource:this.distanceTexture.createView()}]}));
    this.debrisGroup=group('debrisGroup',this.debrisPipeline,this.debrisBuffer);
    if(this.plantBuffer)this.plantGroup=group('plantGroup',this.boxPipeline,this.plantBuffer);if(this.propsBuffer)this.propsGroup=group('propsGroup',this.boxPipeline,this.propsBuffer);
    if(this.fieldExceptionBuffer)this.fieldExceptionGroup=group('fieldExceptionGroup',this.boxPipeline,this.fieldExceptionBuffer);
    if(this.structureBuffer)this.structureGroup=group('structureGroup',this.boxPipeline,this.structureBuffer);
    for(const name of ['structure','props']){const buffer=this[name+'Buffer'];if(buffer)this[name+'ShadowGroup']=this.cachedBindGroup(name+'ShadowGroup',[this.sceneShadowPipeline,this.uniform,buffer],()=>({layout:this.sceneShadowPipeline.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:this.uniform}},{binding:1,resource:{buffer}}]}));}
    if(this.fieldBuffer&&this.nearMaskBuffer)this.fieldGroup=this.cachedBindGroup('fieldGroup',[this.fieldPipeline,this.uniform,this.fieldBuffer,this.distanceTexture,this.nearMaskBuffer,this.templateBuffer],()=>({layout:this.fieldPipeline.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:this.uniform}},{binding:1,resource:{buffer:this.fieldBuffer}},{binding:2,resource:this.distanceTexture.createView()},{binding:3,resource:{buffer:this.nearMaskBuffer}},{binding:4,resource:{buffer:this.templateBuffer}}]}));
  }

  retryGroundBeforeRender(){
    if(!this.stats.exactGroundProfile||!this.groundUploadNeedsFull)return;
    if(this.groundRetryBlocked)throw Error('Exact-ground restoration failed; reload graphics from the retained canonical world.');
    const started=performance.now();try{const bytes=this.uploadGround(null);this.stats.uploadedBytes+=bytes;this.stats.groundRecoveryCount=(this.stats.groundRecoveryCount||0)+1;this.stats.lastGroundRecoveryBytes=bytes;this.stats.groundRecoveredRevision=this.groundAtlas.revision;if(this.pendingGroundWorld){Object.assign(this.stats,this.pendingGroundWorld.worldStats,{worldRevision:this.pendingGroundWorld.revision});acknowledgeWorldComponents(this,this.pendingGroundWorld);this.pendingGroundWorld=null;this.rebind();}recordCpuPhase(this,'groundRecovery',started,{uploadedBytes:bytes});}
    catch(error){this.groundRetryBlocked=true;this.fail(error.message);throw error;}
  }


  render({ camera, time = 0, sun = [0.5, 0.7, -0.4], quality = {}, selection = null, mode = 'hierarchical', exposure = 1 } = {}) {
    if (this.destroyed || this.stats.deviceLost || !camera) return;
    this.retryGroundBeforeRender();
    const started=performance.now();
    const f = this.f32, n = this.u32,hasGeometry=!!(this.debrisCount||this.plantCount||this.propCount||this.fieldReady||this.fieldExceptionCount||this.structureCount);
    f.fill(0); f.set(camera.position, 0); f[3] = camera.jitterPx?.[1] || 0; f.set(normalise(camera.forward, [0, 0, 1]), 4);
    let fov = camera.fov || 60; if (fov > Math.PI) fov *= Math.PI / 180;
    f[7] = Math.tan(fov * .5); f.set(normalise(camera.right, [1, 0, 0]), 8); f[11] = this.width / this.height;
    f.set(normalise(camera.up, [0, 1, 0]), 12); f[15] = time;
    f.set(normalise(sun), 16); f[19] = quality.sunStrength ?? 1.4;
    f[20] = this.worldSide || 4096; f[21] = this.foundationDepth ?? 640; f[22] = (quality.distance || 180) / CELL_METRES; f[23] = this.scene || 0;
    n[24] = this.width; n[25] = this.height; n[26] = this.levels.length;
    n[27] = (quality.shadows !== false ? 1 : 0) | (quality.ao !== false ? 2 : 0) | (mode !== 'dda' ? 4 : 0) | (quality.grid ? 8 : 0) | (quality.heightBounds !== false ? 16 : 0) | (quality.wind !== false ? 32 : 0) | (hasGeometry ? 64 : 0) | (quality.shadows !== false&&(this.structureCount||this.propCount)?128:0);
    if (selection?.position && selection.radius > 0) { f.set(selection.position, 28); f[31] = selection.radius; }
    f[32] = exposure; f[33] = camera.jitterPx?.[0] || 0; f[34] = Math.max(32, Math.min(2048, quality.maxSteps || 512)); f[35] = Math.max(16, Math.min(1024, quality.shadowSteps || 128));
    for (let i = 0; i < this.levels.length; i++) {
      const l = this.levels[i], o = 36 + i * 12;
      f.set(l.origin, o); f[o + 3] = l.step; n.set(l.dims, o + 4); n[o + 8] = l.headerOffset; n[o + 9] = l.payloadOffset; n[o + 10] = l.heightOffset;
    }
    if(this.plantBounds){f[43]=this.plantBounds[0];f[47]=this.plantBounds[1];f[55]=this.plantBounds[2];f[59]=this.plantBounds[3];n[67]=1;}
    this.device.queue.writeBuffer(this.uniform, 0, this.params);
    const preparedAt=performance.now();
    const encoder = this.device.createCommandEncoder({ label: 'HYPERBRICK frame' });
    const measure = this.hasTimestamps && !this.queryPending && this.frame % 30 === 0;
    const shadowKey=[this.cacheEpoch,this.stats.structureRevision,this.structureCount,this.propGeneration,this.propCount,...f.subarray(16,19)].join('/');
    const shadowActive=(n[27]&128)!==0,shadowUpdated=shadowActive&&shadowKey!==this.shadowKey;
    if(shadowUpdated){const shadowDescriptor={label:'Canonical farm directional shadow',colorAttachments:[],depthStencilAttachment:{view:this.sceneShadowTexture.createView(),depthClearValue:1,depthLoadOp:'clear',depthStoreOp:'store'}};if(measure)shadowDescriptor.timestampWrites={querySet:this.querySet,beginningOfPassWriteIndex:8,endOfPassWriteIndex:9};const pass=encoder.beginRenderPass(shadowDescriptor);pass.setPipeline(this.sceneShadowPipeline);for(const name of ['structure','props']){const count=name==='props'?this.propCount:this.structureCount;if(count){pass.setBindGroup(0,this[name+'ShadowGroup']);pass.draw(36,count);}}pass.end();}this.stats.shadowMapUpdated=shadowUpdated;this.stats.shadowMapActive=shadowActive;this.stats.shadowSubmittedTriangles=shadowUpdated?(this.structureCount+this.propCount)*12:0;
    const descriptor = { label: 'Canonical clipmap trace' };
    if (measure) descriptor.timestampWrites = { querySet: this.querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 };
    if(this.stats.exactGroundProfile&&!this.groundReady)throw Error('The exact-ground baseline is not ready.');
    const trace = encoder.beginComputePass(descriptor); trace.setPipeline(this.stats.exactGroundProfile?this.groundPipeline:this.tracePipeline); trace.setBindGroup(0, this.stats.exactGroundProfile?this.groundGroup:this.traceGroup); trace.dispatchWorkgroups(Math.ceil(this.width / 8), Math.ceil(this.height / 8)); trace.end();
    const traceEncodedAt=performance.now();
    if (hasGeometry) {
      const geometryDescriptor={ label: 'Exact plants, structures, props and analytic material', colorAttachments: [{ view: this.output.createView(), loadOp: 'load', storeOp: 'store' },{view:this.objectDistance.createView(),loadOp:'clear',storeOp:'store',clearValue:{r:0,g:0,b:0,a:0}}], depthStencilAttachment: { view: this.rasterDepth.createView(), depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' } };
      if(measure)geometryDescriptor.timestampWrites={querySet:this.querySet,beginningOfPassWriteIndex:2,endOfPassWriteIndex:3};
      const particles = encoder.beginRenderPass(geometryDescriptor);
      if(this.plantCount){particles.setPipeline(this.boxPipeline);particles.setBindGroup(0,this.plantGroup);particles.draw(36,this.plantCount);}
      if(this.fieldReady){const tiles=visibleFieldTiles(camera,this.worldSide,{aspect:this.width/this.height,distance:quality.distance||180});particles.setPipeline(this.fieldPipeline);particles.setBindGroup(0,this.fieldGroup);for(const tile of tiles)particles.draw(6,16384,0,tile*16384);this.stats.fieldSubmittedTiles=tiles.length;this.stats.fieldSubmittedCandidates=tiles.length*16384;}
      if(this.fieldExceptionCount){particles.setPipeline(this.boxPipeline);particles.setBindGroup(0,this.fieldExceptionGroup);particles.draw(36,this.fieldExceptionCount);}
      if(this.structureCount){particles.setPipeline(this.boxPipeline);particles.setBindGroup(0,this.structureGroup);particles.draw(36,this.structureCount);}
      if(this.propCount){particles.setPipeline(this.boxPipeline);particles.setBindGroup(0,this.propsGroup);particles.draw(36,this.propCount);}
      if(this.debrisCount){particles.setPipeline(this.debrisPipeline);particles.setBindGroup(0,this.debrisGroup);particles.draw(this.debrisVertices||36,this.debrisCount);}particles.end();
    }
    const geometryEncodedAt=performance.now();
    const contactDescriptor={label:'Current surface contact lighting'};if(measure)contactDescriptor.timestampWrites={querySet:this.querySet,beginningOfPassWriteIndex:4,endOfPassWriteIndex:5};
    const contact=encoder.beginComputePass(contactDescriptor);contact.setPipeline(this.contactPipeline);contact.setBindGroup(0,this.contactGroup);contact.dispatchWorkgroups(Math.ceil(this.width/8),Math.ceil(this.height/8));contact.end();
    const contactEncodedAt=performance.now(),displayDescriptor={ label: 'Display native pixels', colorAttachments: [{ view: this.context.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0.05, g: 0.08, b: 0.08, a: 1 } }] };
    if(measure)displayDescriptor.timestampWrites={querySet:this.querySet,beginningOfPassWriteIndex:6,endOfPassWriteIndex:7};
    const display = encoder.beginRenderPass(displayDescriptor);
    display.setPipeline(this.blitPipeline); display.setBindGroup(0, this.blitGroup); display.draw(3); display.end();
    if (measure) { encoder.resolveQuerySet(this.querySet, 0, 10, this.queryResolve, 0); encoder.copyBufferToBuffer(this.queryResolve, 0, this.queryRead, 0, 80); }
    const displayEncodedAt=performance.now();
    this.device.queue.submit([encoder.finish()]);if(shadowUpdated){this.shadowKey=shadowKey;this.stats.shadowMapUpdates=(this.stats.shadowMapUpdates||0)+1;}else if(shadowActive)this.stats.shadowMapCacheHits=(this.stats.shadowMapCacheHits||0)+1; this.frame++; this.stats.frame = this.frame; this.stats.mode = mode;const submission=captureSubmission(this);
    const submittedAt=performance.now();this.stats.lastRenderCpu=Object.freeze({frame:this.frame,cacheEpoch:this.cacheEpoch??0,prepareMs:preparedAt-started,traceEncodeMs:traceEncodedAt-preparedAt,geometryEncodeMs:geometryEncodedAt-traceEncodedAt,contactEncodeMs:contactEncodedAt-geometryEncodedAt,displayEncodeMs:displayEncodedAt-contactEncodedAt,submitMs:submittedAt-displayEncodedAt,totalMs:submittedAt-started,scope:'Synchronous renderer JavaScript plus GPU API submission; excludes simulation, earlier geometry uploads, GPU execution and compositor.'});this.stats.drawWork=submittedDrawWork(this);recordCpuPhase(this,'renderEncode',started);
    this.inFlight++; this.stats.queuedFrames = this.inFlight;
    this.device.queue.onSubmittedWorkDone().then(() => {
      this.inFlight--; this.stats.queuedFrames = this.inFlight; this.stats.completedFrames++; this.completedWindowFrames++;this.lastCompletedSubmission=submission;this.stats.lastCompletedSubmission=submission;
      const now = performance.now(), elapsed = now - this.completedWindowStart;
      if (elapsed >= 750) { this.stats.completedFps = this.completedWindowFrames * 1000 / elapsed; this.completedWindowFrames = 0; this.completedWindowStart = now; }
    }).catch(() => { this.inFlight = Math.max(0, this.inFlight - 1); this.stats.queuedFrames = this.inFlight; });
    if (measure) this.readTimestamp(submission,mode,hasGeometry,shadowUpdated);
  }

  async readTimestamp(submission,mode,hasGeometry,shadowUpdated) {
    this.queryPending = true;
    let mapped=false;
    try {
      await this.queryRead.mapAsync(GPUMapMode.READ);
      mapped=true;
      const times = new BigUint64Array(this.queryRead.getMappedRange());
      recordGpuTiming(this,{frame:submission.frame,cacheEpoch:submission.cacheEpoch,mode,totalMs:Number(times[7]-times[shadowUpdated?8:0])/1e6,shadowMs:shadowUpdated?Number(times[9]-times[8])/1e6:0,shadowUpdated,traceMs:Number(times[1]-times[0])/1e6,geometryMs:hasGeometry?Number(times[3]-times[2])/1e6:0,contactMs:Number(times[5]-times[4])/1e6,displayMs:Number(times[7]-times[6])/1e6,source:'WebGPU timestamp-query'});
    } catch (error) { if (!this.destroyed) this.stats.timestampError = String(error.message); }
    finally { if(mapped)this.queryRead.unmap();this.queryPending = false; }
  }

  async readPixels() {
    if (!this.output || this.stats.deviceLost) throw new Error('No completed GPU output is available.');
    const width = this.width, height = this.height;
    const bytesPerRow = Math.ceil(width * 4 / 256) * 256;
    const buffer = this.device.createBuffer({ label: 'Bounded single-frame readback', size: bytesPerRow * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    try {
      const encoder = this.device.createCommandEncoder();
      encoder.copyTextureToBuffer({ texture: this.contactOutput }, { buffer, bytesPerRow, rowsPerImage: height }, [width, height]);
      this.device.queue.submit([encoder.finish()]); await buffer.mapAsync(GPUMapMode.READ);
      const source = new Uint8Array(buffer.getMappedRange()); const data = new Uint8Array(width * height * 4);
      for (let y = 0; y < height; y++) data.set(source.subarray(y * bytesPerRow, y * bytesPerRow + width * 4), y * width * 4);
      buffer.unmap(); return { width, height, data };
    } finally { buffer.destroy(); }
  }

  async waitForIdle() { await this.device.queue.onSubmittedWorkDone(); }

  async traceRays(rays, { mode = 'hierarchical', maxSteps = 2048 } = {}) {
    if (!rays.length) return [];
    if (rays.length > 65536) throw new Error('GPU ray fixture batch exceeds the bounded 65,536-ray capacity.');
    const input = new Float32Array(rays.length * 8);
    rays.forEach((ray, i) => {
      const direction = ray.dir || ray.direction;
      if (!ray.origin?.every(Number.isFinite) || !direction?.every(Number.isFinite) || Math.hypot(...direction) < 1e-8) throw new Error('Probe rays require finite origin and nonzero direction.');
      input.set(ray.origin, i * 8); input[i * 8 + 3] = ray.maxDistance || 180;
      input.set(normalise(direction), i * 8 + 4);
    });
    const params = this.params.slice(0), f = new Float32Array(params), n = new Uint32Array(params);
    f[20] = this.worldSide || 4096; f[21] = this.foundationDepth ?? 640; f[23] = this.scene || 0; n[26] = this.levels.length;
    n[27] = mode === 'dda' ? 0 : 20; f[34] = Math.max(32, Math.min(2048, maxSteps));
    for (let i = 0; i < this.levels.length; i++) {
      const l = this.levels[i], o = 36 + i * 12;
      f.set(l.origin, o); f[o + 3] = l.step; n.set(l.dims, o + 4); n[o + 8] = l.headerOffset; n[o + 9] = l.payloadOffset; n[o + 10] = l.heightOffset;
    }
    const uniform = this.device.createBuffer({ size: PARAM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.device.queue.writeBuffer(uniform, 0, params);
    const source = this.storage('Ray oracle inputs', input);
    const output = this.device.createBuffer({ size: rays.length * 48, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const read = this.device.createBuffer({ size: rays.length * 48, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    try {
      const exact=this.stats.exactGroundProfile,pipeline=exact?this.groundProbePipeline:this.probePipeline;
      const entries=exact?[
        {binding:0,resource:{buffer:uniform}},...['groundFieldBuffer','groundBoundsBuffer','groundDirectoryBuffer','groundPayloadABuffer','groundPayloadBBuffer'].map((name,i)=>({binding:i+1,resource:{buffer:this[name]}})),
        {binding:8,resource:{buffer:this.groundInfoBuffer}},{binding:9,resource:{buffer:source}},{binding:10,resource:{buffer:output}}
      ]:[{ binding: 0, resource: { buffer: uniform } }, { binding: 1, resource: { buffer: this.headerBuffer } },
        { binding: 2, resource: { buffer: this.payloadBuffer } }, { binding: 5, resource: { buffer: source } }, { binding: 6, resource: { buffer: output } }];
      const group = this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries });
      const encoder = this.device.createCommandEncoder(); const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline); pass.setBindGroup(0, group); pass.dispatchWorkgroups(Math.ceil(rays.length / 64)); pass.end();
      encoder.copyBufferToBuffer(output, 0, read, 0, rays.length * 48); this.device.queue.submit([encoder.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const data = read.getMappedRange(), words = new Uint32Array(data), floats = new Float32Array(data);
      const result = rays.map((_, i) => { const o = i * 12; return { material: words[o], iterations: words[o + 1], level: words[o + 2], exhausted: Boolean(words[o + 3]), position: Array.from(floats.subarray(o + 4, o + 7)), distance: floats[o + 7], normal: Array.from(floats.subarray(o + 8, o + 11)), cellSize: floats[o + 11] }; });
      read.unmap(); return result;
    } finally { uniform.destroy(); source.destroy(); output.destroy(); read.destroy(); }
  }

  destroy() {
    this.destroyed = true;
    for (const key of ['headerBuffer','payloadBuffer','debrisBuffer','plantBuffer','propsBuffer','fieldBuffer','templateBuffer','nearMaskBuffer','fieldExceptionBuffer','structureBuffer','uniform','output','contactOutput','objectDistance','sceneShadowTexture','distanceTexture','rasterDepth','querySet','queryResolve','queryRead','groundFieldBuffer','groundBoundsBuffer','groundDirectoryBuffer','groundPayloadABuffer','groundPayloadBBuffer','groundInfoBuffer']) this[key]?.destroy();
    try { this.context?.unconfigure(); } catch {}
    this.device?.destroy();
  }
}

const DEBRIS_SHADER = /* wgsl */ `
struct Level { origin_step:vec4<f32>, dims:vec4<u32>, offsets:vec4<u32> };
struct Params { origin:vec4<f32>, forward_fov:vec4<f32>, right_aspect:vec4<f32>, up_time:vec4<f32>, sun:vec4<f32>, world:vec4<f32>, frame:vec4<u32>, selection:vec4<f32>, options:vec4<f32>, levels:array<Level,6> };
struct Particle { position_birth:vec4<f32>, velocity_landing:vec4<f32>, landing_material:vec4<f32>, quantity_id_state_size:vec4<f32> };
@group(0) @binding(0) var<uniform> u:Params;
@group(0) @binding(1) var<storage,read> particles:array<Particle>;
@group(0) @binding(2) var depth_image:texture_2d<f32>;
struct Vertex { @builtin(position) clip:vec4<f32>, @location(0) world:vec3<f32>, @location(1) normal:vec3<f32>, @location(2) @interpolate(flat) material:u32 };
struct ParcelBox { center:vec3<f32>, half_size:vec3<f32> };
// Negative size encodes the integer cube-root bound. Five disjoint cuboids
// reconstruct the exact owned unit count; no visual mass is added or removed.
fn mound_box(p:Particle,slot:u32)->ParcelBox{
  var result=ParcelBox(vec3<f32>(0.),vec3<f32>(0.));var remaining=u32(p.quantity_id_state_size.x);let r=u32(-p.quantity_id_state_size.w);var y=0u;var cursor=0u;
  for(var tier=0u;tier<3u;tier++){
    let width=u32(max(1,i32(2u*r)-i32(2u*tier)));let depth=u32(max(1,i32(r)-i32(2u*tier)));let layer=max(1u,r/6u);var amount=remaining;if(tier<2u){amount=min(remaining,width*depth*layer);}let full=amount/(width*depth);let residual=amount%(width*depth);let rows=residual/width;let last=residual%width;
    if(full>0u){if(cursor==slot){result=ParcelBox(vec3<f32>(0.,f32(y)+f32(full)*.5,0.),vec3<f32>(f32(width),f32(full),f32(depth))*.5);}cursor++;}
    if(rows>0u){if(cursor==slot){result=ParcelBox(vec3<f32>(0.,f32(y+full)+.5,(-f32(depth)+f32(rows))*.5),vec3<f32>(f32(width),1.,f32(rows))*.5);}cursor++;}
    if(last>0u){if(cursor==slot){result=ParcelBox(vec3<f32>((-f32(width)+f32(last))*.5,f32(y+full)+.5,-f32(depth)*.5+f32(rows)+.5),vec3<f32>(f32(last),1.,1.)*.5);}cursor++;}
    y+=full+select(0u,1u,residual>0u);remaining-=amount;if(remaining==0u){break;}
  }
  result.center.y-=f32(y)*.5;result.center*=.025;result.half_size*=.025;
  if(abs(p.velocity_landing.z)>abs(p.velocity_landing.x)){result.center=result.center.zyx;result.half_size=result.half_size.zyx;}
  return result;
}
@vertex fn vertex(@builtin(vertex_index) vi:u32,@builtin(instance_index) ii:u32)->Vertex {
  let vertices=array<vec3<f32>,8>(vec3<f32>(-1.,-1.,-1.),vec3<f32>(1.,-1.,-1.),vec3<f32>(1.,1.,-1.),vec3<f32>(-1.,1.,-1.),vec3<f32>(-1.,-1.,1.),vec3<f32>(1.,-1.,1.),vec3<f32>(1.,1.,1.),vec3<f32>(-1.,1.,1.));
  let indices=array<u32,36>(0u,2u,1u,0u,3u,2u,5u,6u,4u,4u,6u,7u,4u,3u,0u,4u,7u,3u,1u,2u,5u,5u,2u,6u,3u,7u,2u,2u,7u,6u,4u,0u,5u,5u,0u,1u);
  let normals=array<vec3<f32>,6>(vec3<f32>(0.,0.,-1.),vec3<f32>(0.,0.,1.),vec3<f32>(-1.,0.,0.),vec3<f32>(1.,0.,0.),vec3<f32>(0.,1.,0.),vec3<f32>(0.,-1.,0.));
  let p=particles[ii];let age=u.up_time.w-p.position_birth.w;
  let flight=max(0.,min(age,p.velocity_landing.w-p.position_birth.w));
  var position=p.position_birth.xyz+p.velocity_landing.xyz*flight+vec3<f32>(0.,-4.905*flight*flight,0.);
  if(u.up_time.w>=p.velocity_landing.w||p.quantity_id_state_size.z>0.5){position=p.landing_material.xyz;}
  let slot=vi/36u;let face_vertex=vi%36u;var box=ParcelBox(vec3<f32>(0.),vec3<f32>(max(p.quantity_id_state_size.w,0.004)*.5));
  if(p.quantity_id_state_size.w<0.){box=mound_box(p,slot);}else if(slot>0u){box.half_size=vec3<f32>(0.);}
  let world=position+box.center+vertices[indices[face_vertex]]*box.half_size;
  let relative=world-u.origin.xyz;
  let z=dot(relative,u.forward_fov.xyz);
  var out:Vertex;out.world=world;out.normal=normals[face_vertex/6u];out.material=u32(p.landing_material.w);
  out.clip=vec4<f32>(dot(relative,u.right_aspect.xyz)/(u.forward_fov.w*u.right_aspect.w),dot(relative,u.up_time.xyz)/u.forward_fov.w,1.0001*z-0.020002,z);
  if(age<0.0||any(box.half_size<=vec3<f32>(0.))){out.clip=vec4<f32>(2.,2.,2.,1.);}
  return out;
}
fn palette(id:u32)->vec3<f32>{switch id{case 1u:{return vec3<f32>(0.08,0.23,0.03);}case 2u:{return vec3<f32>(0.26,0.135,0.055);}case 3u:{return vec3<f32>(0.19,0.22,0.22);}case 4u:{return vec3<f32>(0.27,0.105,0.035);}case 5u:{return vec3<f32>(0.055,0.24,0.038);}case 6u:{return vec3<f32>(0.54,0.36,0.14);}case 7u:{return vec3<f32>(0.035,0.18,0.21);}case 8u:{return vec3<f32>(0.46,0.055,0.023);}case 9u:{return vec3<f32>(0.34,0.4,0.42);}case 10u:{return vec3<f32>(0.035,0.1,0.65);}case 11u:{return vec3<f32>(0.72,0.025,0.015);}case 12u:{return vec3<f32>(0.06,0.19,0.028);}case 13u:{return vec3<f32>(0.72,0.32,0.075);}case 14u:{return vec3<f32>(0.83,0.8,0.66);}case 15u:{return vec3<f32>(0.018,0.025,0.022);}case 16u:{return vec3<f32>(0.20,0.115,0.045);}default:{return vec3<f32>(0.5,0.2,0.5);}}}
fn packed_distance(d:f32)->vec4<f32>{let value=u32(clamp(d*32768.,0.,16777214.));return vec4<f32>(f32(value&255u),f32((value>>8u)&255u),f32((value>>16u)&255u),255.)/255.;}
struct Fragment { @location(0) color:vec4<f32>, @location(1) distance:vec4<f32> };
@fragment fn fragment(in:Vertex)->Fragment{
  let terrain_distance=textureLoad(depth_image,vec2<i32>(in.clip.xy),0).r;
  if(distance(in.world,u.origin.xyz)>terrain_distance+0.005){discard;}
  let diffuse=max(dot(in.normal,u.sun.xyz),0.)+select(0.,.06,in.material==5u||in.material==12u||in.material==13u);
  let light=mix(vec3<f32>(.18,.18,.14),vec3<f32>(.31,.37,.42),.5+.5*in.normal.y)+vec3<f32>(1.,.80,.52)*diffuse*u.sun.w;
  var base=palette(in.material)*light;
  if(in.material==7u){base=mix(base,vec3<f32>(.10,.23,.34),.38);}
  if(in.material==5u){base*=.78+.32*fract(sin(dot(floor(in.world/.075),vec3<f32>(12.9898,78.233,37.719)))*43758.5453);}
  if(in.material==12u||in.material==13u){base*=.91+.09*sin(in.world.x*.22+in.world.z*.16);}
  if(in.material==13u){base+=vec3<f32>(.055,.030,.004)*pow(max(dot(normalize(in.world-u.origin.xyz),-u.sun.xyz),0.),4.);}
  base=mix(base,vec3<f32>(.38,.44,.46),1.-exp(-distance(in.world,u.origin.xyz)*.0018));
  let x=max(base*u.options.x,vec3<f32>(0.));
  let color=pow(clamp((x*(2.51*x+.03))/(x*(2.43*x+.59)+.14),vec3<f32>(0.),vec3<f32>(1.)),vec3<f32>(1./2.2));
  return Fragment(vec4<f32>(color,1.),packed_distance(distance(in.world,u.origin.xyz)));
}
`;
