import {applyDelivery,normalizeLedger,toolSpec,validateState} from './progression.mjs';
// Verified historical signatures: core_ledger(material,stage), core_deliver(), core_sweep(...).
// Current v0.4+ ABI and crop material IDs must be checked before integration.
export function createCoreBridge(exports,{isAtDepot,ensureAttachment,materialIds}){
  for(const key of ['core_ledger','core_deliver','core_sweep','core_meta'])if(typeof exports[key]!=='function')throw Error(`Missing core export: ${key}`);
  if(typeof isAtDepot!=='function'||typeof ensureAttachment!=='function'||!Array.isArray(materialIds))throw Error('Explicit host integration required');
  const ids=[...materialIds];
  const ledger=stage=>normalizeLedger(ids.map(m=>{const value=exports.core_ledger(m,stage);return typeof value==='bigint'?BigInt.asUintN(64,value):value;}),ids);
  const check=s=>{const v=validateState(s);if(v.materialIds.join(',')!==ids.join(','))throw Error('Material catalogue mismatch');return v;};
  let poisoned=false;
  const assertReady=()=>{if(poisoned)throw Error('Uncertain engine transaction: restore a verified paired checkpoint before continuing');};
  return Object.freeze({
    readDelivered:()=>ledger(3),
    deliver(state){
      assertReady();const s=check(state);
      if(isAtDepot()!==true)throw Error('Delivery requires the real depot');
      const before=ledger(3),held=ledger(2),expected=before.map((v,i)=>(BigInt(v)+BigInt(held[i])).toString());
      // Preflight all progression validation before calling the authoritative engine.
      const result=applyDelivery(s,before,expected);
      try{
        exports.core_deliver();
        const after=ledger(3);
        if(exports.core_meta(8)!==0||after.some((v,i)=>v!==expected[i])||ledger(2).some(v=>v!=='0'))throw Error('Authoritative delivery did not match the preflight');
        return result;
      }catch(e){poisoned=true;throw e;}
    },
    sweep(state,tool,a,b){
      assertReady();const s=check(state),spec=toolSpec(s,tool);
      if(![a,b].every(p=>Array.isArray(p)&&p.length===3&&p.every(v=>Number.isInteger(v)&&Math.abs(v)<=131072)))throw Error('Invalid sweep coordinates');
      if(Math.abs(a[0]-b[0])>512||Math.abs(a[2]-b[2])>512)throw Error('Sweep segment exceeds historical core admission');
      // The host must set canonical geometry/collision and confirm matching visible attachment before cutting.
      if(ensureAttachment(spec)!==true)throw Error('Attachment geometry not ready');
      const changed=exports.core_sweep(...a,...b,spec.radiusCells,1);
      if(exports.core_meta(8)!==0)throw Error('Core rejected harvest sweep');
      return changed;
    }
  });
}
