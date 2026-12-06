// Disposable residency transport. Every material value is authored by Rust.
// Packets contain changed world-keyed bricks and near-plant tiles; neither side
// creates or owns canonical material. A full stream reset follows any lost state.
import {GroundAtlas,validateGroundBaseline} from './ground-atlas.js';
const CELL = .025;
const HEADER_WORDS = 8;
const MAX_BRICKS = 7 * 32 ** 3;
const same = (a, b) => a === b || (!!a && !!b && a.length === b.length && a.every((v, i) => v === b[i]));
const sameBrick = (a, b) => a === b || (a && b && a.mode === b.mode && a.material === b.material && same(a.data, b.data));
const key = (step, x, y, z) => `${step}:${x},${y},${z}`;
const levelKey = l => `${l.step}/${l.originCells.join(',')}/${l.dims.join(',')}`;
const groundPacketValidator=new GroundAtlas();
function validateGroundPacket(packet,previous){
  if(packet.groundProfile!==undefined&&typeof packet.groundProfile!=='boolean')throw Error('Invalid exact-ground profile declaration.');
  const patches=packet.groundPatches||[];if(!Array.isArray(patches)||patches.length>64)throw Error('Invalid exact-ground replacement packet count.');
  if(!packet.groundProfile){if(packet.groundField||patches.length)throw Error('Ground data arrived without its presentation profile.');return null;}
  if(packet.sceneProfile!==true||packet.protectedProfile!==true||!Number.isSafeInteger(packet.cacheEpoch)||packet.cacheEpoch<0||!Number.isInteger(packet.revision)||packet.revision<0||packet.revision>0xffffffff)throw Error('Invalid exact-ground world metadata.');
  if((packet.residency.full||!previous||previous.epoch!==packet.cacheEpoch||previous.side!==packet.stats?.side)&&!packet.groundField)throw Error('Exact-ground residency requires a complete baseline.');
  for(const patch of [packet.groundField,...patches].filter(Boolean)){
    if(patch.side!==packet.stats.side||patch.cacheEpoch!==packet.cacheEpoch||patch.revision!==packet.revision)throw Error('Exact-ground replacement has a stale or mismatched world cursor.');
    groundPacketValidator.validatePatch(patch);
    if(patch===packet.groundField)validateGroundBaseline(patch);else if(patch.field||patch.regions||patch.palette)throw Error('A ground delta cannot replace baseline metadata.');
  }
  return{epoch:packet.cacheEpoch,side:packet.stats.side,revision:packet.revision};
}
export const metadataJsonBytes = value => new TextEncoder().encode(JSON.stringify(value, (_key, v) => ArrayBuffer.isView(v) ? { typedArray: v.constructor.name, byteLength: v.byteLength } : v instanceof ArrayBuffer ? { arrayBufferBytes: v.byteLength } : v)).byteLength;
function eachBrick(level, visit) {
  const [nx, ny, nz] = level.dims.map(v => v / 8), [ox, oy, oz] = level.originCells, stride = level.step * 8;
  for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
    const lo = [ox + x * stride, oy + y * stride, oz + z * stride];
    visit(key(level.step, ...lo), lo, 4 * (x + nx * (y + ny * z)));
  }
}
function validateLevels(levels, groundProfile = false) {
  if (!Array.isArray(levels) || (!levels.length && !groundProfile) || levels.length > 7) throw Error('Invalid streamed clipmap count.');
  let bricks = 0;
  for (const l of levels) {
    if (!l.originCells?.every(v => Number.isInteger(v) && Math.abs(v) <= 1048576)
      || l.originCells.length !== 3 || l.dims?.length !== 3 || !l.dims.every(v => Number.isInteger(v) && v >= 8 && v <= 256 && v % 8 === 0)
      || !Number.isInteger(l.step) || l.step < 1 || l.step > 256 || (l.step & (l.step - 1))) throw Error('Invalid streamed clipmap bounds.');
    bricks += l.dims.reduce((n, v) => n * (v / 8), 1);
  }
  if (bricks > MAX_BRICKS) throw Error('Streamed brick budget exceeded.');
}

export class SnapshotDeltaSender {
  constructor() { this.reset(0); }
  reset(streamId) { this.streamId = streamId; this.index = 0; this.bricks = new Map(); this.tiles = new Map(); this.nearMask = null; this.layoutKey = ''; this.terrainBytes = 0; }
  encode(snapshot, terrainCache) {
    const full = this.index === 0, levels = snapshot.levels.map(({ origin, originCells, dims, step, cellSize }) => ({ origin, originCells, dims, step, cellSize }));
    validateLevels(levels, snapshot.groundProfile);
    const layout = levels.map(levelKey).join('/'), unchangedTerrain = !full && snapshot.terrainLayoutReused && layout === this.layoutKey;
    const live = new Set(), words = [], parts = []; let payloadWords = 0;
    if (!unchangedTerrain) for (const level of levels) eachBrick(level, (id, lo) => {
      const entry = terrainCache.get(id); if (!entry) throw Error(`Missing authored terrain brick ${id}.`);
      live.add(id);
      if (!sameBrick(this.bricks.get(id), entry)) {
        words.push(level.step, ...lo, entry.mode, entry.material, payloadWords, 0);
        if (entry.data) { parts.push(entry.data); payloadWords += entry.data.length; }
      }
      this.bricks.set(id, entry);
    });
    if (!unchangedTerrain) { for (const id of this.bricks.keys()) if (!live.has(id)) this.bricks.delete(id); this.terrainBytes = [...this.bricks.values()].reduce((n,b)=>n+(b.data?.byteLength||0),0); }
    this.layoutKey = layout;
    const headers = new Uint32Array(words), payload = new Uint32Array(payloadWords);
    let offset = 0; for (const part of parts) { payload.set(part, offset); offset += part.length; }
    const patches = [], exited = [], liveTiles = new Set();
    for (const tile of snapshot.nearPlantTiles || []) {
      liveTiles.add(tile.id); const previous = this.tiles.get(tile.id);
      if (!previous || !same(previous.records, tile.records)) patches.push({ id: tile.id, bounds: tile.bounds, records: tile.records.slice() });
      this.tiles.set(tile.id, tile);
    }
    for (const [id, tile] of this.tiles) if (!liveTiles.has(id)) { exited.push({ id, bounds: tile.bounds }); this.tiles.delete(id); }
    let nearMask = null;
    if (snapshot.nearTiles && !same(this.nearMask, snapshot.nearTiles)) { nearMask = snapshot.nearTiles.slice(); this.nearMask = snapshot.nearTiles.slice(); }
    const { levels: _levels, nearPlantTiles: _tiles, nearTiles: _near, ...result } = snapshot;
    const packet = { ...result, levels, residency: { version: 1, streamId: this.streamId, index: ++this.index, full, headers, payload },
      plantTiles: snapshot.nearPlantTiles ? { reset: full, patches, exited, nearMask } : null };
    const transfer = [headers.buffer, payload.buffer];
    if (packet.plants) transfer.push(packet.plants.buffer);
    if (nearMask) transfer.push(nearMask.buffer);
    for (const p of patches) transfer.push(p.records.buffer);
    if (packet.plantField){transfer.push(packet.plantField.data.buffer,packet.plantField.exceptions.buffer);if(packet.plantField.templates)transfer.push(packet.plantField.templates.buffer);}
    for (const p of packet.plantFieldPatches || []) transfer.push(p.data.buffer, p.exceptions.buffer);
    for (const p of [packet.structureBoxes, ...packet.structurePatches || []].filter(Boolean)) transfer.push(p.records.buffer);
    for (const p of [packet.groundField, ...packet.groundPatches || []].filter(Boolean)) {
      transfer.push(p.headers.buffer,p.payload.buffer);
      if(p.field)transfer.push(p.field.buffer,p.regions.buffer,p.palette.buffer);
    }
    return { packet, transfer, counters: {
      terrainDeltaBytes: headers.byteLength + payload.byteLength, changedTerrainBricks: headers.length / HEADER_WORDS,
      nearPlantDeltaBytes: patches.reduce((n, p) => n + p.records.byteLength, 0), changedNearTiles: patches.length, exitedNearTiles: exited.length,
      nearMaskBytes: nearMask?.byteLength || 0, residentTerrainBricks: this.bricks.size, residentNearTiles: this.tiles.size,
      workerRetainedTerrainBytes: this.terrainBytes,
      workerRetainedNearPlantBytes: [...this.tiles.values()].reduce((n, t) => n + t.records.byteLength, 0),
    } };
  }
}

export class SnapshotDeltaReceiver {
  constructor() { this.streamId = 0; this.index = 0; this.bricks = new Map(); this.levels = []; this.nearMask = null; this.tiles = new Map(); this.groundState=null; }
  decode(packet) {
    const r = packet.residency;
    if (!r || r.version !== 1 || !Number.isInteger(r.streamId) || r.streamId < 1 || !Number.isInteger(r.index) || r.index < 1) throw Error('Invalid derived residency protocol.');
    if (r.full ? (r.streamId <= this.streamId || r.index !== 1) : (r.streamId !== this.streamId || r.index !== this.index + 1)) throw Error('Derived residency stream has a gap or stale baseline.');
    const groundState=validateGroundPacket(packet,this.groundState);
    validateLevels(packet.levels, packet.groundProfile);
    if (!(r.headers instanceof Uint32Array) || !(r.payload instanceof Uint32Array) || r.headers.length % HEADER_WORDS || r.headers.length > MAX_BRICKS * HEADER_WORDS || r.payload.length > MAX_BRICKS * 128) throw Error('Invalid derived brick packet.');
    const unchangedTerrain = !r.full && r.headers.length === 0 && r.payload.length === 0 && packet.levels.length === this.levels.length && packet.levels.every((l,i)=>levelKey(l)===levelKey(this.levels[i]));
    const next = unchangedTerrain ? this.bricks : r.full ? new Map() : new Map(this.bricks), changed = new Set(), live = new Set();
    if (!unchangedTerrain) for (const level of packet.levels) eachBrick(level, id => live.add(id));
    for (let i = 0; i < r.headers.length; i += HEADER_WORDS) {
      const [step, x, y, z, mode, material, offset] = Array.from(r.headers.subarray(i, i + HEADER_WORDS)), id = key(step, x | 0, y | 0, z | 0);
      if (!live.has(id) || changed.has(id) || mode > 2 || material > 16 || (mode === 2 && offset + 128 > r.payload.length)) throw Error('Invalid, duplicate or nonresident derived brick.');
      changed.add(id); next.set(id, { mode, material, data: mode === 2 ? r.payload.slice(offset, offset + 128) : null });
    }
    if (!unchangedTerrain) for (const id of next.keys()) if (!live.has(id)) next.delete(id);
    const oldLevels = new Map(this.levels.map(l => [levelKey(l), l])); let reconstructedLevelBytes = 0;
    const levels = unchangedTerrain ? this.levels : packet.levels.map(l => {
      const old = !r.full && oldLevels.get(levelKey(l)); let rebuild = !old, words = 0;
      eachBrick(l, id => { const b = next.get(id); if (!b) throw Error(`Derived brick ${id} needs a full resync.`); if (changed.has(id)) rebuild = true; if (b.data) words += 128; });
      if (!rebuild) return old;
      const headers = new Uint32Array(l.dims.reduce((n, d) => n * d / 8, 1) * 4), payload = new Uint32Array(words); let offset = 0;
      eachBrick(l, (id, _lo, i) => { const b = next.get(id); headers.set([offset, b.mode, b.material, packet.revision], i); if (b.data) { payload.set(b.data, offset); offset += 128; } });
      reconstructedLevelBytes += headers.byteLength + payload.byteLength;
      return { ...l, origin: l.originCells.map(v => v * CELL), cellSize: l.step * CELL, headers, payload };
    });
    const tiles = r.full ? new Map() : new Map(this.tiles); let nearMask = r.full ? null : this.nearMask;
    if (packet.plantTiles) {
      const p = packet.plantTiles, grid = packet.stats.side / 256;
      if (p.reset !== r.full || !Array.isArray(p.patches) || !Array.isArray(p.exited) || p.patches.length > grid * grid || p.exited.length > grid * grid) throw Error('Invalid derived plant tile packet.');
      if (p.nearMask) { if (!(p.nearMask instanceof Uint32Array) || p.nearMask.length !== grid * grid || p.nearMask.some(v => v > 1)) throw Error('Invalid derived plant residency mask.'); nearMask = p.nearMask; }
      if (!nearMask) throw Error('Derived plant tiles require a residency mask baseline.');
      const touched = new Set();
      for (const tile of [...p.exited, ...p.patches]) {
        if (!Number.isInteger(tile.id) || tile.id < 0 || tile.id >= grid * grid || touched.has(tile.id) || tile.bounds?.length !== 4 || !tile.bounds.every(Number.isInteger)) throw Error('Invalid derived plant tile bounds.');
        const x = (tile.id % grid) * 256 - packet.stats.side / 2, z = Math.floor(tile.id / grid) * 256 - packet.stats.side / 2;
        if (!same(tile.bounds, [x, z, x + 256, z + 256])) throw Error('Derived plant tile coordinates do not match its identity.');
        touched.add(tile.id);
      }
      for (const tile of p.exited) { if (nearMask[tile.id] !== 0) throw Error('An exited plant tile is still masked resident.'); tiles.delete(tile.id); }
      for (const tile of p.patches) {
        if (!(tile.records instanceof Float32Array) || tile.records.length % 8 || tile.records.length > 1200000 * 8 || nearMask[tile.id] !== 1) throw Error('Invalid derived plant tile geometry.');
        tiles.set(tile.id, tile.bounds);
      }
      for (let id = 0; id < nearMask.length; id++) if (!!nearMask[id] !== tiles.has(id)) throw Error('Derived near-mask geometry is incomplete.');
    }
    this.bricks = next; this.levels = levels; this.nearMask = nearMask; this.tiles = tiles; this.streamId = r.streamId; this.index = r.index;this.groundState=groundState;
    if (!unchangedTerrain) this.terrainBytes = [...next.values()].reduce((n, b) => n + (b.data?.byteLength || 0), 0) + levels.reduce((n, l) => n + l.headers.byteLength + l.payload.byteLength, 0);
    return { ...packet, residency: { version: r.version, streamId: r.streamId, index: r.index, full: r.full }, levels, nearTiles: nearMask, plantTiles: packet.plantTiles ? { ...packet.plantTiles, nearTiles: nearMask, revision: packet.revision, bounds: packet.plantBounds } : null,
      transport: { ...packet.transport, reconstructedLevelBytes, reconstructedNearPlantBytes: 0, mainRetainedTerrainBytes: this.terrainBytes, mainRetainedNearMaskBytes: nearMask?.byteLength || 0,
        residencyStreamId: r.streamId, residencyIndex: r.index } };
  }
}
