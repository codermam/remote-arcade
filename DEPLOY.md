# Putting Remote Arcade on the internet

Goal: the host starts a session on their PC, copies a link, and a friend anywhere in the world opens it and plays in their browser.

```
Host PC browser  <---- video (WebRTC, direct or via TURN) ---->  Friend's browser
        \                                                        /
         \--- WebSocket (setup messages only) --> Your server <--/
              (website + signaling, hosted on Render)
```
- Your **public server** hosts the website and passes setup messages. It does not run or render the game.
- The **game still runs on the host PC**, in the host's browser tab.
- The **video goes straight between the two browsers** when the networks allow it. When they do not, it goes through a **TURN relay**.

## Important: deploying the server does not guarantee a connection
STUN lets browsers discover their public addresses, and that works for many home networks. It does **not** work for all of them
(strict corporate/school firewalls, some mobile carriers, some double-NAT setups). For those you need TURN. This project supports it; set it up in step 2.

---
## 1. Prepare the project
1. Install Node.js 18+ and Git. Check: `node -v` and `git --version`.
2. In the project folder: `npm install`, then `npm start`.
3. Open http://localhost:3000/host.html, click **Start session**, copy the link. (Locally the link only works for devices on your Wi-Fi.)

## 2. Create a TURN relay (recommended: Cloudflare Realtime TURN)
1. Create a free Cloudflare account and open **Realtime -> TURN** in the dashboard.
2. Create a **TURN key**. Copy the **Key ID** and the **API token** (the token is shown once).
3. You will paste them into Render as `CF_TURN_KEY_ID` and `CF_TURN_API_TOKEN` in step 4. The server uses them to create short-lived credentials; the secrets never reach the browser or GitHub.

At the time of writing Cloudflare gives 1,000 GB/month of TURN traffic free, then charges $0.05 per GB. Check their pricing page, and whether they ask for a payment card, before relying on this.

Other options (set the variables listed in `.env.example`):
- Any provider that gives a fixed TURN username and password: `TURN_URLS`, `TURN_USERNAME`, `TURN_CREDENTIAL`.
- Your own **coturn** server: `TURN_URLS` and `TURN_SHARED_SECRET`. Minimum `turnserver.conf`:
  ```
  listening-port=3478
  tls-listening-port=5349
  fingerprint
  use-auth-secret
  static-auth-secret=THE_SAME_VALUE_AS_TURN_SHARED_SECRET
  realm=turn.example.com
  no-multicast-peers
  no-cli
  denied-peer-ip=10.0.0.0-10.255.255.255
  denied-peer-ip=172.16.0.0-172.31.255.255
  denied-peer-ip=192.168.0.0-192.168.255.255
  cert=/etc/letsencrypt/live/turn.example.com/fullchain.pem
  pkey=/etc/letsencrypt/live/turn.example.com/privkey.pem
  ```
  Open UDP+TCP 3478, TCP 5349 and UDP 49152-65535 on the VPS firewall. This needs a server with a public IP and a domain name; it is more work than Cloudflare.

### What TURN costs
Direct connections cost you nothing. TURN carries the **whole video stream** through the relay, so it is billed as bandwidth.
This app caps video at 4 Mbps, which is at most about **1.8 GB per hour** per relayed player (4 Mbps = 0.5 MB/s). The simple maze game usually uses less.
Only players whose network blocks direct connections use TURN. At Cloudflare's rates, 1,000 GB is roughly 550 hours of relayed play at the maximum bitrate, and extra usage is about $0.09 per hour. With your own coturn server the cost is your VPS bandwidth, and relayed traffic passes through it twice (in and out).

## 3. Put the project on GitHub
1. Create a GitHub account and a **new empty repository** (private is fine) named `remote-arcade`.
2. In the project folder:
   ```
   git init
   git add .
   git commit -m "Remote Arcade"
   git branch -M main
   git remote add origin https://github.com/YOUR_NAME/remote-arcade.git
   git push -u origin main
   ```
3. The `.gitignore` keeps `node_modules` and `.env` out. **Never commit passwords or TURN keys.**

## 4. Deploy on Render (easiest for beginners)
1. Sign up at https://render.com with your GitHub account.
2. **New -> Web Service**, pick your `remote-arcade` repo.
3. Settings: Runtime **Node**, Build command `npm install`, Start command `npm start`, Instance type **Free** (to start), Health check path `/healthz`.
4. **Environment variables** (Environment tab):

   | Name | Value |
   |---|---|
   | `NODE_ENV` | `production` |
   | `HOST_KEY` | a long random password. Create one with `node -e "console.log(require('crypto').randomBytes(18).toString('base64url'))"` |
   | `TRUST_PROXY_HOPS` | `1` |
   | `CF_TURN_KEY_ID` | from Cloudflare |
   | `CF_TURN_API_TOKEN` | from Cloudflare |

   Do not set `PORT`; Render provides it and the server reads it.
5. Click **Create Web Service**. After the build you get an address like `https://remote-arcade-xxxx.onrender.com`.
6. **HTTPS** is automatic: Render issues the certificate and the browser uses `https://` and secure WebSockets (`wss://`). The app uses the page's own address, so there is nothing to change in the code. Check the logs show `TURN relay: Cloudflare Realtime TURN`.

**STUN** needs no setup: Google and Cloudflare STUN servers are built in. To use others, set `STUN_URLS`.

### Free plan caveats (checked against Render's docs)
- A Free service **spins down after 15 minutes without inbound traffic** (HTTP or WebSocket messages) and takes about a minute to wake up. The apps send a small keep-alive message every 20 seconds while a session is open, so active sessions stay up. **Open the host page a minute before inviting someone** so the server is awake.
- Render may restart a Free service at any time. That ends active sessions; the host just starts a new one. Paid instances do not spin down.

## 5. Test the host
Open `https://YOUR-APP.onrender.com/host.html`, type your `HOST_KEY`, click **Start session**. You should see the invite link and "TURN relay fallback: configured".

## 6. Test from a completely different network
Turn Wi-Fi **off** on a phone and use mobile data (or ask a friend in another city). Open the invite link. On the host click **Allow**. On a phone use the on-screen buttons.
Check the **Route** box: `Direct` means peer-to-peer, `Relay (TURN)` means the fallback is in use.

## 7. Share the link
Click **Copy link** and send it (chat, email). Anyone with the link can *ask* to join, but nobody plays until you click Allow. Stop the session when done: the link then stops working.

---
## Security summary
- Invite links use 128-bit random tokens. Players need the token **and** the host's approval. One player at a time; a join request not answered within 60 s is dropped.
- Starting a session needs `HOST_KEY` (compared in constant time, failed attempts rate-limited). Without `HOST_KEY` only the machine running the server can host.
- TURN credentials are sent to a player only after approval and are short-lived.
- WebSocket Origin is checked; connections, messages, joins and sessions are rate-limited; sessions expire after 6 hours (`MAX_SESSION_MINUTES`).
- The host accepts only 11 fixed game keys. The game runs inside the browser tab; there is no remote command or file access.
- Privacy: WebRTC lets the two browsers see each other's network addresses. If the host does not want the player to learn their home IP, open the host page with `?relay=1` (everything goes through TURN; this uses relay bandwidth).
- The invite token is in the URL. The site sends `Referrer-Policy: no-referrer` and `noindex`, but treat the link like a password.

## Environment variable reference
See `.env.example`.

---
## Testing plan
Useful tools: the **Route / Latency / Video** boxes on both pages, and `chrome://webrtc-internals` (ICE candidate types: `host`, `srflx` = STUN, `relay` = TURN).

| Test | How | Expected | If it fails |
|---|---|---|---|
| **A** same PC | Host page in one window, invite link in another | Connects in seconds, Route: Direct, keys move the game | Check the host tab is visible; check the browser console |
| **B** same Wi-Fi | Link from the host page (local mode shows the LAN link) on another device | Direct, low latency | Router "client isolation" or firewall blocks Node; allow it |
| **C** host on Wi-Fi, player on mobile data | Use the public `https://` link | Often Direct, or Relay (TURN) on carriers with strict NAT | Failure + no TURN: configure TURN. Failure + TURN: check `CF_*` variables and server log |
| **D** two countries | Same as C | Works, latency rises with distance (relay adds more). Expect 100-300 ms | Check Route and Latency. If Relay and slow, try another TURN region/provider |
| **E** force TURN | Open the host page as `/host.html?relay=1` | Route shows `Relay (TURN)` on both sides | If it never connects, TURN is misconfigured: check logs for `[ice]` errors |
| **F** host stops session while player is connected | Click **Stop session** | Player shows "Session ended" and the link then says the session ended | Player stuck: reload; report console errors |
| **G** host rejects | Click **Reject** | Player shows "Rejected" | -- |
| **H** two players at once | Open the link on two devices | First waits for approval; second gets "Session full" | -- |

Also try: close the player tab (host shows "Player disconnected"), switch the player from Wi-Fi to mobile data mid-game (the app tries to repair the connection up to 3 times), and open an old link after stopping (clear "Session ended" message).

What can still fail: networks that block all UDP and TCP relay ports (rare; TURN over TLS on port 443 is included for this), a sleeping free server (wait ~1 minute and retry), and host tabs that are minimized or in the background (the stream freezes).
