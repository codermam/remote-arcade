# Remote Arcade - browser game streaming prototype

A host PC runs a small original maze game in its browser. Anyone with the host's invite link can play it from any device and network:
they receive the game as a live WebRTC video stream and send keyboard input back. The host approves each player.

* **Deploy online and set up TURN:** read [DEPLOY.md](DEPLOY.md) (step-by-step, with the test plan).
* **Try it locally first:**
  ```
  npm install
  npm start
  ```
  Open http://localhost:3000/host.html, click **Start session**, open the invite link in a second window, click **Allow**.
  The link shown on `localhost` uses your LAN address, so a phone or laptop on the same Wi-Fi can use it too.

## Project structure
```
server.js          website + WebSocket signaling, sessions, security, rate limits
ice.js             builds the STUN/TURN list from environment variables
.env.example       every setting, with comments (copy to .env locally; never commit .env)
public/
  index.html       home page
  host.html        host page (runs + streams the game, invite link, approval)
  player.html      player page (opened through /play/<token>)
  css/style.css
  js/common.js     shared helpers (signaling, stats)
  js/game.js       the game (unchanged from the first prototype)
  js/host.js       host logic
  js/player.js     player logic
```
