#version 300 es
precision highp float;
precision highp int;
layout(location=0) in vec4 a_centerHalfX;
layout(location=1) in vec4 a_halfYZMaterialId;
uniform vec3 u_camera,u_forward,u_right,u_up;
uniform vec2 u_resolution;
uniform float u_tanFov,u_time;
uniform int u_flags;
out vec3 v_normal;
out vec3 v_world;
flat out float v_variation;
flat out int v_material;
const vec3 vertices[8]=vec3[8](vec3(-1.,-1.,-1.),vec3(1.,-1.,-1.),vec3(1.,1.,-1.),vec3(-1.,1.,-1.),vec3(-1.,-1.,1.),vec3(1.,-1.,1.),vec3(1.,1.,1.),vec3(-1.,1.,1.));
const int indices[36]=int[36](0,2,1,0,3,2,5,6,4,4,6,7,4,3,0,4,7,3,1,2,5,5,2,6,3,7,2,2,7,6,4,0,5,5,0,1);
const vec3 normals[6]=vec3[6](vec3(0.,0.,-1.),vec3(0.,0.,1.),vec3(-1.,0.,0.),vec3(1.,0.,0.),vec3(0.,1.,0.),vec3(0.,-1.,0.));
vec3 orient(vec3 v,float id){
 if(id> -1048576.)return v;uint code=uint(-id-1048576.);float yaw=float(code&1023u)*.00613592315154,pitch=(float((code>>10u)&63u)-32.)*.0245436926062,roll=(float((code>>16u)&63u)-32.)*.0245436926062;
 vec3 a=vec3(v.x*cos(roll)-v.y*sin(roll),v.x*sin(roll)+v.y*cos(roll),v.z),b=vec3(a.x,a.y*cos(pitch)-a.z*sin(pitch),a.y*sin(pitch)+a.z*cos(pitch));return vec3(b.x*cos(yaw)+b.z*sin(yaw),b.y,-b.x*sin(yaw)+b.z*cos(yaw));
}
void main(){
 vec3 halfSize=vec3(a_centerHalfX.w,a_halfYZMaterialId.xy),world=a_centerHalfX.xyz+orient(vertices[indices[gl_VertexID]]*halfSize,a_halfYZMaterialId.w);
 float id=a_halfYZMaterialId.w;if(id>0.&&(u_flags&32)!=0){float phase=id*.754877666+u_time*1.8,weight=clamp(world.y*.7,0.,1.);world.x+=sin(phase+world.z*.45)*.008*weight;world.z+=cos(phase*.77+world.x*.35)*.005*weight;}
 vec3 r=world-u_camera;float z=dot(r,u_forward);gl_Position=vec4(dot(r,u_right)/(u_tanFov*u_resolution.x/u_resolution.y),dot(r,u_up)/u_tanFov,1.00020002*z-.0400040004,z);
 if(any(lessThanEqual(halfSize,vec3(0.))))gl_Position=vec4(2.,2.,2.,1.);v_normal=orient(normals[gl_VertexID/6],a_halfYZMaterialId.w);v_material=int(a_halfYZMaterialId.z);v_world=world;v_variation=id>0.?.88+fract(sin(id*12.9898)*43758.5453)*.24:1.;
}
