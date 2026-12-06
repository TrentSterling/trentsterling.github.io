// Canonical unchanged plant templates. The quad is only a conservative raster bound;
// Generation3 uses the canonical botanical run catalogue. Legacy2 retains its two boxes.
struct Level { origin_step:vec4<f32>, dims:vec4<u32>, offsets:vec4<u32> };
struct Params { origin:vec4<f32>, forward_fov:vec4<f32>, right_aspect:vec4<f32>, up_time:vec4<f32>, sun:vec4<f32>, world:vec4<f32>, frame:vec4<u32>, selection:vec4<f32>, options:vec4<f32>, levels:array<Level,6> };
@group(0) @binding(0) var<uniform> u:Params;
@group(0) @binding(1) var<storage,read> field:array<u32>;
@group(0) @binding(2) var terrain_depth:texture_2d<f32>;
@group(0) @binding(3) var<storage,read> near_tiles:array<u32>;
@group(0) @binding(4) var<storage,read> templates:array<u32>;

struct Vertex {
 @builtin(position) clip:vec4<f32>,
 @location(0) @interpolate(flat) base_height:vec4<f32>,
 @location(1) @interpolate(flat) plant_id:u32,
 @location(2) @interpolate(flat) template_word:u32,
};

fn reject_vertex()->Vertex {
 var out:Vertex;out.clip=vec4<f32>(2.,2.,2.,1.);out.base_height=vec4<f32>(0.);out.plant_id=0u;out.template_word=0u;return out;
}

@vertex fn vertex(@builtin(vertex_index) vi:u32,@builtin(instance_index) ii:u32)->Vertex {
 let grid=u32(u.world.x)/4u;let tiles=grid/128u;
 let tile=ii/16384u;let local=ii%16384u;
 let gx=(tile%tiles)*128u+local%128u;
 let gz=(tile/tiles)*128u+local/128u;
 let id=gx+grid*gz;
 let word=field[id];
 if(word==0u||near_tiles[gx/64u+(grid/64u)*(gz/64u)]!=0u){return reject_vertex();}
 let base_y=(f32(word&1023u)-640.)*.025;
 let h=f32((word>>10u)&63u)*.025;
 let x=(f32(gx)-f32(grid)*.5)*.1+.0625;
 let z=(f32(gz)-f32(grid)*.5)*.1+.0625;
 let low=vec3<f32>(x-.0375,base_y,z-.0375);
 let high=vec3<f32>(x+.0375,base_y+h+.05,z+.0375);
 let center=(low+high)*.5;let half_extent=(high-low)*.5;
 let rel=center-u.origin.xyz;
 let tangent=u.forward_fov.w;
 let c=vec3<f32>(dot(rel,u.right_aspect.xyz),dot(rel,u.up_time.xyz),dot(rel,u.forward_fov.xyz));
 let r=vec3<f32>(dot(half_extent,abs(u.right_aspect.xyz)),dot(half_extent,abs(u.up_time.xyz)),dot(half_extent,abs(u.forward_fov.xyz)));
 if(c.z+r.z<=.02){return reject_vertex();}
 var lo:vec2<f32>;var hi:vec2<f32>;
 if(c.z-r.z<=.02){
   let planes=array<vec3<f32>,4>(u.right_aspect.xyz+u.forward_fov.xyz*tangent*u.right_aspect.w,-u.right_aspect.xyz+u.forward_fov.xyz*tangent*u.right_aspect.w,u.up_time.xyz+u.forward_fov.xyz*tangent,-u.up_time.xyz+u.forward_fov.xyz*tangent);
   for(var i=0u;i<4u;i++){if(dot(rel,planes[i])+dot(half_extent,abs(planes[i]))<0.){return reject_vertex();}}
   lo=vec2<f32>(-1.);hi=vec2<f32>(1.);
 }else{
   let low_n=c.xy-r.xy;let high_n=c.xy+r.xy;let near_z=c.z-r.z;let far_z=c.z+r.z;
   lo=low_n/select(vec2<f32>(near_z),vec2<f32>(far_z),low_n>=vec2<f32>(0.));
   hi=high_n/select(vec2<f32>(far_z),vec2<f32>(near_z),high_n>=vec2<f32>(0.));
   lo/=vec2<f32>(tangent*u.right_aspect.w,tangent);hi/=vec2<f32>(tangent*u.right_aspect.w,tangent);
   if(any(lo>vec2<f32>(1.))||any(hi<vec2<f32>(-1.))){return reject_vertex();}
 }
 // The exact projected box encloses each sample; a half-pixel guard only covers
 // numerical bound rounding. The fragment test never expands canonical geometry.
 let guard=vec2<f32>(1.)/vec2<f32>(u.frame.xy);
 lo=max(vec2<f32>(-1.),lo-guard);hi=min(vec2<f32>(1.),hi+guard);
 let corners=array<vec2<f32>,6>(vec2<f32>(0.,0.),vec2<f32>(1.,0.),vec2<f32>(1.,1.),vec2<f32>(0.,0.),vec2<f32>(1.,1.),vec2<f32>(0.,1.));
 var out:Vertex;out.clip=vec4<f32>(mix(lo,hi,corners[vi]),0.,1.);out.base_height=vec4<f32>(x,base_y,z,h);out.plant_id=id;out.template_word=word;return out;
}

// Returns distance and entry normal. Misses are positive infinity-like sentinels.
fn box_hit(ro:vec3<f32>,rd:vec3<f32>,lo:vec3<f32>,hi:vec3<f32>)->vec4<f32>{
 var near=vec3<f32>(-1e20);var far=vec3<f32>(1e20);
 for(var axis=0u;axis<3u;axis++){
   if(abs(rd[axis])<1e-8){if(ro[axis]<lo[axis]||ro[axis]>=hi[axis]){return vec4<f32>(1e20,0.,0.,0.);}}
   else{let a=(lo[axis]-ro[axis])/rd[axis];let b=(hi[axis]-ro[axis])/rd[axis];near[axis]=min(a,b);far[axis]=max(a,b);}
 }
 let entry=max(near.x,max(near.y,near.z));let exit=min(far.x,min(far.y,far.z));
 if(exit<max(entry,0.)){return vec4<f32>(1e20,0.,0.,0.);}
 var axis=2u;if(near.x>=near.y&&near.x>=near.z){axis=0u;}else if(near.y>=near.z){axis=1u;}
 var normal=vec3<f32>(0.);normal[axis]=-sign(rd[axis]);return vec4<f32>(max(entry,0.),normal);
}

struct BotanicalHit { hit:vec4<f32>, material:u32 };
fn botanical_hit(ro:vec3<f32>,rd:vec3<f32>,b:vec4<f32>,word:u32)->BotanicalHit {
 if((word&0x80000000u)==0u){
   let stem=box_hit(ro,rd,vec3<f32>(b.x-.0125,b.y,b.z-.0125),vec3<f32>(b.x+.0125,b.y+b.w-.25,b.z+.0125));
   let ear=box_hit(ro,rd,vec3<f32>(b.x-.0375,b.y+b.w-.25,b.z-.0375),vec3<f32>(b.x+.0375,b.y+b.w+.05,b.z+.0375));
   let grain=ear.x<stem.x;return BotanicalHit(select(stem,ear,grain),select(12u,13u,grain));
 }
 let header=templates[(word>>17u)&127u];let start=header>>8u;let count=header&255u;
 var best=BotanicalHit(vec4<f32>(1e20,0.,1.,0.),0u);
 for(var i=0u;i<255u;i++){
   if(i>=count){break;}let run=templates[start+i];
   let x=f32(i32(run&3u)-1);let z=f32(i32((run>>2u)&3u)-1);let y0=f32((run>>4u)&63u);let y1=f32((run>>10u)&127u);
   let lo=vec3<f32>(b.x-.0125+x*.025,b.y+y0*.025,b.z-.0125+z*.025);
   let hit=box_hit(ro,rd,lo,lo+vec3<f32>(.025,(y1-y0)*.025,.025));
   if(hit.x<best.hit.x){best=BotanicalHit(hit,(run>>17u)&31u);}
 }
 return best;
}
fn botanical_palette(id:u32)->vec3<f32>{switch id{case 1u:{return vec3<f32>(0.08,0.23,0.03);}case 2u:{return vec3<f32>(0.26,0.135,0.055);}case 3u:{return vec3<f32>(0.19,0.22,0.22);}case 4u:{return vec3<f32>(0.27,0.105,0.035);}case 5u:{return vec3<f32>(0.055,0.24,0.038);}case 6u:{return vec3<f32>(0.54,0.36,0.14);}case 7u:{return vec3<f32>(0.035,0.18,0.21);}case 8u:{return vec3<f32>(0.46,0.055,0.023);}case 9u:{return vec3<f32>(0.34,0.4,0.42);}case 10u:{return vec3<f32>(0.035,0.1,0.65);}case 11u:{return vec3<f32>(0.72,0.025,0.015);}case 12u:{return vec3<f32>(0.06,0.19,0.028);}case 13u:{return vec3<f32>(0.72,0.32,0.075);}case 14u:{return vec3<f32>(0.83,0.8,0.66);}case 15u:{return vec3<f32>(0.018,0.025,0.022);}case 16u:{return vec3<f32>(0.20,0.115,0.045);}default:{return vec3<f32>(0.5,0.2,0.5);}}}

fn packed_distance(d:f32)->vec4<f32>{let value=u32(clamp(d*32768.,0.,16777214.));return vec4<f32>(f32(value&255u),f32((value>>8u)&255u),f32((value>>16u)&255u),255.)/255.;}
struct Fragment { @location(0) color:vec4<f32>, @location(1) distance:vec4<f32>, @builtin(frag_depth) depth:f32 };
@fragment fn fragment(in:Vertex)->Fragment {
 let uv=in.clip.xy/vec2<f32>(u.frame.xy)*2.-vec2<f32>(1.);
 let rd=normalize(u.forward_fov.xyz+u.right_aspect.xyz*(uv.x*u.forward_fov.w*u.right_aspect.w)-u.up_time.xyz*(uv.y*u.forward_fov.w));
 let b=in.base_height;let ro=u.origin.xyz;
 let plant=botanical_hit(ro,rd,b,in.template_word);let hit=plant.hit;let grain=plant.material==13u;
 let world=ro+rd*hit.x;let depth_z=dot(world-ro,u.forward_fov.xyz);
 if(hit.x>1e19||depth_z<=.02||hit.x>textureLoad(terrain_depth,vec2<i32>(in.clip.xy),0).r+.006){discard;}
 let variation=.88+fract(sin(f32(in.plant_id)*12.9898)*43758.5453)*.24;
 let canopy_height=clamp((world.y-b.y)/max(b.w,.025),0.,1.);let canopy_ambient=mix(.36,1.,smoothstep(.12,.96,canopy_height));
 var visibility=1.;let direct=max(dot(hit.yzw,u.sun.xyz),0.);
 if((u.frame.w&1u)!=0u&&hit.x<12.&&direct>.01){let occluder=botanical_hit(world+hit.yzw*.0015,u.sun.xyz,b,in.template_word);if(occluder.hit.x<1e19){visibility=mix(.28,1.,smoothstep(6.,12.,hit.x));}}
 let transmission=select(.025,.055,grain)*max(.25,dot(-hit.yzw,u.sun.xyz));
 let ambient=mix(vec3<f32>(.13,.15,.12),vec3<f32>(.27,.34,.40),.5+.5*hit.z)*canopy_ambient;
 let light=ambient+vec3<f32>(1.,.80,.52)*(direct*visibility+transmission)*u.sun.w;
 var base=botanical_palette(plant.material)*light*variation;
 base*=.91+.09*sin(world.x*.22+world.z*.16);
 if(grain){base+=vec3<f32>(.055,.030,.004)*pow(max(dot(rd,-u.sun.xyz),0.),4.);}
 base=mix(base,vec3<f32>(.38,.44,.46),1.-exp(-hit.x*.0018));
 let x=max(base*u.options.x,vec3<f32>(0.));var out:Fragment;
 out.color=vec4<f32>(pow(clamp((x*(2.51*x+.03))/(x*(2.43*x+.59)+.14),vec3<f32>(0.),vec3<f32>(1.)),vec3<f32>(1./2.2)),1.);
 out.distance=packed_distance(hit.x);out.depth=clamp(1.0001-.020002/depth_z,0.,1.);return out;
}

// Audit entrypoint: actual shader intersections through the entire template grid.
// Edited exceptions are tested through their separate exact-box representation.
struct ProbeRay { origin_limit:vec4<f32>, direction:vec4<f32> };
struct ProbeHit { info:vec4<f32>, position_distance:vec4<f32>, normal_cell:vec4<f32> };
@group(1) @binding(0) var<storage,read> rays:array<ProbeRay>;
@group(1) @binding(1) var<storage,read_write> hits:array<ProbeHit>;
@compute @workgroup_size(64) fn probe(@builtin(global_invocation_id) index:vec3<u32>){
 if(index.x>=arrayLength(&rays)){return;}
 let ray=rays[index.x];let ro=ray.origin_limit.xyz;let rd=normalize(ray.direction.xyz);let limit=ray.origin_limit.w;
 let grid=u32(u.world.x)/4u;let half_world=f32(grid)*.05;
 let entry=box_hit(ro,rd,vec3<f32>(-half_world,0.,-half_world),vec3<f32>(half_world,4.,half_world));
 var out:ProbeHit;out.info=vec4<f32>(0.);out.position_distance=vec4<f32>(ro+rd*limit,limit);out.normal_cell=vec4<f32>(0.,1.,0.,.025);
 var t=entry.x;
 for(var step=0u;step<4096u;step++){
   if(t>limit||t>1e19){break;}
   let p=ro+rd*(t+.00001);
   let gx=i32(floor(p.x*10.+f32(grid)*.5));let gz=i32(floor(p.z*10.+f32(grid)*.5));
   if(gx<0||gz<0||gx>=i32(grid)||gz>=i32(grid)||p.y<0.||p.y>4.){break;}
   let id=u32(gx)+grid*u32(gz);let word=field[id];
   if(word!=0u){
     let x=(f32(gx)-f32(grid)*.5)*.1+.0625;let z=(f32(gz)-f32(grid)*.5)*.1+.0625;
     let y=(f32(word&1023u)-640.)*.025;let h=f32((word>>10u)&63u)*.025;
     let plant=botanical_hit(ro,rd,vec4<f32>(x,y,z,h),word);let hit=plant.hit;
     if(hit.x<=limit){out.info=vec4<f32>(f32(plant.material),f32(step+1u),0.,0.);out.position_distance=vec4<f32>(ro+rd*hit.x,hit.x);out.normal_cell=vec4<f32>(hit.yzw,.025);break;}
   }
   var tx=1e20;var tz=1e20;if(abs(rd.x)>1e-8){tx=((f32(gx+select(0,1,rd.x>0.))-f32(grid)*.5)*.1-ro.x)/rd.x;}if(abs(rd.z)>1e-8){tz=((f32(gz+select(0,1,rd.z>0.))-f32(grid)*.5)*.1-ro.z)/rd.z;}
   t=max(t+.00001,min(tx,tz));out.info.y=f32(step+1u);
 }
 hits[index.x]=out;
}
