#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
precision highp sampler2D;
uniform usampler2D u_headers;
uniform usampler2D u_payload;
uniform vec4 u_originStep[6];
uniform ivec3 u_dims[6];
uniform ivec3 u_offsets[6];
uniform int u_levelCount;
uniform vec3 u_camera;
uniform vec3 u_forward;
uniform vec3 u_right;
uniform vec3 u_up;
uniform vec2 u_resolution;
uniform vec2 u_jitter;
uniform float u_tanFov;
uniform float u_time;
uniform vec4 u_sun;
uniform vec4 u_world;
uniform vec4 u_selection;
uniform vec4 u_options;
uniform int u_flags;
uniform vec4 u_plantBounds;
uniform int u_hasPlants;
out vec4 outColor;
const float EPS=0.001;
const float FAR=1.0e20;
struct Interval {float entry;float exit;vec3 normal;};
struct Hit {int material;vec3 position;vec3 normal;float distance;float step;int iterations;int level;};
uint header(int index){ivec2 size=textureSize(u_headers,0);return texelFetch(u_headers,ivec2(index%size.x,index/size.x),0).r;}
uint voxelWord(int index){ivec2 size=textureSize(u_payload,0);return texelFetch(u_payload,ivec2(index%size.x,index/size.x),0).r;}
vec3 safeDir(vec3 d){return mix(vec3(-1.),vec3(1.),greaterThanEqual(d,vec3(0.)))*max(abs(d),vec3(1.0e-10));}
vec3 canonicalOrigin(vec3 metres){return floor(metres*10240.+.5)/256.;}
Interval boxInterval(vec3 ro,vec3 rd,vec3 lo,vec3 hi){
  vec3 near=vec3(-FAR),far=vec3(FAR);
  for(int axis=0;axis<3;axis++){
    if(abs(rd[axis])<1.0e-9){if(ro[axis]<lo[axis]||ro[axis]>=hi[axis])return Interval(FAR,-FAR,vec3(0.,1.,0.));}
    else{float a=(lo[axis]-ro[axis])/rd[axis],b=(hi[axis]-ro[axis])/rd[axis];near[axis]=min(a,b);far[axis]=max(a,b);}
  }
  float entry=max(near.x,max(near.y,near.z)),leave=min(far.x,min(far.y,far.z));vec3 n=vec3(0.);
  if(near.x>=near.y&&near.x>=near.z)n.x=-sign(rd.x);else if(near.y>=near.z)n.y=-sign(rd.y);else n.z=-sign(rd.z);
  return Interval(entry,leave,n);
}
bool within(vec3 p,int l){return all(greaterThanEqual(p,u_originStep[l].xyz))&&all(lessThan(p,u_originStep[l].xyz+vec3(u_dims[l])*u_originStep[l].w));}
int levelAt(vec3 p){for(int i=0;i<6;i++){if(i>=u_levelCount)break;if(within(p,i))return i;}return 6;}
int foundation(vec3 p){
  float h=u_world.x*.5;
  if(p.x>=-h&&p.x<h&&p.z>=-h&&p.z<h&&p.y>=-u_world.y&&p.y<0.){
    if(p.y<-64.)return 3;if(p.y<-1.)return 2;
    int scene=int(u_world.w);if(scene==1)return 6;if(scene==2)return 3;
    vec3 cell=floor(p);
    if(scene==0&&(abs(cell.x)<18.||abs(cell.z)<18.||(cell.x>=210.&&cell.x<270.&&cell.z>=0.&&cell.z<224.)))return 16;
    return 1;
  }return 0;
}
int headerIndex(ivec3 cell,int l){ivec3 b=cell/8,n=u_dims[l]/8;return u_offsets[l].x+4*(b.x+n.x*(b.y+n.y*b.z));}
int materialAt(vec3 p){
  int l=levelAt(p);if(l==6)return foundation(p);
  ivec3 cell=ivec3(clamp(floor((p-u_originStep[l].xyz)/u_originStep[l].w),vec3(0.),vec3(u_dims[l]-ivec3(1))));int h=headerIndex(cell,l);uint mode=header(h+1);
  if(mode==0u)return 0;if(mode==1u)return int(header(h+2));ivec3 c=cell%8;int ix=c.x+8*(c.y+8*c.z);
  return int((voxelWord(u_offsets[l].y+int(header(h))+ix/4)>>uint((ix%4)*8))&255u);
}
Hit trace(vec3 ro,vec3 rd,float maxDistance,int requestedSteps,bool hierarchy){
  float halfSide=u_world.x*.5,top=1.;
  for(int i=0;i<6;i++){if(i>=u_levelCount)break;top=max(top,u_originStep[i].y+float(u_dims[i].y)*u_originStep[i].w);}
  Interval root=boxInterval(ro,rd,vec3(-halfSide,-u_world.y,-halfSide),vec3(halfSide,top,halfSide));
  Hit miss=Hit(0,ro,vec3(0.,1.,0.),maxDistance,1.,0,6);
  if(root.exit<max(root.entry,0.))return miss;
  float t=max(root.entry,0.),end=min(root.exit,maxDistance);vec3 normal=root.entry<0.?-rd:root.normal;int steps=min(requestedSteps,2048);
  for(int iteration=0;iteration<2048;iteration++){
    if(iteration>=steps||t>end){miss.iterations=iteration;return miss;}
    vec3 p=ro+rd*(t+EPS);int l=levelAt(p),mat=0;vec3 lo=vec3(0.),hi=vec3(0.);float cellStep=1.;
    if(l<6){
      cellStep=u_originStep[l].w;ivec3 cell=ivec3(clamp(floor((p-u_originStep[l].xyz)/cellStep),vec3(0.),vec3(u_dims[l]-ivec3(1))));int h=headerIndex(cell,l);uint mode=header(h+1);int extent=1;ivec3 base=cell;
      if(mode==0u&&hierarchy){extent=8;base=(cell/8)*8;}
      if(mode==1u)mat=int(header(h+2));
      else if(mode==2u){ivec3 c=cell%8;int ix=c.x+8*(c.y+8*c.z);mat=int((voxelWord(u_offsets[l].y+int(header(h))+ix/4)>>uint((ix%4)*8))&255u);}
      lo=u_originStep[l].xyz+vec3(base)*cellStep;hi=lo+vec3(float(extent)*cellStep);
      if(mode==0u&&hierarchy&&(u_flags&16)!=0){
        ivec3 brick=cell/8;float topCell=float(header(u_offsets[l].z+brick.x+(u_dims[l].x/8)*brick.z));
        if(p.y>=u_originStep[l].y+topCell*cellStep){lo=u_originStep[l].xyz+vec3(float(brick.x*8),topCell,float(brick.z*8))*cellStep;hi=u_originStep[l].xyz+vec3(float((brick.x+1)*8),float(u_dims[l].y),float((brick.z+1)*8))*cellStep;}
      }
    }else{
      mat=foundation(p);
      if(mat==0){
        float next=end+1.;vec3 nextNormal=normal;
        for(int j=0;j<6;j++){if(j>=u_levelCount)break;Interval b=boxInterval(ro,rd,u_originStep[j].xyz,u_originStep[j].xyz+vec3(u_dims[j])*u_originStep[j].w);if(b.entry>t+EPS&&b.entry<next&&b.exit>=b.entry){next=b.entry;nextNormal=b.normal;}}
        Interval ground=boxInterval(ro,rd,vec3(-halfSide,-u_world.y,-halfSide),vec3(halfSide,0.,halfSide));
        if(ground.entry>t+EPS&&ground.entry<next&&ground.exit>=ground.entry){next=ground.entry;nextNormal=ground.normal;}
        t=next;normal=nextNormal;continue;
      }
    }
    if((mat==12||mat==13)&&u_hasPlants!=0&&p.x>=u_plantBounds.x&&p.z>=u_plantBounds.y&&p.x<u_plantBounds.z&&p.z<u_plantBounds.w)mat=0;
    if(mat!=0)return Hit(mat,ro+rd*t,normal,t,cellStep,iteration+1,l);
    vec3 boundary=mix(lo,hi,greaterThanEqual(rd,vec3(0.))),crossings=(boundary-ro)/safeDir(rd);
    if(abs(rd.x)<1.0e-9)crossings.x=FAR;if(abs(rd.y)<1.0e-9)crossings.y=FAR;if(abs(rd.z)<1.0e-9)crossings.z=FAR;
    float next=min(crossings.x,min(crossings.y,crossings.z));vec3 n=vec3(0.);
    if(crossings.x<=crossings.y&&crossings.x<=crossings.z)n.x=-sign(rd.x);else if(crossings.y<=crossings.z)n.y=-sign(rd.y);else n.z=-sign(rd.z);
    for(int j=0;j<6;j++){if(j>=l||j>=u_levelCount)break;Interval b=boxInterval(ro,rd,u_originStep[j].xyz,u_originStep[j].xyz+vec3(u_dims[j])*u_originStep[j].w);if(b.entry>t+EPS&&b.entry<next&&b.exit>=b.entry){next=b.entry;n=b.normal;}}
    t=max(next,t+EPS*2.);normal=n;
  }miss.iterations=steps;return miss;
}
float hash3(vec3 p){return fract(sin(dot(p,vec3(12.9898,78.233,37.719)))*43758.5453);}
vec3 palette(int id){if(id==1)return vec3(0.08,0.23,0.03);if(id==2)return vec3(0.26,0.135,0.055);if(id==3)return vec3(0.19,0.22,0.22);if(id==4)return vec3(0.27,0.105,0.035);if(id==5)return vec3(0.055,0.24,0.038);if(id==6)return vec3(0.54,0.36,0.14);if(id==7)return vec3(0.035,0.18,0.21);if(id==8)return vec3(0.46,0.055,0.023);if(id==9)return vec3(0.34,0.4,0.42);if(id==10)return vec3(0.035,0.1,0.65);if(id==11)return vec3(0.72,0.025,0.015);if(id==12)return vec3(0.06,0.19,0.028);if(id==13)return vec3(0.72,0.32,0.075);if(id==14)return vec3(0.83,0.8,0.66);if(id==15)return vec3(0.018,0.025,0.022);if(id==16)return vec3(0.20,0.115,0.045);return vec3(.5,.2,.5);}
float skyNoise(vec2 p){
 vec2 q=floor(p),f=fract(p),s=f*f*(3.-2.*f);
 float a=fract(sin(dot(q,vec2(127.1,311.7)))*43758.5453),b=fract(sin(dot(q+vec2(1.,0.),vec2(127.1,311.7)))*43758.5453);
 float c=fract(sin(dot(q+vec2(0.,1.),vec2(127.1,311.7)))*43758.5453),d=fract(sin(dot(q+vec2(1.,1.),vec2(127.1,311.7)))*43758.5453);
 return mix(mix(a,b,s.x),mix(c,d,s.x),s.y);
}
vec3 sky(vec3 rd){
 float height=pow(clamp(rd.y*1.8,0.,1.),.55);vec3 color=mix(vec3(.22,.34,.55),vec3(.018,.09,.28),height);
 float sd=max(dot(rd,u_sun.xyz),0.);color+=vec3(1.,.76,.38)*(pow(sd,700.)*2.4+pow(sd,22.)*.12);
 vec2 p=rd.xz/max(rd.y,.035)*.72+vec2(3.7,-7.1);float density=skyNoise(p)*.57+skyNoise(p*2.03+vec2(11.3,4.6))*.28+skyNoise(p*4.07+vec2(-5.2,8.9))*.15;
 return mix(color,vec3(.78,.78,.72),smoothstep(.57,.76,density)*smoothstep(.035,.12,rd.y)*.64);
}

vec3 tonemap(vec3 c){vec3 x=max(c*u_options.x,vec3(0.));return pow(clamp((x*(2.51*x+.03))/(x*(2.43*x+.59)+.14),0.,1.),vec3(1./2.2));}
void main(){
  vec2 uv=(gl_FragCoord.xy+vec2(u_jitter.x,-u_jitter.y))/u_resolution*2.-1.;
  vec3 rd=normalize(u_forward+u_right*(uv.x*(u_resolution.x/u_resolution.y)*u_tanFov)+u_up*(uv.y*u_tanFov));
  Hit hit=trace(canonicalOrigin(u_camera),rd,u_world.z,int(u_options.z),(u_flags&4)!=0);vec3 color=sky(rd);gl_FragDepth=1.;
  if(hit.material!=0){
    float distanceMetres=hit.distance*.025;vec3 normal=normalize(hit.normal),wp=hit.position*.025;
    float variation=.88+hash3(floor(hit.position/max(hit.step,1.)))*.22;vec3 base=palette(hit.material)*variation;
    if(hit.material==1&&normal.y<.5)base=mix(palette(2),base,.45);
    if(hit.material==12||hit.material==13)base*=.97+.03*sin(u_time*1.7+wp.x*2.+wp.z);
    float shadow=1.,diffuse=max(dot(normal,u_sun.xyz),0.);
    if((u_flags&1)!=0&&diffuse>.01){Hit sh=trace(hit.position+normal*max(.05,hit.step*.035),u_sun.xyz,min(u_world.z,2400.),int(u_options.w),true);if(sh.material!=0||sh.iterations>=int(u_options.w))shadow=.18;}
    float ao=1.;
    if((u_flags&2)!=0){vec3 p=hit.position+normal*(hit.step*.55+.02),tangent=abs(normal.x)>.5?vec3(0.,0.,1.):vec3(1.,0.,0.);vec3 b=normalize(cross(normal,tangent));float occ=0.;if(materialAt(p+tangent*hit.step)!=0)occ++;if(materialAt(p-tangent*hit.step)!=0)occ++;if(materialAt(p+b*hit.step)!=0)occ++;if(materialAt(p-b*hit.step)!=0)occ++;ao=1.-occ*.105;}
    vec3 ambient=mix(vec3(.18,.18,.14),vec3(.31,.37,.42),.5+.5*normal.y)*ao;
    color=base*(ambient+vec3(1.,.80,.52)*diffuse*shadow*u_sun.w);vec3 halfDir=normalize(-rd+u_sun.xyz);
    if(hit.material==7){float ripple=sin(wp.x*8.+u_time)*cos(wp.z*6.+u_time*.7),fresnel=pow(1.-max(dot(normal,-rd),0.),4.);color=mix(color,sky(reflect(rd,normal)),.25+.5*fresnel);color+=vec3(.5,.66,.53)*pow(max(dot(normal,halfDir)+ripple*.015,0.),90.)*shadow;}
    else if(hit.material==9)color+=vec3(.34)*pow(max(dot(normal,halfDir),0.),30.)*shadow;
    if((u_flags&8)!=0){vec3 f=fract(hit.position/max(hit.step,1.));float edge=1.;if(abs(normal.x)<.5)edge=min(edge,min(f.x,1.-f.x));if(abs(normal.y)<.5)edge=min(edge,min(f.y,1.-f.y));if(abs(normal.z)<.5)edge=min(edge,min(f.z,1.-f.z));color*=mix(.62,1.,smoothstep(0.,.045,edge));}
    if(u_selection.w>0.){float d=abs(length(wp-u_selection.xyz)-u_selection.w),line=1.-smoothstep(.009,max(.016,hit.step*.025*.38),d);color=mix(color,vec3(.2,1.1,.83),line*.9);}
    color=mix(color,sky(rd),1.-exp(-distanceMetres*.0018));
    float viewZ=max(.020001,distanceMetres*dot(rd,u_forward));gl_FragDepth=clamp(1.00010001-.0200020002/viewZ,0.,1.);
  }
  if(hit.material==0&&hit.iterations>=int(u_options.z)){bool stripe=(int(gl_FragCoord.x)/8+int(gl_FragCoord.y)/8)%2==0;color=stripe?vec3(.9,.41,.08):vec3(.15,.08,.025);}
  outColor=vec4(tonemap(color*(1.-.10*dot(uv*.6,uv*.6))),1.);
}
