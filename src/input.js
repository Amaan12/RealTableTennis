// - Mouse+KB: WASD = Position (X, Z), Mouse Move = Angle (Yaw/Pitch), LMB Hold = RT Arc Stroke, Space/RMB = Serve
// - Gamepad: Left Stick = Position (X, Z), Right Stick = Angle (Yaw/Pitch), RT = Arc Stroke, RB = Serve
// - Right Trigger (RT): Direct forward offset along racket normal (no charge!)
// - Right Bumper (RB): Toss ball to serve

import {
  BALL,
  COURT,
  COURT_SCALE,
  NET,
  PADDLE,
  computePaddleBasis,
  clampPaddleAgainstNet,
  findBallIntercept,
  getEffectiveGravity,
  getBallSpeedScale,
} from './physics.js';

export const COURT_LIMITS = Object.freeze({
  minX: -8.6 * COURT_SCALE,
  maxX: 8.6 * COURT_SCALE,
  minZDist: 0.75,
  maxZDist: 19.2 * COURT_SCALE,
  serveZDist: 12.4 * COURT_SCALE,
  minHeight: 0.14,
  fixedHeight: 0.90,
  maxLtHeightLift: 1.0,
  maxYaw: 0.72,
  minPitch: -0.78,
  maxPitch: 0.78,
  maxRtOffset: 1.50,
});

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function applyDeadzone(val, dz) {
  const abs = Math.abs(val);
  if (abs <= dz) return 0;
  const norm = (abs - dz) / (1 - dz);
  return Math.sign(val) * norm;
}

export function createPaddleState(side) {
  const x = 0;
  const z = side * COURT_LIMITS.serveZDist;
  const y = COURT_LIMITS.fixedHeight;
  return {
    side,
    // Cartesian court coordinates (fixed height!)
    x,
    zDist: COURT_LIMITS.serveZDist, // positive distance from net
    height: y,
    yaw: 0,
    pitch: 0.12,
    roll: 0,
    depthControl: 0, // -1 = short drop, 0 = mid court, +1 = deep baseline
    powerLevel: 0,   // 0 = slow high lob (LT released) .. 1 = fast net-skimming drive (LT held)
    spinControl: 0,  // derived drive topspin visual brush (- = slice, + = topspin)
    // Direct digital swing trigger (0..1 from RT / LMB / Bot) & integrated 3D arc offset
    rtPush: 0,
    rtPushTarget: 0,
    swingCommitTimer: 0,
    prevRtTrigger: false,
    swingOffset: { x: 0, y: 0, z: 0 },
    prevSwingOffset: { x: 0, y: 0, z: 0 },
    // World kinematics for swept physics
    pos: { x, y, z },
    prevPos: { x, y, z },
    geomVel: { x: 0, y: 0, z: 0 }, // full geometric movement for swept contact
    vel: { x: 0, y: 0, z: 0 },     // hit/spin velocity strictly from RT + brush
    prevYaw: 0,
    prevPitch: -0.06,
    prevRtPush: 0,
    // Hold-to-release tracking for RB serve toss & auto-assist cache
    prevRb: false,
    rbHoldTime: 0,
    lmbDown: false,
    rmbDown: false,
    autoThinkTimer: 0,
    cachedIntercept: null,
  };
}

/**
 * Computes opponent-court target `(x, z)` from player's Left/Right yaw aim and Up/Down `depthControl` (-1 Short .. +1 Deep).
 */
export function computeAimTarget(paddle, rallyPhase = 'rally_in_flight') {
  if (!paddle) return null;
  const isServePhase = rallyPhase === 'waiting_serve' || rallyPhase === 'serve_toss';
  const depth = clamp(paddle.depthControl || 0, -1, 1);
  const minZ = (isServePhase ? 2.8 : 2.6) * COURT_SCALE;
  const maxZ = (isServePhase ? 6.25 : 9.4) * COURT_SCALE;
  const targetZDist = minZ + ((depth + 1) * 0.5) * (maxZ - minZ);
  const travelZ = Math.max(2.0, (paddle.zDist || COURT_LIMITS.serveZDist) + targetZDist);
  const targetX = clamp(
    (paddle.x || 0) + paddle.side * travelZ * Math.tan(paddle.yaw || 0),
    -COURT.doublesHalfWidth - 1.5,
    COURT.doublesHalfWidth + 1.5
  );
  return {
    x: targetX,
    y: 0,
    z: -paddle.side * targetZDist,
    targetZDist,
  };
}

/**
 * Smoothly updates racket roll around its normal:
 * Standing upright (0 rad) in the center (x ~ 0), tilting smoothly into
 * horizontal Forehand (head right, handle center) on right side and Backhand (head left, handle center) on left side.
 */
export function updateAutoRoll(paddle, dt) {
  const maxTilt = Math.PI * 0.48;
  const lateralCoord = paddle.side * paddle.x;
  const targetRoll = maxTilt * Math.tanh(lateralCoord / 0.75);
  const alpha = 1 - Math.exp(-16 * dt);
  paddle.roll += (targetRoll - paddle.roll) * alpha;
}

/**
 * Advances racket kinematics from court `(x, zDist, height)`:
 * - While RT pushes forward, integrates the 3D arc traced by Right Stick `(yaw, pitch)` into `swingOffset`
 * - Computes `geomVel` for contact detection and `vel` strictly from curved RT stroke + Right Stick wrist whip.
 */
export function advancePaddleKinematics(
  paddle,
  dt,
  maxPushSpeed = 9.0,
  rtReach = COURT_LIMITS.maxRtOffset,
  minHeight = COURT_LIMITS.minHeight,
  maxHeight = COURT_LIMITS.fixedHeight + COURT_LIMITS.maxLtHeightLift
) {
  paddle.prevPos = { ...paddle.pos };
  if (!paddle.swingOffset) paddle.swingOffset = { x: 0, y: 0, z: 0 };
  paddle.prevSwingOffset = { ...paddle.swingOffset };
  const prevRtPush = paddle.rtPush;
  const prevYaw = paddle.prevYaw ?? paddle.yaw;
  const prevPitch = paddle.prevPitch ?? paddle.pitch;

  const loH = Math.max(0.04, minHeight);
  const hiH = Math.max(loH, maxHeight);
  paddle.height = clamp(
    paddle.height ?? COURT_LIMITS.fixedHeight,
    loH,
    hiH
  );
  updateAutoRoll(paddle, dt);

  if (paddle.swingCommitTimer > 0) {
    paddle.swingCommitTimer = Math.max(0, paddle.swingCommitTimer - dt);
  }
  const effectiveRtTarget = paddle.swingCommitTimer > 0 ? 1.0 : paddle.rtPushTarget;

  const reach = Math.max(0.05, rtReach);
  const pushAlpha = 1 - Math.exp(-22 * dt);
  const rawDelta = (effectiveRtTarget - paddle.rtPush) * pushAlpha;
  const maxRtDelta = (Math.max(0, maxPushSpeed) / reach) * dt;
  paddle.rtPush += clamp(rawDelta, -maxRtDelta, maxRtDelta);

  if (paddle.swingCommitTimer > 0 && paddle.rtPush >= 0.96 && paddle.rtPushTarget <= 0.01) {
    paddle.swingCommitTimer = 0;
  }

  const basis = computePaddleBasis(paddle);
  const deltaRt = paddle.rtPush - prevRtPush;
  const power = clamp(paddle.powerLevel ?? 0, 0, 1);
  // Lob stays neutral; LT drives add forward topspin brush angle
  const spinCtrl = clamp(
    paddle.spinControl !== undefined && paddle.spinControl !== 0
      ? paddle.spinControl
      : power > 0.35
      ? ((power - 0.35) / 0.65) * 0.45
      : 0,
    -1,
    1
  );

  if (deltaRt > 0) {
    // Trace crisp 3D swing arc along forward normal + topspin brush (LT drives)
    const ds = deltaRt * reach;
    const brushSlope = 0.32 * spinCtrl;
    paddle.swingOffset.x += (basis.normal.x + basis.up0.x * brushSlope) * ds;
    paddle.swingOffset.y += (basis.normal.y + basis.up0.y * brushSlope) * ds;
    paddle.swingOffset.z += (basis.normal.z + basis.up0.z * brushSlope) * ds;
  } else if (deltaRt < 0) {
    // Smoothly retract back to stance origin when RT is released
    if (paddle.rtPush <= 1e-4 || prevRtPush <= 1e-4) {
      paddle.swingOffset = { x: 0, y: 0, z: 0 };
    } else {
      const shrink = clamp(paddle.rtPush / prevRtPush, 0, 1);
      paddle.swingOffset.x *= shrink;
      paddle.swingOffset.y *= shrink;
      paddle.swingOffset.z *= shrink;
    }
  }

  paddle.pos = {
    x: paddle.x + paddle.swingOffset.x,
    y: Math.max(loH, paddle.height + paddle.swingOffset.y),
    z: paddle.side * paddle.zDist + paddle.swingOffset.z,
  };

  clampPaddleAgainstNet(paddle);

  const invDt = dt > 1e-5 ? 1 / dt : 0;
  paddle.geomVel = {
    x: (paddle.pos.x - paddle.prevPos.x) * invDt,
    y: (paddle.pos.y - paddle.prevPos.y) * invDt,
    z: (paddle.pos.z - paddle.prevPos.z) * invDt,
  };

  // Hit/spin velocity strictly from forward RT arc path + topspin brush + active yaw whip (passive retract imparts zero backward push)
  const wristLever = 0.48;
  const isSwinging = paddle.rtPush > 0.02 || effectiveRtTarget > 0.02;
  const retracting = deltaRt < 0 && effectiveRtTarget <= 0.01;
  const dYawRate = (paddle.yaw - prevYaw) * invDt;
  const brushScale = spinCtrl > 0 ? 8.8 : 7.0;
  const upBrushVel = isSwinging && !retracting ? spinCtrl * brushScale * Math.min(1, 0.50 + paddle.rtPush * 1.8) : 0;
  const rightWhip = isSwinging && !retracting ? -dYawRate * wristLever : 0;

  paddle.vel = retracting
    ? { x: 0, y: 0, z: 0 }
    : {
        x: (paddle.swingOffset.x - paddle.prevSwingOffset.x) * invDt + basis.up0.x * upBrushVel + basis.right0.x * rightWhip,
        y: (paddle.swingOffset.y - paddle.prevSwingOffset.y) * invDt + basis.up0.y * upBrushVel + basis.right0.y * rightWhip,
        z: (paddle.swingOffset.z - paddle.prevSwingOffset.z) * invDt + basis.up0.z * upBrushVel + basis.right0.z * rightWhip,
      };

  paddle.prevYaw = paddle.yaw;
  paddle.prevPitch = paddle.pitch;
  paddle.prevRtPush = paddle.rtPush;
}

export class InputManager {
  constructor(canvas) {
    this.canvas = canvas;
    this.sensitivity = 0.8;
    this.deadzone = 0.1;
    this.maxSwingSpeed = 9.0; // m/s cap for RT push interpolation speed
    this.rtPushDistance = COURT_LIMITS.maxRtOffset; // 1.50 m default arc travel along Right Stick curve
    this.maxPitchAngle = (32 * Math.PI) / 180;
    this.maxYawAngle = (15 * Math.PI) / 180;
    this.minAutoHeight = COURT_LIMITS.minHeight;
    this.maxAutoHeight = 3.75;
    this.autoHeightLerpSpeed = 50;

    this.keys = new Set();
    this.mouseNormX = 0.5;
    this.mouseNormY = 0.5;
    this.mouseDx = 0;
    this.mouseDy = 0;
    this.mouseActive = false;
    this.lmbDown = false;
    this.rmbDown = false;
    this.kbServeCharging = false;
    this.kbServeHoldTime = 0;

    this.connectedGamepads = [];
    this.prevStartByPad = [];
    this._bindEvents();
  }

  _bindEvents() {
    window.addEventListener('keydown', (e) => {
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
      if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.code)) {
        e.preventDefault();
        this.mouseActive = false;
      }
      this.keys.add(e.code);
    });

    window.addEventListener('keyup', (e) => {
      this.keys.delete(e.code);
    });

    const viewportEl = this.canvas.parentElement || this.canvas;
    window.addEventListener('mousemove', (e) => {
      if (e.target?.closest?.('#sidebar')) return;
      const rect = this.canvas.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        this.mouseNormX = clamp((e.clientX - rect.left) / rect.width, 0, 1);
        this.mouseNormY = clamp((e.clientY - rect.top) / rect.height, 0, 1);
      }
      this.mouseDx += e.movementX || 0;
      this.mouseDy += e.movementY || 0;
      this.mouseActive = true;
    });

    viewportEl.addEventListener('mousedown', (e) => {
      if (e.target?.closest?.('button, input, select, summary')) return;
      this.mouseActive = true;
      if (e.button === 0) {
        this.lmbDown = true;
      } else if (e.button === 2) {
        this.rmbDown = true;
      }
    });

    window.addEventListener('mouseup', (e) => {
      if (e.button === 0) this.lmbDown = false;
      if (e.button === 2) this.rmbDown = false;
    });

    viewportEl.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  /**
   * Hold Space or Right Mouse Button up to 2.0 s to charge toss height; fires on release.
   * Returns `{ triggered, charge }` where `charge` is in `[0, 1]`.
   */
  consumeServeIntent(dt = 0, canCharge = true) {
    const kbHeld = this.keys.has('Space') || this.rmbDown;
    if (!canCharge) {
      if (!kbHeld) {
        this.kbServeCharging = false;
        this.kbServeHoldTime = 0;
      }
      return { triggered: false, charge: 0 };
    }

    if (kbHeld) {
      if (!this.kbServeCharging) {
        this.kbServeCharging = true;
        this.kbServeHoldTime = 0;
      } else {
        this.kbServeHoldTime = Math.min(2.0, this.kbServeHoldTime + Math.max(0, dt));
      }
      return { triggered: false, charge: clamp(this.kbServeHoldTime / 2.0, 0, 1) };
    }

    if (this.kbServeCharging) {
      const charge = clamp(this.kbServeHoldTime / 2.0, 0, 1);
      this.kbServeCharging = false;
      this.kbServeHoldTime = 0;
      return { triggered: true, charge };
    }
    return { triggered: false, charge: 0 };
  }

  pollGamepads() {
    const pads = navigator.getGamepads ? Array.from(navigator.getGamepads()).filter(Boolean) : [];
    this.connectedGamepads = pads;
    return pads;
  }

  triggerRumble(gamepadIndex = 0, intensity = 0.5, durationMs = 75) {
    const pads = navigator.getGamepads ? navigator.getGamepads() : null;
    const gp = pads?.[gamepadIndex];
    const act = gp?.vibrationActuator;
    if (act && typeof act.playEffect === 'function') {
      const strong = clamp(intensity, 0.08, 1.0);
      const weak = clamp(intensity * 0.75, 0.05, 1.0);
      act.playEffect('dual-rumble', {
        startDelay: 0,
        duration: clamp(durationMs, 25, 220),
        weakMagnitude: weak,
        strongMagnitude: strong,
      }).catch(() => {});
    }
  }

  /**
   * Updates Tennis racket `(x, zDist)` at fixed height + Right Stick `(yaw, pitch)` + `RT` normal push.
   */
  updatePlayerPaddle(paddle, dt, options = {}) {
    const {
      useMouseKb = true,
      gamepadIndex = 0,
      externalPads = null,
      ball = null,
      rallyPhase = 'waiting_serve',
      autoPitch = true,
      autoDepth = false,
    } = options;

    const pads = externalPads || this.pollGamepads();
    const gp = pads[gamepadIndex] || null;
    let serveTriggered = false;
    let serveCharge = 0;
    let restartTriggered = false;

    const dz = this.deadzone;
    const sens = this.sensitivity;
    const maxYaw = this.maxYawAngle;
    const maxPitch = this.maxPitchAngle;
    const sScale = getBallSpeedScale();
    let lsMoveX = 0;
    let lsMoveZ = 0;

    // Auto-match racket height to live ball height clamped within [minAutoHeight, maxAutoHeight] (0.90 m during serve)
    const minH = this.minAutoHeight;
    const maxH = Math.max(minH, this.maxAutoHeight);
    const defaultH = COURT_LIMITS.fixedHeight;
    const isServePhase = rallyPhase === 'waiting_serve' || rallyPhase === 'serve_toss';
    const desiredHeight = !isServePhase && ball && ball.active ? clamp(ball.pos.y, minH, maxH) : defaultH;
    const lerpRate = Math.max(1, this.autoHeightLerpSpeed ?? 16);
    const heightAlpha = 1 - Math.exp(-lerpRate * dt);
    paddle.height = (paddle.height ?? defaultH) + (desiredHeight - (paddle.height ?? defaultH)) * heightAlpha;

    const aimAlpha = 1 - Math.exp(-15 * dt);
    const powerAlpha = 1 - Math.exp(-20 * dt);

    // 1. Read Left Stick / WASD court movement, smoothly interpolated Pure Right Stick Aim, Digital RT swing, Hold-to-Release RB serve, Analog LT speed/height
    if (!gp) {
      this.prevStartByPad[gamepadIndex] = false;
      paddle.rbHoldTime = 0;
      paddle.prevRb = false;
    } else {
      const lx = applyDeadzone(gp.axes[0] || 0, dz);
      const ly = applyDeadzone(gp.axes[1] || 0, dz);
      const rx = applyDeadzone(gp.axes[2] || 0, dz);
      const ry = applyDeadzone(gp.axes[3] || 0, dz);

      const rtVal = gp.buttons[7]?.value ?? 0;
      const rtDigital = Boolean(gp.buttons[7]?.pressed || rtVal > 0.25);
      const ltRaw = gp.buttons[6]?.value ?? (gp.buttons[6]?.pressed ? 1 : 0);
      const ltPower = clamp(applyDeadzone(ltRaw, 0.04), 0, 1);
      const rb = !!gp.buttons[5]?.pressed;
      const startBtn = !!gp.buttons[9]?.pressed;

      if (rallyPhase === 'waiting_serve') {
        if (rb) {
          paddle.rbHoldTime = Math.min(2.0, (paddle.rbHoldTime || 0) + (paddle.prevRb ? Math.max(0, dt) : 0));
        } else if (paddle.prevRb) {
          serveTriggered = true;
          serveCharge = clamp((paddle.rbHoldTime || 0) / 2.0, 0, 1);
          paddle.rbHoldTime = 0;
        }
      } else {
        paddle.rbHoldTime = 0;
      }
      paddle.prevRb = rb;

      if (startBtn && !this.prevStartByPad[gamepadIndex]) {
        restartTriggered = true;
      }
      this.prevStartByPad[gamepadIndex] = startBtn;

      const moveSpeed = 13.5 * sens;
      lsMoveX = lx;
      lsMoveZ = ly;
      paddle.x = clamp(
        paddle.x + paddle.side * lx * moveSpeed * dt,
        COURT_LIMITS.minX,
        COURT_LIMITS.maxX
      );
      if (Math.abs(ly) > 0) {
        paddle.zDist = clamp(
          paddle.zDist + ly * moveSpeed * dt,
          COURT_LIMITS.minZDist,
          COURT_LIMITS.maxZDist
        );
      }

      // Smoothly interpolated pure Right Stick aim (yaw = L/R court angle, depthControl = Short/Deep court target)
      const targetYaw = Math.abs(rx) > 0 ? clamp(rx * maxYaw * sens, -maxYaw, maxYaw) : 0;
      const targetDepth = clamp(-ry, -1, 1);
      paddle.yaw += (targetYaw - paddle.yaw) * aimAlpha;
      paddle.depthControl += (targetDepth - paddle.depthControl) * aimAlpha;

      // LT controls speed/height inversely: 0 = High Lob, 1 = Max-Speed Net-Skimming Drive
      paddle.powerLevel = (paddle.powerLevel ?? 0) + (ltPower - (paddle.powerLevel ?? 0)) * powerAlpha;
      paddle.spinControl = paddle.powerLevel > 0.35 ? ((paddle.powerLevel - 0.35) / 0.65) * 0.45 : 0;
      if (rtDigital && !paddle.prevRtTrigger) {
        paddle.swingCommitTimer = 0.22;
      }
      paddle.prevRtTrigger = rtDigital;
      paddle.rtPushTarget = rtDigital ? 1.0 : 0;
    }

    let autoTargetZDist = null;
    if (useMouseKb && !gp) {
      const kbX = (this.keys.has('KeyD') ? 1 : 0) - (this.keys.has('KeyA') ? 1 : 0);
      const kbZ = (this.keys.has('KeyS') ? 1 : 0) - (this.keys.has('KeyW') ? 1 : 0);
      const moveSpeed = 13.5 * sens;
      if (kbX !== 0 || kbZ !== 0) {
        const kbLen = Math.hypot(kbX, kbZ);
        lsMoveX = kbX / kbLen;
        lsMoveZ = kbZ / kbLen;
      }

      if (kbX !== 0 || kbZ !== 0) {
        paddle.x = clamp(paddle.x + paddle.side * kbX * moveSpeed * dt, COURT_LIMITS.minX, COURT_LIMITS.maxX);
        paddle.zDist = clamp(
          paddle.zDist + kbZ * moveSpeed * dt,
          COURT_LIMITS.minZDist,
          COURT_LIMITS.maxZDist
        );
      }

      if (this.mouseActive) {
        const targetYaw = clamp((this.mouseNormX - 0.5) * 2.0 * maxYaw * sens, -maxYaw, maxYaw);
        const targetDepth = clamp((0.5 - this.mouseNormY) * 2.0, -1, 1);
        paddle.yaw += (targetYaw - paddle.yaw) * aimAlpha;
        paddle.depthControl += (targetDepth - paddle.depthControl) * aimAlpha;
      }

      const arrowX = (this.keys.has('ArrowRight') ? 1 : 0) - (this.keys.has('ArrowLeft') ? 1 : 0);
      const arrowY = (this.keys.has('ArrowUp') ? 1 : 0) - (this.keys.has('ArrowDown') ? 1 : 0);
      if (arrowX !== 0 || arrowY !== 0) {
        this.mouseActive = false;
        paddle.yaw = clamp(paddle.yaw + arrowX * 1.8 * sens * dt, -maxYaw, maxYaw);
        paddle.depthControl = clamp((paddle.depthControl || 0) + arrowY * 2.2 * dt, -1, 1);
      }

      const kbYaw = (this.keys.has('KeyE') ? 1 : 0) - (this.keys.has('KeyQ') ? 1 : 0);
      if (kbYaw !== 0) {
        paddle.yaw = clamp(paddle.yaw + kbYaw * 1.8 * sens * dt, -maxYaw, maxYaw);
      }

      const kbPower = (this.keys.has('ShiftLeft') || this.keys.has('ShiftRight')) ? 1.0 : 0.0;
      paddle.powerLevel = (paddle.powerLevel ?? 0) + (kbPower - (paddle.powerLevel ?? 0)) * powerAlpha;
      paddle.spinControl = paddle.powerLevel > 0.35 ? ((paddle.powerLevel - 0.35) / 0.65) * 0.45 : 0;
      const kbHit = this.lmbDown || this.keys.has('Enter') || this.keys.has('NumpadEnter');
      if (kbHit && !paddle.prevRtTrigger) {
        paddle.swingCommitTimer = 0.22;
      }
      paddle.prevRtTrigger = kbHit;
      paddle.rtPushTarget = kbHit ? 1.0 : 0;
      this.mouseDx = 0;
      this.mouseDy = 0;
    }

    // 2. Automatic Ball-Height & LT Lob-to-Drive Pitch + optional Auto-Depth (~30 Hz intercept cache)
    const power = clamp(paddle.powerLevel ?? 0, 0, 1);
    const aimTarget = computeAimTarget(paddle, rallyPhase);
    const targetZPastNet = aimTarget ? aimTarget.targetZDist : 7.5 * COURT_SCALE;
    let autoTargetPitch = null;
    if (autoPitch || autoDepth) {
      const ballComing = ball && ball.active && paddle.side * ball.vel.z > 0.3 * sScale;
      if (ballComing) {
        paddle.autoThinkTimer -= dt;
        if (paddle.autoThinkTimer <= 0 || !paddle.cachedIntercept) {
          paddle.autoThinkTimer = 0.032;
          paddle.cachedIntercept = findBallIntercept(
            ball,
            paddle.side,
            3.2 / Math.max(0.25, sScale),
            rallyPhase === 'rally_bounced'
          );
        }
        const best = paddle.cachedIntercept;
        if (best && autoDepth) {
          autoTargetZDist = clamp(
            Math.abs(best.pos.z) + 0.15,
            COURT_LIMITS.minZDist,
            COURT_LIMITS.maxZDist
          );
        }
      } else {
        paddle.cachedIntercept = null;
        paddle.autoThinkTimer = 0;
        if (autoDepth) {
          autoTargetZDist = COURT_LIMITS.serveZDist;
        }
      }

      if (autoPitch) {
        const gEff = getEffectiveGravity();
        const minClr = Math.max(0.04, PADDLE.ltMinClearance ?? 0.20);
        const maxClr = Math.max(minClr + 0.02, PADDLE.ltMaxClearance ?? 0.95);
        const activeClear = maxClr * (1 - power) + minClr * power;
        const arcLoftVis = clamp(0.08 + activeClear * 0.14, 0.08, maxPitch);
        if (isServePhase) {
          const serveMult = PADDLE.serveForceMultiplier || 1.0;
          const estServeSpd = Math.max(
            6.0,
            Math.min(
              PADDLE.maxBallSpeed * serveMult,
              Math.max(4.0, this.maxSwingSpeed) * serveMult * (1 + PADDLE.restitution)
            )
          );
          const zDistNow = Math.max(2.0, paddle.zDist);
          const tNet = zDistNow / (estServeSpd * 0.96);
          const tTarget = (zDistNow + targetZPastNet) / (estServeSpd * 0.92);
          const hServe = paddle.height ?? defaultH;
          const vyNet = (NET.topY + activeClear - hServe + 0.5 * gEff * tNet * tNet) / tNet;
          const vyLand = (BALL.radius - hServe + 0.5 * gEff * tTarget * tTarget) / tTarget;
          const vyReq = Math.max(vyNet, vyLand);
          const driveVisPitch = clamp(Math.atan2(vyReq, estServeSpd), -maxPitch, maxPitch);
          autoTargetPitch = clamp(arcLoftVis * (1 - power) + driveVisPitch * power, -maxPitch, maxPitch);
        } else {
          const smp = paddle.cachedIntercept || (ball && ball.active ? { pos: ball.pos, vel: ball.vel, spin: ball.spin } : null);
          if (smp) {
            const vInZ = Math.max(0, paddle.side * (smp.vel?.z || 0));
            const estSwing = Math.max(3.0, this.maxSwingSpeed);
            const rawEstOut = PADDLE.restitution * vInZ + (1 + PADDLE.restitution) * estSwing * 0.90;
            const estVzOut = clamp(rawEstOut, 6.0, Math.max(6.0, PADDLE.maxBallSpeed * (1.0 + 0.6 * power)));
            const distToNet = Math.max(1.2, Math.abs(smp.pos.z));
            const tNet = Math.max(0.12, distToNet / (estVzOut * 0.94));
            const tTarget = Math.max(tNet + 0.12, (distToNet + targetZPastNet) / (estVzOut * 0.90));
            const vyNet = (NET.topY + Math.min(1.6, activeClear) - smp.pos.y + 0.5 * gEff * tNet * tNet) / tNet;
            const vyLand = (BALL.radius - smp.pos.y + 0.5 * gEff * tTarget * tTarget) / tTarget;
            const vyReq = Math.max(vyNet, vyLand);
            const pitchGain = Math.max(6.0, estVzOut * 0.85);
            let driveVisPitch = (vyReq - 0.72 * (smp.vel?.y || 0)) / pitchGain;
            driveVisPitch -= clamp(paddle.side * (smp.spin?.x || 0) * 0.0005, -0.10, 0.12);
            const blended = arcLoftVis * (1 - power) + driveVisPitch * power;
            // Compensate ball height smoothly so low ground balls visually open upward more than shoulder-high balls
            const heightPitchBias = clamp((0.95 - smp.pos.y) * 0.16, -0.14, 0.24);
            autoTargetPitch = clamp(blended + heightPitchBias, -maxPitch, maxPitch);
          } else {
            autoTargetPitch = clamp(arcLoftVis * (1 - power) + 0.08 * power, -maxPitch, maxPitch);
          }
        }
      }
    }

    if (autoDepth && autoTargetZDist !== null && !gp && !(useMouseKb && (this.keys.has('KeyW') || this.keys.has('KeyS')))) {
      paddle.zDist += (autoTargetZDist - paddle.zDist) * (1 - Math.exp(-8 * dt));
    }
    if (autoPitch && autoTargetPitch !== null) {
      paddle.pitch += (autoTargetPitch - paddle.pitch) * (1 - Math.exp(-22 * dt));
    }

    if (!paddle.lsMove) paddle.lsMove = { x: 0, z: 0 };
    const lsAlpha = 1 - Math.exp(-16 * dt);
    paddle.lsMove.x += (lsMoveX - paddle.lsMove.x) * lsAlpha;
    paddle.lsMove.z += (lsMoveZ - paddle.lsMove.z) * lsAlpha;

    const effMinH = isServePhase ? Math.min(minH, defaultH) : minH;
    const effMaxH = isServePhase ? Math.max(maxH, defaultH) : maxH;
    advancePaddleKinematics(paddle, dt, this.maxSwingSpeed, this.rtPushDistance, effMinH, effMaxH);
    paddle.aimTarget = computeAimTarget(paddle, rallyPhase);
    return { serveTriggered, serveCharge, restartTriggered };
  }
}
