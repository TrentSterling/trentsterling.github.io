// Loaded only by the developer lab. Commands are sampled at the Rust tick boundary.
export async function createReplay(core, bytes, reset) {
  const hash = async data => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)), n => n.toString(16).padStart(2, '0')).join('');
  const wasm = await hash(bytes), limit = 18000;
  let mode = 'idle', recording = null, cursor = 0, result = null, generation = 0;
  async function snapshot() {
    const cells = new Uint8Array(320 * 192 * 48);
    let i = 0;
    for (let z = 0; z < 48; z++) for (let y = 0; y < 192; y++) for (let x = 0; x < 320; x++) cells[i++] = core.voxel(x, y, z);
    const state = {
      player: Array.from({length:6}, (_, n) => core.player_state(n)),
      boom: Array.from({length:12}, (_, n) => core.boom_state(n)),
      materials: Array.from({length:16}, (_, m) => Array.from({length:4}, (_, n) => core.material_state(m, n)))
    };
    return {...state, terrainSha256: await hash(cells)};
  }
  function validate(value) {
    if (value?.schema !== 1 || value.fixedHz !== 60 || value.wasm !== wasm || !Array.isArray(value.commands) || !value.commands.length || value.commands.length > limit) throw new Error('Recording schema, WASM identity or tick count does not match.');
    for (const c of value.commands) if (!Array.isArray(c) || c.length !== 3 || !Number.isFinite(c[0]) || Math.abs(c[0]) > 1 || ![0,1].includes(c[1]) || ![0,1].includes(c[2])) throw new Error('Invalid fixed-step command.');
    if (!value.initial || !value.final) throw new Error('Recording has no boundary snapshots.');
    return structuredClone(value);
  }
  async function finish() {
    const previous = mode, token = generation;
    mode = 'checking';
    const final = await snapshot();
    if (token !== generation) return;
    if (previous === 'recording') { recording.final = final; result = {recordedTicks:recording.commands.length}; }
    else result = {matched:JSON.stringify(final) === JSON.stringify(recording.final), replayedTicks:cursor, actual:final, expected:recording.final};
    mode = 'paused';
    return result;
  }
  const api = {
    get status() { return {mode, ticks:mode === 'recording' ? recording.commands.length : cursor, limit, wasm, result}; },
    async record() {
      const token = ++generation; mode = 'checking'; result = null; recording = null; reset();
      const initial = await snapshot();
      if (token !== generation) return;
      recording = {schema:1, wasm, fixedHz:60, createdAt:new Date().toISOString(), initial, commands:[], final:null};
      cursor = 0; mode = 'recording';
    },
    stop() {
      if (mode === 'recording') return finish();
      if (mode === 'checking' || mode === 'replaying') { generation++; mode = 'paused'; result = {cancelled:true}; }
      return Promise.resolve(result);
    },
    async replay(value = recording) {
      const candidate = validate(value), token = ++generation;
      mode = 'checking'; result = null; reset();
      const initial = await snapshot();
      if (token !== generation) return;
      if (JSON.stringify(initial) !== JSON.stringify(candidate.initial)) { mode = 'paused'; result = {matched:false, reason:'Reset baseline differs'}; return; }
      recording = candidate; cursor = 0; mode = 'replaying';
    },
    export() { if (!recording?.final || !recording.commands.length) throw new Error('Stop a nonempty recording before saving.'); return structuredClone(recording); },
    cancel() { generation++; mode = 'idle'; result = {cancelled:true}; },
    before(command) {
      if (mode === 'checking' || mode === 'paused') return null;
      if (mode === 'replaying') return recording.commands[cursor++];
      if (mode === 'recording') recording.commands.push(command.slice());
      return command;
    },
    after() {
      if ((mode === 'recording' && recording.commands.length >= limit) || (mode === 'replaying' && cursor === recording.commands.length)) void finish();
    }
  };
  return api;
}
