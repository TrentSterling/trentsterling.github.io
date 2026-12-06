#version 300 es
precision highp float;
precision highp int;
layout(location=0) in vec4 a_centerHalfX;
layout(location=1) in vec4 a_halfYZMaterialId;
uniform vec4 u_sun;
uniform vec2 u_resolution;
uniform float u_tanFov,u_time;
uniform int u_flags;


const vec3 vertices[8]=vec3[8](vec3(-1.,-1.,-1.),vec3(1.,-1.,-1.),vec3(1.,1.,-1.),vec3(-1.,1.,-1.),vec3(-1.,-1.,1.),vec3(1.,-1.,1.),vec3(1.,1.,1.),vec3(-1.,1.,1.));
const int indices[36]=int[36](0,2,1,0,3,2,5,6,4,4,6,7,4,3,0,4,7,3,1,2,5,5,2,6,3,7,2,2,7,6,4,0,5,5,0,1);
const vec3 normals[6]=vec3[6](vec3(0.,0.,-1.),vec3(0.,0.,1.),vec3(-1.,0.,0.),vec3(1.,0.,0.),vec3(0.,1.,0.),vec3(0.,-1.,0.));
vec3 orient(vec3 v,float id){
 if(id> -1048576.)return v;uint code=uint(-id-1048576.);float yaw=float(code&1023u)*.00613592315154,pitch=(float((code>>10u)&63u)-32.)*.0245436926062,roll=(float((code>>16u)&63u)-32.)*.0245436926062;
 vec3 a=vec3(v.x*cos(roll)-v.y*sin(roll),v.x*sin(roll)+v.y*cos(roll),v.z),b=vec3(a.x,a.y*cos(pitch)-a.z*sin(pitch),a.y*sin(pitch)+a.z*cos(pitch));return vec3(b.x*cos(yaw)+b.z*sin(yaw),b.y,-b.x*sin(yaw)+b.z*cos(yaw));
}
void main(){
 vec3 halfSize=vec3(a_centerHalfX.w,a_halfYZMaterialId.xy),world=a_centerHalfX.xyz+orient(vertices[indices[gl_VertexID]]*halfSize,a_halfYZMaterialId.w);
 vec3 forward=-u_sun.xyz,right=normalize(cross(vec3(0.,1.,0.),forward)),up=cross(forward,right),relative=world-(vec3(0.,2.,0.)+u_sun.xyz*40.);
 gl_Position=vec4(dot(relative,right)/32.,dot(relative,up)/32.,dot(relative,forward)/40.-1.,1.);
 if(any(lessThanEqual(halfSize,vec3(0.))))gl_Position=vec4(2.,2.,2.,1.);
}
