import { WorldCore } from './world.js';
import { replayCanonicalCommands } from './canonical-commands.js';
import { SnapshotDeltaSender, metadataJsonBytes } from './snapshot-transport.js';

// Keep initialization failure observable for every queued request. Awaiting the
// same rejected promise from the error handler would strand the whole queue.
const ready = WorldCore.load({ worker: false }).then(world=>({world}),error=>({error}));
const sender = new SnapshotDeltaSender();
let ordered = Promise.resolve(), cursor = null, baselineId = 0;
self.onmessage = event => {
  const message = event.data;
  ordered = ordered.then(async () => {
    const { id, type = 'snapshot', sync, position, revision, options, dirtyBoxes = [], cacheEpoch, transport = {} } = message;
    try {
      const initialization=await ready;if(initialization.error)throw initialization.error;const world=initialization.world;let loadMs = 0, replayMs = 0, replay = null;
      if (sync?.full) {
        const u32=value=>Number.isInteger(value)&&value>=0&&value<=0xffffffff;
        if (!Number.isSafeInteger(sync.baselineId) || sync.baselineId <= baselineId || !u32(sync.cursor?.epoch) || !u32(sync.cursor?.sequence) || sync.cursor.epoch !== cacheEpoch) throw Error('Invalid canonical baseline cursor.');
        const start = performance.now(); world.load(sync.bytes); loadMs = performance.now() - start;
        world.cacheEpoch = cacheEpoch; world.fieldEpoch = -1; world.structureEpoch = -1; world.groundEpoch = -1;
        cursor = { ...sync.cursor }; baselineId = sync.baselineId; sender.reset(baselineId);
      } else {
        if (!cursor || sync?.baselineId !== baselineId || sync?.cursor?.epoch !== cacheEpoch) throw Error('The canonical worker requires a full baseline.');
        const start = performance.now(); replay = replayCanonicalCommands(world.api, sync.commands, cursor); replayMs = performance.now() - start;
        cursor = { epoch: replay.epoch, sequence: replay.sequence };
        if (cursor.sequence !== sync.cursor.sequence) throw Error('Canonical packet does not reach the submitted cursor.');
      }
      const actualMeta = [0, 1, 2, 4, 13, 14, 17, 18, 21].map(k => world.api.core_meta(k));
      if (!Array.isArray(message.canonicalMeta) || message.canonicalMeta.length !== actualMeta.length || actualMeta.some((v, i) => v !== message.canonicalMeta[i])) throw Error('Canonical replay metadata differs from the primary world.');
      const ack = { ...cursor, baselineId };
      const metrics = { ...transport, canonicalLoadMs: loadMs, canonicalReplayMs: replayMs,
        replayedRecords: replay?.recordCount || 0, replayedCalls: replay?.callCount || 0,
        derivedTransferBytes: 0, scope: 'Actual typed-array payload bytes and scoped cloud CPU costs. Object metadata, browser IPC overhead and GPU writes are separate.' };
      if (type === 'verify') {
        self.postMessage({ id, result: { ack, canonicalHash: world.hash(true), tick: world.api.core_meta(14), transport: metrics, scope: 'Explicit canonical worker hash diagnostic; no ordinary snapshot hash computation.' } }); return;
      }
      if (type !== 'snapshot') throw Error('Unsupported derived worker request.');
      world.dirtyBoxes = dirtyBoxes;
      const snapshot = world.buildSnapshotSync(position, { ...options, transportOnly: true });
      snapshot.revision = revision; snapshot.stats.revision = revision; snapshot.cacheEpoch = cacheEpoch;if(snapshot.stats.canonicalHashFresh)snapshot.stats.canonicalHashRevision=revision;else snapshot.stats.canonicalHashRevision=null;
      // Canonical presentation revisions are not serialized. Carry the primary
      // revision through every derived patch and reject stale renderer updates.
      for (const p of [snapshot.plantField, ...snapshot.plantFieldPatches, snapshot.structureBoxes, ...snapshot.structurePatches, snapshot.groundField, ...snapshot.groundPatches].filter(Boolean)) { p.revision = revision; p.cacheEpoch = cacheEpoch; }
      const encodeStart = performance.now(), { packet, transfer, counters } = sender.encode(snapshot, world.clipCache);
      packet.ack = ack;
      packet.transport = { ...metrics, ...counters, residencyEncodeMs: performance.now() - encodeStart,
        derivedTransferBytes: transfer.reduce((n, b) => n + b.byteLength, 0),
        fullFieldBytes: snapshot.plantField?.data.byteLength || 0,
        fieldPatchBytes: snapshot.plantFieldPatches.reduce((n, p) => n + p.data.byteLength + p.exceptions.byteLength, 0),
        fullStructureBytes: snapshot.structureBoxes?.records.byteLength || 0,
        structurePatchBytes: snapshot.structurePatches.reduce((n, p) => n + p.records.byteLength, 0),
        fullGroundBytes: snapshot.groundField ? ['field','regions','palette','headers','payload'].reduce((n,k)=>n+snapshot.groundField[k].byteLength,0) : 0,
        groundPatchBytes: snapshot.groundPatches.reduce((n,p)=>n+p.headers.byteLength+p.payload.byteLength,0) };
      packet.transport.requestMetadataJsonBytesEstimate = metadataJsonBytes(message);
      packet.transport.responseMetadataJsonBytesEstimate = metadataJsonBytes(packet);
      self.postMessage({ id, result: packet }, transfer);
    } catch (error) {
      cursor = null;
      const {world}=await ready;if(world){world.fieldEpoch = -1; world.structureEpoch = -1; world.groundEpoch = -1; world.clipCache.clear(); world.nearPlantCache.clear();}
      self.postMessage({ id, error: String(error?.message || error), resyncRequired: true });
    }
  });
};
