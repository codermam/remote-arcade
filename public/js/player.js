'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const statusBox = $('statusBox');
  const video = $('video');
  const overlay = $('overlay');
  const overlayText = $('overlayText');
  const connectBtn = $('connectBtn');
  const disconnectBtn = $('disconnectBtn');
  const fullscreenBtn = $('fullscreenBtn');
  const roomInput = $('roomInput');
  const errorBox = $('errorBox');
  const noticeBox = $('notice');
  const manualBox = $('manualBox');
  const inviteInfo = $('inviteInfo');
  const dpad = $('dpad');

  // Invite link: https://yoursite.com/play/<token>  -> the token is read from the address bar.
  const urlMatch = location.pathname.match(/^\/play\/([A-Za-z0-9_-]{16,64})\/?$/);
  const urlToken = urlMatch ? urlMatch[1] : null;

  const ERROR_LABELS = {
    SESSION_NOT_FOUND: 'Session not found',
    SESSION_ENDED: 'Session ended',
    HOST_OFFLINE: 'Host offline',
    ROOM_BUSY: 'Session full',
    RATE_LIMITED: 'Too many attempts',
  };
  const END_TEXT = {
    'host-stopped': 'The host ended this session.',
    'host-offline': 'The host went offline and the session was closed.',
    expired: 'This session reached its time limit and was closed.',
  };
  const FAIL_HINT = 'Could not connect to the host. Your network may block direct connections. ' +
    'Ask the host to check that a TURN relay is configured, then try again.';

  let signaling = null;
  let pc = null;
  let channel = null;
  let iceServers = null;
  let pendingCandidates = [];
  let statsTimer = null;
  let connectTimeout = null;
  let failTimer = null;
  const pressed = new Set();

  function showError(text) { errorBox.textContent = text; errorBox.hidden = false; }
  function clearError() { errorBox.hidden = true; errorBox.textContent = ''; }
  function setNotice(text) { noticeBox.textContent = text; noticeBox.hidden = false; }
  function clearNotice() { noticeBox.hidden = true; noticeBox.textContent = ''; }
  function channelOpen() { return channel && channel.readyState === 'open'; }

  function extractToken(text) {
    text = String(text || '').trim();
    const m = text.match(/\/play\/([A-Za-z0-9_-]{16,64})/);
    if (m) return m[1];
    return /^[A-Za-z0-9_-]{16,64}$/.test(text) ? text : null;
  }

  if (urlToken) { manualBox.hidden = true; inviteInfo.hidden = false; }
  setStatus(statusBox, 'idle', 'Not connected');

  // ------------------------------------------------------------- connecting
  async function connect() {
    if (signaling || pc) return; // never start two connections
    clearError(); clearNotice();
    const token = urlToken || extractToken(roomInput.value);
    if (!token) { showError('Paste the full invite link the host sent you.'); return; }

    connectBtn.disabled = true;
    roomInput.disabled = true;
    disconnectBtn.disabled = false;
    setStatus(statusBox, 'connecting', 'Connecting…');
    overlayText.textContent = 'Connecting to the server…';

    const sig = new Signaling();
    signaling = sig;

    sig.on('waiting', () => {
      setStatus(statusBox, 'waiting', 'Waiting for host approval');
      overlayText.textContent = 'Waiting for the host to let you in…';
    });
    sig.on('approved', (m) => {
      iceServers = m.iceServers;
      setStatus(statusBox, 'connecting', 'Approved - connecting…');
      overlayText.textContent = 'Approved! Setting up the video…';
      clearTimeout(connectTimeout);
      connectTimeout = setTimeout(() => {
        if (!channelOpen()) endSession('Connection failed', FAIL_HINT);
      }, 30000);
    });
    sig.on('denied', () => endSession('Rejected', 'The host declined your request.'));
    sig.on('timeout', () => endSession('No response', 'The host did not respond in time. Ask them to check their screen, then try again.'));
    sig.on('kicked', (m) => {
      if (m.reason === 'connection-lost') endSession('Connection failed', 'The connection was lost and could not be repaired. Try again.');
      else endSession('Removed', 'The host removed you from the session.');
    });
    sig.on('session-ended', (m) => endSession('Session ended', END_TEXT[m.reason] || 'This session has ended.'));
    sig.on('host-offline', () => setNotice('The host lost contact with the server. Waiting for them to come back…'));
    sig.on('host-back', () => clearNotice());
    sig.on('error', (m) => endSession(ERROR_LABELS[m.code] || 'Error', m.message));
    sig.on('signal', (m) => handleSignal(m.data));
    sig.on('close', () => {
      if (signaling !== sig) return;
      endSession('Connection failed', 'Lost connection to the server.');
    });

    try {
      await sig.connect();
    } catch (err) {
      if (signaling === sig) endSession('Connection failed', err.message);
      return;
    }
    if (signaling === sig) sig.send({ type: 'join-room', token });
  }

  // --------------------------------------------------------------- WebRTC
  function createPeer() {
    const myPc = new RTCPeerConnection({ iceServers: iceServers || [{ urls: 'stun:stun.l.google.com:19302' }] });
    pc = myPc;

    myPc.ontrack = (e) => {
      video.srcObject = e.streams[0];
      // Ask the browser to keep its playback buffer as small as possible.
      try { e.receiver.jitterBufferTarget = 0; } catch (err) {}
      try { e.receiver.playoutDelayHint = 0; } catch (err) {}
      video.play().catch(() => {});
    };
    myPc.ondatachannel = (e) => {
      if (pc !== myPc) return;
      channel = e.channel;
      channel.onopen = () => { if (pc === myPc) onConnected(myPc); };
      channel.onclose = () => {
        if (pc === myPc && signaling) endSession('Connection failed', 'The connection to the host was closed.');
      };
    };
    myPc.onicecandidate = (e) => {
      if (e.candidate && pc === myPc && signaling) signaling.send({ type: 'signal', data: { candidate: e.candidate } });
    };
    myPc.onconnectionstatechange = () => {
      if (pc !== myPc) return;
      const s = myPc.connectionState;
      if (s === 'connected') {
        clearTimeout(failTimer);
        clearNotice();
        if (channelOpen()) setStatus(statusBox, 'live', 'Connected - you are playing!');
      } else if (s === 'disconnected') {
        setNotice('Connection unstable - trying to recover…');
      } else if (s === 'failed') {
        setNotice('Connection lost - trying to recover…');
        clearTimeout(failTimer);
        failTimer = setTimeout(() => {
          if (pc === myPc && myPc.connectionState !== 'connected') endSession('Connection failed', FAIL_HINT);
        }, 12000);
      }
    };
    return myPc;
  }

  async function handleSignal(data) {
    try {
      if (data.description) {
        // The host sends the first offer, and later offers to repair a broken connection (ICE restart).
        const myPc = pc || createPeer();
        await myPc.setRemoteDescription(data.description);
        for (const c of pendingCandidates) await myPc.addIceCandidate(c);
        pendingCandidates = [];
        if (data.description.type === 'offer') {
          const answer = await myPc.createAnswer();
          await myPc.setLocalDescription(answer);
          if (signaling) signaling.send({ type: 'signal', data: { description: myPc.localDescription } });
        }
      } else if (data.candidate) {
        if (pc && pc.remoteDescription) await pc.addIceCandidate(data.candidate);
        else pendingCandidates.push(data.candidate);
      }
    } catch (err) {
      endSession('Connection failed', 'Connection setup error: ' + err.message);
    }
  }

  function onConnected(thePc) {
    clearTimeout(connectTimeout);
    overlay.hidden = true;
    setStatus(statusBox, 'live', 'Connected - you are playing!');
    fullscreenBtn.disabled = false;
    dpad.classList.add('active');
    video.focus();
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

  // ------------------------------------------------------------- ending
  // Closes everything and resets the page. Does not touch the status pill.
  function teardown() {
    const sig = signaling;
    signaling = null; // so the 'close' handler knows this was intentional
    clearTimeout(connectTimeout);
    clearTimeout(failTimer);
    clearInterval(statsTimer);
    statsTimer = null;
    if (sig) { sig.send({ type: 'leave' }); sig.close(); }
    const oldChannel = channel;
    const oldPc = pc;
    channel = null; pc = null; pendingCandidates = []; iceServers = null;
    if (oldChannel) { oldChannel.onclose = null; try { oldChannel.close(); } catch (e) {} }
    if (oldPc) { oldPc.onconnectionstatechange = null; try { oldPc.close(); } catch (e) {} }
    pressed.clear();
    video.srcObject = null;
    overlay.hidden = false;
    dpad.classList.remove('active');
    connectBtn.disabled = false;
    roomInput.disabled = false;
    disconnectBtn.disabled = true;
    fullscreenBtn.disabled = true;
    clearNotice();
    $('statFps').textContent = '-'; $('statBitrate').textContent = '-';
    $('statRtt').textContent = '-'; $('statRoute').textContent = '-';
  }

  function endSession(label, message) {
    teardown();
    setStatus(statusBox, 'error', label);
    overlayText.textContent = message || label;
    if (message) showError(message);
    connectBtn.textContent = 'Try again';
  }

  function disconnect() {
    teardown();
    clearError();
    overlayText.textContent = 'Disconnected';
    setStatus(statusBox, 'idle', 'Not connected');
    connectBtn.textContent = urlToken ? 'Join again' : 'Connect';
  }

  // ------------------------------------------------------------- keyboard input
  function sendKey(code, down) {
    if (channelOpen()) channel.send(JSON.stringify({ c: code, d: down }));
  }
  window.addEventListener('keydown', (e) => {
    if (!channelOpen() || !ALLOWED_KEYS.includes(e.code)) return;
    e.preventDefault(); // stop arrow keys / space from scrolling the page
    if (e.repeat) return;
    pressed.add(e.code);
    sendKey(e.code, true);
  });
  window.addEventListener('keyup', (e) => {
    if (!channelOpen() || !ALLOWED_KEYS.includes(e.code)) return;
    e.preventDefault();
    pressed.delete(e.code);
    sendKey(e.code, false);
  });
  window.addEventListener('blur', () => {
    pressed.forEach((c) => sendKey(c, false));
    pressed.clear();
  });

  // On-screen buttons for phones and tablets
  dpad.querySelectorAll('button[data-key]').forEach((btn) => {
    btn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      sendKey(btn.dataset.key, true);
    });
  });

  connectBtn.addEventListener('click', connect);
  disconnectBtn.addEventListener('click', disconnect);
  roomInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') connect(); });
  fullscreenBtn.addEventListener('click', () => { if (video.requestFullscreen) video.requestFullscreen(); });
  window.addEventListener('beforeunload', () => { if (signaling) signaling.send({ type: 'leave' }); });

  // Opened an invite link? Join automatically.
  if (urlToken) connect();
})();
