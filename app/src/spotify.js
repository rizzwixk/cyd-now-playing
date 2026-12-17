'use strict';

const crypto = require('crypto');
const http = require('http');

const SCOPES = [
  'user-read-playback-state',
  'user-modify-playback-state',
  'user-read-currently-playing',
];

function base64url(buf) {
  return Buffer.from(buf)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function pickImage(images) {
  if (!images || !images.length) return null;
  const sorted = [...images].sort((a, b) => Math.abs((a.width || 0) - 300) - Math.abs((b.width || 0) - 300));
  return sorted[0].url;
}

function retryAfterMs(res, fallbackMs = 60000) {
  const value = res.headers && typeof res.headers.get === 'function' ? res.headers.get('retry-after') : null;
  if (value) {
    const seconds = Number(value);
    if (Number.isFinite(seconds)) return Math.max(5000, seconds * 1000);
    const date = Date.parse(value);
    if (Number.isFinite(date)) return Math.max(5000, date - Date.now());
  }
  return fallbackMs;
}

/** Spotify Web API client using Authorization Code + PKCE (desktop loopback). */
class Spotify {
  constructor({ config, persist, openExternal, log, redirectPort = 8888 }) {
    this.config = config;
    this.persist = persist;
    this.openExternal = openExternal;
    this.log = log || (() => {});
    this.redirectPort = redirectPort;
    this.accessToken = null;
    this.expiresAt = 0;
    this.pendingVerifier = null;
    this.pendingState = null;
    this.loginPromise = null;
    this.server = null;
    this.lastPlaying = false;
    this.lastVolume = null;
    this.rateLimitedUntil = 0;
  }

  get clientId() {
    return (this.config.clientId || '').trim();
  }

  get loggedIn() {
    return !!this.config.refreshToken;
  }

  get redirectUri() {
    return `http://127.0.0.1:${this.redirectPort}/callback`;
  }

  setClientId(id) {
    this.config.clientId = String(id || '').trim();
    this.persist();
    this.log(`Spotify client id ${this.config.clientId ? 'saved' : 'cleared'}`);
  }

  logout() {
    this.config.refreshToken = null;
    this.config.profileName = null;
    this.config.tokenIssuedAt = null;
    this.accessToken = null;
    this.expiresAt = 0;
    this.rateLimitedUntil = 0;
    this.persist();
    this.log('logged out of Spotify');
  }

  async tokenRequest(body) {
    const res = await fetch('https://accounts.spotify.com/api/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(body).toString(),
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* ignore */
    }
    if (!res.ok) {
      const err = new Error((json && (json.error_description || json.error)) || `token HTTP ${res.status}`);
      err.code = json && json.error;
      err.status = res.status;
      if (res.status === 429) {
        err.code = 'rate_limited';
        err.retryAfterMs = retryAfterMs(res);
        this.rateLimitedUntil = Math.max(this.rateLimitedUntil, Date.now() + err.retryAfterMs);
      }
      throw err;
    }
    return json;
  }

  async ensureToken() {
    if (this.accessToken && Date.now() < this.expiresAt - 60000) return this.accessToken;
    if (!this.config.refreshToken) throw new Error('Not logged in to Spotify');
    if (!this.clientId) throw new Error('Set your Spotify Client ID in Settings');

    let json;
    try {
      json = await this.tokenRequest({
        grant_type: 'refresh_token',
        refresh_token: this.config.refreshToken,
        client_id: this.clientId,
      });
    } catch (err) {
      if (err.code === 'invalid_grant') {
        this.config.refreshToken = null;
        this.config.profileName = null;
        this.persist();
        throw new Error('Spotify session expired (refresh tokens last 6 months). Log in again.');
      }
      throw err;
    }

    this.accessToken = json.access_token;
    this.expiresAt = Date.now() + (json.expires_in || 3600) * 1000;
    if (json.refresh_token) {
      this.config.refreshToken = json.refresh_token;
      this.persist();
    }
    return this.accessToken;
  }

  async api(path, opts = {}) {
    const cooldown = this.rateLimitedUntil - Date.now();
    if (cooldown > 0) {
      const err = new Error('Spotify 429: Too many requests');
      err.status = 429;
      err.code = 'rate_limited';
      err.retryAfterMs = cooldown;
      throw err;
    }
    const token = await this.ensureToken();
    const url = new URL(`https://api.spotify.com/v1${path}`);
    if (opts.query) {
      for (const [k, v] of Object.entries(opts.query)) url.searchParams.set(k, String(v));
    }
    const headers = { Authorization: `Bearer ${token}` };
    let body = opts.body;
    if (body !== undefined && typeof body !== 'string') {
      body = JSON.stringify(body);
      headers['Content-Type'] = 'application/json';
    }
    const res = await fetch(url, { method: opts.method || 'GET', headers, body });
    if (res.status === 204) return null;
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* ignore */
    }
    if (!res.ok) {
      if (res.status === 401) {
        this.accessToken = null;
      }
      const msg =
        (json && json.error && (json.error.message || json.error)) ||
        (json && json.error_description) ||
        text ||
        res.statusText;
      const err = new Error(`Spotify ${res.status}: ${typeof msg === 'string' ? msg : JSON.stringify(msg)}`);
      err.status = res.status;
      if (res.status === 429) {
        err.code = 'rate_limited';
        err.retryAfterMs = retryAfterMs(res);
        this.rateLimitedUntil = Math.max(this.rateLimitedUntil, Date.now() + err.retryAfterMs);
      }
      throw err;
    }
    return json;
  }

  waitForCallback() {
    return new Promise((resolve, reject) => {
      let done = false;
      let timer = null;
      const finish = (err) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        try {
          server.close();
        } catch {
          /* ignore */
        }
        this.server = null;
        if (err) reject(err);
        else resolve();
      };

      const server = http.createServer(async (req, res) => {
        let u;
        try {
          u = new URL(req.url, this.redirectUri);
        } catch {
          res.writeHead(400);
          res.end();
          return;
        }
        if (u.pathname !== '/callback') {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        const code = u.searchParams.get('code');
        const error = u.searchParams.get('error');
        const state = u.searchParams.get('state');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          '<html><body style="font-family:system-ui;background:#0b0d12;color:#eef;display:flex;align-items:center;justify-content:center;height:100vh">' +
            '<div><h2>Spotify login complete</h2><p>You can close this tab and return to CYD Control.</p></div></body></html>'
        );
        if (error) {
          finish(new Error(`Spotify login: ${error}`));
          return;
        }
        if (!code) {
          finish(new Error('Spotify login: no code returned'));
          return;
        }
        if (state !== this.pendingState) {
          finish(new Error('Spotify login state mismatch — try again'));
          return;
        }
        try {
          const json = await this.tokenRequest({
            grant_type: 'authorization_code',
            code,
            redirect_uri: this.redirectUri,
            client_id: this.clientId,
            code_verifier: this.pendingVerifier,
          });
          this.accessToken = json.access_token;
          this.expiresAt = Date.now() + (json.expires_in || 3600) * 1000;
          this.rateLimitedUntil = 0;
          this.config.refreshToken = json.refresh_token;
          this.config.tokenIssuedAt = Date.now();
          this.persist();
          this.log('Spotify login successful');
          finish(null);
        } catch (err) {
          finish(err);
        }
      });

      server.on('error', (err) => finish(err));
      timer = setTimeout(() => finish(new Error('Spotify login timed out')), 180000);
      server.listen(this.redirectPort, '127.0.0.1');
      this.server = server;
    });
  }

  login() {
    if (this.loginPromise) return this.loginPromise;
    if (!this.clientId) {
      return Promise.reject(new Error('Set your Spotify Client ID in Settings first'));
    }
    this.pendingVerifier = base64url(crypto.randomBytes(64));
    this.pendingState = base64url(crypto.randomBytes(16));
    const challenge = base64url(crypto.createHash('sha256').update(this.pendingVerifier).digest());

    const url = new URL('https://accounts.spotify.com/authorize');
    url.searchParams.set('client_id', this.clientId);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('redirect_uri', this.redirectUri);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('code_challenge', challenge);
    url.searchParams.set('state', this.pendingState);
    url.searchParams.set('scope', SCOPES.join(' '));

    this.loginPromise = (async () => {
      const callback = this.waitForCallback();
      await new Promise((r) => setTimeout(r, 200));
      this.openExternal(url.toString());
      await callback;
      await this.loadProfile();
    })().finally(() => {
      this.loginPromise = null;
    });
    return this.loginPromise;
  }

  async loadProfile() {
    try {
      const me = await this.api('/me');
      this.config.profileName = me.display_name || me.id;
      this.config.profileId = me.id;
      this.persist();
    } catch (err) {
      this.log(`could not load Spotify profile: ${err.message}`);
    }
  }

  async current() {
    const data = await this.api('/me/player');
    if (!data || !data.item) {
      this.lastPlaying = false;
      return null;
    }
    const item = data.item;
    const isEpisode = item.type === 'episode';
    const images = (item.album && item.album.images) || item.images || (item.show && item.show.images) || [];
    const artist = isEpisode
      ? (item.show && item.show.publisher) || ''
      : (item.artists || []).map((a) => a.name).join(', ');
    const album = isEpisode ? (item.show && item.show.name) || '' : (item.album && item.album.name) || '';
    this.lastPlaying = !!data.is_playing;
    this.lastVolume = data.device && typeof data.device.volume_percent === 'number' ? data.device.volume_percent : null;
    return {
      trackId: item.id,
      isEpisode,
      title: item.name || '',
      artist,
      album,
      playing: !!data.is_playing,
      posMs: data.progress_ms || 0,
      durMs: item.duration_ms || 0,
      imageUrl: pickImage(images),
      volume: this.lastVolume,
      deviceName: (data.device && data.device.name) || '',
      shuffle: !!data.shuffle_state,
      repeat: data.repeat_state || 'off',
    };
  }

  async control(action, value) {
    switch (action) {
      case 'play':
        await this.api('/me/player/play', { method: 'PUT' });
        this.lastPlaying = true;
        break;
      case 'pause':
        await this.api('/me/player/pause', { method: 'PUT' });
        this.lastPlaying = false;
        break;
      case 'toggle':
        return this.control(this.lastPlaying ? 'pause' : 'play');
      case 'next':
        await this.api('/me/player/next', { method: 'POST' });
        break;
      case 'prev':
        await this.api('/me/player/previous', { method: 'POST' });
        break;
      case 'volume': {
        const numeric = Number(value);
        if (!Number.isFinite(numeric)) throw new Error('Invalid volume');
        const v = Math.max(0, Math.min(100, Math.round(numeric)));
        await this.api('/me/player/volume', { method: 'PUT', query: { volume_percent: v } });
        this.lastVolume = v;
        break;
      }
      case 'volup':
      case 'voldown': {
        const base = typeof this.lastVolume === 'number' ? this.lastVolume : 50;
        return this.control('volume', base + (action === 'volup' ? 10 : -10));
      }
      default:
        throw new Error(`Unknown playback action: ${action}`);
    }
  }
}

module.exports = { Spotify, SCOPES };
