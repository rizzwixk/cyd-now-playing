'use strict';

const fs = require('fs');
const path = require('path');

const LRCLIB_API = 'https://lrclib.net/api';
const REQUEST_TIMEOUT_MS = 8000;
const MIN_REQUEST_INTERVAL_MS = 1100;
const DEFAULT_RATE_LIMIT_MS = 120000;
const lyricsCache = new Map();
let cacheFile = null;
let cacheLoaded = false;
let lastRequestAt = 0;
let rateLimitedUntil = 0;

function cacheable(result) {
  return result && ['synced', 'plain', 'instrumental'].includes(result.status) && Array.isArray(result.lines);
}

function loadLyricsCache() {
  if (cacheLoaded) return;
  cacheLoaded = true;
  if (!cacheFile) return;
  try {
    const stored = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (stored && typeof stored.rateLimitedUntil === 'number') {
      rateLimitedUntil = Math.max(rateLimitedUntil, stored.rateLimitedUntil);
    }
    if (stored && Array.isArray(stored.entries)) {
      for (const entry of stored.entries) {
        if (entry && typeof entry.key === 'string' && cacheable(entry.result)) {
          lyricsCache.set(entry.key, entry.result);
        }
      }
    }
  } catch {
    // Missing or malformed cache files are simply rebuilt.
  }
}

function saveLyricsCache() {
  if (!cacheFile) return;
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    const payload = {
      version: 1,
      rateLimitedUntil: rateLimitedUntil > Date.now() ? rateLimitedUntil : 0,
      entries: Array.from(lyricsCache.entries())
        .filter(([, result]) => cacheable(result))
        .map(([key, result]) => ({ key, result })),
    };
    const tempFile = `${cacheFile}.tmp`;
    fs.writeFileSync(tempFile, JSON.stringify(payload));
    try {
      fs.renameSync(tempFile, cacheFile);
    } catch {
      fs.writeFileSync(cacheFile, JSON.stringify(payload));
      try { fs.unlinkSync(tempFile); } catch { /* ignore */ }
    }
  } catch {
    // A read-only cache location must not prevent lyrics from working online.
  }
}

function setLyricsCacheFile(filePath) {
  cacheFile = filePath ? path.resolve(filePath) : null;
  cacheLoaded = false;
  lastRequestAt = 0;
  rateLimitedUntil = 0;
  lyricsCache.clear();
  loadLyricsCache();
}

function rateLimitError(retryAt) {
  const err = new Error('Lyrics requests are cooling down');
  err.code = 'rate_limited';
  err.retryAt = retryAt;
  return err;
}

function retryAfterMilliseconds(value, now) {
  if (value) {
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.max(1000, seconds * 1000);
    const date = Date.parse(value);
    if (Number.isFinite(date)) return Math.max(1000, date - now);
  }
  return DEFAULT_RATE_LIMIT_MS;
}

function toAsciiLyrics(value) {
  return String(value || '')
    .replace(/[\u2018\u2019\u201A\u201B\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u2033]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/[\u00A0\u2000-\u200B\u202F\u205F\u3000]/g, ' ')
    .replace(/[\u266A\u266B\u266C]/g, ' ')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseSyncedLyrics(lrc) {
  if (typeof lrc !== 'string' || !lrc.trim()) return [];
  const out = [];
  let offsetMs = 0;
  for (const rawLine of lrc.split(/\r?\n/)) {
    const offsetMatch = rawLine.match(/^\[offset:([+-]?\d+)\]\s*$/i);
    if (offsetMatch) {
      offsetMs = Number(offsetMatch[1]) || 0;
      continue;
    }
    const tag = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
    const stamps = [];
    let lastIndex = 0;
    let match;
    while ((match = tag.exec(rawLine)) !== null) {
      const minutes = Number(match[1]);
      const seconds = Number(match[2]);
      const frac = match[3] ? Math.round(Number(`0.${match[3]}`) * 1000) : 0;
      stamps.push(Math.max(0, (minutes * 60 + seconds) * 1000 + frac + offsetMs));
      lastIndex = tag.lastIndex;
    }
    if (!stamps.length) continue;
    const text = toAsciiLyrics(rawLine.slice(lastIndex));
    if (!text) continue;
    for (const timeMs of stamps) out.push({ timeMs, text });
  }
  out.sort((a, b) => a.timeMs - b.timeMs);
  const merged = [];
  for (const line of out) {
    const prev = merged[merged.length - 1];
    if (prev && prev.timeMs === line.timeMs) {
      if (!prev.text.includes(line.text)) prev.text = `${prev.text} / ${line.text}`;
    } else {
      merged.push({ ...line });
    }
  }
  return merged;
}

function plainLyricsToTimed(plain, durationMs) {
  if (typeof plain !== 'string') return [];
  const texts = plain
    .split(/\r?\n/)
    .map(toAsciiLyrics)
    .filter(Boolean);
  if (!texts.length) return [];
  const span = durationMs > 0 ? durationMs : texts.length * 5000;
  return texts.map((text, i) => ({
    timeMs: Math.floor((i * span) / texts.length),
    text,
  }));
}

function lyricsFromRecord(record, durationMs) {
  if (!record) return null;
  const synced = parseSyncedLyrics(record.syncedLyrics || '');
  if (synced.length) return { status: 'synced', lines: synced };
  const plain = plainLyricsToTimed(record.plainLyrics || '', durationMs);
  if (plain.length) return { status: 'plain', lines: plain };
  if (record.instrumental) return { status: 'instrumental', lines: [] };
  return null;
}

function trackKey(track) {
  return [
    track && track.trackId,
    track && track.title,
    track && track.artist,
    Math.round((track && track.durMs) || 0),
  ].join('|');
}

async function fetchLyrics(track, options = {}) {
  const durationMs = Math.max(0, Math.round((track && track.durMs) || 0));
  if (!track || track.isEpisode || !track.title || !track.artist) {
    return { status: 'unavailable', lines: [] };
  }
  loadLyricsCache();
  const key = trackKey(track);
  if (lyricsCache.has(key)) return lyricsCache.get(key);
  const now = Date.now();
  if (now < rateLimitedUntil) throw rateLimitError(rateLimitedUntil);

  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('Lyrics fetch is unavailable');
  const api = options.apiBase || LRCLIB_API;
  const headers = {
    Accept: 'application/json',
    'User-Agent': 'CYD-Control/0.1.0 (local desktop now-playing display)',
  };

  async function getJson(url) {
    const now = Date.now();
    if (now < rateLimitedUntil) throw rateLimitError(rateLimitedUntil);
    const gap = lastRequestAt + MIN_REQUEST_INTERVAL_MS - now;
    if (gap > 0) await new Promise((resolve) => setTimeout(resolve, gap));
    if (Date.now() < rateLimitedUntil) throw rateLimitError(rateLimitedUntil);
    lastRequestAt = Date.now();
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS) : null;
    try {
      const res = await fetchImpl(url, { headers, signal: controller && controller.signal });
      if (res.status === 404) return null;
      if (res.status === 429) {
        const retryAt = Date.now() + retryAfterMilliseconds(
          res.headers && typeof res.headers.get === 'function' ? res.headers.get('retry-after') : null,
          Date.now()
        );
        rateLimitedUntil = Math.max(rateLimitedUntil, retryAt);
        saveLyricsCache();
        throw rateLimitError(rateLimitedUntil);
      }
      if (!res.ok) throw new Error(`lyrics service HTTP ${res.status}`);
      return await res.json();
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  const exactParams = new URLSearchParams({
    track_name: track.title,
    artist_name: track.artist,
  });
  if (track.album) exactParams.set('album_name', track.album);
  if (durationMs > 0) exactParams.set('duration', String(Math.round(durationMs / 1000)));

  let exact = null;
  try {
    exact = await getJson(`${api}/get?${exactParams.toString()}`);
  } catch (err) {
    if (err.code === 'rate_limited' || options.throwOnNetworkError) throw err;
    exact = null;
  }
  let result = lyricsFromRecord(exact, durationMs);

  // The exact endpoint occasionally misses releases or only has plain text.
  // Search results can still contain a timestamped version for the same song.
  if (!result || result.status !== 'synced') {
    try {
      const searchParams = new URLSearchParams({
        track_name: track.title,
        artist_name: track.artist,
      });
      const found = await getJson(`${api}/search?${searchParams.toString()}`);
      if (Array.isArray(found) && found.length) {
        const target = durationMs / 1000;
        const ranked = found
          .filter((item) => item && (item.syncedLyrics || item.plainLyrics || item.instrumental))
          .map((item) => {
            const hasSynced = !!(item.syncedLyrics && item.syncedLyrics.trim());
            const diff = target > 0 && item.duration ? Math.abs(item.duration - target) : 30;
            return { item, score: (hasSynced ? 0 : 1000) + diff };
          })
          .sort((a, b) => a.score - b.score);
        for (const candidate of ranked.slice(0, 5)) {
          const converted = lyricsFromRecord(candidate.item, durationMs);
          if (converted && (converted.status === 'synced' || !result)) {
            result = converted;
            break;
          }
        }
      }
    } catch (err) {
      if (!result) throw err;
    }
  }

  if (!result) result = { status: 'unavailable', lines: [] };
  if (lyricsCache.size >= 80) lyricsCache.delete(lyricsCache.keys().next().value);
  lyricsCache.set(key, result);
  if (cacheable(result)) saveLyricsCache();
  return result;
}

module.exports = {
  LRCLIB_API,
  toAsciiLyrics,
  parseSyncedLyrics,
  plainLyricsToTimed,
  lyricsFromRecord,
  fetchLyrics,
  setLyricsCacheFile,
};
