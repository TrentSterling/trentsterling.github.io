import { PlantAtlas } from './plant-atlas.js';

// Stable exact box slots for a protected asset cache. X/Z patches regenerate the
// full protected vertical column, so a removed window/post cannot leave old runs.
export class ExactBoxAtlas {
  constructor() { this.epoch = -1; this.ready = false; this.history = []; this.atlas = new PlantAtlas(); }
  update(patch, { full = false } = {}) {
    if (patch.cacheEpoch < this.epoch) return { ignored: true };
    if (patch.cacheEpoch !== this.epoch) {
      this.epoch = patch.cacheEpoch; this.ready = false; this.history = []; this.atlas = new PlantAtlas();
    }
    if (full && !this.ready) {
      const newer = this.history.filter(p => p.revision > patch.revision);
      this.atlas = new PlantAtlas(); this.atlas.update(patch.records, patch.bounds, patch.revision, { full: true });
      for (const p of newer) this.atlas.update(p.records, p.bounds, p.revision);
      this.ready = true; this.history = [];
      const length = Math.max(8, this.atlas.next * 8);
      return { data: this.atlas.data.subarray(0, length), ranges: [[0, length]], count: this.atlas.next, visibleBoxes: this.atlas.entries.size, revision: this.atlas.revision };
    }
    const update = this.atlas.update(patch.records, patch.bounds, patch.revision, { full });
    if (!update.ignored && !this.ready) this.history.push({ ...patch, records: patch.records.slice() });
    return update;
  }
}
