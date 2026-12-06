import { GroundBounds, decodeGroundKey, groundColumnBounds } from './ground-bounds.js';
import { mergeRanges } from './resident-atlas.js';
export const GROUND_INFO_WORDS = 152;
const PRESENT = 0x80000000, OFFSET_MASK = 0x0ffffffc, SLOT_WORDS = 128, PROBE_LIMIT = 64;
const power2 = n => 2 ** Math.ceil(Math.log2(Math.max(1, n)));
export function groundHash(key) { let h = key >>> 0; h ^= h >>> 16; h = Math.imul(h, 0x7feb352d); h ^= h >>> 15; h = Math.imul(h, 0x846ca68b); return (h ^ (h >>> 16)) >>> 0; }
export function validateGroundBaseline(patch,maxBufferBytes=Infinity,checkDescriptors=true){
  if(![1024,2048,4096,8192].includes(patch.side)||!(patch.field instanceof Uint32Array)||patch.field.length!==(patch.side/4)**2||!(patch.regions instanceof Int32Array)||patch.regions.length!==60||!(patch.palette instanceof Uint32Array)||patch.palette.length!==11)throw Error('Exact-ground baseline metadata is incomplete.');
  const half=patch.side/2;if(!Array.isArray(patch.bounds)||patch.bounds.length!==4||patch.bounds.some((v,i)=>v!==(i<2?-half:half)))throw Error('Exact-ground baseline must replace all world columns.');
  const boundBytes=(((patch.side/8)**2*4-1)/3)*4;if(Math.max(patch.field.byteLength,boundBytes,GROUND_INFO_WORDS*4)>maxBufferBytes)throw Error('Exact-ground baseline exceeds the queried per-resource capacity.');
  for(const m of patch.palette)if(m<1||m>16||(m>=11&&m<=13))throw Error('Invalid exact-ground layer palette.');
  for(let i=0;i<patch.regions.length;i+=6)for(let axis=0;axis<3;axis++)if(patch.regions[i+axis]%64||patch.regions[i+axis+3]%64||patch.regions[i+axis]>=patch.regions[i+axis+3])throw Error('Exact scene regions must be nonempty and64-cell aligned.');
  if(checkDescriptors)for(const word of patch.field){const height=word&2047;if(!(word&PRESENT)||height<640||height>=1152||((word>>>11)&15)>12)throw Error('Invalid full-world ground descriptor.');}
}

// GPU-facing disposable storage. The input words are authored by Rust; this
// class only validates, places, removes and indexes those words. Stable payload
// slots and bounded hash probes keep ordinary edits proportional to their area.
export class GroundAtlas {
  constructor({ maxBufferBytes = 128 * 1024 * 1024, maxBricks = 300000, maxPayloadWords = 38400000 } = {}) {
    this.options = { maxBufferBytes, maxBricks, maxPayloadWords };
    this.splitWords = Math.floor(maxBufferBytes / 512) * 128;
    if (!Number.isSafeInteger(maxBufferBytes) || this.splitWords < 128 || !Number.isInteger(maxBricks) || maxBricks < 0 || maxBricks > 300000 || !Number.isInteger(maxPayloadWords) || maxPayloadWords < 0 || maxPayloadWords > 38400000) throw Error('Invalid exact-ground residency budget.');
    this.maxBricks = maxBricks; this.maxPayloadWords = Math.min(maxPayloadWords, this.splitWords * 2);
    this.maxHashSlots = 2 ** Math.floor(Math.log2(Math.min(1048576, maxBufferBytes / 8)));
    this.epoch = -1; this.revision = 0; this.ready = false; this.history = []; this.historyBytes = 0;
    this.entries = new Map(); this.columns = new Map(); this.free = []; this.nextSlot = 0;
    this.payload = new Uint32Array(128); this.table = new Uint32Array(32); this.info = new Uint32Array(GROUND_INFO_WORDS);
  }
  validatePatch(patch) {
    if (!Number.isSafeInteger(patch.cacheEpoch) || patch.cacheEpoch < 0 || !Number.isInteger(patch.revision) || patch.revision < 0 || patch.revision > 0xffffffff || ![1024, 2048, 4096, 8192].includes(patch.side)) throw Error('Invalid exact-ground epoch or world.');
    const headers = patch.headers, payload = patch.payload;
    if (!(headers instanceof Uint32Array) || headers.length % 2 || headers.length / 2 > this.maxBricks || !(payload instanceof Uint32Array) || payload.length > 38400000) throw Error('Invalid or over-budget ground override packet.');
    const bounds = groundColumnBounds(patch.bounds), half = patch.side / 16, entries = new Map();
    for (let i = 0; i < headers.length; i += 2) {
      const key = headers[i], sourceDescriptor = headers[i + 1], mode = sourceDescriptor & 3, [x, y, z] = decodeGroundKey(key);
      if (entries.has(key) || x < bounds[0] || z < bounds[1] || x >= bounds[2] || z >= bounds[3] || x < -half || x >= half || z < -half || z >= half || mode === 0 || (sourceDescriptor & 0x70000000)) throw Error('Invalid ground override key, mode or replacement domain.');
      const offset = (sourceDescriptor & OFFSET_MASK) >>> 2; let words = null, occupied = false, explicit = 0;
      if (mode === 1) { if (offset > 16 || (offset >= 11 && offset <= 13)) throw Error('Invalid uniform ground material.'); occupied = offset !== 0; explicit = 512; }
      if (mode === 2) {
        if (offset + 128 > payload.length) throw Error('Ground dense payload is incomplete.'); words = payload.subarray(offset, offset + 128);
        for (const word of words) for (let byte = 0; byte < 4; byte++) { const m = (word >>> (byte * 8)) & 255; if (m === 255) continue; if (m > 16 || (m >= 11 && m <= 13)) throw Error('Ground payload contains an unsupported or duplicate crop material.'); explicit++; occupied ||= m !== 0; }
      }
      if (mode === 3) {
        const count = payload[offset]; if (offset >= payload.length || count < 1 || count > 48 || offset + 1 + count > payload.length) throw Error('Ground sparse payload is incomplete.');
        words = payload.subarray(offset, offset + 1 + count); let previous = -1;
        for (let j = 1; j < words.length; j++) { const index = words[j] & 511, m = words[j] >>> 9; if (index <= previous || m > 16 || (m >= 11 && m <= 13)) throw Error('Ground sparse runs are invalid.'); previous = index; explicit++; occupied ||= m !== 0; }
      }
      if (!explicit || occupied !== !!(sourceDescriptor & PRESENT)) throw Error('Ground occupied-bound flag does not match the exact payload.');
      entries.set(key, { key, sourceDescriptor, mode, words, column: x + half + (z + half) * (patch.side / 8), brick: [x, y, z] });
    }
    return { entries, bounds };
  }
  update(patch, { full = false } = {}) {
    if (patch.cacheEpoch < this.epoch || (patch.cacheEpoch === this.epoch && this.ready && patch.revision < this.revision)) return { ignored: true };
    const parsed = this.validatePatch(patch);
    if (!full && (!this.ready || patch.cacheEpoch !== this.epoch)) {
      if (patch.cacheEpoch !== this.epoch) { this.epoch = patch.cacheEpoch; this.ready = false; this.history = []; this.historyBytes = 0; }
      const bytes = patch.headers.byteLength + patch.payload.byteLength;
      if (this.historyBytes + bytes > 64 * 1024 * 1024) throw Error('Exact-ground patches exceeded the bounded initial-baseline queue.');
      this.history.push({ ...patch, headers: patch.headers.slice(), payload: patch.payload.slice() }); this.historyBytes += bytes;
      return { ready: false, pending: true, ignored: false };
    }
    if (full) {
      validateGroundBaseline(patch,this.options.maxBufferBytes,false); // GroundBounds validates each descriptor while building its hierarchy.
      const next = new GroundAtlas(this.options); next.side = patch.side; next.epoch = patch.cacheEpoch; next.field = patch.field; next.regions = patch.regions.slice(); next.palette = patch.palette.slice(); next.bounds = new GroundBounds(next.field, next.side); next.ready = true;
      next.apply(patch, parsed);
      for (const later of this.history.filter(p => p.cacheEpoch === patch.cacheEpoch && p.revision > patch.revision).sort((a, b) => a.revision - b.revision)) next.apply(later, next.validatePatch(later));
      Object.assign(this, next); return this.result({ full: true, tableRanges: [[0, this.table.length]], payloadRanges: [[0, this.nextSlot * 128]], boundsRanges: [[0, this.bounds.data.length]], rebuiltHash: true, changedBricks: this.entries.size, visitedBricks: this.entries.size });
    }
    if (patch.side !== this.side) throw Error('Exact-ground patch changed the world dimensions without a new baseline.');
    return this.apply(patch, parsed);
  }
  scopedColumns(bounds) {
    const half = this.side / 16, n = this.side / 8, loX = Math.max(-half, bounds[0]), loZ = Math.max(-half, bounds[1]), hiX = Math.min(half, bounds[2]), hiZ = Math.min(half, bounds[3]), result = [];
    if ((hiX - loX) * (hiZ - loZ) < this.columns.size) {
      for (let z = loZ; z < hiZ; z++) for (let x = loX; x < hiX; x++) { const key = x + half + (z + half) * n; if (this.columns.has(key)) result.push(key); }
    } else for (const column of this.columns.keys()) { const x = column % n - half, z = Math.floor(column / n) - half; if (x >= loX && x < hiX && z >= loZ && z < hiZ) result.push(column); }
    return result;
  }
  same(old, incoming) {
    if (!old || old.mode !== incoming.mode || (old.descriptor & PRESENT) !== (incoming.sourceDescriptor & PRESENT)) return false;
    if (incoming.mode === 1) return old.descriptor === incoming.sourceDescriptor;
    if (old.length !== incoming.words.length) return false;
    for (let i = 0; i < old.length; i++) if (this.payload[old.slot * 128 + i] !== incoming.words[i]) return false;
    return true;
  }
  hashPlan(removed, changed, nextCount) {
    let capacity = Math.max(16, power2(nextCount * 2));
    if (capacity > this.maxHashSlots) throw Error('Ground directory exceeds the queried binding budget.');
    const staged = new Map(), read = index => staged.get(index)?.[0] ?? this.table[index * 2], mask = this.table.length / 2 - 1;
    const find = key => { const h = groundHash(key); for (let i = 0; i < PROBE_LIMIT; i++) { const index = (h + i) & mask, found = read(index); if (found === key) return index; if (found === 0) break; } return -1; };
    let rebuild = capacity > this.table.length / 2;
    if (!rebuild) {
      for (const key of removed) { const index = find(key); if (index < 0) throw Error('Ground directory invariant was lost.'); staged.set(index, [1, 0]); }
      for (const [key, entry] of changed) {
        let index = this.entries.has(key) ? find(key) : -1;
        if (index < 0) { const h = groundHash(key); for (let i = 0; i < PROBE_LIMIT; i++) { const at = (h + i) & mask; if (read(at) < PRESENT) { index = at; break; } } }
        if (index < 0) { rebuild = true; break; } staged.set(index, [key, entry.descriptor]);
      }
      if (!rebuild) return { table: this.table, staged, rebuilt: false };
    }
    capacity = Math.max(capacity, this.table.length / 2);
    for (; capacity <= this.maxHashSlots; capacity *= 2) {
      const table = new Uint32Array(capacity * 2), removedKeys = new Set(removed); let failed = false;
      const insert = (key, entry) => { const h = groundHash(key); for (let i = 0; i < PROBE_LIMIT; i++) { const at = ((h + i) & (capacity - 1)) * 2; if (table[at] === 0) { table[at] = key; table[at + 1] = entry.descriptor; return; } } failed = true; };
      for (const [key, entry] of this.entries) if (!removedKeys.has(key) && !changed.has(key)) insert(key, entry);
      for (const [key, entry] of changed) insert(key, entry);
      if (!failed) return { table, staged: null, rebuilt: true };
    }
    throw Error('Ground directory could not prove the bounded GPU probe limit.');
  }
  apply(patch, parsed) {
    const incoming = parsed.entries, removed = [], changed = new Map(), newColumns = new Map(), available = []; let visited = 0;
    for (const column of this.scopedColumns(parsed.bounds)) { newColumns.set(column, null); for (const key of this.columns.get(column)) { visited++; if (!incoming.has(key)) { removed.push(key); const old = this.entries.get(key); if (old.slot >= 0) available.push(old.slot); } } }
    for (const [key, entry] of incoming) { let keys = newColumns.get(entry.column); if (!keys) { keys = new Set(); newColumns.set(entry.column, keys); } keys.add(key); const old = this.entries.get(key); if (!this.same(old, entry)) { changed.set(key, entry); if (old?.slot >= 0 && entry.mode === 1) available.push(old.slot); } }
    const nextCount = this.entries.size - removed.length + [...changed.keys()].filter(key => !this.entries.has(key)).length;
    if (nextCount > this.maxBricks) throw Error('Exact-ground brick residency budget exceeded.');
    let nextSlot = this.nextSlot, usedFree = 0;
    for (const [key, entry] of changed) {
      const old = this.entries.get(key); let slot = -1;
      if (entry.mode !== 1) slot = old?.slot >= 0 ? old.slot : available.length ? available.pop() : usedFree < this.free.length ? this.free[this.free.length - 1 - usedFree++] : nextSlot++;
      entry.slot = slot; entry.length = entry.words?.length || 0;
      entry.descriptor = entry.mode === 1 ? entry.sourceDescriptor : ((entry.sourceDescriptor & PRESENT) | ((slot * 128) << 2) | entry.mode) >>> 0;
    }
    if (nextSlot * SLOT_WORDS > this.maxPayloadWords) throw Error('Exact-ground payload exceeds the queried split-buffer budget.');
    let payload = this.payload;
    if (nextSlot * 128 > payload.length) { payload = new Uint32Array(Math.min(this.maxPayloadWords, power2(nextSlot * 128))); payload.set(this.payload); }
    const hash = this.hashPlan(removed, changed, nextCount), boundPlan = this.bounds.prepareColumns(patch.headers, patch.bounds), payloadRanges = [], tableRanges = [];
    // All validation, capacity checks and backing allocations have completed.
    this.payload = payload; this.nextSlot = nextSlot; this.free.length -= usedFree; for (const slot of available) this.free.push(slot);
    for (const key of removed) this.entries.delete(key);
    for (const [key, entry] of changed) { if (entry.slot >= 0) { this.payload.set(entry.words, entry.slot * 128); payloadRanges.push([entry.slot * 128, entry.length]); } this.entries.set(key, { descriptor: entry.descriptor, mode: entry.mode, slot: entry.slot, length: entry.length, column: entry.column }); }
    for (const [column, keys] of newColumns) { if (keys?.size) this.columns.set(column, keys); else this.columns.delete(column); }
    this.table = hash.table;
    if (hash.staged) for (const [index, pair] of hash.staged) { this.table.set(pair, index * 2); tableRanges.push([index * 2, 2]); }
    else tableRanges.push([0, this.table.length]);
    const bounds = this.bounds.commit(boundPlan); this.revision = patch.revision; this.rebuildInfo();
    return this.result({ full: false, tableRanges, payloadRanges, boundsRanges: bounds.ranges, rebuiltHash: hash.rebuilt, changedBricks: removed.length + changed.size, visitedBricks: visited, boundsLeavesVisited: bounds.leavesVisited });
  }
  rebuildInfo() {
    this.info.fill(0); this.info.set([this.side, this.side / 4, this.side / 8, this.bounds.levels.length, this.table.length / 2 - 1, PROBE_LIMIT, this.splitWords, this.regions.length / 6]);
    this.bounds.levels.forEach((l, i) => this.info.set([l.offset, l.dim, l.cellSize, 0], 16 + i * 4));
    const signed = new Int32Array(this.info.buffer);
    for (let i = 0; i < this.regions.length / 6; i++) { signed.set(this.regions.subarray(i * 6, i * 6 + 3), 60 + i * 8); signed.set(this.regions.subarray(i * 6 + 3, i * 6 + 6), 64 + i * 8); }
    this.info.set(this.palette, 140);
  }
  current(){if(!this.ready)throw Error('Exact-ground baseline is not ready.');return this.result({full:true,tableRanges:[[0,this.table.length]],payloadRanges:[[0,this.nextSlot*128]],boundsRanges:[[0,this.bounds.data.length]],rebuiltHash:true,changedBricks:0,visitedBricks:0});}
  result(update) {
    const length = Math.max(1, this.nextSlot * 128), split = Math.min(length, this.splitWords), a = [], b = [];
    for (const [start, count] of mergeRanges(update.payloadRanges)) { const end = start + count; if (start < split) a.push([start, Math.min(end, split) - start]); if (end > split) b.push([Math.max(start, split) - split, end - Math.max(start, split)]); }
    return { ...update, ready: this.ready, epoch: this.epoch, revision: this.revision, field: this.field, bounds: this.bounds.data, table: this.table, info: this.info,
      payloadA: this.payload.subarray(0, split), payloadB: length > split ? this.payload.subarray(split, length) : new Uint32Array(1), payloadARanges: a, payloadBRanges: b,
      tableRanges: mergeRanges(update.tableRanges), boundsRanges: mergeRanges(update.boundsRanges), residentBricks: this.entries.size, payloadSlotSpanWords: this.nextSlot * 128 };
  }
}
