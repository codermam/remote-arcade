'use strict';
/*
 * "Neon Muncher" - a small original maze game (Pac-Man-style gameplay,
 * original art). It runs entirely on the HOST and draws to a <canvas>.
 * The host page streams that canvas to the remote player.
 */
(function () {
  const TILE = 32, COLS = 20, ROWS = 15, HUD = 40;

  // # wall, . dot, o power pellet, space = empty (row 7 edges are the side tunnel)
  const MAP = [
    '####################',
    '#o.......##.......o#',
    '#.####.#.##.#.####.#',
    '#..................#',
    '#.##.####..####.##.#',
    '#....#........#....#',
    '#.##.#.######.#.##.#',
    ' .................. ',
    '#.##.#.######.#.##.#',
    '#....#........#....#',
    '#.##.####..####.##.#',
    '#..................#',
    '#.####.#.##.#.####.#',
    '#o.......##.......o#',
    '####################',
  ];

  const DIRS = {
    up: { dx: 0, dy: -1 }, down: { dx: 0, dy: 1 },
    left: { dx: -1, dy: 0 }, right: { dx: 1, dy: 0 },
  };
  const KEY_TO_DIR = {
    ArrowUp: 'up', KeyW: 'up', ArrowDown: 'down', KeyS: 'down',
    ArrowLeft: 'left', KeyA: 'left', ArrowRight: 'right', KeyD: 'right',
  };
  const GHOST_STARTS = [
    { x: 1, y: 3, color: '#ff4d6d', style: 'chase' },
    { x: 18, y: 3, color: '#22d3ee', style: 'ambush' },
    { x: 9, y: 7, color: '#ffb703', style: 'wander' },
  ];

  class Game {
    constructor(canvas) {
      this.canvas = canvas;
      canvas.width = COLS * TILE;
      canvas.height = ROWS * TILE + HUD;
      this.ctx = canvas.getContext('2d');
      this.mazeImg = this.buildMazeImage();
      this.t = 0;
      this.state = 'idle'; // idle | ready | playing | paused | dying | gameover | win
      this.timer = 0;
      this.score = 0;
      this.lives = 3;
      this.level = 1;
      this.want = null;
      this.facing = DIRS.right;
      this.scaredTimer = 0;
      this.newLevel();
      this.resetPositions();

      this.lastTs = performance.now();
      const loop = (ts) => {
        const dt = Math.min(0.05, (ts - this.lastTs) / 1000);
        this.lastTs = ts;
        this.update(dt);
        this.draw();
        requestAnimationFrame(loop);
      };
      requestAnimationFrame(loop);
    }

    // ---- public API used by host.js ---------------------------------------
    start() {
      this.score = 0; this.lives = 3; this.level = 1;
      this.newLevel(); this.resetPositions();
      this.state = 'ready'; this.timer = 2;
    }
    stop() { this.state = 'idle'; }

    handleKey(code, down) {
      if (!down) return;
      if (KEY_TO_DIR[code]) { this.want = DIRS[KEY_TO_DIR[code]]; return; }
      if (code === 'KeyP') {
        if (this.state === 'playing') this.state = 'paused';
        else if (this.state === 'paused') this.state = 'playing';
        return;
      }
      if ((code === 'Enter' || code === 'Space') && this.state === 'gameover') this.start();
    }

    // ---- setup --------------------------------------------------------------
    newLevel() {
      this.grid = MAP.map((r) => r.split(''));
      this.dotsLeft = 0;
      for (const row of this.grid) for (const c of row) if (c === '.' || c === 'o') this.dotsLeft++;
    }

    resetPositions() {
      const speed = 6;
      this.player = { tx: 9, ty: 11, dx: 0, dy: 0, prog: 0, speed };
      this.want = null;
      this.facing = DIRS.left;
      this.scaredTimer = 0;
      this.ghosts = GHOST_STARTS.map((s) => ({
        home: s, color: s.color, style: s.style,
        tx: s.x, ty: s.y, dx: 0, dy: 0, prog: 0,
        speed: Math.min(6.5, 4.5 + 0.4 * (this.level - 1)), frozen: 0,
      }));
    }

    isWall(x, y) {
      if (y < 0 || y >= ROWS) return true;
      x = (x + COLS) % COLS;
      return this.grid[y][x] === '#';
    }

    // ---- movement -----------------------------------------------------------
    advance(m, dt, pick, onArrive) {
      let remaining = m.speed * dt;
      let guard = 0;
      while (remaining > 0 && guard++ < 10) {
        if (m.dx === 0 && m.dy === 0) {
          pick(m);
          if (m.dx === 0 && m.dy === 0) { m.prog = 0; return; }
        }
        const need = 1 - m.prog;
        if (remaining < need) { m.prog += remaining; return; }
        remaining -= need;
        m.tx = (m.tx + m.dx + COLS) % COLS;
        m.ty += m.dy;
        m.prog = 0;
        if (onArrive) onArrive(m);
        pick(m);
      }
    }

    pickPlayer(m) {
      const w = this.want;
      if (w && !this.isWall(m.tx + w.dx, m.ty + w.dy)) { m.dx = w.dx; m.dy = w.dy; return; }
      if ((m.dx || m.dy) && !this.isWall(m.tx + m.dx, m.ty + m.dy)) return; // keep going
      m.dx = 0; m.dy = 0;
    }

    pickGhost(g) {
      const dirs = Object.values(DIRS);
      const open = (d) => !this.isWall(g.tx + d.dx, g.ty + d.dy);
      let opts = dirs.filter((d) => open(d) && !((g.dx || g.dy) && d.dx === -g.dx && d.dy === -g.dy));
      if (!opts.length) opts = dirs.filter(open);
      if (!opts.length) { g.dx = 0; g.dy = 0; return; }

      const randomChance = this.scaredTimer > 0 ? 1 : (g.style === 'wander' ? 0.6 : 0.15);
      let choice;
      if (Math.random() < randomChance) {
        choice = opts[Math.floor(Math.random() * opts.length)];
      } else {
        let tx = this.player.tx, ty = this.player.ty;
        if (g.style === 'ambush') { tx += this.facing.dx * 4; ty += this.facing.dy * 4; }
        let best = Infinity;
        for (const d of opts) {
          const dist = (g.tx + d.dx - tx) ** 2 + (g.ty + d.dy - ty) ** 2;
          if (dist < best) { best = dist; choice = d; }
        }
      }
      g.dx = choice.dx; g.dy = choice.dy;
    }

    onPlayerArrive(p) {
      const c = this.grid[p.ty][p.tx];
      if (c === '.') { this.grid[p.ty][p.tx] = ' '; this.score += 10; this.dotsLeft--; }
      else if (c === 'o') {
        this.grid[p.ty][p.tx] = ' '; this.score += 50; this.dotsLeft--;
        this.scaredTimer = 6;
      }
    }

    pos(m) { return { x: m.tx + m.dx * m.prog, y: m.ty + m.dy * m.prog }; }

    // ---- update -------------------------------------------------------------
    update(dt) {
      this.t += dt;
      switch (this.state) {
        case 'ready':
          this.timer -= dt;
          if (this.timer <= 0) this.state = 'playing';
          break;
        case 'playing': this.updatePlaying(dt); break;
        case 'dying':
          this.timer -= dt;
          if (this.timer <= 0) {
            if (this.lives > 0) { this.resetPositions(); this.state = 'ready'; this.timer = 1.5; }
            else this.state = 'gameover';
          }
          break;
        case 'win':
          this.timer -= dt;
          if (this.timer <= 0) {
            this.level++; this.newLevel(); this.resetPositions();
            this.state = 'ready'; this.timer = 1.5;
          }
          break;
        default: break;
      }
    }

    updatePlaying(dt) {
      const p = this.player;
      const w = this.want;
      // Allow instant U-turns in the middle of a tile
      if ((p.dx || p.dy) && w && w.dx === -p.dx && w.dy === -p.dy) {
        p.tx = (p.tx + p.dx + COLS) % COLS; p.ty += p.dy; p.prog = 1 - p.prog;
        p.dx = w.dx; p.dy = w.dy;
      }
      this.advance(p, dt, (m) => this.pickPlayer(m), (m) => this.onPlayerArrive(m));
      if (p.dx || p.dy) this.facing = { dx: p.dx, dy: p.dy };

      if (this.scaredTimer > 0) this.scaredTimer = Math.max(0, this.scaredTimer - dt);

      for (const g of this.ghosts) {
        if (g.frozen > 0) { g.frozen -= dt; continue; }
        g.speed = this.scaredTimer > 0 ? 3 : Math.min(6.5, 4.5 + 0.4 * (this.level - 1));
        this.advance(g, dt, (m) => this.pickGhost(m), null);
      }

      const pp = this.pos(p);
      for (const g of this.ghosts) {
        if (g.frozen > 0) continue;
        const gp = this.pos(g);
        if (Math.hypot(pp.x - gp.x, pp.y - gp.y) < 0.6) {
          if (this.scaredTimer > 0) {
            this.score += 200;
            g.tx = g.home.x; g.ty = g.home.y; g.dx = 0; g.dy = 0; g.prog = 0; g.frozen = 2;
          } else {
            this.lives--; this.state = 'dying'; this.timer = 1.2;
            return;
          }
        }
      }

      if (this.dotsLeft <= 0) { this.state = 'win'; this.timer = 2; }
    }

    // ---- drawing ------------------------------------------------------------
    buildMazeImage() {
      const c = document.createElement('canvas');
      c.width = COLS * TILE; c.height = ROWS * TILE;
      const g = c.getContext('2d');
      const wallAt = (x, y) => y >= 0 && y < ROWS && x >= 0 && x < COLS && MAP[y][x] === '#';
      g.fillStyle = '#0a0f2e';
      for (let y = 0; y < ROWS; y++) for (let x = 0; x < COLS; x++) if (wallAt(x, y)) g.fillRect(x * TILE, y * TILE, TILE, TILE);
      g.strokeStyle = '#3b82f6'; g.lineWidth = 2; g.shadowColor = '#3b82f6'; g.shadowBlur = 8;
      const line = (x1, y1, x2, y2) => { g.beginPath(); g.moveTo(x1, y1); g.lineTo(x2, y2); g.stroke(); };
      for (let y = 0; y < ROWS; y++) {
        for (let x = 0; x < COLS; x++) {
          if (!wallAt(x, y)) continue;
          const px = x * TILE, py = y * TILE, i = 2;
          if (!wallAt(x, y - 1)) line(px + i, py + i, px + TILE - i, py + i);
          if (!wallAt(x, y + 1)) line(px + i, py + TILE - i, px + TILE - i, py + TILE - i);
          if (!wallAt(x - 1, y)) line(px + i, py + i, px + i, py + TILE - i);
          if (!wallAt(x + 1, y)) line(px + TILE - i, py + i, px + TILE - i, py + TILE - i);
        }
      }
      return c;
    }

    center(m) {
      const p = this.pos(m);
      const x = ((p.x % COLS) + COLS) % COLS;
      return { x: x * TILE + TILE / 2, y: p.y * TILE + TILE / 2 + HUD };
    }

    draw() {
      const g = this.ctx;
      g.clearRect(0, 0, this.canvas.width, this.canvas.height);
      g.fillStyle = '#05060f';
      g.fillRect(0, 0, this.canvas.width, this.canvas.height);
      g.drawImage(this.mazeImg, 0, HUD);

      // dots
      for (let y = 0; y < ROWS; y++) {
        for (let x = 0; x < COLS; x++) {
          const c = this.grid[y][x];
          if (c === '.') {
            g.fillStyle = '#ffd9a0';
            g.beginPath(); g.arc(x * TILE + TILE / 2, y * TILE + TILE / 2 + HUD, 3, 0, Math.PI * 2); g.fill();
          } else if (c === 'o') {
            g.fillStyle = '#ffffff';
            g.beginPath(); g.arc(x * TILE + TILE / 2, y * TILE + TILE / 2 + HUD, 6 + Math.sin(this.t * 8) * 1.5, 0, Math.PI * 2); g.fill();
          }
        }
      }

      if (this.state !== 'idle') {
        this.drawPlayer(g);
        this.ghosts.forEach((gh) => this.drawGhost(g, gh));
      }
      this.drawHud(g);
      this.drawOverlay(g);
    }

    drawPlayer(g) {
      const c = this.center(this.player);
      const r = TILE / 2 - 3;
      const angle = Math.atan2(this.facing.dy, this.facing.dx);
      let mouth = 0.05 + 0.3 * Math.abs(Math.sin(this.t * 14));
      if (this.state === 'dying') mouth = Math.min(1, (1.2 - this.timer) / 1.2) * Math.PI;
      g.save();
      g.shadowColor = '#fde047'; g.shadowBlur = 12;
      g.fillStyle = '#fde047';
      g.beginPath();
      g.moveTo(c.x, c.y);
      g.arc(c.x, c.y, r, angle + mouth, angle - mouth + Math.PI * 2);
      g.closePath(); g.fill();
      g.restore();
    }

    drawGhost(g, gh) {
      const c = this.center(gh);
      const r = TILE / 2 - 3;
      const scared = this.scaredTimer > 0;
      const flash = scared && this.scaredTimer < 2 && Math.floor(this.t * 8) % 2 === 0;
      g.save();
      g.globalAlpha = gh.frozen > 0 ? 0.35 : 1;
      g.fillStyle = scared ? (flash ? '#ffffff' : '#2b3cff') : gh.color;
      g.beginPath();
      g.arc(c.x, c.y - 2, r, Math.PI, 0);
      g.lineTo(c.x + r, c.y + r);
      g.lineTo(c.x + (r * 2) / 3, c.y + r - 4);
      g.lineTo(c.x + r / 3, c.y + r);
      g.lineTo(c.x, c.y + r - 4);
      g.lineTo(c.x - r / 3, c.y + r);
      g.lineTo(c.x - (r * 2) / 3, c.y + r - 4);
      g.lineTo(c.x - r, c.y + r);
      g.closePath(); g.fill();
      g.fillStyle = '#fff';
      g.beginPath(); g.arc(c.x - 5, c.y - 4, 4, 0, Math.PI * 2); g.arc(c.x + 5, c.y - 4, 4, 0, Math.PI * 2); g.fill();
      g.fillStyle = '#0b1020';
      g.beginPath();
      g.arc(c.x - 5 + gh.dx * 1.5, c.y - 4 + gh.dy * 1.5, 2, 0, Math.PI * 2);
      g.arc(c.x + 5 + gh.dx * 1.5, c.y - 4 + gh.dy * 1.5, 2, 0, Math.PI * 2);
      g.fill();
      g.restore();
    }

    drawHud(g) {
      g.fillStyle = '#e5e7eb';
      g.font = 'bold 20px "Segoe UI", Arial, sans-serif';
      g.textBaseline = 'middle';
      g.textAlign = 'left';
      g.fillText('SCORE ' + this.score, 14, HUD / 2);
      g.textAlign = 'center';
      g.fillText('LEVEL ' + this.level, this.canvas.width / 2, HUD / 2);
      for (let i = 0; i < this.lives; i++) {
        g.fillStyle = '#fde047';
        g.beginPath();
        g.arc(this.canvas.width - 24 - i * 26, HUD / 2, 8, 0.3, Math.PI * 2 - 0.3);
        g.lineTo(this.canvas.width - 24 - i * 26, HUD / 2);
        g.fill();
      }
    }

    drawOverlay(g) {
      let title = null, sub = null;
      if (this.state === 'idle') { title = 'NEON MUNCHER'; sub = 'Waiting for the host to start a session'; }
      else if (this.state === 'ready') title = 'READY!';
      else if (this.state === 'paused') { title = 'PAUSED'; sub = 'Press P to resume'; }
      else if (this.state === 'gameover') { title = 'GAME OVER'; sub = 'Press Enter to play again'; }
      else if (this.state === 'win') title = 'LEVEL CLEAR!';
      if (!title) return;
      g.fillStyle = 'rgba(5,6,15,0.65)';
      g.fillRect(0, HUD, this.canvas.width, this.canvas.height - HUD);
      g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillStyle = '#22d3ee';
      g.font = 'bold 44px "Segoe UI", Arial, sans-serif';
      g.fillText(title, this.canvas.width / 2, this.canvas.height / 2);
      if (sub) {
        g.fillStyle = '#cbd5e1';
        g.font = '20px "Segoe UI", Arial, sans-serif';
        g.fillText(sub, this.canvas.width / 2, this.canvas.height / 2 + 40);
      }
    }
  }

  window.Game = Game;
})();
