@group(0) @binding(0) var source: texture_2d<f32>;
struct Vertex { @builtin(position) position: vec4<f32> };
@vertex fn vertex(@builtin(vertex_index) index:u32)->Vertex {
  let p=array<vec2<f32>,3>(vec2<f32>(-1.0,-1.0),vec2<f32>(3.0,-1.0),vec2<f32>(-1.0,3.0));
  var out:Vertex;out.position=vec4<f32>(p[index],0.0,1.0);return out;
}
@fragment fn fragment(in:Vertex)->@location(0) vec4<f32>{return textureLoad(source,vec2<i32>(in.position.xy),0);}
