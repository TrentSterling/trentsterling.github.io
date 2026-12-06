// Explicit functional test mode. Rasterizes the actual Rust quad buffer; it does not validate GPU shaders.
export function createSoftware(canvas, mesh, count) {
  const context = canvas.getContext('2d', { alpha: false });
  const surface = document.createElement('canvas'), pixels = surface.getContext('2d', { alpha: false });
  if (!context || !pixels) throw new Error('Canvas2D pixel presentation is unavailable for CPU test mode.');
  const shade = [.72, .86, .50, 1.08, .97, .64], lastCamera = new Float32Array(20);
  const stats = { width: 0, height: 0, bufferBytes: 0, rasterMs: 0, rasterFrames: 0, cachedFrames: 0 };
  let width = 0, height = 0, image, color, depth, dirty = true, disposed = false;
  let revealX=0,revealY=0,revealInvX=0,revealInvY=0,revealDepth=0;
  function triangle(ax, ay, az, bx, by, bz, cx, cy, cz, rgba, worldZA, worldZB, worldZC, reveal) {
    const area = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
    if (Math.abs(area) < 1e-9) return;
    const minX = Math.max(0, Math.ceil(Math.min(ax, bx, cx) - .5)), maxX = Math.min(width - 1, Math.floor(Math.max(ax, bx, cx) - .5));
    const minY = Math.max(0, Math.ceil(Math.min(ay, by, cy) - .5)), maxY = Math.min(height - 1, Math.floor(Math.max(ay, by, cy) - .5));
    const inverse = 1 / area, da = (by - cy) * inverse, db = (cy - ay) * inverse;
    for (let y = minY; y <= maxY; y++) {
      let a = ((by - cy) * (minX + .5 - cx) + (cx - bx) * (y + .5 - cy)) * inverse;
      let b = ((cy - ay) * (minX + .5 - cx) + (ax - cx) * (y + .5 - cy)) * inverse;
      for (let x = minX, i = y * width + minX; x <= maxX; x++, i++, a += da, b += db) {
        const c = 1 - a - b;
        if (a < -1e-10 || b < -1e-10 || c < -1e-10) continue;
        const z = Math.fround(a * az + b * bz + c * cz);
        if (z >= 0 && z <= 1 && z < depth[i]) {
          if (reveal && z < revealDepth && a*worldZA+b*worldZB+c*worldZC <= 1.25001) {
            const dx=(x+.5-revealX)*revealInvX,dy=(y+.5-revealY)*revealInvY;
            if (dx*dx+dy*dy < 1 && ((x|y)&1)) continue;
          }
          depth[i] = z; color[i] = rgba;
        }
      }
    }
  }
  return {
    maxDimension: 32768,
    adapter: { vendor: 'CPU', architecture: 'JavaScript', description: 'Barycentric rasterizer · Canvas2D pixel presentation', device: '', isFallbackAdapter: true },
    stats,
    setMesh(next,n) {mesh=next;count=n;dirty=true;},
    invalidate() { dirty = true; },
    resize(displayWidth, displayHeight) {
      const scale = Math.min(1, 720 / displayWidth, 480 / displayHeight);
      width = Math.max(1, Math.floor(displayWidth * scale)); height = Math.max(1, Math.floor(displayHeight * scale));
      surface.width = width; surface.height = height;
      image = pixels.createImageData(width, height); color = new Uint32Array(image.data.buffer); depth = new Float32Array(width * height);
      Object.assign(stats, { width, height, bufferBytes: width * height * 8 });
      dirty = true;
    },
    draw(cam) {
      if (disposed) return;
      if (!dirty && cam.every((value, i) => value === lastCamera[i])) { stats.cachedFrames++; return; }
      const began = performance.now();
      color.fill(0xff231d0b); depth.fill(1);
      const halfW = width * .5, halfH = height * .5, mask = cam[15] | 0;
      const acx=cam[16]+.4375-cam[12],acy=cam[17]+.84375-cam[13],acz=cam[18]+.3125-cam[14];
      revealX=(acx*cam[0]+acy*cam[1]+acz*cam[2])*cam[3]*halfW+halfW;
      revealY=halfH-(acx*cam[4]+acy*cam[5]+acz*cam[6])*cam[7]*halfH;
      revealInvX=1/(.75*cam[3]*halfW);revealInvY=1/(1.15*cam[7]*halfH);
      revealDepth=.4+(acx*cam[8]+acy*cam[9]+acz*cam[10])/128;
      for (let face = 0; face < count; face++) {
        const i = face * 4, packed = mesh[i], extent = mesh[i + 1], material = mesh[i + 2], info = mesh[i + 3];
        if (!(mask & (1 << ((info >> 3) & 3)))) continue;
        const dir = info & 7, w = (extent & 65535) * .0625, h = (extent >>> 16) * .0625;
        const actor = (info & 32) !== 0;
        const x = (packed & 1023) * .0625 - cam[12] + (actor ? cam[16] : 0);
        const y = ((packed >>> 10) & 1023) * .0625 - cam[13] + (actor ? cam[17] : 0);
        const z = ((packed >>> 20) & 1023) * .0625 - cam[14] + (actor ? cam[18] : 0);
        const sx = (x * cam[0] + y * cam[1] + z * cam[2]) * cam[3] * halfW + halfW;
        const sy = halfH - (x * cam[4] + y * cam[5] + z * cam[6]) * cam[7] * halfH;
        const sz = .4 + (x * cam[8] + y * cam[9] + z * cam[10]) / 128;
        const u = dir < 2 ? 1 : 0, v = dir < 4 ? 2 : 1;
        const ux = w * cam[u] * cam[3] * halfW, uy = -w * cam[4 + u] * cam[7] * halfH, uz = w * cam[8 + u] / 128;
        const vx = h * cam[v] * cam[3] * halfW, vy = -h * cam[4 + v] * cam[7] * halfH, vz = h * cam[8 + v] / 128;
        const r = Math.min(255, Math.round((material & 255) * shade[dir])), g = Math.min(255, Math.round(((material >>> 8) & 255) * shade[dir])), b = Math.min(255, Math.round(((material >>> 16) & 255) * shade[dir]));
        const rgba = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
        const worldZ=z+cam[14],uZ=u===2?w:0,vZ=v===2?h:0;
        const reveal=cam[19]>.5&&!actor&&worldZ<=1.25001;
        triangle(sx, sy, sz, sx + ux, sy + uy, sz + uz, sx + vx, sy + vy, sz + vz, rgba,worldZ,worldZ+uZ,worldZ+vZ,reveal);
        triangle(sx + vx, sy + vy, sz + vz, sx + ux, sy + uy, sz + uz, sx + ux + vx, sy + uy + vy, sz + uz + vz, rgba,worldZ+vZ,worldZ+uZ,worldZ+uZ+vZ,reveal);
      }
      pixels.putImageData(image, 0, 0);
      context.imageSmoothingEnabled = false; context.drawImage(surface, 0, 0, canvas.width, canvas.height);
      lastCamera.set(cam); dirty = false;
      stats.rasterMs = performance.now() - began; stats.rasterFrames++;
    },
    dispose() { disposed = true; image = color = depth = null; surface.width = surface.height = 0; }
  };
}
