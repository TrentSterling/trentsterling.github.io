#version 300 es
precision highp float;
precision highp int;
layout(location=0) in vec4 a_positionBirth;
layout(location=1) in vec4 a_velocityLanding;
layout(location=2) in vec4 a_landingMaterial;
layout(location=3) in vec4 a_quantityIdStateSize;
uniform vec3 u_camera;
uniform vec3 u_forward;
uniform vec3 u_right;
uniform vec3 u_up;
uniform vec2 u_resolution;
uniform float u_tanFov;
uniform float u_time;
out vec3 v_normal;
out vec3 v_world;
flat out float v_variation;
flat out int v_material;
const vec3 vertices[8]=vec3[8](vec3(-1.,-1.,-1.),vec3(1.,-1.,-1.),vec3(1.,1.,-1.),vec3(-1.,1.,-1.),vec3(-1.,-1.,1.),vec3(1.,-1.,1.),vec3(1.,1.,1.),vec3(-1.,1.,1.));
const int indices[36]=int[36](0,2,1,0,3,2,5,6,4,4,6,7,4,3,0,4,7,3,1,2,5,5,2,6,3,7,2,2,7,6,4,0,5,5,0,1);
const vec3 normals[6]=vec3[6](vec3(0.,0.,-1.),vec3(0.,0.,1.),vec3(-1.,0.,0.),vec3(1.,0.,0.),vec3(0.,1.,0.),vec3(0.,-1.,0.));
struct ParcelBox { vec3 center; vec3 halfSize; };
ParcelBox moundBox(int slot){
  ParcelBox result=ParcelBox(vec3(0.),vec3(0.));int remaining=int(a_quantityIdStateSize.x),r=int(-a_quantityIdStateSize.w),y=0,cursor=0;
  for(int tier=0;tier<3;tier++){
    int width=max(1,2*r-2*tier),depth=max(1,r-2*tier),layer=max(1,r/6),amount=tier<2?min(remaining,width*depth*layer):remaining;
    int full=amount/(width*depth),residual=amount%(width*depth),rows=residual/width,last=residual%width;
    if(full>0){if(cursor==slot)result=ParcelBox(vec3(0.,float(y)+float(full)*.5,0.),vec3(float(width),float(full),float(depth))*.5);cursor++;}
    if(rows>0){if(cursor==slot)result=ParcelBox(vec3(0.,float(y+full)+.5,(-float(depth)+float(rows))*.5),vec3(float(width),1.,float(rows))*.5);cursor++;}
    if(last>0){if(cursor==slot)result=ParcelBox(vec3((-float(width)+float(last))*.5,float(y+full)+.5,-float(depth)*.5+float(rows)+.5),vec3(float(last),1.,1.)*.5);cursor++;}
    y+=full+(residual>0?1:0);remaining-=amount;if(remaining==0)break;
  }
  result.center.y-=float(y)*.5;result.center*=.025;result.halfSize*=.025;
  if(abs(a_velocityLanding.z)>abs(a_velocityLanding.x)){result.center=result.center.zyx;result.halfSize=result.halfSize.zyx;}
  return result;
}
void main(){
  float age=u_time-a_positionBirth.w,size=max(a_quantityIdStateSize.w,.004),flight=max(0.,min(age,a_velocityLanding.w-a_positionBirth.w));
  vec3 position=a_positionBirth.xyz+a_velocityLanding.xyz*flight+vec3(0.,-4.905*flight*flight,0.);
  if(u_time>=a_velocityLanding.w||a_quantityIdStateSize.z>.5)position=a_landingMaterial.xyz;
  int slot=gl_VertexID/36,faceVertex=gl_VertexID%36;ParcelBox box=ParcelBox(vec3(0.),vec3(size*.5));if(a_quantityIdStateSize.w<0.)box=moundBox(slot);else if(slot>0)box.halfSize=vec3(0.);
  vec3 world=position+box.center+vertices[indices[faceVertex]]*box.halfSize,relative=world-u_camera;float z=dot(relative,u_forward);
  gl_Position=vec4(dot(relative,u_right)/(u_tanFov*u_resolution.x/u_resolution.y),dot(relative,u_up)/u_tanFov,1.00020002*z-.0400040004,z);
  if(age<0.||any(lessThanEqual(box.halfSize,vec3(0.))))gl_Position=vec4(2.,2.,2.,1.);
  v_normal=normals[faceVertex/6];v_material=int(a_landingMaterial.w);v_world=world;v_variation=1.;
}
