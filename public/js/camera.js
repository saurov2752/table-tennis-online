// Per-player camera placement and screen -> world input mapping.
// The world is never mirrored: Player A's camera sits behind Z < 0, Player B's behind Z > 0.
// Because input is mapped through each client's own camera, B's "screen left" automatically
// becomes +X in world space while A's becomes -X.
import * as THREE from 'three';
import { CAMERA, HIT_PLANE, HALF_LENGTH, SIDE_SIGN } from '/shared/constants.js';

function basePose(side, heightOffset = 0) {
  const s = SIDE_SIGN[side];
  return {
    pos: new THREE.Vector3(0, CAMERA.HEIGHT + heightOffset, s * CAMERA.BACK),
    look: new THREE.Vector3(0, CAMERA.LOOK_Y, -s * CAMERA.LOOK_Z),
  };
}

const smooth = (t) => t * t * (3 - 2 * t);

export class PlayerCamera {
  constructor(camera) {
    this.camera = camera;
    this.side = 'A';
    this.controlSide = null;  // hot-seat: the paddle being moved, when it isn't the one at this camera's end
    this.heightOffset = 0;   // settings: camera height
    this.followX = 0;
    this.transition = null;  // { from:{pos,look}, t }
    this._ray = new THREE.Raycaster();
    this._plane = new THREE.Plane();
    this._hit = new THREE.Vector3();
    this.apply();
  }

  /** Switch ends. animate=true gives a short fly-over (used for end switches). */
  setSide(side, animate = false) {
    if (side === this.side && !this.transition) return;
    if (animate) {
      this.transition = {
        from: { pos: this.camera.position.clone(), look: this._currentLook.clone() },
        t: 0,
      };
    } else {
      this.transition = null;
    }
    this.side = side;
    this.followX = 0;
    if (!animate) this.apply();
  }

  get isTransitioning() { return !!this.transition; }

  /** Z of the paddle hit plane for this camera's side. */
  hitPlaneZ(reach = 0) {
    return SIDE_SIGN[this.controlSide || this.side] * (HALF_LENGTH + HIT_PLANE.BACK - reach);
  }

  update(dt, paddleX = 0) {
    const k = 1 - Math.exp(-CAMERA.FOLLOW_RATE * dt);
    this.followX += (paddleX * CAMERA.FOLLOW - this.followX) * k;

    if (this.transition) {
      this.transition.t += dt / CAMERA.SWITCH_TIME;
      const t = Math.min(1, this.transition.t);
      const e = smooth(t);
      const to = basePose(this.side, this.heightOffset);
      const pos = this.transition.from.pos.clone().lerp(to.pos, e);
      pos.y += Math.sin(Math.PI * e) * 1.4;           // rise over the table
      pos.x += Math.sin(Math.PI * e) * 1.8;           // swing out to the side so we don't clip the net
      const look = this.transition.from.look.clone().lerp(to.look, e);
      this.camera.position.copy(pos);
      this.camera.lookAt(look);
      this._currentLook = look;
      if (t >= 1) this.transition = null;
      return;
    }
    this.apply();
  }

  apply() {
    const pose = basePose(this.side, this.heightOffset);
    pose.pos.x += this.followX;
    pose.look.x += this.followX * 0.4;
    this.camera.position.copy(pose.pos);
    this.camera.lookAt(pose.look);
    this._currentLook = pose.look;
  }

  /**
   * Map normalized device coords (-1..1) onto the vertical hit plane in front of this
   * player's baseline. Returns world {x, y} clamped to the legal box, or null.
   */
  screenToHitPlane(ndcX, ndcY) {
    this._plane.set(new THREE.Vector3(0, 0, 1), -this.hitPlaneZ());
    this._ray.setFromCamera({ x: ndcX, y: ndcY }, this.camera);
    if (!this._ray.ray.intersectPlane(this._plane, this._hit)) return null;
    return {
      x: THREE.MathUtils.clamp(this._hit.x, HIT_PLANE.MIN_X, HIT_PLANE.MAX_X),
      y: THREE.MathUtils.clamp(this._hit.y, HIT_PLANE.MIN_Y, HIT_PLANE.MAX_Y),
    };
  }

  /**
   * Convert a screen-space drag delta (pixels, +x right, +y down) into a world-space delta on
   * the hit plane. A looks toward +Z, so its screen-right is world -X; B looks toward -Z, so its
   * screen-right is world +X. This flip lives here, never on the server.
   */
  screenDeltaToWorld(dxPx, dyPx, sensitivity = 1) {
    const metersPerPx = 0.0022 * sensitivity;
    return { dx: SIDE_SIGN[this.side] * dxPx * metersPerPx, dy: -dyPx * metersPerPx };
  }
}
