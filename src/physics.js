// Pure JS custom swept-collision + Magnus-spin physics engine for 3D Tennis.
// Coordinate system (ITTF -> ITF Tennis meters):
//   X: width (-4.115 .. +4.115 singles, -5.485 .. +5.485 doubles)
//   Y: height (0 = court surface, 0.914 = net top)
//   Z: length (-11.885 .. +11.885), net at Z = 0. Player 1 on +Z, Player 2 on -Z.

export const COURT_SCALE = 1.25;

export const COURT = Object.freeze({
  length: 23.77 * COURT_SCALE,
  width: 8.23 * COURT_SCALE,
  doublesWidth: 10.97 * COURT_SCALE,
  halfLength: 11.885 * COURT_SCALE,
  halfWidth: 4.115 * COURT_SCALE,
  doublesHalfWidth: 5.485 * COURT_SCALE,
  serviceLineZ: 6.4 * COURT_SCALE,
  height: 0.0,
});

export const NET = Object.freeze({
  halfWidth: 5.55 * COURT_SCALE,
  height: 0.914,
  topY: 0.914,
  halfThick: 0.03,
});

export const BASE_BALL_RADIUS = 0.070; // default optic-yellow tennis ball radius (7.0 cm)

export const BALL = {
  radius: BASE_BALL_RADIUS,
  mass: 0.058,
  inertia: (2 / 3) * 0.058 * BASE_BALL_RADIUS * BASE_BALL_RADIUS,
};

export function setBallRadius(val) {
  const v = Number(val);
  if (Number.isFinite(v)) {
    const r = Math.max(0.032, Math.min(0.130, v));
    BALL.radius = r;
    BALL.inertia = (2 / 3) * BALL.mass * r * r;
  }
}

export const PADDLE = {
  rx: 0.28,
  ry: 0.36,
  halfThick: 0.016,
  restitution: 0.72,
  rubberFriction: 0.85,
  minPopSpeed: 3.6,
  maxBallSpeed: 30.0,
  forceMultiplier: 1.0,
  serveForceMultiplier: 1.5,
  ltMinClearance: 0.20, // meters above NET.topY at LT = 1 (fast net-skimming drive)
  ltMaxClearance: 2.50, // meters above NET.topY at LT = 0 (high arc)
};

export function setLtClearanceRange(minVal, maxVal) {
  const rawLo = Number(minVal);
  const rawHi = Number(maxVal);
  const lo = Number.isFinite(rawLo) ? Math.max(0.04, Math.min(8.0, rawLo)) : PADDLE.ltMinClearance;
  const hi = Number.isFinite(rawHi) ? Math.max(lo + 0.04, Math.min(8.5, rawHi)) : Math.max(lo + 0.04, PADDLE.ltMaxClearance);
  PADDLE.ltMinClearance = lo;
  PADDLE.ltMaxClearance = hi;
}

export function setPaddleRestitution(val) {
  const v = Number(val);
  if (Number.isFinite(v)) {
    PADDLE.restitution = Math.max(0.25, Math.min(1.15, v));
  }
}

export function setMaxBallSpeed(val) {
  const v = Number(val);
  if (Number.isFinite(v)) {
    PADDLE.maxBallSpeed = Math.max(0, Math.min(45.0, v));
  }
}

export function setPaddleForceMultiplier(val) {
  const v = Number(val);
  if (Number.isFinite(v)) {
    PADDLE.forceMultiplier = Math.max(0, Math.min(1.0, v));
  }
}

export function setServeForceMultiplier(val) {
  const v = Number(val);
  if (Number.isFinite(v)) {
    PADDLE.serveForceMultiplier = Math.max(1.0, Math.min(3.0, v));
  }
}

/** Speed scale relative to 22 m/s tennis rally baseline so slower ball speeds retain net-clearing arcs. */
export function getBallSpeedScale() {
  return Math.max(0.20, Math.min(1.0, PADDLE.maxBallSpeed / 22.0));
}

export function getEffectiveGravity() {
  const s = getBallSpeedScale();
  return GRAVITY * s * s;
}

const GRAVITY = 9.81;
const DRAG_COEFF = 0.022;
const MAGNUS_ACCEL_SCALE = 0.0022;
const SPIN_AIR_DECAY = 0.18;
const COURT_RESTITUTION = 0.84;
const COURT_FRICTION = 0.40;
const MAX_SPIN = 420;
export const PHYSICS_DT = 1 / 240;

export function vec3(x = 0, y = 0, z = 0) {
  return { x, y, z };
}

function dot(a, b) {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

function cross(a, b) {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}

function lenSq(v) {
  return v.x * v.x + v.y * v.y + v.z * v.z;
}

function clampSpin(spin) {
  const m2 = lenSq(spin);
  if (m2 > MAX_SPIN * MAX_SPIN) {
    const s = MAX_SPIN / Math.sqrt(m2);
    spin.x *= s;
    spin.y *= s;
    spin.z *= s;
  }
}

/**
 * Computes tennis racket orthonormal basis (right, up, normal) from side, yaw, pitch, and autoRoll.
 * `side`: +1 for Player 1 (+Z side aiming -Z), -1 for Player 2 (-Z side aiming +Z).
 */
export function computePaddleBasis(pose) {
  const { side, yaw, pitch, roll } = pose;
  // yaw > 0 aims to player's screen right:
  // For P1 (side=+1, facing -Z): +X is right => dirX = +sin(yaw), dirZ = -cos(yaw)
  // For P2 (side=-1, facing +Z): -X is right => dirX = -sin(yaw), dirZ = +cos(yaw)
  const dirX = side * Math.sin(yaw);
  const dirZ = -side * Math.cos(yaw);

  const cosP = Math.cos(pitch);
  const sinP = Math.sin(pitch);

  const normal = {
    x: dirX * cosP,
    y: sinP,
    z: dirZ * cosP,
  };

  // World-up reference: right0 = normalize(worldUp x normal), up0 = normal x right0 -> det = +1
  let rx = normal.z;
  let ry = 0;
  let rz = -normal.x;
  let rLen = Math.hypot(rx, ry, rz);
  if (rLen < 1e-5) {
    rx = 1;
    ry = 0;
    rz = 0;
    rLen = 1;
  }
  rx /= rLen;
  rz /= rLen;

  const right0 = { x: rx, y: ry, z: rz };
  const up0 = cross(normal, right0);

  const cR = Math.cos(roll);
  const sR = Math.sin(roll);
  const right = {
    x: right0.x * cR + up0.x * sR,
    y: right0.y * cR + up0.y * sR,
    z: right0.z * cR + up0.z * sR,
  };
  const up = {
    x: up0.x * cR - right0.x * sR,
    y: up0.y * cR - right0.y * sR,
    z: up0.z * cR - right0.z * sR,
  };

  return { right, up, normal, right0, up0 };
}

/** Keeps racket on player's own side of the net and above the ground. */
export function clampPaddleAgainstNet(paddle) {
  const minNetZ = PADDLE.halfThick + 0.35;
  if (paddle.side === 1 && paddle.pos.z < minNetZ) {
    paddle.pos.z = minNetZ;
  } else if (paddle.side === -1 && paddle.pos.z > -minNetZ) {
    paddle.pos.z = -minNetZ;
  }
  if (paddle.pos.y < 0.04) {
    paddle.pos.y = 0.04;
  }
}

export function createBallState() {
  return {
    pos: vec3(0, 1.1, 11.5),
    vel: vec3(0, 0, 0),
    spin: vec3(0, 0, 0),
    active: false,
    hitCooldown: [0, 0],
  };
}

function applyCourtBounceFriction(ball) {
  const vn = ball.vel.y;
  if (vn >= 0) return;

  const jn = -(1 + COURT_RESTITUTION) * vn * BALL.mass;
  ball.vel.y += jn / BALL.mass;

  const rc = { x: 0, y: -BALL.radius, z: 0 };
  const spinVel = cross(ball.spin, rc);
  const vt = {
    x: ball.vel.x + spinVel.x,
    y: 0,
    z: ball.vel.z + spinVel.z,
  };
  const vtMag = Math.hypot(vt.x, vt.z);
  if (vtMag > 1e-4) {
    const mEff = 0.4 * BALL.mass;
    const muEff = COURT_FRICTION + Math.min(0.16, vtMag * 0.008);
    const jtMag = Math.min(mEff * vtMag, muEff * jn);
    const jVec = {
      x: (-vt.x / vtMag) * jtMag,
      y: 0,
      z: (-vt.z / vtMag) * jtMag,
    };

    ball.vel.x += jVec.x / BALL.mass;
    ball.vel.z += jVec.z / BALL.mass;

    const torqueImp = cross(rc, jVec);
    ball.spin.x += torqueImp.x / BALL.inertia;
    ball.spin.y += torqueImp.y / BALL.inertia;
    ball.spin.z += torqueImp.z / BALL.inertia;
    clampSpin(ball.spin);
  }
}

/**
 * Closed-loop projectile solver computing `(vx, vy, vz)` from `startPos` to land accurately at `(targetX, targetZ)`
 * on `oppSide = -side` for any `powerLevel` in `[0, 1]`, parameterized by `PADDLE.ltMinClearance .. PADDLE.ltMaxClearance`:
 * - `powerLevel = 0` (LT released): crosses net near `NET.topY + ltMaxClearance` (default slightly above net).
 * - `powerLevel = 1` (LT held): crosses net near `NET.topY + ltMinClearance` at maximum drive speed.
 */
export function solveProjectileToTarget(
  startPos,
  targetX,
  targetZ,
  spin,
  powerLevel = 0.5,
  side = 1,
  maxSpeedCap = PADDLE.maxBallSpeed,
  desiredSpeed = maxSpeedCap
) {
  if (maxSpeedCap <= 0.1 || desiredSpeed <= 0.1) {
    return { x: 0, y: 0, z: 0 };
  }

  const sx = startPos.x;
  const sy = Math.max(BALL.radius + 0.035, startPos.y);
  const sz = startPos.z;
  const ty = BALL.radius;
  const oppSide = -side;

  const gEff = getEffectiveGravity();
  const power = Math.max(0, Math.min(1, powerLevel));
  const distXZ = Math.max(1.5, Math.hypot(targetX - sx, targetZ - sz));
  const depthPastNet = Math.abs(targetZ);

  // Interpolate target net clearance (m above NET.topY) inversely from LT powerLevel (0 -> maxClearance, 1 -> minClearance)
  const minClear = Math.max(0.04, PADDLE.ltMinClearance ?? 0.20);
  const maxClear = Math.max(minClear + 0.02, PADDLE.ltMaxClearance ?? 0.95);
  const targetClearance = maxClear * (1 - power) + minClear * power;
  const yNetTarget = NET.topY + targetClearance;

  // Compute physical speed ceiling scaled cleanly by Max Ball Speed slider & carry requirements
  const dragBoost = 1 + 0.0125 * distXZ;
  const minCarrySpeed = Math.sqrt(distXZ * gEff * 1.06) * dragBoost;
  const scaleFromDefault = Math.min(2.0, maxSpeedCap / 20.0);
  const alphaNet = Math.max(0.035, Math.min(0.92, Math.abs(sz) / Math.max(0.5, Math.abs(sz) + depthPastNet)));
  const lineYAtNet = (1 - alphaNet) * sy + alphaNet * ty;
  const hSagRaw = yNetTarget - lineYAtNet;

  // Derive 3-point parabolic launch guess passing through startPos -> (z=0, yNetTarget) -> (targetX, targetZ)
  let tGuess;
  if (hSagRaw > 0.09) {
    tGuess = Math.sqrt((2 * hSagRaw) / Math.max(0.05, gEff * alphaNet * (1 - alphaNet)));
  } else {
    // High downward smash near net: fast straight drive
    tGuess = distXZ / Math.max(10.0, minCarrySpeed * 1.35);
  }
  const vhGuess = (distXZ / Math.max(0.18, tGuess)) * dragBoost;
  const vyGuess = (ty - sy + 0.5 * gEff * tGuess * tGuess) / Math.max(0.18, tGuess);
  const guessSpeed = Math.hypot(vhGuess, vyGuess);

  const effectiveCap = Math.max(
    maxSpeedCap * 0.985,
    minCarrySpeed * 1.04,
    Math.min(48.0 * scaleFromDefault, guessSpeed * 1.24)
  );

  const dirX = (targetX - sx) / distXZ;
  const dirZ = (targetZ - sz) / distXZ;
  let vx = dirX * vhGuess;
  let vz = dirZ * vhGuess;
  let vy = vyGuess;

  const spinX = spin?.x || 0;
  const spinY = spin?.y || 0;
  const spinZ = spin?.z || 0;

  let bestVel = { x: vx, y: vy, z: vz };
  let bestScore = Infinity;
  let bestHit = false;

  const fitCap = () => {
    const spd = Math.hypot(vx, vy, vz);
    if (spd > effectiveCap && effectiveCap > 1e-4) {
      const r = effectiveCap / spd;
      vx *= r;
      vy *= r;
      vz *= r;
    }
  };
  fitCap();

  for (let iter = 0; iter < 24; iter++) {
    const sim = {
      pos: { x: sx, y: sy, z: sz },
      vel: { x: vx, y: vy, z: vz },
      spin: { x: spinX, y: spinY, z: spinZ },
      active: true,
      hitCooldown: [10, 10],
    };

    let outcome = null;
    let simNetY = null;
    const estHoriz = Math.max(3.0, Math.hypot(vx, vz));
    const maxSteps = Math.ceil(Math.max((distXZ / estHoriz) * 3.0, 4.0) / (1 / 120));
    for (let s = 0; s < maxSteps && !outcome; s++) {
      const prevZ = sim.pos.z;
      const prevY = sim.pos.y;
      for (const ev of stepBallSubstep(sim, 1 / 120, null, null)) {
        if (ev.type === 'netHit' || ev.type === 'netClip') {
          if (simNetY === null) simNetY = ev.pos.y;
          if (ev.pos.y < NET.topY + 0.04) {
            outcome = { kind: 'net', pos: ev.pos };
            break;
          }
        }
        if (ev.type === 'courtBounce') {
          outcome = { kind: 'bounce', side: ev.side, pos: ev.pos };
          break;
        }
      }
      if (!outcome && simNetY === null && side * prevZ >= 0 && side * sim.pos.z <= 0) {
        const frac = prevZ === sim.pos.z ? 0.5 : Math.abs(prevZ) / Math.abs(sim.pos.z - prevZ);
        simNetY = prevY + (sim.pos.y - prevY) * Math.max(0, Math.min(1, frac));
      }
      if (oppSide * sim.pos.z > depthPastNet + 10.0) {
        outcome = { kind: 'long', pos: { ...sim.pos } };
        break;
      }
    }

    const horizNow = Math.max(0.5, Math.hypot(vx, vz));
    const spdNow = Math.hypot(horizNow, vy);
    const flightEst = distXZ / horizNow;

    if (outcome && outcome.kind === 'bounce' && outcome.side === oppSide) {
      const errX = targetX - outcome.pos.x;
      const errZ = targetZ - outcome.pos.z;
      const errDist = Math.hypot(errX, errZ);
      const errNetY = simNetY !== null ? yNetTarget - simNetY : 0;
      const score = errDist + (hSagRaw > 0.09 ? Math.min(0.08, Math.abs(errNetY) * 0.03) : 0);

      if (!bestHit || score < bestScore) {
        bestScore = score;
        bestVel = { x: vx, y: vy, z: vz };
        bestHit = true;
      }
      if (errDist < 0.12 && (hSagRaw <= 0.09 || Math.abs(errNetY) < 0.14)) {
        break;
      }

      const errForward = oppSide * (targetZ - outcome.pos.z); // >0 = short, <0 = long
      // Lateral correction + critically-damped speed/arc refinement toward exact (targetX, targetZ, yNetTarget)
      vx += (errX / Math.max(0.35, flightEst)) * 0.72;
      const netTime = Math.max(0.12, Math.abs(sz) / horizNow);
      const scaleStep = Math.max(-0.14, Math.min(0.18, errForward / Math.max(8.0, distXZ * 1.15)));
      const hMag = Math.max(2.0, Math.hypot(vx, vz));
      const newHMag = hMag * (1 + scaleStep * 0.48);
      vx = (vx / hMag) * newHMag;
      vz = (vz / hMag) * newHMag;

      const atSpeedCeiling = spdNow >= effectiveCap * 0.96 && errForward > 0;
      const netLiftVy = hSagRaw > 0.09 && !atSpeedCeiling ? (errNetY / netTime) * 0.34 : 0;
      const rangeLiftVy = atSpeedCeiling ? (errForward / Math.max(0.35, flightEst)) * 0.38 : 0;
      vy += Math.max(-1.4, Math.min(1.4, netLiftVy + rangeLiftVy));
    } else if (!outcome || outcome.kind === 'net' || (outcome.kind === 'bounce' && outcome.side === side)) {
      const hMag = Math.max(2.0, horizNow);
      const boostH = Math.min(1.06, 1.0 + Math.max(0, (minCarrySpeed - hMag) / Math.max(4, minCarrySpeed)) * 0.3);
      vx *= boostH;
      vz *= boostH;
      vy += 0.95;
      vx += ((targetX - (outcome?.pos?.x ?? targetX)) / Math.max(0.45, flightEst)) * 0.35;
    } else if (outcome.kind === 'long') {
      vx *= 0.86;
      vz *= 0.86;
      vy *= 0.93;
      vx += ((targetX - outcome.pos.x) / Math.max(0.45, flightEst)) * 0.50;
    }
    fitCap();
  }

  if (!bestHit) {
    // Safe fallback lob over net onto opponent half so a solved shot never drops in own court
    const safeT = Math.max(0.55, Math.sqrt((2 * Math.max(0.6, NET.topY + 0.65 - sy)) / Math.max(1.0, gEff)) * 1.8);
    const safeVh = (distXZ / safeT) * dragBoost;
    return {
      x: dirX * safeVh,
      y: (ty - sy + 0.5 * gEff * safeT * safeT) / safeT,
      z: dirZ * safeVh,
    };
  }
  return bestVel;
}

function collideBallWithPaddle(ball, prevPos, paddle, paddleIndex, events, isServe = false) {
  if (ball.hitCooldown[paddleIndex] > 0) return false;

  const basis = computePaddleBasis(paddle);
  const { right, up, normal } = basis;
  const rEff = BALL.radius + PADDLE.halfThick;

  const rel0 = {
    x: prevPos.x - paddle.prevPos.x,
    y: prevPos.y - paddle.prevPos.y,
    z: prevPos.z - paddle.prevPos.z,
  };
  const rel1 = {
    x: ball.pos.x - paddle.pos.x,
    y: ball.pos.y - paddle.pos.y,
    z: ball.pos.z - paddle.pos.z,
  };

  const d0 = dot(rel0, normal);
  const d1 = dot(rel1, normal);
  const dd = d1 - d0;

  let hitS = -1;
  let hitSide = 1;

  if (d0 >= rEff && d1 <= rEff && dd < -1e-6) {
    hitS = (d0 - rEff) / -dd;
    hitSide = 1;
  } else if (d0 <= -rEff && d1 >= -rEff && dd > 1e-6) {
    hitS = (d0 + rEff) / -dd;
    hitSide = -1;
  } else if (Math.abs(d0) < rEff || Math.abs(d1) < rEff) {
    const gv = paddle.geomVel || paddle.vel;
    const vRel = {
      x: ball.vel.x - gv.x,
      y: ball.vel.y - gv.y,
      z: ball.vel.z - gv.z,
    };
    const vnCheck = dot(vRel, normal);
    if (Math.abs(vnCheck) > 0.05) {
      hitSide = vnCheck < 0 ? 1 : -1;
      hitS = Math.abs(d0) < rEff ? 0.0 : 0.5;
    }
  }

  if (hitS < 0 || hitS > 1) return false;

  // Prevent passive/retracting backface touches from batting the ball backward into own court
  const swingingNow =
    paddle.rtPush > 0.01 || paddle.rtPushTarget > 0.01 || (paddle.swingCommitTimer || 0) > 0;
  if (hitSide === -1 && !swingingNow && paddle.aimTarget) return false;

  const relHit = {
    x: rel0.x + (rel1.x - rel0.x) * hitS,
    y: rel0.y + (rel1.y - rel0.y) * hitS,
    z: rel0.z + (rel1.z - rel0.z) * hitS,
  };

  const uCoord = dot(relHit, right);
  const vCoord = dot(relHit, up);
  const rxBound = PADDLE.rx + BALL.radius;
  const ryBound = PADDLE.ry + BALL.radius;
  const ellipseDist = (uCoord * uCoord) / (rxBound * rxBound) + (vCoord * vCoord) / (ryBound * ryBound);

  if (ellipseDist > 1.0) return false;

  const hitNormal = {
    x: normal.x * hitSide,
    y: normal.y * hitSide,
    z: normal.z * hitSide,
  };

  const gv = paddle.geomVel || paddle.vel;
  const vRelApproach = {
    x: ball.vel.x - gv.x,
    y: ball.vel.y - gv.y,
    z: ball.vel.z - gv.z,
  };
  const vnApproach = dot(vRelApproach, hitNormal);
  if (vnApproach >= 0) return false;

  const pAtS = {
    x: paddle.prevPos.x + (paddle.pos.x - paddle.prevPos.x) * hitS,
    y: paddle.prevPos.y + (paddle.pos.y - paddle.prevPos.y) * hitS,
    z: paddle.prevPos.z + (paddle.pos.z - paddle.prevPos.z) * hitS,
  };
  const forwardZ = hitSide === -1 && paddle.aimTarget ? pAtS.z - paddle.side * (rEff + 0.01) : pAtS.z + uCoord * right.z + vCoord * up.z + hitNormal.z * (rEff + 0.002);
  ball.pos.x = pAtS.x + uCoord * right.x + vCoord * up.x + hitNormal.x * (rEff + 0.002);
  ball.pos.y = Math.max(
    BALL.radius + 0.035,
    pAtS.y + uCoord * right.y + vCoord * up.y + hitNormal.y * (rEff + 0.002)
  );
  ball.pos.z = forwardZ;

  // Scale paddle velocity contribution by forceMultiplier (and extra serveForceMultiplier strictly on serve)
  const serveMult = isServe ? PADDLE.serveForceMultiplier : 1.0;
  const fm = PADDLE.forceMultiplier * serveMult;
  const effPaddleVel = {
    x: paddle.vel.x * fm,
    y: paddle.vel.y * fm,
    z: paddle.vel.z * fm,
  };
  const vRel = {
    x: ball.vel.x - effPaddleVel.x,
    y: ball.vel.y - effPaddleVel.y,
    z: ball.vel.z - effPaddleVel.z,
  };
  const vn = dot(vRel, hitNormal);

  const swingSpeed = Math.hypot(effPaddleVel.x, effPaddleVel.y, effPaddleVel.z);
  const minPop = PADDLE.minPopSpeed * getBallSpeedScale() * fm;
  const targetVnOut = vn < 0 ? Math.max(-vn * PADDLE.restitution, swingSpeed > 1.0 ? minPop : 0) : 0;
  const jn = vn < 0 ? (targetVnOut - vn) * BALL.mass : 0;

  const rc = {
    x: -BALL.radius * hitNormal.x,
    y: -BALL.radius * hitNormal.y,
    z: -BALL.radius * hitNormal.z,
  };
  const spinSurf = cross(ball.spin, rc);
  const vSurf = {
    x: vRel.x + spinSurf.x,
    y: vRel.y + spinSurf.y,
    z: vRel.z + spinSurf.z,
  };
  const vsn = dot(vSurf, hitNormal);
  const vt = {
    x: vSurf.x - vsn * hitNormal.x,
    y: vSurf.y - vsn * hitNormal.y,
    z: vSurf.z - vsn * hitNormal.z,
  };
  const vtMag = Math.hypot(vt.x, vt.y, vt.z);

  ball.vel.x += (jn * hitNormal.x) / BALL.mass;
  ball.vel.y += (jn * hitNormal.y) / BALL.mass;
  ball.vel.z += (jn * hitNormal.z) / BALL.mass;

  if (vtMag > 1e-4 && jn > 0) {
    const mEff = 0.58 * BALL.mass;
    const jtMax = PADDLE.rubberFriction * jn;
    const jtMag = Math.min(mEff * vtMag, jtMax);
    const jVec = {
      x: (-vt.x / vtMag) * jtMag,
      y: (-vt.y / vtMag) * jtMag,
      z: (-vt.z / vtMag) * jtMag,
    };

    ball.vel.x += jVec.x / BALL.mass;
    ball.vel.y += jVec.y / BALL.mass;
    ball.vel.z += jVec.z / BALL.mass;

    const torqueImp = cross(rc, jVec);
    ball.spin.x += torqueImp.x / BALL.inertia;
    ball.spin.y += torqueImp.y / BALL.inertia;
    ball.spin.z += torqueImp.z / BALL.inertia;
    clampSpin(ball.spin);
  }

  const effectiveMaxSpeed = isServe
    ? PADDLE.maxBallSpeed * Math.max(1.0, serveMult)
    : PADDLE.maxBallSpeed;
  const outSpd = Math.hypot(ball.vel.x, ball.vel.y, ball.vel.z);
  if (outSpd > effectiveMaxSpeed && outSpd > 1e-5) {
    const scale = effectiveMaxSpeed / outSpd;
    ball.vel.x *= scale;
    ball.vel.y *= scale;
    ball.vel.z *= scale;
  }

  // Pseudo-bat aim solver: LT (powerLevel 0..1) drives slow high arc -> fast net-skimming drive, always landing on aimTarget
  const isActivelySwinging =
    paddle.rtPush > 0.01 ||
    paddle.rtPushTarget > 0.01 ||
    (paddle.swingCommitTimer || 0) > 0 ||
    swingSpeed > 0.4 ||
    hitSide === 1;
  if (
    paddle.aimTarget &&
    PADDLE.forceMultiplier > 0.05 &&
    effectiveMaxSpeed > 0.2 &&
    isActivelySwinging
  ) {
    const powerLevel =
      typeof paddle.powerLevel === 'number'
        ? Math.max(0, Math.min(1, paddle.powerLevel))
        : 0.5;
    // LS / WASD momentum at impact shapes spin on top of LT arc/speed & RS target:
    // 4-quadrant winner (Up = Topspin, Down = Slice, Left/Right = Sidespin), peaking at 0.333 stick deflection
    const lsX = Math.max(-1, Math.min(1, paddle.lsMove?.x || 0));
    const lsFwd = Math.max(-1, Math.min(1, -(paddle.lsMove?.z || 0)));
    const lsMag = Math.hypot(lsX, lsFwd);
    const spinStrength = lsMag > 0.06 ? Math.min(1, (lsMag - 0.06) / (0.333 - 0.06)) : 0;

    const ltTopspin = powerLevel > 0.35 ? ((powerLevel - 0.35) / 0.65) * 65 : 0;
    let netTopspin = ltTopspin;
    let lsSidespin = 0;

    if (spinStrength > 0) {
      if (Math.abs(lsFwd) >= Math.abs(lsX)) {
        netTopspin = lsFwd >= 0 ? ltTopspin + spinStrength * 155 : -spinStrength * 165;
      } else {
        netTopspin = ltTopspin * 0.35;
        lsSidespin = paddle.side * Math.sign(lsX) * spinStrength * 165;
      }
    }

    const spinKeep = 0.25 + 0.35 * powerLevel;
    ball.spin.x = ball.spin.x * spinKeep + -paddle.side * netTopspin;
    ball.spin.y = ball.spin.y * spinKeep + lsSidespin;
    ball.spin.z *= spinKeep;
    clampSpin(ball.spin);

    const desiredDriveSpd = Math.min(
      effectiveMaxSpeed * Math.max(1.0, Math.min(1.25, PADDLE.forceMultiplier)),
      Math.max(4.5, effectiveMaxSpeed * Math.min(1.15, Math.max(0.55, PADDLE.forceMultiplier)))
    );
    const solved = solveProjectileToTarget(
      ball.pos,
      paddle.aimTarget.x,
      paddle.aimTarget.z,
      ball.spin,
      powerLevel,
      paddle.side,
      effectiveMaxSpeed,
      desiredDriveSpd
    );
    ball.vel.x = solved.x;
    ball.vel.y = solved.y;
    ball.vel.z = solved.z;
  }

  // Lock this racket against accidental double-hits during one stroke; unlock opponent immediately
  ball.hitCooldown[paddleIndex] = 0.65;
  ball.hitCooldown[1 - paddleIndex] = 0;
  events.push({
    type: 'paddleHit',
    playerIndex: paddleIndex,
    speed: Math.hypot(ball.vel.x, ball.vel.y, ball.vel.z),
    impactSpeed: -vnApproach,
    spinMag: Math.hypot(ball.spin.x, ball.spin.y, ball.spin.z),
    pos: { ...ball.pos },
    vel: { ...ball.vel },
    spin: { ...ball.spin },
  });
  return true;
}

/**
 * Advances ball physics by one fixed substep `dt` with continuous swept collisions.
 */
export function stepBallSubstep(ball, dt, paddles = null, skipPaddles = null, isServe = false) {
  const events = [];
  if (!ball.active) return events;

  ball.hitCooldown[0] = Math.max(0, ball.hitCooldown[0] - dt);
  ball.hitCooldown[1] = Math.max(0, ball.hitCooldown[1] - dt);

  const prevPos = { ...ball.pos };

  const speed = Math.hypot(ball.vel.x, ball.vel.y, ball.vel.z);
  const dragFactor = DRAG_COEFF * speed;
  const magnus = cross(ball.spin, ball.vel);

  const gEff = getEffectiveGravity();
  const ax = -dragFactor * ball.vel.x + MAGNUS_ACCEL_SCALE * magnus.x;
  const ay = -gEff - dragFactor * ball.vel.y + MAGNUS_ACCEL_SCALE * magnus.y;
  const az = -dragFactor * ball.vel.z + MAGNUS_ACCEL_SCALE * magnus.z;

  ball.vel.x += ax * dt;
  ball.vel.y += ay * dt;
  ball.vel.z += az * dt;

  const spinDecay = Math.max(0, 1 - SPIN_AIR_DECAY * dt);
  ball.spin.x *= spinDecay;
  ball.spin.y *= spinDecay;
  ball.spin.z *= spinDecay;

  ball.pos.x += ball.vel.x * dt;
  ball.pos.y += ball.vel.y * dt;
  ball.pos.z += ball.vel.z * dt;

  // 1. Racket swept collisions
  if (paddles) {
    for (let i = 0; i < paddles.length; i++) {
      if (paddles[i] && !(skipPaddles && skipPaddles[i])) {
        collideBallWithPaddle(ball, prevPos, paddles[i], i, events, isServe);
      }
    }
  }

  // 2. Net swept collision (z = 0 plane)
  const netZBound = NET.halfThick + BALL.radius;
  const crossedNetPlus = prevPos.z >= netZBound && ball.pos.z <= netZBound && ball.vel.z < 0;
  const crossedNetMinus = prevPos.z <= -netZBound && ball.pos.z >= -netZBound && ball.vel.z > 0;
  if (crossedNetPlus || crossedNetMinus) {
    const targetZ = crossedNetPlus ? netZBound : -netZBound;
    const s = (targetZ - prevPos.z) / (ball.pos.z - prevPos.z || 1e-6);
    const hitX = prevPos.x + (ball.pos.x - prevPos.x) * s;
    const hitY = prevPos.y + (ball.pos.y - prevPos.y) * s;

    if (Math.abs(hitX) <= NET.halfWidth + BALL.radius && hitY >= 0 && hitY <= NET.topY + BALL.radius) {
      const impactSpeed = Math.hypot(ball.vel.x, ball.vel.y, ball.vel.z);
      if (hitY >= NET.topY - 0.04) {
        // Top tape clip: loses speed and pops slightly up, can still drop over!
        ball.vel.z *= 0.52;
        ball.vel.x *= 0.78;
        ball.vel.y = Math.max(ball.vel.y * 0.45, 1.4 * getBallSpeedScale()) + 0.8 * getBallSpeedScale();
        ball.pos.z = targetZ + (crossedNetPlus ? -0.008 : 0.008);
      } else {
        // Mesh impact: heavy damping & drop
        ball.pos.z = targetZ + (crossedNetPlus ? 0.005 : -0.005);
        ball.vel.z *= -0.18;
        ball.vel.x *= 0.35;
        ball.vel.y = Math.min(ball.vel.y * 0.25, 0.3);
      }
      events.push({ type: 'netClip', speed: impactSpeed, pos: { x: hitX, y: hitY, z: 0 } });
    }
  }

  // 3. Ground / court surface swept collision (y = BALL.radius)
  if (prevPos.y >= BALL.radius - 0.02 && ball.pos.y <= BALL.radius && ball.vel.y < 0) {
    const s = Math.max(0, Math.min(1, (BALL.radius - prevPos.y) / (ball.pos.y - prevPos.y || -1e-6)));
    const hitX = prevPos.x + (ball.pos.x - prevPos.x) * s;
    const hitZ = prevPos.z + (ball.pos.z - prevPos.z) * s;

    const inBounds =
      Math.abs(hitX) <= COURT.halfWidth + BALL.radius * 0.6 &&
      Math.abs(hitZ) <= COURT.halfLength + BALL.radius * 0.6;

    const impactSpeed = -ball.vel.y;
    ball.pos.y = BALL.radius + 0.001;
    applyCourtBounceFriction(ball);
    events.push({
      type: 'courtBounce',
      side: hitZ >= 0 ? 1 : -1,
      inBounds,
      speed: impactSpeed,
      pos: { x: hitX, y: 0, z: hitZ },
    });
  }

  return events;
}

/**
 * Predicts ball trajectory across the tennis court for AI Bot and Auto-Pitch / Auto-Depth assists.
 */
export function predictTrajectory(ball, maxSeconds = 3.0, targetSide = -1, alreadyBounced = false) {
  const sim = {
    pos: { ...ball.pos },
    vel: { ...ball.vel },
    spin: { ...ball.spin },
    active: true,
    hitCooldown: [10, 10],
  };

  const dt = 1 / 90;
  const steps = Math.floor(maxSeconds / dt);
  const samples = [];
  let bouncedOnTargetSide = Boolean(alreadyBounced);
  let bouncePoint = null;
  let bounceInBounds = false;
  let bounceTime = 0;

  for (let i = 1; i <= steps; i++) {
    const evs = stepBallSubstep(sim, dt, null, null);
    for (const ev of evs) {
      if (ev.type === 'courtBounce' && ev.side === targetSide) {
        if (!bouncedOnTargetSide) {
          bouncedOnTargetSide = true;
          bouncePoint = ev.pos;
          bounceInBounds = Boolean(ev.inBounds);
          bounceTime = i * dt;
        } else {
          return { samples, bouncedOnTargetSide, bouncePoint, bounceInBounds, bounceTime };
        }
      }
    }
    samples.push({
      t: i * dt,
      pos: { ...sim.pos },
      vel: { ...sim.vel },
      spin: { ...sim.spin },
      postBounce: bouncedOnTargetSide,
    });
    if (Math.abs(sim.pos.z) > COURT.halfLength + 6.0) break;
  }

  return { samples, bouncedOnTargetSide, bouncePoint, bounceInBounds, bounceTime };
}

/**
 * Predicts the very next ground bounce anywhere on the court (for live pre-bounce UI marker
 * on both players' halves, including net deflections and out-of-bounds landings).
 */
export function predictNextBounce(ball, maxSeconds = 4.2) {
  if (!ball || !ball.active) return null;
  const sim = {
    pos: { ...ball.pos },
    vel: { ...ball.vel },
    spin: { ...ball.spin },
    active: true,
    hitCooldown: [10, 10],
  };
  const dt = 1 / 90;
  const steps = Math.floor(maxSeconds / dt);
  for (let i = 1; i <= steps; i++) {
    const evs = stepBallSubstep(sim, dt, null, null);
    for (const ev of evs) {
      if (ev.type === 'courtBounce') {
        return {
          pos: ev.pos,
          side: ev.side,
          inBounds: Boolean(ev.inBounds),
          timeRemaining: i * dt,
        };
      }
    }
    if (Math.abs(sim.pos.z) > COURT.halfLength + 11.5) break;
  }
  return null;
}

/**
 * Finds the optimal post-bounce intercept sample on `targetSide` (+1 for P1, -1 for P2)
 * at reachable racket height (`0.52 .. maxReachY m`) for Bot aiming and Auto-Pitch / Auto-Depth assists.
 */
export function findBallIntercept(
  ball,
  targetSide = 1,
  maxSeconds = 3.5,
  alreadyBounced = false,
  maxReachY = 1.38
) {
  const pred = predictTrajectory(ball, maxSeconds, targetSide, alreadyBounced);
  const s = targetSide;
  const maxZSide = COURT.halfLength + 3.0;
  let best = null;
  let bestY = -1;
  let highestPost = null;
  let highestPostY = -1;
  for (const sample of pred.samples) {
    const zSide = s * sample.pos.z;
    if (zSide > 1.2 && zSide < maxZSide && sample.postBounce) {
      if (sample.pos.y > highestPostY) {
        highestPostY = sample.pos.y;
        highestPost = sample;
      }
      if (sample.pos.y >= 0.50 && sample.pos.y <= maxReachY) {
        if (sample.vel.y <= 0.45 && sample.pos.y >= 0.68) {
          best = sample;
          break;
        }
        if (sample.pos.y > bestY) {
          bestY = sample.pos.y;
          best = sample;
        }
      }
    }
  }
  if (!best && highestPost) {
    best = highestPost;
  }
  if (!best && pred.samples.length > 0) {
    best =
      pred.samples.find((smp) => smp.postBounce && s * smp.pos.z > 1.2) ||
      pred.samples.find((smp) => s * smp.pos.z > 3.0) ||
      pred.samples[pred.samples.length - 1];
  }
  return best;
}
