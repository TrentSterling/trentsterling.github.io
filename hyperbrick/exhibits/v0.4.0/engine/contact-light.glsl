#version 300 es
precision highp float;precision highp int;
// Current depth only: no persistent occluder cache, no effect on occupancy.
uniform sampler2D u_source,u_depth;
uniform highp sampler2DShadow u_sceneShadow;
uniform vec3 u_camera,u_forward,u_right,u_up;
uniform vec2 u_resolution;
uniform float u_tanFov;
uniform vec4 u_sun;
uniform int u_flags;
out vec4 color;
float sceneVisibility(vec3 world,vec3 normal){vec3 forward=-u_sun.xyz,right=normalize(cross(vec3(0.,1.,0.),forward)),up=cross(forward,right),relative=world+normal*.018-(vec3(0.,2.,0.)+u_sun.xyz*40.);vec2 xy=vec2(dot(relative,right),dot(relative,up))/32.;float depth=dot(relative,forward)/80.-.00015,edge=max(abs(xy.x),abs(xy.y));if(edge>=1.||depth<=0.||depth>=1.)return 1.;vec2 uv=xy*.5+.5;float d=.5/float(textureSize(u_sceneShadow,0).x);float lit=(texture(u_sceneShadow,vec3(uv+vec2(-d,-d),depth))+texture(u_sceneShadow,vec3(uv+vec2(d,-d),depth))+texture(u_sceneShadow,vec3(uv+vec2(-d,d),depth))+texture(u_sceneShadow,vec3(uv+vec2(d,d),depth)))*.25;return mix(lit,1.,smoothstep(.86,1.,edge));}
vec3 ray(ivec2 pixel){vec2 uv=(vec2(pixel)+.5)/u_resolution*2.-1.;return normalize(u_forward+u_right*(uv.x*u_tanFov*u_resolution.x/u_resolution.y)+u_up*(uv.y*u_tanFov));}
float linearDistance(ivec2 pixel){ivec2 q=clamp(pixel,ivec2(0),ivec2(u_resolution)-1);float z=texelFetch(u_depth,q,0).x;if(z>=.999999)return 1.e8;float eyeZ=.020002/max(1.0001-z,.000001);return eyeZ/max(dot(ray(q),u_forward),.0001);}
vec3 position(ivec2 pixel){return u_camera+ray(pixel)*min(linearDistance(pixel),10000.);}
void main(){ivec2 pixel=ivec2(gl_FragCoord.xy);vec4 original=texelFetch(u_source,pixel,0);float depth=linearDistance(pixel);if(depth>5000.||(u_flags&3)==0){color=original;return;}vec3 world=u_camera+ray(pixel)*depth;
 vec3 xp=position(pixel+ivec2(1,0))-world,xm=world-position(pixel-ivec2(1,0)),yp=position(pixel+ivec2(0,1))-world,ym=world-position(pixel-ivec2(0,1));
 vec3 dx=dot(xm,xm)<dot(xp,xp)?xm:xp,dy=dot(ym,ym)<dot(yp,yp)?ym:yp,n=cross(dx,dy);bool valid=dot(n,n)>1.e-12;n=normalize(n+vec3(0.,0.,1.e-12));if(dot(n,ray(pixel))>0.)n=-n;float ao=1.;
 if(valid&&(u_flags&2)!=0){int radius=clamp(int(.085*u_resolution.y/(max(depth,.1)*u_tanFov*2.)),2,14);ivec2 offsets[8]=ivec2[8](ivec2(1,0),ivec2(-1,0),ivec2(0,1),ivec2(0,-1),ivec2(1,1),ivec2(-1,1),ivec2(1,-1),ivec2(-1,-1));float occlusion=0.;for(int i=0;i<8;i++){vec3 delta=position(pixel+offsets[i]*radius)-world;float len=length(delta);if(len>.012&&len<.55)occlusion+=smoothstep(.012,.10,dot(delta,n))*(1.-len/.55);}ao=1.-min(.34,occlusion*.095);}
 float shadow=0.;if((u_flags&1)!=0&&(!valid||dot(n,u_sun.xyz)>0.03)){float travel=.055;for(int i=0;i<15;i++){vec3 p=world+u_sun.xyz*travel+n*.018,rel=p-u_camera;float z=dot(rel,u_forward);if(z<=.03)break;vec2 projected=vec2(dot(rel,u_right)/(z*u_tanFov*u_resolution.x/u_resolution.y),dot(rel,u_up)/(z*u_tanFov)),uv=projected*.5+.5;if(any(lessThanEqual(uv,vec2(.001)))||any(greaterThanEqual(uv,vec2(.999))))break;ivec2 at=ivec2(uv*u_resolution);float gap=length(rel)-linearDistance(at);if(gap>.025&&gap<.13+travel*.022){shadow=1.;break;}travel*=1.48;}}
 if((u_flags&129)==129)shadow=max(shadow,1.-sceneVisibility(world,n));float direct=max(dot(n,u_sun.xyz),0.)*u_sun.w;float factor=ao*(.18+direct*(1.-shadow*.90))/(.18+direct);color=vec4(pow(pow(max(original.rgb,vec3(0.)),vec3(2.2))*factor,vec3(1./2.2)),original.a);
}
