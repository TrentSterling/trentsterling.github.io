const DB='hyperbrick-exhibit-v040-worlds-v1';
function open(){return new Promise((resolve,reject)=>{const r=indexedDB.open(DB,1);r.onupgradeneeded=()=>r.result.createObjectStore('worlds',{keyPath:'key'});r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});}
// Generator one keeps its exact v0.2 key. The living field never overwrites it.
export const worldKey=({seed,side,scene,generatorVersion=1})=>`v${generatorVersion}:${seed>>>0}:${side}:${scene}`;
export async function readWorld(key){const db=await open();try{return await new Promise((resolve,reject)=>{const r=db.transaction('worlds').objectStore('worlds').get(key);r.onsuccess=()=>resolve(r.result||null);r.onerror=()=>reject(r.error);});}finally{db.close();}}
export async function writeWorld(key,bytes,camera){const db=await open();try{await new Promise((resolve,reject)=>{const tx=db.transaction('worlds','readwrite');tx.objectStore('worlds').put({key,bytes:new Uint8Array(bytes),camera,savedAt:new Date().toISOString()});tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error||new Error('Save transaction aborted'));});}finally{db.close();}}
export async function hashBytes(bytes){const h=await crypto.subtle.digest('SHA-256',bytes);return [...new Uint8Array(h)].map(x=>x.toString(16).padStart(2,'0')).join('');}
export function saveBlob(blob,filename){const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=filename;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),30000);}
