'use strict';

const { app, BrowserWindow, ipcMain, shell, clipboard, dialog } = require('electron');
const path = require('path');
const fs = require('fs');

// Keep config, caches, and the single-instance lock in the same per-user folder
// for both `npm start` and the installed app.
app.setPath('userData', path.join(app.getPath('appData'), 'cyd-now-playing'));

const { Spotify } = require('./src/spotify');
const { UsbDeviceManager } = require('./src/usb');
const { artworkFromUrl, artworkFromBuffer, testPattern } = require('./src/artwork');
const { fetchLyrics, setLyricsCacheFile } = require('./src/lyrics');
const { LocalMedia } = require('./src/local-media');

let win = null;
let config = {};
let configPath = '';
let spotify = null;
let devices = null;
let localMedia = null;
let activeSource = null;

let logs = [];
let currentTrack = null;
let lastSpotifyError = null;
let art = null;
let artKey = '';
let artFailedKey = '';
let artRetryAt = 0;
// Start at a time-derived value so a restarted app never reuses a sequence the
// display already cached in RAM (which would leave stale artwork on screen).
let artSeq = (Date.now() % 2000000000) || 1;
let polling = false;
let pollTimer = null;
let spotifyCooldownUntil = 0;
let rateLimitStreak = 0;
let lastRateLimitLogAt = 0;

let lyricsTrackKey = '';
let lyricsResult = null;
let lyricsRequestToken = 0;
let lastLyricsPayload = null;
let lyricsAnchorPos = 0;
let lyricsAnchorAt = 0;
let lyricsPlaying = false;
let lyricsRetryTimer = null;

const POLL_ACTIVE_MS = 6000;
const POLL_IDLE_MS = 12000;
const POLL_ERROR_MS = 15000;
const LYRIC_UPDATE_MS = 200;

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
function loadConfig() {
  configPath = path.join(app.getPath('userData'), 'config.json');
  try {
    const raw = fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '');
    config = JSON.parse(raw);
  } catch (err) {
    config = {};
    console.log(`[app] config not loaded from ${configPath}: ${err.message}`);
  }
  console.log(`[app] config ${configPath}`);
}

function saveConfig() {
  try {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  } catch (err) {
    addLog(`could not save settings: ${err.message}`);
  }
}

// ---------------------------------------------------------------------------
// Logging + state broadcasting
// ---------------------------------------------------------------------------
function addLog(message) {
  const line = `${new Date().toLocaleTimeString()}  ${message}`;
  logs.push(line);
  if (logs.length > 200) logs = logs.slice(-200);
  console.log(`[app] ${message}`);
  broadcast();
}

function buildState() {
  return {
    spotify: {
      loggedIn: spotify ? spotify.loggedIn : false,
      clientId: spotify ? spotify.clientId : '',
      profileName: config.profileName || null,
      track: currentTrack,
      error: lastSpotifyError,
      redirectUri: spotify ? spotify.redirectUri : '',
      sourceMode: sourceMode(),
      activeSource,
      localSupported: localSupported(),
      localSession: localSessionActive(),
      rateLimitedUntil: spotifyCooldownUntil > Date.now() ? spotifyCooldownUntil : 0,
    },
    display: {
      portrait: !!config.displayPortrait,
    },
    devices: devices ? devices.serializable() : [],
    log: logs.slice(-100),
  };
}

function broadcast() {
  if (win && !win.isDestroyed()) {
    win.webContents.send('state', buildState());
  }
}

// ---------------------------------------------------------------------------
// Spotify polling + artwork
// ---------------------------------------------------------------------------
function trackIdentity(track) {
  return [
    track && track.trackId,
    track && track.title,
    track && track.artist,
    Math.round((track && track.durMs) || 0),
  ].join('|');
}

function liveTrackPosition(now = Date.now()) {
  if (!currentTrack) return 0;
  let pos = lyricsAnchorPos;
  if (lyricsPlaying) pos += Math.max(0, now - lyricsAnchorAt);
  const dur = currentTrack.durMs || 0;
  if (dur > 0) pos = Math.min(dur, pos);
  return Math.max(0, pos);
}

function anchorLyricsPlayback(track) {
  lyricsAnchorPos = Math.max(0, (track && track.posMs) || 0);
  lyricsAnchorAt = Date.now();
  lyricsPlaying = !!(track && track.playing);
}

function lyricsPayloadAt(pos) {
  const result = lyricsResult;
  if (!result || result.status === 'loading') return { prev: '', cur: 'Finding lyrics...', next: '' };
  if (result.status === 'rate-limited') return { prev: '', cur: 'Lyrics will resume shortly', next: '' };
  if (result.status === 'instrumental') return { prev: '', cur: 'Instrumental', next: '' };
  if (result.status === 'unavailable') return { prev: '', cur: 'Lyrics unavailable', next: '' };
  const lines = result.lines || [];
  if (!lines.length) return { prev: '', cur: 'Lyrics unavailable', next: '' };
  let active = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].timeMs <= pos) active = i;
    else break;
  }
  if (active < 0) {
    return {
      prev: '',
      cur: lines[0].text,
      next: lines.length > 1 ? lines[1].text : '',
    };
  }
  return {
    prev: active > 0 ? lines[active - 1].text : '',
    cur: active >= 0 ? lines[active].text : '',
    next: active + 1 < lines.length ? lines[active + 1].text : '',
  };
}

function sendLyricsToDevice(force = false) {
  if (!devices || !currentTrack || !lyricsResult) return;
  const payload = lyricsPayloadAt(liveTrackPosition());
  if (!force && lastLyricsPayload &&
      payload.prev === lastLyricsPayload.prev &&
      payload.cur === lastLyricsPayload.cur &&
      payload.next === lastLyricsPayload.next) return;
  lastLyricsPayload = payload;
  devices.setLyrics(payload);
}

function resetLyricsTracking() {
  if (lyricsRetryTimer) clearTimeout(lyricsRetryTimer);
  lyricsRetryTimer = null;
  lyricsTrackKey = '';
  lyricsResult = null;
  lyricsRequestToken += 1;
  lastLyricsPayload = null;
}

function scheduleLyricsRetry(track, key, token, retryAt) {
  if (lyricsRetryTimer) clearTimeout(lyricsRetryTimer);
  const waitMs = Math.max(1000, Math.min((retryAt || Date.now() + 120000) - Date.now() + 250, 30 * 60 * 1000));
  lyricsRetryTimer = setTimeout(() => {
    lyricsRetryTimer = null;
    if (token !== lyricsRequestToken || !currentTrack || trackIdentity(currentTrack) !== key) return;
    lyricsResult = { status: 'loading', lines: [] };
    sendLyricsToDevice(true);
    requestLyrics(track, key, token);
  }, waitMs);
}

function requestLyrics(track, key, token) {
  fetchLyrics(track)
    .then((result) => {
      if (token !== lyricsRequestToken || !currentTrack || trackIdentity(currentTrack) !== key) return;
      if (result.status === 'rate-limited') {
        lyricsResult = result;
        sendLyricsToDevice(true);
        scheduleLyricsRetry(track, key, token, result.retryAt);
        return;
      }
      lyricsResult = result;
      sendLyricsToDevice(true);
      if (result.status === 'synced') addLog(`synced lyrics loaded for “${track.title}”`);
      else if (result.status === 'plain') addLog(`plain lyrics loaded for “${track.title}”`);
    })
    .catch((err) => {
      if (token !== lyricsRequestToken || !currentTrack || trackIdentity(currentTrack) !== key) return;
      if (err && err.code === 'rate_limited') {
        lyricsResult = { status: 'rate-limited', lines: [], retryAt: err.retryAt };
        sendLyricsToDevice(true);
        scheduleLyricsRetry(track, key, token, err.retryAt);
        return;
      }
      lyricsResult = { status: 'unavailable', lines: [] };
      sendLyricsToDevice(true);
      addLog(`lyrics unavailable for “${track.title}”: ${err.message}`);
    });
}

function ensureLyrics(track) {
  const key = trackIdentity(track);
  if (key === lyricsTrackKey) return;
  lyricsTrackKey = key;
  lyricsRequestToken += 1;
  const token = lyricsRequestToken;
  lastLyricsPayload = null;
  if (lyricsRetryTimer) clearTimeout(lyricsRetryTimer);
  lyricsRetryTimer = null;
  if (track.isEpisode) {
    lyricsResult = { status: 'unavailable', lines: [] };
    sendLyricsToDevice(true);
    return;
  }
  lyricsResult = { status: 'loading', lines: [] };
  sendLyricsToDevice(true);
  requestLyrics(track, key, token);
}

function updateLyricsPlaybackAfterControl(action) {
  if (!currentTrack || !['play', 'pause', 'toggle'].includes(action)) return;
  lyricsAnchorPos = liveTrackPosition();
  lyricsAnchorAt = Date.now();
  if (action === 'play') lyricsPlaying = true;
  else if (action === 'pause') lyricsPlaying = false;
  else lyricsPlaying = !lyricsPlaying;
  sendLyricsToDevice();
}

function clearPollTimer() {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = null;
}

function scheduleSpotifyPoll(delayMs) {
  if (!spotify) return;
  clearPollTimer();
  pollTimer = setTimeout(() => {
    pollTimer = null;
    pollSpotify();
  }, Math.max(250, Math.ceil(delayMs)));
}

// ---------------------------------------------------------------------------
// Now-playing sources
//   api   - Spotify Web API (requires login, rate limited by Spotify)
//   local - Spotify desktop app on this PC via Windows media controls
//           (no Web API calls, so the Web API rate limit does not apply)
// ---------------------------------------------------------------------------
function sourceMode() {
  const value = config.nowPlayingSource;
  return value === 'local' || value === 'api' ? value : 'auto';
}

function localSupported() {
  return !!(localMedia && localMedia.supported);
}

function localSessionActive() {
  return !!(localMedia && localMedia.active);
}

function apiUsable() {
  return !!(spotify && spotify.loggedIn);
}

/** Pick the backend for the next now-playing poll. */
function chooseSource() {
  const mode = sourceMode();
  if (mode === 'local') return localSupported() ? 'local' : null;
  if (mode === 'api') return apiUsable() ? 'api' : null;
  // auto: use the Web API while it is healthy, switch to the desktop app
  // when the API is rate limited or the user is not signed in.
  if (apiUsable() && Date.now() >= spotifyCooldownUntil) return 'api';
  if (localSupported() && localSessionActive()) return 'local';
  return null;
}

function nextPollDelay(source) {
  if (source === 'local') return 1000;
  if (source === 'api') {
    return currentTrack && currentTrack.playing
      ? POLL_ACTIVE_MS
      : (lastSpotifyError ? POLL_ERROR_MS : POLL_IDLE_MS);
  }
  const mode = sourceMode();
  if (mode === 'api') return null;
  if (apiUsable() && Date.now() < spotifyCooldownUntil) {
    // In auto mode keep watching for the desktop app so playback can start
    // from it at any time during a (possibly hours-long) Web API cooldown.
    if (localSupported()) return 1500;
    return Math.max(250, spotifyCooldownUntil - Date.now() + 100);
  }
  if (localSupported()) return 1200;
  if (mode === 'auto' && apiUsable()) return 1500;
  return null;
}

function rateLimitNotice(remainingMs) {
  const wait = formatWait(Math.max(0, remainingMs));
  if (sourceMode() === 'auto' && localSupported()) {
    return `Spotify Web API is rate limited for ${wait}. Playing from the Spotify desktop app on this PC instead.`;
  }
  return `Spotify is limiting requests. Retrying automatically in ${wait}.`;
}

function noteSpotifyFailure(err, logPrefix = 'Spotify') {
  const rateLimited = err && (err.status === 429 || err.code === 'rate_limited');
  if (!rateLimited) {
    return false;
  }
  const hint = Number.isFinite(err.retryAfterMs) ? err.retryAfterMs : 0;
  const fallback = Math.min(5 * 60 * 1000, 30000 * Math.pow(2, Math.min(rateLimitStreak, 3)));
  const waitMs = Math.max(10000, hint || fallback);
  rateLimitStreak += 1;
  spotifyCooldownUntil = Math.max(spotifyCooldownUntil, Date.now() + waitMs);
  if (spotify) spotify.rateLimitedUntil = Math.max(spotify.rateLimitedUntil || 0, spotifyCooldownUntil);
  config.spotifyRateLimitUntil = spotifyCooldownUntil;
  saveConfig();
  lastSpotifyError = rateLimitNotice(spotifyCooldownUntil - Date.now());
  if (Date.now() - lastRateLimitLogAt > 5000) {
    lastRateLimitLogAt = Date.now();
    addLog(`${logPrefix} rate limit reached; waiting ${Math.ceil((spotifyCooldownUntil - Date.now()) / 1000)} s`);
  }
  return true;
}

function formatWait(ms) {
  const totalMinutes = Math.max(1, Math.ceil(ms / 60000));
  if (totalMinutes < 60) return `${totalMinutes} min`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes ? `${hours} hr ${minutes} min` : `${hours} hr`;
}

function resetNowPlayingDisplay() {
  currentTrack = null;
  art = null;
  artKey = '';
  artFailedKey = '';
  artRetryAt = 0;
  resetLyricsTracking();
  if (devices) devices.setNow(null);
}

function artKeyFor(state) {
  if (state && state.imageUrl) return state.imageUrl;
  if (state && state.localArt && state.localArt.id) return `local:${state.localArt.id}`;
  return '';
}

async function applyNowPlaying(state) {
  if (!state) {
    if (currentTrack) resetNowPlayingDisplay();
    return;
  }
  const key = artKeyFor(state);
  if (!key) {
    art = null;
    artKey = '';
    artFailedKey = '';
    artRetryAt = 0;
  } else if (key !== artKey && (key !== artFailedKey || Date.now() >= artRetryAt)) {
    try {
      const prepared = state.localArt && state.localArt.buffer
        ? await artworkFromBuffer(state.localArt.buffer)
        : await artworkFromUrl(state.imageUrl);
      artSeq += 1;
      art = { seq: artSeq, buffer: prepared.buffer, crc32: prepared.crc32 };
      artKey = key;
      artFailedKey = '';
      addLog(`album art ready for “${state.title}” (seq ${artSeq})`);
    } catch (err) {
      art = null;
      artFailedKey = key;
      artRetryAt = Date.now() + 30000;
      addLog(`album art failed: ${err.message} (retrying in 30 s)`);
    }
  }
  const track = { ...state };
  delete track.localArt;
  currentTrack = track;
  anchorLyricsPlayback(track);
  devices.setNow({ ...track, art });
  ensureLyrics(track);
}

async function pollLocalSource() {
  activeSource = 'local';
  if (!localMedia || !localMedia.supported) {
    lastSpotifyError = 'Local playback is only available with the Spotify desktop app on Windows.';
    await applyNowPlaying(null);
    return;
  }
  const state = localMedia.current();
  if (!state) {
    lastSpotifyError = spotifyCooldownUntil > Date.now()
      ? rateLimitNotice(spotifyCooldownUntil - Date.now())
      : 'Waiting for Spotify desktop on this PC. Open Spotify and start playing.';
    await applyNowPlaying(null);
    return;
  }
  lastSpotifyError = sourceMode() === 'auto' && apiUsable() && Date.now() < spotifyCooldownUntil
    ? rateLimitNotice(spotifyCooldownUntil - Date.now())
    : null;
  await applyNowPlaying(state);
}

async function pollApiSource() {
  try {
    const state = await spotify.current();
    lastSpotifyError = null;
    if (spotifyCooldownUntil || config.spotifyRateLimitUntil) {
      delete config.spotifyRateLimitUntil;
      saveConfig();
    }
    spotifyCooldownUntil = 0;
    rateLimitStreak = 0;
    spotify.rateLimitedUntil = 0;
    activeSource = 'api';
    if (state) state.source = 'api';
    await applyNowPlaying(state);
  } catch (err) {
    if (!noteSpotifyFailure(err)) {
      if (err.message !== lastSpotifyError) {
        lastSpotifyError = err.message;
        addLog(`Spotify: ${err.message}`);
      }
      return;
    }
    if (sourceMode() === 'auto' && localSupported() && localSessionActive()) {
      await pollLocalSource();
    }
  }
}

async function pollSpotify() {
  if (!spotify || polling) return;
  clearPollTimer();
  const source = chooseSource();
  if (!source) {
    if (sourceMode() === 'local') {
      lastSpotifyError = localSupported()
        ? 'Waiting for Spotify desktop on this PC. Open Spotify and start playing.'
        : 'Local playback is only available with the Spotify desktop app on Windows.';
      broadcast();
      const wait = nextPollDelay(null);
      if (wait != null) scheduleSpotifyPoll(wait);
      return;
    }
    if (sourceMode() === 'auto' && localSupported() && Date.now() < spotifyCooldownUntil) {
      lastSpotifyError = `Spotify Web API is rate limited for ${formatWait(spotifyCooldownUntil - Date.now())}. Open the Spotify desktop app on this PC to keep playing.`;
    } else if (sourceMode() === 'auto' && localSupported()) {
      lastSpotifyError = null;
    }
    broadcast();
    const wait = nextPollDelay(null);
    if (wait != null) scheduleSpotifyPoll(wait);
    return;
  }
  polling = true;
  try {
    if (source === 'local') await pollLocalSource();
    else await pollApiSource();
  } finally {
    polling = false;
    const nextSource = chooseSource();
    const delay = nextPollDelay(nextSource);
    if (delay != null) scheduleSpotifyPoll(delay);
    broadcast();
  }
}

async function controlPlayback(action, value) {
  const mode = sourceMode();
  const prefersLocal = mode === 'local' ||
    (mode === 'auto' && (!apiUsable() || Date.now() < spotifyCooldownUntil) && localSupported());
  if (prefersLocal) {
    if (!localMedia) throw new Error('Local Spotify control is unavailable.');
    return localMedia.control(action, value);
  }
  return spotify.control(action, value);
}

async function handleDeviceTouch(zone, deviceId) {
  const btn = zone === 'playpause' ? 'toggle' : zone;
  addLog(`touch from ${deviceId}: ${zone} -> ${btn}`);
  try {
    await controlPlayback(btn);
    updateLyricsPlaybackAfterControl(btn);
    setTimeout(pollSpotify, 350);
  } catch (err) {
    if (!noteSpotifyFailure(err, 'Spotify control')) {
      lastSpotifyError = err.message;
      addLog(`playback control failed: ${err.message}`);
    } else if (sourceMode() === 'auto' && localSupported() && localSessionActive()) {
      setTimeout(pollSpotify, 300);
    }
    broadcast();
  }
}

async function sendTestCard() {
  try {
    const connected = devices.serializable().filter((d) => d.connected);
    if (!connected.length) return { ok: false, error: 'No display is connected yet.' };
    const art = await testPattern();
    artSeq += 1;
    devices.setNow({
      title: 'Test card',
      artist: 'CYD Control',
      album: 'Display link check',
      playing: true,
      posMs: 60000,
      durMs: 200000,
      art: { seq: artSeq, buffer: art.buffer, crc32: art.crc32 },
    });
    addLog(`sent test card to ${connected.map((d) => d.name).join(', ')}`);
    return { ok: true };
  } catch (err) {
    addLog(`test card failed: ${err.message}`);
    return { ok: false, error: err.message };
  }
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------
function registerIpc() {
  ipcMain.handle('state:get', () => buildState());

  ipcMain.handle('spotify:login', async () => {
    try {
      await spotify.login();
      spotifyCooldownUntil = 0;
      rateLimitStreak = 0;
      spotify.rateLimitedUntil = 0;
      await pollSpotify();
      broadcast();
      return { ok: true };
    } catch (err) {
      if (!noteSpotifyFailure(err, 'Spotify login')) lastSpotifyError = err.message;
      else if (sourceMode() === 'auto' && localSupported() && localSessionActive()) setTimeout(pollSpotify, 300);
      broadcast();
      return { ok: false, error: lastSpotifyError };
    }
  });

  ipcMain.handle('spotify:logout', () => {
    clearPollTimer();
    spotifyCooldownUntil = 0;
    rateLimitStreak = 0;
    delete config.spotifyRateLimitUntil;
    spotify.logout();
    activeSource = null;
    resetNowPlayingDisplay();
    setTimeout(pollSpotify, 100);
    broadcast();
    return { ok: true };
  });

  ipcMain.handle('settings:clientId', (event, id) => {
    spotify.setClientId(id);
    broadcast();
    return { ok: true };
  });

  ipcMain.handle('settings:source', (event, mode) => {
    const next = mode === 'local' || mode === 'api' ? mode : 'auto';
    if (next !== sourceMode()) {
      config.nowPlayingSource = next;
      saveConfig();
      activeSource = null;
      clearPollTimer();
      resetNowPlayingDisplay();
      lastSpotifyError = null;
      addLog(`now-playing source set to ${next}`);
      setTimeout(pollSpotify, 80);
      broadcast();
    }
    return { ok: true, mode: next };
  });

  ipcMain.handle('spotify:retry', () => {
    clearPollTimer();
    spotifyCooldownUntil = 0;
    rateLimitStreak = 0;
    if (spotify) spotify.rateLimitedUntil = 0;
    delete config.spotifyRateLimitUntil;
    saveConfig();
    lastSpotifyError = null;
    addLog('cleared Spotify Web API cooldown; retrying now');
    setTimeout(pollSpotify, 60);
    broadcast();
    return { ok: true };
  });

  ipcMain.handle('display:orientation', (event, portrait) => {
    const on = !!portrait;
    config.displayPortrait = on;
    saveConfig();
    const sent = !!(devices && devices.setPortrait(on));
    addLog(`display ${on ? 'portrait' : 'landscape'} mode ${sent ? 'requested' : 'saved; it will apply when the display connects'}`);
    broadcast();
    return { ok: true, portrait: on, sent };
  });

  ipcMain.handle('spotify:control', async (event, action, value) => {
    try {
      await controlPlayback(action, value);
      updateLyricsPlaybackAfterControl(action);
      setTimeout(pollSpotify, 300);
      return { ok: true };
    } catch (err) {
      if (!noteSpotifyFailure(err, 'Spotify control')) {
        lastSpotifyError = err.message;
        addLog(`control failed: ${err.message}`);
      } else if (sourceMode() === 'auto' && localSupported() && localSessionActive()) {
        setTimeout(pollSpotify, 300);
      }
      broadcast();
      return { ok: false, error: lastSpotifyError };
    }
  });

  ipcMain.handle('device:disconnect', () => {
    devices.disconnect();
    return { ok: true };
  });

  ipcMain.on('usb:status', (_event, connected) => devices.setConnected(connected));
  ipcMain.on('usb:message', (_event, message) => devices.handleMessage(message));

  ipcMain.handle('device:test', () => sendTestCard());

  ipcMain.handle('clipboard:write', (event, text) => {
    clipboard.writeText(String(text || ''));
    return { ok: true };
  });

  ipcMain.handle('shell:open', (event, url) => {
    const allowed = /^https:\/\/developer\.spotify\.com\//.test(url) || /^https:\/\/accounts\.spotify\.com\//.test(url);
    if (allowed) shell.openExternal(url);
    return { ok: allowed };
  });
}

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------
function createWindow() {
  win = new BrowserWindow({
    width: 1120,
    height: 760,
    minWidth: 900,
    minHeight: 640,
    backgroundColor: '#0b0d12',
    title: 'CYD Control',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  const ses = win.webContents.session;
  ses.setPermissionCheckHandler((_contents, permission) => permission === 'serial');
  ses.setDevicePermissionHandler((details) => details.deviceType === 'serial');
  ses.on('select-serial-port', (event, ports, contents, callback) => {
    event.preventDefault();
    if (contents !== win.webContents || !ports.length) {
      callback('');
      return;
    }
    const labels = ports.map((port) => `${port.portName || 'Serial port'}${port.displayName ? ` — ${port.displayName}` : ''}`);
    dialog.showMessageBox(win, {
      type: 'question',
      title: 'Choose CYD USB port',
      message: 'Select the CYD serial port.',
      buttons: [...labels, 'Cancel'],
      cancelId: labels.length,
      defaultId: 0,
    }).then(({ response }) => {
      callback(response < ports.length ? ports[response].portId : '');
    }).catch(() => callback(''));
  });

  if (process.env.CYD_SCREENSHOT) {
    win.webContents.on('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, 4500));
      if (process.env.CYD_TESTCARD) {
        const res = await sendTestCard();
        console.log('[app] test card:', res.ok ? 'sent' : res.error);
        await new Promise((r) => setTimeout(r, 1500));
      }
      try {
        const withTimeout = (promise, ms) =>
          Promise.race([
            promise,
            new Promise((_, reject) => setTimeout(() => reject(new Error('capture timed out')), ms)),
          ]);
        let png = Buffer.alloc(0);
        for (let i = 0; i < 4 && png.length === 0; i++) {
          const image = await withTimeout(win.webContents.capturePage(), 3000).catch(() => null);
          if (image && !image.isEmpty()) png = image.toPNG();
          else await new Promise((r) => setTimeout(r, 350));
        }
        if (png.length === 0) {
          // Fall back to the DevTools protocol, which reads the compositor
          // directly and works even when DWM reports an occluded window.
          win.webContents.debugger.attach('1.3');
          try {
            const shot = await withTimeout(
              win.webContents.debugger.sendCommand('Page.captureScreenshot', { format: 'png' }),
              5000
            );
            png = Buffer.from(shot.data, 'base64');
          } finally {
            win.webContents.debugger.detach();
          }
        }
        if (png.length === 0) throw new Error('capture returned an empty image');
        fs.writeFileSync(process.env.CYD_SCREENSHOT, png);
        console.log(`[app] screenshot written (${png.length} bytes)`);
      } catch (err) {
        console.error('[app] screenshot failed', err);
      }
      app.quit();
    });
  }
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
}

app.disableHardwareAcceleration();

app.whenReady().then(() => {
  if (!gotSingleInstanceLock) return;
  loadConfig();
  setLyricsCacheFile(path.join(app.getPath('userData'), 'lyrics-cache.json'));
  spotify = new Spotify({
    config,
    persist: saveConfig,
    openExternal: (url) => shell.openExternal(url),
    log: addLog,
  });
  const savedSpotifyCooldown = Math.max(0, Number(config.spotifyRateLimitUntil) || 0);
  if (savedSpotifyCooldown > Date.now()) {
    spotifyCooldownUntil = savedSpotifyCooldown;
    spotify.rateLimitedUntil = savedSpotifyCooldown;
    lastSpotifyError = rateLimitNotice(savedSpotifyCooldown - Date.now());
  }
  localMedia = new LocalMedia({ log: addLog });
  localMedia.start();
  devices = new UsbDeviceManager({
    send: (message) => {
      if (win && !win.isDestroyed()) win.webContents.send('usb:send', message);
    },
    log: addLog,
  });
  devices.setPortrait(!!config.displayPortrait);
  devices.on('devices', broadcast);
  devices.on('touch', (zone, deviceId) => handleDeviceTouch(zone, deviceId));
  devices.start();

  registerIpc();
  createWindow();

  // Start Spotify polling after the app UI and USB bridge are ready.
  setTimeout(pollSpotify, 1200);
  setInterval(() => sendLyricsToDevice(), LYRIC_UPDATE_MS);
  addLog('CYD Control started');

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  if (devices) devices.stop();
  if (localMedia) localMedia.stop();
});
