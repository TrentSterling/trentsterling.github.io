#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
uniform usampler2D u_templates;
uniform vec3 u_camera,u_forward,u_right,u_up;
uniform vec2 u_resolution;
uniform float u_tanFov,u_exposure;
uniform vec4 u_sun;
uniform int u_flags;
flat in vec4 v_baseHeight;
flat in uint v_plantId;
flat in uint v_templateWord;
out vec4 color;
vec4 boxHit(vec3 ro,vec3 rd,vec3 lo,vec3 hi){
 vec3 near=vec3(-1e20),far=vec3(1e20);
 for(int a=0;a<3;a++){if(abs(rd[a])<1e-8){if(ro[a]<lo[a]||ro[a]>=hi[a])return vec4(1e20,0.,0.,0.);}else{float x=(lo[a]-ro[a])/rd[a],y=(hi[a]-ro[a])/rd[a];near[a]=min(x,y);far[a]=max(x,y);}}
 float entry=max(near.x,max(near.y,near.z)),exit=min(far.x,min(far.y,far.z));if(exit<max(entry,0.))return vec4(1e20,0.,0.,0.);
 int a=near.x>=near.y&&near.x>=near.z?0:near.y>=near.z?1:2;vec3 n=vec3(0.);n[a]=-sign(rd[a]);return vec4(max(entry,0.),n);
}
uint templateWord(uint i){return texelFetch(u_templates,ivec2(int(i%256u),int(i/256u)),0).r;}
vec4 botanicalHit(vec3 ro,vec3 rd,vec4 b,uint word,out uint material){
 if((word&0x80000000u)==0u){vec4 stem=boxHit(ro,rd,vec3(b.x-.0125,b.y,b.z-.0125),vec3(b.x+.0125,b.y+b.w-.25,b.z+.0125)),ear=boxHit(ro,rd,vec3(b.x-.0375,b.y+b.w-.25,b.z-.0375),vec3(b.x+.0375,b.y+b.w+.05,b.z+.0375));bool grain=ear.x<stem.x;material=grain?13u:12u;return grain?ear:stem;}
 uint header=templateWord((word>>17u)&127u),start=header>>8u,count=header&255u;vec4 best=vec4(1e20,0.,1.,0.);material=0u;
 for(uint i=0u;i<255u;i++){if(i>=count)break;uint run=templateWord(start+i);float x=float(int(run&3u)-1),z=float(int((run>>2u)&3u)-1),y0=float((run>>4u)&63u),y1=float((run>>10u)&127u);vec3 lo=vec3(b.x-.0125+x*.025,b.y+y0*.025,b.z-.0125+z*.025);vec4 hit=boxHit(ro,rd,lo,lo+vec3(.025,(y1-y0)*.025,.025));if(hit.x<best.x){best=hit;material=(run>>17u)&31u;}}
 return best;
}
vec3 botanicalPalette(uint id){if(id==1u)return vec3(0.08,0.23,0.03);if(id==2u)return vec3(0.26,0.135,0.055);if(id==3u)return vec3(0.19,0.22,0.22);if(id==4u)return vec3(0.27,0.105,0.035);if(id==5u)return vec3(0.055,0.24,0.038);if(id==6u)return vec3(0.54,0.36,0.14);if(id==7u)return vec3(0.035,0.18,0.21);if(id==8u)return vec3(0.46,0.055,0.023);if(id==9u)return vec3(0.34,0.4,0.42);if(id==10u)return vec3(0.035,0.1,0.65);if(id==11u)return vec3(0.72,0.025,0.015);if(id==12u)return vec3(0.06,0.19,0.028);if(id==13u)return vec3(0.72,0.32,0.075);if(id==14u)return vec3(0.83,0.8,0.66);if(id==15u)return vec3(0.018,0.025,0.022);if(id==16u)return vec3(0.20,0.115,0.045);return vec3(.5,.2,.5);}
void main(){
 vec2 uv=gl_FragCoord.xy/u_resolution*2.-1.;vec3 rd=normalize(u_forward+u_right*(uv.x*u_tanFov*u_resolution.x/u_resolution.y)+u_up*(uv.y*u_tanFov));
 uint material;vec4 hit=botanicalHit(u_camera,rd,v_baseHeight,v_templateWord,material);bool grain=material==13u;vec3 world=u_camera+rd*hit.x;float depth=dot(world-u_camera,u_forward);if(hit.x>1e19||depth<=.02)discard;
 float variation=.88+fract(sin(float(v_plantId)*12.9898)*43758.5453)*.24,canopyHeight=clamp((world.y-v_baseHeight.y)/max(v_baseHeight.w,.025),0.,1.),canopyAmbient=mix(.36,1.,smoothstep(.12,.96,canopyHeight)),direct=max(dot(hit.yzw,u_sun.xyz),0.),visibility=1.;
 if((u_flags&1)!=0&&hit.x<12.&&direct>.01){uint occluderMaterial;vec4 occluder=botanicalHit(world+hit.yzw*.0015,u_sun.xyz,v_baseHeight,v_templateWord,occluderMaterial);if(occluder.x<1e19)visibility=mix(.28,1.,smoothstep(6.,12.,hit.x));}
 float transmission=(grain?.055:.025)*max(.25,dot(-hit.yzw,u_sun.xyz));vec3 ambient=mix(vec3(.13,.15,.12),vec3(.27,.34,.40),.5+.5*hit.z)*canopyAmbient;
 vec3 base=botanicalPalette(material)*(ambient+vec3(1.,.80,.52)*(direct*visibility+transmission)*u_sun.w)*variation;
 base*=.91+.09*sin(world.x*.22+world.z*.16);if(grain)base+=vec3(.055,.030,.004)*pow(max(dot(rd,-u_sun.xyz),0.),4.);
 base=mix(base,vec3(.38,.44,.46),1.-exp(-hit.x*.0018));vec3 x=max(base*u_exposure,vec3(0.));
 color=vec4(pow(clamp((x*(2.51*x+.03))/(x*(2.43*x+.59)+.14),0.,1.),vec3(1./2.2)),1.);gl_FragDepth=clamp(1.0001-.020002/depth,0.,1.);
}
