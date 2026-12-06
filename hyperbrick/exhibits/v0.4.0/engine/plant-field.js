import { PlantAtlas } from './plant-atlas.js';

// Spatial selection and derived buffers only. All template attributes and edited
// boxes arrive from Rust; this module never decides canonical plant occupancy.
export const NEAR_TILE_PLANTS = 64;
export const FAR_TILE_PLANTS = 128;
const dot = (a, b) => a.reduce((n, v, i) => n + v * b[i], 0);
const normalise = (v, fallback) => { const n = Math.hypot(...v); return n > 1e-8 ? v.map(x => x / n) : fallback; };

export function plantView(camera, { renderHeight = 720, aspect = 16 / 9 } = {}) {
  const position = Array.isArray(camera) || ArrayBuffer.isView(camera) ? Array.from(camera) : Array.from(camera.position);
  const forward = normalise(camera.forward || [0, 0, 1], [0, 0, 1]);
  const right = normalise(camera.right || [forward[2], 0, -forward[0]], [1, 0, 0]);
  const up = normalise(camera.up || [0, 1, 0], [0, 1, 0]);
  let fov = camera.fov || Math.PI / 3; if (fov > Math.PI) fov *= Math.PI / 180;
  const oneCellMetres = .025 * renderHeight / (2 * Math.tan(fov / 2));
  return { position, forward, right, up, fov, aspect, renderHeight, oneCellMetres };
}

function tileInView(view, x, z, size, maximumDepth = 180, angularGuard = 0) {
  const center = [x + size / 2, 2, z + size / 2], half = [size / 2 + .05, 2.05, size / 2 + .05];
  const relative = center.map((v, i) => v - view.position[i]);
  const vertical = Math.tan(view.fov / 2 + angularGuard), horizontal = vertical * view.aspect;
  const planes = [view.forward,
    view.right.map((v, i) => v + view.forward[i] * horizontal),
    view.right.map((v, i) => -v + view.forward[i] * horizontal),
    view.up.map((v, i) => v + view.forward[i] * vertical),
    view.up.map((v, i) => -v + view.forward[i] * vertical)];
  if (planes.some(p => dot(relative, p) + dot(half, p.map(Math.abs)) < -.01)) return false;
  return dot(relative, view.forward) - dot(half, view.forward.map(Math.abs)) <= maximumDepth;
}

export function selectNearPlantTiles(camera, side, options = {}, previous = null) {
  const view = plantView(camera, options), grid = side / 4, tileCount = grid / NEAR_TILE_PLANTS;
  const mask = new Uint32Array(tileCount * tileCount), selected = [], size = NEAR_TILE_PLANTS * .1;
  // Refine at 1 pixel, retain through a 20% band. The incoming template uses exact
  // ray-box hits; these thresholds choose work representation, not inflated cells.
  const enter = view.oneCellMetres, exit = enter * 1.2;
  for (let tz = 0; tz < tileCount; tz++) for (let tx = 0; tx < tileCount; tx++) {
    const id = tx + tileCount * tz, x = tx * size - side * .0125, z = tz * size - side * .0125;
    const nearest = Math.hypot(Math.max(x - view.position[0], 0, view.position[0] - x - size),
      Math.max(z - view.position[2], 0, view.position[2] - z - size));
    const front = tileInView(view, x, z, size, previous?.[id] ? exit : enter, .13);
    if (nearest <= 4 || front) {
      mask[id] = 1;
      selected.push({ id, gx: tx * NEAR_TILE_PLANTS - grid / 2, gz: tz * NEAR_TILE_PLANTS - grid / 2 });
    }
  }
  return { mask, selected, view, enterMetres: enter, exitMetres: exit };
}

export function visibleFieldTiles(camera, side, { aspect = 16 / 9, distance = 180 } = {}) {
  const view = plantView(camera, { aspect }), grid = side / 4, n = grid / FAR_TILE_PLANTS;
  const size = FAR_TILE_PLANTS * .1, result = [];
  for (let z = 0; z < n; z++) for (let x = 0; x < n; x++) {
    if (tileInView(view, x * size - side * .0125, z * size - side * .0125, size, distance)) result.push(x + n * z);
  }
  return result;
}

export class PlantFieldAtlas {
  constructor() { this.side = 0; this.epoch = -1; this.revision = 0; this.ready = false; this.history = []; this.data = new Uint32Array(1); this.exceptions = new PlantAtlas(); this.templates=new Uint32Array(1); }
  reset(side, epoch) {
    this.side = side; this.epoch = epoch; this.grid = side / 4; this.revision = 0; this.ready = false; this.history = [];
    this.data = new Uint32Array(this.grid * this.grid); this.exceptions = new PlantAtlas(); this.templates=new Uint32Array(1);
  }
  applyRows(patch) {
    const [gx, gz] = patch.origin, [nx, nz] = patch.dims, ranges = [];
    if (patch.data.length !== nx * nz) throw Error('Canonical field descriptor rectangle is incomplete.');
    for (let row = 0; row < nz; row++) {
      const z = gz + row + this.grid / 2; if (z < 0 || z >= this.grid) continue;
      const x0 = Math.max(0, -gx - this.grid / 2), x1 = Math.min(nx, this.grid / 2 - gx);
      let start = -1;
      for (let x = x0; x < x1; x++) {
        const dst = z * this.grid + gx + x + this.grid / 2, value = patch.data[row * nx + x];
        if (this.data[dst] !== value) { this.data[dst] = value; if (start < 0) start = dst; }
        else if (start >= 0) { ranges.push([start, dst - start]); start = -1; }
      }
      if (start >= 0) ranges.push([start, z * this.grid + gx + x1 + this.grid / 2 - start]);
    }
    return ranges;
  }
  update(patch, { full = false } = {}) {
    if (patch.cacheEpoch < this.epoch) return { ignored: true };
    if (patch.side !== this.side || patch.cacheEpoch !== this.epoch) this.reset(patch.side, patch.cacheEpoch);
    if ((this.ready || !full) && patch.revision < this.revision) return { ignored: true };
    const bounds = [patch.origin[0] * 4, patch.origin[1] * 4, (patch.origin[0] + patch.dims[0]) * 4, (patch.origin[1] + patch.dims[1]) * 4];
    let ranges, exceptionUpdate;
    if (full) {
      if(patch.templates){if(!(patch.templates instanceof Uint32Array)||patch.templates.length<128||patch.templates.length>32768)throw Error('Canonical template catalog is invalid.');for(let i=0;i<128;i++){const h=patch.templates[i],at=h>>>8,count=h&255;if(!count||at<128||at+count>patch.templates.length)throw Error('Canonical template runs are incomplete.');}this.templates=patch.templates.slice();}else this.templates=new Uint32Array(1);
      const newer = this.history.filter(p => p.revision > patch.revision);
      this.data.fill(0); this.exceptions = new PlantAtlas(); this.applyRows(patch);
      this.exceptions.update(patch.exceptions, bounds, patch.revision, { full: true });
      for (const p of newer) {
        this.applyRows(p);
        this.exceptions.update(p.exceptions, [p.origin[0] * 4, p.origin[1] * 4, (p.origin[0] + p.dims[0]) * 4, (p.origin[1] + p.dims[1]) * 4], p.revision);
      }
      this.revision = Math.max(patch.revision, ...newer.map(p => p.revision)); this.history = []; this.ready = true;
      ranges = [[0, this.data.length]];
      exceptionUpdate = { data: this.exceptions.data.subarray(0, Math.max(8, this.exceptions.next * 8)), ranges: [[0, Math.max(8, this.exceptions.next * 8)]], count: this.exceptions.next, visibleBoxes: this.exceptions.entries.size };
    } else {
      ranges = this.applyRows(patch); exceptionUpdate = this.exceptions.update(patch.exceptions, bounds, patch.revision);
      this.revision = patch.revision;
      if (!this.ready) this.history.push({ ...patch, data: patch.data.slice(), exceptions: patch.exceptions.slice() });
    }
    return { data: this.data, templates:this.templates, templatesChanged:full, ranges, exceptions: exceptionUpdate, ready: this.ready, revision: this.revision };
  }
}
