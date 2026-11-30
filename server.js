'use strict';
/*
 * Remote Arcade server: serves the website + WebSocket signaling.
 * It never sees video or key presses. It only introduces the host and the
 * player to each other so WebRTC can connect them directly (or via TURN).
 *
 * All settings come from environment variables (see .env.example).
 */
try { require('dotenv').config(); } catch (e) { /* dotenv is optional */ }

const http = require('http');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');
const { WebSocketServer } = require('ws');
const { getIceServers, hasTurn, describeIce } = require('./ice');

// ---- Configuration -----------------------------------------------------------
const PORT = Number(process.env.PORT) || 3000; // hosting platforms set PORT
const IS_PROD = process.env.NODE_ENV === 'production';
const HOST_KEY = process.env.HOST_KEY || '';
const TRUST_PROXY_HOPS = Number(process.env.TRUST_PROXY_HOPS !== undefined ? process.env.TRUST_PROXY_HOPS : (IS_PROD ? 1 : 0)) || 0;
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean);
const MAX_ROOMS = Number(process.env.MAX_ROOMS) || 20;
const MAX_SESSION_MS = (Number(process.env.MAX_SESSION_MINUTES) || 360) * 60 * 1000;
const APPROVAL_TIMEOUT_MS = (Number(process.env.JOIN_APPROVAL_TIMEOUT_SECONDS) || 60) * 1000;
const HOST_GRACE_MS = 30 * 1000; // how long a dropped host may come back
const MAX_CONN_PER_IP = Number(process.env.MAX_CONN_PER_IP) || 10;
const PUBLIC_DIR = path.join(__dirname, 'public');
const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;

// ---- Small helpers -------------------------------------------------------------
function getLanAddresses() {
  const out = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if ((net.family === 'IPv4' || net.family === 4) && !net.internal) out.push(net.address);
    }
  }
  return out;
}
const normalizeIp = (ip) => (ip || '').replace(/^::ffff:/, '');

// True only if the TCP connection itself comes from this very machine.
// (Behind a proxy the connection comes from the proxy, so this is false for the internet.)
function isThisMachine(socketIp) {
  const a = normalizeIp(socketIp);
  return a === '127.0.0.1' || a === '::1' || getLanAddresses().includes(a);
}

// The visitor's address, used only for rate limiting.
function clientIp(req) {
  const socketIp = normalizeIp(req.socket.remoteAddress);
  if (!TRUST_PROXY_HOPS) return socketIp;
  const parts = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return socketIp;
  return normalizeIp(parts[Math.max(0, parts.length - TRUST_PROXY_HOPS)]);
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return !IS_PROD; // browsers always send Origin on WebSocket
  let u;
  try { u = new URL(origin); } catch { return false; }
  if (ALLOWED_ORIGINS.length) return ALLOWED_ORIGINS.includes(u.origin);
  return u.host === req.headers.host;
}

// Simple fixed-window counters for rate limiting.
const buckets = new Map();
function hit(bucket, key, limit, windowMs) {
  const k = bucket + '|' + key;
  const now = Date.now();
  let e = buckets.get(k);
  if (!e || now > e.resetAt) { e = { count: 0, resetAt: now + windowMs }; buckets.set(k, e); }
  e.count++;
  return e.count <= limit;
}
function isOver(bucket, key, limit) {
  const e = buckets.get(bucket + '|' + key);
  return !!e && Date.now() <= e.resetAt && e.count >= limit;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, e] of buckets) if (now > e.resetAt) buckets.delete(k);
  for (const [k, e] of endedSessions) if (now - e.at > 24 * 3600 * 1000) endedSessions.delete(k);
}, 60 * 1000).unref();

// ---- HTTP (website) --------------------------------------------------------------
const app = express();
app.disable('x-powered-by');
if (TRUST_PROXY_HOPS) app.set('trust proxy', TRUST_PROXY_HOPS);

// Use HTTPS in production (the hosting platform terminates TLS and tells us via this header).
app.use((req, res, next) => {
  if (IS_PROD && TRUST_PROXY_HOPS && req.headers['x-forwarded-proto'] === 'http') {
    return res.redirect(301, 'https://' + req.headers.host + req.originalUrl);
  }
  next();
});

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer'); // keeps invite links out of Referer headers
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
    "media-src 'self' blob:; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  if (IS_PROD) res.setHeader('Strict-Transport-Security', 'max-age=15552000');
  next();
});

app.use(rateLimit({ windowMs: 60 * 1000, limit: 300, standardHeaders: 'draft-7', legacyHeaders: false }));

app.get('/healthz', (req, res) => res.type('text').send('ok'));

// LAN addresses are only handed out to the machine itself (used for same-Wi-Fi testing).
app.get('/api/info', (req, res) => {
  if (!isThisMachine(req.socket.remoteAddress)) return res.status(404).end();
  res.json({ port: PORT, addresses: getLanAddresses() });
});

// Invite links look like /play/<token>. The page reads the token from the address bar.
app.get('/play/:token', (req, res) => {
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(PUBLIC_DIR, 'player.html'));
});

app.use(express.static(PUBLIC_DIR));

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });

// ---- Sessions ----------------------------------------------------------------------
const rooms = new Map();         // token -> room
const endedSessions = new Map(); // token -> { reason, at }  (so players get a clear message)
const connPerIp = new Map();

const ENDED_TEXT = {
  'host-stopped': 'The host ended this session.',
  'host-offline': 'The host went offline and the session was closed.',
  expired: 'This session reached its time limit and was closed.',
};

function send(ws, obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}
function sendError(ws, code, message) {
  send(ws, { type: 'error', code, message });
}

function detach(ws) { if (ws) { ws.room = null; ws.role = null; } }

function releasePlayer(room, notifyType, extra) {
  const p = room.player;
  if (!p) return;
  clearTimeout(room.approvalTimer);
  room.player = null;
  room.approved = false;
  detach(p);
  if (notifyType) send(p, Object.assign({ type: notifyType }, extra || {}));
}

function endRoom(room, reason) {
  if (!rooms.has(room.token)) return;
  clearTimeout(room.approvalTimer);
  clearTimeout(room.hostOfflineTimer);
  clearTimeout(room.expiryTimer);
  rooms.delete(room.token);
  endedSessions.set(room.token, { reason, at: Date.now() });
  if (endedSessions.size > 500) endedSessions.delete(endedSessions.keys().next().value);
  const { host, player } = room;
  room.host = null;
  room.player = null;
  if (player) { send(player, { type: 'session-ended', reason }); detach(player); }
  if (host) { send(host, { type: 'session-ended', reason }); detach(host); }
}

function onSocketClosed(ws) {
  const room = ws.room;
  if (!room) return;
  if (ws.role === 'host' && room.host === ws) {
    // The host's connection dropped. Give them a short time to come back.
    room.host = null;
    detach(ws);
    send(room.player, { type: 'host-offline' });
    clearTimeout(room.hostOfflineTimer);
    room.hostOfflineTimer = setTimeout(() => endRoom(room, 'host-offline'), HOST_GRACE_MS);
  } else if (ws.role === 'player' && room.player === ws) {
    releasePlayer(room, null);
    send(room.host, { type: 'player-left' });
  }
}

// ---- WebSocket protocol ----------------------------------------------------------------
wss.on('connection', (ws, req) => {
  if (!originAllowed(req)) { ws.close(1008, 'Origin not allowed'); return; }
  const ip = clientIp(req);
  const n = (connPerIp.get(ip) || 0) + 1;
  if (n > MAX_CONN_PER_IP) { ws.close(1013, 'Too many connections'); return; }
  connPerIp.set(ip, n);

  ws.ip = ip;
  ws.socketIp = normalizeIp(req.socket.remoteAddress);
  ws.role = null;
  ws.room = null;
  ws.isAlive = true;
  ws.winStart = Date.now();
  ws.winCount = 0;

  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', (raw, isBinary) => {
    if (isBinary) return;
    handleMessage(ws, raw).catch((err) => console.error('[ws] handler error:', err.message));
  });
  ws.on('close', () => {
    const c = (connPerIp.get(ip) || 1) - 1;
    if (c <= 0) connPerIp.delete(ip); else connPerIp.set(ip, c);
    onSocketClosed(ws);
  });
  ws.on('error', () => {});
});

function newRoom(host) {
  const room = {
    token: crypto.randomBytes(16).toString('base64url'),       // 128-bit invite token
    hostSecret: crypto.randomBytes(24).toString('base64url'),  // lets the host resume after a drop
    host, player: null, approved: false,
    approvalTimer: null, hostOfflineTimer: null, expiryTimer: null,
    joinWindowStart: Date.now(), joinCount: 0,
  };
  room.expiryTimer = setTimeout(() => endRoom(room, 'expired'), MAX_SESSION_MS);
  return room;
}

async function handleMessage(ws, raw) {
  const now = Date.now();
  if (now - ws.winStart > 10000) { ws.winStart = now; ws.winCount = 0; }
  if (++ws.winCount > 300) { ws.close(1008, 'Too many messages'); return; }

  let msg;
  try { msg = JSON.parse(raw.toString()); } catch { return; }
  if (!msg || typeof msg.type !== 'string') return;

  switch (msg.type) {
    case 'ping':
      send(ws, { type: 'pong' });
      break;

    case 'create-room': {
      if (ws.role) return;
      if (isOver('badhost', ws.ip, 6) || !hit('create', ws.ip, 10, 10 * 60 * 1000)) {
        return sendError(ws, 'RATE_LIMITED', 'Too many attempts. Wait a few minutes and try again.');
      }
      if (HOST_KEY) {
        if (!msg.hostKey) return sendError(ws, 'HOST_AUTH_REQUIRED', 'Enter the host password to start a session.');
        if (!safeEqual(msg.hostKey, HOST_KEY)) {
          hit('badhost', ws.ip, 6, 10 * 60 * 1000);
          return sendError(ws, 'HOST_AUTH_FAILED', 'Wrong host password.');
        }
      } else if (!isThisMachine(ws.socketIp)) {
        return sendError(ws, 'HOST_NOT_ALLOWED',
          'This server has no HOST_KEY set, so only the machine running it can host. Set the HOST_KEY environment variable.');
      }
      if (rooms.size >= MAX_ROOMS) return sendError(ws, 'SERVER_FULL', 'The server is busy. Try again later.');
      const room = newRoom(ws);
      rooms.set(room.token, room);
      ws.role = 'host';
      ws.room = room;
      send(ws, { type: 'created', token: room.token, hostSecret: room.hostSecret, turnConfigured: hasTurn() });
      break;
    }

    case 'resume-room': {
      if (ws.role) return;
      if (isOver('badhost', ws.ip, 6)) return sendError(ws, 'RATE_LIMITED', 'Too many attempts. Wait a few minutes.');
      const room = rooms.get(String(msg.token || ''));
      if (!room || !safeEqual(String(msg.hostSecret || ''), room.hostSecret)) {
        hit('badhost', ws.ip, 6, 10 * 60 * 1000);
        return sendError(ws, 'SESSION_NOT_FOUND', 'That session no longer exists on the server.');
      }
      if (room.host && room.host !== ws) { const old = room.host; detach(old); old.close(4000, 'Replaced'); }
      clearTimeout(room.hostOfflineTimer);
      room.host = ws;
      ws.role = 'host';
      ws.room = room;
      send(ws, { type: 'resumed', turnConfigured: hasTurn(), hasPlayer: !!room.player, approved: room.approved });
      if (room.player) {
        send(room.player, { type: 'host-back' });
        if (!room.approved) send(ws, { type: 'join-request' });
      }
      break;
    }

    case 'join-room': {
      if (ws.role) return;
      if (isOver('badjoin', ws.ip, 8) || !hit('join', ws.ip, 30, 60 * 1000)) {
        return sendError(ws, 'RATE_LIMITED', 'Too many attempts. Wait a minute and try again.');
      }
      const token = String(msg.token || '');
      const room = TOKEN_RE.test(token) ? rooms.get(token) : null;
      if (!room) {
        const ended = TOKEN_RE.test(token) ? endedSessions.get(token) : null;
        if (ended) return sendError(ws, 'SESSION_ENDED', ENDED_TEXT[ended.reason] || 'This session has ended.');
        hit('badjoin', ws.ip, 8, 60 * 1000);
        return sendError(ws, 'SESSION_NOT_FOUND', 'This invite link is not valid. Ask the host for a new link.');
      }
      if (!room.host) return sendError(ws, 'HOST_OFFLINE', 'The host is offline right now. Ask them to check their connection, then try again.');
      if (room.player) return sendError(ws, 'ROOM_BUSY', 'Someone is already playing in this session. Only one player is allowed at a time.');
      if (now - room.joinWindowStart > 60000) { room.joinWindowStart = now; room.joinCount = 0; }
      if (++room.joinCount > 12) return sendError(ws, 'RATE_LIMITED', 'Too many join requests for this session.');

      room.player = ws;
      room.approved = false;
      ws.role = 'player';
      ws.room = room;
      send(ws, { type: 'waiting' });
      send(room.host, { type: 'join-request' });
      clearTimeout(room.approvalTimer);
      room.approvalTimer = setTimeout(() => {
        if (room.player === ws && !room.approved) {
          releasePlayer(room, 'timeout');
          send(room.host, { type: 'player-left' });
        }
      }, APPROVAL_TIMEOUT_MS);
      break;
    }

    case 'approve': {
      const room = ws.room;
      if (ws.role !== 'host' || !room || !room.player || room.approved) return;
      const player = room.player;
      clearTimeout(room.approvalTimer);
      room.approved = true;
      const iceServers = await getIceServers(); // credentials are only issued after approval
      if (room.player !== player || !rooms.has(room.token) || room.host !== ws) return;
      send(player, { type: 'approved', iceServers });
      send(ws, { type: 'ice-config', iceServers });
      break;
    }

    case 'deny': {
      const room = ws.room;
      if (ws.role !== 'host' || !room || !room.player) return;
      releasePlayer(room, 'denied');
      break;
    }

    case 'kick': {
      const room = ws.room;
      if (ws.role !== 'host' || !room || !room.player) return;
      releasePlayer(room, 'kicked', { reason: msg.reason === 'connection-lost' ? 'connection-lost' : 'host' });
      break;
    }

    case 'signal': {
      const room = ws.room;
      if (!room || !room.approved || !msg.data || typeof msg.data !== 'object') return;
      const target = ws.role === 'host' ? room.player : room.host;
      send(target, { type: 'signal', data: msg.data });
      break;
    }

    case 'leave': {
      const room = ws.room;
      if (!room) return;
      if (ws.role === 'host') endRoom(room, 'host-stopped');
      else if (ws.role === 'player' && room.player === ws) {
        releasePlayer(room, null);
        send(room.host, { type: 'player-left' });
      }
      break;
    }

    default:
      break;
  }
}

// Detect dead connections
setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false;
    try { ws.ping(); } catch (e) { /* ignore */ }
  });
}, 30 * 1000).unref();

// ---- Start ------------------------------------------------------------------------------
server.listen(PORT, '0.0.0.0', () => {
  console.log('\n=== Remote Arcade is running on port ' + PORT + ' (' + (IS_PROD ? 'production' : 'development') + ') ===');
  console.log('Host page:   http://localhost:' + PORT + '/host.html');
  const lan = getLanAddresses();
  if (!IS_PROD && lan.length) console.log('Same Wi-Fi:  http://' + lan[0] + ':' + PORT + '/ (players use the invite link the host page shows)');
  console.log(describeIce());
  console.log(HOST_KEY ? 'Host password: set (HOST_KEY)' : 'Host password: NOT set -> only this machine can host');
  if (IS_PROD && !HOST_KEY) console.warn('WARNING: set HOST_KEY or nobody will be able to start a session on this public server.');
  if (IS_PROD && !hasTurn()) console.warn('WARNING: no TURN server configured. Players on strict networks will not connect.');
  console.log('');
});

process.on('SIGTERM', () => {
  console.log('SIGTERM received, shutting down...');
  wss.clients.forEach((ws) => ws.close(1001, 'Server restarting'));
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
});
