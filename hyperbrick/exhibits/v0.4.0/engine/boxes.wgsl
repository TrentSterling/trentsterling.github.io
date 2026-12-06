// Exact canonical plant boxes and ownership-free presentation props, metres.
struct Level { origin_step:vec4<f32>, dims:vec4<u32>, offsets:vec4<u32> };
struct Params { origin:vec4<f32>, forward_fov:vec4<f32>, right_aspect:vec4<f32>, up_time:vec4<f32>, sun:vec4<f32>, world:vec4<f32>, frame:vec4<u32>, selection:vec4<f32>, options:vec4<f32>, levels:array<Level,6> };
struct Box { center_half_x:vec4<f32>, half_yz_material_id:vec4<f32> };
@group(0) @binding(0) var<uniform> u:Params;
@group(0) @binding(1) var<storage,read> boxes:array<Box>;
@group(0) @binding(2) var terrain_depth:texture_2d<f32>;
struct Vertex { @builtin(position) clip:vec4<f32>, @location(0) world:vec3<f32>, @location(1) normal:vec3<f32>, @location(2) @interpolate(flat) material:u32, @location(3) @interpolate(flat) variation:f32 };
fn orient(v:vec3<f32>,id:f32)->vec3<f32>{
 if(id> -1048576.){return v;}let code=u32(-id-1048576.);
 let yaw=f32(code&1023u)*.00613592315154;let pitch=(f32((code>>10u)&63u)-32.)*.0245436926062;let roll=(f32((code>>16u)&63u)-32.)*.0245436926062;
 let a=vec3<f32>(v.x*cos(roll)-v.y*sin(roll),v.x*sin(roll)+v.y*cos(roll),v.z);
 let b=vec3<f32>(a.x,a.y*cos(pitch)-a.z*sin(pitch),a.y*sin(pitch)+a.z*cos(pitch));
 return vec3<f32>(b.x*cos(yaw)+b.z*sin(yaw),b.y,-b.x*sin(yaw)+b.z*cos(yaw));
}
@vertex fn vertex(@builtin(vertex_index) vi:u32,@builtin(instance_index) ii:u32)->Vertex {
 let corners=array<vec3<f32>,8>(vec3<f32>(-1.,-1.,-1.),vec3<f32>(1.,-1.,-1.),vec3<f32>(1.,1.,-1.),vec3<f32>(-1.,1.,-1.),vec3<f32>(-1.,-1.,1.),vec3<f32>(1.,-1.,1.),vec3<f32>(1.,1.,1.),vec3<f32>(-1.,1.,1.));
 let indices=array<u32,36>(0u,2u,1u,0u,3u,2u,5u,6u,4u,4u,6u,7u,4u,3u,0u,4u,7u,3u,1u,2u,5u,5u,2u,6u,3u,7u,2u,2u,7u,6u,4u,0u,5u,5u,0u,1u);
 let normals=array<vec3<f32>,6>(vec3<f32>(0.,0.,-1.),vec3<f32>(0.,0.,1.),vec3<f32>(-1.,0.,0.),vec3<f32>(1.,0.,0.),vec3<f32>(0.,1.,0.),vec3<f32>(0.,-1.,0.));
 let b=boxes[ii];let half=vec3<f32>(b.center_half_x.w,b.half_yz_material_id.xy);let id=b.half_yz_material_id.w;
 var world=b.center_half_x.xyz+orient(corners[indices[vi]]*half,id);
 if(id>0.&&(u.frame.w&32u)!=0u){let phase=id*.754877666+u.up_time.w*1.8;let weight=clamp(world.y*.7,0.,1.);world.x+=sin(phase+world.z*.45)*.008*weight;world.z+=cos(phase*.77+world.x*.35)*.005*weight;}
 let r=world-u.origin.xyz;let z=dot(r,u.forward_fov.xyz);var out:Vertex;out.world=world;out.normal=orient(normals[vi/6u],id);out.material=u32(b.half_yz_material_id.z);out.variation=select(1.,.88+fract(sin(id*12.9898)*43758.5453)*.24,id>0.);
 out.clip=vec4<f32>(dot(r,u.right_aspect.xyz)/(u.forward_fov.w*u.right_aspect.w),dot(r,u.up_time.xyz)/u.forward_fov.w,1.0001*z-.020002,z);
 if(any(half<=vec3<f32>(0.))){out.clip=vec4<f32>(2.,2.,2.,1.);}return out;
}
fn palette(id:u32)->vec3<f32>{switch id{case 1u:{return vec3<f32>(0.08,0.23,0.03);}case 2u:{return vec3<f32>(0.26,0.135,0.055);}case 3u:{return vec3<f32>(0.19,0.22,0.22);}case 4u:{return vec3<f32>(0.27,0.105,0.035);}case 5u:{return vec3<f32>(0.055,0.24,0.038);}case 6u:{return vec3<f32>(0.54,0.36,0.14);}case 7u:{return vec3<f32>(0.035,0.18,0.21);}case 8u:{return vec3<f32>(0.46,0.055,0.023);}case 9u:{return vec3<f32>(0.34,0.4,0.42);}case 10u:{return vec3<f32>(0.035,0.1,0.65);}case 11u:{return vec3<f32>(0.72,0.025,0.015);}case 12u:{return vec3<f32>(0.06,0.19,0.028);}case 13u:{return vec3<f32>(0.72,0.32,0.075);}case 14u:{return vec3<f32>(0.83,0.8,0.66);}case 15u:{return vec3<f32>(0.018,0.025,0.022);}case 16u:{return vec3<f32>(0.20,0.115,0.045);}default:{return vec3<f32>(0.5,0.2,0.5);}}}
fn packed_distance(d:f32)->vec4<f32>{let value=u32(clamp(d*32768.,0.,16777214.));return vec4<f32>(f32(value&255u),f32((value>>8u)&255u),f32((value>>16u)&255u),255.)/255.;}
struct Fragment { @location(0) color:vec4<f32>, @location(1) distance:vec4<f32> };
@fragment fn fragment(in:Vertex)->Fragment{
 let depth=textureLoad(terrain_depth,vec2<i32>(in.clip.xy),0).r;let distance_to_eye=distance(in.world,u.origin.xyz);if(distance_to_eye>depth+.006){discard;}
 let diffuse=max(dot(in.normal,u.sun.xyz),0.)+select(0.,.06,in.material==5u||in.material==12u||in.material==13u);let light=mix(vec3<f32>(.18,.18,.14),vec3<f32>(.31,.37,.42),.5+.5*in.normal.y)+vec3<f32>(1.,.80,.52)*diffuse*u.sun.w;var base=palette(in.material)*light*in.variation;
 if(in.material==7u){base=mix(base,vec3<f32>(.10,.23,.34),.38);}
 if(in.material==5u){base*=.78+.32*fract(sin(dot(floor(in.world/.075),vec3<f32>(12.9898,78.233,37.719)))*43758.5453);}
 if(in.material==12u||in.material==13u){let band=.91+.09*sin(in.world.x*.22+in.world.z*.16);base*=band;}
 if(in.material==13u){base+=vec3<f32>(.055,.030,.004)*pow(max(dot(normalize(in.world-u.origin.xyz),-u.sun.xyz),0.),4.);}
 let fog=1.-exp(-distance_to_eye*.0018);base=mix(base,vec3<f32>(.38,.44,.46),fog);let x=max(base*u.options.x,vec3<f32>(0.));return Fragment(vec4<f32>(pow(clamp((x*(2.51*x+.03))/(x*(2.43*x+.59)+.14),vec3<f32>(0.),vec3<f32>(1.)),vec3<f32>(1./2.2)),1.),packed_distance(distance_to_eye));
}
