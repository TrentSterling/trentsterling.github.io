/** Stable slots for exact Rust-generated plant boxes. No material ownership lives here. */
export class PlantAtlas {
  constructor(){this.entries=new Map();this.bins=new Map();this.free=[];this.next=0;this.data=new Float32Array(8);this.revision=0;}
  indexEntry(key,entry){const bin=`${Math.floor(entry.x/64)},${Math.floor(entry.z/64)}`;entry.bin=bin;let keys=this.bins.get(bin);if(!keys){keys=new Set();this.bins.set(bin,keys);}keys.add(key);}
  unindexEntry(key,entry){const keys=this.bins.get(entry.bin);if(keys){keys.delete(key);if(!keys.size)this.bins.delete(entry.bin);}}
  candidates(bounds,full){if(full||!bounds)return this.entries.keys();const keys=new Set();for(let z=Math.floor(bounds[1]/64);z<=Math.floor((bounds[3]-.001)/64);z++)for(let x=Math.floor(bounds[0]/64);x<=Math.floor((bounds[2]-.001)/64);x++)for(const key of this.bins.get(`${x},${z}`)||[])keys.add(key);return keys;}
  update(records,bounds,revision,{full=false}={}){
    if(!(records instanceof Float32Array)||records.length%8)throw Error('Plant boxes require eight floats per record.');
    if(revision<this.revision)return {ignored:true,ranges:[],data:this.data.subarray(0,this.next*8),count:this.next};
    const seen=new Set(),counts=new Map(),pending=[];
    for(let i=0;i<records.length;i+=8){const id=records[i+7],ordinal=counts.get(id)||0;counts.set(id,ordinal+1);const key=`${id}:${ordinal}`;seen.add(key);pending.push([key,i]);}
    const ranges=[];let visitedEntries=0;
    for(const key of this.candidates(bounds,full)){const entry=this.entries.get(key);visitedEntries++;
      const within=full||!bounds||(entry.x>=bounds[0]&&entry.x<bounds[2]&&entry.z>=bounds[1]&&entry.z<bounds[3]);
      if(within&&!seen.has(key)){this.data.fill(0,entry.slot*8,entry.slot*8+8);this.free.push(entry.slot);this.unindexEntry(key,entry);this.entries.delete(key);ranges.push([entry.slot*8,8]);}
    }
    for(const[key,i]of pending){let entry=this.entries.get(key);const x=records[i]/.025,z=records[i+2]/.025;if(!entry){entry={slot:this.free.pop()??this.next++,x,z};this.entries.set(key,entry);this.indexEntry(key,entry);}else if(entry.x!==x||entry.z!==z){this.unindexEntry(key,entry);entry.x=x;entry.z=z;this.indexEntry(key,entry);}
      const offset=entry.slot*8;if(offset+8>this.data.length){const next=new Float32Array(Math.max(offset+8,this.data.length*2));next.set(this.data);this.data=next;}
      let different=false;for(let j=0;j<8;j++)if(this.data[offset+j]!==records[i+j]){different=true;break;}
      if(different){this.data.set(records.subarray(i,i+8),offset);ranges.push([offset,8]);}
    }
    this.revision=revision;
    return {ranges,data:this.data.subarray(0,Math.max(8,this.next*8)),count:this.next,visibleBoxes:this.entries.size,revision,visitedEntries};
  }
  updateTiles(batch){
    if(batch.revision<this.revision)return {ignored:true};
    const ranges=[];let visitedEntries=0;const apply=(records,bounds,full=false)=>{const u=this.update(records,bounds,batch.revision,{full});for(const range of u.ranges)ranges.push(range);visitedEntries+=u.visitedEntries||0;};
    if(batch.reset)apply(new Float32Array(0),null,true);
    for(const tile of batch.exited)apply(new Float32Array(0),tile.bounds);
    for(const tile of batch.patches)apply(tile.records,tile.bounds);
    this.revision=batch.revision;return {ranges,data:this.data.subarray(0,Math.max(8,this.next*8)),count:this.next,visibleBoxes:this.entries.size,revision:this.revision,visitedEntries};
  }
}
