// Reproducible inspection views; all are actual live, editable world geometry.
export const FARM_VIEWS = Object.freeze({
  overview:{label:'Farm overview',position:[-15,11,-15],look:[2,1.5,4],referenceSeconds:270},
  wheat:{label:'Wheat and verge',position:[1.1,1.35,1.8],look:[3,1.05,3.8],referenceSeconds:8},
  barn:{label:'Barn construction',position:[2,2.2,3.1],look:[6,2.6,8.3],referenceSeconds:390},
  birch:{label:'Birch branches',position:[-5.2,1.7,2.8],look:[-8.25,3.6,6.5],referenceSeconds:90},
  tractor:{label:'Tractor and cutter',position:[2.1,1.8,1.5],look:[-1.45,1.05,-2],referenceSeconds:395},
  'tractor-sunlit':{label:'Tractor in sunlight',position:[-5.2,1.8,.6],look:[-1.45,1.05,-2],referenceSeconds:395},
  terrain:{label:'Terrain and distant fields',position:[29,4.3,28],look:[60,2.5,58],referenceSeconds:510}
});
export function cameraFromLook(position,look) {
  const delta=look.map((v,i)=>v-position[i]),horizontal=Math.hypot(delta[0],delta[2]);
  return {position:position.slice(),yaw:Math.atan2(delta[0],delta[2]),pitch:Math.atan2(delta[1],horizontal)};
}
