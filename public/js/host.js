'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const canvas = $('gameCanvas');
  const game = new Game(canvas);
  // Add ?relay=1 to the host page address to force traffic through TURN (for testing).
  const relayOnly = new URLSearchParams(location.search).get('relay') === '1';

  const statusBox = $('statusBox');
  const startBtn = $('startBtn');
  const stopBtn = $('stopBtn');
  const kickBtn = $('kickBtn');
  const hostKeyInput = $('hostKeyInput');
  const inviteBox = $('inviteBox');
  const inviteLinkEl = $('inviteLink');
  const copyBtn = $('copyBtn');
  const linkNote = $('linkNote');
  const approvePanel = $('approvePanel');
  const approveText = $('approveText');
  const errorBox = $('errorBox');
  const noticeBox = $('notice');
  const turnInfo = $('turnInfo');
  const inputLog = $('inputLog');
  const baseTitle = document.title;

  let signaling = null;
  let stream = null;
  let pc = null;
  let channel = null;
  let pendingCandidates = [];
  let statsTimer = null;
  let sessionActive = false;
  let intentionalStop = false;
  let token = null;
  let hostSecret = null;
  let awaitingIce = false;
  let reconnectTimer = null;
  let reconnectAttempt = 0;
  let restartCount = 0;
  let recoveryTimer = null;
  let msgCount = 0;
  let windowStart = performance.now();

  const END_TEXT = {
    'host-stopped': 'Session stopped.',
    'host-offline': 'The server lost contact with you for too long, so the session was closed.',
    expired: 'The session reached the server time limit and was closed.',
  };

  function showError(text) { errorBox.textContent = text; errorBox.hidden = false; }
  function clearError() { errorBox.hidden = true; errorBox.textContent = ''; }
  function setNotice(text) { noticeBox.textContent = text; noticeBox.hidden = false; }
  function clearNotice() { noticeBox.hidden = true; noticeBox.textContent = ''; }

  if (relayOnly) $('relayBadge').hidden = false;
  setStatus(statusBox, 'idle', 'Not started');

  // ------------------------------------------------------------ invite link
  async function buildInviteLink(tok) {
    let base = location.origin;
    linkNote.textContent = '';
    if (['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) {
      // Running on your own PC: only devices on your Wi-Fi can use the link.
      try {
        const info = await (await fetch('/api/info')).json();
        if (info.addresses && info.addresses[0]) base = location.protocol + '//' + info.addresses[0] + ':' + info.port;
      } catch (e) { /* keep localhost */ }
      linkNote.textContent = 'Local test link: works only for devices on your Wi-Fi. Deploy the app online (see DEPLOY.md) so anyone in the world can use the link.';
    }
    return base + '/play/' + tok;
  }

  copyBtn.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(inviteLinkEl.value); }
    catch (e) { inviteLinkEl.select(); document.execCommand('copy'); }
    copyBtn.textContent = 'Copied!';
    setTimeout(() => { copyBtn.textContent = 'Copy link'; }, 1500);
  });
  inviteLinkEl.addEventListener('focus', () => inviteLinkEl.select());

  // ------------------------------------------------------------- signaling
  function openSignaling(firstMessage) {
    const sig = new Signaling();
    signaling = sig;

    sig.on('created', async (m) => {
      token = m.token;
      hostSecret = m.hostSecret;
      sessionActive = true;
      reconnectAttempt = 0;
      turnInfo.textContent = m.turnConfigured
        ? 'TURN relay fallback: configured'
        : 'TURN relay fallback: NOT configured (players on strict networks may fail to connect)';
      inviteLinkEl.value = await buildInviteLink(token);
      inviteBox.hidden = false;
      game.start();
      stream = canvas.captureStream(60); // the game canvas becomes a live video stream
      const track = stream.getVideoTracks()[0];
      if (track && 'contentHint' in track) track.contentHint = 'motion';
      stopBtn.disabled = false;
      setStatus(statusBox, 'waiting', 'Session active - waiting for a player');
    });

    sig.on('resumed', (m) => {
      reconnectAttempt = 0;
      clearNotice();
      turnInfo.textContent = m.turnConfigured ? 'TURN relay fallback: configured' : 'TURN relay fallback: NOT configured';
      if (!m.hasPlayer && pc) {
        teardownPeer();
        setStatus(statusBox, 'waiting', 'Player disconnected - session still active');
      } else if (pc && pc.connectionState !== 'connected') {
        tryIceRestart();
      }
    });

    sig.on('join-request', () => {
      approveText.textContent = 'Someone opened your invite link and wants to play. Only approve people you invited.';
      approvePanel.hidden = false;
      document.title = '● Player waiting - ' + baseTitle;
      setStatus(statusBox, 'waiting', 'Player waiting for approval');
    });

    sig.on('player-left', () => {
      teardownPeer();
      approvePanel.hidden = true;
      document.title = baseTitle;
      setStatus(statusBox, 'waiting', 'Player disconnected - session still active');
    });

    sig.on('ice-config', async (m) => {
      if (!awaitingIce) return;
      awaitingIce = false;
      await startPeer(m.iceServers);
    });

    sig.on('signal', (m) => handleSignal(m.data));

    sig.on('session-ended', (m) => {
      showError(END_TEXT[m.reason] || 'The session has ended.');
      fullStop(false);
    });

    sig.on('error', (m) => {
      showError(m.message);
      if (!sessionActive || m.code === 'SESSION_NOT_FOUND') fullStop(false);
    });

    sig.on('close', () => {
      if (signaling !== sig) return;
      signaling = null;
      if (sessionActive && !intentionalStop) scheduleReconnect();
    });

    return sig.connect().then(() => sig.send(firstMessage));
  }

  async function startSession() {
    clearError(); clearNotice();
    intentionalStop = false;
    startBtn.disabled = true;
    hostKeyInput.disabled = true;
    setStatus(statusBox, 'connecting', 'Connecting to server…');
    try {
      await openSignaling({ type: 'create-room', hostKey: hostKeyInput.value });
    } catch (err) {
      showError(err.message);
      fullStop(false);
    }
  }

  // If the connection to the server drops, try to come back to the same session.
  // (An active game keeps running: video flows directly between the browsers.)
  function scheduleReconnect() {
    if (!sessionActive || intentionalStop) return;
    if (reconnectAttempt >= 7) {
      showError('Could not reach the server again, so the session has ended. Start a new session.');
      fullStop(false);
      return;
    }
    reconnectAttempt++;
    setNotice('Lost connection to the server - reconnecting (attempt ' + reconnectAttempt + ')…');
    reconnectTimer = setTimeout(() => {
      openSignaling({ type: 'resume-room', token, hostSecret }).catch(() => { /* 'close' will schedule the next try */ });
    }, Math.min(5000, 1000 * reconnectAttempt));
  }

  // --------------------------------------------------------------- approval
  function allow() {
    approvePanel.hidden = true;
    document.title = baseTitle;
    awaitingIce = true;
    setStatus(statusBox, 'connecting', 'Player approved - connecting…');
    signaling.send({ type: 'approve' });
  }
  function deny() {
    approvePanel.hidden = true;
    document.title = baseTitle;
    signaling.send({ type: 'deny' });
    setStatus(statusBox, 'waiting', 'Session active - waiting for a player');
  }
  function kick(reason) {
    if (signaling) signaling.send({ type: 'kick', reason });
    teardownPeer();
    setStatus(statusBox, 'waiting', 'Player disconnected - session still active');
  }

  // ------------------------------------------------------------------ WebRTC
  async function startPeer(iceServers) {
    teardownPeer(); // never keep two peer connections alive
    restartCount = 0;
    const myPc = new RTCPeerConnection({
      iceServers: iceServers || [],
      iceTransportPolicy: relayOnly ? 'relay' : 'all',
    });
    pc = myPc;

    stream.getTracks().forEach((t) => myPc.addTrack(t, stream));

    // Ask for smooth motion and a bitrate that is reasonable if the video has to go through TURN.
    try {
      const sender = myPc.getSenders().find((s) => s.track && s.track.kind === 'video');
      const params = sender.getParameters();
      if (!params.encodings || !params.encodings.length) params.encodings = [{}];
      params.encodings[0].maxBitrate = 4000000;
      params.encodings[0].maxFramerate = 60;
      params.degradationPreference = 'maintain-framerate';
      await sender.setParameters(params);
    } catch (e) { /* not fatal */ }

    // Data channel: keyboard events travel back to us over this.
    channel = myPc.createDataChannel('input', { ordered: true });
    channel.onmessage = (e) => { if (pc === myPc) handleInput(e.data); };
    channel.onopen = () => {
      if (pc !== myPc) return;
      setStatus(statusBox, 'live', 'Player connected');
      kickBtn.disabled = false;
      startStats(myPc);
    };

    myPc.onicecandidate = (e) => {
      if (e.candidate && pc === myPc && signaling) signaling.send({ type: 'signal', data: { candidate: e.candidate } });
    };
    myPc.onconnectionstatechange = () => {
      if (pc !== myPc) return;
      const s = myPc.connectionState;
      if (s === 'connected') {
        clearTimeout(recoveryTimer);
        restartCount = 0;
        clearNotice();
        setStatus(statusBox, 'live', 'Player connected');
      } else if (s === 'disconnected') {
        setStatus(statusBox, 'connecting', 'Connection unstable…');
        clearTimeout(recoveryTimer);
        recoveryTimer = setTimeout(tryIceRestart, 4000);
      } else if (s === 'failed') {
        clearTimeout(recoveryTimer);
        tryIceRestart();
      }
    };

    const offer = await myPc.createOffer();
    await myPc.setLocalDescription(offer);
    if (signaling) signaling.send({ type: 'signal', data: { description: myPc.localDescription } });
  }

  // Try to repair a broken connection (e.g. Wi-Fi to mobile data switch) before giving up.
  async function tryIceRestart() {
    if (!pc || pc.connectionState === 'connected') return;
    if (!signaling) return; // will be retried once the server connection is back
    if (restartCount >= 3) {
      showError('The connection to the player was lost and could not be repaired. They can reopen the invite link to try again.');
      kick('connection-lost');
      return;
    }
    restartCount++;
    setNotice('Trying to repair the connection (attempt ' + restartCount + ' of 3)…');
    try {
      const offer = await pc.createOffer({ iceRestart: true });
      await pc.setLocalDescription(offer);
      signaling.send({ type: 'signal', data: { description: pc.localDescription } });
      clearTimeout(recoveryTimer);
      recoveryTimer = setTimeout(tryIceRestart, 8000);
    } catch (e) { /* the timer or next state change will retry */ }
  }

  async function handleSignal(data) {
    if (!pc) return;
    try {
      if (data.description) {
        await pc.setRemoteDescription(data.description);
        for (const c of pendingCandidates) await pc.addIceCandidate(c);
        pendingCandidates = [];
      } else if (data.candidate) {
        if (pc.remoteDescription) await pc.addIceCandidate(data.candidate);
        else pendingCandidates.push(data.candidate);
      }
    } catch (err) {
      showError('Connection setup error: ' + err.message);
    }
  }

  function teardownPeer() {
    clearInterval(statsTimer);
    clearTimeout(recoveryTimer);
    statsTimer = null;
    awaitingIce = false;
    const oldChannel = channel;
    const oldPc = pc;
    channel = null; pc = null; pendingCandidates = [];
    if (oldChannel) { oldChannel.onmessage = null; oldChannel.onopen = null; try { oldChannel.close(); } catch (e) {} }
    if (oldPc) { oldPc.onconnectionstatechange = null; oldPc.onicecandidate = null; try { oldPc.close(); } catch (e) {} }
    kickBtn.disabled = true;
    clearNotice();
    $('statFps').textContent = '-'; $('statBitrate').textContent = '-';
    $('statRtt').textContent = '-'; $('statRoute').textContent = '-';
  }

  // -------------------------------------------------------------- remote input
  // Everything arriving here is untrusted. We validate it strictly.
  function handleInput(raw) {
    const now = performance.now();
    if (now - windowStart > 1000) { windowStart = now; msgCount = 0; }
    if (++msgCount > 200) return; // flood protection
    if (typeof raw !== 'string' || raw.length > 100) return;
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m.c !== 'string' || typeof m.d !== 'boolean') return;
    if (!ALLOWED_KEYS.includes(m.c)) return;
    game.handleKey(m.c, m.d);
    if (m.d) inputLog.textContent = 'Last remote key: ' + m.c;
  }

  // Let the host test locally too
  window.addEventListener('keydown', (e) => {
    if (!$('localKeys').checked || !sessionActive) return;
    if (!ALLOWED_KEYS.includes(e.code)) return;
    if (e.target && /INPUT|TEXTAREA/.test(e.target.tagName)) return;
    e.preventDefault();
    if (!e.repeat) game.handleKey(e.code, true);
  });

  // Browsers slow down hidden tabs, which freezes the stream.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && pc) setNotice('Keep this tab visible - the stream freezes while it is in the background.');
    else if (!document.hidden && pc && pc.connectionState === 'connected') clearNotice();
  });

  // ------------------------------------------------------------------- stats
  function startStats(thePc) {
    const read = createStatsReader(thePc);
    clearInterval(statsTimer);
    statsTimer = setInterval(async () => {
      if (pc !== thePc) return;
      try {
        const s = await read();
        $('statFps').textContent = s.fps != null ? s.fps + ' fps' : '-';
        $('statBitrate').textContent = s.kbps != null ? (s.kbps / 1000).toFixed(1) + ' Mbps' : '-';
        $('statRtt').textContent = s.rtt != null ? s.rtt + ' ms' : '-';
        $('statRoute').textContent = s.route || '-';
      } catch (e) {}
    }, 1000);
  }

  // ------------------------------------------------------------------- stop
  function resetUi() {
    startBtn.disabled = false;
    hostKeyInput.disabled = false;
    stopBtn.disabled = true;
    kickBtn.disabled = true;
    approvePanel.hidden = true;
    inviteBox.hidden = true;
    inviteLinkEl.value = '';
    document.title = baseTitle;
    setStatus(statusBox, 'idle', 'Not started');
  }

  function fullStop(notifyServer) {
    intentionalStop = true;
    sessionActive = false;
    clearTimeout(reconnectTimer);
    teardownPeer();
    if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; }
    const sig = signaling;
    signaling = null;
    if (sig) {
      if (notifyServer) sig.send({ type: 'leave' });
      sig.close();
    }
    token = null; hostSecret = null;
    game.stop();
    inputLog.textContent = 'Last remote key: none yet';
    resetUi();
  }

  startBtn.addEventListener('click', startSession);
  stopBtn.addEventListener('click', () => { clearError(); fullStop(true); });
  kickBtn.addEventListener('click', () => kick('host'));
  $('allowBtn').addEventListener('click', allow);
  $('denyBtn').addEventListener('click', deny);
  window.addEventListener('beforeunload', () => { if (signaling) signaling.send({ type: 'leave' }); });
})();
