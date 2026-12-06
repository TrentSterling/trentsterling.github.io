/* HYPERBRICK offline capture. Fixed timeline, bounded queues, resumable encoded frames.
 * WebCodecs: https://www.w3.org/TR/webcodecs/
 * WebM: https://www.webmproject.org/docs/container/
 * This scheduler never reads elapsed wall time to select a simulation timestamp.
 */
const MiB = 1024 * 1024;
const utf8 = new TextEncoder();
const u8 = value => value instanceof Uint8Array ? value : new Uint8Array(value);
const concat = arrays => {
  const out = new Uint8Array(arrays.reduce((sum, a) => sum + a.length, 0));
  let at = 0; for (const a of arrays) { out.set(a, at); at += a.length; } return out;
};
function numberBytes(value) {
  let n = BigInt(Math.trunc(value)), bytes = [];
  do { bytes.unshift(Number(n & 255n)); n >>= 8n; } while (n); return Uint8Array.from(bytes);
}
function vint(value) {
  const n = BigInt(value);
  for (let length = 1; length <= 8; length++) {
    if (n < (1n << BigInt(length * 7)) - 1n) {
      const bytes = new Uint8Array(length); let x = n;
      for (let i = length - 1; i >= 0; i--) { bytes[i] = Number(x & 255n); x >>= 8n; }
      bytes[0] |= 1 << (8 - length); return bytes;
    }
  }
  throw new RangeError('EBML element exceeds supported size');
}
function ebml(id, value) {
  const data = Array.isArray(value) ? concat(value) : typeof value === 'string' ? utf8.encode(value) : typeof value === 'number' ? numberBytes(value) : value;
  return concat([numberBytes(id), vint(data.length), data]);
}
function f64(value) { const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, value); return b; }

/** A frame-per-cluster layout retains WebCodecs microsecond timestamps exactly.
 * The modest container overhead avoids signed 16-bit relative-time overflow.
 * packets must be in decode/presentation order; this pipeline uses realtime-mode VP9.
 */
export function packWebM(packets, { width, height, fps = 60, codecId = 'V_VP9' }) {
  if (!packets.length) throw new Error('There are no completed frames to export.');
  let last = -1;
  for (const p of packets) {
    if (!Number.isSafeInteger(p.timestamp) || p.timestamp <= last) throw new Error('Encoded timestamps are duplicated or out of order.');
    last = p.timestamp;
  }
  if (!packets[0].key) throw new Error('The first encoded frame must be a key frame.');
  const header = ebml(0x1a45dfa3, [ebml(0x4286, 1), ebml(0x42f7, 1), ebml(0x42f2, 4), ebml(0x42f3, 8), ebml(0x4282, 'webm'), ebml(0x4287, 4), ebml(0x4285, 2)]);
  const durationUs = packets.at(-1).timestamp + packets.at(-1).duration;
  const info = ebml(0x1549a966, [ebml(0x2ad7b1, 1000), ebml(0x4d80, 'HYPERBRICK'), ebml(0x5741, 'HYPERBRICK offline capture'), ebml(0x4489, f64(durationUs))]);
  const track = ebml(0x1654ae6b, [ebml(0xae, [ebml(0xd7, 1), ebml(0x73c5, 1), ebml(0x83, 1), ebml(0x9c, 0), ebml(0x86, codecId), ebml(0x23e383, Math.round(1e9 / fps)), ebml(0xe0, [ebml(0xb0, width), ebml(0xba, height)])])]);
  const clusters = [], cues = []; let position = info.length + track.length;
  for (const p of packets) {
    const block = concat([new Uint8Array([0x81, 0, 0, p.key ? 0x80 : 0]), u8(p.data)]);
    const cluster = ebml(0x1f43b675, [ebml(0xe7, p.timestamp), ebml(0xa3, block)]);
    if (p.key) cues.push(ebml(0xbb, [ebml(0xb3, p.timestamp), ebml(0xb7, [ebml(0xf7, 1), ebml(0xf1, position)])]));
    clusters.push(cluster); position += cluster.length;
  }
  const body = [info, track, ...clusters, ebml(0x1c53bb6b, cues)];
  const size = body.reduce((sum, part) => sum + part.length, 0);
  return new Blob([header, numberBytes(0x18538067), vint(size), ...body], { type: 'video/webm' });
}

let crcTable;
export function crc32(bytes) {
  if (!crcTable) crcTable = Uint32Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  let c = 0xffffffff; for (const b of bytes) c = crcTable[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0;
}
/** Store-only ZIP. PNGs are already compressed. No data descriptors or ZIP64 ambiguity. */
export function packZip(files) {
  const local = [], central = []; let offset = 0;
  for (const { name, data: input } of files) {
    const nameBytes = utf8.encode(name), data = u8(input), crc = crc32(data);
    const head = new Uint8Array(30 + nameBytes.length), h = new DataView(head.buffer);
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x800, true);
    h.setUint32(14, crc, true); h.setUint32(18, data.length, true); h.setUint32(22, data.length, true); h.setUint16(26, nameBytes.length, true); head.set(nameBytes, 30);
    const directory = new Uint8Array(46 + nameBytes.length), d = new DataView(directory.buffer);
    d.setUint32(0, 0x02014b50, true); d.setUint16(4, 20, true); d.setUint16(6, 20, true); d.setUint16(8, 0x800, true);
    d.setUint32(16, crc, true); d.setUint32(20, data.length, true); d.setUint32(24, data.length, true); d.setUint16(28, nameBytes.length, true); d.setUint32(42, offset, true); directory.set(nameBytes, 46);
    local.push(head, data); central.push(directory); offset += head.length + data.length;
    if (offset > 0xffffffff) throw new RangeError('Frame archive exceeds ZIP32 capacity.');
  }
  if (files.length > 65535) throw new RangeError('Too many files in frame archive.');
  const directorySize = central.reduce((sum, b) => sum + b.length, 0), tail = new Uint8Array(22), t = new DataView(tail.buffer);
  t.setUint32(0, 0x06054b50, true); t.setUint16(8, files.length, true); t.setUint16(10, files.length, true); t.setUint32(12, directorySize, true); t.setUint32(16, offset, true);
  return new Blob([...local, ...central, tail], { type: 'application/zip' });
}

export function frameTime(index, fps) {
  const timestamp = Math.round(index * 1e6 / fps);
  return { time: index / fps, timestamp, duration: Math.round((index + 1) * 1e6 / fps) - timestamp };
}
function radicalInverse(i, base) { let result = 0, fraction = 1 / base; while (i > 0) { result += fraction * (i % base); i = Math.floor(i / base); fraction /= base; } return result; }
function jsonBlob(value) { return new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }); }
async function hashBytes(bytes) {
  if (globalThis.crypto?.subtle) return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(x => x.toString(16).padStart(2, '0')).join('');
  return `crc32:${crc32(bytes).toString(16).padStart(8, '0')}`;
}
function openCaptureDatabase() {
  return new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) { reject(new Error('IndexedDB unavailable')); return; }
    const req = indexedDB.open('hyperbrick-cinema-v1', 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('sessions', { keyPath: 'id' });
      db.createObjectStore('frames', { keyPath: ['session', 'index'] });
    };
    req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
  });
}
function databaseWrite(db, store, value) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite'); tx.objectStore(store).put(value);
    tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error || new Error('Checkpoint transaction aborted'));
  });
}
function databaseGet(db, store, key) {
  return new Promise((resolve, reject) => {
    const req = db.transaction(store).objectStore(store).get(key);
    req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
  });
}
function databaseFrames(db, id) {
  return new Promise((resolve, reject) => {
    const req = db.transaction('frames').objectStore('frames').getAll(IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]));
    req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
  });
}
function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stableJson(value[key])).join(',') + '}';
}

export class CinemaCapture {
  constructor() { this.running = false; this.cancelled = false; this.sessionId = null; }
  cancel() { this.cancelled = true; }
  static async listSessions() {
    const db = await openCaptureDatabase();
    try {
      return await new Promise((resolve, reject) => {
        const req = db.transaction('sessions').objectStore('sessions').getAll();
        req.onsuccess = () => resolve(req.result.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))); req.onerror = () => reject(req.error);
      });
    } finally { db.close(); }
  }
  static async deleteSession(id) {
    const db = await openCaptureDatabase();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(['sessions', 'frames'], 'readwrite');
        tx.objectStore('sessions').delete(id); tx.objectStore('frames').delete(IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]));
        tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
      });
    } finally { db.close(); }
  }
  async run(options = {}) {
    if (this.running) throw new Error('A capture is already running.');
    const width = Math.trunc(options.width ?? 3840), height = Math.trunc(options.height ?? 2160), fps = Number(options.fps ?? 60);
    const duration = Number(options.duration ?? 10), samples = Math.trunc(options.samples ?? 1), total = Math.round(duration * fps);
    const format = options.format ?? 'webm', maxEncodedBytes = options.maxEncodedBytes ?? 256 * MiB;
    if (![width, height, fps, duration, samples].every(Number.isFinite) || width < 2 || height < 2 || width > 8192 || height > 8192 || fps <= 0 || fps > 120 || total < 1 || total > 7200 || samples < 1 || samples > 64) throw new RangeError('Capture dimensions, frame count or sample count are outside the supported bounds.');
    if (!['webm', 'frames'].includes(format)) throw new Error('Choose webm or frames capture.');
    if (typeof options.renderFrame !== 'function') throw new TypeError('Capture requires a renderFrame callback.');
    const rawBytes = width * height * 4;
    const estimatedWorkingBytes = rawBytes * (samples > 1 ? 6 : 2);
    if (estimatedWorkingBytes > (options.maxWorkingBytes ?? 512 * MiB)) throw new RangeError('The requested capture exceeds its CPU frame-working-set cap.');
    if (format === 'webm' && (!globalThis.VideoEncoder || !globalThis.VideoFrame)) throw new Error('This browser does not expose WebCodecs video encoding. Choose PNG frame archive instead; realtime recording is not substituted.');
    const started = performance.now(); this.running = true; this.cancelled = false;
    const id = options.resumeSessionId ?? globalThis.crypto?.randomUUID?.() ?? `capture-${Date.now()}`;
    this.sessionId = id;
    const contract = { width, height, fps, totalFrames: total, samples, format, metadata: options.metadata ?? {} };
    const packets = [], receipts = new Map(); let encodedBytes = 0, db = null, encoder = null, encoderFailure = null, checkpointFailure = null, config = null;
    const writes = new Set(); let completed = 0, error = null, checkpointStatus = options.checkpoint === false ? 'disabled' : 'pending';
    const report = (phase, extra = {}) => options.onProgress?.({ phase, frame: completed, completedFrames: completed, total, totalFrames: total, progress: completed / total, sessionId: id, elapsedSeconds: (performance.now() - started) / 1000, encodedBytes, checkpointStatus, ...extra });
    const savePacket = packet => {
      if (!db || checkpointFailure) return;
      const pending = databaseWrite(db, 'frames', { ...packet, session: id }).catch(e => { checkpointFailure = e; checkpointStatus = 'failed'; }).finally(() => writes.delete(pending));
      writes.add(pending);
    };
    let session;
    try {
      if (options.checkpoint !== false) {
        try { db = await openCaptureDatabase(); checkpointStatus = 'enabled'; }
        catch (e) { checkpointStatus = `unavailable: ${e.message}`; if (options.resumeSessionId) throw new Error('The saved capture cannot be resumed without its IndexedDB checkpoint.'); }
      }
      if (options.resumeSessionId) {
        session = await databaseGet(db, 'sessions', id);
        if (!session || stableJson(session.contract) !== stableJson(contract)) throw new Error('Resume rejected: capture settings or world metadata do not match the saved session.');
        const saved = (await databaseFrames(db, id)).sort((a, b) => a.index - b.index);
        for (const packet of saved) {
          if (packet.index !== packets.length) break;
          if (packet.timestamp !== frameTime(packet.index, fps).timestamp) throw new Error('Resume rejected: a saved frame has an invalid timestamp.');
          packets.push(packet); receipts.set(packet.index, { index: packet.index, timestampUs: packet.timestamp, durationUs: packet.duration, sha256: packet.sha256 }); encodedBytes += packet.data.byteLength;
        }
        completed = packets.length;
      } else session = { id, contract, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), completedFrames: 0, status: 'rendering' };
      if (db) await databaseWrite(db, 'sessions', { ...session, updatedAt: new Date().toISOString(), status: 'rendering', completedFrames: completed });
      if (encodedBytes > maxEncodedBytes) throw new Error('Saved capture exceeds the configured encoded-memory cap.');
      if (format === 'webm') {
        const candidate = { codec: 'vp09.00.51.08', width, height, bitrate: options.bitrate ?? Math.max(4_000_000, Math.min(60_000_000, Math.round(width * height * fps * .065))), framerate: fps, latencyMode: 'realtime', hardwareAcceleration: 'no-preference', alpha: 'discard' };
        const support = await VideoEncoder.isConfigSupported(candidate);
        if (!support.supported) throw new Error('VP9 encoding at this resolution is unavailable. Choose PNG frame archive or a supported capture resolution.');
        config = support.config;
        encoder = new VideoEncoder({
          output: chunk => {
            try {
              const index = Math.round(chunk.timestamp * fps / 1e6), receipt = receipts.get(index);
              if (!receipt || index !== packets.length) throw new Error('Encoder returned a missing, duplicate or reordered output frame.');
              if (encodedBytes + chunk.byteLength > maxEncodedBytes) throw new Error('Encoded capture reached its memory cap. The completed prefix is preserved.');
              const bytes = new Uint8Array(chunk.byteLength); chunk.copyTo(bytes);
              const packet = { index, timestamp: chunk.timestamp, duration: receipt.durationUs, key: chunk.type === 'key', data: bytes, sha256: receipt.sha256 };
              packets.push(packet); encodedBytes += bytes.length; savePacket(packet);
            } catch (e) { encoderFailure ??= e; }
          },
          error: e => { encoderFailure ??= e; }
        });
        encoder.configure(config);
      }
      const resumeStart = completed;
      let accumulator = samples > 1 ? new Uint32Array(rawBytes) : null;
      for (let index = resumeStart; index < total; index++) {
        if (this.cancelled || encoderFailure || checkpointFailure) break;
        const timing = frameTime(index, fps); let frameBytes;
        if (accumulator) accumulator.fill(0);
        for (let sample = 0; sample < samples; sample++) {
          if (this.cancelled) break;
          const jitter = samples === 1 ? [0, 0] : [radicalInverse(sample + 1, 2) - .5, radicalInverse(sample + 1, 3) - .5];
          const frame = await options.renderFrame({ time: timing.time, frameIndex: index, width, height, sampleIndex: sample, sampleCount: samples, jitter });
          frameBytes = u8(frame?.data ?? frame);
          if (frameBytes.byteLength !== rawBytes || (frame?.width !== undefined && (frame.width !== width || frame.height !== height))) throw new Error('Renderer returned the wrong native frame dimensions.');
          if (accumulator) for (let p = 0; p < rawBytes; p++) accumulator[p] += frameBytes[p];
          report('rendering', { frameIndex: index, sampleIndex: sample, sampleCount: samples, timelineSeconds: timing.time });
        }
        if (this.cancelled) break;
        if (accumulator) { frameBytes = new Uint8Array(rawBytes); for (let p = 0; p < rawBytes; p++) frameBytes[p] = Math.round(accumulator[p] / samples); }
        const sha256 = await hashBytes(frameBytes);
        receipts.set(index, { index, timestampUs: timing.timestamp, durationUs: timing.duration, sha256 });
        if (encoder) {
          const frame = new VideoFrame(frameBytes, { format: 'RGBA', codedWidth: width, codedHeight: height, timestamp: timing.timestamp, duration: timing.duration, colorSpace: { primaries: 'bt709', transfer: 'iec61966-2-1', matrix: 'rgb', fullRange: true } });
          try { encoder.encode(frame, { keyFrame: index === resumeStart || index % Math.max(1, Math.round(fps)) === 0 }); } finally { frame.close(); }
          // Flush at most three queued inputs. Rendering is offline, so backpressure is safe.
          if (encoder.encodeQueueSize >= 3) await encoder.flush();
        } else {
          const png = await rgbaToPng(frameBytes, width, height), data = new Uint8Array(await png.arrayBuffer());
          if (encodedBytes + data.length > maxEncodedBytes) { error = 'Frame archive reached its memory cap. The completed prefix is preserved.'; break; }
          const packet = { index, timestamp: timing.timestamp, duration: timing.duration, key: true, data, sha256 };
          packets.push(packet); encodedBytes += data.length; savePacket(packet);
        }
        completed = index + 1;
        if (writes.size >= 3) await Promise.all(writes);
        report('rendering', { timelineSeconds: completed / fps });
        // Yield after a completed frame; wall time never enters the timeline.
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      if (encoder && encoder.state === 'configured') { report('encoding'); await encoder.flush(); }
      await Promise.all(writes);
      if (encoderFailure) error = encoderFailure.message;
      if (checkpointFailure) error = `Checkpoint failed: ${checkpointFailure.message}. Completed in-memory frames remain exportable.`;
    } catch (e) { error = e.message ?? String(e); }
    finally {
      if (encoder && encoder.state !== 'closed') { try { await encoder.flush(); } catch {} try { encoder.close(); } catch {} }
      await Promise.all(writes);
    }
    completed = packets.length;
    const complete = completed === total && !error && !this.cancelled;
    const manifest = {
      schema: 'hyperbrick-capture/1', sessionId: id, status: complete ? 'complete' : this.cancelled ? 'cancelled' : 'partial', error,
      nativeWidth: width, nativeHeight: height, upscaled: false, outputFps: fps, requestedDurationSeconds: duration,
      requestedFrames: total, completedFrames: completed, outputDurationSeconds: completed / fps, samplesPerFrame: samples,
      timelineRule: 'Frame n is evaluated at n/outputFps. Spatial samples do not advance simulation time.',
      sampling: samples === 1 ? 'one unjittered sample' : 'deterministic Halton spatial jitter; RGBA output average',
      format, codec: config?.codec ?? 'PNG', encoderConfiguration: config, encodedBytes, estimatedCpuFrameWorkingBytes: estimatedWorkingBytes,
      workingEstimateScope: 'RGBA input/accumulation arrays only. Renderer resources, bounded codec internals, encoded packets and container assembly are additional allocations.',
      encoderLatencyModeNote: 'The codec realtime setting bounds frame reordering and queue latency. It does not select wall-clock recording; every frame is rendered offline at its fixed timestamp.',
      elapsedWallSeconds: (performance.now() - started) / 1000, checkpointStatus,
      frameHashesDescribe: 'Uncompressed RGBA renderer output before lossy video encoding', metadata: options.metadata ?? {},
      frames: packets.map(packet => receipts.get(packet.index) ?? { index: packet.index, timestampUs: packet.timestamp, durationUs: packet.duration, sha256: packet.sha256 })
    };
    if (db) {
      try { await databaseWrite(db, 'sessions', { ...session, updatedAt: new Date().toISOString(), status: manifest.status, completedFrames: completed, manifest }); }
      catch (e) { manifest.checkpointStatus = `failed: ${e.message}`; }
      db.close();
    }
    this.running = false;
    if (!completed) throw new Error(error || 'Capture cancelled before its first completed frame.');
    const manifestBlob = jsonBlob(manifest);
    const blob = format === 'webm' ? packWebM(packets, { width, height, fps }) : packZip([
      ...packets.map(packet => ({ name: `frames/frame-${String(packet.index).padStart(6, '0')}.png`, data: packet.data })),
      { name: 'manifest.json', data: utf8.encode(JSON.stringify(manifest, null, 2)) }
    ]);
    report(complete ? 'complete' : 'partial', { manifest });
    return { blob, filename: `hyperbrick-${width}x${height}-${fps}fps-${complete ? 'complete' : 'partial'}.${format === 'webm' ? 'webm' : 'zip'}`, manifest, manifestBlob };
  }
}

export async function rgbaToPng(data, width, height) {
  const bytes = u8(data);
  if (bytes.length !== width * height * 4) throw new Error('PNG input size does not match dimensions.');
  const canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(width, height) : Object.assign(document.createElement('canvas'), { width, height });
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) throw new Error('Could not allocate the PNG export surface.');
  context.putImageData(new ImageData(new Uint8ClampedArray(bytes.buffer, bytes.byteOffset, bytes.byteLength), width, height), 0, 0);
  if (canvas.convertToBlob) return canvas.convertToBlob({ type: 'image/png' });
  return new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('PNG encoding failed')), 'image/png'));
}

export function downloadCapture(blob, filename) {
  const url = URL.createObjectURL(blob), anchor = document.createElement('a');
  anchor.href = url; anchor.download = filename; document.body.append(anchor); anchor.click(); anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
