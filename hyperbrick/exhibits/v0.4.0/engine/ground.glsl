#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
precision highp sampler2D;
uniform usampler2D u_groundField;
uniform usampler2D u_groundBounds;
uniform usampler2D u_groundDirectory;
uniform usampler2D u_groundPayloadA;
uniform usampler2D u_groundPayloadB;
uniform uvec4 u_groundDimensions;
uniform uvec4 u_groundStorage;
uniform uvec4 u_groundLevels[11];
uniform ivec4 u_groundRegionLo[10];
uniform ivec4 u_groundRegionHi[10];
uniform uvec4 u_groundPalette[3];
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
out vec4 outColor;
const float FAR=1.e20;
struct Interval {float entry;float exit;vec3 normal;};
struct Hit {int material;vec3 position;vec3 normal;float distance;float step;int iterations;int level;};
uint wordAt(usampler2D source,uint index){uint width=uint(textureSize(source,0).x);return texelFetch(source,ivec2(index%width,index/width),0).r;}
vec3 safeDir(vec3 d){return mix(vec3(-1.),vec3(1.),greaterThanEqual(d,vec3(0.)))*max(abs(d),vec3(1.e-10));}
vec3 canonicalOrigin(vec3 metres){return floor(metres*10240.+.5)/256.;}
Interval boxInterval(vec3 ro,vec3 rd,vec3 lo,vec3 hi){
  vec3 near=vec3(-FAR),far=vec3(FAR);
  for(int axis=0;axis<3;axis++){
    if(abs(rd[axis])<1.e-9){if(ro[axis]<lo[axis]||ro[axis]>=hi[axis])return Interval(FAR,-FAR,vec3(0.,1.,0.));}
    else{float a=(lo[axis]-ro[axis])/rd[axis],b=(hi[axis]-ro[axis])/rd[axis];near[axis]=min(a,b);far[axis]=max(a,b);}
  }
  vec3 n=vec3(0.);if(near.x>=near.y&&near.x>=near.z)n.x=-sign(rd.x);else if(near.y>=near.z)n.y=-sign(rd.y);else n.z=-sign(rd.z);
  return Interval(max(near.x,max(near.y,near.z)),min(far.x,min(far.y,far.z)),n);
}
uint groundHash(uint key){uint h=key;h^=h>>16u;h*=0x7feb352du;h^=h>>15u;h*=0x846ca68bu;return h^(h>>16u);}
uint overrideDescriptor(ivec3 cell){
  ivec3 brick=ivec3(floor(vec3(cell)/8.));uint key=0x80000000u|uint(brick.x+512)|(uint(brick.y+80)<<10u)|(uint(brick.z+512)<<18u),hash=groundHash(key);
  for(uint i=0u;i<64u;i++){if(i>=u_groundStorage.y)break;uint index=((hash+i)&u_groundStorage.x)*2u,found=wordAt(u_groundDirectory,index);if(found==key)return wordAt(u_groundDirectory,index+1u);if(found==0u)break;}
  return 0u;
}
uint payloadWord(uint index){if(index<u_groundStorage.z)return wordAt(u_groundPayloadA,index);return wordAt(u_groundPayloadB,index-u_groundStorage.z);}
uint overrideMaterial(ivec3 cell,uint descriptor){
  uint mode=descriptor&3u,offset=(descriptor&0x0ffffffcu)>>2u;if(mode==0u)return 255u;if(mode==1u)return offset;
  uvec3 local=uvec3(cell-ivec3(floor(vec3(cell)/8.))*8);uint index=local.x+8u*(local.y+8u*local.z);
  if(mode==2u)return (payloadWord(offset+index/4u)>>((index%4u)*8u))&255u;
  uint lo=0u,hi=payloadWord(offset);
  for(uint i=0u;i<6u;i++){if(lo>=hi)break;uint middle=(lo+hi)/2u,word=payloadWord(offset+1u+middle),found=word&511u;if(found==index)return word>>9u;if(found<index)lo=middle+1u;else hi=middle;}
  return 255u;
}
uint groundDescriptor(ivec3 cell){int halfSide=int(u_groundDimensions.x/2u);uvec2 tile=uvec2((cell.xz+ivec2(halfSide))/4);return wordAt(u_groundField,tile.x+tile.y*u_groundDimensions.y);}
uint baselineMaterial(ivec3 cell,uint descriptor){
  if((descriptor&0x80000000u)==0u)return 0u;int height=int(descriptor&2047u)-640;if(cell.y>=height)return 0u;
  if(cell.y==height-1){uvec2 local=uvec2(cell.xz-ivec2(floor(vec2(cell.xz)/4.))*4);return ((descriptor>>(15u+local.x+4u*local.y))&1u)!=0u?16u:1u;}
  if(cell.y>=height-14)return 2u;uint phase=(descriptor>>11u)&15u,index=((uint(cell.y+640)+phase)/24u)%11u;return u_groundPalette[index/4u][index%4u];
}
int sceneRegion(vec3 p){for(int i=0;i<10;i++){if(uint(i)>=u_groundStorage.w)break;if(all(greaterThanEqual(p,vec3(u_groundRegionLo[i].xyz)))&&all(lessThan(p,vec3(u_groundRegionHi[i].xyz))))return i;}return 10;}
int materialAt(vec3 p){
  float halfSide=float(u_groundDimensions.x)*.5;if(p.x< -halfSide||p.z< -halfSide||p.x>=halfSide||p.z>=halfSide||p.y< -640.||p.y>=512.||sceneRegion(p)<10)return 0;
  ivec3 cell=ivec3(floor(p));uint exact=overrideMaterial(cell,overrideDescriptor(cell));if(exact!=255u)return int(exact);return int(baselineMaterial(cell,groundDescriptor(cell)));
}
float upperInterior(float value){if(value>0.)return uintBitsToFloat(floatBitsToUint(value)-1u);if(value<0.)return uintBitsToFloat(floatBitsToUint(value)+1u);return -.000001;}
vec3 rootSample(vec3 p,vec3 rd,vec3 lo,vec3 hi){for(int i=0;i<3;i++){if(p[i]>=hi[i]&&rd[i]<0.)p[i]=upperInterior(hi[i]);else if(p[i]<lo[i]&&rd[i]>0.)p[i]=lo[i];}return p;}
uvec3 positiveProduct(float a,float b){
  if(a==0.||b==0.)return uvec3(0u);uint aa=floatBitsToUint(a),bb=floatBitsToUint(b),am=(aa&0x7fffffu)|0x800000u,bm=(bb&0x7fffffu)|0x800000u;
  uint low=(am&65535u)*(bm&65535u),middle=(am>>16u)*(bm&65535u)+(am&65535u)*(bm>>16u),l=low+(middle<<16u),h=(am>>16u)*(bm>>16u)+(middle>>16u)+(l<low?1u:0u),exponent=((aa>>23u)&255u)+((bb>>23u)&255u);
  if(h<32768u){h=(h<<1u)|(l>>31u);l<<=1u;exponent-=1u;}return uvec3(exponent,h,l);
}
int crossingOrder(int a,int b,vec3 boundary,vec3 ro,vec3 rd,vec3 times){
  if(abs(rd[a])<1.e-9)return abs(rd[b])<1.e-9?0:1;if(abs(rd[b])<1.e-9)return -1;
  if(abs(times[a]-times[b])>max(.00001,max(abs(times[a]),abs(times[b]))*.0000003))return times[a]<times[b]?-1:1;
  uvec3 x=positiveProduct(abs(boundary[a]-ro[a]),abs(rd[b])),y=positiveProduct(abs(boundary[b]-ro[b]),abs(rd[a]));for(int i=0;i<3;i++){if(x[i]<y[i])return -1;if(x[i]>y[i])return 1;}return 0;
}
Hit trace(vec3 ro,vec3 rd,float maxDistance,int requestedSteps,bool hierarchy){
  float halfSide=float(u_groundDimensions.x)*.5,top=float(wordAt(u_groundBounds,u_groundLevels[u_groundDimensions.w-1u].x))-640.;
  Interval root=boxInterval(ro,rd,vec3(-halfSide,-640.,-halfSide),vec3(halfSide,top,halfSide));Hit miss=Hit(0,ro,vec3(0.,1.,0.),maxDistance,1.,0,0);
  if(root.exit<max(root.entry,0.))return miss;float t=max(root.entry,0.),end=min(root.exit,maxDistance);vec3 normal=root.entry<0.?-rd:root.normal;int steps=min(requestedSteps,2048),enteredMask=0;vec3 enteredPlanes=vec3(0.);
  if(root.entry>=0.){int axis=abs(normal.x)>.5?0:abs(normal.y)>.5?1:2;vec3 lower=vec3(-halfSide,-640.,-halfSide),upper=vec3(halfSide,top,halfSide);enteredMask=1<<axis;enteredPlanes[axis]=rd[axis]<0.?upper[axis]:lower[axis];}
  for(int iteration=0;iteration<2048;iteration++){
    if(iteration>=steps||t>end||t>=root.exit){miss.iterations=iteration;return miss;}vec3 p=ro+rd*t;if(iteration==0&&t==0.){for(int axis=0;axis<3;axis++)if(rd[axis]<0.&&p[axis]==floor(p[axis]))p[axis]=upperInterior(p[axis]);}
    for(int axis=0;axis<3;axis++)if((enteredMask&(1<<axis))!=0)p[axis]=rd[axis]<0.?upperInterior(enteredPlanes[axis]):enteredPlanes[axis];p=rootSample(p,rd,vec3(-halfSide,-640.,-halfSide),vec3(halfSide,top,halfSide));
    if(p.x< -halfSide||p.z< -halfSide||p.x>=halfSide||p.z>=halfSide||p.y< -640.||p.y>=top){miss.iterations=iteration;return miss;}
    ivec3 cell=ivec3(floor(p));vec3 lo=vec3(cell),hi=lo+vec3(1.);bool empty=false;int region=sceneRegion(p);
    if(region<10){lo=vec3(u_groundRegionLo[region].xyz);hi=vec3(u_groundRegionHi[region].xyz);empty=true;}
    if(!empty&&hierarchy){
      for(uint reverse=0u;reverse<11u;reverse++){
        if(reverse>=u_groundDimensions.w)break;uvec4 level=u_groundLevels[u_groundDimensions.w-1u-reverse];uvec2 node=uvec2(cell.xz+ivec2(int(u_groundDimensions.x/2u)))/level.z;
        float upper=float(wordAt(u_groundBounds,level.x+node.x+node.y*level.y))-640.;
        if(p.y>=upper){vec2 xz=vec2(node)*float(level.z)-vec2(halfSide);lo=vec3(xz.x,upper,xz.y);hi=vec3(xz.x+float(level.z),top,xz.y+float(level.z));empty=true;break;}
      }
    }
    if(!empty){
      uint descriptor=overrideDescriptor(cell),overridden=overrideMaterial(cell,descriptor),base=groundDescriptor(cell),mat=overridden;if(mat==255u)mat=baselineMaterial(cell,base);
      if(mat!=0u)return Hit(int(mat),ro+rd*t,normal,t,1.,iteration+1,0);
      if(hierarchy){
        if((descriptor&3u)==1u){lo=floor(p/8.)*8.;hi=lo+vec3(8.);}
        else if(descriptor==0u){vec2 xz=floor(p.xz/4.)*4.;lo=vec3(xz.x,max(float(base&2047u)-640.,floor(p.y/8.)*8.),xz.y);hi=vec3(xz.x+4.,(floor(p.y/8.)+1.)*8.,xz.y+4.);}
      }
    }
    vec3 boundary=mix(lo,hi,greaterThanEqual(rd,vec3(0.))),crossings=(boundary-ro)/safeDir(rd);
    if(abs(rd.x)<1.e-9)crossings.x=FAR;if(abs(rd.y)<1.e-9)crossings.y=FAR;if(abs(rd.z)<1.e-9)crossings.z=FAR;
    int first=0;for(int axis=1;axis<3;axis++)if(crossingOrder(axis,first,boundary,ro,rd,crossings)<0)first=axis;float next=crossings[first];if(next>t)enteredMask=0;
    for(int axis=0;axis<3;axis++)if(crossingOrder(axis,first,boundary,ro,rd,crossings)==0){enteredMask|=1<<axis;enteredPlanes[axis]=boundary[axis];}
    vec3 n=vec3(0.);n[first]=-sign(rd[first]);t=max(next,t);normal=n;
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
