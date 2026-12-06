import {WorldCore} from '../world.js';
import {createCampaign,validateState,offerContract,acceptContract,cancelContract,purchaseWideCutter,toolSpec,applyDelivery} from './progression.mjs';
import {createCheckpoint,stageRestore,openCheckpointStore,readSlot,writeSlot} from './checkpoint.mjs';

export const MATERIAL_IDS=Object.freeze(Array.from({length:16},(_,i)=>i+1));
export const identity=world=>`v${world.api.core_meta(13)}:${world.api.core_meta(0)}:${world.api.core_meta(1)}:${world.api.core_meta(2)}`;
export const delivered=world=>MATERIAL_IDS.map(m=>BigInt.asUintN(64,world.api.core_ledger(m,3)).toString());
export class LivingSession {
  constructor(world,{isAtDepot,onChange=()=>{},getView=()=>null,setView=()=>{}}){this.world=world;this.isAtDepot=isAtDepot;this.onChange=onChange;this.getView=getView;this.setView=setView;this.expectedId=null;this.mode='campaign';this.state=null;this.db=null;this.writes=Promise.resolve();}
  async open({reset=false,installSandbox=true}={}){
    this.db??=await openCheckpointStore();this.worldId=identity(this.world);this.slot=`${this.worldId}:${this.mode}`;
    const saved=await readSlot(this.db,this.slot);this.expectedId=saved?.current?.id??null;
    if(saved&&!reset){
      let restored;
      try{restored=await this.stage(saved.current);}catch(error){if(!saved.previous)throw error;restored=await this.stage(saved.previous);this.recoveredPrevious=true;}
      this.world.load(restored.candidate.bytes);this.state=restored.state;this.setView(restored.view);
    }else this.state=createCampaign({worldId:this.worldId,campaignId:`local-${this.mode}`,delivered:delivered(this.world),materialIds:MATERIAL_IDS,mode:this.mode});
    if(installSandbox&&this.mode==='sandbox'&&(!saved||reset))this.installWide();
    this.onChange(this.state);return this;
  }
  async stage(record){return stageRestore(record,async bytes=>{
    const candidate=await WorldCore.load({worker:false});
    try{candidate.load(bytes);return{bytes,worldId:identity(candidate),delivered:delivered(candidate)};}finally{candidate.destroy();}
  });}
  capture(bytes=this.world.save()){
    // Everything above the first await is one JS command barrier. Subsequent
    // edits can proceed while this immutable pair is hashed and committed.
    const state=structuredClone(this.state),snapshot={worldId:identity(this.world),delivered:delivered(this.world),bytes};
    return createCheckpoint(state,snapshot,this.getView());
  }
  async persist(recordPromise=this.capture()){
    const slot=this.slot;
    const write=this.writes.then(async()=>{
      if(this.slot!==slot)throw Error('Checkpoint slot changed before write');
      const record=await recordPromise,id=await writeSlot(this.db,slot,this.expectedId,record);
      this.expectedId=id;return id;
    });this.writes=write.catch(()=>{});return write;
  }
  available(position){
    const a=this.world.api,x=Math.floor(position[0]/.025),z=Math.floor(position[2]/.025);
    return (BigInt.asUintN(64,a.core_available_wheat?.(x,z,128)??0n)
      +BigInt.asUintN(64,a.core_ledger(13,1))+BigInt.asUintN(64,a.core_ledger(13,2))).toString();
  }
  installWide(){
    if(!this.world.api.core_tractor_install_wide?.())throw Error('Wide cutter installation rejected; existing machine preserved.');
    this.world.cachedHash=null;this.world.workerNeedsSync='attachment installation';
  }
  radius(){return Math.min(toolSpec(this.state,'tractor').radiusCells,this.world.api.core_tractor_cutter_radius?.()??60);}
  snapshotState(){return structuredClone(this.state);}
  restoreState(state){
    const next=validateState(state);if(next.worldId!==identity(this.world)||JSON.stringify(next.cursor)!==JSON.stringify(delivered(this.world)))throw Error('Undo campaign/core mismatch');
    this.state=next;this.mode=next.mode;this.worldId=next.worldId;this.slot=`${this.worldId}:${this.mode}`;this.onChange(this.state);
  }
  async dispatch(command,position){
    if(command.type==='set-mode'){
      if(!['campaign','sandbox'].includes(command.mode))throw Error('Unknown play mode');
      if(command.mode===this.mode)return;
      await this.persist();
      const prior={bytes:this.world.save(),state:this.snapshotState(),mode:this.mode,slot:this.slot,worldId:this.worldId,expectedId:this.expectedId,view:this.getView()};
      try{this.mode=command.mode;await this.open();await this.persist();return{worldChanged:true};}
      catch(error){this.world.load(prior.bytes);Object.assign(this,{state:prior.state,mode:prior.mode,slot:prior.slot,worldId:prior.worldId,expectedId:prior.expectedId});this.setView(prior.view);throw error;}
    }
    const previous=this.world.save(),progress=this.snapshotState();let result;
    try{
      switch(command.type){
        case 'accept-contract':this.state=acceptContract(this.state,command.id,this.available(position));break;
        case 'cancel-contract':this.state=cancelContract(this.state);break;
        case 'purchase-wide':
          if(!this.isAtDepot())throw Error('Fit attachments at the barn delivery pad.');
          if(this.state.ownedAttachment==='wide')throw Error('Wide cutter already owned; damaged parts remain damaged.');
          this.state=purchaseWideCutter(this.state);this.installWide();break;
        case 'deliver':{
          if(!this.isAtDepot())throw Error('Deliver at the barn pad.');
          const before=delivered(this.world),held=MATERIAL_IDS.map(m=>BigInt.asUintN(64,this.world.api.core_ledger(m,2)));
          const expected=before.map((v,i)=>(BigInt(v)+held[i]).toString());
          result=applyDelivery(this.state,before,expected);
          this.world.deliver();
          if(JSON.stringify(delivered(this.world))!==JSON.stringify(expected)||MATERIAL_IDS.some(m=>this.world.api.core_ledger(m,2)!==0n))throw Error('Delivery ledger verification failed');
          this.state=result.state;break;
        }
        default:throw Error('Unknown progression command');
      }
      await this.persist();this.onChange(this.state);return result;
    }catch(error){this.world.load(previous);this.state=progress;this.onChange(this.state);throw error;}
  }
  close(){this.db?.close();this.db=null;}
}
