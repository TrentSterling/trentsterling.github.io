import {refreshMemory} from './memory-stats.js';
import {captureSubmission,acceptWorldUpload,acknowledgeWorldComponents} from './submission-stamp.js';
import {ResidentAtlas,mergeRanges,diffRanges} from './resident-atlas.js';
import {PlantAtlas} from './plant-atlas.js';
import {PlantFieldAtlas,visibleFieldTiles} from './plant-field.js';
import {ExactBoxAtlas} from './exact-box-atlas.js';
import {GroundAtlas} from './ground-atlas.js';
import {recordCpuPhase,recordGpuTiming,submittedDrawWork,RecordUploadCache,GPU_FRAME_SCOPE} from './render-profile.js';
/* Actual WebGL2 GPU compatibility path. Canonical state remains the same Rust/WASM world. */
const CELL = .025;
const norm = (v, fallback = [0, 1, 0]) => { const n = Math.hypot(...v); return n > 1e-8 ? v.map(x => x / n) : fallback; };
const VERTEX = `#version 300 es
precision highp float;
const vec2 positions[3]=vec2[3](vec2(-1.,-1.),vec2(3.,-1.),vec2(-1.,3.));
void main(){gl_Position=vec4(positions[gl_VertexID],0.,1.);}`;
const DISPLAY = `#version 300 es
precision highp float;
uniform sampler2D u_image;out vec4 color;
void main(){color=texelFetch(u_image,ivec2(gl_FragCoord.xy),0);}`;
const DEBRIS_FRAGMENT = `#version 300 es
precision highp float;precision highp int;
in vec3 v_normal,v_world;flat in float v_variation;flat in int v_material;uniform vec3 u_camera;uniform vec4 u_sun;uniform float u_exposure;out vec4 color;
vec3 palette(int id){if(id==1)return vec3(0.08,0.23,0.03);if(id==2)return vec3(0.26,0.135,0.055);if(id==3)return vec3(0.19,0.22,0.22);if(id==4)return vec3(0.27,0.105,0.035);if(id==5)return vec3(0.055,0.24,0.038);if(id==6)return vec3(0.54,0.36,0.14);if(id==7)return vec3(0.035,0.18,0.21);if(id==8)return vec3(0.46,0.055,0.023);if(id==9)return vec3(0.34,0.4,0.42);if(id==10)return vec3(0.035,0.1,0.65);if(id==11)return vec3(0.72,0.025,0.015);if(id==12)return vec3(0.06,0.19,0.028);if(id==13)return vec3(0.72,0.32,0.075);if(id==14)return vec3(0.83,0.8,0.66);if(id==15)return vec3(0.018,0.025,0.022);if(id==16)return vec3(0.20,0.115,0.045);return vec3(.5,.2,.5);}
void main(){
 float diffuse=max(dot(v_normal,u_sun.xyz),0.)+((v_material==5||v_material==12||v_material==13)?.06:0.);vec3 base=palette(v_material)*(mix(vec3(.18,.18,.14),vec3(.31,.37,.42),.5+.5*v_normal.y)+vec3(1.,.80,.52)*diffuse*u_sun.w)*v_variation;
 if(v_material==7)base=mix(base,vec3(.10,.23,.34),.38);
 if(v_material==5)base*=.78+.32*fract(sin(dot(floor(v_world/.075),vec3(12.9898,78.233,37.719)))*43758.5453);
 if(v_material==12||v_material==13)base*=.91+.09*sin(v_world.x*.22+v_world.z*.16);
 if(v_material==13)base+=vec3(.055,.030,.004)*pow(max(dot(normalize(v_world-u_camera),-u_sun.xyz),0.),4.);
 base=mix(base,vec3(.38,.44,.46),1.-exp(-distance(v_world,u_camera)*.0018));vec3 x=max(base*u_exposure,vec3(0.));vec3 c=pow(clamp((x*(2.51*x+.03))/(x*(2.43*x+.59)+.14),0.,1.),vec3(1./2.2));color=vec4(c,1.);
}`;
const PROBE_MAIN = `
uniform sampler2D u_probeRays;
vec4 packFloat(float f){uint b=floatBitsToUint(f);return vec4(float(b&255u),float((b>>8u)&255u),float((b>>16u)&255u),float((b>>24u)&255u))/255.;}
void main(){int row=int(gl_FragCoord.y),column=int(gl_FragCoord.x);vec4 origin=texelFetch(u_probeRays,ivec2(0,row),0);vec3 dir=normalize(texelFetch(u_probeRays,ivec2(1,row),0).xyz);Hit h=trace(canonicalOrigin(origin.xyz),dir,origin.w/.025,int(u_options.z),(u_flags&4)!=0);bool exhausted=h.material==0&&h.iterations>=int(u_options.z);
if(column==0)outColor=packFloat(h.distance*.025);
else if(column==1)outColor=vec4(float(h.material),float(h.iterations&255),float((h.iterations>>8)&255),float(h.level))/255.;
else if(column==2)outColor=vec4(h.normal*.5+.5,exhausted?1.:0.);
else outColor=packFloat(h.step*.025);
}`;

export class WebGLVoxelRenderer {
  static async create(canvas) {
    const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false, powerPreference: 'high-performance' });
    if (!gl) throw new Error('Neither WebGPU nor WebGL2 is available in this browser. Your Rust world remains recoverable from its save.');
    const renderer = new WebGLVoxelRenderer(canvas, gl);
    try { await renderer.initialise(); } catch (error) { renderer.destroy(); throw error; }
    return renderer;
  }

  constructor(canvas, gl) {
    this.canvas = canvas; this.gl = gl; this.levels = [];this.atlas=new ResidentAtlas();this.plantAtlas=new PlantAtlas();this.fieldAtlas=new PlantFieldAtlas();this.structureAtlas=new ExactBoxAtlas();this.structureCount=0;this.fieldReady=false;this.fieldExceptionCount=0;this.nearMask=null;this.plantCount=0;this.propCount=0; this.width = 0; this.height = 0; this.frame = 0; this.inFlight = 0; this.debrisCount = 0; this.destroyed = false;
    this.completedWindowFrames = 0; this.completedWindowStart = performance.now(); this.locations = new Map();
    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    const deviceName = debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    const vendor = debug ? gl.getParameter(debug.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR);
    const software = /swiftshader|llvmpipe|softpipe|software/i.test(deviceName);
    this.timer = gl.getExtension('EXT_disjoint_timer_query_webgl2');
    this.stats = { backend: 'WebGL2 compatibility', deviceName, adapter: { vendor, description: deviceName, architecture: 'WebGL2', isFallbackAdapter: software }, isFallbackAdapter: software,
      gpuTraceMs: null, gpuMs: null, gpuGeometryMs:null, gpuDisplayMs:null, gpuTimingScope:GPU_FRAME_SCOPE, timestampSupported: Boolean(this.timer), uploadedBytes: 0, geometryBytes: 0, renderBytes: 0, bufferBytes: 0, heightBoundBytes: 0,
      frame: 0, completedFrames: 0, completedFps: 0, queuedFrames: 0, lastError: null, deviceLost: false, width: 0, height: 0, levelCount: 0, coarseApproximations: true,
      limits: { maxTextureDimension2D: gl.getParameter(gl.MAX_TEXTURE_SIZE), maxTextureUnits: gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) },
      compatibilityReason: 'The standard WebGPU adapter requests were unavailable; this is an explicitly identified WebGL2 GPU renderer.' };
    canvas.addEventListener('webglcontextlost', event => { event.preventDefault(); this.stats.deviceLost = true; this.fail('WebGL2 context lost. Reload to reconstruct GPU resources from the saved world.'); });
  }

  fail(message) { this.stats.lastError = String(message); this.onError?.(String(message)); }
  get canSubmit() { return !this.stats.deviceLost && !this.groundRetryBlocked && this.inFlight < 2; }

  async initialise() {
    const [trace, debris, boxes, fieldVertex, fieldFragment, ground, contact, sceneShadow] = await Promise.all(['trace.glsl', 'debris.glsl','boxes.glsl','plant-field-vertex.glsl','plant-field-fragment.glsl','ground.glsl','contact-light.glsl','scene-shadow.glsl'].map(async name => { const response = await fetch(new URL(name, import.meta.url)); if (!response.ok) throw new Error(`${name} could not be loaded (${response.status}).`); return response.text(); }));
    this.traceProgram = this.program(VERTEX, trace, 'Clipmap compatibility trace');
    this.groundProgram=this.program(VERTEX,ground,'Exact canonical ground');
    this.groundProbeProgram=this.program(VERTEX,ground.replace('void main(){','void imageMain(){')+PROBE_MAIN,'Exact ground ray comparison');
    this.displayProgram = this.program(VERTEX, DISPLAY, 'Compatibility display');
    this.contactProgram=this.program(VERTEX,contact,'Current surface contact lighting');
    this.sceneShadowProgram=this.program(sceneShadow,'#version 300 es\nprecision highp float;void main(){}','Canonical directional shadow');
    this.debrisProgram = this.program(debris, DEBRIS_FRAGMENT, 'Analytic compatibility debris');this.boxProgram=this.program(boxes,DEBRIS_FRAGMENT,'Canonical plant boxes');
    this.fieldProgram=this.program(fieldVertex,fieldFragment,'Exact distant plant templates');
    this.probeProgram = this.program(VERTEX, trace.replace('void main(){', 'void imageMain(){') + PROBE_MAIN, 'GPU ray comparison');
    const gl = this.gl; this.vao = gl.createVertexArray(); this.debrisVao = gl.createVertexArray(); this.debrisBuffer = gl.createBuffer();
    gl.bindVertexArray(this.debrisVao); gl.bindBuffer(gl.ARRAY_BUFFER, this.debrisBuffer); gl.bufferData(gl.ARRAY_BUFFER, 64, gl.DYNAMIC_DRAW);
    for (let i = 0; i < 4; i++) { gl.enableVertexAttribArray(i); gl.vertexAttribPointer(i, 4, gl.FLOAT, false, 64, i * 16); gl.vertexAttribDivisor(i, 1); }
    for(const name of ['plant','props','fieldException','structure']){this[name+'Vao']=gl.createVertexArray();this[name+'Buffer']=gl.createBuffer();gl.bindVertexArray(this[name+'Vao']);gl.bindBuffer(gl.ARRAY_BUFFER,this[name+'Buffer']);gl.bufferData(gl.ARRAY_BUFFER,32,gl.DYNAMIC_DRAW);for(let i=0;i<2;i++){gl.enableVertexAttribArray(i);gl.vertexAttribPointer(i,4,gl.FLOAT,false,32,i*16);gl.vertexAttribDivisor(i,1);}}
    gl.bindVertexArray(this.vao); gl.disable(gl.BLEND); gl.disable(gl.CULL_FACE); gl.disable(gl.DITHER);
    this.headerTexture = this.integerTexture(new Uint32Array(4)); this.payloadTexture = this.integerTexture(new Uint32Array(1));
    this.templateTexture=this.integerTexture(new Uint32Array(1));this.fieldTexture=this.integerTexture(new Uint32Array(1));this.nearMaskTexture=this.integerTexture(new Uint32Array(1));
    this.sceneShadowTexture=gl.createTexture();gl.bindTexture(gl.TEXTURE_2D,this.sceneShadowTexture);this.textureParameters();gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_COMPARE_MODE,gl.COMPARE_REF_TO_TEXTURE);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_COMPARE_FUNC,gl.LEQUAL);gl.texImage2D(gl.TEXTURE_2D,0,gl.DEPTH_COMPONENT24,2048,2048,0,gl.DEPTH_COMPONENT,gl.UNSIGNED_INT,null);
    this.sceneShadowFramebuffer=gl.createFramebuffer();gl.bindFramebuffer(gl.FRAMEBUFFER,this.sceneShadowFramebuffer);gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.DEPTH_ATTACHMENT,gl.TEXTURE_2D,this.sceneShadowTexture,0);gl.drawBuffers([gl.NONE]);gl.readBuffer(gl.NONE);if(gl.checkFramebufferStatus(gl.FRAMEBUFFER)!==gl.FRAMEBUFFER_COMPLETE)throw Error('Canonical shadow framebuffer could not be allocated.');this.stats.shadowMapBytes=2048*2048*4;this.stats.shadowMap={resolution:2048,lightSpaceExtentMetres:64,edgeFadeStartMetres:27.52,scope:'Canonical scene and tractor geometry; vegetation receives shadows; small visible contacts use screen depth.'};
    this.resize(this.canvas.width || 960, this.canvas.height || 540);
  }

  program(vertex, fragment, label) {
    const gl = this.gl;
    const compile = (type, source) => { const shader = gl.createShader(type); gl.shaderSource(shader, source); gl.compileShader(shader); if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) { const log = gl.getShaderInfoLog(shader); gl.deleteShader(shader); throw new Error(`${label}: ${log}`); } return shader; };
    const vs = compile(gl.VERTEX_SHADER, vertex), fs = compile(gl.FRAGMENT_SHADER, fragment), program = gl.createProgram();
    gl.attachShader(program, vs); gl.attachShader(program, fs); gl.linkProgram(program); gl.deleteShader(vs); gl.deleteShader(fs);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) { const log = gl.getProgramInfoLog(program); gl.deleteProgram(program); throw new Error(`${label}: ${log}`); }
    return program;
  }

  uniform(program, name) {
    let map = this.locations.get(program); if (!map) { map = new Map(); this.locations.set(program, map); }
    if (!map.has(name)) map.set(name, this.gl.getUniformLocation(program, name)); return map.get(name);
  }

  textureParameters() {
    const gl = this.gl; gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  integerTexture(words,widthOverride=0) {
    const gl = this.gl, width = widthOverride||Math.min(2048, Math.max(1, words.length)), height = Math.ceil(words.length / width);
    if (height > this.stats.limits.maxTextureDimension2D) throw new Error('Resident atlas exceeds this WebGL2 texture capacity. Reduce resident levels.');
    const data = new Uint32Array(width * height); data.set(words); const texture = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, texture); this.textureParameters();
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32UI, width, height, 0, gl.RED_INTEGER, gl.UNSIGNED_INT, data); return { texture, bytes: data.byteLength,width,height };
  }

  updateIntegerTexture(name,words,ranges,widthOverride=0){
    const gl=this.gl,old=this[name];let uploaded=0;
    if(!old||words.length>old.width*old.height||(widthOverride&&old.width!==widthOverride)){const next=this.integerTexture(words,widthOverride);if(old)gl.deleteTexture(old.texture);this[name]=next;return words.byteLength;}
    gl.bindTexture(gl.TEXTURE_2D,old.texture);
    for(const[start,length]of mergeRanges(ranges)){let offset=start,left=length;while(left){const x=offset%old.width,y=Math.floor(offset/old.width),n=Math.min(left,old.width-x);gl.texSubImage2D(gl.TEXTURE_2D,0,x,y,n,1,gl.RED_INTEGER,gl.UNSIGNED_INT,words.subarray(offset,offset+n));offset+=n;left-=n;uploaded+=n*4;}}return uploaded;
  }
  uploadWorld(snapshot){
    if(!acceptWorldUpload(this,snapshot))return 0;
    const started=performance.now();
    const packed=this.atlas.build(snapshot);let uploaded=this.updateIntegerTexture('headerTexture',packed.headers,packed.headerRanges)+this.updateIntegerTexture('payloadTexture',packed.payload,packed.payloadRanges);
    this.levels=packed.metadata;this.worldSide=snapshot.worldSideCells||snapshot.stats?.side||4096;this.foundationDepth=snapshot.foundationDepth??640;this.scene=snapshot.stats?.scene??0;
    const key=[snapshot.stats?.seed,this.worldSide,this.scene,snapshot.stats?.generatorVersion,snapshot.cacheEpoch??0].join('/');if(key!==this.plantWorldKey){this.plantWorldKey=key;this.plantAtlas=new PlantAtlas();this.plantBounds=null;this.nearMask=null;if(this.fieldAtlas?.epoch!==(snapshot.cacheEpoch??0)){this.fieldAtlas=new PlantFieldAtlas();this.fieldReady=false;this.fieldExceptionCount=0;this.stats.fieldDescriptorBytes=0;this.stats.fieldExceptionBytes=0;this.stats.nearMaskBytes=0;}}
    if(snapshot.plantField)uploaded+=this.uploadPlantField(snapshot.plantField,{full:true});for(const patch of snapshot.plantFieldPatches||[])uploaded+=this.uploadPlantField(patch);
    if(!snapshot.protectedProfile){this.structureCount=0;this.structureAtlas=new ExactBoxAtlas();this.stats.structureBytes=0;this.stats.structureBoxes=0;}
    if(snapshot.structureBoxes)uploaded+=this.uploadStructures(snapshot.structureBoxes,{full:true});for(const patch of snapshot.structurePatches||[])uploaded+=this.uploadStructures(patch);
    if(snapshot.plants)uploaded+=this.uploadPlants({records:snapshot.plants,bounds:snapshot.plantBounds,revision:snapshot.revision,nearTiles:snapshot.nearTiles},{full:true});
    if(snapshot.plantTiles)uploaded+=this.uploadPlantTiles(snapshot.plantTiles);
    this.stats.exactGroundProfile=!!snapshot.groundProfile;this.pendingGroundWorld=snapshot.groundProfile?{cacheEpoch:snapshot.cacheEpoch??0,revision:snapshot.revision,worldStats:{terrainBytes:this.headerTexture.bytes+this.payloadTexture.bytes,plantLod:snapshot.plantLod,protectedStructureProfile:!!snapshot.protectedProfile,expandedSceneProfile:!!snapshot.sceneProfile,workerTransport:snapshot.transport,levelCount:this.levels.length,lodPolicy:snapshot.lodPolicy}}:null;
    if(snapshot.groundField)uploaded+=this.uploadGround(snapshot.groundField,{full:true});for(const patch of snapshot.groundPatches||[])uploaded+=this.uploadGround(patch);if(this.groundUploadNeedsFull&&snapshot.groundProfile)uploaded+=this.uploadGround(null);if(!snapshot.groundProfile){this.groundRetryBlocked=false;this.groundUploadNeedsFull=false;}this.stats.exactGroundProfile=!!snapshot.groundProfile;this.stats.expandedSceneProfile=!!snapshot.sceneProfile;
    this.stats.terrainBytes=this.headerTexture.bytes+this.payloadTexture.bytes;this.stats.plantLod=snapshot.plantLod;this.stats.protectedStructureProfile=!!snapshot.protectedProfile;this.stats.workerTransport=snapshot.transport;
    this.stats.geometryBytes=this.headerTexture.bytes+this.payloadTexture.bytes+(this.stats.plantBytes||0)+(this.stats.fieldDescriptorBytes||0)+(this.stats.fieldExceptionBytes||0)+(this.stats.structureBytes||0)+(this.nearMask?.byteLength||0);this.stats.uploadedBytes+=uploaded;this.stats.lastWorldUploadBytes=uploaded;this.stats.lastChangedBricks=packed.changedBricks;this.stats.lastReusedBricks=packed.reusedBricks;this.stats.cacheBuiltBricks=snapshot.cacheBuiltBricks;this.stats.cacheReusedBricks=snapshot.cacheReusedBricks;this.stats.heightBoundBytes=packed.heightWords*4;this.stats.levelCount=this.levels.length;this.stats.worldRevision=snapshot.revision;this.stats.bufferBytes=this.stats.geometryBytes+(this.stats.debrisBytes||64);this.stats.lodPolicy=snapshot.lodPolicy;acknowledgeWorldComponents(this,snapshot);this.pendingGroundWorld=null;refreshMemory(this,'WebGL2');this.checkErrors('Incremental world upload');recordCpuPhase(this,'worldUpload',started,{uploadedBytes:uploaded});return uploaded;
  }
  updateArray(name,records,ranges){
    const gl=this.gl;gl.bindBuffer(gl.ARRAY_BUFFER,this[name+'Buffer']);const bytes=records.byteLength;let uploaded=0;
    if(bytes>(this[name+'Capacity']||0)){gl.bufferData(gl.ARRAY_BUFFER,records,gl.DYNAMIC_DRAW);this[name+'Capacity']=bytes;uploaded=bytes;}
    else for(const[start,n]of mergeRanges(ranges)){gl.bufferSubData(gl.ARRAY_BUFFER,start*4,records.subarray(start,start+n));uploaded+=n*4;}return uploaded;
  }
  uploadPlants(patch,{full=true}={}){let uploaded=patch.field?this.uploadPlantField(patch.field):0;if(patch.structures)uploaded+=this.uploadStructures(patch.structures);const update=this.plantAtlas.update(patch.records,patch.bounds,patch.revision,{full});if(update.ignored){if(patch.ground)uploaded+=this.uploadGround(patch.ground);return uploaded;}uploaded+=this.updateArray('plant',update.data,update.ranges);this.plantCount=update.count;if(patch.nearTiles){uploaded+=this.updateIntegerTexture('nearMaskTexture',patch.nearTiles,diffRanges(this.nearMask||new Uint32Array(0),patch.nearTiles),Math.sqrt(patch.nearTiles.length));this.nearMask=patch.nearTiles.slice();this.stats.nearMaskBytes=patch.nearTiles.byteLength;}if(full)this.plantBounds=patch.bounds;this.stats.plantBoxes=update.visibleBoxes;this.stats.plantBytes=update.data.byteLength;this.stats.visiblePlantRevision=patch.revision;if(patch.ground)uploaded+=this.uploadGround(patch.ground);this.stats.lastPlantUploadBytes=uploaded;refreshMemory(this,'WebGL2');return uploaded;}
  uploadPlantField(patch,{full=false}={}){this.fieldAtlas??=new PlantFieldAtlas();const update=this.fieldAtlas.update(patch,{full});if(update.ignored)return 0;let uploaded=this.updateIntegerTexture('fieldTexture',update.data,update.ranges,this.fieldAtlas.grid);if(update.templatesChanged)uploaded+=this.updateIntegerTexture('templateTexture',update.templates,[[0,update.templates.length]],256);this.stats.plantTemplateBytes=update.templates.byteLength;uploaded+=this.updateArray('fieldException',update.exceptions.data,update.exceptions.ranges);this.fieldExceptionCount=update.exceptions.count;this.fieldReady=update.ready;this.stats.fieldDescriptorBytes=update.data.byteLength;this.stats.fieldExceptionBytes=update.exceptions.data.byteLength;this.stats.fieldExceptionBoxes=update.exceptions.visibleBoxes;this.stats.fieldRevision=update.revision;this.stats.lastFieldUploadBytes=uploaded;refreshMemory(this,'WebGL2');return uploaded;}
  uploadPlantTiles(batch){const update=this.plantAtlas.updateTiles(batch);if(update.ignored)return 0;let uploaded=this.updateArray('plant',update.data,update.ranges);this.plantCount=update.count;if(batch.nearTiles){uploaded+=this.updateIntegerTexture('nearMaskTexture',batch.nearTiles,diffRanges(this.nearMask||new Uint32Array(0),batch.nearTiles),Math.sqrt(batch.nearTiles.length));this.nearMask=batch.nearTiles.slice();this.stats.nearMaskBytes=batch.nearTiles.byteLength;}this.plantBounds=batch.bounds;this.stats.plantBoxes=update.visibleBoxes;this.stats.plantBytes=update.data.byteLength;this.stats.visiblePlantRevision=batch.revision;this.stats.lastPlantUploadBytes=uploaded;this.stats.lastPlantVisitedEntries=update.visitedEntries;refreshMemory(this,'WebGL2');return uploaded;}
  uploadStructures(patch,{full=false}={}){this.structureAtlas??=new ExactBoxAtlas();const update=this.structureAtlas.update(patch,{full});if(update.ignored)return 0;const bytes=this.updateArray('structure',update.data,update.ranges);this.structureCount=update.count;this.stats.structureBytes=update.data.byteLength;this.stats.structureBoxes=update.visibleBoxes;this.stats.structureRevision=update.revision;this.stats.lastStructureUploadBytes=bytes;refreshMemory(this,'WebGL2');return bytes;}
  uploadGround(patch,{full=false}={}){
    const limit=this.stats.limits.maxTextureDimension2D;this.groundAtlas??=new GroundAtlas({maxBufferBytes:Math.min(128*1024*1024,limit*limit*4)});
    let update=patch?this.groundAtlas.update(patch,{full}):this.groundAtlas.current();if(update.ignored&&!this.groundUploadNeedsFull)return 0;if(this.groundUploadNeedsFull)update=this.groundAtlas.current();this.groundReady=update.ready;if(!update.ready)return 0;
    try{
    let uploaded=0;const write=(name,data,ranges)=>{let width=Math.max(1,Math.min(2048,limit,data.length));if(Math.ceil(data.length/width)>limit)width=limit;uploaded+=this.updateIntegerTexture(name,data,ranges,width);};
    write('groundFieldTexture',update.field,update.full?[[0,update.field.length]]:[]);write('groundBoundsTexture',update.bounds,update.boundsRanges);write('groundDirectoryTexture',update.table,update.tableRanges);write('groundPayloadATexture',update.payloadA,update.payloadARanges);write('groundPayloadBTexture',update.payloadB,update.payloadBRanges);
    this.groundInfo=update.info;this.groundRegionLo??=new Int32Array(40);this.groundRegionHi??=new Int32Array(40);const signed=new Int32Array(update.info.buffer,update.info.byteOffset,update.info.length);
    for(let i=0;i<10;i++){this.groundRegionLo.set(signed.subarray(60+i*8,64+i*8),i*4);this.groundRegionHi.set(signed.subarray(64+i*8,68+i*8),i*4);}
    Object.assign(this.stats,{groundFieldBytes:this.groundFieldTexture.bytes,groundBoundsBytes:this.groundBoundsTexture.bytes,groundDirectoryBytes:this.groundDirectoryTexture.bytes,groundPayloadBytes:this.groundPayloadATexture.bytes+this.groundPayloadBTexture.bytes,groundInfoBytes:update.info.byteLength,groundRevision:update.revision,groundOverrideBricks:update.residentBricks,lastGroundUploadBytes:uploaded,lastGroundChangedBricks:update.changedBricks});
    this.checkErrors('Exact ground upload');this.groundReady=true;this.groundUploadNeedsFull=false;this.groundRetryBlocked=false;refreshMemory(this,'WebGL2');return uploaded;
    }catch(error){this.groundReady=false;this.groundUploadNeedsFull=true;throw error;}
  }
  setGroundUniforms(program){
    if(!this.groundReady)throw Error('The exact-ground baseline is not ready.');const gl=this.gl,info=this.groundInfo;
    gl.uniform4uiv(this.uniform(program,'u_groundDimensions'),info.subarray(0,4));gl.uniform4uiv(this.uniform(program,'u_groundStorage'),info.subarray(4,8));gl.uniform4uiv(this.uniform(program,'u_groundLevels[0]'),info.subarray(16,60));gl.uniform4uiv(this.uniform(program,'u_groundPalette[0]'),info.subarray(140,152));gl.uniform4iv(this.uniform(program,'u_groundRegionLo[0]'),this.groundRegionLo);gl.uniform4iv(this.uniform(program,'u_groundRegionHi[0]'),this.groundRegionHi);
    for(const[i,name]of ['groundField','groundBounds','groundDirectory','groundPayloadA','groundPayloadB'].entries()){gl.activeTexture(gl.TEXTURE0+i);gl.bindTexture(gl.TEXTURE_2D,this[name+'Texture'].texture);gl.uniform1i(this.uniform(program,'u_'+name),i);}
  }
  patchPlants(patch){const started=performance.now(),n=this.uploadPlants(patch,{full:false});this.stats.uploadedBytes+=n;recordCpuPhase(this,'plantPatch',started,{uploadedBytes:n});return n;}
  uploadProps(objects){const started=performance.now(),records=new Float32Array(objects.length*8);objects.forEach((o,i)=>records.set([...o.position,...o.size.map(v=>v*.5),o.material||9,o.id??0],i*8));this.propsUploadCache??=new RecordUploadCache(8);const update=this.propsUploadCache.update(records);let uploaded;try{uploaded=this.updateArray('props',update.data,update.ranges);}catch(error){this.propsUploadCache.invalidate();throw error;}if(uploaded>0)this.propGeneration=(this.propGeneration||0)+1;this.propCount=objects.length;this.stats.propBytes=records.byteLength;this.stats.uploadedBytes+=uploaded;this.stats.lastPropUploadBytes=uploaded;refreshMemory(this,'WebGL2');recordCpuPhase(this,'propsUpload',started,{uploadedBytes:uploaded});return uploaded;}
  uploadDebris(records){if(!(records instanceof Float32Array)||records.length%16||records.length>65536*16)throw Error('Material parcels require sixteen-float records.');const started=performance.now();this.debrisUploadCache??=new RecordUploadCache(16);const update=this.debrisUploadCache.update(records);let uploaded;try{uploaded=this.updateArray('debris',update.data,update.ranges);}catch(error){this.debrisUploadCache.invalidate();throw error;}this.debrisCount=records.length/16;this.debrisVertices=36;for(let i=15;i<records.length;i+=16)if(records[i]<0){this.debrisVertices=180;break;}this.stats.debrisVerticesPerInstance=this.debrisVertices;this.stats.debrisCount=this.debrisCount;this.stats.debrisBytes=records.byteLength;this.stats.uploadedBytes+=uploaded;this.stats.lastDebrisUploadBytes=uploaded;refreshMemory(this,'WebGL2');recordCpuPhase(this,'debrisUpload',started,{uploadedBytes:uploaded,comparedBytes:update.comparedBytes});return uploaded;}

  resize(width, height) {
    width = Math.max(1, Math.round(width)); height = Math.max(1, Math.round(height));
    if (width === this.width && height === this.height) return;
    if (width > this.stats.limits.maxTextureDimension2D || height > this.stats.limits.maxTextureDimension2D) throw new Error('Requested output exceeds this GPU texture limit.');
    const gl = this.gl; if(this.contactOutput)gl.deleteTexture(this.contactOutput);if(this.contactFramebuffer)gl.deleteFramebuffer(this.contactFramebuffer);if (this.output) gl.deleteTexture(this.output); if (this.depth) gl.deleteTexture(this.depth); if (this.framebuffer) gl.deleteFramebuffer(this.framebuffer);
    this.output = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, this.output); this.textureParameters(); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    this.depth = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, this.depth); this.textureParameters(); gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, width, height, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
    this.framebuffer = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.output, 0); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, this.depth, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('Native offscreen framebuffer could not be allocated.');
    this.contactOutput=gl.createTexture();gl.bindTexture(gl.TEXTURE_2D,this.contactOutput);this.textureParameters();gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA8,width,height,0,gl.RGBA,gl.UNSIGNED_BYTE,null);
    this.contactFramebuffer=gl.createFramebuffer();gl.bindFramebuffer(gl.FRAMEBUFFER,this.contactFramebuffer);gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_2D,this.contactOutput,0);if(gl.checkFramebufferStatus(gl.FRAMEBUFFER)!==gl.FRAMEBUFFER_COMPLETE)throw Error('Contact lighting framebuffer could not be allocated.');
    this.width = width; this.height = height; this.canvas.width = width; this.canvas.height = height;
    this.stats.width = width; this.stats.height = height; this.stats.renderBytes = width * height * 12+this.stats.shadowMapBytes; gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  setUniforms(program, options) {
    const gl = this.gl, camera = options.camera, quality = options.quality || {}, sun = norm(options.sun || [.5, .7, -.4]);
    let fov = camera.fov || 60; if (fov > Math.PI) fov *= Math.PI / 180;
    gl.useProgram(program);
    const v3 = (n, v) => gl.uniform3fv(this.uniform(program, n), v), v4 = (n, v) => gl.uniform4fv(this.uniform(program, n), v);
    v3('u_camera', camera.position); v3('u_forward', norm(camera.forward, [0, 0, 1])); v3('u_right', norm(camera.right, [1, 0, 0])); v3('u_up', norm(camera.up, [0, 1, 0]));
    gl.uniform2f(this.uniform(program, 'u_resolution'), this.width, this.height); gl.uniform2fv(this.uniform(program, 'u_jitter'), camera.jitterPx || [0, 0]);
    gl.uniform1f(this.uniform(program, 'u_tanFov'), Math.tan(fov * .5)); gl.uniform1f(this.uniform(program, 'u_time'), options.time || 0); gl.uniform1f(this.uniform(program, 'u_exposure'), options.exposure || 1);
    v4('u_sun', [...sun, quality.sunStrength ?? 1.4]); v4('u_world', [this.worldSide || 4096, this.foundationDepth ?? 640, (quality.distance || 180) / CELL, this.scene || 0]);
    const selection = options.selection; v4('u_selection', selection?.position && selection.radius > 0 ? [...selection.position, selection.radius] : [0, 0, 0, 0]);
    v4('u_options', [options.exposure || 1, 0, Math.max(32, Math.min(2048, quality.maxSteps || 512)), Math.max(16, Math.min(1024, quality.shadowSteps || 128))]);
    gl.uniform1i(this.uniform(program, 'u_flags'), (quality.shadows !== false ? 1 : 0) | (quality.ao !== false ? 2 : 0) | (options.mode !== 'dda' ? 4 : 0) | (quality.grid ? 8 : 0) | (quality.heightBounds !== false ? 16 : 0) | (quality.wind !== false ? 32 : 0) | (this.stats.shadowMapActive?128:0));
    gl.uniform1i(this.uniform(program, 'u_levelCount'), this.levels.length);v4('u_plantBounds',this.plantBounds||[0,0,0,0]);gl.uniform1i(this.uniform(program,'u_hasPlants'),this.plantBounds?1:0);
    this.levels.forEach((l, i) => { v4(`u_originStep[${i}]`, [...l.origin, l.step]); gl.uniform3iv(this.uniform(program, `u_dims[${i}]`), l.dims); gl.uniform3iv(this.uniform(program, `u_offsets[${i}]`), l.offsets); });
    if(program===this.groundProgram||program===this.groundProbeProgram){this.setGroundUniforms(program);return;}
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.headerTexture.texture); gl.uniform1i(this.uniform(program, 'u_headers'), 0);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.payloadTexture.texture); gl.uniform1i(this.uniform(program, 'u_payload'), 1);
  }

  retryGroundBeforeRender(){
    if(!this.stats.exactGroundProfile||!this.groundUploadNeedsFull)return;
    if(this.groundRetryBlocked)throw Error('Exact-ground restoration failed; reload graphics from the retained canonical world.');
    const started=performance.now();try{const bytes=this.uploadGround(null);this.stats.uploadedBytes+=bytes;this.stats.groundRecoveryCount=(this.stats.groundRecoveryCount||0)+1;this.stats.lastGroundRecoveryBytes=bytes;this.stats.groundRecoveredRevision=this.groundAtlas.revision;if(this.pendingGroundWorld){Object.assign(this.stats,this.pendingGroundWorld.worldStats,{worldRevision:this.pendingGroundWorld.revision});acknowledgeWorldComponents(this,this.pendingGroundWorld);this.pendingGroundWorld=null;}recordCpuPhase(this,'groundRecovery',started,{uploadedBytes:bytes});}
    catch(error){this.groundRetryBlocked=true;this.fail(error.message);throw error;}
  }


  render(options = {}) {
    if (!options.camera || this.destroyed || this.stats.deviceLost) return;
    this.retryGroundBeforeRender();
    const started=performance.now(),gl = this.gl; this.lastOptions = options; this.pollTimer();
    let query=null;if(this.timer&&!this.pendingQuery&&this.frame%30===0){query=gl.createQuery();gl.beginQuery(this.timer.TIME_ELAPSED_EXT,query);}
    let preparedAt,traceEncodedAt,geometryEncodedAt,contactEncodedAt,displayEncodedAt;
    try{
    const shadowKey=[this.cacheEpoch,this.stats.structureRevision,this.structureCount,this.propGeneration,this.propCount,...norm(options.sun||[.5,.7,-.4])].join('/'),shadowActive=options.quality?.shadows!==false&&!!(this.structureCount||this.propCount),shadowUpdated=shadowActive&&shadowKey!==this.shadowKey;this.stats.shadowMapActive=shadowActive;this.stats.shadowMapUpdated=shadowUpdated;this.stats.shadowSubmittedTriangles=shadowUpdated?(this.structureCount+this.propCount)*12:0;
    if(shadowUpdated){gl.bindFramebuffer(gl.FRAMEBUFFER,this.sceneShadowFramebuffer);gl.viewport(0,0,2048,2048);gl.disable(gl.BLEND);gl.enable(gl.DEPTH_TEST);gl.depthMask(true);gl.depthFunc(gl.LESS);gl.clearDepth(1);gl.clear(gl.DEPTH_BUFFER_BIT);this.setUniforms(this.sceneShadowProgram,options);for(const name of ['structure','props']){const count=name==='props'?this.propCount:this.structureCount;if(count){gl.bindVertexArray(this[name+'Vao']);gl.drawArraysInstanced(gl.TRIANGLES,0,36,count);}}this.shadowKey=shadowKey;this.stats.shadowMapUpdates=(this.stats.shadowMapUpdates||0)+1;}else if(shadowActive)this.stats.shadowMapCacheHits=(this.stats.shadowMapCacheHits||0)+1;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer); gl.viewport(0, 0, this.width, this.height);
    gl.bindVertexArray(this.vao); gl.disable(gl.BLEND); gl.disable(gl.DITHER); gl.enable(gl.DEPTH_TEST); gl.depthMask(true); gl.depthFunc(gl.ALWAYS); gl.clearDepth(1); gl.clear(gl.DEPTH_BUFFER_BIT);
    if(this.stats.exactGroundProfile&&!this.groundReady)throw Error('The exact-ground baseline is not ready.');
    this.setUniforms(this.stats.exactGroundProfile?this.groundProgram:this.traceProgram, options);preparedAt=performance.now();
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    traceEncodedAt=performance.now();
    if(this.plantCount){this.setUniforms(this.boxProgram,options);gl.bindVertexArray(this.plantVao);gl.depthFunc(gl.LESS);gl.drawArraysInstanced(gl.TRIANGLES,0,36,this.plantCount);}
    if(this.fieldReady){this.setUniforms(this.fieldProgram,options);gl.bindVertexArray(this.vao);gl.depthFunc(gl.LESS);gl.activeTexture(gl.TEXTURE2);gl.bindTexture(gl.TEXTURE_2D,this.fieldTexture.texture);gl.uniform1i(this.uniform(this.fieldProgram,'u_field'),2);gl.activeTexture(gl.TEXTURE3);gl.bindTexture(gl.TEXTURE_2D,this.nearMaskTexture.texture);gl.uniform1i(this.uniform(this.fieldProgram,'u_nearTiles'),3);gl.activeTexture(gl.TEXTURE4);gl.bindTexture(gl.TEXTURE_2D,this.templateTexture.texture);gl.uniform1i(this.uniform(this.fieldProgram,'u_templates'),4);const tiles=visibleFieldTiles(options.camera,this.worldSide,{aspect:this.width/this.height,distance:options.quality?.distance||180});for(const tile of tiles){gl.uniform1i(this.uniform(this.fieldProgram,'u_tile'),tile);gl.drawArraysInstanced(gl.TRIANGLES,0,6,16384);}this.stats.fieldSubmittedTiles=tiles.length;this.stats.fieldSubmittedCandidates=tiles.length*16384;}
    if(this.fieldExceptionCount){this.setUniforms(this.boxProgram,options);gl.bindVertexArray(this.fieldExceptionVao);gl.depthFunc(gl.LESS);gl.drawArraysInstanced(gl.TRIANGLES,0,36,this.fieldExceptionCount);}
    if(this.structureCount){this.setUniforms(this.boxProgram,options);gl.bindVertexArray(this.structureVao);gl.depthFunc(gl.LESS);gl.drawArraysInstanced(gl.TRIANGLES,0,36,this.structureCount);}
    if(this.propCount){this.setUniforms(this.boxProgram,options);gl.bindVertexArray(this.propsVao);gl.depthFunc(gl.LESS);gl.drawArraysInstanced(gl.TRIANGLES,0,36,this.propCount);}
    if (this.debrisCount) { this.setUniforms(this.debrisProgram, options); gl.bindVertexArray(this.debrisVao); gl.depthFunc(gl.LESS); gl.drawArraysInstanced(gl.TRIANGLES, 0, this.debrisVertices||36, this.debrisCount); }
    geometryEncodedAt=performance.now();
    gl.bindFramebuffer(gl.FRAMEBUFFER,this.contactFramebuffer);gl.disable(gl.DEPTH_TEST);gl.bindVertexArray(this.vao);this.setUniforms(this.contactProgram,options);gl.activeTexture(gl.TEXTURE0);gl.bindTexture(gl.TEXTURE_2D,this.output);gl.uniform1i(this.uniform(this.contactProgram,'u_source'),0);gl.activeTexture(gl.TEXTURE1);gl.bindTexture(gl.TEXTURE_2D,this.depth);gl.uniform1i(this.uniform(this.contactProgram,'u_depth'),1);gl.activeTexture(gl.TEXTURE5);gl.bindTexture(gl.TEXTURE_2D,this.sceneShadowTexture);gl.uniform1i(this.uniform(this.contactProgram,'u_sceneShadow'),5);gl.drawArrays(gl.TRIANGLES,0,3);contactEncodedAt=performance.now();
    gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, this.width, this.height); gl.disable(gl.DEPTH_TEST); gl.bindVertexArray(this.vao); gl.useProgram(this.displayProgram);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.contactOutput); gl.uniform1i(this.uniform(this.displayProgram, 'u_image'), 0); gl.drawArrays(gl.TRIANGLES, 0, 3);
    displayEncodedAt=performance.now();
    }catch(error){if(query){gl.endQuery(this.timer.TIME_ELAPSED_EXT);gl.deleteQuery(query);}throw error;}
    if(query)gl.endQuery(this.timer.TIME_ELAPSED_EXT);
    this.frame++; this.stats.frame = this.frame; this.stats.mode = options.mode || 'hierarchical'; this.inFlight++; this.stats.queuedFrames = this.inFlight;const submission=captureSubmission(this);
    if(query)this.pendingQuery={query,frame:submission.frame,cacheEpoch:submission.cacheEpoch,mode:this.stats.mode};
    const submittedAt=performance.now();this.stats.lastRenderCpu=Object.freeze({frame:this.frame,cacheEpoch:this.cacheEpoch??0,prepareMs:preparedAt-started,traceEncodeMs:traceEncodedAt-preparedAt,geometryEncodeMs:geometryEncodedAt-traceEncodedAt,contactEncodeMs:contactEncodedAt-geometryEncodedAt,displayEncodeMs:displayEncodedAt-contactEncodedAt,submitMs:submittedAt-displayEncodedAt,totalMs:submittedAt-started,scope:'Synchronous renderer JavaScript and GL drawing calls; excludes simulation, earlier geometry uploads, GPU execution and compositor.'});this.stats.drawWork=submittedDrawWork(this,3);recordCpuPhase(this,'renderEncode',started);
    this.waitForIdle().then(() => { this.inFlight--; this.stats.queuedFrames = this.inFlight; this.stats.completedFrames++; this.completedWindowFrames++;this.lastCompletedSubmission=submission;this.stats.lastCompletedSubmission=submission; const now = performance.now(), elapsed = now - this.completedWindowStart; if (elapsed >= 750) { this.stats.completedFps = this.completedWindowFrames * 1000 / elapsed; this.completedWindowFrames = 0; this.completedWindowStart = now; } }).catch(e => { this.inFlight = Math.max(0, this.inFlight - 1); this.fail(e.message); });
    if (this.frame < 3 || this.frame % 120 === 0) this.checkErrors('Frame');
  }

  pollTimer() {
    if (!this.pendingQuery) return; const gl = this.gl,pending=this.pendingQuery;
    if (gl.getQueryParameter(pending.query, gl.QUERY_RESULT_AVAILABLE)) {
      try{if (!gl.getParameter(this.timer.GPU_DISJOINT_EXT))recordGpuTiming(this,{frame:pending.frame,cacheEpoch:pending.cacheEpoch,mode:pending.mode,totalMs:gl.getQueryParameter(pending.query,gl.QUERY_RESULT)/1e6,traceMs:null,geometryMs:null,displayMs:null,source:'WebGL2 EXT_disjoint_timer_query elapsed over all draws'});
      else this.stats.timestampError='Disjoint GPU clock invalidated the complete-frame sample.';}catch(error){this.stats.timestampError=String(error.message);}finally{gl.deleteQuery(pending.query); this.pendingQuery = null;}
    }
  }

  checkErrors(scope) { const code = this.gl.getError(); if (code !== this.gl.NO_ERROR) { const message = `${scope}: WebGL2 error 0x${code.toString(16)}`; this.fail(message); throw new Error(message); } }

  waitForIdle() {
    const gl = this.gl; if (this.stats.deviceLost || this.destroyed) return Promise.reject(new Error('The compatibility GPU context is unavailable.'));
    const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0); gl.flush(); const started = performance.now();
    return new Promise((resolve, reject) => {
      const check = () => { if (this.destroyed || this.stats.deviceLost) { gl.deleteSync(fence); reject(new Error('GPU context was lost while waiting.')); return; }
        const status = gl.clientWaitSync(fence, 0, 0);
        if (status === gl.ALREADY_SIGNALED || status === gl.CONDITION_SATISFIED) { gl.deleteSync(fence); resolve(); }
        else if (status === gl.WAIT_FAILED || performance.now() - started > 60000) { gl.deleteSync(fence); reject(new Error('GPU completion could not be confirmed.')); }
        else setTimeout(check, 4);
      }; check();
    });
  }

  async readPixels() {
    await this.waitForIdle(); const gl = this.gl, row = this.width * 4, raw = new Uint8Array(row * this.height), data = new Uint8Array(raw.length);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.contactFramebuffer); gl.readPixels(0, 0, this.width, this.height, gl.RGBA, gl.UNSIGNED_BYTE, raw); gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    for (let y = 0; y < this.height; y++) data.set(raw.subarray((this.height - y - 1) * row, (this.height - y) * row), y * row);
    this.checkErrors('RGBA readback'); return { width: this.width, height: this.height, data };
  }

  async traceRays(rays, { mode = 'hierarchical', maxSteps = 2048 } = {}) {
    if (!rays.length) return []; const gl = this.gl;
    if (rays.length > Math.min(2048, this.stats.limits.maxTextureDimension2D)) throw new Error('The compatibility probe batch is bounded to 2048 rays.');
    const source = new Float32Array(rays.length * 8), directions = [];
    rays.forEach((r, i) => { const d = r.dir || r.direction; if (!r.origin?.every(Number.isFinite) || !d?.every(Number.isFinite) || Math.hypot(...d) < 1e-8) throw new Error('Invalid GPU probe ray.'); directions.push(norm(d)); source.set(r.origin, i * 8); source[i * 8 + 3] = r.maxDistance || 180; source.set(directions[i], i * 8 + 4); });
    const input = gl.createTexture(), output = gl.createTexture(), framebuffer = gl.createFramebuffer();
    try {
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, input); this.textureParameters(); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 2, rays.length, 0, gl.RGBA, gl.FLOAT, source);
      gl.bindTexture(gl.TEXTURE_2D, output); this.textureParameters(); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 4, rays.length, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, output, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('GPU probe framebuffer unavailable.');
      gl.viewport(0, 0, 4, rays.length); gl.disable(gl.DEPTH_TEST); gl.disable(gl.DITHER); gl.disable(gl.BLEND); gl.bindVertexArray(this.vao);
      const camera = this.lastOptions?.camera || { position: [0, 2, 0], forward: [0, 0, 1], right: [1, 0, 0], up: [0, 1, 0], fov: 60 };
      const program=this.stats.exactGroundProfile?this.groundProbeProgram:this.probeProgram,unit=this.stats.exactGroundProfile?5:2;
      this.setUniforms(program, { camera, mode, quality: { maxSteps, shadows: false, ao: false } });
      gl.activeTexture(gl.TEXTURE0+unit); gl.bindTexture(gl.TEXTURE_2D, input); gl.uniform1i(this.uniform(program, 'u_probeRays'), unit); gl.drawArrays(gl.TRIANGLES, 0, 3);
      await this.waitForIdle(); gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer); const bytes = new Uint8Array(rays.length * 16); gl.readPixels(0, 0, 4, rays.length, gl.RGBA, gl.UNSIGNED_BYTE, bytes); this.checkErrors('GPU ray probes');
      const view = new DataView(bytes.buffer);
      return rays.map((ray, i) => { const o = i * 16, distance = view.getFloat32(o, true), normal = Array.from(bytes.subarray(o + 8, o + 11), v => v === 128 ? 0 : v / 255 * 2 - 1);
        return { distance, material: bytes[o + 4], iterations: bytes[o + 5] | bytes[o + 6] << 8, level: bytes[o + 7], exhausted: bytes[o + 11] !== 0, normal, cellSize: view.getFloat32(o + 12, true), position: ray.origin.map((n, axis) => n + directions[i][axis] * distance) }; });
    } finally { gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, this.width, this.height); gl.deleteTexture(input); gl.deleteTexture(output); gl.deleteFramebuffer(framebuffer); }
  }

  destroy() {
    this.destroyed = true; const gl = this.gl;
    for (const p of [this.traceProgram, this.displayProgram,this.contactProgram,this.sceneShadowProgram, this.debrisProgram, this.probeProgram,this.boxProgram,this.fieldProgram,this.groundProgram,this.groundProbeProgram]) if (p) gl.deleteProgram(p);
    for (const t of [this.headerTexture?.texture, this.payloadTexture?.texture,this.fieldTexture?.texture,this.templateTexture?.texture,this.nearMaskTexture?.texture,this.groundFieldTexture?.texture,this.groundBoundsTexture?.texture,this.groundDirectoryTexture?.texture,this.groundPayloadATexture?.texture,this.groundPayloadBTexture?.texture, this.output, this.contactOutput, this.sceneShadowTexture, this.depth]) if (t) gl.deleteTexture(t);
    for(const name of ['debris','plant','props','fieldException','structure']){if(this[name+'Buffer'])gl.deleteBuffer(this[name+'Buffer']);if(this[name+'Vao'])gl.deleteVertexArray(this[name+'Vao']);} if (this.framebuffer) gl.deleteFramebuffer(this.framebuffer);if(this.contactFramebuffer)gl.deleteFramebuffer(this.contactFramebuffer);
    if(this.sceneShadowFramebuffer)gl.deleteFramebuffer(this.sceneShadowFramebuffer);
    if (this.vao) gl.deleteVertexArray(this.vao); if (this.debrisVao) gl.deleteVertexArray(this.debrisVao); if (this.pendingQuery) gl.deleteQuery(this.pendingQuery.query);
  }
}

export { WebGLVoxelRenderer as VoxelRenderer };
