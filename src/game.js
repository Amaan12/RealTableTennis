// Main Tennis game loop, ITF rules (0/15/30/40/Ad, 1st/2nd serve, volleys), HUD, and P2P sync.

import {
  COURT,
  COURT_SCALE,
  BALL,
  PADDLE,
  PHYSICS_DT,
  createBallState,
  stepBallSubstep,
  computePaddleBasis,
  predictNextBounce,
  setPaddleRestitution,
  setMaxBallSpeed,
  setPaddleForceMultiplier,
  setServeForceMultiplier,
  setLtClearanceRange,
  setBallRadius,
  getEffectiveGravity,
  getBallSpeedScale,
} from './physics.js';
import {
  COURT_LIMITS,
  createPaddleState,
  InputManager,
  advancePaddleKinematics,
  computeAimTarget,
} from './input.js';
import { SceneRenderer } from './render.js';
import { SoundEngine } from './audio.js';
import { BotPlayer } from './bot.js';
import {
  P2PNetwork,
  NET_CFG,
  WS_RELAY_CMD,
  buildInviteUrl,
  getLaunchParamsFromUrl,
  getSavedIceJson,
  saveIceJson,
  getForceTurnRelay,
  setForceTurnRelay,
  sanitizeRoomCode,
} from './net.js';

const TENNIS_POINT_NAMES = ['0', '15', '30', '40'];

export function formatTennisScore(p0, p1) {
  if (p0 >= 3 && p1 >= 3) {
    if (p0 === p1) return ['40', '40'];
    return p0 > p1 ? ['AD', '40'] : ['40', 'AD'];
  }
  return [TENNIS_POINT_NAMES[p0] || '40', TENNIS_POINT_NAMES[p1] || '40'];
}

export function evaluateGameWin(p0, p1) {
  if ((p0 >= 4 || p1 >= 4) && Math.abs(p0 - p1) >= 2) {
    return p0 > p1 ? 0 : 1;
  }
  return -1;
}

export function evaluateSetWin(g0, g1, gamesToWin, isInfinite = false) {
  if (isInfinite) return false;
  if (g0 < gamesToWin && g1 < gamesToWin) return false;
  return gamesToWin <= 3 ? Math.abs(g0 - g1) >= 1 : Math.abs(g0 - g1) >= 2 || g0 >= 7 || g1 >= 7;
}

class TennisGame {
  constructor() {
    this.dom = this._grabDom();
    this.renderer = new SceneRenderer(this.dom.canvas);
    this.input = new InputManager(this.dom.canvas);
    this.audio = new SoundEngine();
    this.bot = new BotPlayer('medium', 1);
    this.playerBot = new BotPlayer('medium', 0);
    this.autoPlayerBot = false;
    this._capsLockPresses = [];
    this.net = new P2PNetwork({
      onStatus: (status) => this._updateNetStatus(status),
      onPing: (ms) => this._updatePing(ms),
      onRemotePose: (pkt) => this._applyRemotePose(pkt),
      onSnapshot: (snap) => this._applySnapshot(snap),
      onReliableMessage: (msg) => this._handleReliableMessage(msg),
      onGuestHello: (_peerId, data) => this._onGuestHello(data),
      onWelcome: (data) => this._onWelcome(data),
      onConnected: (role) => this._onP2PConnected(role),
      onDisconnected: (reason) => this._onP2PDisconnected(reason),
      onTrafficRate: (stats) => this._updateTrafficRate(stats),
    });

    this.mode = 'bot'; // 'bot' | 'online'
    this.cameraPreset = 'custom';
    this.customCamera = { height: 5.50, forward: -6.0, pitch: -25, fov: 50 };
    this.gamesToWin = 6;
    this.infiniteMatch = false;
    this.servePractice = false;
    this.shotPractice = false;
    this.noOutPractice = false;
    this.autoPitch = true;
    this.autoDepth = false;
    this.showBounceIndicator = false;
    this.practiceReturnCount = 0;
    this.localPlayerIndex = 0;
    this.remoteName = 'OPP';

    this.paddles = [createPaddleState(1), createPaddleState(-1)];
    this.ball = createBallState();

    this.remoteTargetPose = null;
    this.poseSendAccum = 0;
    this.snapAccum = 0;
    this.snapSeq = 0;
    this.hitSeq = 0;
    this.remoteLastHitSeq = 0;
    this.unackedGuestHitSeq = 0;
    this.unackedHitAtMs = 0;
    this._dualRangeSyncs = [];

    this.match = {
      games: [0, 0],
      points: [0, 0],
      serverIndex: 0,
      serveFaults: 0,
      matchOver: false,
      winner: -1,
    };

    // Rally phases: 'waiting_serve' | 'serve_toss' | 'serve_in_flight' | 'serve_bounced' | 'rally_in_flight' | 'rally_bounced' | 'point_pause'
    this.rallyPhase = 'waiting_serve';
    this.lastHitter = 0;
    this.expectingSide = -1;
    this.serveTouchedNet = false;
    this.pointPauseTimer = 0;
    this.serveTossTimer = 0;
    this.calloutTimer = 0;

    this.physicsAccum = 0;
    this.lastFrameTime = performance.now();
    this._landingPredTimer = 0;
    this._landingPred = null;

    this._bindUI();
    this.resetMatch();
    this._loop(this.lastFrameTime);
  }

  _grabDom() {
    const id = (s) => document.getElementById(s);
    return {
      app: id('app'),
      sidebar: id('sidebar'),
      sidebarToggle: id('sidebarToggle'),
      expandSidebarBtn: id('expandSidebarBtn'),
      viewport: id('viewport'),
      canvas: id('gameCanvas'),
      modeSelector: id('modeSelector'),
      botPanel: id('botPanel'),
      difficultySelector: id('difficultySelector'),
      onlinePanel: id('onlinePanel'),
      callsignInput: id('callsignInput'),
      relaySelect: id('relaySelect'),
      wsRelayBox: id('wsRelayBox'),
      copyWsCmdBtn: id('copyWsCmdBtn'),
      wsCmdText: id('wsCmdText'),
      wsUrlInput: id('wsUrlInput'),
      iceBtn: id('iceBtn'),
      iceDrawer: id('iceDrawer'),
      iceTextarea: id('iceTextarea'),
      iceMsg: id('iceMsg'),
      iceSaveBtn: id('iceSaveBtn'),
      forceTurnRow: id('forceTurnRow'),
      forceTurnToggle: id('forceTurnToggle'),
      pingSimSlider: id('pingSimSlider'),
      pingSimVal: id('pingSimVal'),
      lobbyControls: id('lobbyControls'),
      hostRoomBtn: id('hostRoomBtn'),
      joinRoomBtn: id('joinRoomBtn'),
      roomCodeInput: id('roomCodeInput'),
      roomActiveBox: id('roomActiveBox'),
      roomCodeDisplay: id('roomCodeDisplay'),
      copyCodeBtn: id('copyCodeBtn'),
      leaveRoomBtn: id('leaveRoomBtn'),
      netStatusBadge: id('netStatusBadge'),
      sidebarNat: id('sidebarNat'),
      sidebarPing: id('sidebarPing'),
      sidebarRate: id('sidebarRate'),
      sidebarBw: id('sidebarBw'),
      sidebarTotalBw: id('sidebarTotalBw'),
      playerPingList: id('playerPingList'),
      netBanner: id('netBanner'),
      netBannerMsg: id('netBannerMsg'),
      netBannerRetryBtn: id('netBannerRetryBtn'),
      netBannerSoloBtn: id('netBannerSoloBtn'),
      netBannerHostBtn: id('netBannerHostBtn'),
      hudPingPill: id('hudPingPill'),
      shotTelePill: id('shotTelePill'),
      setsSelect: id('setsSelect'),
      envSelect: id('envSelect'),
      timeSelect: id('timeSelect'),
      cameraSelect: id('cameraSelect'),
      customCamBox: id('customCamBox'),
      camHeightSlider: id('camHeightSlider'),
      camHeightVal: id('camHeightVal'),
      camForwardSlider: id('camForwardSlider'),
      camForwardVal: id('camForwardVal'),
      camPitchSlider: id('camPitchSlider'),
      camPitchVal: id('camPitchVal'),
      camFovSlider: id('camFovSlider'),
      camFovVal: id('camFovVal'),
      servePracticeToggle: id('servePracticeToggle'),
      shotPracticeToggle: id('shotPracticeToggle'),
      noOutPracticeToggle: id('noOutPracticeToggle'),
      bounceIndicatorToggle: id('bounceIndicatorToggle'),
      rematchBtn: id('rematchBtn'),
      muteBtn: id('muteBtn'),
      sensSlider: id('sensSlider'),
      sensVal: id('sensVal'),
      deadzoneSlider: id('deadzoneSlider'),
      deadzoneVal: id('deadzoneVal'),
      restitutionSlider: id('restitutionSlider'),
      restitutionVal: id('restitutionVal'),
      forceMultSlider: id('forceMultSlider'),
      forceMultVal: id('forceMultVal'),
      serveForceSlider: id('serveForceSlider'),
      serveForceVal: id('serveForceVal'),
      maxBallSpeedSlider: id('maxBallSpeedSlider'),
      maxBallSpeedVal: id('maxBallSpeedVal'),
      maxSwingSpeedSlider: id('maxSwingSpeedSlider'),
      maxSwingSpeedVal: id('maxSwingSpeedVal'),
      rtReachSlider: id('rtReachSlider'),
      rtReachVal: id('rtReachVal'),
      maxPitchSlider: id('maxPitchSlider'),
      maxPitchVal: id('maxPitchVal'),
      maxYawSlider: id('maxYawSlider'),
      maxYawVal: id('maxYawVal'),
      minAutoHeightSlider: id('minAutoHeightSlider'),
      maxAutoHeightSlider: id('maxAutoHeightSlider'),
      autoHeightRangeVal: id('autoHeightRangeVal'),
      autoHeightFill: id('autoHeightFill'),
      autoHeightLerpSlider: id('autoHeightLerpSlider'),
      autoHeightLerpVal: id('autoHeightLerpVal'),
      minLtClearanceSlider: id('minLtClearanceSlider'),
      maxLtClearanceSlider: id('maxLtClearanceSlider'),
      ltClearanceRangeVal: id('ltClearanceRangeVal'),
      ltClearanceFill: id('ltClearanceFill'),
      ballSizeSlider: id('ballSizeSlider'),
      ballSizeVal: id('ballSizeVal'),
      autoDepthToggle: id('autoDepthToggle'),
      gamepadStatus: id('gamepadStatus'),
      p1Name: id('p1Name'),
      p2Name: id('p2Name'),
      p1Sets: id('p1Sets'),
      p2Sets: id('p2Sets'),
      p1Points: id('p1Points'),
      p2Points: id('p2Points'),
      p1ServeDot: id('p1ServeDot'),
      p2ServeDot: id('p2ServeDot'),
      setLabel: id('setLabel'),
      callout: id('callout'),
      matchOverlay: id('matchOverlay'),
      winnerTitle: id('winnerTitle'),
      winnerSummary: id('winnerSummary'),
      overlayRematchBtn: id('overlayRematchBtn'),
    };
  }

  _bindUI() {
    const unlockAudio = () => this.audio.unlock();
    window.addEventListener('pointerdown', unlockAudio, { passive: true });
    window.addEventListener('keydown', unlockAudio, { passive: true });

    window.addEventListener('resize', () => this.renderer.resize());
    document.addEventListener('fullscreenchange', () => {
      setTimeout(() => this.renderer.resize(), 40);
    });

    const toggleSidebar = () => {
      const collapsed = this.dom.sidebar.classList.toggle('collapsed');
      this.dom.expandSidebarBtn.classList.toggle('hidden', !collapsed);
      setTimeout(() => this.renderer.resize(), 230);
    };
    this.dom.sidebarToggle.addEventListener('click', toggleSidebar);
    this.dom.expandSidebarBtn.addEventListener('click', toggleSidebar);

    const toggleFullscreen = () => {
      if (!document.fullscreenElement) {
        this.dom.app.requestFullscreen?.().catch(() => {});
      } else {
        document.exitFullscreen?.().catch(() => {});
      }
    };

    const triggerReset = () => this._restartMatch();

    window.addEventListener('keydown', (e) => {
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
      if ((e.code === 'CapsLock' || e.key === 'CapsLock') && !e.repeat) {
        const now = performance.now();
        this._capsLockPresses = this._capsLockPresses.filter((t) => now - t <= 2500);
        this._capsLockPresses.push(now);
        if (this._capsLockPresses.length >= 5) {
          this._capsLockPresses.length = 0;
          this.autoPlayerBot = !this.autoPlayerBot;
          this.playerBot.setDifficulty(this.bot.difficulty);
          this.playerBot.reset();
          this.showCallout(this.autoPlayerBot ? 'AUTO MODE ON' : 'AUTO MODE OFF', 1.4);
        }
        return;
      }
      if (e.code === 'KeyF' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        toggleFullscreen();
      } else if (e.code === 'KeyR' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.repeat) {
        e.preventDefault();
        triggerReset();
        this.showCallout('RESET', 0.9);
      } else if (e.code === 'Tab') {
        e.preventDefault();
        toggleSidebar();
      }
    });

    this.dom.modeSelector.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-mode]');
      if (!btn) return;
      this.setMode(btn.dataset.mode);
    });

    this.dom.difficultySelector.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-diff]');
      if (!btn) return;
      for (const b of this.dom.difficultySelector.querySelectorAll('.seg-btn')) {
        b.classList.toggle('active', b === btn);
      }
      this.bot.setDifficulty(btn.dataset.diff);
      this.playerBot.setDifficulty(btn.dataset.diff);
      this._refreshScoreboard();
    });

    const isGuest = () => this._isGuest();
    const bindSlider = (sliderEl, valEl, onVal, formatFn) => {
      sliderEl.addEventListener('input', () => {
        if (isGuest()) return;
        const val = Number(sliderEl.value);
        onVal(val);
        valEl.textContent = formatFn(val);
        this._broadcastSharedSettings();
      });
    };

    this.dom.setsSelect.addEventListener('change', () => {
      if (isGuest()) return;
      const val = this.dom.setsSelect.value;
      this.infiniteMatch = val === 'infinite';
      if (!this.infiniteMatch) {
        this.gamesToWin = Number(val) || 6;
      }
      this.resetMatch();
      if (this.infiniteMatch) this.showCallout('INFINITE MATCH', 1.1);
      this._broadcastSharedSettings();
    });

    const syncEnvironment = () => {
      if (isGuest()) return;
      this.renderer.setEnvironment(this.dom.envSelect.value, this.dom.timeSelect.value);
      this._broadcastSharedSettings();
    };
    this.dom.envSelect.addEventListener('change', syncEnvironment);
    this.dom.timeSelect.addEventListener('change', syncEnvironment);

    const syncCustomCamUi = () => {
      this.dom.customCamBox.classList.toggle('hidden', this.cameraPreset !== 'custom');
    };
    this.dom.cameraSelect.addEventListener('change', () => {
      this.cameraPreset = this.dom.cameraSelect.value;
      syncCustomCamUi();
    });
    syncCustomCamUi();

    const bindLocalSlider = (sliderEl, valEl, onVal, formatFn) => {
      const update = () => {
        const v = parseFloat(sliderEl.value);
        valEl.textContent = formatFn(v);
        onVal(v);
      };
      sliderEl.addEventListener('input', update);
      update();
    };
    bindLocalSlider(this.dom.camHeightSlider, this.dom.camHeightVal, (v) => {
      this.customCamera.height = v;
    }, (v) => `${v.toFixed(2)} m`);
    bindLocalSlider(this.dom.camForwardSlider, this.dom.camForwardVal, (v) => {
      this.customCamera.forward = v;
    }, (v) => `${v.toFixed(1)} m`);
    bindLocalSlider(this.dom.camPitchSlider, this.dom.camPitchVal, (v) => {
      this.customCamera.pitch = v;
    }, (v) => `${Math.round(v)}°`);
    bindLocalSlider(this.dom.camFovSlider, this.dom.camFovVal, (v) => {
      this.customCamera.fov = v;
    }, (v) => `${Math.round(v)}°`);

    const bindPracticeToggle = (toggleEl, activeKey, otherKeys, label) => {
      toggleEl.addEventListener('change', () => {
        if (isGuest()) return;
        this[activeKey] = toggleEl.checked;
        if (this[activeKey]) {
          for (const [k, el] of otherKeys) {
            if (this[k]) {
              this[k] = false;
              el.checked = false;
            }
          }
        }
        this.resetMatch();
        if (this[activeKey]) this.showCallout(label, 1.1);
        this._broadcastSharedSettings();
      });
    };

    bindPracticeToggle(
      this.dom.servePracticeToggle,
      'servePractice',
      [['shotPractice', this.dom.shotPracticeToggle], ['noOutPractice', this.dom.noOutPracticeToggle]],
      'SERVE PRACTICE'
    );
    bindPracticeToggle(
      this.dom.shotPracticeToggle,
      'shotPractice',
      [['servePractice', this.dom.servePracticeToggle], ['noOutPractice', this.dom.noOutPracticeToggle]],
      'INFINITE SHOT PRACTICE'
    );
    bindPracticeToggle(
      this.dom.noOutPracticeToggle,
      'noOutPractice',
      [['servePractice', this.dom.servePracticeToggle], ['shotPractice', this.dom.shotPracticeToggle]],
      'NO OUT PRACTICE'
    );

    this.dom.rematchBtn.addEventListener('click', () => { if (!isGuest()) triggerReset(); });
    this.dom.overlayRematchBtn.addEventListener('click', () => { if (!isGuest()) triggerReset(); });

    this.dom.muteBtn.addEventListener('click', () => {
      const next = !this.audio.muted;
      this.audio.setMuted(next);
      this.dom.muteBtn.textContent = next ? 'SFX: Off' : 'SFX: On';
    });

    this.dom.sensSlider.addEventListener('input', () => {
      const val = Number(this.dom.sensSlider.value);
      this.input.sensitivity = val;
      this.dom.sensVal.textContent = `${val.toFixed(2)}×`;
    });

    this.dom.deadzoneSlider.addEventListener('input', () => {
      const val = Number(this.dom.deadzoneSlider.value);
      this.input.deadzone = val;
      this.dom.deadzoneVal.textContent = val.toFixed(2);
    });

    bindSlider(this.dom.restitutionSlider, this.dom.restitutionVal, setPaddleRestitution, (v) => v.toFixed(2));
    bindSlider(this.dom.forceMultSlider, this.dom.forceMultVal, setPaddleForceMultiplier, (v) => `${v.toFixed(2)}×`);
    bindSlider(this.dom.serveForceSlider, this.dom.serveForceVal, setServeForceMultiplier, (v) => `${v.toFixed(2)}×`);
    bindSlider(this.dom.maxBallSpeedSlider, this.dom.maxBallSpeedVal, setMaxBallSpeed, (v) => `${v.toFixed(1)} m/s`);
    bindSlider(this.dom.maxSwingSpeedSlider, this.dom.maxSwingSpeedVal, (v) => { this.input.maxSwingSpeed = v; }, (v) => `${v.toFixed(1)} m/s`);
    bindSlider(this.dom.rtReachSlider, this.dom.rtReachVal, (v) => { this.input.rtPushDistance = v; }, (v) => `${v.toFixed(2)} m`);
    bindSlider(this.dom.maxPitchSlider, this.dom.maxPitchVal, (d) => { this.input.maxPitchAngle = (d * Math.PI) / 180; }, (d) => `${d}°`);
    bindSlider(this.dom.maxYawSlider, this.dom.maxYawVal, (d) => { this.input.maxYawAngle = (d * Math.PI) / 180; }, (d) => `${d}°`);
    bindSlider(this.dom.autoHeightLerpSlider, this.dom.autoHeightLerpVal, (v) => { this.input.autoHeightLerpSpeed = v; }, (v) => `${Math.round(v)} /s`);

    const bindDualRange = ({ minSlider, maxSlider, fillEl, valEl, minGap, onChange }) => {
      const sync = (movedMin, broadcast = false) => {
        const absMin = Number(minSlider.min);
        const absMax = Number(maxSlider.max);
        let lo = Number(minSlider.value);
        let hi = Number(maxSlider.value);
        if (movedMin) {
          if (lo > hi - minGap) {
            lo = Math.max(absMin, hi - minGap);
            minSlider.value = lo.toFixed(2);
          }
        } else if (hi < lo + minGap) {
          hi = Math.min(absMax, lo + minGap);
          maxSlider.value = hi.toFixed(2);
        }
        onChange(lo, hi);
        valEl.textContent = `${lo.toFixed(2)} – ${hi.toFixed(2)} m`;
        const pctLo = ((lo - absMin) / (absMax - absMin)) * 100;
        const pctHi = ((hi - absMin) / (absMax - absMin)) * 100;
        fillEl.style.left = `${pctLo}%`;
        fillEl.style.width = `${Math.max(0, pctHi - pctLo)}%`;
        minSlider.style.zIndex = lo > absMax - minGap * 4 ? '4' : '2';
        maxSlider.style.zIndex = '3';
        if (broadcast) this._broadcastSharedSettings();
      };
      minSlider.addEventListener('input', () => { if (!isGuest()) sync(true, true); });
      maxSlider.addEventListener('input', () => { if (!isGuest()) sync(false, true); });
      sync(true, false);
      this._dualRangeSyncs.push(() => sync(true, false));
    };

    bindDualRange({
      minSlider: this.dom.minAutoHeightSlider,
      maxSlider: this.dom.maxAutoHeightSlider,
      fillEl: this.dom.autoHeightFill,
      valEl: this.dom.autoHeightRangeVal,
      minGap: 0.05,
      onChange: (lo, hi) => {
        this.input.minAutoHeight = lo;
        this.input.maxAutoHeight = hi;
      },
    });

    bindDualRange({
      minSlider: this.dom.minLtClearanceSlider,
      maxSlider: this.dom.maxLtClearanceSlider,
      fillEl: this.dom.ltClearanceFill,
      valEl: this.dom.ltClearanceRangeVal,
      minGap: 0.05,
      onChange: (lo, hi) => setLtClearanceRange(lo, hi),
    });

    this.dom.ballSizeSlider.addEventListener('input', () => {
      if (isGuest()) return;
      const val = Number(this.dom.ballSizeSlider.value);
      setBallRadius(val);
      this.dom.ballSizeVal.textContent = `${(val * 100).toFixed(1)} cm`;
      if (this.rallyPhase === 'waiting_serve') {
        this._positionBallForServer();
      }
      this.renderer.syncState(this.ball, this.paddles, 0);
      this._broadcastSharedSettings();
    });

    this.dom.autoDepthToggle.addEventListener('change', () => {
      this.autoDepth = this.dom.autoDepthToggle.checked;
    });

    this.dom.bounceIndicatorToggle.addEventListener('change', () => {
      if (isGuest()) return;
      this.showBounceIndicator = this.dom.bounceIndicatorToggle.checked;
      if (!this.showBounceIndicator) {
        this._landingPred = null;
        this._landingPredTimer = 0;
        this.renderer.updateLandingMarker(null);
      }
      this._broadcastSharedSettings();
    });

    // Online P2P (sokowar-style Trystero relays + ICE/TURN + URL invites)
    this.dom.iceTextarea.value = getSavedIceJson();
    this.dom.iceBtn.addEventListener('click', () => {
      this.dom.iceDrawer.classList.toggle('hidden');
    });
    this.dom.iceSaveBtn.addEventListener('click', () => {
      const res = saveIceJson(this.dom.iceTextarea.value);
      this.dom.iceMsg.textContent = res.ok
        ? res.mode === 'url'
          ? 'TURN URL saved. Reconnect to apply.'
          : 'ICE saved. Reconnect to apply.'
        : res.error;
    });

    const syncRelayUi = () => {
      const isWs = this.dom.relaySelect.value === 'ws';
      this.dom.wsRelayBox.classList.toggle('hidden', !isWs);
      this.dom.forceTurnRow.classList.toggle('hidden', isWs);
    };
    this.dom.forceTurnToggle.checked = getForceTurnRelay();
    this.dom.forceTurnToggle.addEventListener('change', () => {
      setForceTurnRelay(this.dom.forceTurnToggle.checked);
    });
    const syncPingSim = () => {
      const ms = Math.max(0, Math.min(200, Math.round(Number(this.dom.pingSimSlider.value) || 0)));
      this.dom.pingSimVal.textContent = `+${ms} ms`;
      this.net.setSimExtraPing(ms);
    };
    this.dom.pingSimSlider.addEventListener('input', syncPingSim);
    syncPingSim();
    this.dom.wsCmdText.textContent = WS_RELAY_CMD;
    this.dom.relaySelect.addEventListener('change', syncRelayUi);
    syncRelayUi();

    this.dom.copyWsCmdBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(WS_RELAY_CMD);
        this.dom.copyWsCmdBtn.textContent = 'Copied!';
        setTimeout(() => { this.dom.copyWsCmdBtn.textContent = 'Copy Command'; }, 1600);
      } catch {
        this.showCallout(WS_RELAY_CMD, 2.0);
      }
    });

    const getCallsign = () =>
      (this.dom.callsignInput.value || 'PLAYER').trim().toUpperCase().slice(0, 10) || 'PLAYER';

    let pendingPubWsUrl = '';

    const startHost = async (presetCode = '', pubWs = '') => {
      this._hideNetBanner();
      if (pubWs) pendingPubWsUrl = pubWs;
      const code = await this.net.hostRoom({
        code: presetCode,
        name: getCallsign(),
        strategy: this.dom.relaySelect.value,
        wsUrl: this.dom.wsUrlInput.value,
        pubWsUrl: pendingPubWsUrl,
      });
      if (code) {
        this.localPlayerIndex = 0;
        this.dom.roomCodeDisplay.textContent = code;
        this.dom.lobbyControls.classList.add('hidden');
        this.dom.roomActiveBox.classList.remove('hidden');
        this.resetMatch();
        this._syncGuestLocks();
      }
    };

    const startJoin = async (rawCode) => {
      const clean = sanitizeRoomCode(rawCode);
      this.dom.roomCodeInput.value = clean;
      if (clean.length < 3) {
        this.dom.roomCodeInput.focus();
        return;
      }
      this._hideNetBanner();
      const ok = await this.net.joinRoom(clean, {
        name: getCallsign(),
        strategy: this.dom.relaySelect.value,
        wsUrl: this.dom.wsUrlInput.value,
      });
      if (ok) {
        this.localPlayerIndex = 1;
        this.dom.roomCodeDisplay.textContent = this.net.roomCode;
        this.dom.lobbyControls.classList.add('hidden');
        this.dom.roomActiveBox.classList.remove('hidden');
        this.resetMatch();
        this._syncGuestLocks();
      }
    };

    this.dom.hostRoomBtn.addEventListener('click', () => startHost());
    this.dom.joinRoomBtn.addEventListener('click', () => startJoin(this.dom.roomCodeInput.value));
    this.dom.roomCodeInput.addEventListener('input', () => {
      this.dom.roomCodeInput.value = sanitizeRoomCode(this.dom.roomCodeInput.value);
    });
    this.dom.roomCodeInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        startJoin(this.dom.roomCodeInput.value);
      }
    });

    this.dom.copyCodeBtn.addEventListener('click', async () => {
      if (!this.net.roomCode) return;
      const url = buildInviteUrl(this.net.roomCode, {
        relay: this.net.strategy,
        wsUrl: this.net.wsUrl,
        pubUrl: this.net.pubWsUrl,
      });
      try {
        await navigator.clipboard.writeText(url);
        this.showCallout(`COPIED URL (${this.net.roomCode})`, 1.1);
      } catch {
        this.showCallout(`ROOM ${this.net.roomCode}`, 1.1);
      }
    });

    const leaveOnlineRoom = async () => {
      this._hideNetBanner();
      await this.net.disconnect();
      this.dom.roomActiveBox.classList.add('hidden');
      this.dom.lobbyControls.classList.remove('hidden');
      this.localPlayerIndex = 0;
      this.remoteName = 'OPP';
      this._syncGuestLocks();
      this._refreshScoreboard();
    };
    this.dom.leaveRoomBtn.addEventListener('click', leaveOnlineRoom);

    this.dom.netBannerRetryBtn.addEventListener('click', () => {
      const code = this.net.roomCode || this.dom.roomCodeInput.value;
      if (code) startJoin(code);
    });
    this.dom.netBannerSoloBtn.addEventListener('click', () => {
      this._hideNetBanner();
      this.setMode('bot');
    });
    this.dom.netBannerHostBtn.addEventListener('click', () => startHost());

    const launch = getLaunchParamsFromUrl();
    if (launch.relay) {
      this.dom.relaySelect.value = launch.relay;
      syncRelayUi();
    }
    if (launch.ws) {
      this.dom.wsUrlInput.value = launch.ws;
    }
    if (launch.room) {
      this.setMode('online');
      this.dom.roomCodeInput.value = launch.room;
      if (launch.role === 'host') {
        startHost(launch.room, launch.pub);
      } else {
        startJoin(launch.room);
      }
    }
  }

  _isGuest() {
    return this.mode === 'online' && this.net.role === 'guest';
  }

  _syncGuestLocks() {
    const lock = this._isGuest();
    const sharedEls = [
      this.dom.setsSelect,
      this.dom.envSelect,
      this.dom.timeSelect,
      this.dom.servePracticeToggle?.closest('.toggle-row'),
      this.dom.shotPracticeToggle?.closest('.toggle-row'),
      this.dom.noOutPracticeToggle?.closest('.toggle-row'),
      this.dom.bounceIndicatorToggle?.closest('.toggle-row'),
      this.dom.pingSimSlider?.closest('.slider-row'),
      this.dom.rematchBtn,
      this.dom.overlayRematchBtn,
      this.dom.restitutionSlider?.closest('.slider-row'),
      this.dom.forceMultSlider?.closest('.slider-row'),
      this.dom.serveForceSlider?.closest('.slider-row'),
      this.dom.maxBallSpeedSlider?.closest('.slider-row'),
      this.dom.maxSwingSpeedSlider?.closest('.slider-row'),
      this.dom.rtReachSlider?.closest('.slider-row'),
      this.dom.maxPitchSlider?.closest('.slider-row'),
      this.dom.maxYawSlider?.closest('.slider-row'),
      this.dom.minAutoHeightSlider?.closest('.slider-row'),
      this.dom.autoHeightLerpSlider?.closest('.slider-row'),
      this.dom.minLtClearanceSlider?.closest('.slider-row'),
      this.dom.ballSizeSlider?.closest('.slider-row'),
    ];
    for (const el of sharedEls) {
      if (el) el.classList.toggle('guest-locked', lock);
    }
  }

  collectSharedSettings() {
    return {
      sets: this.dom.setsSelect.value,
      env: this.dom.envSelect.value,
      time: this.dom.timeSelect.value,
      servePractice: this.servePractice,
      shotPractice: this.shotPractice,
      noOutPractice: this.noOutPractice,
      showBounceIndicator: this.showBounceIndicator,
      restitution: PADDLE.restitution,
      forceMult: PADDLE.forceMultiplier,
      serveForce: PADDLE.serveForceMultiplier,
      maxBallSpeed: PADDLE.maxBallSpeed,
      ltMin: PADDLE.ltMinClearance,
      ltMax: PADDLE.ltMaxClearance,
      ballRadius: BALL.radius,
      maxSwingSpeed: this.input.maxSwingSpeed,
      rtReach: this.input.rtPushDistance,
      maxPitchDeg: Math.round((this.input.maxPitchAngle * 180) / Math.PI),
      maxYawDeg: Math.round((this.input.maxYawAngle * 180) / Math.PI),
      minAutoHeight: this.input.minAutoHeight,
      maxAutoHeight: this.input.maxAutoHeight,
    };
  }

  applySharedSettings(cfg) {
    if (!cfg) return;
    if (cfg.sets !== undefined) {
      this.dom.setsSelect.value = cfg.sets;
      this.infiniteMatch = cfg.sets === 'infinite';
      if (!this.infiniteMatch) this.gamesToWin = Number(cfg.sets) || 6;
    }
    if (cfg.env && cfg.time) {
      this.dom.envSelect.value = cfg.env;
      this.dom.timeSelect.value = cfg.time;
      this.renderer.setEnvironment(cfg.env, cfg.time);
    }
    if (typeof cfg.servePractice === 'boolean') {
      this.servePractice = cfg.servePractice;
      this.dom.servePracticeToggle.checked = cfg.servePractice;
    }
    if (typeof cfg.shotPractice === 'boolean') {
      this.shotPractice = cfg.shotPractice;
      this.dom.shotPracticeToggle.checked = cfg.shotPractice;
    }
    if (typeof cfg.noOutPractice === 'boolean') {
      this.noOutPractice = cfg.noOutPractice;
      this.dom.noOutPracticeToggle.checked = cfg.noOutPractice;
    }
    if (typeof cfg.showBounceIndicator === 'boolean') {
      this.showBounceIndicator = cfg.showBounceIndicator;
      this.dom.bounceIndicatorToggle.checked = cfg.showBounceIndicator;
      if (!this.showBounceIndicator) this.renderer.updateLandingMarker(null);
    }
    if (typeof cfg.restitution === 'number') {
      setPaddleRestitution(cfg.restitution);
      this.dom.restitutionSlider.value = String(cfg.restitution);
      this.dom.restitutionVal.textContent = cfg.restitution.toFixed(2);
    }
    if (typeof cfg.forceMult === 'number') {
      setPaddleForceMultiplier(cfg.forceMult);
      this.dom.forceMultSlider.value = String(cfg.forceMult);
      this.dom.forceMultVal.textContent = `${cfg.forceMult.toFixed(2)}×`;
    }
    if (typeof cfg.serveForce === 'number') {
      setServeForceMultiplier(cfg.serveForce);
      this.dom.serveForceSlider.value = String(cfg.serveForce);
      this.dom.serveForceVal.textContent = `${cfg.serveForce.toFixed(2)}×`;
    }
    if (typeof cfg.maxBallSpeed === 'number') {
      setMaxBallSpeed(cfg.maxBallSpeed);
      this.dom.maxBallSpeedSlider.value = String(cfg.maxBallSpeed);
      this.dom.maxBallSpeedVal.textContent = `${cfg.maxBallSpeed.toFixed(1)} m/s`;
    }
    if (typeof cfg.maxSwingSpeed === 'number') {
      this.input.maxSwingSpeed = cfg.maxSwingSpeed;
      this.dom.maxSwingSpeedSlider.value = String(cfg.maxSwingSpeed);
      this.dom.maxSwingSpeedVal.textContent = `${cfg.maxSwingSpeed.toFixed(1)} m/s`;
    }
    if (typeof cfg.rtReach === 'number') {
      this.input.rtPushDistance = cfg.rtReach;
      this.dom.rtReachSlider.value = String(cfg.rtReach);
      this.dom.rtReachVal.textContent = `${cfg.rtReach.toFixed(2)} m`;
    }
    if (typeof cfg.maxPitchDeg === 'number') {
      this.input.maxPitchAngle = (cfg.maxPitchDeg * Math.PI) / 180;
      this.dom.maxPitchSlider.value = String(cfg.maxPitchDeg);
      this.dom.maxPitchVal.textContent = `${cfg.maxPitchDeg}°`;
    }
    if (typeof cfg.maxYawDeg === 'number') {
      this.input.maxYawAngle = (cfg.maxYawDeg * Math.PI) / 180;
      this.dom.maxYawSlider.value = String(cfg.maxYawDeg);
      this.dom.maxYawVal.textContent = `${cfg.maxYawDeg}°`;
    }
    if (typeof cfg.minAutoHeight === 'number' && typeof cfg.maxAutoHeight === 'number') {
      this.dom.minAutoHeightSlider.value = cfg.minAutoHeight.toFixed(2);
      this.dom.maxAutoHeightSlider.value = cfg.maxAutoHeight.toFixed(2);
    }
    if (typeof cfg.ltMin === 'number' && typeof cfg.ltMax === 'number') {
      this.dom.minLtClearanceSlider.value = cfg.ltMin.toFixed(2);
      this.dom.maxLtClearanceSlider.value = cfg.ltMax.toFixed(2);
    }
    for (const fn of this._dualRangeSyncs) fn();
    if (typeof cfg.ballRadius === 'number') {
      setBallRadius(cfg.ballRadius);
      this.dom.ballSizeSlider.value = String(cfg.ballRadius);
      this.dom.ballSizeVal.textContent = `${(cfg.ballRadius * 100).toFixed(1)} cm`;
      this.renderer.syncState(this.ball, this.paddles, 0);
    }
    this._refreshScoreboard();
  }

  _broadcastSharedSettings() {
    if (this.mode === 'online' && this.net.connected && this.net.role === 'host') {
      this.net.sendReliable({ type: 'settings', cfg: this.collectSharedSettings() });
    }
  }

  setMode(newMode) {
    if (this.mode === newMode) return;
    if (this.mode === 'online' && newMode !== 'online') {
      this._hideNetBanner();
      this.net.disconnect();
      this.dom.roomActiveBox.classList.add('hidden');
      this.dom.lobbyControls.classList.remove('hidden');
      this.localPlayerIndex = 0;
      this.remoteName = 'OPP';
    }
    this.mode = newMode;
    for (const b of this.dom.modeSelector.querySelectorAll('.seg-btn')) {
      b.classList.toggle('active', b.dataset.mode === newMode);
    }
    this.dom.botPanel.classList.toggle('hidden', newMode !== 'bot');
    this.dom.onlinePanel.classList.toggle('hidden', newMode !== 'online');
    this.dom.hudPingPill.classList.toggle('hidden', newMode !== 'online');
    this._syncGuestLocks();
    this.resetMatch();
  }

  _showNetBanner(msg, showRetry = false) {
    this.dom.netBannerMsg.textContent = msg;
    this.dom.netBannerRetryBtn.classList.toggle('hidden', !showRetry);
    this.dom.netBannerHostBtn.classList.toggle('hidden', this.net.role !== 'guest');
    this.dom.netBanner.classList.remove('hidden');
  }

  _hideNetBanner() {
    this.dom.netBanner.classList.add('hidden');
  }

  _updateNetStatus(status) {
    const phase = typeof status === 'string' ? status : status.phase;
    const text = typeof status === 'string' ? arguments[1] || status : status.text;
    this.dom.netStatusBadge.textContent = text;
    this.dom.netStatusBadge.className = 'net-pill';
    if (phase === 'signaling' || phase === 'joining' || phase === 'hosting') {
      this.dom.netStatusBadge.classList.add('connecting');
    } else if (phase === 'connected') {
      this.dom.netStatusBadge.classList.add('connected');
      this._hideNetBanner();
    } else if (phase === 'error' || phase === 'blocked' || phase === 'rejected' || phase === 'disconnected') {
      this.dom.netStatusBadge.classList.add('error');
    }
    if (status?.natType && this.dom.sidebarNat) {
      this.dom.sidebarNat.textContent = `NAT: ${status.natType}`;
    }
    if (phase === 'blocked') {
      this._showNetBanner(text, this.net.role === 'guest');
    }
  }

  _updatePing(ms) {
    this.dom.sidebarPing.textContent = `${ms} ms`;
    this._renderHudNetPill();
    this._renderPlayerPings();
  }

  _updateTrafficRate(stats) {
    const s = stats || {};
    if (this.dom.sidebarRate) {
      this.dom.sidebarRate.textContent = `${s.txRate || 0}↑ / ${s.rxRate || 0}↓ pps`;
    }
    if (this.dom.sidebarBw) {
      this.dom.sidebarBw.textContent = `${(s.txKbps || 0).toFixed(1)}↑ / ${(s.rxKbps || 0).toFixed(1)}↓ KB/s`;
    }
    if (this.dom.sidebarTotalBw) {
      const mb = (s.totalBytes || 0) / (1024 * 1024);
      this.dom.sidebarTotalBw.textContent = `${mb.toFixed(2)} MB`;
    }
    this._renderHudNetPill();
    this._renderPlayerPings();
  }

  _renderHudNetPill() {
    if (!this.dom.hudPingPill) return;
    const p1 = this.dom.p1Name?.textContent || 'P1';
    const p2 = this.dom.p2Name?.textContent || 'P2';
    const rttTxt = typeof this.net.rttMs === 'number' ? `${this.net.rttMs} ms` : '-- ms';
    const totKbps = ((this.net.txKbps || 0) + (this.net.rxKbps || 0)).toFixed(1);
    const nat = this.net.natType ? ` • ${this.net.natType}` : '';
    this.dom.hudPingPill.textContent = `${p1}↔${p2}: ${rttTxt} • ${totKbps} KB/s${nat}`;
  }

  _renderPlayerPings() {
    const el = this.dom.playerPingList;
    if (!el) return;
    const myTag = (this.dom.callsignInput?.value || 'YOU').trim().toUpperCase().slice(0, 10) || 'YOU';
    const oppTag = (this.remoteName || 'OPP').trim().toUpperCase().slice(0, 10) || 'OPP';
    const hostName = this.localPlayerIndex === 0 ? myTag : oppTag;
    const guestName = this.localPlayerIndex === 1 ? myTag : oppTag;
    const peerPing = typeof this.net.rttMs === 'number' ? `${this.net.rttMs} ms` : '-- ms';
    const remoteReported = typeof this.net.remoteRttMs === 'number' ? `${this.net.remoteRttMs} ms` : peerPing;

    const hostMeta =
      this.localPlayerIndex === 0
        ? `0 ms (Host) • ${this.net.natType || 'Host'}`
        : `${peerPing} • ${this.net.remoteNat || 'Host'}`;
    const guestMeta = !this.net.connected
      ? 'Waiting...'
      : this.localPlayerIndex === 1
      ? `${peerPing} • ${this.net.natType || 'P2P'}`
      : `${remoteReported} • ${this.net.natType || 'P2P'}`;

    el.innerHTML = '';
    for (const [label, meta] of [
      [`P1 ${hostName}`, hostMeta],
      [`P2 ${guestName}`, guestMeta],
    ]) {
      const row = document.createElement('div');
      row.className = 'player-ping-row';
      const n = document.createElement('span');
      n.className = 'player-ping-name';
      n.textContent = label;
      const m = document.createElement('span');
      m.className = 'player-ping-meta';
      m.textContent = meta;
      row.append(n, m);
      el.appendChild(row);
    }
  }

  _onGuestHello(data) {
    this.remoteName = String(data?.name || 'GUEST').trim().slice(0, 10) || 'GUEST';
    this.localPlayerIndex = 0;
    this.resetMatch();
    return {
      hostName: (this.dom.callsignInput.value || 'HOST').trim().toUpperCase().slice(0, 10) || 'HOST',
      settings: this.collectSharedSettings(),
      snapshot: this._buildSnapshotPayload(),
    };
  }

  _onWelcome(data) {
    this.localPlayerIndex = 1;
    this.remoteName = String(data?.hostName || 'HOST').trim().slice(0, 10) || 'HOST';
    if (data?.settings) this.applySharedSettings(data.settings);
    if (data?.snapshot) this._applySnapshot(data.snapshot, true);
    this._syncGuestLocks();
    this._refreshScoreboard();
  }

  _onP2PConnected(role) {
    this.localPlayerIndex = role === 'host' ? 0 : 1;
    this._syncGuestLocks();
    this._refreshScoreboard();
    this._renderPlayerPings();
    this._renderHudNetPill();
    this.showCallout('P2P CONNECTED!', 1.5);
  }

  _onP2PDisconnected(reason) {
    const msg = reason || 'Peer disconnected';
    this._renderPlayerPings();
    this._renderHudNetPill();
    this.showCallout('PEER DISCONNECTED', 2.0);
    if (this.mode === 'online' && this.net.role === 'guest') {
      this._showNetBanner(`${msg}. Return to Solo or Host a new room.`, false);
    }
  }

  _buildSnapshotPayload() {
    const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
    return {
      seq: ++this.snapSeq,
      ackGuestHitSeq: this.remoteLastHitSeq,
      active: this.ball.active,
      pos: { x: r3(this.ball.pos.x), y: r3(this.ball.pos.y), z: r3(this.ball.pos.z) },
      vel: { x: r3(this.ball.vel.x), y: r3(this.ball.vel.y), z: r3(this.ball.vel.z) },
      spin: { x: r3(this.ball.spin.x), y: r3(this.ball.spin.y), z: r3(this.ball.spin.z) },
      rallyPhase: this.rallyPhase,
      lastHitter: this.lastHitter,
      expectingSide: this.expectingSide,
      serveTouchedNet: this.serveTouchedNet,
      match: {
        games: [...this.match.games],
        points: [...this.match.points],
        serverIndex: this.match.serverIndex,
        serveFaults: this.match.serveFaults,
        matchOver: this.match.matchOver,
        winner: this.match.winner,
      },
    };
  }

  _applySnapshot(snap, forceSnap = false) {
    if (!snap || this.net.role !== 'guest') return;
    if (snap.match) {
      this.match.games = [...snap.match.games];
      this.match.points = [...snap.match.points];
      this.match.serverIndex = snap.match.serverIndex;
      this.match.serveFaults = snap.match.serveFaults || 0;
      this.match.matchOver = Boolean(snap.match.matchOver);
      this.match.winner = snap.match.winner;
      this._refreshScoreboard();
      if (this.match.matchOver) this._showMatchOver();
    }

    // Client-side prediction reconciliation: preserve unacked local Guest hit flight!
    const waitingAck =
      !forceSnap &&
      this.unackedGuestHitSeq > (snap.ackGuestHitSeq || 0) &&
      performance.now() - this.unackedHitAtMs < 380;
    if (waitingAck) return;

    // Extrapolate Host snapshot forward by half RTT for crisp zero-lag client sync
    const pred = {
      pos: { ...snap.pos },
      vel: { ...snap.vel },
      spin: { ...snap.spin },
      active: snap.active,
      hitCooldown: [10, 10],
    };
    if (snap.active) {
      const halfRtt = Math.min(0.06, ((this.net.rttMs || 20) * 0.5) / 1000);
      const substeps = Math.round(halfRtt / PHYSICS_DT);
      for (let i = 0; i < substeps; i++) {
        stepBallSubstep(pred, PHYSICS_DT, null, null);
      }
    }

    const phaseMismatch = this.rallyPhase !== snap.rallyPhase || this.ball.active !== snap.active;
    if (forceSnap || phaseMismatch || !snap.active) {
      this.ball.pos = pred.pos;
      this.ball.vel = pred.vel;
      this.ball.spin = pred.spin;
      this.ball.active = snap.active;
      this.rallyPhase = snap.rallyPhase;
      this.lastHitter = snap.lastHitter;
      this.expectingSide = snap.expectingSide;
      this.serveTouchedNet = !!snap.serveTouchedNet;
      return;
    }

    const errPos = Math.hypot(
      pred.pos.x - this.ball.pos.x,
      pred.pos.y - this.ball.pos.y,
      pred.pos.z - this.ball.pos.z
    );
    if (errPos > 0.90) {
      this.ball.pos = pred.pos;
      this.ball.vel = pred.vel;
      this.ball.spin = pred.spin;
    } else if (errPos > 0.06) {
      this.ball.pos.x += (pred.pos.x - this.ball.pos.x) * 0.28;
      this.ball.pos.y += (pred.pos.y - this.ball.pos.y) * 0.28;
      this.ball.pos.z += (pred.pos.z - this.ball.pos.z) * 0.28;
      this.ball.vel.x += (pred.vel.x - this.ball.vel.x) * 0.35;
      this.ball.vel.y += (pred.vel.y - this.ball.vel.y) * 0.35;
      this.ball.vel.z += (pred.vel.z - this.ball.vel.z) * 0.35;
    }
  }

  _applyRemotePose(pkt) {
    this.remoteTargetPose = pkt;
  }

  _handleReliableMessage(msg) {
    if (!msg || !msg.type) return;
    if (msg.type === 'hit') {
      if (msg.hitSeq <= this.remoteLastHitSeq) return;
      this.remoteLastHitSeq = msg.hitSeq;

      this.ball.pos = { ...msg.pos };
      this.ball.vel = { ...msg.vel };
      this.ball.spin = { ...msg.spin };
      this.ball.active = true;
      this.ball.hitCooldown = [0.08, 0.08];
      this.rallyPhase = msg.rallyPhase;
      this.lastHitter = msg.lastHitter;
      this.expectingSide = msg.expectingSide;
      this.serveTouchedNet = !!msg.serveTouchedNet;
      this.renderer.resetTrail(this.ball.pos);

      const halfRtt = Math.min(0.055, ((this.net.rttMs || 20) * 0.5) / 1000);
      const substeps = Math.round(halfRtt / PHYSICS_DT);
      for (let i = 0; i < substeps; i++) {
        stepBallSubstep(this.ball, PHYSICS_DT, null, null);
      }

      const speed = Math.hypot(this.ball.vel.x, this.ball.vel.y, this.ball.vel.z);
      const spinMag = Math.hypot(this.ball.spin.x, this.ball.spin.y, this.ball.spin.z);
      this.audio.playPaddleHit(speed, spinMag);
      this._updateShotTelemetry(this.ball.vel, this.ball.spin, msg.lastHitter);
    } else if (msg.type === 'serve_toss') {
      this.ball.pos = { ...msg.pos };
      this.ball.vel = { ...msg.vel };
      this.ball.spin = { x: 0, y: 0, z: 0 };
      this.ball.active = true;
      this.rallyPhase = 'serve_toss';
      this.serveTossTimer = 0;
      this.serveTouchedNet = false;
      this.renderer.resetTrail(this.ball.pos);
    } else if (msg.type === 'let') {
      this.unackedGuestHitSeq = 0;
      this.showCallout('LET! REPLAY SERVE', 1.2);
      this._prepareServe();
    } else if (msg.type === 'fault') {
      this.unackedGuestHitSeq = 0;
      this.match.serveFaults = msg.serveFaults ?? 1;
      this.showCallout('FAULT • 2ND SERVE', 1.1);
      this.rallyPhase = 'point_pause';
      this.pointPauseTimer = 0.75;
      this.ball.active = false;
      this._refreshScoreboard();
    } else if (msg.type === 'settings' && msg.cfg && this._isGuest()) {
      this.applySharedSettings(msg.cfg);
    } else if (msg.type === 'practice_feed' && this._isGuest()) {
      this.paddles[1].x = msg.sx;
      this.paddles[1].zDist = msg.szDist;
      this.ball.pos = { ...msg.pos };
      this.ball.vel = { ...msg.vel };
      this.ball.spin = { ...msg.spin };
      this.ball.hitCooldown = [0, 0.35];
      this.ball.active = true;
      this.rallyPhase = 'rally_in_flight';
      this.lastHitter = 1;
      this.expectingSide = 1;
      this.serveTouchedNet = false;
      this.renderer.resetTrail(this.ball.pos);
      this._updateShotTelemetry(this.ball.vel, this.ball.spin, 1);
      this.audio.playPaddleHit(Math.hypot(msg.vel.x, msg.vel.y, msg.vel.z), Math.hypot(msg.spin.x, msg.spin.y));
      this._refreshScoreboard();
    } else if (msg.type === 'point') {
      this.unackedGuestHitSeq = 0;
      this.match.points = [...msg.points];
      this.match.games = [...msg.games];
      this.match.serverIndex = msg.serverIndex;
      this.match.serveFaults = msg.serveFaults || 0;
      this.match.matchOver = msg.matchOver;
      this.match.winner = msg.winner;
      this.audio.playPointTone(msg.scorer === this.localPlayerIndex);
      if (msg.reason) this.showCallout(msg.reason, 1.3);
      this._refreshScoreboard();
      if (this.match.matchOver) {
        this._showMatchOver();
      } else {
        this.rallyPhase = 'point_pause';
        this.pointPauseTimer = 0.85;
        this.ball.active = false;
      }
    } else if (msg.type === 'rematch') {
      this.unackedGuestHitSeq = 0;
      this.resetMatch();
      this.showCallout('REMATCH!', 1.2);
    }
  }

  _restartMatch() {
    this.resetMatch();
    if (this.mode === 'online' && this.net.connected) {
      this.net.sendReliable({ type: 'rematch' });
    }
  }

  resetMatch() {
    this.match = {
      games: [0, 0],
      points: [0, 0],
      serverIndex: 0,
      serveFaults: 0,
      matchOver: false,
      winner: -1,
    };
    this.hitSeq = 0;
    this.remoteLastHitSeq = 0;
    this.unackedGuestHitSeq = 0;
    this.snapSeq = 0;
    this.practiceReturnCount = 0;
    this.paddles = [createPaddleState(1), createPaddleState(-1)];
    this.bot.reset();
    this.playerBot.reset();
    this.dom.matchOverlay.classList.add('hidden');
    this.dom.shotTelePill.classList.add('hidden');
    if (this.shotPractice) {
      if (!this._isGuest()) {
        this._launchShotPracticeFeed();
      } else {
        this._prepareServe();
      }
    } else {
      this._prepareServe();
    }
    this._refreshScoreboard();
  }

  /** Fires a randomized realistic shot from the enemy side onto Player 1's court for Infinite Shot Practice. */
  _launchShotPracticeFeed() {
    const sx = (Math.random() - 0.5) * 6.2 * COURT_SCALE;
    const sy = 0.95 + Math.random() * 0.40;
    const sz = (-9.5 - Math.random() * 2.2) * COURT_SCALE;

    const tx = (Math.random() - 0.5) * 6.0 * COURT_SCALE;
    const tz = (4.6 + Math.random() * 5.2) * COURT_SCALE;
    const ty = BALL.radius;

    const gEff = getEffectiveGravity();
    const sScale = getBallSpeedScale();
    const maxSpd = PADDLE.maxBallSpeed;
    const distXZ = Math.hypot(tx - sx, tz - sz);
    const desiredHz = Math.max(4.5, Math.min(maxSpd * 0.82, (12.8 + Math.random() * 2.8) * sScale));
    const flightTime = maxSpd > 0 ? distXZ / desiredHz : 1.5;

    const spinType = Math.random();
    let spinX = 0;
    let spinY = 0;
    if (spinType < 0.42) {
      spinX = (110 + Math.random() * 110) * sScale; // topspin (+X spin kicks downward during +Z flight)
    } else if (spinType < 0.74) {
      spinX = -(85 + Math.random() * 90) * sScale;  // slice/backspin
    } else {
      spinY = (Math.random() > 0.5 ? 1 : -1) * (100 + Math.random() * 110) * sScale; // sidespin
    }

    let vx = maxSpd > 0 ? ((tx - sx) / flightTime) * 1.14 : 0;
    let vz = maxSpd > 0 ? ((tz - sz) / flightTime) * 1.14 : 0;
    const aMagnusEst = -0.0022 * spinX * vz;
    const effG = Math.max(0.8, gEff - aMagnusEst);
    let vy = maxSpd > 0 ? (ty - sy + 0.5 * effG * flightTime * flightTime) / flightTime : 0;

    // Closed-loop physics verification so spin & air drag still clear the net and bounce inside P1's court
    if (maxSpd > 0) {
      const clampFeedVel = () => {
        const cap = maxSpd * 0.96;
        const spd = Math.hypot(vx, vy, vz);
        if (spd > cap) {
          const r = cap / spd;
          vx *= r;
          vy *= r;
          vz *= r;
        }
      };
      clampFeedVel();

      for (let attempt = 0; attempt < 6; attempt++) {
        const sim = {
          pos: { x: sx, y: sy, z: sz },
          vel: { x: vx, y: vy, z: vz },
          spin: { x: spinX, y: spinY, z: 0 },
          active: true,
          hitCooldown: [10, 10],
        };
        let outcome = null;
        const simSteps = Math.ceil((flightTime * 2.2) / (1 / 90));
        for (let step = 0; step < simSteps && !outcome; step++) {
          for (const ev of stepBallSubstep(sim, 1 / 90, null, null)) {
            if (ev.type === 'netHit') {
              outcome = { kind: 'net' };
              break;
            }
            if (ev.type === 'courtBounce') {
              outcome = { kind: 'bounce', side: ev.side, inBounds: ev.inBounds, pos: ev.pos };
              break;
            }
          }
        }
        const minLegalZ = 3.2 * COURT_SCALE;
        const maxLegalZ = 10.6 * COURT_SCALE;
        if (
          outcome &&
          outcome.kind === 'bounce' &&
          outcome.side === 1 &&
          outcome.inBounds &&
          outcome.pos.z >= minLegalZ &&
          outcome.pos.z <= maxLegalZ
        ) {
          break;
        }
        if (!outcome || outcome.kind === 'net' || (outcome.kind === 'bounce' && outcome.side === -1)) {
          vy += 0.75 * sScale;
          vz *= 1.05;
        } else if (outcome.kind === 'bounce' && outcome.side === 1) {
          const bz = outcome.pos.z;
          const bx = outcome.pos.x;
          vx += ((tx - bx) / flightTime) * 0.65;
          if (bz > maxLegalZ) {
            vy -= 0.45 * sScale;
            vz *= 0.92;
          } else if (bz < minLegalZ) {
            vy += 0.55 * sScale;
            vz *= 1.06;
          }
        }
        clampFeedVel();
      }
    }

    this.paddles[1].x = sx;
    this.paddles[1].zDist = Math.abs(sz);

    this.ball.pos = { x: sx, y: sy, z: sz };
    this.ball.vel = { x: vx, y: vy, z: vz };
    this.ball.spin = { x: spinX, y: spinY, z: 0 };
    this.ball.hitCooldown = [0, 0.35];
    this.ball.active = true;
    this.rallyPhase = 'rally_in_flight';
    this.lastHitter = 1;
    this.expectingSide = 1;
    this.serveTouchedNet = false;
    this.renderer.resetTrail(this.ball.pos);
    this._updateShotTelemetry(this.ball.vel, this.ball.spin, 1);
    this.audio.playPaddleHit(Math.hypot(vx, vy, vz), Math.hypot(spinX, spinY));
    this._refreshScoreboard();
    if (this.mode === 'online' && this.net.connected && this.net.role === 'host') {
      this.net.sendReliable({
        type: 'practice_feed',
        sx,
        szDist: Math.abs(sz),
        pos: this.ball.pos,
        vel: this.ball.vel,
        spin: this.ball.spin,
      });
    }
  }

  _prepareServe() {
    this.rallyPhase = 'waiting_serve';
    this.ball.active = false;
    this.ball.vel = { x: 0, y: 0, z: 0 };
    this.ball.spin = { x: 0, y: 0, z: 0 };
    this.ball.hitCooldown = [0, 0];
    this.serveTouchedNet = false;
    this.serveTossTimer = 0;
    this._positionBallForServer();
    this.renderer.resetTrail(this.ball.pos);
    this._refreshScoreboard();
  }

  _positionBallForServer() {
    const srv = this.match.serverIndex;
    const paddle = this.paddles[srv];
    const basis = computePaddleBasis(paddle);
    this.ball.pos = {
      x: paddle.pos.x + basis.normal.x * 0.32,
      y: paddle.pos.y + 0.05,
      z: paddle.pos.z + basis.normal.z * 0.32,
    };
  }

  _launchServeToss(serveCharge = 0.35) {
    if (this.rallyPhase !== 'waiting_serve') return;
    const srv = this.match.serverIndex;
    const paddle = this.paddles[srv];
    const basis = computePaddleBasis(paddle);
    const charge = Math.max(0, Math.min(1, Number.isFinite(serveCharge) ? serveCharge : 0.35));
    const tossVy = 2.2 + charge * 4.6;

    this.ball.pos = {
      x: paddle.pos.x + basis.normal.x * 0.32,
      y: paddle.pos.y + 0.06,
      z: paddle.pos.z + basis.normal.z * 0.32,
    };
    this.ball.vel = { x: 0, y: tossVy * getBallSpeedScale(), z: 0 };
    this.ball.spin = { x: 0, y: 0, z: 0 };
    this.ball.hitCooldown = [0, 0];
    this.ball.hitCooldown[srv] = 0.16;
    this.ball.active = true;
    this.rallyPhase = 'serve_toss';
    this.serveTossTimer = 0;
    this.serveTouchedNet = false;
    this.renderer.resetTrail(this.ball.pos);
    this._refreshScoreboard();

    if (this.mode === 'online' && this.net.connected && srv === this.localPlayerIndex) {
      this.net.sendReliable({
        type: 'serve_toss',
        pos: this.ball.pos,
        vel: this.ball.vel,
      });
    }
  }

  showCallout(text, duration = 1.2) {
    this.dom.callout.textContent = text;
    this.dom.callout.classList.remove('hidden');
    this.calloutTimer = duration;
  }

  _handleServeFault() {
    if (this.mode === 'online' && this.net.connected && this.net.role !== 'host') return;
    if (this.servePractice || this.shotPractice) {
      this._awardPoint(1 - this.match.serverIndex, 'FAULT');
      return;
    }
    this.match.serveFaults += 1;
    if (this.match.serveFaults === 1) {
      this.showCallout('FAULT • 2ND SERVE', 1.1);
      this.rallyPhase = 'point_pause';
      this.pointPauseTimer = 0.75;
      this.ball.active = false;
      this._refreshScoreboard();
      if (this.mode === 'online' && this.net.connected) {
        this.net.sendReliable({ type: 'fault', serveFaults: 1 });
      }
    } else {
      this.match.serveFaults = 0;
      this._awardPoint(1 - this.match.serverIndex, 'DOUBLE FAULT');
    }
  }

  _awardPoint(scorer, reason = '') {
    if (this.rallyPhase === 'point_pause' || this.match.matchOver) return;

    if (this.servePractice || this.shotPractice || this.noOutPractice) {
      this.match.serverIndex = 0;
      this.match.serveFaults = 0;
      if (this.shotPractice) {
        if (scorer === 0 && reason) {
          this.practiceReturnCount += 1;
          this.showCallout(`NICE! (${this.practiceReturnCount})`, 0.65);
        }
        this.rallyPhase = 'point_pause';
        this.pointPauseTimer = 0.55;
      } else {
        if (reason) this.showCallout(reason, 0.8);
        this.rallyPhase = 'point_pause';
        this.pointPauseTimer = 0.55;
      }
      this.ball.active = false;
      this._refreshScoreboard();
      return;
    }

    if (this.mode === 'online' && this.net.connected && this.net.role !== 'host') {
      return;
    }

    this.match.serveFaults = 0;
    this.match.points[scorer] += 1;
    const [p0, p1] = this.match.points;
    const gameWinner = evaluateGameWin(p0, p1);
    let finalReason = reason;

    if (gameWinner !== -1) {
      this.match.games[gameWinner] += 1;
      const [g0, g1] = this.match.games;
      const wonSet = evaluateSetWin(g0, g1, this.gamesToWin, this.infiniteMatch);

      if (wonSet) {
        this.match.matchOver = true;
        this.match.winner = gameWinner;
        finalReason = 'MATCH WON!';
      } else {
        finalReason = `GAME ${gameWinner === 0 ? 'P1' : 'P2'} • SWITCH SERVE`;
        this.match.points = [0, 0];
        this.match.serverIndex = 1 - this.match.serverIndex;
      }
    }

    this.audio.playPointTone(scorer === this.localPlayerIndex);
    if (finalReason) this.showCallout(finalReason, 1.35);

    this.rallyPhase = 'point_pause';
    this.pointPauseTimer = 0.9;
    this.ball.active = false;
    this._refreshScoreboard();

    if (this.match.matchOver) {
      this._showMatchOver();
    }

    if (this.mode === 'online' && this.net.connected) {
      this.net.sendReliable({
        type: 'point',
        scorer,
        reason: finalReason,
        points: this.match.points,
        games: this.match.games,
        serverIndex: this.match.serverIndex,
        serveFaults: this.match.serveFaults,
        matchOver: this.match.matchOver,
        winner: this.match.winner,
      });
    }
  }

  _triggerLet() {
    if (this.mode === 'online' && this.net.connected && this.net.role !== 'host') return;
    this.showCallout('LET! REPLAY SERVE', 1.2);
    this._prepareServe();
    if (this.mode === 'online' && this.net.connected) {
      this.net.sendReliable({ type: 'let' });
    }
  }

  _showMatchOver() {
    const w = this.match.winner;
    const p2Label = this.mode === 'bot' ? 'AI Bot' : this.remoteName || 'Remote Player';
    this.dom.winnerTitle.textContent = w === this.localPlayerIndex ? 'You Win!' : w === 0 ? 'Player 1 Wins!' : `${p2Label} Wins!`;
    this.dom.winnerSummary.textContent = `Games: ${this.match.games[0]} – ${this.match.games[1]}`;
    this.dom.matchOverlay.classList.remove('hidden');
  }

  _refreshScoreboard() {
    const myTag = (this.dom.callsignInput?.value || 'YOU').trim().toUpperCase().slice(0, 8) || 'YOU';
    const oppTag = (this.remoteName || 'OPP').trim().toUpperCase().slice(0, 8) || 'OPP';
    this.dom.p1Name.textContent = this.mode === 'online' ? (this.localPlayerIndex === 0 ? myTag : oppTag) : 'P1';
    this.dom.p2Name.textContent =
      this.mode === 'bot' ? 'BOT' : this.localPlayerIndex === 1 ? myTag : oppTag;

    const isPractice = this.servePractice || this.shotPractice || this.noOutPractice;
    const [pt0, pt1] = formatTennisScore(this.match.points[0], this.match.points[1]);
    this.dom.p1Sets.textContent = isPractice ? '' : this.match.games[0];
    this.dom.p2Sets.textContent = isPractice ? '' : this.match.games[1];
    this.dom.p1Sets.classList.toggle('hidden', isPractice);
    this.dom.p2Sets.classList.toggle('hidden', isPractice);
    this.dom.p1Points.textContent = this.shotPractice ? `${this.practiceReturnCount}` : isPractice ? '–' : pt0;
    this.dom.p2Points.textContent = isPractice ? '–' : pt1;
    this.dom.p1ServeDot.classList.toggle('active', !this.shotPractice && this.match.serverIndex === 0);
    this.dom.p2ServeDot.classList.toggle('active', this.shotPractice || this.match.serverIndex === 1);

    const gameNum = this.match.games[0] + this.match.games[1] + 1;
    this.dom.setLabel.textContent = this.shotPractice
      ? 'SHOTS'
      : this.servePractice
      ? 'SERVE'
      : this.noOutPractice
      ? 'NO OUT'
      : this.match.serveFaults === 1
      ? '2ND'
      : `G${gameNum}`;
  }

  _updateShotTelemetry(vel, spin, hitterIndex) {
    const kmh = Math.round(Math.hypot(vel.x, vel.y, vel.z) * 3.6);
    const hitterSide = hitterIndex === 0 ? 1 : -1;
    const topAmount = -hitterSide * spin.x;
    let label = 'FLAT';
    if (topAmount > 40) label = 'TOPSPIN';
    else if (topAmount < -40) label = 'SLICE';
    else if (Math.abs(spin.y) > 45) label = 'SIDESPIN';

    this.dom.shotTelePill.textContent = `${label} • ${kmh} km/h`;
    this.dom.shotTelePill.classList.remove('hidden');
  }

  _updateHUDTelemetry(pads) {
    if (pads.length > 0) {
      this.dom.gamepadStatus.classList.add('active');
      this.dom.gamepadStatus.querySelector('span:last-child').textContent = `Gamepad: ${pads[0].id.slice(0, 26)}`;
    } else {
      this.dom.gamepadStatus.classList.remove('active');
      this.dom.gamepadStatus.querySelector('span:last-child').textContent = 'No gamepad detected';
    }
  }

  _handlePhysicsEvents(events) {
    for (const ev of events) {
      if (ev.type === 'paddleHit') {
        const idx = ev.playerIndex;
        const hitSide = idx === 0 ? 1 : -1;
        this.audio.playPaddleHit(ev.impactSpeed, ev.spinMag);
        this._updateShotTelemetry(ev.vel, ev.spin, idx);

        if (idx === this.localPlayerIndex) {
          this.input.triggerRumble(0, Math.min(1, ev.impactSpeed / 18), 70);
        }

        const sendAuthHit = () => {
          if (this.mode === 'online' && this.net.connected && idx === this.localPlayerIndex) {
            this.hitSeq += 1;
            if (this.net.role === 'guest') {
              this.unackedGuestHitSeq = this.hitSeq;
              this.unackedHitAtMs = performance.now();
            }
            this.net.sendReliable({
              type: 'hit',
              hitSeq: this.hitSeq,
              pos: ev.pos,
              vel: ev.vel,
              spin: ev.spin,
              rallyPhase: this.rallyPhase,
              lastHitter: this.lastHitter,
              expectingSide: this.expectingSide,
              serveTouchedNet: this.serveTouchedNet,
            });
          }
        };

          if (this.rallyPhase === 'serve_toss') {
          if (idx === this.match.serverIndex) {
            this.rallyPhase = 'serve_in_flight';
            this.lastHitter = idx;
            this.expectingSide = -hitSide; // Tennis serve flies directly over net onto opponent's court!
            this._landingPred = null;
            this._landingPredTimer = 0;
            sendAuthHit();
          }
        } else if (this.rallyPhase === 'serve_bounced' || this.rallyPhase === 'rally_bounced' || this.rallyPhase === 'rally_in_flight') {
          // Volleys are legal in tennis rallies (after serve has bounced)
          if (hitSide === this.expectingSide) {
            this.rallyPhase = 'rally_in_flight';
            this.lastHitter = idx;
            this.expectingSide = -hitSide;
            this._landingPred = null;
            this._landingPredTimer = 0;
            sendAuthHit();
          }
        }
      } else if (ev.type === 'netClip') {
        this.audio.playNetClip(ev.speed);
        this.renderer.spawnBounceRing(ev.pos, true, true);
        if (this.rallyPhase === 'serve_in_flight') {
          this.serveTouchedNet = true;
        }
      } else if (ev.type === 'courtBounce') {
        const allowNoOutOpponent = this.noOutPractice && ev.side === -1 && this.expectingSide === -1;
        this.audio.playTableBounce(ev.speed);
        this.renderer.spawnBounceRing(ev.pos, false, ev.inBounds || allowNoOutOpponent);

        if (this.rallyPhase === 'serve_toss') {
          // Untouched serve toss dropped onto court -> re-toss
          this._prepareServe();
          return;
        }

        if (this.rallyPhase === 'serve_in_flight') {
          if (ev.side === this.expectingSide && (ev.inBounds || allowNoOutOpponent)) {
            if (this.serveTouchedNet && !allowNoOutOpponent) {
              this._triggerLet();
              return;
            }
            if (this.servePractice) {
              this.showCallout('ACE / GOOD SERVE!', 0.8);
            }
            this.rallyPhase = 'rally_bounced';
          } else {
            this._handleServeFault();
          }
        } else if (this.rallyPhase === 'rally_in_flight') {
          if (ev.side === this.expectingSide && (ev.inBounds || allowNoOutOpponent)) {
            if (this.shotPractice && ev.side === -1) {
              this.practiceReturnCount += 1;
              this.showCallout(`GOOD! (${this.practiceReturnCount})`, 0.65);
              this.rallyPhase = 'point_pause';
              this.pointPauseTimer = 0.45;
              this.ball.active = false;
              this._refreshScoreboard();
              return;
            }
            this.rallyPhase = 'rally_bounced';
          } else {
            this._awardPoint(1 - this.lastHitter, 'OUT!');
          }
        } else if (this.rallyPhase === 'rally_bounced') {
          // Second bounce -> point to last hitter!
          this._awardPoint(this.lastHitter, 'WINNER!');
        }
      }
    }
  }

  _applyBotShotAction(botAct, playerIndex) {
    if (botAct.requestServeToss) {
      this._launchServeToss();
    }
    if (botAct.shotHit) {
      if (botAct.isServe && this.rallyPhase === 'serve_toss') {
        this.rallyPhase = 'serve_in_flight';
        this.serveTouchedNet = false;
      } else {
        this.rallyPhase = 'rally_in_flight';
      }
      this.lastHitter = playerIndex;
      this.expectingSide = playerIndex === 0 ? -1 : 1;
      this._landingPred = null;
      this._landingPredTimer = 0;
      this.audio.playPaddleHit(botAct.speed, botAct.spinMag);
      this._updateShotTelemetry(this.ball.vel, this.ball.spin, playerIndex);

      if (this.mode === 'online' && this.net.connected && playerIndex === this.localPlayerIndex) {
        this.hitSeq += 1;
        if (this.net.role === 'guest') {
          this.unackedGuestHitSeq = this.hitSeq;
          this.unackedHitAtMs = performance.now();
        }
        this.net.sendReliable({
          type: 'hit',
          hitSeq: this.hitSeq,
          pos: { ...this.ball.pos },
          vel: { ...this.ball.vel },
          spin: { ...this.ball.spin },
          rallyPhase: this.rallyPhase,
          lastHitter: this.lastHitter,
          expectingSide: this.expectingSide,
          serveTouchedNet: this.serveTouchedNet,
        });
      }
    }
  }

  _loop(now) {
    const rawDt = (now - this.lastFrameTime) / 1000;
    this.lastFrameTime = now;
    const dt = Math.min(0.05, Math.max(0.001, rawDt));

    if (this.calloutTimer > 0) {
      this.calloutTimer -= dt;
      if (this.calloutTimer <= 0) {
        this.dom.callout.classList.add('hidden');
      }
    }

    if (this.rallyPhase === 'point_pause' && !this.match.matchOver) {
      this.pointPauseTimer -= dt;
      if (this.pointPauseTimer <= 0) {
        if (this.shotPractice) {
          if (!this._isGuest()) {
            this._launchShotPracticeFeed();
          }
        } else {
          this._prepareServe();
        }
      }
    }

    const pads = this.input.pollGamepads();
    this._updateHUDTelemetry(pads);

    let localInputRes = { serveTriggered: false, restartTriggered: false };
    const assistOpts = {
      ball: this.ball,
      rallyPhase: this.rallyPhase,
      autoPitch: this.autoPitch,
      autoDepth: this.autoDepth,
    };

    const botOpts = {
      noOutPractice: this.noOutPractice,
      playerMoveSpeed: 13.5 * this.input.sensitivity,
      autoHeightLerpSpeed: this.input.autoHeightLerpSpeed,
      maxYawAngle: this.input.maxYawAngle,
      maxPitchAngle: this.input.maxPitchAngle,
    };

    if (this.mode === 'bot') {
      if (this.autoPlayerBot) {
        this.playerBot.setPlayerIndex(0);
        const pBotAct = this.playerBot.update(
          this.paddles[0],
          this.ball,
          this.paddles[1],
          this.rallyPhase,
          this.match.serverIndex,
          dt,
          botOpts
        );
        this._applyBotShotAction(pBotAct, 0);
      } else {
        localInputRes = this.input.updatePlayerPaddle(this.paddles[0], dt, {
          useMouseKb: true,
          gamepadIndex: 0,
          externalPads: pads,
          ...assistOpts,
        });
      }
      if (this.shotPractice) {
        advancePaddleKinematics(this.paddles[1], dt);
      } else {
        const botAct = this.bot.update(
          this.paddles[1],
          this.ball,
          this.paddles[0],
          this.rallyPhase,
          this.match.serverIndex,
          dt,
          botOpts
        );
        this._applyBotShotAction(botAct, 1);
      }
    } else if (this.mode === 'online') {
      const li = this.localPlayerIndex;
      const ri = 1 - li;
      if (this.autoPlayerBot) {
        this.playerBot.setPlayerIndex(li);
        const pBotAct = this.playerBot.update(
          this.paddles[li],
          this.ball,
          this.paddles[ri],
          this.rallyPhase,
          this.match.serverIndex,
          dt,
          botOpts
        );
        this._applyBotShotAction(pBotAct, li);
      } else {
        localInputRes = this.input.updatePlayerPaddle(this.paddles[li], dt, {
          useMouseKb: true,
          gamepadIndex: 0,
          externalPads: pads,
          ...assistOpts,
        });
      }

      if (this.remoteTargetPose) {
        const rp = this.paddles[ri];
        const k = 1 - Math.exp(-28 * dt);
        rp.prevPos = { ...rp.pos };
        rp.x += (this.remoteTargetPose.x - rp.x) * k;
        rp.zDist += (this.remoteTargetPose.zd - rp.zDist) * k;
        if (typeof this.remoteTargetPose.h === 'number') {
          rp.height += (this.remoteTargetPose.h - rp.height) * k;
        }
        rp.yaw += (this.remoteTargetPose.y - rp.yaw) * k;
        rp.pitch += (this.remoteTargetPose.p - rp.pitch) * k;
        rp.roll += (this.remoteTargetPose.rl - rp.roll) * k;
        rp.rtPush += ((this.remoteTargetPose.rt || 0) - rp.rtPush) * k;
        rp.pos.x += (this.remoteTargetPose.px - rp.pos.x) * k;
        rp.pos.y += (this.remoteTargetPose.py - rp.pos.y) * k;
        rp.pos.z += (this.remoteTargetPose.pz - rp.pos.z) * k;
        rp.vel = {
          x: this.remoteTargetPose.vx,
          y: this.remoteTargetPose.vy,
          z: this.remoteTargetPose.vz,
        };
      } else {
        advancePaddleKinematics(this.paddles[ri], dt);
      }

      this.poseSendAccum += dt;
      if (this.net.connected && this.poseSendAccum >= 1 / 60) {
        this.poseSendAccum = 0;
        this.net.sendPose(this.paddles[li]);
      }
    }

    if (localInputRes.restartTriggered && !this._isGuest()) {
      this._restartMatch();
      this.showCallout('RESET', 0.9);
      localInputRes.serveTriggered = false;
    }

    const canLocalServe =
      !this.autoPlayerBot &&
      this.rallyPhase === 'waiting_serve' &&
      !this.match.matchOver &&
      ((this.mode === 'bot' && this.match.serverIndex === 0) ||
        (this.mode === 'online' && this.match.serverIndex === this.localPlayerIndex));
    const kbServe = this.input.consumeServeIntent(dt, canLocalServe);
    if (this.rallyPhase === 'waiting_serve' && !this.match.matchOver) {
      this._positionBallForServer();
      if (canLocalServe && (kbServe.triggered || localInputRes.serveTriggered)) {
        const charge = localInputRes.serveTriggered ? localInputRes.serveCharge : kbServe.charge;
        this._launchServeToss(charge);
      }
    } else if (this.rallyPhase === 'serve_toss') {
      this.serveTossTimer += dt;
      if (this.serveTossTimer > 4.2 / Math.max(0.25, getBallSpeedScale())) {
        this._prepareServe();
      }
    }

    if (this.ball.active) {
      this.physicsAccum = Math.min(0.05, this.physicsAccum + dt);
      const skipPaddles =
        this.mode === 'bot'
          ? [this.autoPlayerBot, true]
          : this.mode === 'online' && this.net.connected
          ? [this.localPlayerIndex !== 0 || this.autoPlayerBot, this.localPlayerIndex !== 1 || this.autoPlayerBot]
          : null;

      while (this.physicsAccum >= PHYSICS_DT) {
        this.physicsAccum -= PHYSICS_DT;
        const evs = stepBallSubstep(
          this.ball,
          PHYSICS_DT,
          this.paddles,
          skipPaddles,
          this.rallyPhase === 'serve_toss'
        );
        if (evs.length > 0) {
          this._handlePhysicsEvents(evs);
          if (!this.ball.active) break;
        }
      }

      if (
        this.ball.active &&
        (Math.abs(this.ball.pos.z) > COURT.halfLength + 14.5 ||
          Math.abs(this.ball.pos.x) > COURT.doublesHalfWidth + 12.0 ||
          this.ball.pos.y < -0.5)
      ) {
        this._awardPoint(
          this.rallyPhase === 'rally_bounced' ? this.lastHitter : 1 - this.lastHitter,
          'OUT!'
        );
      }
    }

    if (this.mode === 'online' && this.net.connected && this.net.role === 'host') {
      this.snapAccum += dt;
      if (this.snapAccum >= NET_CFG.TICK_MS / 1000) {
        this.snapAccum = 0;
        this.net.sendSnapshot(this._buildSnapshotPayload());
      }
    }

    const focusPaddle = this.paddles[this.localPlayerIndex];
    const showPreBounce =
      this.showBounceIndicator &&
      this.ball.active &&
      (this.rallyPhase === 'serve_in_flight' || this.rallyPhase === 'rally_in_flight');

    if (showPreBounce) {
      this._landingPredTimer -= dt;
      if (this._landingPredTimer <= 0 || !this._landingPred) {
        this._landingPredTimer = 0.032;
        const pred = predictNextBounce(this.ball, 4.2);
        if (pred) {
          const allowNoOutOpponent = this.noOutPractice && pred.side === -1 && this.expectingSide === -1;
          let legalIn = (pred.inBounds || allowNoOutOpponent) && pred.side === this.expectingSide;
          if (this.rallyPhase === 'serve_in_flight' && legalIn && !allowNoOutOpponent) {
            legalIn = pred.side * pred.pos.z <= COURT.serviceLineZ + 0.02;
          }
          this._landingPred = {
            pos: pred.pos,
            inBounds: legalIn,
            timeRemaining: pred.timeRemaining,
          };
        } else {
          this._landingPred = null;
        }
      } else if (this._landingPred) {
        this._landingPred.timeRemaining = Math.max(0, this._landingPred.timeRemaining - dt);
      }
      this.renderer.updateLandingMarker(this._landingPred);
    } else {
      this._landingPred = null;
      this._landingPredTimer = 0;
      this.renderer.updateLandingMarker(null);
    }

    const aimTarget = !this.match.matchOver && focusPaddle
      ? computeAimTarget(focusPaddle, this.rallyPhase)
      : null;
    this.renderer.updateAimMarker(aimTarget, dt);

    this.renderer.updateCamera(this.mode, this.cameraPreset, focusPaddle, dt, this.customCamera);
    this.renderer.syncState(this.ball, this.paddles, dt);
    this.renderer.render();

    requestAnimationFrame((t) => this._loop(t));
  }
}

window.addEventListener('DOMContentLoaded', () => {
  window.__RTT_GAME__ = new TennisGame();
});
