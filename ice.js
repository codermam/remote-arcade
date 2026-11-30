'use strict';
/*
 * Builds the list of ICE servers (STUN + optional TURN) that browsers use.
 * Everything comes from environment variables, so no secrets live in the code.
 * The server sends this list to the host and the player over the WebSocket,
 * and only AFTER the host has approved the player (so strangers never get TURN credentials).
 */
const crypto = require('crypto');

const TTL_SECONDS = Number(process.env.TURN_TTL_SECONDS) || 8 * 3600;
const splitList = (v) => (v || '').split(',').map((s) => s.trim()).filter(Boolean);

function stunEntry() {
  const urls = splitList(process.env.STUN_URLS);
  return { urls: urls.length ? urls : ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] };
}

function turnMode() {
  if (process.env.ICE_SERVERS_JSON) return 'json';
  if (process.env.CF_TURN_KEY_ID && process.env.CF_TURN_API_TOKEN) return 'cloudflare';
  const urls = splitList(process.env.TURN_URLS);
  if (urls.length && process.env.TURN_SHARED_SECRET) return 'shared-secret';
  if (urls.length && process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL) return 'static';
  return 'none';
}

// ---- Cloudflare Realtime TURN: short-lived credentials from their API --------
let cfCache = null;
async function cloudflareServers() {
  if (cfCache && cfCache.expires > Date.now()) return cfCache.servers;
  const url = 'https://rtc.live.cloudflare.com/v1/turn/keys/' +
    encodeURIComponent(process.env.CF_TURN_KEY_ID) + '/credentials/generate-ice-servers';
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + process.env.CF_TURN_API_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ttl: TTL_SECONDS }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error('Cloudflare TURN API answered HTTP ' + res.status);
  const data = await res.json();
  let servers = Array.isArray(data.iceServers) ? data.iceServers : [data.iceServers];
  servers = servers
    .filter(Boolean)
    .map((s) => {
      const list = Array.isArray(s.urls) ? s.urls : [s.urls];
      // Browsers cannot use port 53, so drop those URLs
      return { ...s, urls: list.filter((u) => u && !/:53(\?|$)/.test(u)) };
    })
    .filter((s) => s.urls.length);
  cfCache = { servers, expires: Date.now() + 30 * 60 * 1000 };
  return servers;
}

// ---- coturn "use-auth-secret": credentials computed locally with HMAC ---------
function sharedSecretServers() {
  const username = String(Math.floor(Date.now() / 1000) + TTL_SECONDS) + ':arcade';
  const credential = crypto.createHmac('sha1', process.env.TURN_SHARED_SECRET).update(username).digest('base64');
  return [{ urls: splitList(process.env.TURN_URLS), username, credential }];
}

async function getIceServers() {
  const mode = turnMode();
  if (mode === 'json') {
    try {
      const parsed = JSON.parse(process.env.ICE_SERVERS_JSON);
      if (Array.isArray(parsed) && parsed.length) return parsed;
      console.error('[ice] ICE_SERVERS_JSON must be a non-empty JSON array. Using defaults.');
    } catch (err) {
      console.error('[ice] ICE_SERVERS_JSON is not valid JSON. Using defaults.');
    }
    return [stunEntry()];
  }
  const servers = [stunEntry()];
  try {
    if (mode === 'cloudflare') servers.push(...(await cloudflareServers()));
    else if (mode === 'shared-secret') servers.push(...sharedSecretServers());
    else if (mode === 'static') {
      servers.push({
        urls: splitList(process.env.TURN_URLS),
        username: process.env.TURN_USERNAME,
        credential: process.env.TURN_CREDENTIAL,
      });
    }
  } catch (err) {
    console.error('[ice] Could not set up TURN:', err.message);
  }
  return servers;
}

function hasTurn() {
  const mode = turnMode();
  if (mode === 'json') return /"urls"\s*:\s*(\[[^\]]*)?"turns?:/.test(process.env.ICE_SERVERS_JSON);
  return mode !== 'none';
}

function describeIce() {
  const mode = turnMode();
  const label = { none: 'NOT configured (STUN only - some players will fail to connect)', json: 'custom JSON', cloudflare: 'Cloudflare Realtime TURN', 'shared-secret': 'coturn (shared secret)', static: 'static username/password' }[mode];
  return 'TURN relay: ' + label;
}

module.exports = { getIceServers, hasTurn, describeIce };
