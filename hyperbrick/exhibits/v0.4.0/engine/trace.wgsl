// HYPERBRICK portable clipmap tracer. Coordinates inside traversal are 25 mm canonical cells.
struct Level { origin_step: vec4<f32>, dims: vec4<u32>, offsets: vec4<u32> };
struct Params {
  origin: vec4<f32>, forward_fov: vec4<f32>, right_aspect: vec4<f32>, up_time: vec4<f32>,
  sun: vec4<f32>, world: vec4<f32>, frame: vec4<u32>, selection: vec4<f32>, options: vec4<f32>,
  levels: array<Level, 6>
};
@group(0) @binding(0) var<uniform> u: Params;
@group(0) @binding(1) var<storage, read> headers: array<u32>;
@group(0) @binding(2) var<storage, read> payload: array<u32>;
@group(0) @binding(3) var image: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(4) var distances: texture_storage_2d<r32float, write>;

const EPS: f32 = 0.001;
const FAR: f32 = 1.0e20;
struct Interval { entry: f32, exit: f32, normal: vec3<f32> };
struct Hit { material: u32, position: vec3<f32>, normal: vec3<f32>, distance: f32, step: f32, iterations: u32, level: u32 };

fn safe_dir(d: vec3<f32>) -> vec3<f32> {
  return select(vec3<f32>(-1.0), vec3<f32>(1.0), d >= vec3<f32>(0.0)) * max(abs(d), vec3<f32>(1.0e-10));
}
// Canonical ray origins use a 1/256-cell grid. Halfway ties resolve toward positive infinity.
fn canonical_origin(metres:vec3<f32>)->vec3<f32>{return floor(metres*10240.0+0.5)/256.0;}
fn box_interval(ro: vec3<f32>, rd: vec3<f32>, lo: vec3<f32>, hi: vec3<f32>) -> Interval {
  var near=vec3<f32>(-FAR);
  var far=vec3<f32>(FAR);
  for(var axis=0u;axis<3u;axis++){
    if(abs(rd[axis])<1.0e-9){
      if(ro[axis]<lo[axis] || ro[axis]>=hi[axis]){return Interval(FAR,-FAR,vec3<f32>(0.0,1.0,0.0));}
    }else{
      let a=(lo[axis]-ro[axis])/rd[axis];let b=(hi[axis]-ro[axis])/rd[axis];
      near[axis]=min(a,b);far[axis]=max(a,b);
    }
  }
  let enter = max(near.x,max(near.y,near.z));
  let leave = min(far.x,min(far.y,far.z));
  var n = vec3<f32>(0.0);
  if (near.x >= near.y && near.x >= near.z) { n.x = -sign(rd.x); }
  else if (near.y >= near.z) { n.y = -sign(rd.y); }
  else { n.z = -sign(rd.z); }
  return Interval(enter,leave,n);
}
fn within(p: vec3<f32>, l: Level) -> bool {
  return all(p >= l.origin_step.xyz) && all(p < l.origin_step.xyz + vec3<f32>(l.dims.xyz)*l.origin_step.w);
}
fn level_at(p: vec3<f32>) -> u32 {
  for (var i=0u; i<6u; i++) {
    if (i >= u.frame.z) { break; }
    if (within(p,u.levels[i])) { return i; }
  }
  return 6u;
}
fn foundation(p: vec3<f32>) -> u32 {
  let half_side = u.world.x*0.5;
  if (p.x >= -half_side && p.x < half_side && p.z >= -half_side && p.z < half_side && p.y >= -u.world.y && p.y < 0.0) {
    if(p.y < -64.0){return 3u;}
    if(p.y < -1.0){return 2u;}
    let scene=u32(u.world.w);
    if(scene==1u){return 6u;}
    if(scene==2u){return 3u;}
    let cell=floor(p);
    if(scene==0u && (abs(cell.x)<18.0 || abs(cell.z)<18.0 || (cell.x>=210.0 && cell.x<270.0 && cell.z>=0.0 && cell.z<224.0))){return 16u;}
    return 1u;
  }
  return 0u;
}
fn header_index(cell: vec3<u32>, l: Level) -> u32 {
  let b=cell/8u;
  let n=l.dims.xyz/8u;
  return l.offsets.x + 4u*(b.x+n.x*(b.y+n.y*b.z));
}
fn crop_in_detail(p:vec3<f32>)->bool{return u.levels[2].dims.w==1u && p.x>=bitcast<f32>(u.levels[0].dims.w) && p.z>=bitcast<f32>(u.levels[0].offsets.w) && p.x<bitcast<f32>(u.levels[1].dims.w) && p.z<bitcast<f32>(u.levels[1].offsets.w);}
fn material_at(p: vec3<f32>) -> u32 {
  let li=level_at(p);
  if (li==6u) { return foundation(p); }
  let l=u.levels[li];
  let cell=vec3<u32>(clamp(floor((p-l.origin_step.xyz)/l.origin_step.w),vec3<f32>(0.0),vec3<f32>(l.dims.xyz-vec3<u32>(1u))));
  let h=header_index(cell,l);
  let mode=headers[h+1u];
  if (mode==0u) { return 0u; }
  if (mode==1u) { return headers[h+2u]; }
  let c=cell%8u;
  let index=c.x+8u*(c.y+8u*c.z);
  let packed=payload[l.offsets.y+headers[h]+index/4u];
  return (packed>>((index%4u)*8u))&255u;
}

fn trace(ro: vec3<f32>, rd: vec3<f32>, max_distance: f32, requested_steps: u32, hierarchical: bool) -> Hit {
  let half_side=u.world.x*0.5;
  var top=1.0;
  for(var i=0u;i<6u;i++) { if(i>=u.frame.z){break;} let l=u.levels[i]; top=max(top,l.origin_step.y+f32(l.dims.y)*l.origin_step.w); }
  let root=box_interval(ro,rd,vec3<f32>(-half_side,-u.world.y,-half_side),vec3<f32>(half_side,top,half_side));
  var miss=Hit(0u,ro,vec3<f32>(0.0,1.0,0.0),max_distance,1.0,0u,6u);
  if(root.exit<max(root.entry,0.0)) { return miss; }
  var t=max(root.entry,0.0);
  var normal=root.normal;
  if(root.entry<0.0){ normal=-rd; }
  let end=min(root.exit,max_distance);
  let steps=min(requested_steps,2048u);
  for(var iteration=0u;iteration<2048u;iteration++) {
    if(iteration>=steps || t>end) { miss.iterations=iteration; return miss; }
    let p=ro+rd*(t+EPS);
    let li=level_at(p);
    var lo=vec3<f32>(0.0);
    var hi=vec3<f32>(0.0);
    var mat=0u;
    var cell_step=1.0;
    if(li<6u) {
      let l=u.levels[li];
      cell_step=l.origin_step.w;
      let cell=vec3<u32>(clamp(floor((p-l.origin_step.xyz)/cell_step),vec3<f32>(0.0),vec3<f32>(l.dims.xyz-vec3<u32>(1u))));
      let h=header_index(cell,l);
      let mode=headers[h+1u];
      var extent=1u;
      var base=cell;
      if(mode==0u && hierarchical) { extent=8u; base=(cell/8u)*8u; }
      if(mode==1u) { mat=headers[h+2u]; }
      else if(mode==2u) {
        let c=cell%8u;
        let ix=c.x+8u*(c.y+8u*c.z);
        mat=(payload[l.offsets.y+headers[h]+ix/4u]>>((ix%4u)*8u))&255u;
      }
      lo=l.origin_step.xyz+vec3<f32>(base)*cell_step;
      hi=lo+vec3<f32>(f32(extent)*cell_step);
      if(mode==0u && hierarchical && (u.frame.w&16u)!=0u){
        let brick=cell/8u;
        let top=headers[l.offsets.z+brick.x+(l.dims.x/8u)*brick.z];
        if(p.y>=l.origin_step.y+f32(top)*cell_step){
          // The entire portion above this column's highest occupied brick is certified empty.
          lo=l.origin_step.xyz+vec3<f32>(f32(brick.x*8u),f32(top),f32(brick.z*8u))*cell_step;
          hi=l.origin_step.xyz+vec3<f32>(f32((brick.x+1u)*8u),f32(l.dims.y),f32((brick.z+1u)*8u))*cell_step;
        }
      }
    } else {
      mat=foundation(p);
      // Only the explicitly declared uniform foundation exists outside the clipmaps.
      if(mat==0u) {
        var next=end+1.0;
        var next_normal=normal;
        for(var j=0u;j<6u;j++) {
          if(j>=u.frame.z){break;}
          let l=u.levels[j];
          let bounds=box_interval(ro,rd,l.origin_step.xyz,l.origin_step.xyz+vec3<f32>(l.dims.xyz)*l.origin_step.w);
          if(bounds.entry>t+EPS && bounds.entry<next && bounds.exit>=bounds.entry) { next=bounds.entry; next_normal=bounds.normal; }
        }
        let ground=box_interval(ro,rd,vec3<f32>(-half_side,-u.world.y,-half_side),vec3<f32>(half_side,0.0,half_side));
        if(ground.entry>t+EPS && ground.entry<next && ground.exit>=ground.entry){next=ground.entry;next_normal=ground.normal;}
        t=next;normal=next_normal;continue;
      }
    }
    if((mat==12u||mat==13u)&&crop_in_detail(p)){mat=0u;}
    if(mat!=0u) { return Hit(mat,ro+rd*t,normal,t,cell_step,iteration+1u,li); }
    let boundary=select(lo,hi,rd>=vec3<f32>(0.0));
    var crossings=(boundary-ro)/safe_dir(rd);
    if(abs(rd.x)<1.0e-9){crossings.x=FAR;}
    if(abs(rd.y)<1.0e-9){crossings.y=FAR;}
    if(abs(rd.z)<1.0e-9){crossings.z=FAR;}
    var next=min(crossings.x,min(crossings.y,crossings.z));
    var n=vec3<f32>(0.0);
    if(crossings.x<=crossings.y && crossings.x<=crossings.z){n.x=-sign(rd.x);}
    else if(crossings.y<=crossings.z){n.y=-sign(rd.y);}
    else{n.z=-sign(rd.z);}
    // A coarse empty-brick jump must not step over the entry of a finer clipmap.
    for(var j=0u;j<6u;j++) {
      if(j>=li || j>=u.frame.z){break;}
      let l=u.levels[j];
      let bounds=box_interval(ro,rd,l.origin_step.xyz,l.origin_step.xyz+vec3<f32>(l.dims.xyz)*l.origin_step.w);
      if(bounds.entry>t+EPS && bounds.entry<next && bounds.exit>=bounds.entry){next=bounds.entry;n=bounds.normal;}
    }
    t=max(next,t+EPS*2.0);normal=n;
  }
  miss.iterations=steps;
  return miss;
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
@group(0) @binding(5) var<storage,read> probe_rays:array<ProbeRay>;
@group(0) @binding(6) var<storage,read_write> probe_hits:array<ProbeHit>;
@compute @workgroup_size(64)
fn probe(@builtin(global_invocation_id) gid:vec3<u32>){
  if(gid.x>=arrayLength(&probe_rays)){return;}
  let ray=probe_rays[gid.x];
  let h=trace(canonical_origin(ray.origin_distance.xyz),normalize(ray.direction_pad.xyz),ray.origin_distance.w/0.025,u32(u.options.z),(u.frame.w&4u)!=0u);
  let exhausted=select(0u,1u,h.material==0u && h.iterations>=u32(u.options.z));
  probe_hits[gid.x]=ProbeHit(vec4<u32>(h.material,h.iterations,h.level,exhausted),vec4<f32>(h.position*0.025,h.distance*0.025),vec4<f32>(h.normal,h.step*0.025));
}
