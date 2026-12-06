// Bounded contact lighting from the current completed surface depths.
// This pass cannot shadow from occluders outside the image. It never alters
// occupancy, geometry, depth, material ownership or the simulation timeline.
// Disposable RGBA8 distance stores24 bits at1/32768m, with alpha as presence.
struct Level { origin_step:vec4<f32>, dims:vec4<u32>, offsets:vec4<u32> };
struct Params { origin:vec4<f32>, forward_fov:vec4<f32>, right_aspect:vec4<f32>, up_time:vec4<f32>, sun:vec4<f32>, world:vec4<f32>, frame:vec4<u32>, selection:vec4<f32>, options:vec4<f32>, levels:array<Level,6> };
@group(0) @binding(0) var<uniform> u:Params;
@group(0) @binding(1) var source:texture_2d<f32>;
@group(0) @binding(2) var ground_distance:texture_2d<f32>;
@group(0) @binding(3) var object_distance:texture_2d<f32>;
@group(0) @binding(4) var output:texture_storage_2d<rgba8unorm,write>;
@group(0) @binding(5) var scene_shadow:texture_depth_2d;
@group(0) @binding(6) var shadow_sampler:sampler_comparison;
fn scene_visibility(world:vec3<f32>,normal:vec3<f32>)->f32{
 let forward=-u.sun.xyz;let right=normalize(cross(vec3<f32>(0.,1.,0.),forward));let up=cross(forward,right);
 let relative=world+normal*.018-(vec3<f32>(0.,2.,0.)+u.sun.xyz*40.);
 let xy=vec2<f32>(dot(relative,right),-dot(relative,up))/32.;let depth=dot(relative,forward)/80.-.00015;
 let edge=max(abs(xy.x),abs(xy.y));if(edge>=1.||depth<=0.||depth>=1.){return 1.;}
 let uv=xy*.5+.5;let d=.5/f32(textureDimensions(scene_shadow).x);
 let lit=(textureSampleCompareLevel(scene_shadow,shadow_sampler,uv+vec2<f32>(-d,-d),depth)+textureSampleCompareLevel(scene_shadow,shadow_sampler,uv+vec2<f32>(d,-d),depth)+textureSampleCompareLevel(scene_shadow,shadow_sampler,uv+vec2<f32>(-d,d),depth)+textureSampleCompareLevel(scene_shadow,shadow_sampler,uv+vec2<f32>(d,d),depth))*.25;
 return mix(lit,1.,smoothstep(.86,1.,edge));
}
fn ray(pixel:vec2<i32>)->vec3<f32>{let uv=(vec2<f32>(pixel)+.5)/vec2<f32>(u.frame.xy)*2.-1.;return normalize(u.forward_fov.xyz+u.right_aspect.xyz*(uv.x*u.forward_fov.w*u.right_aspect.w)-u.up_time.xyz*(uv.y*u.forward_fov.w));}
fn linear_distance(pixel:vec2<i32>)->f32{
 let q=clamp(pixel,vec2<i32>(0),vec2<i32>(u.frame.xy)-1);var d=textureLoad(ground_distance,q,0).x;
 if((u.frame.w&64u)!=0u){let packed=textureLoad(object_distance,q,0);if(packed.a>.5){let bytes=vec3<u32>(round(packed.rgb*255.));d=min(d,f32(bytes.x|(bytes.y<<8u)|(bytes.z<<16u))/32768.);}}
 return d;
}
fn position(pixel:vec2<i32>)->vec3<f32>{return u.origin.xyz+ray(pixel)*min(linear_distance(pixel),10000.);}
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id:vec3<u32>){
 if(any(id.xy>=u.frame.xy)){return;}let pixel=vec2<i32>(id.xy);let original=textureLoad(source,pixel,0);let depth=linear_distance(pixel);
 if(depth>5000.||(u.frame.w&3u)==0u){textureStore(output,pixel,original);return;}
 let world=u.origin.xyz+ray(pixel)*depth;
 let xp=position(pixel+vec2<i32>(1,0))-world;let xm=world-position(pixel-vec2<i32>(1,0));let yp=position(pixel+vec2<i32>(0,1))-world;let ym=world-position(pixel-vec2<i32>(0,1));
 let dx=select(xp,xm,dot(xm,xm)<dot(xp,xp));let dy=select(yp,ym,dot(ym,ym)<dot(yp,yp));
 var n=cross(dx,dy);let valid=dot(n,n)>1e-12;n=normalize(n+vec3<f32>(0.,0.,1e-12));if(dot(n,ray(pixel))>0.){n=-n;}
 var ao=1.;
 if(valid&&(u.frame.w&2u)!=0u){
   let radius=clamp(i32(.085*f32(u.frame.y)/(max(depth,.1)*u.forward_fov.w*2.)),2,14);let offsets=array<vec2<i32>,8>(vec2<i32>(1,0),vec2<i32>(-1,0),vec2<i32>(0,1),vec2<i32>(0,-1),vec2<i32>(1,1),vec2<i32>(-1,1),vec2<i32>(1,-1),vec2<i32>(-1,-1));
   var occlusion=0.;for(var i=0u;i<8u;i++){let delta=position(pixel+offsets[i]*radius)-world;let length=length(delta);if(length>.012&&length<.55){occlusion+=smoothstep(.012,.10,dot(delta,n))*(1.-length/.55);}}
   ao=1.-min(.34,occlusion*.095);
 }
 var shadow=0.;
 if((u.frame.w&1u)!=0u&&(!valid||dot(n,u.sun.xyz)>0.03)){
   var travel=.055;for(var i=0u;i<15u;i++){
     let p=world+u.sun.xyz*travel+n*.018;let rel=p-u.origin.xyz;let z=dot(rel,u.forward_fov.xyz);if(z<=.03){break;}
     let projected=vec2<f32>(dot(rel,u.right_aspect.xyz)/(z*u.forward_fov.w*u.right_aspect.w),-dot(rel,u.up_time.xyz)/(z*u.forward_fov.w));let uv=projected*.5+.5;
     if(any(uv<=vec2<f32>(.001))||any(uv>=vec2<f32>(.999))){break;}
     let at=vec2<i32>(uv*vec2<f32>(u.frame.xy));let gap=length(rel)-linear_distance(at);
     if(gap>.025&&gap<.13+travel*.022){shadow=1.;break;}travel*=1.48;
   }
 }
 if((u.frame.w&129u)==129u){shadow=max(shadow,1.-scene_visibility(world,n));}
 // Apply in linear light, preserving current tonemapping and the bright sky.
 let linear=pow(max(original.rgb,vec3<f32>(0.)),vec3<f32>(2.2));let direct=max(dot(n,u.sun.xyz),0.)*u.sun.w;let factor=ao*(.18+direct*(1.-shadow*.90))/(.18+direct);
 textureStore(output,pixel,vec4<f32>(pow(linear*factor,vec3<f32>(1./2.2)),original.a));
}
