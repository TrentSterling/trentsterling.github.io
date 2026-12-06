// Presentation only. One affine transform preserves greedy-quad seams and T-junctions.
// Local actor bounds are [0,0,0]..[14,27,10]/16; pivot is the feet centre.
export const IDENTITY_POSE = [1,0,0,0, 0,1,0,0, 0,0,1,0];
export function actorPose({ ticks, vx, grounded, facing = 1, lastAcceptedThrowTick = -Infinity, enabled = true }) {
  const age = ticks - lastAcceptedThrowTick;
  const throwing = age >= 0 && age < 18 ? Math.sin(Math.PI * (age + 1) / 19) : 0;
  const speed = Math.min(1, Math.abs(vx) / 4.5);
  const moving = speed > .015;
  if (!enabled || (!moving && grounded && !throwing)) return { rows: IDENTITY_POSE.slice(), mode: 'idle' };
  const direction = vx > .05 ? 1 : vx < -.05 ? -1 : facing;
  const stride = Math.sin(ticks * Math.PI / 15);
  const yaw = direction * .38 * speed, c = Math.cos(yaw), s = Math.sin(yaw);
  const lean = direction * .075 * speed + facing * .11 * throwing;
  const stretch = grounded ? 1 - .025 * speed * Math.abs(stride) - .035 * throwing : 1.035;
  const bob = grounded ? .025 * speed * Math.abs(stride) : 0;
  const px = .4375, pz = .3125;
  return { rows: [c,lean,s,px-c*px-s*pz, 0,stretch,0,bob, -s,0,c,pz+s*px-c*pz], mode: throwing ? 'throw' : grounded ? 'move' : 'jump' };
}
export function transformActorPoint(point, rows) {
  return [0,4,8].map(i => rows[i]*point[0]+rows[i+1]*point[1]+rows[i+2]*point[2]+rows[i+3]);
}
