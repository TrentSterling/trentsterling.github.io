// Cached directional shadows from exact canonical scene boxes and tractor.
// 64m square in light space; canonical geometry remains authoritative.
// Exact canonical plant boxes and ownership-free presentation props, metres.
struct Level { origin_step:vec4<f32>, dims:vec4<u32>, offsets:vec4<u32> };
struct Params { origin:vec4<f32>, forward_fov:vec4<f32>, right_aspect:vec4<f32>, up_time:vec4<f32>, sun:vec4<f32>, world:vec4<f32>, frame:vec4<u32>, selection:vec4<f32>, options:vec4<f32>, levels:array<Level,6> };
struct Box { center_half_x:vec4<f32>, half_yz_material_id:vec4<f32> };
@group(0) @binding(0) var<uniform> u:Params;
@group(0) @binding(1) var<storage,read> boxes:array<Box>;
struct Vertex { @builtin(position) clip:vec4<f32> };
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

 let light_origin=vec3<f32>(0.,2.,0.)+u.sun.xyz*40.;let forward=-u.sun.xyz;
 let right=normalize(cross(vec3<f32>(0.,1.,0.),forward));let up=cross(forward,right);let relative=world-light_origin;
 var out:Vertex;out.clip=vec4<f32>(dot(relative,right)/32.,dot(relative,up)/32.,dot(relative,forward)/80.,1.);
 if(any(half<=vec3<f32>(0.))){out.clip=vec4<f32>(2.,2.,2.,1.);}return out;
}
