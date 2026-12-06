// Conservative height hierarchy for Rust-authored ground. Values are exclusive
// occupied upper bounds in canonical cells, biased by640. This cache never
// creates material; the exact descriptor/override decoder decides occupancy.
export const GROUND_BIAS = 640;
export const GROUND_KEY_PRESENT = 0x80000000;
export const GROUND_OCCUPIED_OVERRIDE = 0x80000000;

export function decodeGroundKey(key) {
  key >>>= 0;
  if (!(key & GROUND_KEY_PRESENT) || (key & 0x70000000)) throw Error('Invalid ground brick key.');
  const cell = [(key & 1023) - 512, ((key >>> 10) & 255) - 80, ((key >>> 18) & 1023) - 512];
  if (cell[1] < -80 || cell[1] >= 64) throw Error('Ground brick is outside the vertical domain.');
  return cell;
}
export function groundColumnBounds(bounds) {
  if (!Array.isArray(bounds) || bounds.length !== 4 || bounds.some(v => !Number.isSafeInteger(v) || Math.abs(v) > 139264) || bounds[0] >= bounds[2] || bounds[1] >= bounds[3]) throw Error('Invalid ground column replacement bounds.');
  return [Math.floor(bounds[0] / 8), Math.floor(bounds[1] / 8), Math.ceil(bounds[2] / 8), Math.ceil(bounds[3] / 8)];
}
export class GroundBounds {
  constructor(field, side) {
    if (![1024, 2048, 4096, 8192].includes(side) || !(field instanceof Uint32Array) || field.length !== (side / 4) ** 2) throw Error('Ground hierarchy requires the complete canonical descriptor field.');
    this.field = field; this.side = side; this.grid = side / 4; this.leafGrid = side / 8; this.columns = new Map();
    this.levels = []; let length = 0;
    for (let dim = this.leafGrid, cellSize = 8; dim >= 1; dim /= 2, cellSize *= 2) { this.levels.push({ dim, offset: length, cellSize }); length += dim * dim; }
    this.data = new Uint32Array(length);
    for (let z = 0; z < this.leafGrid; z++) for (let x = 0; x < this.leafGrid; x++) this.data[x + z * this.leafGrid] = this.baseHeight(x, z);
    for (let level = 1; level < this.levels.length; level++) {
      const previous = this.levels[level - 1], current = this.levels[level];
      for (let z = 0; z < current.dim; z++) for (let x = 0; x < current.dim; x++) {
        const i = previous.offset + x * 2 + z * 2 * previous.dim;
        this.data[current.offset + x + z * current.dim] = Math.max(this.data[i], this.data[i + 1], this.data[i + previous.dim], this.data[i + previous.dim + 1]);
      }
    }
  }
  baseHeight(x, z) {
    const at = x * 2 + z * 2 * this.grid;
    let height = 0;
    for (const index of [at, at + 1, at + this.grid, at + this.grid + 1]) { const word = this.field[index], top = word & 2047; if (!(word & GROUND_KEY_PRESENT) || top < 640 || top >= 1152 || ((word >>> 11) & 15) > 12) throw Error('Invalid full-world ground descriptor.'); height = Math.max(height, top); }
    return height;
  }
  // Stage every changed leaf and ancestor before publication. Malformed patches
  // and allocation failures cannot partly lower a live conservative bound.
  prepareColumns(headers, bounds) {
    if (!(headers instanceof Uint32Array) || headers.length % 2) throw Error('Ground override headers require key/descriptor pairs.');
    const [loX, loZ, hiX, hiZ] = groundColumnBounds(bounds), half = this.leafGrid / 2;
    const incoming = new Map(), keys = new Set();
    for (let i = 0; i < headers.length; i += 2) {
      const key = headers[i], [bx, by, bz] = decodeGroundKey(key);
      if (keys.has(key)) throw Error('Duplicate ground override brick.'); keys.add(key);
      if (bx < loX || bx >= hiX || bz < loZ || bz >= hiZ || bx < -half || bx >= half || bz < -half || bz >= half) throw Error('Ground override lies outside its replacement columns.');
      if (!(headers[i + 1] & GROUND_OCCUPIED_OVERRIDE)) continue;
      const column = bx + half + (bz + half) * this.leafGrid;
      let entries = incoming.get(column); if (!entries) { entries = new Map(); incoming.set(column, entries); }
      entries.set(key, (by + 1) * 8 + GROUND_BIAS);
    }
    const changedColumns = new Map(), values = new Map(); let leavesVisited = 0;
    // With no occupied overrides now or before, crop-only packets cannot force
    // an O(world area) hierarchy scan, even for a full initial request.
    if (this.columns.size || incoming.size) {
      for (let z = Math.max(-half, loZ); z < Math.min(half, hiZ); z++) for (let x = Math.max(-half, loX); x < Math.min(half, hiX); x++) {
        const index = x + half + (z + half) * this.leafGrid, old = this.columns.get(index), next = incoming.get(index);
        if (!old && !next) continue; leavesVisited++;
        changedColumns.set(index, next || null);
        let height = this.baseHeight(x + half, z + half);
        for (const top of next?.values() || []) height = Math.max(height, top);
        if (height !== this.data[index]) values.set(index, height);
      }
    }
    let children = new Set(values.keys());
    for (let level = 1; level < this.levels.length && children.size; level++) {
      const child = this.levels[level - 1], parent = this.levels[level], touched = new Set(), changed = new Set();
      for (const index of children) { const local = index - child.offset, x = local % child.dim, z = Math.floor(local / child.dim); touched.add(Math.floor(x / 2) + Math.floor(z / 2) * parent.dim); }
      for (const local of touched) {
        const x = local % parent.dim, z = Math.floor(local / parent.dim), at = child.offset + x * 2 + z * 2 * child.dim;
        const height = Math.max(...[at, at + 1, at + child.dim, at + child.dim + 1].map(index => values.get(index) ?? this.data[index]));
        const index = parent.offset + local; if (height !== this.data[index]) { values.set(index, height); changed.add(index); }
      }
      children = changed;
    }
    return { columns: changedColumns, values, leavesVisited, changedValues: values.size };
  }
  commit(update) {
    for (const [column, entries] of update.columns) { if (entries) this.columns.set(column, entries); else this.columns.delete(column); }
    for (const [index, value] of update.values) this.data[index] = value;
    const indices = [...update.values.keys()].sort((a, b) => a - b), ranges = [];
    for (const index of indices) { const last = ranges.at(-1); if (last && index === last[0] + last[1]) last[1]++; else ranges.push([index, 1]); }
    return { data: this.data, ranges, leavesVisited: update.leavesVisited, changedValues: update.changedValues };
  }
  updateColumns(headers, bounds) { return this.commit(this.prepareColumns(headers, bounds)); }
}
