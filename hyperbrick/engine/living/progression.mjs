// OPERATION LIVING WORLD: pure, ledger-driven progression. No renderer or save mutation.
// All unit and money fields use canonical decimal strings in persistent state.
export const SCHEMA = 1;
export const CELL_M = 0.025;
export const WHEAT_IDS = Object.freeze([13]); // Generator 3: material 12 is grass; 13 is canonical wheat.
export const ATTACHMENTS = Object.freeze({
  hand: Object.freeze({id:'hand', radiusCells:10, widthM:0.5}),
  standard: Object.freeze({id:'standard', radiusCells:60, widthM:3.0}),
  wide: Object.freeze({id:'wide', radiusCells:96, widthM:4.8, costCents:'15000'})
});
const INTRO = Object.freeze([
  Object.freeze({id:'first-cut', title:'First Cut', targetUnits:'20000', bonusCents:'10000'}),
  Object.freeze({id:'long-row', title:'The Long Row', targetUnits:'60000', bonusCents:'20000'})
]);
const UINT64 = (1n<<64n)-1n, LIMIT = (1n<<128n)-1n;
const fail = msg=>{throw new Error(msg)};
function units(v,max=LIMIT) {
  if (typeof v==='number' && !Number.isSafeInteger(v)) fail('Unsafe integer');
  if (!['string','number','bigint'].includes(typeof v) || !/^(0|[1-9]\d{0,38})$/.test(String(v))) fail('Invalid unsigned integer');
  const n=BigInt(v); if(n>max) fail('Integer exceeds bound'); return n;
}
const dec = (v,max)=>units(v,max).toString();
const plus = (a,b)=>dec(units(a)+units(b));
function id(v,label) {if(typeof v!=='string'||!v.length||v.length>128||!/^[-\w.:]+$/.test(v))fail('Invalid '+label);return v;}
function materialIds(v){if(!Array.isArray(v)||!v.length||v.length>16||new Set(v).size!==v.length||v.some(n=>!Number.isInteger(n)||n<1||n>255))fail('Invalid material catalogue');return [...v];}
export function normalizeLedger(v,ids){if(!Array.isArray(v)||v.length!==ids.length)fail('Ledger shape mismatch');return v.map(x=>dec(x,UINT64));}
const same = (a,b)=>a.length===b.length&&a.every((v,i)=>v===b[i]);
const num = (v,label)=>{if(!Number.isSafeInteger(v)||v<0)fail('Invalid '+label);return v};
function contract(v,stage,serial){
  if(v===null)return null;
  if(!v||typeof v!=='object')fail('Invalid contract');
  let offer;
  if(stage<INTRO.length) offer=INTRO[stage];
  else {const target=units(v.targetUnits);if(target<5000n||target>120000n)fail('Invalid generated target');offer=procedural(serial,target);}
  if(v.id!==offer.id||v.targetUnits!==offer.targetUnits||v.bonusCents!==offer.bonusCents||v.title!==offer.title)fail('Contract identity mismatch');
  const progress=units(v.progressUnits);if(progress>=units(offer.targetUnits))fail('Completed contract cannot remain active');
  return {...offer,progressUnits:progress.toString()};
}
export function validateState(v){
  if(!v||v.schema!==SCHEMA)fail('Unsupported progression schema');
  const worldId=id(v.worldId,'world ID'), campaignId=id(v.campaignId,'campaign ID');
  const ids=materialIds(v.materialIds), cursor=normalizeLedger(v.cursor,ids);
  if(!['campaign','sandbox'].includes(v.mode)||!['standard','wide'].includes(v.ownedAttachment))fail('Invalid mode or attachment');
  const stage=num(v.stage,'stage'), serial=num(v.serial,'serial'), revision=num(v.revision,'revision');
  if(stage>INTRO.length)fail('Invalid curated stage');
  const balanceCents=dec(v.balanceCents), salesCents=dec(v.salesCents), bonusesCents=dec(v.bonusesCents), spentCents=dec(v.spentCents);
  if(units(balanceCents)+units(spentCents)!==units(salesCents)+units(bonusesCents))fail('Currency conservation failure');
  if(spentCents!==(v.ownedAttachment==='wide'?ATTACHMENTS.wide.costCents:'0'))fail('Invalid purchase history');
  if(stage<INTRO.length&&serial!==0)fail('Invalid contract sequence');
  const active=contract(v.active,stage,serial);
  return {schema:SCHEMA,worldId,campaignId,materialIds:ids,cursor,mode:v.mode,stage,serial,revision,balanceCents,salesCents,bonusesCents,spentCents,ownedAttachment:v.ownedAttachment,active};
}
export function createCampaign({worldId,campaignId,delivered,materialIds:ids,mode='campaign'}){
  return validateState({schema:SCHEMA,worldId,campaignId,materialIds:ids,cursor:delivered,mode,stage:0,serial:0,revision:0,balanceCents:'0',salesCents:'0',bonusesCents:'0',spentCents:'0',ownedAttachment:'standard',active:null});
}
function next(s,change){return validateState({...s,...change,revision:s.revision+1});}
function procedural(serial,target){return {id:`field-${serial}`,title:'Clear the Field',targetUnits:dec(target),bonusCents:dec(target/4n)};}
// Availability must be a conservative host-provided bound on deliverable wheat, not world census.
export function offerContract(state,availableUnits){
  const s=validateState(state),available=units(availableUnits);
  if(s.mode!=='campaign'||s.active)return null;
  if(s.stage<INTRO.length){const o=INTRO[s.stage];return available>=units(o.targetUnits)?{...o}:null;}
  if(available<5000n)return null;
  let target=available/4n; if(target<5000n)target=5000n;if(target>120000n)target=120000n;
  return procedural(s.serial,target);
}
export function acceptContract(state,offerId,availableUnits){
  const s=validateState(state),offer=offerContract(s,availableUnits);
  if(!offer||offer.id!==offerId)fail('Contract unavailable');
  return next(s,{active:{...offer,progressUnits:'0'}});
}
export function cancelContract(state){const s=validateState(state);return s.active?next(s,{active:null}):s;}
export function setMode(state,mode){const s=validateState(state);return s.mode===mode?s:next(s,{mode});}
// Explicit engine delivery transaction. Only newly credited wheat deltas can advance a contract.
// Call inside the host's serialized command queue, never once per render frame.
export function applyDelivery(state,before,after){
  const s=validateState(state),a=normalizeLedger(before,s.materialIds),b=normalizeLedger(after,s.materialIds);
  if(!same(a,s.cursor))fail('Ledger cursor mismatch; restore a paired checkpoint or explicitly rebase a new campaign');
  let moved=0n,wheat=0n;for(let i=0;i<a.length;i++){const delta=units(b[i])-units(a[i]);if(delta<0n)fail('Delivered counter moved backwards');moved+=delta;if(s.materialIds[i]===13)wheat+=delta;}
  if(!moved)return {state:s,units:'0',saleCents:'0',bonusCents:'0',completed:null};
  if(s.mode==='sandbox')return {state:next(s,{cursor:b}),units:dec(moved),saleCents:'0',bonusCents:'0',completed:null};
  // First tuning pass: one fictional cent per delivered material cell, not real money.
  const sale=dec(moved);let active=s.active,stage=s.stage,serial=s.serial,bonus='0',completed=null;
  if(active){const progress=units(active.progressUnits)+wheat;
    if(progress>=units(active.targetUnits)){completed=active.id;bonus=active.bonusCents;active=null;if(stage<INTRO.length)stage++;else serial++;}
    else active={...active,progressUnits:dec(progress)};
  }
  return {state:next(s,{cursor:b,active,stage,serial,salesCents:plus(s.salesCents,sale),bonusesCents:plus(s.bonusesCents,bonus),balanceCents:plus(plus(s.balanceCents,sale),bonus)}),units:dec(moved),saleCents:sale,bonusCents:bonus,completed};
}
export function purchaseWideCutter(state){
  const s=validateState(state),cost=units(ATTACHMENTS.wide.costCents);
  if(s.mode!=='campaign')fail('Sandbox has free equipment; no purchase needed');
  if(s.ownedAttachment==='wide')return s;
  if(units(s.balanceCents)<cost)fail('Insufficient funds');
  return next(s,{ownedAttachment:'wide',balanceCents:dec(units(s.balanceCents)-cost),spentCents:plus(s.spentCents,cost)});
}
export function toolSpec(state,tool){const s=validateState(state);if(tool==='hand')return ATTACHMENTS.hand;if(tool!=='tractor')fail('Unknown tool');return ATTACHMENTS[s.mode==='sandbox'?'wide':s.ownedAttachment];}
