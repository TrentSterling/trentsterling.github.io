// CPU intervals and sampled GPU intervals have different scopes. Keep both
// tagged to the submitted frame; neither is presentation/compositor latency.
export const GPU_FRAME_SCOPE = 'GPU interval from an updated directional shadow pass or terrain-pass start through geometry, contact lighting and final display-pass end; excludes buffer uploads, readback and browser compositor.';
export function recordCpuPhase(renderer, name, started, detail = {}) {
  const phases = renderer.stats.cpuPhases ||= {}, previous = phases[name];
  const lastMs = Math.max(0, performance.now() - started);
  phases[name] = { calls: (previous?.calls || 0) + 1, totalMs: (previous?.totalMs || 0) + lastMs, lastMs, ...detail };
  return lastMs;
}
export function recordGpuTiming(renderer, timing) {
  if (!Number.isFinite(timing.totalMs) || timing.totalMs < 0) throw Error('Invalid complete-frame GPU timestamp interval.');
  for (const key of ['shadowMs','traceMs', 'geometryMs', 'contactMs', 'displayMs']) if (timing[key] != null && (!Number.isFinite(timing[key]) || timing[key] < 0)) throw Error('Invalid GPU pass timestamp interval.');
  const sample = Object.freeze({ ...timing, scope: GPU_FRAME_SCOPE });
  renderer.stats.gpuTiming = sample;
  renderer.stats.gpuMs = sample.totalMs;
  renderer.stats.gpuShadowMs = sample.shadowMs ?? null;
  renderer.stats.gpuTraceMs = sample.traceMs ?? null;
  renderer.stats.gpuGeometryMs = sample.geometryMs ?? null;
  renderer.stats.gpuContactMs = sample.contactMs ?? null;
  renderer.stats.gpuDisplayMs = sample.displayMs ?? null;
  renderer.stats.gpuTimingScope = GPU_FRAME_SCOPE;
  return sample;
}
export function submittedDrawWork(renderer, fullscreenTriangles = 1) {
  const nearBoxSlots = renderer.plantCount || 0, fieldCandidates = renderer.fieldReady ? renderer.stats.fieldSubmittedCandidates || 0 : 0;
  const exceptionBoxSlots = renderer.fieldExceptionCount || 0, structureBoxSlots = renderer.structureCount || 0, propInstances = renderer.propCount || 0, debrisInstances = renderer.debrisCount || 0;
  const debrisVerticesPerInstance = renderer.debrisVertices || 36;
  return Object.freeze({ nearBoxSlots, liveNearBoxes: renderer.stats.plantBoxes || 0, fieldCandidates, exceptionBoxSlots, structureBoxSlots, propInstances, debrisInstances,
    fullscreenTriangles, debrisVerticesPerInstance, shadowSubmittedTriangles: renderer.stats.shadowSubmittedTriangles || 0, submittedTriangles: (renderer.stats.shadowSubmittedTriangles || 0) + 12 * (nearBoxSlots + exceptionBoxSlots + structureBoxSlots + propInstances) + debrisVerticesPerInstance / 3 * debrisInstances + 2 * fieldCandidates + fullscreenTriangles,
    scope: 'Submitted instance/triangle counts include refreshed directional shadow geometry, before vertex culling and depth rejection; material ownership units are separate.' });
}

// An owned, bounded comparison buffer prevents settled parcels and stationary
// props from being resent. It preserves every input float and record order.
export class RecordUploadCache {
  constructor(stride) { this.stride = stride; this.data = new Float32Array(stride); this.words = new Uint32Array(this.data.buffer); this.length = -1; }
  invalidate() { this.length = -1; }
  update(records) {
    if (!(records instanceof Float32Array) || records.length % this.stride) throw Error('Invalid presentation record stride.');
    const length = Math.max(this.stride, records.length), previousLength = this.length;
    if (length > this.data.length) { const data = new Float32Array(2 ** Math.ceil(Math.log2(length))); data.set(this.data); this.data = data; this.words = new Uint32Array(data.buffer); }
    const source = records.length ? records : new Float32Array(this.stride), ranges = [];
    if(previousLength<0){this.data.set(source);this.length=length;return {data:this.data.subarray(0,length),ranges:[[0,length]],records:records.length/this.stride,comparedBytes:0};}
    const words=new Uint32Array(source.buffer,source.byteOffset,source.length);
    let start = -1, end = 0;
    for (let i = 0; i < length; i += this.stride) {
      let changed = previousLength < 0 || i >= previousLength;
      if (!changed) for (let j = 0; j < this.stride; j++) if (this.words[i + j] !== words[i + j]) { changed = true; break; }
      if (changed) { if (start < 0) start = i; end = i + this.stride; }
    }
    // At most one API write per stream. Hundreds of tiny writes can cost more
    // than a bounded contiguous span when many parcels settle together.
    if (start >= 0) { this.data.set(source.subarray(start, end), start); ranges.push([start, end - start]); }
    this.length = length;
    return { data: this.data.subarray(0, length), ranges, records: records.length / this.stride, comparedBytes: source.byteLength };
  }
}
