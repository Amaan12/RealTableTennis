// Three.js 3D Tennis renderer: multiple court environments, times of day, stadium stands/floodlights,
// crisp shadows, dynamic ball sizing, trail, bounce FX, and 3D stringed rackets.

import * as THREE from 'three';
import { COURT, COURT_SCALE, NET, BALL, BASE_BALL_RADIUS, PADDLE, computePaddleBasis } from './physics.js';

export const ENVIRONMENT_PRESETS = Object.freeze({
  hard: {
    label: 'Tournament Hardcourt',
    court: '#1b4f8c',
    surround: '#194a36',
    stripes: null,
    gritAlpha: 0.018,
    roughness: 0.76,
    apron: 0x0f172a,
    wallColor: 0x162944,
    standColor: 0x1e293b,
    lineColor: '#f8fafc',
  },
  clay: {
    label: 'Red Clay (Paris)',
    court: '#b84d28',
    surround: '#8d3a1e',
    stripes: null,
    gritAlpha: 0.032,
    roughness: 0.88,
    apron: 0x4b2214,
    wallColor: 0x2f1810,
    standColor: 0x3f2419,
    lineColor: '#f8fafc',
  },
  grass: {
    label: 'Championship Grass',
    court: '#256f34',
    surround: '#164521',
    stripes: '#1e5f2c',
    gritAlpha: 0.012,
    roughness: 0.82,
    apron: 0x0f2d16,
    wallColor: 0x11351c,
    standColor: 0x1a3822,
    lineColor: '#ffffff',
  },
  indoor: {
    label: 'Pro Indoor Arena',
    court: '#145369',
    surround: '#1e293b',
    stripes: null,
    gritAlpha: 0.014,
    roughness: 0.64,
    apron: 0x090f1a,
    wallColor: 0x0f172a,
    standColor: 0x162033,
    lineColor: '#f8fafc',
  },
});

export const TIME_PRESETS = Object.freeze({
  day: {
    label: 'Bright Daylight',
    skyTop: '#0284c7',
    skyMid: '#7dd3fc',
    skyHorizon: '#e0f2fe',
    fogColor: 0xcbe7fa,
    fogDensity: 0.0045,
    hemiSky: 0xe0f2fe,
    hemiGround: 0x334155,
    hemiInt: 1.15,
    keyColor: 0xfffbeb,
    keyInt: 2.75,
    keyPos: [10.0, 20.0, 9.0],
    rimColor: 0xbae6fd,
    rimInt: 0.72,
    rimPos: [-9.0, 11.0, -10.0],
    exposure: 1.08,
    floodlightsOn: false,
    shadowDiscOpacity: 0.92,
  },
  sunset: {
    label: 'Golden Sunset',
    skyTop: '#312e81',
    skyMid: '#be185d',
    skyHorizon: '#fdba74',
    fogColor: 0x9a4c5e,
    fogDensity: 0.0055,
    hemiSky: 0xfed7aa,
    hemiGround: 0x3b2640,
    hemiInt: 1.0,
    keyColor: 0xffb26b,
    keyInt: 2.55,
    keyPos: [14.0, 12.5, 8.0],
    rimColor: 0x93c5fd,
    rimInt: 0.8,
    rimPos: [-10.0, 9.0, -11.0],
    exposure: 1.12,
    floodlightsOn: true,
    shadowDiscOpacity: 0.9,
  },
  night: {
    label: 'Night Stadium',
    skyTop: '#050914',
    skyMid: '#0f172a',
    skyHorizon: '#1e293b',
    fogColor: 0x0b1220,
    fogDensity: 0.0085,
    hemiSky: 0xcbd5e1,
    hemiGround: 0x1e293b,
    hemiInt: 0.95,
    keyColor: 0xf8fafc,
    keyInt: 2.65,
    keyPos: [8.0, 19.0, 8.5],
    rimColor: 0x7dd3fc,
    rimInt: 0.85,
    rimPos: [-8.5, 11.0, -9.5],
    exposure: 1.16,
    floodlightsOn: true,
    shadowDiscOpacity: 0.86,
  },
});

function createCourtTexture(envKey = 'hard') {
  const cfg = ENVIRONMENT_PRESETS[envKey] || ENVIRONMENT_PRESETS.hard;
  const w = 1024;
  const h = 2048;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');

  const padW = 19.6 * COURT_SCALE;
  const padL = 40.0 * COURT_SCALE;
  const toX = (m) => ((m + padW * 0.5) / padW) * w;
  const toY = (m) => ((m + padL * 0.5) / padL) * h;

  ctx.fillStyle = cfg.surround;
  ctx.fillRect(0, 0, w, h);

  const xL = toX(-COURT.doublesHalfWidth);
  const xR = toX(COURT.doublesHalfWidth);
  const zT = toY(-COURT.halfLength);
  const zB = toY(COURT.halfLength);
  ctx.fillStyle = cfg.court;
  ctx.fillRect(xL, zT, xR - xL, zB - zT);

  if (cfg.stripes) {
    ctx.fillStyle = cfg.stripes;
    const stripeCount = 14;
    const stripeH = (zB - zT) / stripeCount;
    for (let i = 0; i < stripeCount; i += 2) {
      ctx.fillRect(xL, zT + i * stripeH, xR - xL, stripeH);
    }
  }

  ctx.fillStyle = `rgba(255, 255, 255, ${cfg.gritAlpha})`;
  for (let i = 0; i < 6500; i++) {
    ctx.fillRect(Math.random() * w, Math.random() * h, 2, 2);
  }
  if (envKey === 'clay') {
    ctx.fillStyle = 'rgba(70, 20, 8, 0.04)';
    for (let i = 0; i < 4500; i++) {
      ctx.fillRect(Math.random() * w, Math.random() * h, 3, 2);
    }
  }

  // Crisp regulation white lines
  ctx.strokeStyle = cfg.lineColor;
  ctx.lineWidth = 6.5;
  ctx.strokeRect(xL, zT, xR - xL, zB - zT);

  const sxL = toX(-COURT.halfWidth);
  const sxR = toX(COURT.halfWidth);
  ctx.beginPath();
  ctx.moveTo(sxL, zT);
  ctx.lineTo(sxL, zB);
  ctx.moveTo(sxR, zT);
  ctx.lineTo(sxR, zB);
  ctx.stroke();

  const srvT = toY(-COURT.serviceLineZ);
  const srvB = toY(COURT.serviceLineZ);
  const midX = toX(0);
  ctx.beginPath();
  ctx.moveTo(sxL, srvT);
  ctx.lineTo(sxR, srvT);
  ctx.moveTo(sxL, srvB);
  ctx.lineTo(sxR, srvB);
  ctx.moveTo(midX, srvT);
  ctx.lineTo(midX, srvB);
  ctx.moveTo(midX, zT);
  ctx.lineTo(midX, zT + 22);
  ctx.moveTo(midX, zB);
  ctx.lineTo(midX, zB - 22);
  ctx.stroke();

  const tex = new THREE.CanvasTexture(canvas);
  tex.anisotropy = 8;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createSkyTexture(timeKey = 'day') {
  const cfg = TIME_PRESETS[timeKey] || TIME_PRESETS.day;
  const canvas = document.createElement('canvas');
  canvas.width = 4;
  canvas.height = 256;
  const ctx = canvas.getContext('2d');
  const grad = ctx.createLinearGradient(0, 0, 0, 256);
  grad.addColorStop(0.0, cfg.skyTop);
  grad.addColorStop(0.38, cfg.skyMid);
  grad.addColorStop(0.54, cfg.skyHorizon);
  grad.addColorStop(1.0, cfg.skyHorizon);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 4, 256);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createNetTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, 256, 64);

  ctx.strokeStyle = 'rgba(241, 245, 249, 0.58)';
  ctx.lineWidth = 1.6;
  for (let x = 0; x < 256; x += 8) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, 64);
    ctx.stroke();
  }
  for (let y = 0; y < 64; y += 8) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(256, y);
    ctx.stroke();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(Math.round(22 * COURT_SCALE), 2);
  return tex;
}

function createBallTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = '#e5ff1e';
  ctx.fillRect(0, 0, 256, 128);

  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 7;
  ctx.beginPath();
  for (let x = 0; x <= 256; x += 4) {
    const y = 64 + Math.sin((x / 256) * Math.PI * 2) * 34;
    if (x === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.stroke();

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createShadowDiscTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  // Crisp solid umbra core with tight penumbra edge so ball depth is effortless to read
  const grad = ctx.createRadialGradient(64, 64, 24, 64, 64, 60);
  grad.addColorStop(0.0, 'rgba(0, 0, 0, 0.88)');
  grad.addColorStop(0.62, 'rgba(0, 0, 0, 0.72)');
  grad.addColorStop(0.86, 'rgba(0, 0, 0, 0.24)');
  grad.addColorStop(1.0, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 128, 128);
  return new THREE.CanvasTexture(canvas);
}

function createTennisRacketMesh(accentColor = 0x38bdf8) {
  const group = new THREE.Group();
  const rx = PADDLE.rx;
  const ry = PADDLE.ry;

  const ringGeo = new THREE.TorusGeometry(1.0, 0.052, 12, 36);
  ringGeo.scale(rx, ry, 0.45);
  const frameMat = new THREE.MeshStandardMaterial({
    color: 0x0f172a,
    roughness: 0.35,
    metalness: 0.4,
  });
  const rim = new THREE.Mesh(ringGeo, frameMat);
  rim.castShadow = true;
  group.add(rim);

  const accentGeo = new THREE.TorusGeometry(1.0, 0.056, 8, 36, Math.PI * 1.15);
  accentGeo.rotateZ(-Math.PI * 0.075);
  accentGeo.scale(rx, ry, 0.38);
  const accentMat = new THREE.MeshStandardMaterial({
    color: accentColor,
    roughness: 0.35,
    metalness: 0.25,
  });
  const accent = new THREE.Mesh(accentGeo, accentMat);
  group.add(accent);

  const a = rx - 0.01;
  const b = ry - 0.01;
  const stringVerts = [];
  const mainCount = 13;
  for (let i = 0; i < mainCount; i++) {
    const t = -0.86 + (i / (mainCount - 1)) * 1.72;
    const x = t * a;
    const yHalf = b * Math.sqrt(Math.max(0, 1 - t * t));
    stringVerts.push(x, -yHalf, 0, x, yHalf, 0);
  }
  const crossCount = 17;
  for (let j = 0; j < crossCount; j++) {
    const t = -0.88 + (j / (crossCount - 1)) * 1.76;
    const y = t * b;
    const xHalf = a * Math.sqrt(Math.max(0, 1 - t * t));
    stringVerts.push(-xHalf, y, 0, xHalf, y, 0);
  }
  const stringGeo = new THREE.BufferGeometry();
  stringGeo.setAttribute('position', new THREE.Float32BufferAttribute(stringVerts, 3));
  const stringMat = new THREE.LineBasicMaterial({
    color: 0xe2e8f0,
    transparent: true,
    opacity: 0.72,
  });
  group.add(new THREE.LineSegments(stringGeo, stringMat));

  const handleGeo = new THREE.CylinderGeometry(0.018, 0.022, 0.24, 12);
  handleGeo.scale(1.0, 1.0, 0.78);
  const handleMat = new THREE.MeshStandardMaterial({
    color: 0xf1f5f9,
    roughness: 0.75,
  });
  const handle = new THREE.Mesh(handleGeo, handleMat);
  handle.position.set(0, -ry - 0.125, 0);
  handle.castShadow = true;
  group.add(handle);

  return group;
}

export class SceneRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.environment = 'hard';
    this.timeOfDay = 'day';
    this._courtTextureCache = new Map();
    this._skyTextureCache = new Map();
    this._shadowDiscBaseOpacity = 0.92;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0xcbe7fa);
    this.scene.fog = new THREE.FogExp2(0xcbe7fa, 0.0045);

    this.camera = new THREE.PerspectiveCamera(48, 1, 0.1, 150);
    this.cameraTarget = new THREE.Vector3(0, 0.95, -2.5);
    this.desiredCamPos = new THREE.Vector3(0, 3.2, 17.5);
    this.desiredLookAt = new THREE.Vector3(0, 0.95, -2.5);

    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.08;

    this._buildSkyAndLights();
    this._buildCourtAndStadium();
    this._buildBallAndTrail();
    this._buildRackets();
    this.setEnvironment('hard', 'day');

    this.bounceRings = [];
    this._basisMat = new THREE.Matrix4();
    this._spinAxis = new THREE.Vector3();
    this._deltaQuat = new THREE.Quaternion();

    this.resize();
  }

  _buildSkyAndLights() {
    const skyGeo = new THREE.SphereGeometry(95, 24, 16);
    this.skyMat = new THREE.MeshBasicMaterial({
      map: this._getSkyTexture('day'),
      side: THREE.BackSide,
      fog: false,
      depthWrite: false,
    });
    this.skyDome = new THREE.Mesh(skyGeo, this.skyMat);
    this.scene.add(this.skyDome);

    this.hemiLight = new THREE.HemisphereLight(0xe0f2fe, 0x334155, 1.15);
    this.scene.add(this.hemiLight);

    // High-resolution key light with tightly fitted court shadow frustum
    this.keyLight = new THREE.DirectionalLight(0xfffbeb, 2.75);
    this.keyLight.position.set(10.0, 20.0, 9.0);
    this.keyLight.castShadow = true;
    this.keyLight.shadow.mapSize.set(2048, 2048);
    this.keyLight.shadow.camera.near = 4.0;
    this.keyLight.shadow.camera.far = 56.0;
    this.keyLight.shadow.camera.left = -10.5 * COURT_SCALE;
    this.keyLight.shadow.camera.right = 10.5 * COURT_SCALE;
    this.keyLight.shadow.camera.top = 20.5 * COURT_SCALE;
    this.keyLight.shadow.camera.bottom = -20.5 * COURT_SCALE;
    this.keyLight.shadow.bias = -0.0003;
    this.keyLight.shadow.normalBias = 0.012;
    this.keyLight.shadow.radius = 1.15;
    this.scene.add(this.keyLight);

    this.rimLight = new THREE.DirectionalLight(0xbae6fd, 0.72);
    this.rimLight.position.set(-9.0, 11.0, -10.0);
    this.scene.add(this.rimLight);
  }

  _buildCourtAndStadium() {
    const courtGeo = new THREE.PlaneGeometry(19.6 * COURT_SCALE, 40.0 * COURT_SCALE);
    this.courtMat = new THREE.MeshStandardMaterial({
      map: this._getCourtTexture('hard'),
      roughness: 0.76,
      metalness: 0.03,
    });
    const courtMesh = new THREE.Mesh(courtGeo, this.courtMat);
    courtMesh.rotation.x = -Math.PI * 0.5;
    courtMesh.receiveShadow = true;
    this.scene.add(courtMesh);

    const apronGeo = new THREE.PlaneGeometry(135, 170);
    this.apronMat = new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.92 });
    const apron = new THREE.Mesh(apronGeo, this.apronMat);
    apron.rotation.x = -Math.PI * 0.5;
    apron.position.y = -0.01;
    apron.receiveShadow = true;
    this.scene.add(apron);

    // Low perimeter court backdrops & side stadium stands pushed out to give generous playable run-off
    this.wallMat = new THREE.MeshStandardMaterial({ color: 0x162944, roughness: 0.85 });
    const backWallGeo = new THREE.BoxGeometry(26.0 * COURT_SCALE, 1.45, 0.25);
    for (const sz of [-21.5 * COURT_SCALE, 21.5 * COURT_SCALE]) {
      const wall = new THREE.Mesh(backWallGeo, this.wallMat);
      wall.position.set(0, 0.725, sz);
      wall.receiveShadow = true;
      wall.castShadow = true;
      this.scene.add(wall);
    }

    this.standMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.85 });
    for (const sx of [-1, 1]) {
      const lowWall = new THREE.Mesh(new THREE.BoxGeometry(0.25, 1.1, 43.0 * COURT_SCALE), this.wallMat);
      lowWall.position.set(sx * 12.8 * COURT_SCALE, 0.55, 0);
      lowWall.receiveShadow = true;
      this.scene.add(lowWall);

      for (let tier = 0; tier < 3; tier++) {
        const tierMesh = new THREE.Mesh(new THREE.BoxGeometry(1.8 * COURT_SCALE, 0.85, 40.0 * COURT_SCALE), this.standMat);
        tierMesh.position.set(sx * (14.3 + tier * 1.75) * COURT_SCALE, 0.45 + tier * 0.82, 0);
        tierMesh.receiveShadow = true;
        this.scene.add(tierMesh);
      }
    }

    // 4 Corner stadium floodlight towers
    const poleGeo = new THREE.CylinderGeometry(0.15, 0.22, 14.5, 10);
    const poleMat = new THREE.MeshStandardMaterial({ color: 0x334155, metalness: 0.65, roughness: 0.4 });
    const headGeo = new THREE.BoxGeometry(1.6, 0.6, 0.38);
    this.floodBulbMat = new THREE.MeshStandardMaterial({
      color: 0xe2e8f0,
      emissive: 0xffffff,
      emissiveIntensity: 0.0,
      roughness: 0.3,
    });
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const pole = new THREE.Mesh(poleGeo, poleMat);
        pole.position.set(sx * 14.8 * COURT_SCALE, 7.25, sz * 21.0 * COURT_SCALE);
        this.scene.add(pole);

        const head = new THREE.Mesh(headGeo, this.floodBulbMat);
        head.position.set(sx * 14.1 * COURT_SCALE, 14.3, sz * 20.2 * COURT_SCALE);
        head.lookAt(0, 0, 0);
        this.scene.add(head);
      }
    }

    // Tennis net
    const netGeo = new THREE.PlaneGeometry(NET.halfWidth * 2, NET.height);
    const netMat = new THREE.MeshStandardMaterial({
      map: createNetTexture(),
      transparent: true,
      side: THREE.DoubleSide,
      roughness: 0.8,
      depthWrite: false,
    });
    const netMesh = new THREE.Mesh(netGeo, netMat);
    netMesh.position.set(0, NET.height * 0.5, 0);
    this.scene.add(netMesh);

    const tapeGeo = new THREE.BoxGeometry(NET.halfWidth * 2, 0.055, 0.025);
    const tapeMat = new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.45 });
    const tape = new THREE.Mesh(tapeGeo, tapeMat);
    tape.position.set(0, NET.topY - 0.025, 0);
    tape.castShadow = true;
    this.scene.add(tape);

    const strapGeo = new THREE.BoxGeometry(0.05, NET.height, 0.03);
    const strap = new THREE.Mesh(strapGeo, tapeMat);
    strap.position.set(0, NET.height * 0.5, 0);
    this.scene.add(strap);

    const postGeo = new THREE.CylinderGeometry(0.045, 0.05, NET.height + 0.14, 14);
    const postMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, metalness: 0.65, roughness: 0.35 });
    for (const sx of [-1, 1]) {
      const post = new THREE.Mesh(postGeo, postMat);
      post.position.set(sx * NET.halfWidth, (NET.height + 0.14) * 0.5, 0);
      post.castShadow = true;
      this.scene.add(post);
    }
  }

  _getCourtTexture(envKey) {
    if (!this._courtTextureCache.has(envKey)) {
      this._courtTextureCache.set(envKey, createCourtTexture(envKey));
    }
    return this._courtTextureCache.get(envKey);
  }

  _getSkyTexture(timeKey) {
    if (!this._skyTextureCache.has(timeKey)) {
      this._skyTextureCache.set(timeKey, createSkyTexture(timeKey));
    }
    return this._skyTextureCache.get(timeKey);
  }

  setEnvironment(envKey = this.environment, timeKey = this.timeOfDay) {
    const env = ENVIRONMENT_PRESETS[envKey] ? envKey : 'hard';
    const tod = TIME_PRESETS[timeKey] ? timeKey : 'day';
    this.environment = env;
    this.timeOfDay = tod;

    const envCfg = ENVIRONMENT_PRESETS[env];
    const timeCfg = TIME_PRESETS[tod];

    this.courtMat.map = this._getCourtTexture(env);
    this.courtMat.roughness = envCfg.roughness;
    this.courtMat.needsUpdate = true;

    this.apronMat.color.setHex(envCfg.apron);
    this.wallMat.color.setHex(envCfg.wallColor);
    this.standMat.color.setHex(envCfg.standColor);

    this.skyMat.map = this._getSkyTexture(tod);
    this.skyMat.needsUpdate = true;
    this.scene.background.setHex(timeCfg.fogColor);
    this.scene.fog.color.setHex(timeCfg.fogColor);
    this.scene.fog.density = env === 'indoor' ? 0.005 : timeCfg.fogDensity;

    this.hemiLight.color.setHex(timeCfg.hemiSky);
    this.hemiLight.groundColor.setHex(env === 'clay' ? 0x6b2d17 : timeCfg.hemiGround);
    this.hemiLight.intensity = timeCfg.hemiInt;

    this.keyLight.color.setHex(timeCfg.keyColor);
    this.keyLight.intensity = timeCfg.keyInt;
    this.keyLight.position.set(...timeCfg.keyPos);

    this.rimLight.color.setHex(timeCfg.rimColor);
    this.rimLight.intensity = timeCfg.rimInt;
    this.rimLight.position.set(...timeCfg.rimPos);

    this.renderer.toneMappingExposure = timeCfg.exposure;
    this.floodBulbMat.emissiveIntensity = timeCfg.floodlightsOn ? 2.4 : 0.0;
    this._shadowDiscBaseOpacity = timeCfg.shadowDiscOpacity;
  }

  _buildBallAndTrail() {
    const ballGeo = new THREE.SphereGeometry(BASE_BALL_RADIUS, 28, 20);
    const ballMat = new THREE.MeshStandardMaterial({
      map: createBallTexture(),
      roughness: 0.48,
      metalness: 0.02,
      emissive: 0x3b4800,
      emissiveIntensity: 0.26,
    });
    this.ballMesh = new THREE.Mesh(ballGeo, ballMat);
    this.ballMesh.castShadow = true;
    this.scene.add(this.ballMesh);

    const discGeo = new THREE.PlaneGeometry(BASE_BALL_RADIUS * 3.1, BASE_BALL_RADIUS * 3.1);
    const discMat = new THREE.MeshBasicMaterial({
      map: createShadowDiscTexture(),
      transparent: true,
      depthWrite: false,
    });
    this.ballShadowDisc = new THREE.Mesh(discGeo, discMat);
    this.ballShadowDisc.rotation.x = -Math.PI * 0.5;
    this.scene.add(this.ballShadowDisc);

    this.trailCount = 26;
    this.trailPoints = Array.from({ length: this.trailCount }, () => new THREE.Vector3());
    const posArr = new Float32Array(this.trailCount * 3);
    const colArr = new Float32Array(this.trailCount * 3);
    const trailGeo = new THREE.BufferGeometry();
    trailGeo.setAttribute('position', new THREE.BufferAttribute(posArr, 3));
    trailGeo.setAttribute('color', new THREE.BufferAttribute(colArr, 3));
    const trailMat = new THREE.LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.84,
    });
    this.trailLine = new THREE.Line(trailGeo, trailMat);
    this.trailLine.frustumCulled = false;
    this.scene.add(this.trailLine);

    // High-contrast pre-bounce target indicator (clearly visible on both halves of the court)
    this.landingMarker = new THREE.Group();
    this.landingMarker.visible = false;

    const shadowBackMat = new THREE.MeshBasicMaterial({
      color: 0x020617,
      transparent: true,
      opacity: 0.78,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const shadowBackRing = new THREE.Mesh(new THREE.RingGeometry(0.32, 0.56, 40), shadowBackMat);
    shadowBackRing.rotation.x = -Math.PI * 0.5;
    this.landingMarker.add(shadowBackRing);

    this._landingOuterMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.98,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const outerRing = new THREE.Mesh(new THREE.RingGeometry(0.38, 0.50, 40), this._landingOuterMat);
    outerRing.rotation.x = -Math.PI * 0.5;
    outerRing.position.y = 0.002;
    this.landingMarker.add(outerRing);

    this._landingPulseMat = new THREE.MeshBasicMaterial({
      color: 0x60a5fa,
      transparent: true,
      opacity: 0.98,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    this._landingPulseRing = new THREE.Mesh(new THREE.RingGeometry(0.21, 0.31, 40), this._landingPulseMat);
    this._landingPulseRing.rotation.x = -Math.PI * 0.5;
    this._landingPulseRing.position.y = 0.003;
    this.landingMarker.add(this._landingPulseRing);

    this._landingCoreMat = new THREE.MeshBasicMaterial({
      color: 0x3b82f6,
      transparent: true,
      opacity: 1.0,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const coreDot = new THREE.Mesh(new THREE.CircleGeometry(0.12, 24), this._landingCoreMat);
    coreDot.rotation.x = -Math.PI * 0.5;
    coreDot.position.y = 0.004;
    this.landingMarker.add(coreDot);

    // Vertical halo beacon so far-court bounces read clearly from baseline camera
    this._landingPinMat = new THREE.MeshBasicMaterial({
      color: 0x60a5fa,
      transparent: true,
      opacity: 0.56,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const pinMesh = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.16, 0.72, 16, 1, true), this._landingPinMat);
    pinMesh.position.y = 0.36;
    this.landingMarker.add(pinMesh);

    this.scene.add(this.landingMarker);

    // High-contrast aim ring on opponent's court showing where Left/Right & Short/Deep aim targets
    this.aimMarker = new THREE.Group();
    this.aimMarker.visible = false;
    const aimBackMat = new THREE.MeshBasicMaterial({
      color: 0x020617,
      transparent: true,
      opacity: 0.76,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const aimBack = new THREE.Mesh(new THREE.RingGeometry(0.22, 0.44, 32), aimBackMat);
    aimBack.rotation.x = -Math.PI * 0.5;
    this.aimMarker.add(aimBack);

    const aimWhiteMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.98,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const aimWhiteRing = new THREE.Mesh(new THREE.RingGeometry(0.26, 0.39, 32), aimWhiteMat);
    aimWhiteRing.rotation.x = -Math.PI * 0.5;
    aimWhiteRing.position.y = 0.002;
    this.aimMarker.add(aimWhiteRing);

    this._aimRingMat = new THREE.MeshBasicMaterial({
      color: 0x22d3ee,
      transparent: true,
      opacity: 0.98,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const aimDot = new THREE.Mesh(new THREE.CircleGeometry(0.14, 24), this._aimRingMat);
    aimDot.rotation.x = -Math.PI * 0.5;
    aimDot.position.y = 0.003;
    this.aimMarker.add(aimDot);
    this.scene.add(this.aimMarker);
  }

  _buildRackets() {
    this.paddleMeshes = [
      createTennisRacketMesh(0x38bdf8),
      createTennisRacketMesh(0xf97316),
    ];
    this.scene.add(this.paddleMeshes[0]);
    this.scene.add(this.paddleMeshes[1]);
  }

  spawnBounceRing(pos, isNet = false, inBounds = true) {
    const geo = new THREE.RingGeometry(0.08, 0.16, 24);
    const color = isNet ? 0xfacc15 : inBounds ? 0x38bdf8 : 0xef4444;
    const mat = new THREE.MeshBasicMaterial({
      color,
      transparent: true,
      opacity: 0.88,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(pos.x, pos.y + 0.012, pos.z);
    if (!isNet) mesh.rotation.x = -Math.PI * 0.5;
    this.scene.add(mesh);
    this.bounceRings.push({ mesh, age: 0, maxAge: 0.45 });
  }

  resetTrail(pos) {
    for (let i = 0; i < this.trailCount; i++) {
      this.trailPoints[i].set(pos.x, pos.y, pos.z);
    }
  }

  updateLandingMarker(info) {
    if (!info || !info.pos) {
      this.landingMarker.visible = false;
      return;
    }
    this.landingMarker.visible = true;
    this.landingMarker.position.set(info.pos.x, 0.018, info.pos.z);
    // Slightly larger scale on the far half so it remains crisp from behind P1's baseline
    const distFromCam = Math.hypot(
      this.camera.position.x - info.pos.x,
      this.camera.position.z - info.pos.z
    );
    const markerScale = Math.max(0.95, Math.min(1.45, 0.72 + distFromCam * 0.022));
    this.landingMarker.scale.setScalar(markerScale);

    this._landingOuterMat.color.setHex(0xffffff);
    this._landingPulseMat.color.setHex(0x60a5fa);
    this._landingCoreMat.color.setHex(0x3b82f6);
    this._landingPinMat.color.setHex(0x60a5fa);
    const tNorm = Math.max(0, Math.min(1, (info.timeRemaining ?? 0.5) / 1.4));
    this._landingPulseRing.scale.setScalar(0.55 + tNorm * 1.25);
  }

  updateAimMarker(pos, dt = 1 / 60) {
    if (!pos) {
      this.aimMarker.visible = false;
      return;
    }
    const wasVisible = this.aimMarker.visible;
    this.aimMarker.visible = true;
    if (!wasVisible) {
      this.aimMarker.position.set(pos.x, 0.022, pos.z);
    } else {
      const alpha = 1 - Math.exp(-18 * Math.max(0.001, dt));
      this.aimMarker.position.x += (pos.x - this.aimMarker.position.x) * alpha;
      this.aimMarker.position.y = 0.022;
      this.aimMarker.position.z += (pos.z - this.aimMarker.position.z) * alpha;
    }
    const distFromCam = Math.hypot(
      this.camera.position.x - this.aimMarker.position.x,
      this.camera.position.z - this.aimMarker.position.z
    );
    this.aimMarker.scale.setScalar(Math.max(1.05, Math.min(1.85, 0.85 + distFromCam * 0.032)));
  }

  updateCamera(mode, cameraPreset, focusPaddle, dt, customCam = null) {
    let view = cameraPreset;
    const localSide = focusPaddle ? focusPaddle.side : 1;
    if (view === 'auto') {
      if (mode === 'local') view = 'broadcast';
      else view = localSide === -1 ? 'p2' : 'p1';
    }

    if (view === 'custom') {
      const s = localSide;
      const px = focusPaddle ? focusPaddle.pos.x : 0;
      const pz = focusPaddle ? focusPaddle.pos.z : s * 12.4 * COURT_SCALE;
      const camY = customCam?.height ?? 5.50;
      const fwd = customCam?.forward ?? -6.0;
      const pitchDeg = customCam?.pitch ?? -25;
      const pitchRad = (pitchDeg * Math.PI) / 180;

      const camX = px * 0.84;
      const camZ = pz - s * fwd;
      const lookDist = 12.0;

      this.desiredCamPos.set(camX, camY, camZ);
      this.desiredLookAt.set(
        px * 0.45,
        camY + Math.sin(pitchRad) * lookDist,
        camZ - s * Math.cos(pitchRad) * lookDist
      );
    } else if (view === 'p1' || view === 'p2') {
      const s = view === 'p2' ? -1 : 1;
      const px = focusPaddle ? focusPaddle.pos.x : 0;
      const pz = focusPaddle ? focusPaddle.pos.z : s * 12.4 * COURT_SCALE;

      const camX = px * 0.84;
      const camZ = pz + s * 5.8;
      const camY = 3.45;

      this.desiredCamPos.set(camX, camY, camZ);
      this.desiredLookAt.set(px * 0.45, 0.95, -s * 3.8);
    } else if (view === 'broadcast') {
      this.desiredCamPos.set(14.2, 11.4, 16.8);
      this.desiredLookAt.set(0, 0.8, 0);
    } else {
      this.desiredCamPos.set(20.5, 7.5, 0.0);
      this.desiredLookAt.set(0, 0.8, 0);
    }

    const targetFov = view === 'custom' ? (customCam?.fov ?? 50) : 48;
    if (this.camera.fov !== targetFov) {
      this.camera.fov = targetFov;
      this.camera.updateProjectionMatrix();
    }

    const alpha = 1 - Math.exp(-9 * dt);
    this.camera.position.lerp(this.desiredCamPos, alpha);
    this.cameraTarget.lerp(this.desiredLookAt, alpha);
    this.camera.lookAt(this.cameraTarget);
  }

  syncState(ball, paddles, dt) {
    const ballScale = BALL.radius / BASE_BALL_RADIUS;
    this.ballMesh.scale.setScalar(ballScale);
    this.ballMesh.position.set(ball.pos.x, ball.pos.y, ball.pos.z);

    const spinMag = Math.hypot(ball.spin.x, ball.spin.y, ball.spin.z);
    if (ball.active && spinMag > 0.1) {
      this._spinAxis.set(ball.spin.x / spinMag, ball.spin.y / spinMag, ball.spin.z / spinMag);
      this._deltaQuat.setFromAxisAngle(this._spinAxis, spinMag * dt);
      this.ballMesh.quaternion.premultiply(this._deltaQuat);
    }

    // Crisp ground projection disc proportional to dynamic ball radius
    const hAbove = Math.max(0, ball.pos.y - BALL.radius);
    const shadowScale = ballScale * Math.max(0.75, 1.0 + hAbove * 0.12);
    this.ballShadowDisc.position.set(ball.pos.x, 0.008, ball.pos.z);
    this.ballShadowDisc.scale.setScalar(shadowScale);
    this.ballShadowDisc.material.opacity = Math.max(0.28, this._shadowDiscBaseOpacity - hAbove * 0.12);

    if (ball.active) {
      for (let i = this.trailCount - 1; i > 0; i--) {
        this.trailPoints[i].copy(this.trailPoints[i - 1]);
      }
      this.trailPoints[0].set(ball.pos.x, ball.pos.y, ball.pos.z);
      const posAttr = this.trailLine.geometry.attributes.position;
      const colAttr = this.trailLine.geometry.attributes.color;
      const speed = Math.hypot(ball.vel.x, ball.vel.y, ball.vel.z);
      const speedNorm = Math.min(1, speed / 22);

      for (let i = 0; i < this.trailCount; i++) {
        const pt = this.trailPoints[i];
        posAttr.setXYZ(i, pt.x, pt.y, pt.z);
        const fade = Math.pow(1 - i / (this.trailCount - 1), 1.5) * speedNorm;
        colAttr.setXYZ(i, 0.9 * fade, 1.0 * fade, 0.2 * fade);
      }
      posAttr.needsUpdate = true;
      colAttr.needsUpdate = true;
      this.trailLine.visible = speed > 2.0;
    } else {
      this.trailLine.visible = false;
    }

    for (let i = 0; i < 2; i++) {
      const p = paddles[i];
      const mesh = this.paddleMeshes[i];
      if (!p) continue;
      mesh.position.set(p.pos.x, p.pos.y, p.pos.z);
      const { right, up, normal } = computePaddleBasis(p);
      this._basisMat.makeBasis(
        new THREE.Vector3(right.x, right.y, right.z),
        new THREE.Vector3(up.x, up.y, up.z),
        new THREE.Vector3(normal.x, normal.y, normal.z)
      );
      mesh.quaternion.setFromRotationMatrix(this._basisMat);
    }

    for (let i = this.bounceRings.length - 1; i >= 0; i--) {
      const r = this.bounceRings[i];
      r.age += dt;
      const t = r.age / r.maxAge;
      if (t >= 1) {
        this.scene.remove(r.mesh);
        r.mesh.geometry.dispose();
        r.mesh.material.dispose();
        this.bounceRings.splice(i, 1);
      } else {
        r.mesh.scale.setScalar(1 + t * 2.6);
        r.mesh.material.opacity = (1 - t) * 0.78;
      }
    }
  }

  resize() {
    const parent = this.canvas.parentElement;
    const width = parent ? parent.clientWidth : window.innerWidth;
    const height = parent ? parent.clientHeight : window.innerHeight;
    if (width <= 0 || height <= 0) return;
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height, false);
  }

  render() {
    this.renderer.render(this.scene, this.camera);
  }
}
