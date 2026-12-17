'use strict';

const { EventEmitter } = require('events');

const ART_W = 150;
const ART_H = 150;
// Keep USB serial packets row-aligned: five rows of RGB565 pixels per packet.
const CHUNK_BYTES = 1500;

class UsbDeviceManager extends EventEmitter {
  constructor({ send, log } = {}) {
    super();
    this.sendToRenderer = send || (() => {});
    this.log = log || (() => {});
    this.connected = false;
    this.lastNow = null;
    this.lastLyrics = null;
    this.artTransfer = null;
    this.portrait = false;
  }

  start() {}

  serializable() {
    return [{
      id: 'usb-cyd', name: 'CYD USB Display', ip: 'USB', port: 0,
      paired: true, connected: this.connected,
      status: this.connected ? 'connected' : 'disconnected',
      offline: !this.connected, lastError: null, hasToken: false,
    }];
  }

  emitDevices() { this.emit('devices', this.serializable()); }

  sendMessage(message) {
    if (!this.connected) return false;
    this.sendToRenderer(message);
    return true;
  }

  setConnected(value) {
    const changed = this.connected !== !!value;
    this.connected = !!value;
    if (!this.connected) this.artTransfer = null;
    this.emitDevices();
    if (!changed || !this.connected) return;
    this.log('USB display connected');
    this.sendOrientation();
    if (this.lastNow) this.sendNow();
    else this.sendMessage({ t: 'clear' });
    this.sendStoredLyrics();
  }

  /** Remember the orientation and tell the display when it is connected. */
  setPortrait(value) {
    this.portrait = !!value;
    return this.sendOrientation();
  }

  sendOrientation() {
    return this.sendMessage({ t: 'orientation', portrait: !!this.portrait });
  }

  disconnect() {
    this.setConnected(false);
    this.sendToRenderer({ t: '__disconnect' });
  }

  setNow(now) {
    this.lastNow = now;
    if (!now) this.lastLyrics = null;
    if (!this.connected) return;
    if (!now) {
      this.sendMessage({ t: 'clear' });
      return;
    }
    this.sendNow();
  }

  setLyrics(lyrics) {
    this.lastLyrics = lyrics
      ? { prev: lyrics.prev || '', cur: lyrics.cur || '', next: lyrics.next || '' }
      : null;
    this.sendStoredLyrics();
  }

  sendStoredLyrics() {
    if (!this.connected || !this.lastLyrics || !this.lastNow) return;
    this.sendMessage({ t: 'lyrics', ...this.lastLyrics });
  }

  sendNow() {
    const now = this.lastNow;
    if (!now || !this.connected) return;
    const art = now.art && now.art.buffer && now.art.buffer.length === ART_W * ART_H * 2
      ? now.art : null;
    const message = {
      t: 'now', title: now.title || '', artist: now.artist || '', album: now.album || '',
      playing: !!now.playing, pos_ms: Math.max(0, Math.round(now.posMs || 0)),
      dur_ms: Math.max(0, Math.round(now.durMs || 0)),
    };
    if (art) {
      const crc = typeof art.crc32 === 'string' ? parseInt(art.crc32, 16) >>> 0 : (art.crc32 >>> 0);
      message.art = { seq: art.seq, w: ART_W, h: ART_H, len: art.buffer.length, crc32: crc };
    }
    this.sendMessage(message);
  }

  sendArtFor(seq) {
    const art = this.lastNow && this.lastNow.art;
    if (!art || art.seq !== seq || !this.connected) return;
    this.artTransfer = { seq, art, offset: 0 };
    this.sendArtChunk();
  }

  sendArtChunk() {
    const transfer = this.artTransfer;
    if (!transfer || !this.connected || transfer.offset >= transfer.art.buffer.length) return;
    const { seq, art, offset } = transfer;
    const part = art.buffer.subarray(offset, Math.min(offset + CHUNK_BYTES, art.buffer.length));
    // Send raw RGB565 bytes across IPC; the renderer wraps them in protocol v2.
    const data = Uint8Array.from(part);
    this.sendMessage({ t: 'art_chunk', seq, offset, data });
  }

  handleMessage(msg) {
    if (!msg || typeof msg.t !== 'string') return;
    if (msg.t === 'hello') {
      this.setConnected(true);
      this.sendMessage({ t: 'connect' });
      this.sendOrientation();
    } else if (msg.t === 'need_art') {
      this.sendArtFor(Number(msg.seq));
    } else if (msg.t === 'art_chunk_ok') {
      const acked = Number(msg.offset);
      if (this.artTransfer && Number(msg.seq) === this.artTransfer.seq &&
          Number.isInteger(acked) && acked > this.artTransfer.offset &&
          acked <= this.artTransfer.art.buffer.length) {
        this.artTransfer.offset = acked;
        this.sendArtChunk();
      }
    } else if (msg.t === 'pong') {
      this.setConnected(true);
    } else if (msg.t === 'touch') {
      this.emit('touch', msg.zone, 'usb-cyd');
    } else if (msg.t === 'art_ok') {
      if (this.artTransfer && Number(msg.seq) === this.artTransfer.seq) this.artTransfer = null;
      this.log(`artwork accepted by display (seq ${msg.seq})`);
    } else if (msg.t === 'art_bad') {
      this.artTransfer = null;
      this.log(`display rejected artwork (${msg.reason || 'unknown'})`);
      this.sendNow();
    }
  }

  stop() { this.disconnect(); }
}

module.exports = { UsbDeviceManager };
