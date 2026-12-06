/** Stable brick payload slots. Derived cache only: Rust remains authoritative. */
export class ResidentAtlas {
  constructor(){this.entries=new Map();this.free=[];this.nextSlot=0;this.payload=new Uint32Array(128);this.headers=new Uint32Array(4);this.worldKey='';}
  reset(){this.entries.clear();this.free=[];this.nextSlot=0;this.payload=new Uint32Array(128);this.headers=new Uint32Array(4);this.sourceLevels=null;this.lastPacked=null;}
  build(snapshot){
    const levels=[...snapshot.levels].sort((a,b)=>a.step-b.step);
    if(!levels.length){
      if(!snapshot.groundProfile)throw Error('Resident atlas requires clipmaps or the exact-ground profile.');
      if(!this.emptyPacked){this.reset();this.emptyPacked={headers:new Uint32Array(4),payload:new Uint32Array(1),metadata:[],headerRanges:[[0,4]],payloadRanges:[[0,1]],heightWords:0,reusedBricks:0,changedBricks:0,residentBricks:0};return this.emptyPacked;}
      return {...this.emptyPacked,headerRanges:[],payloadRanges:[]};
    }
    this.emptyPacked=null;if(levels.length>6)throw Error('Resident atlas requires at most six levels.');
    const worldKey=[snapshot.stats?.seed,snapshot.stats?.side,snapshot.stats?.scene,snapshot.stats?.generatorVersion].join('/');
    if(this.worldKey!==worldKey){this.reset();this.worldKey=worldKey;}
    if(this.lastPacked&&this.sourceLevels?.length===levels.length&&levels.every((l,i)=>l===this.sourceLevels[i]))return {...this.lastPacked,headerRanges:[],payloadRanges:[],changedBricks:0,reusedBricks:this.entries.size};
    let headerWords=0,heightWords=0;const live=new Set();
    for(const l of levels){
      if(!(l.headers instanceof Uint32Array)||!(l.payload instanceof Uint32Array)||l.dims.some(n=>!Number.isInteger(n)||n<8||n%8))throw Error('Invalid resident brick data.');
      if(l.headers.length!==l.dims.reduce((a,n)=>a*n/8,1)*4)throw Error('Directory and dimensions disagree.');
      headerWords+=l.headers.length;heightWords+=l.dims[0]/8*l.dims[2]/8;
      const origin=l.originCells||l.origin.map(v=>Math.round(v/.025)),[nx,ny,nz]=l.dims.map(v=>v/8);
      for(let z=0;z<nz;z++)for(let y=0;y<ny;y++)for(let x=0;x<nx;x++){
        const i=4*(x+nx*(y+ny*z));if(l.headers[i+1]===2)live.add(this.key(l.step,origin,x,y,z));
      }
    }
    // Slots absent from this immutable snapshot may be reused; queue ordering protects previous submissions.
    for(const [key,value]of this.entries)if(!live.has(key)){this.free.push(value.slot);this.entries.delete(key);}
    const headers=new Uint32Array(Math.max(4,headerWords+heightWords)),payloadRanges=[];const metadata=[];
    let h=0,ho=headerWords,reused=0,changed=0;
    for(const l of levels){
      const origin=l.originCells||l.origin.map(v=>Math.round(v/.025)),[nx,ny,nz]=l.dims.map(v=>v/8);
      for(let z=0;z<nz;z++)for(let y=0;y<ny;y++)for(let x=0;x<nx;x++){
        const i=4*(x+nx*(y+ny*z)),mode=l.headers[i+1];if(mode>2)throw Error('Unsupported brick mode.');
        let pointer=0;
        if(mode===2){
          const offset=l.headers[i];if(offset+128>l.payload.length)throw Error('Invalid brick payload pointer.');
          const data=l.payload.subarray(offset,offset+128),key=this.key(l.step,origin,x,y,z);let entry=this.entries.get(key);
          if(!entry){entry={slot:this.free.pop()??this.nextSlot++};this.entries.set(key,entry);}
          pointer=entry.slot*128;
          if(pointer+128>this.payload.length){const next=new Uint32Array(Math.max(pointer+128,this.payload.length*2));next.set(this.payload);this.payload=next;}
          let same=entry.valid===true;for(let j=0;same&&j<128;j++)if(this.payload[pointer+j]!==data[j])same=false;
          if(same)reused++;else{this.payload.set(data,pointer);payloadRanges.push([pointer,128]);entry.valid=true;changed++;}
        }
        // Revision is snapshot metadata, not a reason to dirty every unchanged directory entry.
        headers[h+i]=pointer;headers[h+i+1]=mode;headers[h+i+2]=l.headers[i+2];headers[h+i+3]=0;
        if(mode)headers[ho+x+nx*z]=Math.max(headers[ho+x+nx*z],(y+1)*8);
      }
      metadata.push({origin,dims:l.dims,step:l.step,headerOffset:h,payloadOffset:0,heightOffset:ho,offsets:[h,0,ho]});h+=l.headers.length;ho+=nx*nz;
    }
    const headerRanges=diffRanges(this.headers,headers);this.headers=headers;
    const payload=this.payload.subarray(0,Math.max(128,this.nextSlot*128));
    this.sourceLevels=levels;this.lastPacked={headers,payload,metadata,headerRanges,payloadRanges:mergeRanges(payloadRanges),heightWords,reusedBricks:reused,changedBricks:changed,residentBricks:this.entries.size};return this.lastPacked;
  }
  key(step,origin,x,y,z){return `${step}:${origin[0]+x*8*step},${origin[1]+y*8*step},${origin[2]+z*8*step}`;}
}
export function diffRanges(previous,next){
  const out=[];let start=-1,last=-1;
  for(let i=0;i<next.length;i++)if(i>=previous.length||previous[i]!==next[i]){if(start<0)start=i;else if(i-last>32){out.push([start,last-start+1]);start=i;}last=i;}
  if(start>=0)out.push([start,last-start+1]);return out;
}
export function mergeRanges(ranges){
  ranges.sort((a,b)=>a[0]-b[0]);const out=[];
  for(const r of ranges){const last=out.at(-1);if(last&&r[0]<=last[0]+last[1]+32)last[1]=Math.max(last[0]+last[1],r[0]+r[1])-last[0];else out.push(r.slice());}return out;
}
