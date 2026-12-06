/**
 * Disposable, bounded main-world -> derived-worker command transport.
 * This is not a persistent event log. A full canonical save is the recovery
 * baseline after an epoch change, overflow, lost packet, or replay failure.
 *
 * Wire format, little endian u32 words:
 *   magic, version, epoch, fromSequence, toSequence, recordCount, callCount,
 *   bodyWords; then [opcode, argumentWords, repeat, ...arguments] records;
 *   finally FNV-1a32 over every preceding byte (transport integrity only).
 * Sequence counts original ABI calls, including rejected/no-op operations.
 * Only identical adjacent step calls use repeat > 1. Replay preserves each
 * original call boundary; summing tick durations can change contact replans.
 */

const MAGIC = 0x51434248; // "HBCQ"
const VERSION = 1;
const HEADER_BYTES = 32;
const EMPTY_PACKET_BYTES = HEADER_BYTES + 4;
const MAX_U32 = 0xffffffff;
export const MAX_COMMAND_PACKET_BYTES = 2 * 1024 * 1024;
export const MAX_COMMAND_CALLS = 131072;
export const COMMAND_OPCODES = Object.freeze({
  edit: 1, brush: 2, sweep: 3, sweepPath: 4,
  step: 5, collect: 6, deliver: 7, removeBox: 8,
});
const OPERATIONS = Object.freeze({
  1: { name: 'edit', arity: 4, exportName: 'core_edit' },
  2: { name: 'brush', arity: 6, exportName: 'core_brush' },
  3: { name: 'sweep', arity: 8, exportName: 'core_sweep' },
  4: { name: 'sweepPath', arity: null, exportName: 'core_sweep_path' },
  5: { name: 'step', arity: 1, exportName: 'core_step' },
  6: { name: 'collect', arity: 4, exportName: 'core_collect' },
  7: { name: 'deliver', arity: 0, exportName: 'core_deliver' },
  8: { name: 'removeBox', arity: 6, exportName: 'core_remove_box' },
});

function uint32(value) { return Number.isInteger(value) && value >= 0 && value <= MAX_U32; }
function argumentWord(value) { return Number.isInteger(value) && value >= -0x80000000 && value <= MAX_U32; }
function integrity(bytes) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) hash = Math.imul(hash ^ bytes[i], 0x01000193);
  return hash >>> 0;
}
function validArguments(opcode, args) {
  const operation = OPERATIONS[opcode];
  if (!operation) return false;
  if (operation.arity !== null) return args.length === operation.arity;
  return args.length >= 6 && args.length <= 198 && args[0] >= 1 && args[0] <= 65 && args.length === 3 + args[0] * 3;
}

export class CanonicalCommandQueue {
  constructor({ maxBytes = MAX_COMMAND_PACKET_BYTES, maxCalls = MAX_COMMAND_CALLS } = {}) {
    if (!Number.isInteger(maxBytes) || maxBytes < EMPTY_PACKET_BYTES || maxBytes > MAX_COMMAND_PACKET_BYTES
        || !Number.isInteger(maxCalls) || maxCalls < 1 || maxCalls > MAX_COMMAND_CALLS) {
      throw new RangeError('Canonical command queue limits are outside the supported envelope.');
    }
    this.maxBytes = maxBytes;
    this.maxCalls = maxCalls;
    this.reset(0);
  }
  get epoch() { return this._epoch; }
  get sequence() { return this._sequence; }
  get needsSync() { return this._reason !== null; }

  reset(epoch, sequence = 0) {
    if (!uint32(epoch) || !uint32(sequence)) throw new RangeError('Command epoch and sequence must be u32 values.');
    this._epoch = epoch;
    this._sequence = sequence;
    return this.syncPoint();
  }

  /** Call immediately after obtaining a full save in the same synchronous turn. */
  syncPoint() {
    this._records = [];
    this._base = this._sequence;
    this._calls = 0;
    this._bytes = EMPTY_PACKET_BYTES;
    this._reason = null;
    return { epoch: this._epoch, sequence: this._sequence };
  }

  _requireSync(reason) {
    this._reason ??= reason;
    this._records = []; // Release bounded transport memory; canonical state stays in Rust.
    this._bytes = EMPTY_PACKET_BYTES;
    return false;
  }

  /** Arguments must be the exact normalized i32/u32 words passed to the ABI. */
  record(op, args = []) {
    if (this._sequence === MAX_U32) return this._requireSync('sequence-exhausted');
    this._sequence++;
    this._calls++;
    if (this.needsSync) return false;
    if (this._calls > this.maxCalls) return this._requireSync('call-capacity');
    const opcode = typeof op === 'string' ? COMMAND_OPCODES[op] : op;
    if (!uint32(opcode) || !OPERATIONS[opcode] || (!Array.isArray(args) && !ArrayBuffer.isView(args))
        || args.length > 198 || !validArguments(opcode, args)) return this._requireSync('invalid-command');
    try {
      const words = Array.from(args);
      if (!words.every(argumentWord)) return this._requireSync('invalid-argument-word');
      for (let i = 0; i < words.length; i++) words[i] >>>= 0;
      const last = this._records.at(-1);
      if (opcode === COMMAND_OPCODES.step && last?.opcode === opcode && last.args[0] === words[0]) {
        last.repeat++;
        return true;
      }
      const bytes = 12 + words.length * 4;
      if (this._bytes + bytes > this.maxBytes) return this._requireSync('byte-capacity');
      this._records.push({ opcode, args: words, repeat: 1 });
      this._bytes += bytes;
      return true;
    } catch {
      // The primary mutation may already have succeeded. Never discard it or
      // throw through gameplay because the disposable journal could not grow.
      return this._requireSync('queue-allocation');
    }
  }

  recordPath(points, radius, harvest = 1) {
    if (!Array.isArray(points) || points.length < 1 || points.length > 65
        || points.some(p => (!Array.isArray(p) && !ArrayBuffer.isView(p)) || p.length !== 3)) {
      return this.record('sweepPath', []);
    }
    return this.record('sweepPath', [points.length, radius, harvest, ...points.flatMap(p => Array.from(p))]);
  }

  drain() {
    if (this.needsSync) return { requiresSync: true, reason: this._reason, epoch: this._epoch, sequence: this._sequence };
    try {
      const bytes = new Uint8Array(this._bytes);
      const view = new DataView(bytes.buffer);
      const header = [MAGIC, VERSION, this._epoch, this._base, this._sequence, this._records.length, this._calls, (this._bytes - EMPTY_PACKET_BYTES) / 4];
      header.forEach((word, i) => view.setUint32(i * 4, word, true));
      let offset = HEADER_BYTES;
      for (const record of this._records) {
        for (const word of [record.opcode, record.args.length, record.repeat, ...record.args]) {
          view.setUint32(offset, word, true); offset += 4;
        }
      }
      view.setUint32(offset, integrity(bytes.subarray(0, offset)), true);
      const result = {
        requiresSync: false, bytes, epoch: this._epoch, fromSequence: this._base,
        toSequence: this._sequence, sequence: this._sequence, recordCount: this._records.length,
        callCount: this._calls, packetBytes: bytes.byteLength,
      };
      this.syncPoint();
      return result;
    } catch {
      this._requireSync('packet-allocation');
      return { requiresSync: true, reason: this._reason, epoch: this._epoch, sequence: this._sequence };
    }
  }
}

function decode(bytes, cursor) {
  if (bytes instanceof ArrayBuffer) bytes = new Uint8Array(bytes);
  // A transferred ArrayBuffer has one owner. Shared mutable buffers would make
  // validation vulnerable to a concurrent write between checking and replay.
  if (!(bytes instanceof Uint8Array) || !(bytes.buffer instanceof ArrayBuffer)
      || bytes.byteLength < EMPTY_PACKET_BYTES || bytes.byteLength > MAX_COMMAND_PACKET_BYTES || bytes.byteLength % 4) {
    throw new Error('Invalid canonical command packet size or buffer.');
  }
  if (!cursor || !uint32(cursor.epoch) || !uint32(cursor.sequence)) throw new Error('A validated worker command cursor is required.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const h = Array.from({ length: 8 }, (_, i) => view.getUint32(i * 4, true));
  if (h[0] !== MAGIC || h[1] !== VERSION) throw new Error('Unsupported canonical command protocol.');
  if (h[2] !== cursor.epoch || h[3] !== cursor.sequence) throw new Error('Canonical command epoch or sequence does not match the worker cursor.');
  if (h[4] < h[3] || h[4] - h[3] !== h[6] || h[6] > MAX_COMMAND_CALLS || h[5] > h[6]
      || h[7] !== (bytes.byteLength - EMPTY_PACKET_BYTES) / 4) throw new Error('Invalid canonical command counts.');
  if (view.getUint32(bytes.byteLength - 4, true) !== integrity(bytes.subarray(0, -4))) throw new Error('Canonical command integrity check failed.');
  const records = [];
  let offset = HEADER_BYTES;
  let calls = 0;
  for (let i = 0; i < h[5]; i++) {
    if (offset + 12 > bytes.byteLength - 4) throw new Error('Truncated canonical command record.');
    const opcode = view.getUint32(offset, true), count = view.getUint32(offset + 4, true), repeat = view.getUint32(offset + 8, true);
    offset += 12;
    if (!OPERATIONS[opcode] || count > 198 || offset + count * 4 > bytes.byteLength - 4
        || repeat < 1 || (opcode !== COMMAND_OPCODES.step && repeat !== 1)
        || calls + repeat > MAX_COMMAND_CALLS) throw new Error('Invalid canonical command record.');
    const args = Array.from({ length: count }, (_, j) => view.getUint32(offset + j * 4, true));
    if (!validArguments(opcode, args)) throw new Error('Invalid canonical command argument count.');
    records.push({ opcode, args, repeat });
    offset += count * 4;
    calls += repeat;
  }
  if (offset !== bytes.byteLength - 4 || calls !== h[6]) throw new Error('Canonical command body has trailing bytes or mismatched call counts.');
  return {
    records, epoch: h[2], fromSequence: h[3], toSequence: h[4], sequence: h[4],
    recordCount: h[5], callCount: h[6], packetBytes: bytes.byteLength,
    validatedCursor: { epoch: cursor.epoch, sequence: cursor.sequence },
  };
}

/**
 * Validate the complete packet and required exports before the first ABI call.
 * A malformed packet changes no canonical state. Runtime/allocator failure
 * during valid replay can leave a partial worker copy: invalidate its cursor
 * and load a fresh primary-world save before reusing any derived results.
 */
export function replayCanonicalCommands(api, bytes, cursor) {
  const packet = decode(bytes, cursor);
  for (const record of packet.records) {
    const name = OPERATIONS[record.opcode].exportName;
    if (typeof api?.[name] !== 'function') throw new Error(`Canonical replay requires ${name}.`);
    if (record.opcode === COMMAND_OPCODES.sweepPath
        && (typeof api.core_transfer_resize !== 'function' || typeof api.core_transfer_ptr !== 'function' || !api.memory?.buffer)) {
      throw new Error('Canonical swept-path replay requires the transfer-buffer ABI.');
    }
  }
  for (const { opcode, args, repeat } of packet.records) {
    if (opcode === COMMAND_OPCODES.sweepPath) {
      const count = args[0], length = count * 12;
      if (!api.core_transfer_resize(length)) throw new Error('Canonical swept-path transfer allocation failed.');
      const view = new DataView(api.memory.buffer, api.core_transfer_ptr(), length);
      for (let i = 3; i < args.length; i++) view.setUint32((i - 3) * 4, args[i], true);
      api.core_sweep_path(count, args[1], args[2]);
    } else {
      const call = api[OPERATIONS[opcode].exportName];
      for (let i = 0; i < repeat; i++) call(...args);
    }
  }
  const { records, ...result } = packet;
  return result;
}
