// Serverless WebRTC P2P multiplayer via Trystero (Nostr / MQTT / Torrent) + configurable STUN/TURN ICE.

const STRATEGY_URLS = {
  nostr: 'https://esm.sh/@trystero-p2p/nostr@0.27.0',
  mqtt: 'https://esm.sh/@trystero-p2p/mqtt@0.27.0',
  torrent: 'https://esm.sh/@trystero-p2p/torrent@0.27.0',
};

export const NET_CFG = {
  APP_ID: 'amaan12-realtennis-v1',
  PROTOCOL: 1,
  MAX_PLAYERS: 2,
  TICK_MS: 40, // 25 Hz authoritative state snapshot cap
  HEARTBEAT_MS: 1500,
  HOST_TIMEOUT_MS: 6000,
  ICE_TIMEOUT_MS: 25000,
  HELLO_RETRY_MS: 1200,
  TURN_CREDENTIALS_URL: '',
  ROOM_CHARS: 'ABCDEFGHJKMNPQRSTUVWXYZ23456789',
  ROOM_LEN: 5,
};

export const DEFAULT_ICE_SERVERS = [
  {
    urls: [
      'stun:stun.cloudflare.com:3478',
      'stun:stun.l.google.com:19302',
      'stun:stun1.l.google.com:19302',
      'stun:global.stun.twilio.com:3478',
    ],
  },
];

const ICE_STORAGE_KEY = 'realtennis_ice_json';
const TURN_CACHE_TTL_MS = 60_000;
let cachedTurnFetch = { url: '', at: 0, servers: [] };

export function generateRoomCode() {
  let code = '';
  for (let i = 0; i < NET_CFG.ROOM_LEN; i++) {
    code += NET_CFG.ROOM_CHARS[Math.floor(Math.random() * NET_CFG.ROOM_CHARS.length)];
  }
  return code;
}

export function sanitizeRoomCode(raw) {
  return String(raw || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 12);
}

export function getRoomFromUrl() {
  try {
    const params = new URLSearchParams(window.location.search);
    const code = sanitizeRoomCode(params.get('room'));
    return code.length >= 3 ? code : '';
  } catch {
    return '';
  }
}

export function buildInviteUrl(code) {
  const url = new URL(window.location.href);
  if (code) {
    url.searchParams.set('room', code);
  } else {
    url.searchParams.delete('room');
  }
  return url.toString();
}

export function setRoomInUrl(code) {
  try {
    window.history.replaceState({}, '', buildInviteUrl(code));
  } catch {
    // Ignore history restrictions in sandboxed iframes
  }
}

export function getSavedIceJson() {
  try {
    return localStorage.getItem(ICE_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

function normalizeIceList(parsed) {
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.iceServers)
    ? parsed.iceServers
    : [parsed];
  for (const item of list) {
    if (!item || (!item.urls && !item.url)) {
      throw new Error('Each ICE entry must have a "urls" field');
    }
  }
  return list;
}

function isHttpUrl(str) {
  return /^https?:\/\//i.test(str);
}

async function fetchTurnServersFromUrl(url) {
  const now = Date.now();
  if (cachedTurnFetch.url === url && now - cachedTurnFetch.at < TURN_CACHE_TTL_MS) {
    return cachedTurnFetch.servers;
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2500);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) return [];
    const parsed = await res.json();
    const list = normalizeIceList(parsed);
    cachedTurnFetch = { url, at: now, servers: list };
    return list;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export function saveIceJson(raw) {
  try {
    const trimmed = String(raw || '').trim();
    cachedTurnFetch = { url: '', at: 0, servers: [] };
    if (!trimmed) {
      localStorage.removeItem(ICE_STORAGE_KEY);
      return { ok: true, mode: 'default', iceServers: DEFAULT_ICE_SERVERS };
    }
    if (isHttpUrl(trimmed)) {
      new URL(trimmed);
      localStorage.setItem(ICE_STORAGE_KEY, trimmed);
      return { ok: true, mode: 'url', iceServers: DEFAULT_ICE_SERVERS };
    }
    const parsed = JSON.parse(trimmed);
    const list = normalizeIceList(parsed);
    localStorage.setItem(ICE_STORAGE_KEY, trimmed);
    return { ok: true, mode: 'json', iceServers: [...DEFAULT_ICE_SERVERS, ...list] };
  } catch (err) {
    return { ok: false, error: err.message || 'Invalid ICE JSON or TURN URL' };
  }
}

async function getActiveIceServers() {
  const raw = getSavedIceJson().trim();
  if (raw) {
    if (isHttpUrl(raw)) {
      const remote = await fetchTurnServersFromUrl(raw);
      return remote.length ? [...DEFAULT_ICE_SERVERS, ...remote] : DEFAULT_ICE_SERVERS;
    }
    try {
      const list = normalizeIceList(JSON.parse(raw));
      return [...DEFAULT_ICE_SERVERS, ...list];
    } catch {
      return DEFAULT_ICE_SERVERS;
    }
  }
  if (NET_CFG.TURN_CREDENTIALS_URL) {
    const remote = await fetchTurnServersFromUrl(NET_CFG.TURN_CREDENTIALS_URL);
    if (remote.length) return [...DEFAULT_ICE_SERVERS, ...remote];
  }
  return DEFAULT_ICE_SERVERS;
}

async function inspectPeerNat(peerInfo) {
  const pc = peerInfo?.connection || (typeof peerInfo?.getStats === 'function' ? peerInfo : null);
  if (!pc || typeof pc.getStats !== 'function') {
    return peerInfo?.direct === false ? 'Relayed (Mesh)' : 'P2P';
  }
  try {
    const stats = await pc.getStats();
    let localType = '';
    let remoteType = '';
    let nominatedPair = null;
    stats.forEach((report) => {
      if (report.type === 'transport' && report.selectedCandidatePairId) {
        nominatedPair = stats.get(report.selectedCandidatePairId);
      }
    });
    if (!nominatedPair) {
      stats.forEach((report) => {
        if (report.type === 'candidate-pair' && report.state === 'succeeded' && report.nominated) {
          nominatedPair = report;
        }
      });
    }
    if (nominatedPair) {
      localType = stats.get(nominatedPair.localCandidateId)?.candidateType || '';
      remoteType = stats.get(nominatedPair.remoteCandidateId)?.candidateType || '';
    }
    if (localType === 'relay' || remoteType === 'relay') return 'TURN Relay';
    if (localType === 'srflx' || remoteType === 'srflx' || localType === 'prflx' || remoteType === 'prflx') {
      return 'STUN NAT';
    }
    if (localType === 'host' && remoteType === 'host') return 'Direct LAN';
    return 'Direct P2P';
  } catch {
    return 'P2P';
  }
}

export class P2PNetwork {
  constructor(callbacks = {}) {
    this.onStatus = callbacks.onStatus || (() => {});
    this.onPing = callbacks.onPing || (() => {});
    this.onRemotePose = callbacks.onRemotePose || (() => {});
    this.onSnapshot = callbacks.onSnapshot || (() => {});
    this.onReliableMessage = callbacks.onReliableMessage || (() => {});
    this.onGuestHello = callbacks.onGuestHello || null;
    this.onWelcome = callbacks.onWelcome || (() => {});
    this.onConnected = callbacks.onConnected || (() => {});
    this.onDisconnected = callbacks.onDisconnected || (() => {});
    this.onTrafficRate = callbacks.onTrafficRate || (() => {});

    this.role = null; // 'host' | 'guest' | null
    this.strategy = 'nostr';
    this.roomCode = '';
    this.playerName = 'PLAYER';
    this.room = null;
    this.act = null;
    this.connected = false;
    this.rttMs = null;
    this.natType = '';
    this.txRate = 0;
    this.rxRate = 0;

    this._remotePeerId = '';
    this._connectedPeers = new Set();
    this._wiredPeers = new Set();
    this._sawSignalingPeer = false;
    this._iceFailed = false;
    this._lastHostMsgAt = 0;
    this._connectEpoch = 0;
    this._txCountWindow = 0;
    this._rxCountWindow = 0;
    this._joinTimer = null;
    this._monitorTimer = null;
    this._hbTimer = null;
    this._helloRetryTimer = null;
    this._preConnectDiagTimer = null;
    this._rateTimer = null;
  }

  _clearTimers() {
    for (const key of ['_joinTimer', '_helloRetryTimer', '_preConnectDiagTimer', '_monitorTimer', '_hbTimer', '_rateTimer']) {
      if (this[key]) {
        clearInterval(this[key]);
        clearTimeout(this[key]);
        this[key] = null;
      }
    }
  }

  _emitStatus(phase, text, extra = {}) {
    this.onStatus({
      phase,
      role: this.role,
      strategy: this.strategy,
      roomCode: this.roomCode,
      peerCount: this._connectedPeers.size,
      rttMs: this.rttMs,
      natType: this.natType,
      txRate: this.txRate,
      rxRate: this.rxRate,
      text,
      ...extra,
    });
  }

  async _connect({ targetRole, code, name, strategy }) {
    await this.disconnect();
    const myEpoch = ++this._connectEpoch;

    this.role = targetRole;
    this.strategy = STRATEGY_URLS[strategy] ? strategy : 'nostr';
    this.roomCode = sanitizeRoomCode(code) || generateRoomCode();
    this.playerName = String(name || 'PLAYER').trim().slice(0, 10) || 'PLAYER';

    this._emitStatus('signaling', `Connecting ${this.strategy.toUpperCase()}...`);

    try {
      const [mod, iceServers] = await Promise.all([
        import(STRATEGY_URLS[this.strategy]),
        getActiveIceServers(),
      ]);
      if (myEpoch !== this._connectEpoch) return { ok: false, error: 'Cancelled' };

      const { joinRoom } = mod;
      const joinedRoom = joinRoom(
        {
          appId: NET_CFG.APP_ID,
          rtcConfig: {
            iceServers,
            iceCandidatePoolSize: 4,
          },
        },
        `realtennis-v${NET_CFG.PROTOCOL}-${this.roomCode}`
      );
      this.room = joinedRoom;
      if (typeof joinedRoom.getSelf === 'function') {
        await joinedRoom.getSelf();
      }
      if (myEpoch !== this._connectEpoch) {
        try { await joinedRoom.leave(); } catch {}
        return { ok: false, error: 'Cancelled' };
      }

      this.act = {
        hello: joinedRoom.makeAction('hello'),
        welcome: joinedRoom.makeAction('welcome'),
        reject: joinedRoom.makeAction('reject'),
        pose: joinedRoom.makeAction('pose'),
        snap: joinedRoom.makeAction('snap'),
        ev: joinedRoom.makeAction('ev'),
        hb: joinedRoom.makeAction('hb'),
      };

      setRoomInUrl(this.roomCode);

      this._rateTimer = setInterval(() => {
        this.txRate = this._txCountWindow;
        this.rxRate = this._rxCountWindow;
        this._txCountWindow = 0;
        this._rxCountWindow = 0;
        this.onTrafficRate({ txRate: this.txRate, rxRate: this.rxRate });
      }, 1000);

      joinedRoom.onError?.((err) => {
        this._emitStatus('error', err?.message || 'Signaling/WebRTC error');
      });

      const wireDiag = (peerId, pcOverride = null) => {
        const peerInfo = this.room?.getPeers?.()?.[peerId];
        const pc = pcOverride || peerInfo?.connection || (typeof peerInfo?.getStats === 'function' ? peerInfo : null);
        if (!pc) return;
        const evaluate = () => {
          const st = pc.iceConnectionState || pc.connectionState;
          if (st === 'failed') {
            this._iceFailed = true;
            if (this.role === 'guest' && !this._remotePeerId) {
              this.natType = 'Blocked';
              this._emitStatus(
                'blocked',
                'NAT/Firewall blocked direct P2P (configure TURN in ICE drawer or switch MQTT/Torrent relay)'
              );
            }
          }
        };
        if (!this._wiredPeers.has(peerId)) {
          this._wiredPeers.add(peerId);
          pc.addEventListener?.('iceconnectionstatechange', evaluate);
          pc.addEventListener?.('connectionstatechange', evaluate);
        }
        evaluate();
      };

      if (this.role === 'host') {
        this.natType = 'Host';
        this.rttMs = 0;
        this._emitStatus('hosting', `Waiting in ${this.roomCode}...`);

        joinedRoom.onPeerJoin((info) => {
          const peerId = info?.peerId || info;
          this._connectedPeers.add(peerId);
          wireDiag(peerId);
        }, { replay: true });

        joinedRoom.onPeerLeave((info) => {
          const peerId = info?.peerId || info;
          this._connectedPeers.delete(peerId);
          if (peerId === this._remotePeerId) {
            this._remotePeerId = '';
            this.connected = false;
            this.natType = 'Host';
            this.rttMs = 0;
            this._emitStatus('hosting', `Peer left • Waiting in ${this.roomCode}`);
            this.onDisconnected('Guest left the room');
          }
        });

        const sampleHostNat = async () => {
          if (!this.room || this.role !== 'host' || !this._remotePeerId) return;
          try {
            const ping = await this.room.ping(this._remotePeerId);
            if (typeof ping === 'number') {
              this.rttMs = Math.round(ping);
              this.onPing(this.rttMs);
            }
          } catch {}
          const peerInfo = this.room.getPeers?.()?.[this._remotePeerId];
          this.natType = await inspectPeerNat(peerInfo);
          this._emitStatus('connected', `Connected (${this.natType})`);
        };

        this.act.hello.onMessage((data, meta) => {
          const peerId = meta?.peerId;
          if (!peerId) return;
          this._rxCountWindow++;
          this._connectedPeers.add(peerId);
          if (this._remotePeerId && this._remotePeerId !== peerId) {
            this.act.reject.send({ reason: 'Room full (2/2 players)' }, { target: peerId }).catch(() => {});
            return;
          }
          this._remotePeerId = peerId;
          this.connected = true;
          const welcomePayload = this.onGuestHello ? this.onGuestHello(peerId, data) : {};
          this._txCountWindow++;
          this.act.welcome.send(welcomePayload, { target: peerId }).catch(() => {});
          this._emitStatus('connected', `Connected (${this.roomCode})`);
          this.onConnected('host', data);
          setTimeout(sampleHostNat, 450);
        });

        this.act.pose.onMessage((data, meta) => {
          if (meta?.peerId !== this._remotePeerId) return;
          this._rxCountWindow++;
          this.onRemotePose(data);
        });

        this.act.ev.onMessage((data, meta) => {
          if (meta?.peerId !== this._remotePeerId) return;
          this._rxCountWindow++;
          this.onReliableMessage(data);
        });

        this._hbTimer = setInterval(() => {
          if (this.connected && this._remotePeerId) {
            this._txCountWindow++;
            this.act.hb.send({ t: Date.now() }, { target: this._remotePeerId }).catch(() => {});
          }
        }, NET_CFG.HEARTBEAT_MS);

        this._monitorTimer = setInterval(sampleHostNat, 2000);
        return { ok: true, roomCode: this.roomCode };
      }

      // Guest role
      this.natType = 'Signaling';
      this._emitStatus('joining', `Joining ${this.roomCode}...`);

      const sendHelloTo = (peerId) => {
        if (!this.act || this._remotePeerId) return;
        this.act.hello.send({ name: this.playerName, v: NET_CFG.PROTOCOL }, { target: peerId }).catch(() => {});
      };

      joinedRoom.onPeerJoin((info) => {
        const peerId = info?.peerId || info;
        this._connectedPeers.add(peerId);
        this._sawSignalingPeer = true;
        wireDiag(peerId);
        sendHelloTo(peerId);
      }, { replay: true });

      this._helloRetryTimer = setInterval(() => {
        if (!this.act || this.role !== 'guest' || this._remotePeerId) return;
        for (const pid of this._connectedPeers) sendHelloTo(pid);
      }, NET_CFG.HELLO_RETRY_MS);

      this._preConnectDiagTimer = setInterval(() => {
        if (!this.room || this.role !== 'guest' || this._remotePeerId) return;
        const peersMap = this.room.getPeers?.() || {};
        for (const [pid, pInfo] of Object.entries(peersMap)) {
          this._sawSignalingPeer = true;
          wireDiag(pid, pInfo?.connection || (typeof pInfo?.getStats === 'function' ? pInfo : null));
        }
      }, 750);

      joinedRoom.onPeerLeave((info) => {
        const peerId = info?.peerId || info;
        this._connectedPeers.delete(peerId);
        if (peerId === this._remotePeerId) {
          this._clearTimers();
          this.connected = false;
          this._emitStatus('disconnected', 'Host left the room');
          this.onDisconnected('Host left the room');
        }
      });

      this.act.reject.onMessage((data) => {
        this._clearTimers();
        this.connected = false;
        const reason = data?.reason || 'Unable to join room';
        this._emitStatus('rejected', reason);
        this.onDisconnected(reason);
      });

      const sampleGuestHost = async () => {
        if (!this.room || this.role !== 'guest' || !this._remotePeerId) return;
        if (Date.now() - this._lastHostMsgAt > NET_CFG.HOST_TIMEOUT_MS) {
          this._clearTimers();
          this.connected = false;
          this._emitStatus('disconnected', 'Host timed out');
          this.onDisconnected('Connection to Host timed out');
          return;
        }
        try {
          const ping = await this.room.ping(this._remotePeerId);
          if (typeof ping === 'number') {
            this.rttMs = Math.round(ping);
            this.onPing(this.rttMs);
          }
        } catch {}
        const peerInfo = this.room.getPeers?.()?.[this._remotePeerId];
        this.natType = await inspectPeerNat(peerInfo);
        this._emitStatus('connected', `Room ${this.roomCode}`);
      };

      this.act.welcome.onMessage((data, meta) => {
        const peerId = meta?.peerId;
        if (!peerId || !data) return;
        for (const k of ['_joinTimer', '_helloRetryTimer', '_preConnectDiagTimer']) {
          if (this[k]) { clearInterval(this[k]); clearTimeout(this[k]); this[k] = null; }
        }
        this._rxCountWindow++;
        this._remotePeerId = peerId;
        this.connected = true;
        this._lastHostMsgAt = Date.now();
        this.natType = 'P2P';
        this.onWelcome(data, peerId);
        this.onConnected('guest', data);
        this._emitStatus('connected', `Connected to ${this.roomCode}`);
        setTimeout(sampleGuestHost, 450);
        this._monitorTimer = setInterval(sampleGuestHost, 2000);
      });

      this.act.pose.onMessage((data, meta) => {
        if (meta?.peerId !== this._remotePeerId) return;
        this._rxCountWindow++;
        this._lastHostMsgAt = Date.now();
        this.onRemotePose(data);
      });

      this.act.snap.onMessage((data, meta) => {
        if (meta?.peerId !== this._remotePeerId) return;
        this._rxCountWindow++;
        this._lastHostMsgAt = Date.now();
        this.onSnapshot(data);
      });

      this.act.ev.onMessage((data, meta) => {
        if (meta?.peerId !== this._remotePeerId) return;
        this._rxCountWindow++;
        this._lastHostMsgAt = Date.now();
        this.onReliableMessage(data);
      });

      this.act.hb.onMessage((_, meta) => {
        if (meta?.peerId === this._remotePeerId) {
          this._rxCountWindow++;
          this._lastHostMsgAt = Date.now();
        }
      });

      this._joinTimer = setTimeout(() => {
        if (this.role !== 'guest' || this._remotePeerId) return;
        let text = 'Host did not respond in time';
        if (this._iceFailed) {
          text = 'Symmetric NAT / firewall blocked P2P — add TURN in ICE drawer or try MQTT/Torrent';
        } else if (!this._sawSignalingPeer) {
          text = `No peer found in room ${this.roomCode} on ${this.strategy.toUpperCase()}`;
        }
        this._emitStatus('blocked', text);
        this.onDisconnected(text);
      }, NET_CFG.ICE_TIMEOUT_MS);

      return { ok: true, roomCode: this.roomCode };
    } catch (err) {
      this._emitStatus('error', err?.message || 'Connection failed');
      return { ok: false, error: err?.message || 'Connection failed' };
    }
  }

  async hostRoom({ name, strategy = 'nostr' } = {}) {
    const res = await this._connect({ targetRole: 'host', name, strategy });
    return res.ok ? res.roomCode : null;
  }

  async joinRoom(code, { name, strategy = 'nostr' } = {}) {
    const clean = sanitizeRoomCode(code);
    if (clean.length < 3) {
      this._emitStatus('error', 'Enter room code');
      return false;
    }
    const res = await this._connect({ targetRole: 'guest', code: clean, name, strategy });
    return res.ok;
  }

  sendPose(pose) {
    if (!this.connected || !this.act?.pose || !this._remotePeerId) return;
    this._txCountWindow++;
    this.act.pose.send(
      {
        x: pose.x,
        zd: pose.zDist,
        h: pose.height,
        y: pose.yaw,
        p: pose.pitch,
        rl: pose.roll,
        rt: pose.rtPush,
        pw: pose.powerLevel ?? 0,
        px: pose.pos.x,
        py: pose.pos.y,
        pz: pose.pos.z,
        vx: pose.vel.x,
        vy: pose.vel.y,
        vz: pose.vel.z,
      },
      { target: this._remotePeerId }
    ).catch(() => {});
  }

  sendSnapshot(snap) {
    if (!this.connected || this.role !== 'host' || !this.act?.snap || !this._remotePeerId) return;
    this._txCountWindow++;
    this.act.snap.send(snap, { target: this._remotePeerId }).catch(() => {});
  }

  sendReliable(obj) {
    if (!this.connected || !this.act?.ev || !this._remotePeerId) return;
    this._txCountWindow++;
    this.act.ev.send(obj, { target: this._remotePeerId }).catch(() => {});
  }

  async disconnect() {
    this._connectEpoch++;
    this._clearTimers();
    const prevRoom = this.room;
    this.room = null;
    this.act = null;
    this.role = null;
    this.roomCode = '';
    this._remotePeerId = '';
    this.connected = false;
    this.rttMs = null;
    this.natType = '';
    this.txRate = 0;
    this.rxRate = 0;
    this._txCountWindow = 0;
    this._rxCountWindow = 0;
    this._sawSignalingPeer = false;
    this._iceFailed = false;
    this._connectedPeers.clear();
    this._wiredPeers.clear();
    if (prevRoom) {
      try {
        await prevRoom.leave();
      } catch {}
    }
    setRoomInUrl('');
    this._emitStatus('offline', 'Offline');
  }
}
