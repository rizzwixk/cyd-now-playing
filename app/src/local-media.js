'use strict';

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const readline = require('readline');

const DEV_HELPER_PATH = path.join(__dirname, '..', 'tools', 'smtc-helper.ps1');

function resolveHelperPath() {
  // Packaged builds ship the script under resources/tools (extraResources);
  // `npm start` uses the copy inside the app folder.
  if (process.resourcesPath) {
    const packaged = path.join(process.resourcesPath, 'tools', 'smtc-helper.ps1');
    try {
      if (fs.existsSync(packaged)) return packaged;
    } catch {
      /* fall back to the development path */
    }
  }
  return DEV_HELPER_PATH;
}

const HELPER_PATH = resolveHelperPath();
const POWERSHELL = process.env.SystemRoot
  ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  : 'powershell.exe';
const POLL_INTERVAL_MS = 1000;
const COMMAND_TIMEOUT_MS = 10000;

/**
 * Reads the Spotify desktop app's now-playing state from the Windows media
 * controls. This path never calls the Spotify Web API, so it keeps working
 * when the API is rate limited (or when the user never signed in).
 */
class LocalMedia {
  constructor({ log } = {}) {
    this.log = log || (() => {});
    this.supported = process.platform === 'win32' && fs.existsSync(HELPER_PATH);
    this.proc = null;
    this.stopped = false;
    this.restartTimer = null;
    this.failures = 0;
    this.session = null;
    this.art = null;
    this.updatedAt = 0;
    this.lastError = null;
  }

  start() {
    if (!this.supported || this.proc || this.stopped) return;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    let child;
    try {
      child = spawn(
        POWERSHELL,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', HELPER_PATH,
          '-Watch', '-IntervalMs', String(POLL_INTERVAL_MS)],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
      );
    } catch (err) {
      this.lastError = err.message;
      this.scheduleRestart();
      return;
    }
    this.proc = child;
    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => this.handleLine(line));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      const text = String(chunk).trim();
      if (text) this.lastError = text.split(/\r?\n/).slice(-3).join(' ').slice(0, 300);
    });
    child.on('error', (err) => {
      this.lastError = err.message;
    });
    child.on('close', () => {
      rl.close();
      if (this.proc === child) {
        this.proc = null;
        this.session = null;
        this.art = null;
      }
      if (!this.stopped) this.scheduleRestart();
    });
  }

  scheduleRestart() {
    if (this.stopped || this.restartTimer) return;
    const delay = Math.min(30000, 1500 * Math.pow(2, Math.min(this.failures, 4)));
    this.failures += 1;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.start();
    }, delay);
  }

  handleLine(line) {
    const text = line.trim();
    if (!text || text[0] !== '{') return;
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (!msg || msg.v !== 1 || !Object.prototype.hasOwnProperty.call(msg, 'active')) return;
    this.updatedAt = Date.now();
    this.failures = 0;
    if (msg.error) this.lastError = String(msg.error);
    if (!msg.active) {
      this.session = null;
      this.art = null;
      return;
    }
    this.session = {
      appId: String(msg.appId || ''),
      title: String(msg.title || ''),
      artist: String(msg.artist || ''),
      album: String(msg.album || ''),
      playing: !!msg.playing,
      posMs: Number(msg.posMs) || 0,
      durMs: Number(msg.durMs) || 0,
      artId: String(msg.artId || ''),
    };
    if (!this.session.artId) {
      this.art = null;
    } else if (msg.art) {
      const base64 = String(msg.art);
      const mime = String(msg.artMime || 'image/png');
      this.art = {
        id: this.session.artId,
        mime,
        buffer: Buffer.from(base64, 'base64'),
        dataUrl: `data:${mime};base64,${base64}`,
      };
    } else if (this.art && this.art.id !== this.session.artId) {
      this.art = null;
    }
  }

  get active() {
    return !!(this.session && this.session.title);
  }

  /** Track in the same shape as Spotify.current(), or null when idle/absent. */
  current() {
    const s = this.session;
    if (!s || !s.title) return null;
    const art = this.art && this.art.id === s.artId ? this.art : null;
    return {
      trackId: `local:${s.title}|${s.artist}|${s.album}`,
      isEpisode: false,
      title: s.title,
      artist: s.artist,
      album: s.album,
      playing: s.playing,
      posMs: s.posMs,
      durMs: s.durMs,
      imageUrl: art ? art.dataUrl : null,
      localArt: art ? { id: art.id, buffer: art.buffer } : null,
      volume: null,
      deviceName: 'this PC',
      shuffle: false,
      repeat: 'off',
      source: 'local',
    };
  }

  runHelper(args) {
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn(
          POWERSHELL,
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', HELPER_PATH, ...args],
          { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
        );
      } catch (err) {
        reject(err);
        return;
      }
      let out = '';
      let errOut = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill(); } catch { /* ignore */ }
        reject(new Error('Local Spotify control timed out'));
      }, COMMAND_TIMEOUT_MS);
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.stderr.on('data', (chunk) => { errOut += chunk; });
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const line = out.split(/\r?\n/).map((l) => l.trim()).reverse().find((l) => l.startsWith('{'));
        let res = null;
        try { res = line ? JSON.parse(line) : null; } catch { res = null; }
        if (res && res.ok) resolve(res);
        else {
          const detail = (res && res.error) || errOut.split(/\r?\n/).filter(Boolean).slice(-2).join(' ').trim();
          reject(new Error(detail || 'Local Spotify control failed'));
        }
      });
    });
  }

  async control(action, value) {
    if (!this.supported) throw new Error('Local Spotify control is only available on Windows.');
    const mapped = { toggle: 'toggle', play: 'play', pause: 'pause', next: 'next', prev: 'prev' }[action];
    if (!mapped) {
      if (['volume', 'volup', 'voldown'].includes(action)) {
        throw new Error('Volume needs the Spotify Web API. Use the Spotify desktop app controls while local mode is active.');
      }
      throw new Error(`Unknown playback action: ${action}`);
    }
    await this.runHelper(['-Action', mapped]);
    if (this.session) {
      if (mapped === 'toggle') this.session.playing = !this.session.playing;
      else if (mapped === 'play') this.session.playing = true;
      else if (mapped === 'pause') this.session.playing = false;
    }
  }

  stop() {
    this.stopped = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.proc) {
      const child = this.proc;
      this.proc = null;
      try { child.stdin.end(); } catch { /* ignore */ }
      try { child.kill(); } catch { /* ignore */ }
    }
  }
}

module.exports = { LocalMedia, HELPER_PATH };
