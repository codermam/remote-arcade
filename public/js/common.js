'use strict';

// Only these keys are ever accepted by the host. Everything else is ignored.
const ALLOWED_KEYS = [
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'KeyW', 'KeyA', 'KeyS', 'KeyD',
  'Space', 'Enter', 'KeyP',
];

// ws:// on http pages, wss:// (secure) on https pages. Always the same site that served the page,
// so there is nothing to change between local testing and the public server.
function wsUrl() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return proto + '//' + location.host + '/ws';
}

// Updates the coloured status pill. state: idle | connecting | waiting | live | error
function setStatus(box, state, text) {
  box.className = 'status ' + state;
  box.querySelector('.label').textContent = text;
}

// Small wrapper around WebSocket that speaks JSON messages.
// It also sends a tiny "ping" every 20 s so free hosting plans do not put the server to sleep
// while a game is running (the game video itself does not pass through the server).
class Signaling {
  constructor() { this.handlers = {}; this.ws = null; this.keepAlive = null; }

  connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl());
      this.ws = ws;
      ws.onopen = () => {
        this.keepAlive = setInterval(() => this.send({ type: 'ping' }), 20000);
        resolve();
      };
      ws.onerror = () => reject(new Error('Cannot reach the server. Check your internet connection and the address.'));
      ws.onmessage = (e) => {
        let m;
        try { m = JSON.parse(e.data); } catch { return; }
        (this.handlers[m.type] || []).forEach((f) => f(m));
      };
      ws.onclose = () => {
        clearInterval(this.keepAlive);
        (this.handlers.close || []).forEach((f) => f());
      };
    });
  }

  on(type, fn) { (this.handlers[type] = this.handlers[type] || []).push(fn); }
  send(obj) { if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(obj)); }
  close() {
    clearInterval(this.keepAlive);
    this.handlers = {};
    if (this.ws) this.ws.close();
  }
}

// Reads live numbers (fps, bitrate, round-trip time, route) from a peer connection.
function createStatsReader(pc) {
  let lastBytes = 0;
  let lastTime = 0;
  return async function read() {
    const out = { fps: null, kbps: null, rtt: null, route: null };
    let bytes = null;
    const cands = {};
    const pairs = {};
    let selectedId = null;
    const report = await pc.getStats();
    report.forEach((r) => {
      if (r.type === 'outbound-rtp' && r.kind === 'video') {
        if (r.framesPerSecond != null) out.fps = Math.round(r.framesPerSecond);
        bytes = r.bytesSent;
      }
      if (r.type === 'inbound-rtp' && r.kind === 'video') {
        if (r.framesPerSecond != null) out.fps = Math.round(r.framesPerSecond);
        bytes = r.bytesReceived;
      }
      if (r.type === 'local-candidate' || r.type === 'remote-candidate') cands[r.id] = r;
      if (r.type === 'candidate-pair') pairs[r.id] = r;
      if (r.type === 'transport' && r.selectedCandidatePairId) selectedId = r.selectedCandidatePairId;
    });
    let pair = selectedId ? pairs[selectedId] : null;
    if (!pair) {
      Object.values(pairs).forEach((p) => {
        if (p.state === 'succeeded' && (p.nominated || p.selected)) pair = p;
      });
    }
    if (pair) {
      if (pair.currentRoundTripTime != null) out.rtt = Math.round(pair.currentRoundTripTime * 1000);
      const l = cands[pair.localCandidateId];
      const rm = cands[pair.remoteCandidateId];
      if (l && rm) out.route = (l.candidateType === 'relay' || rm.candidateType === 'relay') ? 'Relay (TURN)' : 'Direct';
    }
    const now = performance.now();
    if (bytes != null && lastTime) out.kbps = Math.round(((bytes - lastBytes) * 8) / (now - lastTime));
    if (bytes != null) { lastBytes = bytes; lastTime = now; }
    return out;
  };
}
