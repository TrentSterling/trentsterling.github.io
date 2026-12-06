// Optional compatibility backend. Geometry and camera data still come from the Rust/WebGPU foundation.
const vertexSource = `#version 300 es
precision highp float;
precision highp int;
layout(location=0) in uvec4 data;
layout(location=1) in uint corner;
uniform vec4 cam[8];
out vec3 color;
flat out uint slab;
out vec3 worldPosition;
flat out uint actor;
const vec2 corners[6] = vec2[6](vec2(0,0),vec2(1,0),vec2(0,1),vec2(0,1),vec2(1,0),vec2(1,1));
const float shade[6] = float[6](0.72,0.86,0.50,1.08,0.97,0.64);
void main() {
  vec3 origin = vec3(float(data.x & 1023u),float((data.x >> 10u) & 1023u),float((data.x >> 20u) & 1023u));
  vec2 ext = corners[corner] * vec2(float(data.y & 65535u),float(data.y >> 16u));
  uint dir = data.w & 7u;
  vec3 offset = vec3(ext.x,ext.y,0);
  if (dir < 2u) offset = vec3(0,ext.x,ext.y);
  else if (dir < 4u) offset = vec3(ext.x,0,ext.y);
  vec3 world = (origin + offset) * 0.0625;
  if ((data.w & 32u) != 0u) { vec4 p=vec4(world,1); world=vec3(dot(cam[5],p),dot(cam[6],p),dot(cam[7],p))+cam[4].xyz; }
  vec3 relative = world - cam[3].xyz;
  float depth = 0.4 + dot(relative,cam[2].xyz)/128.0;
  gl_Position = vec4(dot(relative,cam[0].xyz)*cam[0].w,dot(relative,cam[1].xyz)*cam[1].w,depth*2.0-1.0,1.0);
  vec3 rgb = vec3(float(data.z & 255u),float((data.z >> 8u) & 255u),float((data.z >> 16u) & 255u))/255.0;
  uint aoCorner = uint(corners[corner].x) + 2u * uint(corners[corner].y);
  float occlusion = float((data.w >> (8u + 2u * aoCorner)) & 3u);
  color = rgb * shade[dir] * (1.0 - 0.15 * occlusion);
  slab = (data.w >> 3u) & 3u;
  worldPosition = world; actor = data.w & 32u;
}`;
const fragmentSource = `#version 300 es
precision highp float;
precision highp int;
uniform vec4 cam[8];
in vec3 color;
flat in uint slab;
in vec3 worldPosition;
flat in uint actor;
out vec4 pixel;
void main() {
  if ((uint(cam[3].w) & (1u << slab)) == 0u) discard;
  vec3 delta = worldPosition - (cam[4].xyz + vec3(0.4375,0.84375,0.3125));
  vec2 ellipse = vec2(dot(delta,cam[0].xyz)/0.75,dot(delta,cam[1].xyz)/1.15);
  if (cam[4].w > 0.5 && actor == 0u && worldPosition.z <= 1.25001 &&
      dot(delta,cam[2].xyz) < 0.0 && dot(ellipse,ellipse) < 1.0) {
    // Convert GL's bottom-left fragment coordinate to the shared top-left grid.
    uvec2 position = uvec2(gl_FragCoord.x,cam[2].w-gl_FragCoord.y);
    if (((position.x | position.y) & 1u) != 0u) discard;
  }
  pixel = vec4(color,1);
}`;

export function createWebGL2(canvas, mesh, count, onError) {
  let creationError = '';
  const onCreationError = event => { creationError = event.statusMessage || 'context creation failed'; };
  canvas.addEventListener('webglcontextcreationerror', onCreationError);
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: true, stencil: false, failIfMajorPerformanceCaveat: false });
  canvas.removeEventListener('webglcontextcreationerror', onCreationError);
  if (!gl) throw new Error(`WebGL2 context is unavailable. ${creationError || 'The browser returned no graphics context.'}`);
  let program, buffer, topology, vao, disposed = false;
  const shaders = [];
  const lost = event => { event.preventDefault(); onError(new Error('WebGL2 context lost. Reload this page to recreate the renderer.')); };
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    canvas.removeEventListener('webglcontextlost', lost);
    for (const shader of shaders) gl.deleteShader(shader);
    gl.deleteBuffer(buffer); gl.deleteBuffer(topology); gl.deleteVertexArray(vao); gl.deleteProgram(program);
  };
  try {
    program = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, vertexSource], [gl.FRAGMENT_SHADER, fragmentSource]]) {
      const shader = gl.createShader(type); shaders.push(shader);
      gl.shaderSource(shader, source); gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(`WebGL2 shader: ${gl.getShaderInfoLog(shader)}`);
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(`WebGL2 program: ${gl.getProgramInfoLog(program)}`);
    for (const shader of shaders) { gl.detachShader(program, shader); gl.deleteShader(shader); }
    shaders.length = 0;
    gl.useProgram(program);
    vao = gl.createVertexArray(); gl.bindVertexArray(vao);
    buffer = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buffer); gl.bufferData(gl.ARRAY_BUFFER, mesh, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribIPointer(0, 4, gl.UNSIGNED_INT, 16, 0); gl.vertexAttribDivisor(0, 1);
    // WebGL2 requires an active divisor-zero attribute; six corner indices satisfy it.
    topology = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, topology); gl.bufferData(gl.ARRAY_BUFFER, new Uint8Array([0,1,2,3,4,5]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(1); gl.vertexAttribIPointer(1, 1, gl.UNSIGNED_BYTE, 1, 0); gl.vertexAttribDivisor(1, 0);
    gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); gl.depthMask(true); gl.disable(gl.CULL_FACE); gl.disable(gl.BLEND); gl.disable(gl.DITHER);
    gl.clearColor(.042, .115, .137, 1); gl.clearDepth(1);
    const uniform = gl.getUniformLocation(program, 'cam[0]');
    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    const vendor = gl.getParameter(debug ? debug.UNMASKED_VENDOR_WEBGL : gl.VENDOR);
    const description = gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER);
    const software = /swiftshader|llvmpipe|lavapipe|softpipe|software/i.test(`${vendor} ${description}`);
    const adapter = { vendor, description, architecture: '', device: '', isFallbackAdapter: software ? true : null };
    canvas.addEventListener('webglcontextlost', lost);
    let checked = false;
    return {
      maxDimension: Math.min(gl.getParameter(gl.MAX_RENDERBUFFER_SIZE), gl.getParameter(gl.MAX_VIEWPORT_DIMS)[0], gl.getParameter(gl.MAX_VIEWPORT_DIMS)[1]),
      adapter,
      setMesh(next,n) {mesh=next;count=n;gl.bindBuffer(gl.ARRAY_BUFFER,buffer);gl.bufferData(gl.ARRAY_BUFFER,mesh,gl.DYNAMIC_DRAW);},
      resize(width, height) { gl.viewport(0, 0, width, height); },
      draw(camera) {
        gl.uniform4fv(uniform, camera); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, count);
        if (!checked) { checked = true; const error = gl.getError(); if (error !== gl.NO_ERROR) onError(new Error(`WebGL2 draw failed (${error}).`)); }
      },
      dispose
    };
  } catch (error) { dispose(); throw error; }
}
