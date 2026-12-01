#!/usr/bin/env node
// Zero-dependency local WebSocket room relay + Cloudflare Quick Tunnel launcher for Real Tennis 3D.

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PAGES_URL = 'https://amaan12.github.io/RealTableTennis/';
const ROOM_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function makeRoomCode(len = 5) {
  let out = '';
  for (let i = 0; i < len; i++) {
    out += ROOM_CHARS[Math.floor(Math.random() * ROOM_CHARS.length)];
  }
  return out;
}

// --- Minimal RFC-6455 WebSocket Frame Helpers ---
function encodeWsFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

function sendWsJson(socket, obj) {
  if (!socket || socket.destroyed || !socket.writable) return;
  try {
    socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8')));
  } catch {}
}

function attachWsDecoder(socket, onJson, onClose) {
  let buf = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const opcode = b0 & 0x0f;
      const masked = Boolean(b1 & 0x80);
      let len = b1 & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        const bigLen = buf.readBigUInt64BE(2);
        if (bigLen > 16n * 1024n * 1024n) {
          socket.destroy();
          return;
        }
        len = Number(bigLen);
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + len) return;

      const maskKey = masked ? buf.subarray(offset, offset + 4) : null;
      const payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
      buf = buf.subarray(offset + maskLen + len);

      if (masked && maskKey) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= maskKey[i & 3];
        }
      }

      if (opcode === 0x8) {
        try { socket.write(encodeWsFrame(0x8, Buffer.alloc(0))); } catch {}
        socket.end();
        return;
      }
      if (opcode === 0x9) {
        try { socket.write(encodeWsFrame(0xA, payload)); } catch {}
        continue;
      }
      if (opcode === 0x1 || opcode === 0x0) {
        try {
          onJson(JSON.parse(payload.toString('utf8')));
        } catch {}
      }
    }
  });
  socket.on('close', onClose);
  socket.on('error', onClose);
}

// --- Room State ---
const rooms = new Map(); // roomId -> Map<peerId, { socket }>
let nextPeerNum = 1;

function getRoom(roomId) {
  let r = rooms.get(roomId);
  if (!r) {
    r = new Map();
    rooms.set(roomId, r);
  }
  return r;
}

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size }));
    return;
  }
  const cleanUrl = (req.url || '/').split('?')[0];
  const relPath = cleanUrl === '/' ? 'index.html' : cleanUrl.replace(/^\/+/, '');
  const fullPath = path.resolve(ROOT_DIR, relPath);
  if (!fullPath.startsWith(ROOT_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.readFile(fullPath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    res.end(content);
  });
});

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.destroy();
    return;
  }
  const accept = crypto
    .createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');

  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  socket.setNoDelay(true);

  const reqUrl = new URL(req.url || '/', 'http://localhost');
  const roomId = (reqUrl.searchParams.get('room') || 'default').slice(0, 64);
  const peerId = `p${nextPeerNum++}`;
  const room = getRoom(roomId);

  const existingIds = Array.from(room.keys());
  room.set(peerId, { socket });
  sendWsJson(socket, { t: 'self', peerId, peers: existingIds });

  for (const [otherId, entry] of room.entries()) {
    if (otherId !== peerId) {
      sendWsJson(entry.socket, { t: 'peer_join', peerId });
    }
  }

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    room.delete(peerId);
    for (const entry of room.values()) {
      sendWsJson(entry.socket, { t: 'peer_leave', peerId });
    }
    if (room.size === 0) rooms.delete(roomId);
  };

  attachWsDecoder(
    socket,
    (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.t === 'ping') {
        sendWsJson(socket, { t: 'pong', id: msg.id, at: msg.at });
        return;
      }
      if (msg.t === 'msg' && msg.action) {
        const out = { t: 'msg', from: peerId, action: msg.action, data: msg.data };
        if (msg.target) {
          const dst = room.get(msg.target);
          if (dst) sendWsJson(dst.socket, out);
        } else {
          for (const [otherId, entry] of room.entries()) {
            if (otherId !== peerId) sendWsJson(entry.socket, out);
          }
        }
      }
    },
    cleanup
  );
});

async function resolveCloudflaredBin() {
  const probe = spawnSync('cloudflared', ['--version'], { stdio: 'ignore' });
  if (probe.status === 0) return 'cloudflared';

  const cacheDir = path.join(os.homedir(), '.realtennis');
  const exeName = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  const cachedPath = path.join(cacheDir, exeName);
  if (fs.existsSync(cachedPath)) return cachedPath;

  const assetMap = {
    'win32-x64': 'cloudflared-windows-amd64.exe',
    'win32-ia32': 'cloudflared-windows-386.exe',
    'linux-x64': 'cloudflared-linux-amd64',
    'linux-arm64': 'cloudflared-linux-arm64',
    'darwin-arm64': 'cloudflared-darwin-arm64.tgz',
    'darwin-x64': 'cloudflared-darwin-amd64.tgz',
  };
  const asset = assetMap[`${process.platform}-${process.arch}`];
  if (!asset || asset.endsWith('.tgz')) return null;

  const url = `https://github.com/cloudflare/cloudflared/releases/latest/download/${asset}`;
  console.log('Downloading official cloudflared binary for free encrypted tunnel (one-time setup)...');
  try {
    const res = await fetch(url, { redirect: 'follow' });
    if (!res.ok) return null;
    const arr = Buffer.from(await res.arrayBuffer());
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(cachedPath, arr);
    if (process.platform !== 'win32') fs.chmodSync(cachedPath, 0o755);
    console.log('cloudflared ready!\n');
    return cachedPath;
  } catch {
    return null;
  }
}

function listenFirstFreePort(startPort) {
  return new Promise((resolve, reject) => {
    const tryPort = (port) => {
      const onErr = (err) => {
        if (err.code === 'EADDRINUSE' && port < startPort + 20) {
          server.removeListener('error', onErr);
          tryPort(port + 1);
        } else {
          reject(err);
        }
      };
      server.once('error', onErr);
      server.listen(port, '127.0.0.1', () => {
        server.removeListener('error', onErr);
        resolve(port);
      });
    };
    tryPort(startPort);
  });
}

async function main() {
  const port = await listenFirstFreePort(Number(process.env.PORT) || 8787);
  const roomCode = makeRoomCode(5);
  const localWs = `ws://127.0.0.1:${port}`;
  const hasStaticIndex = fs.existsSync(path.join(ROOT_DIR, 'index.html'));

  console.log(`\nReal Tennis 3D Local Relay running on ${localWs}`);

  const skipTunnel = process.env.NO_TUNNEL === '1' || process.argv.includes('--no-tunnel');
  const cfBin = skipTunnel ? null : await resolveCloudflaredBin();
  let tunnelProc = null;

  const cleanupAll = () => {
    if (tunnelProc && !tunnelProc.killed) {
      try { tunnelProc.kill(); } catch {}
    }
    try { server.close(); } catch {}
    process.exit(0);
  };
  process.on('SIGINT', cleanupAll);
  process.on('SIGTERM', cleanupAll);

  if (!cfBin) {
    if (!skipTunnel) {
      console.log('\ncloudflared not found (install via `winget install Cloudflare.cloudflared` or `brew install cloudflared`).');
    }
    if (hasStaticIndex) {
      console.log(`LAN / Same-PC Host: http://127.0.0.1:${port}/?relay=ws&ws=${encodeURIComponent(localWs)}&room=${roomCode}&role=host`);
    }
    return;
  }

  console.log('Starting free Cloudflare Quick Tunnel...');
  tunnelProc = spawn(cfBin, ['tunnel', '--url', `http://127.0.0.1:${port}`, '--no-autoupdate'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let printed = false;
  const onCfData = (chunk) => {
    if (printed) return;
    const text = chunk.toString('utf8');
    const match = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
    if (match) {
      printed = true;
      const httpsBase = match[0];
      const wssUrl = httpsBase.replace(/^https:/i, 'wss:');
      const friendUrl = `${PAGES_URL}?relay=ws&ws=${encodeURIComponent(wssUrl)}&room=${roomCode}`;
      const hostPagesUrl = `${PAGES_URL}?relay=ws&ws=${encodeURIComponent(wssUrl)}&room=${roomCode}&role=host`;
      const hostLocalUrl = hasStaticIndex
        ? `http://127.0.0.1:${port}/?relay=ws&ws=${encodeURIComponent(localWs)}&pub=${encodeURIComponent(wssUrl)}&room=${roomCode}&role=host`
        : hostPagesUrl;

      console.log('\n============================================================');
      console.log(`ROOM READY: ${roomCode}`);
      console.log('------------------------------------------------------------');
      console.log(`YOUR HOST LINK (click to open):\n  ${hostLocalUrl}\n`);
      console.log(`FRIEND INVITE LINK (send this to your friend):\n  ${friendUrl}`);
      console.log('============================================================');
      console.log('Keep this terminal open while playing. Press Ctrl+C to stop.\n');
    }
  };
  tunnelProc.stdout.on('data', onCfData);
  tunnelProc.stderr.on('data', onCfData);
  tunnelProc.on('exit', (code) => {
    if (!printed) {
      console.log(`\ncloudflared exited (${code}). Local WS still available at ${localWs}.`);
    }
  });
}

main().catch((err) => {
  console.error('Relay error:', err);
  process.exit(1);
});
