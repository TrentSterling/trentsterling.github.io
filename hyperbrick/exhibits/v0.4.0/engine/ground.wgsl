// Exact Rust-authored ground, with conservative hierarchical empty-space skips.
// Coordinates during traversal are 25 mm canonical cells. Legacy clip tracing
// remains in trace.wgsl; this profile owns only ground outside exact scene boxes.
struct Level { origin_step:vec4<f32>, dims:vec4<u32>, offsets:vec4<u32> };
struct Params {
  origin:vec4<f32>, forward_fov:vec4<f32>, right_aspect:vec4<f32>, up_time:vec4<f32>,
  sun:vec4<f32>, world:vec4<f32>, frame:vec4<u32>, selection:vec4<f32>, options:vec4<f32>,
  levels:array<Level,6>
};
struct GroundRegion { lo:vec4<i32>, hi:vec4<i32> };
struct GroundInfo {
  dimensions:vec4<u32>, storage:vec4<u32>, reserved:array<vec4<u32>,2>,
  levels:array<vec4<u32>,11>, regions:array<GroundRegion,10>, palette:array<vec4<u32>,3>
};
@group(0) @binding(0) var<uniform> u:Params;
@group(0) @binding(1) var<storage,read> ground_field:array<u32>;
@group(0) @binding(2) var<storage,read> ground_bounds:array<u32>;
@group(0) @binding(3) var<storage,read> ground_directory:array<u32>;
@group(0) @binding(4) var<storage,read> ground_payload_a:array<u32>;
@group(0) @binding(5) var<storage,read> ground_payload_b:array<u32>;
@group(0) @binding(6) var image:texture_storage_2d<rgba8unorm,write>;
@group(0) @binding(7) var distances:texture_storage_2d<r32float,write>;
@group(0) @binding(8) var<uniform> ground:GroundInfo;
const FAR:f32=1.0e20;
struct Interval { entry:f32, exit:f32, normal:vec3<f32> };
struct Hit { material:u32, position:vec3<f32>, normal:vec3<f32>, distance:f32, step:f32, iterations:u32, level:u32 };
fn safe_dir(d:vec3<f32>)->vec3<f32>{return select(vec3<f32>(-1.0),vec3<f32>(1.0),d>=vec3<f32>(0.0))*max(abs(d),vec3<f32>(1.0e-10));}
fn canonical_origin(metres:vec3<f32>)->vec3<f32>{return floor(metres*10240.0+0.5)/256.0;}
fn box_interval(ro:vec3<f32>,rd:vec3<f32>,lo:vec3<f32>,hi:vec3<f32>)->Interval{
  var near=vec3<f32>(-FAR);var far=vec3<f32>(FAR);
  for(var axis=0u;axis<3u;axis++){
    if(abs(rd[axis])<1.0e-9){if(ro[axis]<lo[axis]||ro[axis]>=hi[axis]){return Interval(FAR,-FAR,vec3<f32>(0.0,1.0,0.0));}}
    else{let a=(lo[axis]-ro[axis])/rd[axis];let b=(hi[axis]-ro[axis])/rd[axis];near[axis]=min(a,b);far[axis]=max(a,b);}
  }
  var n=vec3<f32>(0.0);
  if(near.x>=near.y&&near.x>=near.z){n.x=-sign(rd.x);}else if(near.y>=near.z){n.y=-sign(rd.y);}else{n.z=-sign(rd.z);}
  return Interval(max(near.x,max(near.y,near.z)),min(far.x,min(far.y,far.z)),n);
}
fn ground_hash(key:u32)->u32{var h=key;h^=h>>16u;h*=0x7feb352du;h^=h>>15u;h*=0x846ca68bu;return h^(h>>16u);}
fn override_descriptor(cell:vec3<i32>)->u32{
  let brick=vec3<i32>(floor(vec3<f32>(cell)/8.0));
  let key=0x80000000u|u32(brick.x+512)|(u32(brick.y+80)<<10u)|(u32(brick.z+512)<<18u);
  let hash=ground_hash(key);
  for(var probe_index=0u;probe_index<64u;probe_index++){
    if(probe_index>=ground.storage.y){break;}
    let index=((hash+probe_index)&ground.storage.x)*2u;let found=ground_directory[index];
    if(found==key){return ground_directory[index+1u];}if(found==0u){break;}
  }
  return 0u;
}
fn payload_word(index:u32)->u32{if(index<ground.storage.z){return ground_payload_a[index];}return ground_payload_b[index-ground.storage.z];}
fn override_material(cell:vec3<i32>,descriptor:u32)->u32{
  let mode=descriptor&3u;let offset=(descriptor&0x0ffffffcu)>>2u;
  if(mode==0u){return 255u;}if(mode==1u){return offset;}
  let local=vec3<u32>(cell-vec3<i32>(floor(vec3<f32>(cell)/8.0))*8);
  let index=local.x+8u*(local.y+8u*local.z);
  if(mode==2u){return (payload_word(offset+index/4u)>>((index%4u)*8u))&255u;}
  let count=payload_word(offset);var lo=0u;var hi=count;
  for(var i=0u;i<6u;i++){if(lo>=hi){break;}let middle=(lo+hi)/2u;let word=payload_word(offset+1u+middle);let found=word&511u;if(found==index){return word>>9u;}if(found<index){lo=middle+1u;}else{hi=middle;}}
  return 255u;
}
fn ground_descriptor(cell:vec3<i32>)->u32{
  let half_side=i32(ground.dimensions.x/2u);let tile=vec2<u32>((cell.xz+vec2<i32>(half_side))/4);
  return ground_field[tile.x+tile.y*ground.dimensions.y];
}
fn baseline_material(cell:vec3<i32>,descriptor:u32)->u32{
  if((descriptor&0x80000000u)==0u){return 0u;}let height=i32(descriptor&2047u)-640;
  if(cell.y>=height){return 0u;}
  if(cell.y==height-1){let local=vec2<u32>(cell.xz-vec2<i32>(floor(vec2<f32>(cell.xz)/4.0))*4);return select(1u,16u,((descriptor>>(15u+local.x+4u*local.y))&1u)!=0u);}
  if(cell.y>=height-14){return 2u;}let phase=(descriptor>>11u)&15u;let index=((u32(cell.y+640)+phase)/24u)%11u;
  return ground.palette[index/4u][index%4u];
}
fn scene_region(p:vec3<f32>)->u32{
  for(var i=0u;i<10u;i++){if(i>=ground.storage.w){break;}if(all(p>=vec3<f32>(ground.regions[i].lo.xyz))&&all(p<vec3<f32>(ground.regions[i].hi.xyz))){return i;}}
  return 10u;
}
fn material_at(p:vec3<f32>)->u32{
  let half_side=f32(ground.dimensions.x)*0.5;
  if(p.x< -half_side||p.z< -half_side||p.x>=half_side||p.z>=half_side||p.y< -640.0||p.y>=512.0||scene_region(p)<10u){return 0u;}
  let cell=vec3<i32>(floor(p));let exact=override_material(cell,override_descriptor(cell));
  if(exact!=255u){return exact;}return baseline_material(cell,ground_descriptor(cell));
}
// Division/multiply rounding can leave an inward entry exactly on the
// exclusive upper plane. Select its adjacent interior float for cell lookup;
// hit distances stay on the original ray, and exiting samples never clamp.
fn upper_interior(value:f32)->f32{if(value>0.0){return bitcast<f32>(bitcast<u32>(value)-1u);}if(value<0.0){return bitcast<f32>(bitcast<u32>(value)+1u);}return -0.000001;}
fn root_sample(p:vec3<f32>,rd:vec3<f32>,lo:vec3<f32>,hi:vec3<f32>)->vec3<f32>{var q=p;for(var i=0u;i<3u;i++){if(q[i]>=hi[i]&&rd[i]<0.0){q[i]=upper_interior(hi[i]);}else if(q[i]<lo[i]&&rd[i]>0.0){q[i]=lo[i];}}return q;}
// Exact product ordering is needed only when rounded crossing distances are
// nearly equal. Positive normal f32 factors have at most24 mantissa bits, so
// two16-bit integer limbs retain their complete48-bit product without f64.
fn positive_product(a:f32,b:f32)->vec3<u32>{
  if(a==0.0||b==0.0){return vec3<u32>(0u);}let aa=bitcast<u32>(a);let bb=bitcast<u32>(b);let am=(aa&0x7fffffu)|0x800000u;let bm=(bb&0x7fffffu)|0x800000u;
  let low=(am&65535u)*(bm&65535u);let middle=(am>>16u)*(bm&65535u)+(am&65535u)*(bm>>16u);var l=low+(middle<<16u);var h=(am>>16u)*(bm>>16u)+(middle>>16u)+select(0u,1u,l<low);var exponent=((aa>>23u)&255u)+((bb>>23u)&255u);
  if(h<32768u){h=(h<<1u)|(l>>31u);l<<=1u;exponent-=1u;}return vec3<u32>(exponent,h,l);
}
fn crossing_order(a:u32,b:u32,boundary:vec3<f32>,ro:vec3<f32>,rd:vec3<f32>,times:vec3<f32>)->i32{
  if(abs(rd[a])<1.0e-9){return select(1,0,abs(rd[b])<1.0e-9);}if(abs(rd[b])<1.0e-9){return -1;}
  if(abs(times[a]-times[b])>max(0.00001,max(abs(times[a]),abs(times[b]))*0.0000003)){return select(1,-1,times[a]<times[b]);}
  let x=positive_product(abs(boundary[a]-ro[a]),abs(rd[b]));let y=positive_product(abs(boundary[b]-ro[b]),abs(rd[a]));
  for(var i=0u;i<3u;i++){if(x[i]<y[i]){return -1;}if(x[i]>y[i]){return 1;}}return 0;
}
fn trace(ro:vec3<f32>,rd:vec3<f32>,max_distance:f32,requested_steps:u32,hierarchical:bool)->Hit{
  let half_side=f32(ground.dimensions.x)*0.5;let root_level=ground.levels[ground.dimensions.w-1u];
  let top=f32(ground_bounds[root_level.x])-640.0;
  let root=box_interval(ro,rd,vec3<f32>(-half_side,-640.0,-half_side),vec3<f32>(half_side,top,half_side));
  var miss=Hit(0u,ro,vec3<f32>(0.0,1.0,0.0),max_distance,1.0,0u,0u);
  if(root.exit<max(root.entry,0.0)){return miss;}
  var t=max(root.entry,0.0);let end=min(root.exit,max_distance);var normal=root.normal;var entered_mask=0u;var entered_planes=vec3<f32>(0.0);
  if(root.entry<0.0){normal=-rd;}else{let axis=select(select(2u,1u,abs(normal.y)>0.5),0u,abs(normal.x)>0.5);let lower=vec3<f32>(-half_side,-640.0,-half_side);let upper=vec3<f32>(half_side,top,half_side);entered_mask=1u<<axis;entered_planes[axis]=select(lower[axis],upper[axis],rd[axis]<0.0);}
  let steps=min(requested_steps,2048u);
  for(var iteration=0u;iteration<2048u;iteration++){
    if(iteration>=steps||t>end||t>=root.exit){miss.iterations=iteration;return miss;}
    var p=ro+rd*t;
    // Classify the entered half-open cell without advancing the ray. A positive
    // epsilon can cross a second face before its first visible material is read.
    if(iteration==0u&&t==0.0){for(var axis=0u;axis<3u;axis++){if(rd[axis]<0.0&&p[axis]==floor(p[axis])){p[axis]=upper_interior(p[axis]);}}}
    for(var axis=0u;axis<3u;axis++){if((entered_mask&(1u<<axis))!=0u){p[axis]=select(entered_planes[axis],upper_interior(entered_planes[axis]),rd[axis]<0.0);}}
    p=root_sample(p,rd,vec3<f32>(-half_side,-640.0,-half_side),vec3<f32>(half_side,top,half_side));
    if(p.x< -half_side||p.z< -half_side||p.x>=half_side||p.z>=half_side||p.y< -640.0||p.y>=top){miss.iterations=iteration;return miss;}
    let cell=vec3<i32>(floor(p));var lo=vec3<f32>(cell);var hi=lo+vec3<f32>(1.0);var empty=false;
    let region=scene_region(p);
    if(region<10u){lo=vec3<f32>(ground.regions[region].lo.xyz);hi=vec3<f32>(ground.regions[region].hi.xyz);empty=true;}
    if(!empty&&hierarchical){
      for(var reverse=0u;reverse<11u;reverse++){
        if(reverse>=ground.dimensions.w){break;}let level=ground.levels[ground.dimensions.w-1u-reverse];
        let node=vec2<u32>(cell.xz+vec2<i32>(i32(ground.dimensions.x/2u)))/level.z;
        let upper=f32(ground_bounds[level.x+node.x+node.y*level.y])-640.0;
        if(p.y>=upper){let xz=vec2<f32>(node)*f32(level.z)-vec2<f32>(half_side);lo=vec3<f32>(xz.x,upper,xz.y);hi=vec3<f32>(xz.x+f32(level.z),top,xz.y+f32(level.z));empty=true;break;}
      }
    }
    if(!empty){
      let descriptor=override_descriptor(cell);let overridden=override_material(cell,descriptor);let base=ground_descriptor(cell);
      var mat=overridden;if(mat==255u){mat=baseline_material(cell,base);}
      if(mat!=0u){return Hit(mat,ro+rd*t,normal,t,1.0,iteration+1u,0u);}
      if(hierarchical){
        if((descriptor&3u)==1u){lo=floor(p/8.0)*8.0;hi=lo+vec3<f32>(8.0);}
        else if(descriptor==0u){
          // No override in this brick. Retain its vertical boundary so a
          // creative occupied brick above/below cannot be crossed unseen.
          let xz=floor(p.xz/4.0)*4.0;lo=vec3<f32>(xz.x,max(f32(base&2047u)-640.0,floor(p.y/8.0)*8.0),xz.y);
          hi=vec3<f32>(xz.x+4.0,(floor(p.y/8.0)+1.0)*8.0,xz.y+4.0);
        }
      }
    }
    let boundary=select(lo,hi,rd>=vec3<f32>(0.0));var crossings=(boundary-ro)/safe_dir(rd);
    if(abs(rd.x)<1.0e-9){crossings.x=FAR;}if(abs(rd.y)<1.0e-9){crossings.y=FAR;}if(abs(rd.z)<1.0e-9){crossings.z=FAR;}
    var first=0u;for(var axis=1u;axis<3u;axis++){if(crossing_order(axis,first,boundary,ro,rd,crossings)<0){first=axis;}}
    let next=crossings[first];if(next>t){entered_mask=0u;}
    for(var axis=0u;axis<3u;axis++){if(crossing_order(axis,first,boundary,ro,rd,crossings)==0){entered_mask|=1u<<axis;entered_planes[axis]=boundary[axis];}}
    var n=vec3<f32>(0.0);n[first]=-sign(rd[first]);t=max(next,t);normal=n;
  }
  miss.iterations=steps;return miss;
}

fn hash3(p: vec3<f32>) -> f32 { return fract(sin(dot(p,vec3<f32>(12.9898,78.233,37.719)))*43758.5453); }
fn palette(id:u32)->vec3<f32>{switch id{case 1u:{return vec3<f32>(0.08,0.23,0.03);}case 2u:{return vec3<f32>(0.26,0.135,0.055);}case 3u:{return vec3<f32>(0.19,0.22,0.22);}case 4u:{return vec3<f32>(0.27,0.105,0.035);}case 5u:{return vec3<f32>(0.055,0.24,0.038);}case 6u:{return vec3<f32>(0.54,0.36,0.14);}case 7u:{return vec3<f32>(0.035,0.18,0.21);}case 8u:{return vec3<f32>(0.46,0.055,0.023);}case 9u:{return vec3<f32>(0.34,0.4,0.42);}case 10u:{return vec3<f32>(0.035,0.1,0.65);}case 11u:{return vec3<f32>(0.72,0.025,0.015);}case 12u:{return vec3<f32>(0.06,0.19,0.028);}case 13u:{return vec3<f32>(0.72,0.32,0.075);}case 14u:{return vec3<f32>(0.83,0.8,0.66);}case 15u:{return vec3<f32>(0.018,0.025,0.022);}case 16u:{return vec3<f32>(0.20,0.115,0.045);}default:{return vec3<f32>(0.5,0.2,0.5);}}}
fn sky_noise(p:vec2<f32>)->f32 {
 let q=floor(p);let f=fract(p);let s=f*f*(3.-2.*f);
 let a=fract(sin(dot(q,vec2<f32>(127.1,311.7)))*43758.5453);let b=fract(sin(dot(q+vec2<f32>(1.,0.),vec2<f32>(127.1,311.7)))*43758.5453);
 let c=fract(sin(dot(q+vec2<f32>(0.,1.),vec2<f32>(127.1,311.7)))*43758.5453);let d=fract(sin(dot(q+vec2<f32>(1.,1.),vec2<f32>(127.1,311.7)))*43758.5453);
 return mix(mix(a,b,s.x),mix(c,d,s.x),s.y);
}
fn sky(rd:vec3<f32>)->vec3<f32> {
 let height=pow(clamp(rd.y*1.8,0.,1.),.55);var color=mix(vec3<f32>(.22,.34,.55),vec3<f32>(.018,.09,.28),height);
 let sd=max(dot(rd,u.sun.xyz),0.);color+=vec3<f32>(1.,.76,.38)*(pow(sd,700.)*2.4+pow(sd,22.)*.12);
 // A horizontal cloud layer gives the correct horizon compression. Smooth
 // value-noise density avoids the old vertical sine bands in direction space.
 let p=rd.xz/max(rd.y,.035)*.72+vec2<f32>(3.7,-7.1);
 let density=sky_noise(p)*.57+sky_noise(p*2.03+vec2<f32>(11.3,4.6))*.28+sky_noise(p*4.07+vec2<f32>(-5.2,8.9))*.15;
 let cloud=smoothstep(.57,.76,density)*smoothstep(.035,.12,rd.y);
 return mix(color,vec3<f32>(.78,.78,.72),cloud*.64);
}

fn tonemap(c:vec3<f32>)->vec3<f32>{let x=max(c*u.options.x,vec3<f32>(0.0));return pow(clamp((x*(2.51*x+0.03))/(x*(2.43*x+0.59)+0.14),vec3<f32>(0.0),vec3<f32>(1.0)),vec3<f32>(1.0/2.2));}

@compute @workgroup_size(8,8)
fn main(@builtin(global_invocation_id) gid:vec3<u32>) {
  if(gid.x>=u.frame.x || gid.y>=u.frame.y){return;}
  let uv=(vec2<f32>(gid.xy)+0.5+vec2<f32>(u.options.y,u.origin.w))/vec2<f32>(u.frame.xy)*2.0-1.0;
  let rd=normalize(u.forward_fov.xyz+u.right_aspect.xyz*(uv.x*u.right_aspect.w*u.forward_fov.w)-u.up_time.xyz*(uv.y*u.forward_fov.w));
  let ro=canonical_origin(u.origin.xyz);
  let hit=trace(ro,rd,u.world.z,u32(u.options.z),(u.frame.w&4u)!=0u);
  var color=sky(rd);
  var distance=FAR;
  if(hit.material!=0u) {
    distance=hit.distance*0.025;
    var normal=normalize(hit.normal);
    let wp=hit.position*0.025;
    let variation=0.88+hash3(floor(hit.position/max(hit.step,1.0)))*0.22;
    var base=palette(hit.material)*variation;
    if(hit.material==1u && normal.y<0.5){base=mix(palette(2u),base,0.45);}
    if(hit.material==12u || hit.material==13u){base*=0.97+0.03*sin(u.up_time.w*1.7+wp.x*2.0+wp.z);}
    var shadow=1.0;
    let diffuse=max(dot(normal,u.sun.xyz),0.0);
    if((u.frame.w&1u)!=0u && diffuse>0.01){
      let origin=hit.position+normal*max(0.05,hit.step*0.035);
      let sh=trace(origin,u.sun.xyz,min(u.world.z,2400.0),u32(u.options.w),true);
      // An exhausted shadow budget is unresolved, so it cannot declare unoccluded light.
      if(sh.material!=0u || sh.iterations>=u32(u.options.w)){shadow=0.18;}
    }
    var ao=1.0;
    if((u.frame.w&2u)!=0u){
      let p=hit.position+normal*(hit.step*0.55+0.02);
      var tangent=vec3<f32>(1.0,0.0,0.0);
      if(abs(normal.x)>0.5){tangent=vec3<f32>(0.0,0.0,1.0);}
      let bitangent=normalize(cross(normal,tangent));
      var occupied=0.0;
      if(material_at(p+tangent*hit.step)!=0u){occupied+=1.0;}
      if(material_at(p-tangent*hit.step)!=0u){occupied+=1.0;}
      if(material_at(p+bitangent*hit.step)!=0u){occupied+=1.0;}
      if(material_at(p-bitangent*hit.step)!=0u){occupied+=1.0;}
      ao=1.0-occupied*0.105;
    }
    let hemi=0.5+0.5*normal.y;
    let ambient=mix(vec3<f32>(0.18,0.18,0.14),vec3<f32>(0.31,0.37,0.42),hemi)*ao;
    color=base*(ambient+vec3<f32>(1.0,0.80,0.52)*diffuse*shadow*u.sun.w);
    let view=normalize(-rd);
    let half_dir=normalize(view+u.sun.xyz);
    if(hit.material==7u){
      let ripple=sin(wp.x*8.0+u.up_time.w)*cos(wp.z*6.0+u.up_time.w*0.7);
      let fresnel=pow(1.0-max(dot(normal,view),0.0),4.0);
      color=mix(color,sky(reflect(rd,normal)),0.25+0.5*fresnel);
      color+=vec3<f32>(0.5,0.66,0.53)*pow(max(dot(normal,half_dir)+ripple*0.015,0.0),90.0)*shadow;
    } else if(hit.material==9u){color+=vec3<f32>(0.34)*pow(max(dot(normal,half_dir),0.0),30.0)*shadow;}
    
    if((u.frame.w&8u)!=0u){
      let f=fract(hit.position/max(hit.step,1.0));
      var edge=1.0;
      if(abs(normal.x)<0.5){edge=min(edge,min(f.x,1.0-f.x));}
      if(abs(normal.y)<0.5){edge=min(edge,min(f.y,1.0-f.y));}
      if(abs(normal.z)<0.5){edge=min(edge,min(f.z,1.0-f.z));}
      color*=mix(0.62,1.0,smoothstep(0.0,0.045,edge));
    }
    if(u.selection.w>0.0){
      let radius_distance=abs(length(wp-u.selection.xyz)-u.selection.w);
      let line=1.0-smoothstep(0.009,max(0.016,hit.step*0.025*0.38),radius_distance);
      color=mix(color,vec3<f32>(0.20,1.1,0.83),line*0.9);
    }
    let fog=1.0-exp(-distance*0.0018);
    color=mix(color,sky(rd),fog);
  }
  // Make an exhausted primary traversal visible instead of silently presenting missing geometry as sky.
  if(hit.material==0u && hit.iterations>=u32(u.options.z)){
    let stripe=((gid.x/8u+gid.y/8u)%2u)==0u;
    color=select(vec3<f32>(0.15,0.08,0.025),vec3<f32>(0.9,0.41,0.08),stripe);
  }
  let vignette=1.0-0.10*dot(uv*0.6,uv*0.6);
  textureStore(image,vec2<i32>(gid.xy),vec4<f32>(tonemap(color*vignette),1.0));
  textureStore(distances,vec2<i32>(gid.xy),vec4<f32>(distance,0.0,0.0,0.0));
}

// Independent caller-supplied ray batches expose actual GPU hits for fixture comparison.
struct ProbeRay { origin_distance:vec4<f32>, direction_pad:vec4<f32> };
struct ProbeHit { metadata:vec4<u32>, position_distance:vec4<f32>, normal_step:vec4<f32> };
@group(0) @binding(9) var<storage,read> probe_rays:array<ProbeRay>;
@group(0) @binding(10) var<storage,read_write> probe_hits:array<ProbeHit>;
@compute @workgroup_size(64)
fn probe(@builtin(global_invocation_id) gid:vec3<u32>){
  if(gid.x>=arrayLength(&probe_rays)){return;}
  let ray=probe_rays[gid.x];
  let h=trace(canonical_origin(ray.origin_distance.xyz),normalize(ray.direction_pad.xyz),ray.origin_distance.w/0.025,u32(u.options.z),(u.frame.w&4u)!=0u);
  let exhausted=select(0u,1u,h.material==0u && h.iterations>=u32(u.options.z));
  probe_hits[gid.x]=ProbeHit(vec4<u32>(h.material,h.iterations,h.level,exhausted),vec4<f32>(h.position*0.025,h.distance*0.025),vec4<f32>(h.normal,h.step*0.025));
}
