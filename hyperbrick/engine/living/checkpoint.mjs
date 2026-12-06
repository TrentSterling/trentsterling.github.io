import {validateState,normalizeLedger} from './progression.mjs';
const bytes=v=>{if(!(v instanceof Uint8Array)||!v.length)throw Error('Expected nonempty Uint8Array core save');return v;};
const hex=async v=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',v)),b=>b.toString(16).padStart(2,'0')).join('');
const enc=new TextEncoder();
export async function encodePortable(record){
  await verifyCheckpoint(record);const {core,...meta}=record,header=enc.encode(JSON.stringify(meta));
  if(header.length>1048576)throw Error('Checkpoint header exceeds bound');
  const prefix=new Uint8Array(8);prefix.set([72,66,80,49]);new DataView(prefix.buffer).setUint32(4,header.length,true);
  return new Blob([prefix,header,core],{type:'application/octet-stream'});
}
export async function decodePortable(bytes){
  if(bytes.length<8||bytes[0]!==72||bytes[1]!==66||bytes[2]!==80||bytes[3]!==49)throw Error('Invalid paired save header');
  const size=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength).getUint32(4,true);
  if(size>1048576||8+size>=bytes.length)throw Error('Invalid paired save length');
  const record={...JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(8,8+size))),core:bytes.slice(8+size)};
  await verifyCheckpoint(record);return record;
}
const ledgerMatch=(s,v)=>normalizeLedger(v,s.materialIds).every((n,i)=>n===s.cursor[i]);
function viewState(v){
  if(v==null)return null;
  const vector=p=>Array.isArray(p)&&p.length===3&&p.every(n=>Number.isFinite(n)&&Math.abs(n)<1e6);
  if(!vector(v.position)||![v.yaw,v.pitch].every(Number.isFinite)||!v.tractor||!vector(v.tractor.position)||![v.tractor.yaw,v.tractor.pitch,v.tractor.roll].every(Number.isFinite))throw Error('Invalid saved player or machine pose');
  return JSON.parse(JSON.stringify(v));
}
// Host must capture world ID, ledger and save bytes under the same command barrier.
export async function createCheckpoint(state,snapshot,view=null){
  const s=validateState(state);if(snapshot.worldId!==s.worldId||!ledgerMatch(s,snapshot.delivered))throw Error('Core and campaign are not at the same checkpoint');
  const core=bytes(snapshot.bytes).slice(),stateJson=JSON.stringify(s);
  const [coreHash,stateHash]=await Promise.all([hex(core),hex(enc.encode(stateJson))]);
  const viewJson=JSON.stringify(viewState(view)),viewHash=await hex(enc.encode(viewJson));
  return {schema:2,id:`${coreHash}.${stateHash}.${viewHash}`,coreHash,stateHash,core,stateJson,viewJson,viewHash};
}
export async function verifyCheckpoint(record){
  if(!record||![1,2].includes(record.schema))throw Error('Unknown checkpoint format');
  const {id,coreHash:expectedCore,stateHash:expectedState,stateJson}=record;
  const core=bytes(record.core).slice(),s=validateState(JSON.parse(stateJson)),json=JSON.stringify(s);
  if(json!==stateJson)throw Error('Noncanonical progression state');
  const [coreHash,stateHash]=await Promise.all([hex(core),hex(enc.encode(json))]);
  let view=null,viewHash,viewJson,expectedId=`${coreHash}.${stateHash}`;
  if(record.schema===2){view=viewState(JSON.parse(record.viewJson));viewJson=JSON.stringify(view);viewHash=await hex(enc.encode(viewJson));if(viewJson!==record.viewJson||viewHash!==record.viewHash)throw Error('View digest mismatch');expectedId+=`.${viewHash}`;}
  if(expectedCore!==coreHash||expectedState!==stateHash||id!==expectedId)throw Error('Checkpoint digest mismatch');
  return {schema:record.schema,state:s,bytes:core,id,coreHash,stateHash,view,viewJson,viewHash};
}
// Import into an isolated candidate first. Only the caller may swap the current active world.
export async function stageRestore(record,loadCandidate){
  const v=await verifyCheckpoint(record),candidate=await loadCandidate(v.bytes);
  if(candidate.worldId!==v.state.worldId||!ledgerMatch(v.state,candidate.delivered))throw Error('Restored core ledger does not match progression');
  return {state:v.state,candidate,view:v.view};
}
export function openCheckpointStore(name='hyperbrick-living-world-v1'){
  return new Promise((resolve,reject)=>{const req=indexedDB.open(name,1);req.onupgradeneeded=()=>req.result.createObjectStore('slots');req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);req.onblocked=()=>reject(Error('Checkpoint store blocked'));});
}
export function readSlot(db,slot){return new Promise((resolve,reject)=>{const tx=db.transaction('slots','readonly'),r=tx.objectStore('slots').get(slot);r.onsuccess=()=>resolve(r.result??null);r.onerror=()=>reject(r.error);});}
// A single transaction updates both current and previous checkpoint. Reject stale tabs.
export async function writeSlot(db,slot,expectedId,record){
  // Rebuild from verified copies so callers cannot mutate queued bytes during hashing/IDB I/O.
  const verified=await verifyCheckpoint(record),safe={schema:verified.schema,id:verified.id,coreHash:verified.coreHash,stateHash:verified.stateHash,core:verified.bytes,stateJson:JSON.stringify(verified.state)};
  if(verified.schema===2)Object.assign(safe,{viewJson:verified.viewJson,viewHash:verified.viewHash});
  return new Promise((resolve,reject)=>{
    const tx=db.transaction('slots','readwrite'),store=tx.objectStore('slots'),r=store.get(slot);let conflict=false;
    tx.oncomplete=()=>resolve(safe.id);tx.onabort=()=>reject(conflict?Error('Stale checkpoint writer'):tx.error??Error('Checkpoint transaction aborted'));tx.onerror=()=>{};
    r.onsuccess=()=>{const old=r.result??null;if((old?.current?.id??null)!==expectedId){conflict=true;tx.abort();return;}if(old?.current?.id===safe.id)return;store.put({current:safe,previous:old?.current??null},slot);};
  });
}
