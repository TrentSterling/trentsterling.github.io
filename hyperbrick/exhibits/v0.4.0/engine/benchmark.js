/* HYPERBRICK fixed-path renderer competition.
 * Timed scope: callback submission plus completion of the submitted GPU queue.
 * This is serialized submitted-frame latency, not RAF FPS or exclusive GPU time.
 */
const clock = () => performance.now();
const percentile = (sorted, q) => {
  if (!sorted.length) return null;
  const index = (sorted.length - 1) * q, lo = Math.floor(index), hi = Math.ceil(index);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (index - lo);
};
export function summariseLatencies(values) {
  const sorted = values.filter(Number.isFinite).slice().sort((a, b) => a - b);
  if (!sorted.length) return { count: 0, meanMs: null, medianMs: null, p95Ms: null, p99Ms: null, worstMs: null, madMs: null };
  const mean = sorted.reduce((sum, x) => sum + x, 0) / sorted.length, median = percentile(sorted, .5);
  const deviation = sorted.map(x => Math.abs(x - median)).sort((a, b) => a - b);
  return { count: sorted.length, meanMs: mean, medianMs: median, p95Ms: percentile(sorted, .95), p99Ms: percentile(sorted, .99), worstMs: sorted.at(-1), madMs: percentile(deviation, .5) };
}
function snapshotStats(renderer) {
  const source = renderer.stats ?? {}, out = {};
  for (const key of ['backend', 'adapter', 'deviceName', 'isFallbackAdapter', 'limits', 'timestampSupported', 'geometryBytes', 'renderBytes', 'bufferBytes', 'debrisBytes', 'heightBoundBytes', 'uploadedBytes', 'levelCount', 'worldRevision', 'width', 'height', 'debrisCount', 'lastError', 'deviceLost']) {
    if (source[key] !== undefined) out[key] = source[key];
  }
  return JSON.parse(JSON.stringify(out, (_, value) => typeof value === 'bigint' ? value.toString() : value));
}
function assertRendererHealthy(renderer) {
  if (renderer.stats?.deviceLost) throw new Error('Benchmark stopped because the GPU device was lost.');
  if (renderer.stats?.lastError) throw new Error(`Benchmark stopped after a renderer error: ${renderer.stats.lastError}`);
}
function compareImages(reference, candidate, tolerance) {
  if (!reference || !candidate) return { status: 'unverified', reason: 'Native pixel readback was unavailable.' };
  if (reference.width !== candidate.width || reference.height !== candidate.height || reference.data.length !== candidate.data.length) return { status: 'failed', reason: 'Compared images have different dimensions.' };
  let changedPixels = 0, sum = 0, max = 0;
  for (let i = 0; i < reference.data.length; i += 4) {
    let pixelMax = 0;
    for (let c = 0; c < 3; c++) { const delta = Math.abs(reference.data[i + c] - candidate.data[i + c]); sum += delta; max = Math.max(max, delta); pixelMax = Math.max(pixelMax, delta); }
    if (pixelMax > tolerance.channelDifference) changedPixels++;
  }
  const pixels = reference.width * reference.height, fraction = changedPixels / pixels;
  return { status: fraction <= tolerance.changedPixelFraction ? 'passed' : 'failed', width: reference.width, height: reference.height, changedPixels, changedPixelFraction: fraction, meanAbsoluteChannelDifference: sum / (pixels * 3), maxChannelDifference: max, tolerance, scope: 'One fixed-camera image comparison; this is not an independent ray oracle or full visual acceptance.' };
}

/** The caller must freeze edits, scene configuration, residency and live simulation.
 * renderFrame receives the same frameIndex/time path for every mode and repetition.
 * Optional returned gpuTiming is accepted only when explicitly tagged to that frame/mode.
 */
export async function runBenchmark({ renderer, renderFrame, frames = 120, width = 960, height = 540, modes = ['hierarchical', 'dda'], onProgress, metadata = {}, signal, warmupFrames = 8, repetitions = 1, verifyImages = true, imageTolerance = { channelDifference: 2, changedPixelFraction: .001 } } = {}) {
  if (!renderer || typeof renderer.waitForIdle !== 'function' || typeof renderFrame !== 'function') throw new TypeError('Benchmark requires a renderer completion fence and renderFrame callback.');
  if (![frames, width, height, warmupFrames, repetitions].every(Number.isSafeInteger) || frames < 1 || frames > 3600 || width < 1 || height < 1 || warmupFrames < 0 || warmupFrames > 600 || repetitions < 1 || repetitions > 8 || !Array.isArray(modes) || !modes.length || modes.some(x => typeof x !== 'string') || new Set(modes).size !== modes.length) throw new RangeError('Invalid benchmark workload or mode list.');
  const settings = { framesPerRun: frames, width, height, modes: [...modes], warmupFrames, repetitions, timelineFps: 60, verifyImages, imageTolerance, ordering: 'Declared order on even repetitions, reversed order on odd repetitions', timingScope: 'CPU render callback submission plus GPU queue completion, serialized per frame', gpuTimingPolicy: 'Only explicitly frame-and-mode-tagged GPU samples are attached to rows. Asynchronous latest GPU stats are excluded.' };
  const rawRows = [], runs = [], imageChecks = [], modeImages = new Map(), total = frames * modes.length * repetitions;
  const start = clock(), initialStats = snapshotStats(renderer), originalSize = [renderer.width, renderer.height];
  let status = 'complete', error = null, measured = 0;
  const progress = (phase, extra = {}) => onProgress?.({ phase, completedFrames: measured, totalFrames: total, progress: measured / total, elapsedSeconds: (clock() - start) / 1000, ...extra });
  const abort = () => { if (signal?.aborted) { const failure = new Error('Benchmark cancelled; completed samples are retained.'); failure.name = 'AbortError'; throw failure; } };
  try {
    assertRendererHealthy(renderer); abort();
    renderer.resize?.(width, height); await renderer.waitForIdle();
    for (let repetition = 0; repetition < repetitions; repetition++) {
      const order = repetition % 2 ? [...modes].reverse() : [...modes];
      for (const mode of order) {
        abort(); assertRendererHealthy(renderer);
        if (verifyImages && repetition === 0 && typeof renderer.readPixels === 'function') {
          progress('quality-check', { mode, repetition });
          await renderFrame({ frameIndex: 0, time: 0, mode, width, height, phase: 'quality-check' });
          await renderer.waitForIdle();
          const image = await renderer.readPixels();
          if (image.width !== width || image.height !== height) throw new Error('Renderer readback dimensions differ from the benchmark profile.');
          modeImages.set(mode, image);
          if (mode !== modes[0]) imageChecks.push({ referenceMode: modes[0], mode, ...compareImages(modeImages.get(modes[0]), image, imageTolerance) });
        }
        for (let i = 0; i < warmupFrames; i++) {
          abort(); await renderFrame({ frameIndex: i, time: i / 60, mode, width, height, phase: 'warmup' }); await renderer.waitForIdle();
          progress('warmup', { mode, repetition, warmupFrame: i + 1, warmupFrames });
        }
        const runStart = rawRows.length, before = snapshotStats(renderer);
        for (let i = 0; i < frames; i++) {
          abort(); assertRendererHealthy(renderer);
          const frameStart = clock();
          const returned = await renderFrame({ frameIndex: i, time: i / 60, mode, width, height, phase: 'measure' });
          await renderer.waitForIdle();
          const wallMs = clock() - frameStart;
          assertRendererHealthy(renderer);
          const gpu = returned?.gpuTiming;
          const associated = gpu && gpu.frameIndex === i && gpu.mode === mode && Number.isFinite(gpu.ms) && gpu.ms >= 0;
          rawRows.push({ runIndex: runs.length, repetition, mode, frameIndex: i, time: i / 60, submittedFrameLatencyMs: wallMs, gpuTraceMs: associated ? gpu.ms : null, gpuTimingScope: associated ? gpu.scope ?? 'Explicitly associated GPU sample' : null });
          measured++; progress('measuring', { mode, repetition, frameIndex: i, submittedFrameLatencyMs: wallMs });
        }
        const rows = rawRows.slice(runStart);
        runs.push({ runIndex: runs.length, repetition, mode, complete: rows.length === frames, summary: summariseLatencies(rows.map(row => row.submittedFrameLatencyMs)), gpuSamples: rows.filter(row => row.gpuTraceMs !== null).length, before, after: snapshotStats(renderer) });
      }
    }
  } catch (failure) { status = failure.name === 'AbortError' ? 'cancelled' : 'failed'; error = failure.message; }
  finally {
    modeImages.clear();
    // A partially measured run remains a run, never silently discarded as warmup.
    const represented = runs.reduce((sum, run) => sum + run.summary.count, 0);
    if (represented < rawRows.length) {
      const rows = rawRows.slice(represented), first = rows[0];
      runs.push({ runIndex: first.runIndex, repetition: first.repetition, mode: first.mode, complete: false, summary: summariseLatencies(rows.map(row => row.submittedFrameLatencyMs)), gpuSamples: rows.filter(row => row.gpuTraceMs !== null).length, after: snapshotStats(renderer) });
    }
    if (originalSize.every(x => Number.isFinite(x) && x > 0)) { try { renderer.resize?.(...originalSize); await renderer.waitForIdle(); } catch (failure) { status = 'failed'; error ??= `Could not restore render dimensions: ${failure.message}`; } }
  }
  const summaries = modes.map(mode => ({ mode, ...summariseLatencies(rawRows.filter(row => row.mode === mode).map(row => row.submittedFrameLatencyMs)) }));
  const qualityVerified = modes.length < 2 || (imageChecks.length === modes.length - 1 && imageChecks.every(check => check.status === 'passed'));
  const completeRuns = status === 'complete' && rawRows.length === total;
  const comparison = { status: 'inconclusive', winner: null, candidateLead: null, reason: 'A benchmark receipt is evidence for repeated comparisons, not a universal architecture winner.', qualityVerified };
  if (!completeRuns) comparison.reason = 'Incomplete or failed workload; completed raw samples are retained without a winner.';
  else if (!qualityVerified) comparison.reason = 'Equal-quality image check is missing or failed; timings cannot establish an architecture winner.';
  else if (summaries.length >= 2) {
    const sorted = summaries.slice().sort((a, b) => a.medianMs - b.medianMs), first = sorted[0], second = sorted[1];
    const gap = second.medianMs - first.medianMs, margin = second.medianMs > 0 ? gap / second.medianMs : 0;
    const variability = 2 * Math.max(first.madMs, second.madMs);
    comparison.relativeMedianGap = margin; comparison.absoluteMedianGapMs = gap; comparison.dispersionThresholdMs = variability;
    if (margin >= .10 && gap > variability) {
      comparison.status = 'repeat-needed'; comparison.candidateLead = first.mode;
      comparison.reason = 'A candidate exceeds the 10% useful-margin and observed dispersion checks. Repeat counterbalanced runs and verify held-out correctness before selecting a winner.';
    } else comparison.reason = 'Difference is below the useful margin or comparable to observed frame variability.';
  }
  const receipt = { schema: 'hyperbrick-benchmark/1', status, error, settings, metadata, createdAt: new Date().toISOString(), elapsedWallSeconds: (clock() - start) / 1000, measuredFrames: rawRows.length, expectedFrames: total, initialRendererStats: initialStats, finalRendererStats: snapshotStats(renderer), imageChecks, rawRows, runs, summaries, comparison, limitations: ['Serialized completion latency is not real-time frame pacing or FPS.', 'Short browser trials do not qualify the RTX 5070 or sustained thermal gates.', 'Reported resource counters describe the renderer allocations they track; they are not a complete browser/process memory census.', 'One fixed-camera image comparison does not replace canonical CPU ray/edit oracles.'] };
  progress(status, { receipt }); return receipt;
}

export function benchmarkCsv(receipt) {
  const fields = ['runIndex', 'repetition', 'mode', 'frameIndex', 'time', 'submittedFrameLatencyMs', 'gpuTraceMs'];
  const csv = value => value == null ? '' : '"' + String(value).replaceAll('"', '""') + '"';
  return fields.join(',') + '\n' + receipt.rawRows.map(row => fields.map(key => csv(row[key])).join(',')).join('\n') + '\n';
}
