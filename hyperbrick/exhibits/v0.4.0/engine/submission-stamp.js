// A captured lower bound for component validity, never a read of later mutable
// upload stats. Application latency samples can retain this across completion.
export function captureSubmission(renderer) {
  const s=renderer.stats,terrainRevision=s.worldRevision||0,nearPlantRevision=Math.max(s.nearPlantValidThroughRevision||0,s.visiblePlantRevision??terrainRevision);
  const fieldRevision=s.fieldDescriptorBytes?Math.max(s.fieldValidThroughRevision||0,s.fieldRevision||0):terrainRevision;
  const structureRevision=s.protectedStructureProfile?Math.max(s.structureValidThroughRevision||0,s.structureRevision||0):terrainRevision;
  const groundRevision=s.exactGroundProfile?Math.max(s.groundValidThroughRevision||0,s.groundRevision||0):terrainRevision;
  const stamp=Object.freeze({frame:renderer.frame,cacheEpoch:renderer.cacheEpoch??0,terrainRevision,nearPlantRevision,fieldRevision,structureRevision,groundRevision,
    validThroughRevision:Math.min(terrainRevision,nearPlantRevision,fieldRevision,structureRevision,groundRevision)});
  renderer.lastSubmission=stamp;s.lastSubmission=stamp;return stamp;
}
export function acceptWorldUpload(renderer,snapshot){const epoch=snapshot.cacheEpoch??0;if(renderer.cacheEpoch!==undefined&&(epoch<renderer.cacheEpoch||(epoch===renderer.cacheEpoch&&snapshot.revision<(renderer.stats.worldRevision||0))))return false;if(epoch!==renderer.cacheEpoch){renderer.stats.nearPlantValidThroughRevision=0;renderer.stats.fieldValidThroughRevision=0;renderer.stats.structureValidThroughRevision=0;renderer.stats.groundValidThroughRevision=0;}renderer.cacheEpoch=epoch;return true;}
export function acknowledgeWorldComponents(renderer,snapshot){const s=renderer.stats;s.nearPlantValidThroughRevision=Math.max(s.nearPlantValidThroughRevision||0,snapshot.revision);s.fieldValidThroughRevision=Math.max(s.fieldValidThroughRevision||0,snapshot.revision);s.structureValidThroughRevision=Math.max(s.structureValidThroughRevision||0,snapshot.revision);s.groundValidThroughRevision=Math.max(s.groundValidThroughRevision||0,snapshot.revision);}
