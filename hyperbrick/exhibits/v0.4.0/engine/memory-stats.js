// Logical resident spans and API-visible active allocations are separate ledgers.
// Neither is a measurement of browser/driver overhead or physical VRAM use.
export function refreshMemory(renderer, backend) {
  const s=renderer.stats;
  s.geometryBytes=['terrainBytes','plantBytes','fieldDescriptorBytes','plantTemplateBytes','fieldExceptionBytes','structureBytes','nearMaskBytes','groundFieldBytes','groundBoundsBytes','groundDirectoryBytes','groundPayloadBytes','groundInfoBytes'].reduce((n,k)=>n+(s[k]||0),0);
  s.bufferBytes=s.geometryBytes+(s.debrisBytes||0)+(s.propBytes||0)+(backend==='WebGPU'?432:0);
  s.presentationComparisonCacheBytes=(renderer.propsUploadCache?.data.byteLength||0)+(renderer.debrisUploadCache?.data.byteLength||0);
  if(backend==='WebGPU') {
    s.activeBufferAllocationBytes=['headerBuffer','payloadBuffer','plantBuffer','fieldBuffer','templateBuffer','fieldExceptionBuffer','structureBuffer','nearMaskBuffer','propsBuffer','debrisBuffer','uniform','queryResolve','queryRead','groundFieldBuffer','groundBoundsBuffer','groundDirectoryBuffer','groundPayloadABuffer','groundPayloadBBuffer','groundInfoBuffer'].reduce((n,k)=>n+(renderer[k]?.size||0),0);
    s.memoryAccounting='Logical resident buffer spans; API-visible active GPUBuffer allocation separately. Render textures use declared format-size estimates. Retired/in-flight allocations and driver/VRAM overhead are not measured.';
  } else if(backend==='WebGL2') {
    s.activeBufferAllocationBytes=['debris','plant','props','fieldException','structure'].reduce((n,k)=>n+(renderer[k+'Capacity']||(renderer[k+'Buffer']?(k==='debris'?64:32):0)),0);
    s.activeIntegerTextureBytes=['headerTexture','payloadTexture','fieldTexture','templateTexture','nearMaskTexture','groundFieldTexture','groundBoundsTexture','groundDirectoryTexture','groundPayloadATexture','groundPayloadBTexture'].reduce((n,k)=>n+(renderer[k]?.bytes||0),0);
    s.memoryAccounting='Logical resident spans include integer-texture row padding; active GL buffer/texture allocations separately. Driver/VRAM overhead and pending-deletion resources are not measured.';
  } else {
    s.trackedJsArrayCapacityBytes=(renderer.plantAtlas?.data?.byteLength||0)+(renderer.nearMask?.byteLength||0)+(renderer.fieldAtlas?.data?.byteLength||0)+(renderer.fieldAtlas?.templates?.byteLength||0)+(renderer.fieldAtlas?.exceptions?.data?.byteLength||0)+(renderer.structureAtlas?.atlas?.data?.byteLength||0)+(renderer.pendingProps?.byteLength||0)+(renderer.pendingDebris?.byteLength||0)+(renderer.lastPixels?.data?.byteLength||0)+(renderer.groundAtlas?.field?.byteLength||0)+(renderer.groundAtlas?.bounds?.data?.byteLength||0)+(renderer.groundAtlas?.table?.byteLength||0)+(renderer.groundAtlas?.payload?.byteLength||0)+(renderer.groundAtlas?.info?.byteLength||0);
    s.trackedCpuBackingBytes=(s.wasmMemoryBytes||0)+s.trackedJsArrayCapacityBytes;
    s.memoryAccounting='Logical resident geometry/debris/prop spans; separate full WASM memory and named retained JS-array capacities. Do not add logical spans to backing totals. Canvas/browser overhead and transient transfer copies are not measured.';
  }
}
