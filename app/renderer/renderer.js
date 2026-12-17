'use strict';

const $ = (selector) => document.querySelector(selector);
const PLAY_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.2v13.6L19 12z"/></svg>';
const PAUSE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h3.6v14H7zm6.4 0H17v14h-3.6z"/></svg>';

let currentState = null;
let usbPort = null;
let usbReader = null;
let usbWriter = null;
let usbConnected = false;
let usbWriteQueue = Promise.resolve();
let usbPingTimer = null;
let usbHandshakeTimer = null;
let connectingUsb = false;
let signingIn = false;
let toastTimer = null;
let lastDevicesSig = '';
let lastLogSig = '';

// Progress ticker state.
let progBase = 0;
let progAt = 0;
let progDur = 0;
let progPlaying = false;

// Volume slider state.
let volumeDragging = false;
let volumeOverride = null;
let volumeOverrideTimer = null;
let lastCoverUrl = '';

function fmtTime(ms) {
  const total = Math.max(0, Math.floor((ms || 0) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function toast(message, isError = true) {
  let el = $('.toast');
  if (!el) {
    el = document.createElement('div');
    el.className = 'toast';
    el.setAttribute('role', 'status');
    document.body.appendChild(el);
  }
  el.textContent = message;
  el.classList.toggle('error', isError);
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 4200);
}

// ---------------------------------------------------------------------------
// USB display connection
// ---------------------------------------------------------------------------
function updateConnectButton() {
  const btn = $('#usb-connect-btn');
  if (!btn) return;
  const label = btn.querySelector('span:last-child');
  btn.disabled = signingIn || connectingUsb;
  btn.classList.toggle('connected', !!usbPort && usbConnected);
  let text = 'Connect';
  if (signingIn) text = 'Signing in…';
  else if (connectingUsb) text = 'Connecting…';
  else if (usbPort) text = usbConnected ? 'Connected' : 'Linking…';
  label.textContent = text;
  if (signingIn) btn.title = 'Complete Spotify sign-in in your browser';
  else if (usbPort) btn.title = usbConnected ? 'Click to disconnect the display' : 'Waiting for the display to reply';
  else btn.title = 'Connect the display over USB';
}

async function connectUsb() {
  if (!('serial' in navigator)) {
    toast('USB serial is unavailable in this Electron build.');
    return;
  }
  if (usbPort) {
    await closeUsb();
    return;
  }
  connectingUsb = true;
  updateConnectButton();
  try {
    const port = await navigator.serial.requestPort();
    await port.open({ baudRate: 921600 });
    usbPort = port;
    usbConnected = false;
    usbWriter = port.writable.getWriter();
    readUsbLoop(port);
    sendUsb({ t: 'connect' });
    sendUsb({ t: 'ping' });
    usbPingTimer = setInterval(() => sendUsb({ t: 'ping' }), 2000);
    usbHandshakeTimer = setTimeout(() => {
      if (!usbConnected) toast('USB opened, but the display did not reply. Check the selected port.');
    }, 5000);
  } catch (err) {
    usbPort = null;
    usbWriter = null;
    if (err.name !== 'NotFoundError') {
      const msg = err.message || 'Could not open the USB serial port.';
      toast(`${msg} Another program (such as NZXT CAM or a serial monitor) may be holding the port.`);
    }
  } finally {
    connectingUsb = false;
    updateConnectButton();
  }
}

async function readUsbLoop(port) {
  const decoder = new CydProtocol.FrameDecoder({
    onError: (err) => console.warn(`[usb] dropped frame (${err.code}): ${err.message}`),
  });
  try {
    usbReader = port.readable.getReader();
    for (;;) {
      const { value, done } = await usbReader.read();
      if (done) break;
      const { messages } = decoder.feed(value);
      for (const message of messages) {
        if (message.t === 'hello' || message.t === 'pong') {
          clearTimeout(usbHandshakeTimer);
          usbHandshakeTimer = null;
        }
        window.cyd.usbMessage(message);
      }
    }
  } catch (err) {
    if (usbPort === port) toast(`USB disconnected: ${err.message}`);
  } finally {
    if (usbReader) {
      try { usbReader.releaseLock(); } catch { /* already released */ }
      usbReader = null;
    }
    if (usbPort === port) closeUsb(false);
  }
}

function sendUsb(message) {
  if (!usbWriter) return;
  let frame;
  try {
    frame = CydProtocol.encodeMessage(message);
  } catch (err) {
    toast(`USB encode failed: ${err.message}`);
    return;
  }
  usbWriteQueue = usbWriteQueue
    .then(() => usbWriter.write(frame))
    .catch((err) => toast(`USB write failed: ${err.message}`));
}

async function closeUsb(cancelReader = true) {
  const port = usbPort;
  if (!port) return;
  usbPort = null;
  usbConnected = false;
  if (usbPingTimer) clearInterval(usbPingTimer);
  usbPingTimer = null;
  if (usbHandshakeTimer) clearTimeout(usbHandshakeTimer);
  usbHandshakeTimer = null;
  updateConnectButton();
  if (cancelReader && usbReader) {
    try { await usbReader.cancel(); } catch { /* port may already be closed */ }
  }
  if (usbWriter) {
    try { usbWriter.releaseLock(); } catch { /* already released */ }
    usbWriter = null;
  }
  try { await port.close(); } catch { /* device may have disconnected */ }
  window.cyd.usbStatus(false);
  updateConnectButton();
}

function openSettingsPanel() {
  const dialog = $('#settings-panel');
  $('#client-id').value = (currentState && currentState.spotify.clientId) || '';
  $('#redirect-uri').textContent = (currentState && currentState.spotify.redirectUri) || 'http://127.0.0.1:8888/callback';
  if (!dialog.open) dialog.showModal();
  dialog.querySelector('.settings-content').scrollTop = 0;
  $('#close-settings').focus({ preventScroll: true });
}

async function handleConnectClick() {
  if (!currentState) {
    toast('Still loading the Spotify connection.');
    return;
  }
  if (usbPort) {
    await connectUsb();
    return;
  }
  if (!currentState.spotify.loggedIn && !usingLocalNow()) {
    if (!currentState.spotify.clientId) {
      openSettingsPanel();
      return;
    }
    signingIn = true;
    updateConnectButton();
    try {
      const res = await window.cyd.login();
      if (!res.ok) toast(res.error || 'Login failed');
      else toast('Signed in. Click Connect again to link the display.', false);
    } finally {
      signingIn = false;
      updateConnectButton();
    }
    return;
  }
  await connectUsb();
}

// ---------------------------------------------------------------------------
// Player state
// ---------------------------------------------------------------------------
function applyState(state) {
  if (!state) return;
  currentState = state;
  const { spotify } = state;
  const usb = (state.devices || []).find((device) => device.id === 'usb-cyd');
  usbConnected = !!(usb && usb.connected);
  updateConnectButton();
  renderAccount(spotify);
  renderSource(spotify);
  renderDisplay(state.display || {});
  renderDevices(state.devices || []);
  renderLog(state.log || []);
  setTrack(spotify.track);
  updateVolumeUI(spotify.track && typeof spotify.track.volume === 'number' ? spotify.track.volume : null);
  $('#playback-source').textContent = spotify.track
    ? (spotify.track.source === 'local'
        ? 'Playing from the Spotify desktop app on this PC'
        : (spotify.track.deviceName ? `Playing on ${spotify.track.deviceName}` : ''))
    : '';

  const err = $('#spotify-error');
  if (spotify.error) {
    err.textContent = spotify.error;
    err.classList.remove('hidden');
  } else {
    err.textContent = '';
    err.classList.add('hidden');
  }
  tickProgress();
}

function setTrack(track) {
  const cover = $('#cover');
  const placeholder = $('#cover-placeholder');
  const title = $('#track-title');
  const artist = $('#track-artist');
  const album = $('#track-album');
  const playBtn = $('#play-btn');

  if (!track) {
    const loggedIn = currentState && currentState.spotify.loggedIn;
    const localActive = usingLocalNow();
    if (loggedIn || localActive) {
      title.textContent = 'Nothing playing';
      artist.textContent = localActive && (!loggedIn || currentState.spotify.activeSource === 'local')
        ? 'Start playback in the Spotify desktop app on this PC.'
        : 'Start playback in Spotify to see it here.';
    } else {
      title.textContent = 'Connect';
      artist.textContent = 'Click Connect to sign in and link your display.';
    }
    album.textContent = '';
  lastCoverUrl = '';
    cover.classList.add('hidden');
    placeholder.classList.remove('hidden');
    playBtn.innerHTML = PLAY_ICON;
    playBtn.setAttribute('aria-label', 'Play');
    progBase = 0;
    progDur = 0;
    progPlaying = false;
    progAt = performance.now();
    return;
  }

  title.textContent = track.title || 'Unknown track';
  artist.textContent = track.artist || '';
  album.textContent = track.album || '';
  if (track.imageUrl) {
    if (cover.getAttribute('src') !== track.imageUrl) {
      const hadCover = !!lastCoverUrl;
      cover.setAttribute('src', track.imageUrl);
      lastCoverUrl = track.imageUrl;
      if (hadCover) {
        cover.classList.remove('cover-turn');
        void cover.offsetWidth;
        cover.classList.add('cover-turn');
      }
    }
    cover.classList.remove('hidden');
    placeholder.classList.add('hidden');
  } else {
    lastCoverUrl = '';
    cover.classList.add('hidden');
    placeholder.classList.remove('hidden');
  }
  playBtn.innerHTML = track.playing ? PAUSE_ICON : PLAY_ICON;
  playBtn.setAttribute('aria-label', track.playing ? 'Pause' : 'Play');
  progBase = track.posMs || 0;
  progDur = track.durMs || 0;
  progPlaying = !!track.playing;
  progAt = performance.now();
}

function tickProgress() {
  const pos = progPlaying
    ? Math.min(progDur, progBase + (performance.now() - progAt))
    : Math.min(progDur || 0, progBase);
  const pct = progDur > 0 ? Math.max(0, Math.min(100, (pos / progDur) * 100)) : 0;
  $('#progress-fill').style.width = `${pct.toFixed(2)}%`;
  $('#time-pos').textContent = fmtTime(pos);
  $('#time-dur').textContent = fmtTime(progDur);
}

function currentTrackVolume() {
  return currentState && currentState.spotify.track &&
    typeof currentState.spotify.track.volume === 'number'
    ? currentState.spotify.track.volume
    : null;
}

function setVolumeVisual(value) {
  const slider = $('#volume-slider');
  const label = $('#volume-value');
  const n = Number(value);
  const v = Math.max(0, Math.min(100, Math.round(Number.isFinite(n) ? n : 50)));
  slider.value = String(v);
  slider.style.setProperty('--value', `${v}%`);
  label.textContent = `${v}%`;
}

function clearVolumeOverride() {
  volumeOverride = null;
  if (volumeOverrideTimer) {
    clearTimeout(volumeOverrideTimer);
    volumeOverrideTimer = null;
  }
}

function setVolumeOverride(value) {
  volumeOverride = Math.max(0, Math.min(100, Math.round(Number(value))));
  if (volumeOverrideTimer) clearTimeout(volumeOverrideTimer);
  volumeOverrideTimer = setTimeout(() => {
    volumeOverride = null;
    volumeOverrideTimer = null;
  }, 5000);
}

function updateVolumeUI(stateVolume) {
  const slider = $('#volume-slider');
  if (volumeOverride != null && stateVolume === volumeOverride) clearVolumeOverride();
  if (!volumeDragging) {
    const v = volumeOverride != null
      ? volumeOverride
      : (typeof stateVolume === 'number' ? stateVolume : 50);
    setVolumeVisual(v);
  }
  slider.disabled = !currentState || !currentState.spotify.loggedIn || !currentState.spotify.track ||
    currentState.spotify.track.source === 'local';
}

function usingLocalNow() {
  return !!(currentState && (currentState.spotify.activeSource === 'local' || currentState.spotify.sourceMode === 'local'));
}

function canControlPlayback() {
  return !!(currentState && (currentState.spotify.loggedIn || usingLocalNow()));
}

function fmtWait(ms) {
  const totalMinutes = Math.max(1, Math.ceil(ms / 60000));
  if (totalMinutes < 60) return `${totalMinutes} min`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes ? `${hours} hr ${minutes} min` : `${hours} hr`;
}

function renderSource(spotify) {
  const select = $('#source-select');
  const hint = $('#source-hint');
  const box = $('#rate-limit-box');
  const label = $('#rate-limit-text');
  const mode = spotify.sourceMode || 'auto';
  const localOption = select.querySelector('option[value="local"]');
  if (localOption) {
    localOption.disabled = !spotify.localSupported;
    localOption.textContent = spotify.localSupported
      ? 'This PC - Spotify desktop app (no rate limits)'
      : 'This PC - Spotify desktop app (Windows only)';
  }
  if (document.activeElement !== select && select.value !== mode) select.value = mode;
  if (!spotify.localSupported) {
    hint.textContent = 'Uses the Spotify Web API. Local desktop playback is only available on Windows.';
  } else if (mode === 'local') {
    hint.textContent = 'Reads playback from the Spotify desktop app on this PC through Windows media controls. No Spotify Web API calls, so the API rate limit does not apply. Volume cannot be changed from this app.';
  } else if (mode === 'api') {
    hint.textContent = 'Always uses the Spotify Web API. While Spotify limits it, playback pauses until the limit is lifted.';
  } else {
    hint.textContent = 'Uses the Spotify Web API while it is healthy, and automatically switches to the Spotify desktop app on this PC when the API is rate limited.';
  }
  const until = Number(spotify.rateLimitedUntil) || 0;
  if (until > Date.now() && mode !== 'local') {
    let text = `Spotify Web API is rate limited for about ${fmtWait(until - Date.now())}.`;
    if (mode === 'auto' && spotify.localSupported) {
      text += spotify.activeSource === 'local'
        ? ' Using the Spotify desktop app on this PC in the meantime.'
        : ' The Spotify desktop app on this PC will be used automatically if it has an active session.';
    } else {
      text += ' You can retry now, or switch the now-playing source to this PC.';
    }
    label.textContent = text;
    box.classList.remove('hidden');
  } else {
    box.classList.add('hidden');
  }
}

function renderDisplay(display) {
  const button = $('#portrait-toggle');
  if (!button) return;
  const portrait = !!(display && display.portrait);
  button.classList.toggle('on', portrait);
  button.setAttribute('aria-pressed', portrait ? 'true' : 'false');
  button.textContent = portrait ? 'Portrait mode: On' : 'Portrait mode: Off';
}

// ---------------------------------------------------------------------------
// Settings panel content
// ---------------------------------------------------------------------------
function renderAccount(spotify) {
  const accountName = $('#account-name');
  const loginBtn = $('#login-btn');
  const logoutBtn = $('#logout-btn');
  if (spotify.loggedIn) {
    accountName.textContent = spotify.profileName
      ? `Signed in as ${spotify.profileName}`
      : 'Spotify connected';
    loginBtn.classList.add('hidden');
    logoutBtn.classList.remove('hidden');
  } else {
    accountName.textContent = spotify.clientId
      ? 'Spotify is not signed in'
      : 'Spotify is not configured';
    loginBtn.classList.remove('hidden');
    logoutBtn.classList.add('hidden');
  }
  loginBtn.textContent = spotify.clientId ? 'Log in with Spotify' : 'Set up Spotify';
}

function createButton(label, action) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn small';
  button.textContent = label;
  button.dataset.act = action;
  return button;
}

function renderDevices(list) {
  const sig = JSON.stringify(list.map((d) => [
    d.id, d.name, d.connected, d.status, d.lastError,
  ]));
  if (sig === lastDevicesSig) return;
  lastDevicesSig = sig;
  const container = $('#device-list');
  container.replaceChildren();

  if (!list.length) {
    const empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent = 'No USB display is available.';
    container.appendChild(empty);
    return;
  }

  for (const device of list) {
    const card = document.createElement('div');
    card.className = `device${device.connected ? ' connected' : ''}`;

    const head = document.createElement('div');
    head.className = 'device-head';
    const dot = document.createElement('span');
    dot.className = `dot${device.connected ? ' on' : ''}`;
    const info = document.createElement('div');
    info.className = 'device-info';
    const name = document.createElement('div');
    name.className = 'device-name';
    name.textContent = device.name || device.id;
    const meta = document.createElement('div');
    meta.className = 'device-meta';
    meta.textContent = device.id === 'usb-cyd' ? 'USB serial link' : device.id;
    info.append(name, meta);
    head.append(dot, info);

    const status = document.createElement('div');
    status.className = `device-status${device.status === 'error' ? ' error' : ''}`;
    status.textContent = device.connected ? 'Connected over USB' : 'USB not connected';

    const actions = document.createElement('div');
    actions.className = 'device-actions';
    actions.appendChild(device.connected
      ? createButton('Disconnect USB', 'disconnect')
      : createButton('Connect USB', 'usb-connect'));

    card.append(head, status, actions);
    container.appendChild(card);
  }
}

function renderLog(lines) {
  const sig = lines.join('\n');
  if (sig === lastLogSig) return;
  lastLogSig = sig;
  const list = $('#log');
  list.replaceChildren();
  for (let i = lines.length - 1; i >= 0; i--) {
    const item = document.createElement('li');
    item.textContent = lines[i];
    list.appendChild(item);
  }
}

async function handleDeviceAction(event, button) {
  const action = button.dataset.act;
  if (!action) return;
  button.disabled = true;
  try {
    if (action === 'usb-connect') await connectUsb();
    else if (action === 'disconnect') await closeUsb();
  } catch (err) {
    toast(err.message || String(err));
  } finally {
    button.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------
document.addEventListener('click', async (event) => {
  const deviceBtn = event.target.closest('.device-actions button[data-act]');
  if (deviceBtn) {
    event.preventDefault();
    await handleDeviceAction(event, deviceBtn);
    return;
  }

  const actionBtn = event.target.closest('button[data-action]');
  if (!actionBtn) return;
  event.preventDefault();
  if (!canControlPlayback()) {
    toast(currentState && currentState.spotify.sourceMode === 'api'
      ? 'Sign in to Spotify to control playback.'
      : 'Sign in to Spotify, or play from the Spotify desktop app on this PC.');
    return;
  }
  actionBtn.disabled = true;
  try {
    const res = await window.cyd.control(actionBtn.dataset.action);
    if (res && res.ok === false) toast(res.error || 'Playback control failed');
  } finally {
    setTimeout(() => {
      actionBtn.disabled = false;
    }, 350);
  }
});

const volumeSlider = $('#volume-slider');
volumeSlider.addEventListener('input', () => {
  volumeDragging = true;
  setVolumeVisual(Number(volumeSlider.value));
});
volumeSlider.addEventListener('change', async () => {
  const value = Number(volumeSlider.value);
  volumeDragging = false;
  if (!currentState || !currentState.spotify.loggedIn) {
    toast('Click Connect to sign in to Spotify.');
    updateVolumeUI(currentTrackVolume());
    return;
  }
  setVolumeOverride(value);
  updateVolumeUI(currentTrackVolume());
  const res = await window.cyd.control('volume', value);
  if (res && res.ok === false) {
    clearVolumeOverride();
    toast(res.error || 'Could not set volume');
    updateVolumeUI(currentTrackVolume());
  }
});

$('#usb-connect-btn').addEventListener('click', handleConnectClick);
$('#settings-btn').addEventListener('click', openSettingsPanel);

$('#test-btn').addEventListener('click', async () => {
  const button = $('#test-btn');
  button.disabled = true;
  try {
    const res = await window.cyd.testCard();
    if (res.ok) toast('Test card sent to the display', false);
    else toast(res.error || 'Could not send the test card');
  } finally {
    button.disabled = false;
  }
});

window.cyd.onUsbSend((message) => {
  if (message && message.t === '__disconnect') closeUsb();
  else sendUsb(message);
});

window.addEventListener('beforeunload', () => closeUsb());

$('#close-settings').addEventListener('click', () => $('#settings-panel').close());
$('#settings-panel').addEventListener('click', (event) => {
  if (event.target === $('#settings-panel')) $('#settings-panel').close();
});

$('#login-btn').addEventListener('click', async () => {
  if (!currentState || !currentState.spotify.clientId) {
    $('#client-id').focus();
    toast('Save a Spotify Client ID first.');
    return;
  }
  const button = $('#login-btn');
  button.disabled = true;
  button.textContent = 'Waiting for browser…';
  signingIn = true;
  updateConnectButton();
  try {
    const res = await window.cyd.login();
    if (!res.ok) toast(res.error || 'Login failed');
    else toast('Logged in to Spotify', false);
  } finally {
    signingIn = false;
    button.disabled = false;
    updateConnectButton();
    if (currentState) renderAccount(currentState.spotify);
  }
});

$('#logout-btn').addEventListener('click', async () => {
  await window.cyd.logout();
  toast('Logged out of Spotify', false);
});

$('#source-select').addEventListener('change', async (event) => {
  await window.cyd.setSource(event.target.value);
  toast('Now-playing source updated', false);
});

$('#retry-api-btn').addEventListener('click', async () => {
  const button = $('#retry-api-btn');
  button.disabled = true;
  try {
    await window.cyd.retryApi();
    toast('Retrying the Spotify Web API…', false);
  } finally {
    button.disabled = false;
  }
});

$('#portrait-toggle').addEventListener('click', async () => {
  const button = $('#portrait-toggle');
  const next = !(currentState && currentState.display && currentState.display.portrait);
  button.disabled = true;
  try {
    const res = await window.cyd.setOrientation(next);
    if (res && res.ok) {
      toast(res.sent
        ? (next ? 'Display switched to portrait' : 'Display switched to landscape')
        : (next ? 'Portrait mode saved. It will apply when the display connects.' : 'Landscape mode saved. It will apply when the display connects.'), false);
    } else {
      toast((res && res.error) || 'Could not update the display orientation');
    }
  } finally {
    button.disabled = false;
  }
});

$('#save-settings').addEventListener('click', async () => {
  const id = $('#client-id').value.trim();
  await window.cyd.setClientId(id);
  toast(id ? 'Client ID saved' : 'Client ID cleared', false);
  updateConnectButton();
});
$('#copy-redirect').addEventListener('click', async () => {
  await window.cyd.copy($('#redirect-uri').textContent);
  toast('Redirect URI copied', false);
});
$('#dashboard-link').addEventListener('click', (event) => {
  event.preventDefault();
  window.cyd.openExternal('https://developer.spotify.com/dashboard');
});

window.cyd.onState(applyState);
window.cyd.getState().then(applyState);
setInterval(tickProgress, 250);
updateConnectButton();
