// Three.js scene: table, net, lines, environment, paddles, opponent figures, ball + depth cues.
// All geometry is built in code. No textures, models or images.
import * as THREE from 'three';
import {
  TABLE, HALF_LENGTH, HALF_WIDTH, NET, BALL, PADDLE, CAMERA, SIDE_SIGN,
} from '/shared/constants.js';

const SIDES = ['A', 'B'];
const TRAIL_LENGTH = 10;
const OWN_PADDLE_OPACITY = 0.55;

export class GameScene {
  constructor(canvas) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x0a0c11);
    this.scene.fog = new THREE.Fog(0x0a0c11, 9, 22);

    this.camera = new THREE.PerspectiveCamera(CAMERA.FOV, 1, 0.05, 60);

    this._disposables = [];
    this.ownSide = 'A';

    this._buildLights();
    this._buildEnvironment();
    this._buildTable();
    this._buildNet();
    this.paddles = SIDES.map((s) => this._buildPaddle(s));
    this.figures = SIDES.map((s) => this._buildFigure(s));
    this._buildBall();

    this.setOwnSide('A');
    this.resize();
  }

  // ---------- helpers ----------
  _track(obj) { this._disposables.push(obj); return obj; }
  _geo(g) { return this._track(g); }
  _mat(m) { return this._track(m); }

  // ---------- lights ----------
  _buildLights() {
    const hemi = new THREE.HemisphereLight(0xbfd4ff, 0x1a1712, 0.9);
    this.scene.add(hemi);

    const key = new THREE.DirectionalLight(0xffffff, 1.6);
    key.position.set(1.5, 6, 1.0);
    key.target.position.set(0, 0, 0);
    key.castShadow = true;
    key.shadow.mapSize.set(1024, 1024);
    const sc = key.shadow.camera;
    sc.left = -2.5; sc.right = 2.5; sc.top = 3; sc.bottom = -3; sc.near = 1; sc.far = 12;
    key.shadow.bias = -0.0005;
    key.shadow.radius = 4;
    this.scene.add(key, key.target);
  }

  // ---------- floor + backdrop ----------
  _buildEnvironment() {
    const floor = new THREE.Mesh(
      this._geo(new THREE.PlaneGeometry(40, 40)),
      this._mat(new THREE.MeshStandardMaterial({ color: 0x3a2a24, roughness: 0.9 })),
    );
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    this.scene.add(floor);

    // Court area: a slightly lighter rectangle under the table area.
    const court = new THREE.Mesh(
      this._geo(new THREE.PlaneGeometry(7, 12)),
      this._mat(new THREE.MeshStandardMaterial({ color: 0x5a2f26, roughness: 0.85 })),
    );
    court.rotation.x = -Math.PI / 2;
    court.position.y = 0.002;
    court.receiveShadow = true;
    this.scene.add(court);

    // Low surround barriers give strong depth/scale reference.
    const barrierGeo = this._geo(new THREE.BoxGeometry(1.4, 0.7, 0.04));
    const barrierMat = this._mat(new THREE.MeshStandardMaterial({ color: 0x14204a, roughness: 0.7 }));
    const addBarrier = (x, z, rotY) => {
      const b = new THREE.Mesh(barrierGeo, barrierMat);
      b.position.set(x, 0.35, z);
      b.rotation.y = rotY;
      this.scene.add(b);
    };
    for (let i = -2; i <= 2; i++) {
      addBarrier(i * 1.4, -6, 0);
      addBarrier(i * 1.4, 6, 0);
    }
    for (let i = -4; i <= 3; i++) {
      addBarrier(-3.5, i * 1.4 + 0.7, Math.PI / 2);
      addBarrier(3.5, i * 1.4 + 0.7, Math.PI / 2);
    }

    // Dark back walls far away (fog fades them).
    const wallMat = this._mat(new THREE.MeshStandardMaterial({ color: 0x161a24, roughness: 1 }));
    const wallGeo = this._geo(new THREE.PlaneGeometry(30, 8));
    [[0, -12, 0], [0, 12, Math.PI], [-12, 0, Math.PI / 2], [12, 0, -Math.PI / 2]].forEach(([x, z, r]) => {
      const w = new THREE.Mesh(wallGeo, wallMat);
      w.position.set(x, 4, z);
      w.rotation.y = r;
      this.scene.add(w);
    });
  }

  // ---------- table ----------
  _buildTable() {
    const g = new THREE.Group();
    const topMat = this._mat(new THREE.MeshStandardMaterial({ color: 0x1b4fa0, roughness: 0.55 }));
    const top = new THREE.Mesh(this._geo(new THREE.BoxGeometry(TABLE.WIDTH, TABLE.THICKNESS, TABLE.LENGTH)), topMat);
    top.position.y = TABLE.HEIGHT - TABLE.THICKNESS / 2;
    top.castShadow = true;
    top.receiveShadow = true;
    g.add(top);

    // White lines: flat planes just above the surface, polygon offset against z-fighting.
    const lineMat = this._mat(new THREE.MeshBasicMaterial({
      color: 0xffffff, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    }));
    const y = TABLE.HEIGHT + 0.0005;
    const addLine = (w, l, x, z) => {
      const m = new THREE.Mesh(this._geo(new THREE.PlaneGeometry(w, l)), lineMat);
      m.rotation.x = -Math.PI / 2;
      m.position.set(x, y, z);
      g.add(m);
    };
    const e = TABLE.EDGE_LINE;
    addLine(e, TABLE.LENGTH, -HALF_WIDTH + e / 2, 0);  // side lines
    addLine(e, TABLE.LENGTH, HALF_WIDTH - e / 2, 0);
    addLine(TABLE.WIDTH, e, 0, -HALF_LENGTH + e / 2); // end lines
    addLine(TABLE.WIDTH, e, 0, HALF_LENGTH - e / 2);
    addLine(TABLE.CENTER_LINE, TABLE.LENGTH, 0, 0);     // center line

    // Apron, legs and undercarriage.
    const frameMat = this._mat(new THREE.MeshStandardMaterial({ color: 0x23262c, roughness: 0.6, metalness: 0.3 }));
    const apronLong = this._geo(new THREE.BoxGeometry(0.02, 0.06, TABLE.LENGTH - 0.1));
    const apronShort = this._geo(new THREE.BoxGeometry(TABLE.WIDTH - 0.1, 0.06, 0.02));
    [-1, 1].forEach((s) => {
      const a = new THREE.Mesh(apronLong, frameMat);
      a.position.set(s * (HALF_WIDTH - 0.06), TABLE.HEIGHT - TABLE.THICKNESS - 0.03, 0);
      g.add(a);
      const b = new THREE.Mesh(apronShort, frameMat);
      b.position.set(0, TABLE.HEIGHT - TABLE.THICKNESS - 0.03, s * (HALF_LENGTH - 0.06));
      g.add(b);
    });
    const legGeo = this._geo(new THREE.BoxGeometry(0.05, TABLE.HEIGHT - TABLE.THICKNESS, 0.05));
    [[-1, -1], [-1, 1], [1, -1], [1, 1]].forEach(([sx, sz]) => {
      const leg = new THREE.Mesh(legGeo, frameMat);
      leg.position.set(sx * (HALF_WIDTH - 0.15), (TABLE.HEIGHT - TABLE.THICKNESS) / 2, sz * (HALF_LENGTH - 0.3));
      leg.castShadow = true;
      g.add(leg);
    });
    const bar = new THREE.Mesh(this._geo(new THREE.BoxGeometry(0.04, 0.04, TABLE.LENGTH - 0.6)), frameMat);
    bar.position.set(0, 0.25, 0);
    g.add(bar);

    this.scene.add(g);
  }

  // ---------- net ----------
  _buildNet() {
    const g = new THREE.Group();
    const netBottom = TABLE.HEIGHT;
    const h = NET.HEIGHT;

    // Translucent mesh panel.
    const panel = new THREE.Mesh(
      this._geo(new THREE.PlaneGeometry(NET.WIDTH, h - 0.012)),
      this._mat(new THREE.MeshBasicMaterial({
        color: 0x101418, transparent: true, opacity: 0.55, side: THREE.DoubleSide, depthWrite: false,
      })),
    );
    panel.position.set(0, netBottom + (h - 0.012) / 2, 0);
    g.add(panel);

    // Mesh grid lines (gives the net texture without a texture).
    const pts = [];
    const step = 0.03;
    const x0 = -NET.WIDTH / 2;
    for (let x = x0; x <= NET.WIDTH / 2 + 1e-6; x += step) {
      pts.push(x, netBottom, 0, x, netBottom + h - 0.012, 0);
    }
    for (let yy = netBottom; yy <= netBottom + h - 0.012; yy += step) {
      pts.push(x0, yy, 0, -x0, yy, 0);
    }
    const gridGeo = this._geo(new THREE.BufferGeometry());
    gridGeo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    const grid = new THREE.LineSegments(gridGeo, this._mat(new THREE.LineBasicMaterial({
      color: 0x5a6270, transparent: true, opacity: 0.6,
    })));
    g.add(grid);

    // White top tape.
    const tape = new THREE.Mesh(
      this._geo(new THREE.BoxGeometry(NET.WIDTH, 0.015, 0.008)),
      this._mat(new THREE.MeshStandardMaterial({ color: 0xf4f4f4, roughness: 0.6 })),
    );
    tape.position.set(0, netBottom + h - 0.0075, 0);
    tape.castShadow = true;
    g.add(tape);

    // Posts and clamps.
    const postMat = this._mat(new THREE.MeshStandardMaterial({ color: 0x1a1d22, metalness: 0.4, roughness: 0.5 }));
    const postGeo = this._geo(new THREE.BoxGeometry(0.02, h + 0.02, 0.025));
    const clampGeo = this._geo(new THREE.BoxGeometry(0.04, 0.03, 0.08));
    [-1, 1].forEach((s) => {
      const p = new THREE.Mesh(postGeo, postMat);
      p.position.set(s * (NET.WIDTH / 2 + 0.01), netBottom + (h + 0.02) / 2 - 0.02, 0);
      g.add(p);
      const c = new THREE.Mesh(clampGeo, postMat);
      c.position.set(s * (HALF_WIDTH + 0.02), netBottom - 0.015, 0);
      g.add(c);
    });

    this.scene.add(g);
  }

  // ---------- paddles ----------
  _buildPaddle(side) {
    const root = new THREE.Group();     // positioned at blade center (world)
    const yaw = new THREE.Group();      // faces toward the opponent
    const tilt = new THREE.Group();     // open/closed face angle
    root.add(yaw);
    yaw.add(tilt);
    if (side === 'B') yaw.rotation.y = Math.PI;

    // Cylinder groups: 0 = side, 1 = top cap, 2 = bottom cap. After rotateX(+90°) top faces +Z.
    const bladeGeo = this._geo(new THREE.CylinderGeometry(PADDLE.RADIUS, PADDLE.RADIUS, PADDLE.THICKNESS, 40));
    bladeGeo.rotateX(Math.PI / 2);
    bladeGeo.scale(1, PADDLE.HEIGHT_SCALE, 1);
    const wood = this._mat(new THREE.MeshStandardMaterial({ color: 0xc9a46b, roughness: 0.7 }));
    const red = this._mat(new THREE.MeshStandardMaterial({ color: 0xd3202a, roughness: 0.55 }));
    const black = this._mat(new THREE.MeshStandardMaterial({ color: 0x111111, roughness: 0.55 }));
    const blade = new THREE.Mesh(bladeGeo, [wood, red, black]);
    blade.castShadow = true;
    tilt.add(blade);

    const handleGeo = this._geo(new THREE.BoxGeometry(PADDLE.HANDLE_WIDTH, PADDLE.HANDLE_LENGTH, PADDLE.THICKNESS * 2.2));
    const handle = new THREE.Mesh(handleGeo, wood);
    handle.position.y = -(PADDLE.RADIUS * PADDLE.HEIGHT_SCALE + PADDLE.HANDLE_LENGTH / 2 - 0.01);
    handle.castShadow = true;
    tilt.add(handle);

    // Grip point (where the hand holds), used to attach the opponent's arm.
    const grip = new THREE.Object3D();
    grip.position.y = handle.position.y - PADDLE.HANDLE_LENGTH * 0.2;
    tilt.add(grip);

    root.position.set(0, TABLE.HEIGHT + 0.22, SIDE_SIGN[side] * (HALF_LENGTH + 0.3));
    this.scene.add(root);
    return { side, root, yaw, tilt, grip, mats: [wood, red, black] };
  }

  // ---------- stylized opponent figure ----------
  _buildFigure(side) {
    const sign = SIDE_SIGN[side];
    const g = new THREE.Group();
    const shirt = this._mat(new THREE.MeshStandardMaterial({ color: side === 'A' ? 0x2f8f5b : 0xd9822b, roughness: 0.8 }));
    const skin = this._mat(new THREE.MeshStandardMaterial({ color: 0xe0b28c, roughness: 0.8 }));
    const shorts = this._mat(new THREE.MeshStandardMaterial({ color: 0x1c1f26, roughness: 0.8 }));

    const torso = new THREE.Mesh(this._geo(new THREE.CapsuleGeometry(0.17, 0.42, 6, 14)), shirt);
    torso.position.y = 1.18;
    torso.castShadow = true;
    g.add(torso);

    const head = new THREE.Mesh(this._geo(new THREE.SphereGeometry(0.11, 20, 14)), skin);
    head.position.y = 1.66;
    head.castShadow = true;
    g.add(head);

    const legGeo = this._geo(new THREE.CapsuleGeometry(0.07, 0.68, 4, 10));
    [-1, 1].forEach((s) => {
      const leg = new THREE.Mesh(legGeo, shorts);
      leg.position.set(s * 0.1, 0.45, 0);
      leg.castShadow = true;
      g.add(leg);
    });

    // Non-playing arm hangs at the side.
    const armGeo = this._geo(new THREE.CapsuleGeometry(0.045, 1, 4, 10)); // unit length, scaled per frame
    // "Right" for a figure facing the net: facing +Z (A) -> right is -X; facing -Z (B) -> right is +X.
    const right = side === 'A' ? -1 : 1;
    const idle = new THREE.Mesh(armGeo, skin);
    idle.scale.y = 0.45;
    idle.position.set(-right * 0.23, 1.15, 0);
    idle.rotation.z = right * 0.15;
    g.add(idle);

    const arm = new THREE.Mesh(armGeo, skin);
    arm.castShadow = true;
    this.scene.add(arm); // world-space, stretched between shoulder and grip

    g.position.set(0, 0, sign * (HALF_LENGTH + 1.0));
    this.scene.add(g);
    return { side, group: g, arm, right, shoulderLocal: new THREE.Vector3(right * 0.2, 1.42, 0) };
  }

  // ---------- ball + depth cues ----------
  _buildBall() {
    const ballMat = this._mat(new THREE.MeshStandardMaterial({
      color: 0xffffff, emissive: 0xffffff, emissiveIntensity: 0.55, roughness: 0.4,
    }));
    this.ball = new THREE.Mesh(this._geo(new THREE.SphereGeometry(BALL.RADIUS, 24, 16)), ballMat);
    this.scene.add(this.ball);

    // Soft blob shadow: radial falloff shader, no texture.
    this.shadowMat = this._mat(new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4,
      uniforms: { uOpacity: { value: 0.6 } },
      vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
      fragmentShader: 'varying vec2 vUv; uniform float uOpacity; void main(){ float d = length(vUv - 0.5) * 2.0; float a = smoothstep(1.0, 0.15, d) * uOpacity; gl_FragColor = vec4(0.0, 0.0, 0.02, a); }',
    }));
    this.ballShadow = new THREE.Mesh(this._geo(new THREE.PlaneGeometry(1, 1)), this.shadowMat);
    this.ballShadow.rotation.x = -Math.PI / 2;
    this.scene.add(this.ballShadow);

    // Fading trail.
    const trailGeo = this._geo(new THREE.SphereGeometry(BALL.RADIUS, 10, 8));
    this.trail = [];
    for (let i = 0; i < TRAIL_LENGTH; i++) {
      const m = this._mat(new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, depthWrite: false }));
      const t = new THREE.Mesh(trailGeo, m);
      const f = 1 - (i + 1) / (TRAIL_LENGTH + 1);
      m.opacity = 0.35 * f;
      t.scale.setScalar(0.45 + 0.5 * f);
      t.visible = false;
      this.scene.add(t);
      this.trail.push(t);
    }
    this.trailHistory = [];

    // Predicted bounce marker (assist).
    this.bounceMarker = new THREE.Mesh(
      this._geo(new THREE.RingGeometry(0.03, 0.045, 32)),
      this._mat(new THREE.MeshBasicMaterial({
        color: 0x7ef0ff, transparent: true, opacity: 0.45, depthWrite: false,
        polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3,
      })),
    );
    this.bounceMarker.rotation.x = -Math.PI / 2;
    this.bounceMarker.visible = false;
    this.scene.add(this.bounceMarker);
  }

  // ---------- public API ----------
  setOwnSide(side) {
    this.ownSide = side;
    // Your own paddle is close to the camera; make it see-through so it never hides the ball.
    this.paddles.forEach((pad) => {
      const own = pad.side === side;
      pad.mats.forEach((m) => {
        m.transparent = own;
        m.opacity = own ? OWN_PADDLE_OPACITY : 1;
        m.depthWrite = !own;
        m.needsUpdate = true;
      });
    });
    // Hide your own body (it would block the camera); show the opponent.
    this.figures.forEach((f) => {
      const visible = f.side !== side;
      f.group.visible = visible;
      f.arm.visible = visible;
    });
  }

  /** Spectator: show both figures. */
  showAllFigures() {
    this.figures.forEach((f) => { f.group.visible = true; f.arm.visible = true; });
  }

  /** angle: open(+)/closed(-) face tilt; yaw: face turned toward +X (world) by this many rad. */
  setPaddle(side, p, angle = 0, yaw = 0, scale = 1) {
    const pad = this.paddles[side === 'A' ? 0 : 1];
    pad.tilt.scale.setScalar(scale);
    pad.root.position.set(p.x, p.y, p.z);
    pad.yaw.rotation.y = side === 'A' ? yaw : Math.PI - yaw;
    pad.tilt.rotation.x = -angle;
  }

  setBall(p, visible = true) {
    this.ball.visible = visible;
    this.ballShadow.visible = visible;
    if (!visible) { this.clearTrail(); return; }
    this.ball.position.set(p.x, p.y, p.z);

    // Slight scale-up near the camera for readability.
    const d = this.camera.position.distanceTo(this.ball.position);
    this.ball.scale.setScalar(1 + 0.6 * Math.max(0, 1 - d / 1.6));

    // Blob shadow on the table (if over it) or the floor.
    const overTable = Math.abs(p.x) <= HALF_WIDTH && Math.abs(p.z) <= HALF_LENGTH;
    const surfaceY = overTable ? TABLE.HEIGHT : 0;
    const h = Math.max(0, p.y - BALL.RADIUS - surfaceY);
    this.ballShadow.position.set(p.x, surfaceY + 0.001, p.z);
    const s = BALL.RADIUS * 2 * (1.1 + h * 1.6);
    this.ballShadow.scale.set(s, s, 1);
    this.shadowMat.uniforms.uOpacity.value = 0.7 * Math.max(0.08, 1 - h / 1.0) * (overTable ? 1 : 0.6);

    // Trail history.
    this.trailHistory.unshift(this.ball.position.clone());
    if (this.trailHistory.length > TRAIL_LENGTH + 1) this.trailHistory.pop();
    for (let i = 0; i < TRAIL_LENGTH; i++) {
      const src = this.trailHistory[i + 1];
      const t = this.trail[i];
      if (src) { t.visible = true; t.position.copy(src); } else { t.visible = false; }
    }
  }

  clearTrail() {
    this.trailHistory.length = 0;
    this.trail.forEach((t) => { t.visible = false; });
  }

  /** p: {x, z} on the table surface, or null to hide. */
  setBounceMarker(p) {
    if (!p) { this.bounceMarker.visible = false; return; }
    this.bounceMarker.visible = true;
    this.bounceMarker.position.set(p.x, TABLE.HEIGHT + 0.0012, p.z);
  }

  /** Update opponent figures so their body tracks their paddle and the arm reaches it. */
  updateFigures(dt) {
    const tmpS = new THREE.Vector3();
    const tmpG = new THREE.Vector3();
    const up = new THREE.Vector3(0, 1, 0);
    this.figures.forEach((f, i) => {
      if (!f.group.visible) return;
      const pad = this.paddles[i];
      // Body shifts toward the paddle (lagged), keeping the paddle on the playing-arm side.
      const targetX = pad.root.position.x - f.right * 0.35;
      const k = 1 - Math.exp(-6 * dt);
      f.group.position.x += (targetX - f.group.position.x) * k;
      f.group.updateMatrixWorld();
      tmpS.copy(f.shoulderLocal).applyMatrix4(f.group.matrixWorld);
      pad.grip.getWorldPosition(tmpG);
      const dir = tmpG.clone().sub(tmpS);
      const len = dir.length();
      f.arm.position.copy(tmpS).addScaledVector(dir, 0.5);
      f.arm.scale.set(1, Math.max(0.2, len - 0.09) / 1, 1);
      f.arm.quaternion.setFromUnitVectors(up, dir.normalize());
    });
  }

  resize() {
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    // Keep the table readable on portrait phones by widening the vertical FOV.
    this.camera.fov = w / h < 1 ? Math.min(80, CAMERA.FOV * (1 / (w / h)) ** 0.5) : CAMERA.FOV;
    this.camera.updateProjectionMatrix();
  }

  render() {
    this.renderer.render(this.scene, this.camera);
  }

  dispose() {
    this._disposables.forEach((d) => d.dispose && d.dispose());
    this._disposables.length = 0;
    this.renderer.dispose();
  }
}
