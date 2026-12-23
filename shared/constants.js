// Single source of truth for world dimensions and tuning values.
// Imported by both the server (Node) and the client (browser). Units: meters, seconds, kg.
//
// World axes:
//   X = across the table (left/right), Y = up, Z = along the table length.
//   Player A defends Z < 0, Player B defends Z > 0. The net sits at Z = 0.

export const TABLE = Object.freeze({
  LENGTH: 2.74,          // along Z
  WIDTH: 1.525,          // along X
  HEIGHT: 0.76,          // top surface height (Y)
  THICKNESS: 0.03,       // visual top thickness
  EDGE_LINE: 0.02,       // white edge lines are 2 cm
  CENTER_LINE: 0.003,    // center line is 3 mm
});

export const HALF_LENGTH = TABLE.LENGTH / 2; // 1.37
export const HALF_WIDTH = TABLE.WIDTH / 2;   // 0.7625

export const NET = Object.freeze({
  WIDTH: 1.83,           // along X (overhangs the table by 15.25 cm each side)
  HEIGHT: 0.1525,        // above the table surface
  THICKNESS: 0.006,      // collision thickness along Z
});

export const BALL = Object.freeze({
  RADIUS: 0.02,          // 40 mm diameter
  MASS: 0.0027,          // 2.7 g
});

export const PADDLE = Object.freeze({
  RADIUS: 0.077,         // blade is ~15 cm wide; modelled as a slightly squashed disc
  HEIGHT_SCALE: 1.05,    // blade is a little taller than wide
  EASY_SCALE: 2.5, // Easy mode: a bigger bat (blade and reach), so being in line with the ball is enough
  THICKNESS: 0.012,      // blade + rubbers
  HANDLE_LENGTH: 0.10,
  HANDLE_WIDTH: 0.026,
});

// The vertical plane in front of each baseline where the paddle lives.
// Distances are measured from the player's own baseline, outward (away from the net).
export const HIT_PLANE = Object.freeze({
  BACK: 0.45,            // paddle rests this far behind the baseline
  REACH: 0.25,           // extra forward reach during a swing
  MIN_X: -1.05,
  MAX_X: 1.05,
  MIN_Y: TABLE.HEIGHT - 0.3,     // the bat is behind the table, so it can reach under table height
  MAX_Y: TABLE.HEIGHT + 0.75,
  DEFAULT_Y: TABLE.HEIGHT + 0.22,
});

export const CAMERA = Object.freeze({
  FOV: 55,
  HEIGHT: 1.55,          // eye height
  BACK: 2.65,            // distance from the table center along Z (~1.3 m behind the baseline)
  LOOK_Y: 0.78,
  LOOK_Z: 0.6,           // look-at point is this far past the net, on the opponent's side
  FOLLOW: 0.35,          // fraction of own paddle X the camera follows
  FOLLOW_RATE: 5,        // exponential damping rate (1/s)
  SWITCH_TIME: 1.4,      // seconds for the end-switch transition
});

export const PHYSICS = Object.freeze({
  TICK_RATE: 60,
  GRAVITY: -9.81,
  // Aerodynamics. AERO_K = 0.5 * rho_air * area / mass = 0.5 * 1.2 * pi * 0.02^2 / 0.0027
  AERO_K: 0.279,
  DRAG_COEFF: 0.4,           // drag: a = -K * Cd * |v| * v   (terminal speed ~9 m/s, like a real ball)
  // Magnus lift: a = K * CL * |v|^2 along (spin x v), CL = S / (2S + 1), S = R*|spin| / |v|.
  // Saturates at high spin, so heavy backspin floats but never out-lifts gravity unrealistically.
  LIFT_SCALE: 1.0,
  SPIN_DECAY: 0.15,          // per second, exponential
  MAX_SUBSTEP: 0.012,        // max ball travel (m) per sub-step -> no tunnelling
  MAX_SUBSTEPS: 64,
  // Hollow sphere: I = ALPHA * m * R^2
  BALL_INERTIA: 2 / 3,
  TABLE_RESTITUTION: 0.8,
  TABLE_FRICTION: 0.25,
  NET_RESTITUTION: 0.12,
  NET_FRICTION: 0.4,
  NET_DAMPING: 0.55,         // fraction of velocity kept after touching the net
  FLOOR_RESTITUTION: 0.6,
  FLOOR_FRICTION: 0.3,
  MIN_EVENT_SPEED: 0.3,      // contacts slower than this (rolling, resting) don't emit events
});

// Paddle physics and swing tuning.
export const PADDLE_PHYS = Object.freeze({
  RESTITUTION: 0.78,         // rubber + blade, normal direction
  FRICTION: 1.0,            // grippy rubber -> spin transfer
  EDGE_RESTITUTION: 0.35,    // ball clipping the rim
  OFFCENTER_TILT: 0.22,      // how much an off-centre hit bends the effective normal
  OFFCENTER_LOSS: 0.25,      // restitution lost at the very rim of the blade
  MAX_SPEED: 7,              // m/s, cap on pointer-driven paddle movement (server validated)
  ANGLE_MIN: -0.9,           // closed face (rad)
  ANGLE_MAX: 1.0,            // open face (rad)
  ANGLE_RATE: 6,             // rad/s
  DEFAULT_ANGLE: 0.15,
  AIM_GAIN: 0.55,            // auto-yaw: face turns toward the opponent's half from wide positions
  HIT_COOLDOWN: 0.18,        // s, a paddle can't touch the ball twice in a row this fast
});

// Swing (click / Space / flick). Velocities are the paddle-face speed at the peak of the stroke.
export const SWING = Object.freeze({
  TIME: 0.3,                 // whole stroke, s (forward half + recovery)
  COOLDOWN: 0.12,            // s after a stroke ends before the next can start
  TYPES: {
    normal: { forward: 4.0, brush: 5.5, angle: -0.45 }, // drive: mild topspin
    top: { forward: 4.5, brush: 10, angle: -0.6 },      // Ctrl: closed face, strong upward brush
    slice: { forward: 2.0, brush: -2, angle: 0.4 },     // Shift: open face, downward brush
  },
});

// Return assist: after the physics bounce off the paddle, nudge the ball's vertical (and
// sideways) launch speed toward the nearest trajectory that lands on the opponent's half, but
// only by up to WINDOW. Small errors are forgiven; big ones (bad timing, wrong angle, late)
// still go into the net or long. STRENGTH 0 = pure physics.
export const HIT_ASSIST = Object.freeze({
  STRENGTH: 1,
  WINDOW_VY: 1.6,            // m/s of vertical correction at most
  WINDOW_VX: 0.8,            // m/s of sideways correction at most
  MARGIN: 0.25,              // aim this far inside the landing window (fraction of its width)
});

// Which half each side defends: sign of Z.
export const SIDE_SIGN = Object.freeze({ A: -1, B: 1 });

// Match settings.
export const MATCH = Object.freeze({
  POINTS_TO_WIN: 11,
  WIN_BY: 2,
  BEST_OF: 5,               // match length: first to ceil(BEST_OF / 2) games
  DECIDER_SWITCH_AT: 5,     // in the deciding game, switch ends when a player first reaches this
  COUNTDOWN: 3,             // s before the first serve of each game
  POINT_PAUSE: 2.2,         // s showing who scored and why
  GAME_PAUSE: 3.2,          // s between games (includes the end-switch camera move)
  RALLY_TIMEOUT: 12,        // s without a decision -> resolve the rally anyway
});

// Serve: the ball rests on the server's free hand behind the end line, is tossed straight up,
// and struck on the way down. The strike solves for a trajectory that bounces on the server's
// half then the receiver's (per the stroke profile), with errors from the face angle.
export const SERVE = Object.freeze({
  TOSS_SPEED: 2.7,          // m/s up (~37 cm rise; rules require at least 16 cm)
  HOLD_HEIGHT: 0.14,        // ball rests this far above table height
  HOLD_BACK: 0.15,          // and this far behind the end line
  STRIKE_MIN_Y: 0.02,       // can't strike once the ball has dropped below table height + this
  ANGLE_ERROR_GAIN: 1.6,    // m of length error per rad away from the default face angle
  NOISE: 0.04,              // m random placement error
  PROFILES: {
    // b1 = first bounce distance from the server's end line; b2 = second bounce distance from the net
    normal: { b1: 0.42, b2: 0.85, t1: 0.28, topspin: 120 },
    top: { b1: 0.25, b2: 1.15, t1: 0.22, topspin: 320 },     // Ctrl: fast and long
    slice: { b1: 0.62, b2: 0.4, t1: 0.34, topspin: -330 },   // Shift: short backspin
    easy: { b1: 0.5, b2: 0.75, t1: 0.42, topspin: 40 },       // Easy mode: slow, friendly serve
  },
});
