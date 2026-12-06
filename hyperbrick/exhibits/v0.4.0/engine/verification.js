const CELL = .025;
const CROPS = new Set([11, 12, 13]);

// Independent, double-precision cell DDA over authoritative Rust material reads.
// This intentionally does not decode render descriptors or use their hierarchy.
export function canonicalGroundRay({material,side,regions}, ray) {
 const f=Math.fround;
 const origin=ray.origin.map(v=>Math.floor(f(f(f(v)*10240)+.5))/256);
 const sent=ray.dir.map(f),length=Math.hypot(...sent),dir=sent.map(v=>v/length);
 if(!Number.isFinite(length)||length<1e-9)throw Error('Ground oracle requires a finite, nonzero direction.');
 const lo=[-side/2,-640,-side/2],hi=[side/2,512,side/2];
 let entry=-Infinity,exit=Infinity;
 for(let a=0;a<3;a++){
  if(Math.abs(dir[a])<1e-9){if(origin[a]<lo[a]||origin[a]>=hi[a])return null;continue;}
  const p=(lo[a]-origin[a])/dir[a],q=(hi[a]-origin[a])/dir[a];
  entry=Math.max(entry,Math.min(p,q));exit=Math.min(exit,Math.max(p,q));
 }
 let t=Math.max(0,entry);const end=Math.min(exit,f(ray.maxDistance)/CELL);
 if(t>end)return null;
 // Only choose the entered side of an exact cell boundary. A fixed spatial
 // epsilon could skip a real corner sliver and would weaken this oracle.
 const point=origin.map((v,a)=>v+dir[a]*t);
 const cell=point.map((v,a)=>{const nearest=Math.round(v);return Math.abs(v-nearest)<1e-10?(dir[a]<0?nearest-1:nearest):Math.floor(v);});
 const step=dir.map(Math.sign),delta=dir.map(v=>Math.abs(v)<1e-9?Infinity:Math.abs(1/v));
 const crossing=cell.map((v,a)=>Math.abs(dir[a])<1e-9?Infinity:((dir[a]>0?v+1:v)-origin[a])/dir[a]);
 let visits=0;
 while(t<=end&&visits++<65536){
  if(cell.some((v,a)=>v<lo[a]||v>=hi[a]))return null;
  const masked=regions.some(region=>cell.every((v,a)=>v>=region[a]&&v<region[a+3]));
  const value=masked?0:material(...cell);
  if(value&&!CROPS.has(value))return {material:value,distance:t*CELL,cell:cell.slice()};
  const next=Math.min(...crossing);if(!Number.isFinite(next)||next>end)return null;
  // Advance every exactly tied face; an edge has no positive-volume cell.
  for(let a=0;a<3;a++)if(crossing[a]===next){cell[a]+=step[a];crossing[a]+=delta[a];}
  t=next;
 }
 if(visits>=65536)throw Error('Canonical ground oracle exhausted its independent cell budget.');
 return null;
}

export function groundVerificationRays(side,camera) {
 let seed=0x13579bdf;
 const rand=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;};
 const half=side*CELL/2,clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
 const centre=camera?.position||[half*.5,2,half*.5],rays=[];
 for(let i=0;i<96;i++){
  const local=i<48;
  const origin=local?[clamp(centre[0]+(rand()-.5)*8,-half+.0125,half-.0125),clamp(centre[1]+(rand()-.5)*4,-15.9875,12.7875),clamp(centre[2]+(rand()-.5)*8,-half+.0125,half-.0125)]:[(rand()*2-1)*(half-.0125),12.8,(rand()*2-1)*(half-.0125)];
  let dir=i<6?Array.from({length:3},(_,a)=>a===Math.floor(i/2)?(i%2?1:-1):0):i<24||i>=48&&i<72?[0,-1,0]:[rand()*2-1,-.05-rand(),rand()*2-1];
  const n=Math.hypot(...dir);dir=dir.map(v=>v/n);
  rays.push({origin,dir,maxDistance:24});
 }
 return rays;
}

async function verifyGround({world,renderer,snapshot,camera}) {
 const a=world.api,count=a.core_scene_region_count?.();
 if(count!==10)throw Error('Exact-ground verification requires the matching Rust scene regions.');
 const regions=Array.from({length:count},(_,i)=>Array.from({length:6},(_,j)=>a.core_scene_region(i,j)));
 const side=a.core_meta(1),rays=groundVerificationRays(side,camera);
 const expected=rays.map(ray=>canonicalGroundRay({material:world.material.bind(world),side,regions},ray));
 const runs=[];
 for(const mode of ['hierarchical','dda']){
  const actual=await renderer.traceRays(rays,{mode,maxSteps:2048}),failures=[];
  for(let i=0;i<rays.length;i++){
   const hit=expected[i],gpu=actual[i],material=hit?.material||0;
   if(!gpu||gpu.exhausted||gpu.material!==material||(material&&Math.abs(hit.distance-gpu.distance)>.001))failures.push({ray:i,...rays[i],expected:hit,actual:gpu});
  }
  runs.push({mode,rays:rays.length,passed:rays.length-failures.length,failures});
 }
 return {schema:'hyperbrick-gpu-ground-oracle-v1',at:new Date().toISOString(),backend:renderer.stats.backend,adapter:renderer.stats.adapter,canonicalHash:world.hash(true),worldRevision:snapshot.revision,scope:'96 axis, downward and seeded oblique rays around the camera and across the world, up to 24 metres. Independent cell DDA reads canonical Rust materials, excluding crops and the ten exact scene regions drawn in separate passes. No complete-scene image or hardware-performance claim.',toleranceMeters:.001,passed:runs.every(r=>!r.failures.length),runs};
}

/** Differential check against Rust canonical data for the active terrain path. */
export async function verifyGpuRays({world,renderer,snapshot,camera}){
 if(typeof renderer.traceRays!=='function')throw Error('This renderer does not expose the ray verification fixture.');
 if(snapshot.groundProfile)return verifyGround({world,renderer,snapshot,camera});
 const level=snapshot.levels[0],lo=level.originCells.map(v=>v*.025),hi=lo.map((v,i)=>v+level.dims[i]*.025*level.step);
 if(level.step!==1)throw Error('Canonical comparison requires a 25 mm finest level.');
 const rays=[],expected=[];let seed=0x13579bdf;
 const rand=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;};
 for(let i=0;i<96;i++){
  const origin=lo.map((v,a)=>v+.07+rand()*(hi[a]-v-.14));
  let dir=i<6?Array.from({length:3},(_,a)=>a===Math.floor(i/2)?(i%2?1:-1):0):i<48?[0,-1,0]:[rand()*2-1,rand()*2-1,rand()*2-1];
  const norm=Math.hypot(...dir);dir=dir.map(v=>v/norm);
  let exit=Infinity;for(let a=0;a<3;a++)if(Math.abs(dir[a])>1e-9)exit=Math.min(exit,((dir[a]>0?hi[a]:lo[a])-origin[a])/dir[a]);
  const maxDistance=Math.max(.001,exit-.001);rays.push({origin,dir,maxDistance});expected.push(world.raycast(origin,dir,maxDistance));
 }
 const runs=[];
 for(const mode of ['hierarchical','dda']){
  const gpu=await renderer.traceRays(rays,{mode,maxSteps:2048});const failures=[];
  for(let i=0;i<rays.length;i++){
   const a=expected[i],b=gpu[i],mat=a?.material||0;
   if(!b||b.exhausted||b.material!==mat||(mat&&Math.abs(a.distance-b.distance)>.0015))failures.push({ray:i,origin:rays[i].origin,dir:rays[i].dir,maxDistance:rays[i].maxDistance,expected:a,actual:b});
  }
  runs.push({mode,rays:rays.length,passed:rays.length-failures.length,failures});
 }
 return {schema:'hyperbrick-gpu-oracle-v1',at:new Date().toISOString(),backend:renderer.stats.backend,adapter:renderer.stats.adapter,canonicalHash:world.hash(true),worldRevision:snapshot.revision,scope:'96 axis and seeded random rays per architecture, clipped strictly inside the exact 25 mm resident level. No coarse LOD or sustained performance claim.',toleranceMeters:.0015,passed:runs.every(r=>!r.failures.length),runs};
}
