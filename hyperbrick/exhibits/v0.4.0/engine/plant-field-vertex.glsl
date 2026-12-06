#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
uniform vec3 u_camera,u_forward,u_right,u_up;
uniform vec2 u_resolution;
uniform float u_tanFov;
uniform vec4 u_world;
uniform usampler2D u_field,u_nearTiles;
uniform int u_tile;
flat out vec4 v_baseHeight;
flat out uint v_plantId;
flat out uint v_templateWord;
void main(){
 int grid=int(u_world.x)/4,tiles=grid/128,local=gl_InstanceID;
 int gx=(u_tile%tiles)*128+local%128,gz=(u_tile/tiles)*128+local/128;
 uint word=texelFetch(u_field,ivec2(gx,gz),0).r;
 v_baseHeight=vec4(0.);v_plantId=0u;v_templateWord=0u;gl_Position=vec4(2.,2.,2.,1.);
 if(word==0u||texelFetch(u_nearTiles,ivec2(gx/64,gz/64),0).r!=0u)return;
 float by=(float(word&1023u)-640.)*.025,h=float((word>>10u)&63u)*.025;
 float x=(float(gx)-float(grid)*.5)*.1+.0625,z=(float(gz)-float(grid)*.5)*.1+.0625;
 vec3 lo3=vec3(x-.0375,by,z-.0375),hi3=vec3(x+.0375,by+h+.05,z+.0375),center=(lo3+hi3)*.5,extent=(hi3-lo3)*.5,rel=center-u_camera;
 float aspect=u_resolution.x/u_resolution.y;
 vec3 c=vec3(dot(rel,u_right),dot(rel,u_up),dot(rel,u_forward)),r=vec3(dot(extent,abs(u_right)),dot(extent,abs(u_up)),dot(extent,abs(u_forward)));
 if(c.z+r.z<=.02)return;
 vec2 lo,hi;
 if(c.z-r.z<=.02){
  vec3 planes[4]=vec3[4](u_right+u_forward*u_tanFov*aspect,-u_right+u_forward*u_tanFov*aspect,u_up+u_forward*u_tanFov,-u_up+u_forward*u_tanFov);
  for(int i=0;i<4;i++)if(dot(rel,planes[i])+dot(extent,abs(planes[i]))<0.)return;
  lo=vec2(-1.);hi=vec2(1.);
 }else{
  vec2 lowN=c.xy-r.xy,highN=c.xy+r.xy;float nearZ=c.z-r.z,farZ=c.z+r.z;
  lo=lowN/vec2(lowN.x>=0.?farZ:nearZ,lowN.y>=0.?farZ:nearZ);
  hi=highN/vec2(highN.x>=0.?nearZ:farZ,highN.y>=0.?nearZ:farZ);
  lo/=vec2(u_tanFov*aspect,u_tanFov);hi/=vec2(u_tanFov*aspect,u_tanFov);
  if(any(greaterThan(lo,vec2(1.)))||any(lessThan(hi,vec2(-1.))))return;
 }
 lo=max(vec2(-1.),lo-1./u_resolution);hi=min(vec2(1.),hi+1./u_resolution);
 const vec2 corners[6]=vec2[6](vec2(0.,0.),vec2(1.,0.),vec2(1.,1.),vec2(0.,0.),vec2(1.,1.),vec2(0.,1.));
 gl_Position=vec4(mix(lo,hi,corners[gl_VertexID]),0.,1.);v_baseHeight=vec4(x,by,z,h);v_plantId=uint(gx+grid*gz);v_templateWord=word;
}
