// One explicit census per disposable worker. Its synchronous canonical scan
// cannot block the ordered gameplay/residency worker.
import { WorldCore } from './world.js';
self.onmessage=async event=>{
  const {bytes,cacheEpoch,revision}=event.data;
  try{
    let start=performance.now();const world=await WorldCore.load({worker:false}),initializationMs=performance.now()-start;
    start=performance.now();world.load(bytes);const canonicalLoadMs=performance.now()-start;
    self.postMessage({phase:'computing',cacheEpoch,revision});
    start=performance.now();const result=world.census(),censusMs=performance.now()-start;
    self.postMessage({result,cacheEpoch,revision,transport:{initializationMs,canonicalLoadMs,censusMs,canonicalSaveBytes:bytes.byteLength,scope:'Explicit one-off canonical census in a separate disposable worker; not part of the gameplay command queue.'}});
  }catch(error){self.postMessage({error:String(error?.message||error),cacheEpoch,revision});}
};
