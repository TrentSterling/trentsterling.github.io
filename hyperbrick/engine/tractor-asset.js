// The body stays in its own 25 mm canonical Rust lattice while the vehicle
// moves. Merged render boxes, tool hits and persisted damage share that lattice.
const geometry = new WeakMap();
const poses = new WeakMap();
const BASE = 1048576;
const clamp = (v,a,b) => Math.max(a,Math.min(b,v));
export function tractorTransform(tractor) {
  const yaw = ((Math.round(tractor.yaw*1024/(2*Math.PI))%1024)+1024)%1024;
  const pitch = clamp(Math.round(-(tractor.pitch||0)*128/Math.PI)+32,0,63);
  const roll = clamp(Math.round((tractor.roll||0)*128/Math.PI)+32,0,63);
  const encoded = yaw | (pitch<<10) | (roll<<16);
  const a=yaw*2*Math.PI/1024, b=(pitch-32)*Math.PI/128, c=(roll-32)*Math.PI/128;
  const sy=Math.sin(a),cy=Math.cos(a),sp=Math.sin(b),cp=Math.cos(b),sr=Math.sin(c),cr=Math.cos(c);
  // R_y R_x R_z; identical order and quantization in all three render paths.
  const rotate=([x,y,z])=>{const rx=cr*x-sr*y,ry=sr*x+cr*y;const py=cp*ry-sp*z,pz=sp*ry+cp*z;return[cy*rx+sy*pz,py,-sy*rx+cy*pz];};
  const inverse=([x,y,z])=>{const rx=cy*x-sy*z,rz=sy*x+cy*z;const py=cp*y+sp*rz,pz=-sp*y+cp*rz;return[cr*rx+sr*py,-sr*rx+cr*py,pz];};
  return {id:-(BASE+encoded),rotate,inverse,
    point:p=>rotate(p).map((v,i)=>v+tractor.position[i]),
    local:p=>inverse(p.map((v,i)=>v-tractor.position[i]))};
}
function currentTransform(tractor) {
  const cached=poses.get(tractor),p=tractor.position;
  if(cached&&cached.x===p[0]&&cached.y===p[1]&&cached.z===p[2]&&cached.yaw===tractor.yaw&&cached.pitch===tractor.pitch&&cached.roll===tractor.roll)return cached.transform;
  const transform=tractorTransform(tractor);
  poses.set(tractor,{x:p[0],y:p[1],z:p[2],yaw:tractor.yaw,pitch:tractor.pitch,roll:tractor.roll,transform});
  return transform;
}
// Player collision reads the same local cells as editing. The broad phase only
// skips points outside the complete rotated body, including the mower.
export function tractorMaterialAt(world,tractor,point) {
  if(world?.api.core_meta(13)!==3||!world.api.core_tractor_material)return 0;
  if(point.some((v,i)=>Math.abs(v-tractor.position[i])>4.3))return 0;
  const p=currentTransform(tractor).local(point);
  if(p[0]<-3.2||p[0]>=3.2||p[1]<0||p[1]>=2.8||p[2]<-1.6||p[2]>=2.5)return 0;
  return world.api.core_tractor_material(...p.map(v=>Math.floor(v/.025)));
}
export function invalidateTractorGeometry(world) { geometry.delete(world); }
export function tractorGeometry(world) {
  if(!world?.api.core_tractor_prepare||world.api.core_meta(13)!==3)return null;
  const a=world.api,key=`${world.cacheEpoch}/${a.core_tractor_edit_count()}`;
  let cached=geometry.get(world);
  if(cached?.key===key)return cached.records;
  const count=a.core_tractor_prepare();
  const records=new Float32Array(a.memory.buffer,a.core_transfer_ptr(),count*8).slice();
  cached={key,records};geometry.set(world,cached);return records;
}
export function canonicalTractorProps(world,tractor) {
  const records=tractorGeometry(world);if(!records)return null;
  const transform=currentTransform(tractor),objects=[];
  for(let i=0;i<records.length;i+=8)objects.push({position:transform.point([records[i],records[i+1],records[i+2]]),
    size:[records[i+3]*2,records[i+4]*2,records[i+5]*2],material:records[i+6],id:transform.id});
  return objects;
}
export function raycastTractor(world,tractor,origin,direction,maxDistance=12) {
  if(tractor.mounted||world?.api.core_meta(13)!==3||!world.api.core_tractor_raycast)return null;
  const t=currentTransform(tractor),local=t.local(origin),ray=t.inverse(direction),a=world.api;
  if(!a.core_tractor_raycast(...local,...ray,maxDistance))return null;
  const hit=new Float64Array(a.memory.buffer,a.core_hit_ptr(),11).slice();
  return {object:'tractor',cell:Array.from(hit.slice(0,3)),localNormal:Array.from(hit.slice(3,6)),normal:t.rotate(Array.from(hit.slice(3,6))),
    material:hit[6],distance:hit[7],position:t.point(Array.from(hit.slice(8,11)))};
}
export function editTractor(world,cell,radius,material) {
  if(!world.api.core_tractor_brush)throw Error('The current core has no editable tractor.');
  world.checkCommandState();world.api.core_tractor_brush(...cell,radius,material);
  const report=world._report();
  if(report.changed){invalidateTractorGeometry(world);world.cachedHash=null;world.workerNeedsSync='canonical tractor damage';}
  return report;
}
