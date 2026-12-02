// Tactical 3D Tennis Bot:
// - Moves its visual racket realistically to intercept the ball (using clamped height 0.90 .. 1.90 m)
// - Angles visual racket (yaw, pitch) & forward RT punch directly along the outgoing projectile trajectory
// - Calculates exact projectile motion (gravity + Magnus + air drag + net clearance) to hit court targets
// - Difficulty controls miss rate, out rate, pace, and trajectory randomization (Pro = 0% miss, 0% out)

import {
  BALL,
  COURT,
  COURT_SCALE,
  NET,
  PADDLE,
  PHYSICS_DT,
  stepBallSubstep,
  solveProjectileToTarget,
  findBallIntercept,
  predictTrajectory,
  getEffectiveGravity,
  getBallSpeedScale,
} from './physics.js';
import { COURT_LIMITS, advancePaddleKinematics } from './input.js';

const DIFFICULTY_CONFIG = {
  easy: {
    moveSpeed: 7.8 * COURT_SCALE,
    missChance: 0.22,
    outChance: 0.16,
    minLt: 0.15,
    maxLt: 0.50,
    minSpeedRatio: 0.58,
    maxSpeedRatio: 0.76,
    maxTargetX: 2.45 * COURT_SCALE,
    minTargetZ: 5.4 * COURT_SCALE,
    maxTargetZ: 8.6 * COURT_SCALE,
    maxSpin: 75,
    lobChance: 0.05,
    serveSpeedRatio: 0.74,
  },
  medium: {
    moveSpeed: 10.8 * COURT_SCALE,
    missChance: 0.10,
    outChance: 0.08,
    minLt: 0.30,
    maxLt: 0.72,
    minSpeedRatio: 0.68,
    maxSpeedRatio: 0.87,
    maxTargetX: 3.15 * COURT_SCALE,
    minTargetZ: 4.8 * COURT_SCALE,
    maxTargetZ: 9.6 * COURT_SCALE,
    maxSpin: 145,
    lobChance: 0.12,
    serveSpeedRatio: 0.83,
  },
  hard: {
    moveSpeed: 14.2 * COURT_SCALE,
    missChance: 0.03,
    outChance: 0.03,
    minLt: 0.48,
    maxLt: 0.88,
    minSpeedRatio: 0.76,
    maxSpeedRatio: 0.94,
    maxTargetX: 3.58 * COURT_SCALE,
    minTargetZ: 4.0 * COURT_SCALE,
    maxTargetZ: 10.5 * COURT_SCALE,
    maxSpin: 215,
    lobChance: 0.18,
    serveSpeedRatio: 0.90,
  },
  pro: {
    moveSpeed: 22.0 * COURT_SCALE,
    missChance: 0.0, // Highest difficulty never misses a reachable shot
    outChance: 0.0,  // Zero outs — maximum precision & shot randomization
    minLt: 0.58,
    maxLt: 0.98,
    minSpeedRatio: 0.74,
    maxSpeedRatio: 0.97,
    maxTargetX: 3.75 * COURT_SCALE,
    minTargetZ: 3.4 * COURT_SCALE,
    maxTargetZ: 10.9 * COURT_SCALE,
    maxSpin: 275,
    lobChance: 0.22,
    serveSpeedRatio: 0.95,
  },
};

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function randRange(lo, hi) {
  return lo + Math.random() * (hi - lo);
}

function moveTowards(cur, target, maxStep) {
  const diff = target - cur;
  if (Math.abs(diff) <= maxStep) return target;
  return cur + Math.sign(diff) * maxStep;
}

export class BotPlayer {
  constructor(difficulty = 'medium', playerIndex = 1) {
    this.difficulty = difficulty;
    this.playerIndex = playerIndex === 0 ? 0 : 1;
    this.side = this.playerIndex === 0 ? 1 : -1;
    this.oppSide = -this.side;
    this.reset();
  }

  setPlayerIndex(playerIndex) {
    const idx = playerIndex === 0 ? 0 : 1;
    if (this.playerIndex !== idx) {
      this.playerIndex = idx;
      this.side = idx === 0 ? 1 : -1;
      this.oppSide = -this.side;
      this.reset();
    }
  }

  setDifficulty(diff) {
    if (DIFFICULTY_CONFIG[diff]) this.difficulty = diff;
  }

  reset() {
    this.targetX = 0;
    this.targetZDist = 11.2 * COURT_SCALE;
    this.targetHeight = COURT_LIMITS.fixedHeight;
    this.targetYaw = 0;
    this.targetPitch = 0.08;
    this.serveTimer = 0;
    this.swingCooldown = 0;
    this.pushTimer = 0;
    this.wasBallComing = false;
    this.activePlan = null;
    this.servePlan = null;
  }

  /**
   * Computes exact projectile `(vel, spin)` from `(bx, by, bz)` to land at `(tx, tz)` on Player 1's side,
   * accounting for effective gravity, Magnus curve, air drag, and 0.914 m net clearance.
   */
  _computeProjectileShot(startPos, targetX, targetZ, opts) {
    const {
      speedRatio = 0.85,
      powerLevel = 0.5,
      spinX = 0,
      spinY = 0,
      maxYaw = COURT_LIMITS.maxYaw,
      maxPitch = COURT_LIMITS.maxPitch,
    } = opts;

    const maxSpd = PADDLE.maxBallSpeed;

    if (maxSpd <= 0.05) {
      return {
        vel: { x: 0, y: 0, z: 0 },
        spin: { x: 0, y: 0, z: 0 },
        yaw: 0,
        pitch: 0,
      };
    }

    const travelZ = Math.max(2.0, Math.abs(startPos.z) + Math.abs(targetZ));
    const maxOffsetFromYaw = travelZ * Math.tan(Math.max(0.05, maxYaw));
    const clampedTargetX = clamp(targetX, startPos.x - maxOffsetFromYaw, startPos.x + maxOffsetFromYaw);

    const spin = { x: spinX, y: spinY, z: 0 };
    const vel = solveProjectileToTarget(
      startPos,
      clampedTargetX,
      targetZ,
      spin,
      clamp(powerLevel, 0, 1),
      this.side,
      maxSpd,
      maxSpd * clamp(speedRatio, 0.45, 0.98)
    );

    const horiz = Math.max(0.4, Math.hypot(vel.x, vel.z));
    const yaw = clamp(Math.atan2(this.side * vel.x, Math.max(0.4, -this.side * vel.z)), -maxYaw, maxYaw);
    const pitch = clamp(Math.atan2(vel.y, horiz), -maxPitch, maxPitch);

    return {
      vel,
      spin,
      yaw,
      pitch,
    };
  }

  /**
   * Finds optimal intercept point inside Bot's court (taking ultra-deep bounces on the rise
   * so Pro never lets baseline balls drop unreachably behind zDist = 14.5).
   */
  _pickBotIntercept(ball, alreadyBounced, noOutPractice = false) {
    const sScale = getBallSpeedScale();
    const maxReachY = COURT_LIMITS.fixedHeight + COURT_LIMITS.maxLtHeightLift;
    const pred = predictTrajectory(ball, 3.8 / Math.max(0.25, sScale), this.side, alreadyBounced);

    let bestApex = null;
    let bestApexY = -1;
    let firstPlayable = null;

    const maxZSide = noOutPractice ? COURT.halfLength + 13.5 : COURT.halfLength + 2.8;
    const minY = noOutPractice ? 0.16 : 0.38;
    for (const smp of pred.samples) {
      if (!smp.postBounce) continue;
      const zSide = smp.pos.z * this.side;
      if (zSide >= 1.1 && zSide <= maxZSide && smp.pos.y >= minY && smp.pos.y <= maxReachY) {
        if (!firstPlayable) firstPlayable = smp;
        if (smp.vel.y <= 0.45 && smp.pos.y >= 0.62) {
          return smp;
        }
        if (smp.pos.y > bestApexY) {
          bestApexY = smp.pos.y;
          bestApex = smp;
        }
      }
    }

    if (bestApex) return bestApex;
    if (firstPlayable) return firstPlayable;

    // In No Out practice mode, intercept fast/deep shots on the fly anywhere on opponent's half before they exit
    if (noOutPractice) {
      let bestVolley = null;
      for (const smp of pred.samples) {
        const zSide = smp.pos.z * this.side;
        if (zSide >= 1.1 && zSide <= maxZSide && smp.pos.y >= minY && smp.pos.y <= maxReachY) {
          bestVolley = smp;
          if (zSide >= 6.0 * COURT_SCALE) break;
        }
      }
      if (bestVolley) return { ...bestVolley, isVolley: true };
    }

    return findBallIntercept(ball, this.side, 3.5 / Math.max(0.25, sScale), alreadyBounced, maxReachY);
  }

  _buildRallyPlan(ball, opponentPaddle, cfg, alreadyBounced, noOutPractice = false, maxYaw = COURT_LIMITS.maxYaw, maxPitch = COURT_LIMITS.maxPitch) {
    const sScale = getBallSpeedScale();
    const best = this._pickBotIntercept(ball, alreadyBounced, noOutPractice);
    if (!best) return null;

    const willMiss = noOutPractice ? false : Math.random() < cfg.missChance;
    const willOut = !willMiss && Math.random() < cfg.outChance;

    const bx = noOutPractice
      ? clamp(best.pos.x, -COURT.doublesHalfWidth - 9.0, COURT.doublesHalfWidth + 9.0)
      : clamp(best.pos.x, -COURT.doublesHalfWidth + 0.25, COURT.doublesHalfWidth - 0.25);
    const by = clamp(best.pos.y, noOutPractice ? 0.20 : 0.48, COURT_LIMITS.fixedHeight + COURT_LIMITS.maxLtHeightLift);
    const bz = noOutPractice
      ? this.side * clamp(best.pos.z * this.side, 1.2, COURT.halfLength + 13.5)
      : this.side * clamp(best.pos.z * this.side, 1.2, COURT.halfLength + 2.6);

    // Choose randomized tactical target inside opponent's singles court (or slightly out if willOut)
    const oppX = opponentPaddle ? opponentPaddle.x : 0;
    const oppZ = opponentPaddle ? opponentPaddle.pos.z : this.oppSide * COURT.halfLength;

    let targetX;
    let targetZDist;
    if (willOut) {
      if (Math.random() < 0.5) {
        const sideSign = Math.random() < 0.5 ? -1 : 1;
        targetX = sideSign * (COURT.halfWidth + randRange(0.35, 1.15)); // slightly wide outside singles sideline
        targetZDist = randRange(5.5 * COURT_SCALE, 10.5 * COURT_SCALE);
      } else {
        targetX = randRange(-3.2 * COURT_SCALE, 3.2 * COURT_SCALE);
        targetZDist = COURT.halfLength + randRange(0.55, 1.8); // slightly long past baseline
      }
    } else {
      const goAwayFromOpp = Math.random() < (this.difficulty === 'pro' ? 0.72 : 0.62);
      if (goAwayFromOpp && Math.abs(oppX) > 0.3) {
        const awaySign = oppX > 0 ? -1 : 1;
        targetX = awaySign * randRange(1.4 * COURT_SCALE, cfg.maxTargetX);
      } else {
        targetX = randRange(-cfg.maxTargetX, cfg.maxTargetX);
      }
      if (oppZ * this.oppSide < 6.5 * COURT_SCALE && Math.random() < cfg.lobChance * 2.2) {
        targetZDist = randRange(Math.max(8.5 * COURT_SCALE, cfg.maxTargetZ - 2.0 * COURT_SCALE), cfg.maxTargetZ);
      } else {
        targetZDist = randRange(cfg.minTargetZ, cfg.maxTargetZ);
      }
    }
    const targetZ = this.oppSide * targetZDist;

    const isLob = !willOut && Math.random() < cfg.lobChance;
    const speedRatio = randRange(cfg.minSpeedRatio, cfg.maxSpeedRatio);
    const powerLevel = isLob
      ? randRange(cfg.minLt, cfg.minLt + (cfg.maxLt - cfg.minLt) * 0.35)
      : randRange(cfg.minLt, cfg.maxLt);

    let spinX = 0;
    let spinY = 0;
    const spinRoll = Math.random();
    if (isLob || spinRoll < 0.46) {
      spinX = randRange(cfg.maxSpin * 0.35, cfg.maxSpin) * sScale * -this.side; // topspin dips ball downward
    } else if (spinRoll < 0.78) {
      spinX = -randRange(cfg.maxSpin * 0.25, cfg.maxSpin * 0.75) * sScale * -this.side; // slice/backspin
    }
    if (Math.random() < 0.55) {
      spinY = (Math.random() < 0.5 ? -1 : 1) * randRange(cfg.maxSpin * 0.2, cfg.maxSpin * 0.7) * sScale;
    }

    const shot = this._computeProjectileShot(
      { x: bx, y: by, z: bz },
      targetX,
      targetZ,
      { speedRatio, powerLevel, spinX, spinY, maxYaw, maxPitch }
    );

    const missOffsetX = willMiss ? (bx >= 0 ? -0.68 : 0.68) : 0;

    return {
      interceptPos: { x: bx, y: by, z: bz },
      visualX: noOutPractice ? bx : clamp(bx + missOffsetX, COURT_LIMITS.minX, COURT_LIMITS.maxX),
      visualZDist: clamp(
        Math.abs(bz) + 0.14,
        COURT_LIMITS.minZDist,
        noOutPractice ? COURT.halfLength + 13.5 : COURT_LIMITS.maxZDist
      ),
      visualHeight: clamp(
        by,
        noOutPractice ? COURT_LIMITS.minHeight : COURT_LIMITS.fixedHeight,
        COURT_LIMITS.fixedHeight + COURT_LIMITS.maxLtHeightLift
      ),
      shot,
      willMiss,
      willOut,
      isVolley: Boolean(best.isVolley),
      swung: false,
      hitApplied: false,
    };
  }

  _buildServePlan(opponentPaddle, cfg, maxYaw = COURT_LIMITS.maxYaw, maxPitch = COURT_LIMITS.maxPitch) {
    const sScale = getBallSpeedScale();
    const willOut = Math.random() < cfg.outChance * 0.75; // occasional fault on lower difficulties, 0 on Pro
    const serveX = (Math.random() < 0.5 ? 1 : -1) * randRange(0.8 * COURT_SCALE, 2.2 * COURT_SCALE);
    const serveZ = this.side * COURT_LIMITS.serveZDist;
    const oppX = opponentPaddle ? opponentPaddle.x : 0;
    const awaySign = oppX > 0.2 ? -1 : oppX < -0.2 ? 1 : (serveX > 0 ? -1 : 1);

    const targetX = willOut
      ? awaySign * (COURT.halfWidth + randRange(0.3, 0.9))
      : awaySign * randRange(0.75 * COURT_SCALE, Math.min(COURT.halfWidth - 0.6, cfg.maxTargetX));
    const targetZDist = willOut && Math.random() < 0.5
      ? COURT.serviceLineZ + randRange(0.4, 1.8) // serve past service line
      : randRange(2.1 * COURT_SCALE, COURT.serviceLineZ - 0.75); // legal singles service box
    const targetZ = this.oppSide * targetZDist;

    const spinX = randRange(cfg.maxSpin * 0.2, cfg.maxSpin * 0.65) * sScale * -this.side;
    const spinY = awaySign * randRange(0, cfg.maxSpin * 0.45) * sScale;

    const shot = this._computeProjectileShot(
      { x: serveX, y: COURT_LIMITS.fixedHeight + 0.08, z: serveZ - this.side * 0.30 },
      targetX,
      targetZ,
      {
        speedRatio: cfg.serveSpeedRatio,
        powerLevel: randRange(Math.max(0.55, cfg.minLt), cfg.maxLt),
        spinX,
        spinY,
        maxYaw,
        maxPitch,
      }
    );

    return {
      serveX,
      serveZ,
      shot,
    };
  }

  update(paddle, ball, opponentPaddle, rallyPhase, serverIndex, dt, opts = {}) {
    const {
      noOutPractice = false,
      playerMoveSpeed = 10.8,
      autoHeightLerpSpeed = 50,
      maxYawAngle = COURT_LIMITS.maxYaw,
      maxPitchAngle = COURT_LIMITS.maxPitch,
    } = opts;
    const cfg = DIFFICULTY_CONFIG[this.difficulty] || DIFFICULTY_CONFIG.medium;
    const maxAxisSpeed = noOutPractice ? Math.max(playerMoveSpeed, 18.0 * COURT_SCALE) : playerMoveSpeed;
    this.swingCooldown = Math.max(0, this.swingCooldown - dt);
    if (this.pushTimer > 0) {
      this.pushTimer -= dt;
      if (this.pushTimer <= 0) {
        paddle.rtPushTarget = 0;
      }
    }

    const sScale = getBallSpeedScale();

    // 1. Handle Bot Serve
    if (rallyPhase === 'waiting_serve' && serverIndex === this.playerIndex) {
      this.activePlan = null;
      if (!this.servePlan) {
        this.servePlan = this._buildServePlan(opponentPaddle, cfg, maxYawAngle, maxPitchAngle);
      }
      this.serveTimer += dt;
      this.targetX = this.servePlan.serveX;
      this.targetZDist = COURT_LIMITS.serveZDist;
      this.targetHeight = COURT_LIMITS.fixedHeight;
      this.targetYaw = this.servePlan.shot.yaw;
      this.targetPitch = this.servePlan.shot.pitch;
      paddle.rtPushTarget = 0;
      this._movePaddle(paddle, maxAxisSpeed, maxAxisSpeed, dt, autoHeightLerpSpeed);
      advancePaddleKinematics(paddle, dt, 8.0, 0.65);

      if (this.serveTimer >= 0.72) {
        this.serveTimer = 0;
        return { requestServeToss: true };
      }
      return {};
    }

    if (rallyPhase === 'serve_toss' && serverIndex === this.playerIndex) {
      if (!this.servePlan) {
        this.servePlan = this._buildServePlan(opponentPaddle, cfg, maxYawAngle, maxPitchAngle);
      }
      this.serveTimer += dt;
      const plan = this.servePlan;
      this.targetX = clamp(ball.pos.x, COURT_LIMITS.minX, COURT_LIMITS.maxX);
      this.targetZDist = clamp(Math.abs(ball.pos.z) + 0.22, COURT_LIMITS.minZDist, COURT_LIMITS.maxZDist);
      this.targetHeight = COURT_LIMITS.fixedHeight;
      this.targetYaw = plan.shot.yaw;
      this.targetPitch = plan.shot.pitch;
      this._movePaddle(paddle, maxAxisSpeed, maxAxisSpeed, dt, autoHeightLerpSpeed);

      const inStrikeWindow =
        ball.active &&
        ball.vel.y < 0.7 * sScale &&
        ball.pos.y <= COURT_LIMITS.fixedHeight + 0.16 &&
        ball.pos.y >= COURT_LIMITS.fixedHeight - 0.18;

      if ((inStrikeWindow || this.serveTimer >= 0.68 / Math.max(0.3, sScale)) && this.swingCooldown <= 0) {
        paddle.yaw = plan.shot.yaw;
        paddle.pitch = plan.shot.pitch;
        paddle.rtPushTarget = 0.88;
        this.pushTimer = 0.20;
        this.swingCooldown = 0.55 / Math.max(0.3, sScale);
        advancePaddleKinematics(paddle, dt, 8.0, 0.65);

        // Impart exact projectile serve velocity + spin
        ball.vel = { ...plan.shot.vel };
        ball.spin = { ...plan.shot.spin };
        ball.hitCooldown = [0, 0];
        ball.hitCooldown[this.playerIndex] = 0.28;
        this.servePlan = null;

        const speed = Math.hypot(ball.vel.x, ball.vel.y, ball.vel.z);
        const spinMag = Math.hypot(ball.spin.x, ball.spin.y, ball.spin.z);
        return { shotHit: true, isServe: true, speed, spinMag };
      }

      advancePaddleKinematics(paddle, dt);
      return {};
    }

    this.serveTimer = 0;
    this.servePlan = null;

    // 2. Rally & Serve-Return Trajectory Planning + Visual Racket Alignment
    const ballComing = ball.active && ball.vel.z * this.side > 0.45 * sScale;
    const alreadyBounced = rallyPhase === 'rally_bounced' || rallyPhase === 'serve_bounced';

    if (ballComing && !this.wasBallComing) {
      this.activePlan = this._buildRallyPlan(ball, opponentPaddle, cfg, alreadyBounced, noOutPractice, maxYawAngle, maxPitchAngle);
    }
    this.wasBallComing = ballComing;

    // Re-refine once immediately after the ball actually bounces on Bot's side so court friction/spin is exact
    if (ballComing && alreadyBounced && (!this.activePlan || !this.activePlan.postBounceRefined)) {
      const refined = this._buildRallyPlan(ball, opponentPaddle, cfg, true, noOutPractice, maxYawAngle, maxPitchAngle);
      if (refined) {
        if (this.activePlan) {
          refined.willMiss = this.activePlan.willMiss;
          refined.willOut = this.activePlan.willOut;
          refined.visualX = refined.willMiss
            ? clamp(refined.interceptPos.x + (refined.interceptPos.x >= 0 ? -0.68 : 0.68), COURT_LIMITS.minX, COURT_LIMITS.maxX)
            : refined.interceptPos.x;
        }
        refined.postBounceRefined = true;
        this.activePlan = refined;
      }
    }

    if (ballComing && this.activePlan) {
      const plan = this.activePlan;
      this.targetX = plan.visualX;
      this.targetZDist = plan.visualZDist;
      this.targetHeight = plan.visualHeight;
      this.targetYaw = plan.shot.yaw;
      this.targetPitch = plan.shot.pitch;

      const dz = (plan.interceptPos.z - ball.pos.z) * this.side;
      const tToContact = Math.max(0.06, dz / Math.max(0.5, ball.vel.z * this.side));
      const speedX = Math.min(maxAxisSpeed, Math.abs(this.targetX - paddle.x) / tToContact);
      const speedZ = Math.min(maxAxisSpeed, Math.abs(this.targetZDist - paddle.zDist) / tToContact);
      this._movePaddle(paddle, speedX, speedZ, dt, autoHeightLerpSpeed);

      // Trigger visual swing punch just before ball reaches contact plane
      if (!plan.swung && this.swingCooldown <= 0 && (tToContact <= 0.08 || dz <= 0.45)) {
        paddle.rtPushTarget = clamp(
          Math.hypot(plan.shot.vel.x, plan.shot.vel.y, plan.shot.vel.z) / Math.max(1, PADDLE.maxBallSpeed),
          0.45,
          0.92
        );
        this.pushTimer = 0.20;
        plan.swung = true;
      }

      // Apply exact projectile shot cleanly once ball passes/reaches the intercept plane
      const canLegallyStrike =
        (alreadyBounced || (noOutPractice && plan.isVolley)) &&
        !plan.hitApplied &&
        !plan.willMiss &&
        ball.pos.z * this.side > 0.5 &&
        this.swingCooldown <= 0 &&
        ball.pos.z * this.side >= plan.interceptPos.z * this.side - 0.14;

      if (canLegallyStrike) {
        const dx = Math.abs(ball.pos.x - paddle.x);
        const reachable = noOutPractice || dx < 1.15;
        if (reachable) {
          plan.hitApplied = true;
          this.swingCooldown = 0.36;
          paddle.yaw = plan.shot.yaw;
          paddle.pitch = plan.shot.pitch;
          advancePaddleKinematics(paddle, dt, 8.0, 0.65);

          // Impart true physics trajectory cleanly from the calibrated contact point
          ball.pos = {
            x: plan.interceptPos.x,
            y: plan.interceptPos.y,
            z: plan.interceptPos.z,
          };
          ball.vel = { ...plan.shot.vel };
          ball.spin = { ...plan.shot.spin };
          ball.hitCooldown = [0, 0];
          ball.hitCooldown[this.playerIndex] = 0.28;
          this.activePlan = null;

          const speed = Math.hypot(ball.vel.x, ball.vel.y, ball.vel.z);
          const spinMag = Math.hypot(ball.spin.x, ball.spin.y, ball.spin.z);
          return { shotHit: true, isServe: false, speed, spinMag };
        }
      }

      advancePaddleKinematics(paddle, dt);
      return {};
    }

    if (!ballComing && this.pushTimer <= 0) {
      this.activePlan = null;
      this.targetX = 0;
      this.targetZDist = 11.2 * COURT_SCALE;
      this.targetHeight = COURT_LIMITS.fixedHeight;
      this.targetYaw = 0;
      this.targetPitch = 0.08;
    }

    this._movePaddle(paddle, maxAxisSpeed * 0.72, maxAxisSpeed * 0.72, dt, autoHeightLerpSpeed);
    advancePaddleKinematics(paddle, dt, 8.0, 0.65);
    return {};
  }

  _movePaddle(paddle, speedX, speedZ, dt, heightLerpSpeed = 50) {
    paddle.x = moveTowards(paddle.x, this.targetX, speedX * dt);
    paddle.zDist = moveTowards(paddle.zDist, this.targetZDist, speedZ * dt);
    const hAlpha = 1 - Math.exp(-Math.max(1, heightLerpSpeed) * dt);
    const curH = paddle.height ?? COURT_LIMITS.fixedHeight;
    paddle.height = curH + (this.targetHeight - curH) * hAlpha;
    const rotK = 1 - Math.exp(-18 * dt);
    paddle.yaw += (this.targetYaw - paddle.yaw) * rotK;
    paddle.pitch += (this.targetPitch - paddle.pitch) * rotK;
  }
}
