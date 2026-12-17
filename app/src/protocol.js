'use strict';

// CYD USB serial protocol v2: COBS-framed binary packets terminated by 0x00.
// This module is intentionally dependency-free so the same implementation runs
// in Node (tests/main process) and in the Electron renderer via CydProtocol.
(function initProtocol(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CydProtocol = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildProtocol() {
  const MAGIC0 = 0x43; // 'C'
  const MAGIC1 = 0x59; // 'Y'
  const VERSION = 2;
  const HEADER_SIZE = 14;
  const CRC_SIZE = 4;
  const MAX_PAYLOAD = 1500;
  const MAX_RAW_PACKET = HEADER_SIZE + MAX_PAYLOAD + CRC_SIZE; // 1518
  const MAX_ENCODED_FRAME = MAX_RAW_PACKET + Math.ceil(MAX_RAW_PACKET / 254); // 1524
  const MAX_FRAME_SIZE = MAX_ENCODED_FRAME + 1; // includes trailing 0x00

  const ART_W = 150;
  const ART_H = 150;
  const ART_ROW_BYTES = ART_W * 2; // 300
  const ART_EXPECTED_BYTES = ART_W * ART_H * 2; // 45000
  const ART_MAX_CHUNK_BYTES = 1500;
  const TITLE_MAX_BYTES = 159;
  const ARTIST_MAX_BYTES = 127;
  const ALBUM_MAX_BYTES = 127;
  const LYRIC_MAX_BYTES = 191;

  const MessageType = Object.freeze({
    HELLO: 1,
    CONNECT: 2,
    PING: 3,
    PONG: 4,
    NOW: 5,
    CLEAR: 6,
    BRIGHTNESS: 7,
    TOUCH: 8,
    NEED_ART: 9,
    ART_CHUNK: 10,
    CHUNK_ACK: 11,
    ART_OK: 12,
    ART_BAD: 13,
    LYRICS: 14,
    ORIENTATION: 15,
  });

  const TYPE_NAMES = Object.freeze({
    [MessageType.HELLO]: 'HELLO',
    [MessageType.CONNECT]: 'CONNECT',
    [MessageType.PING]: 'PING',
    [MessageType.PONG]: 'PONG',
    [MessageType.NOW]: 'NOW',
    [MessageType.CLEAR]: 'CLEAR',
    [MessageType.BRIGHTNESS]: 'BRIGHTNESS',
    [MessageType.TOUCH]: 'TOUCH',
    [MessageType.NEED_ART]: 'NEED_ART',
    [MessageType.ART_CHUNK]: 'ART_CHUNK',
    [MessageType.CHUNK_ACK]: 'CHUNK_ACK',
    [MessageType.ART_OK]: 'ART_OK',
    [MessageType.ART_BAD]: 'ART_BAD',
    [MessageType.LYRICS]: 'LYRICS',
    [MessageType.ORIENTATION]: 'ORIENTATION',
  });

  const EMPTY = new Uint8Array(0);
  const textEncoder = new TextEncoder();
  const textDecoder = new TextDecoder('utf-8', { fatal: true });

  class ProtocolError extends Error {
    constructor(message, code) {
      super(message);
      this.name = 'ProtocolError';
      this.code = code || 'protocol';
    }
  }

  function normalizeBytes(value) {
    if (value == null) return EMPTY;
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    if (Array.isArray(value)) return Uint8Array.from(value);
    if (typeof value === 'object' && value.type === 'Buffer' && Array.isArray(value.data)) {
      return Uint8Array.from(value.data);
    }
    throw new ProtocolError('expected a byte array', 'type');
  }

  let crcTable = null;
  function crc32(bytes) {
    const data = normalizeBytes(bytes);
    if (!crcTable) {
      crcTable = new Uint32Array(256);
      for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) {
          c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        }
        crcTable[n] = c >>> 0;
      }
    }
    let crc = 0xffffffff;
    for (let i = 0; i < data.length; i++) {
      crc = crcTable[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function cobsEncode(bytes) {
    const src = normalizeBytes(bytes);
    if (src.length === 0) return new Uint8Array([1]);
    const dst = new Uint8Array(src.length + Math.ceil(src.length / 254));
    let read = 0;
    let write = 1;
    let codePos = 0;
    let code = 1;
    while (read < src.length) {
      if (src[read] === 0) {
        dst[codePos] = code;
        codePos = write++;
        code = 1;
        read++;
      } else {
        dst[write++] = src[read++];
        code++;
        if (code === 0xff && read < src.length) {
          dst[codePos] = code;
          codePos = write++;
          code = 1;
        }
      }
    }
    dst[codePos] = code;
    return dst.subarray(0, write);
  }

  function cobsDecode(encoded) {
    const src = normalizeBytes(encoded);
    if (src.length === 0) throw new ProtocolError('empty COBS frame', 'cobs');
    const out = new Uint8Array(src.length);
    let read = 0;
    let write = 0;
    while (read < src.length) {
      const code = src[read++];
      if (code === 0) throw new ProtocolError('zero byte inside COBS frame', 'cobs');
      const copy = code - 1;
      if (copy > src.length - read) throw new ProtocolError('truncated COBS block', 'cobs');
      for (let i = 0; i < copy; i++) out[write++] = src[read++];
      if (code < 0xff && read < src.length) out[write++] = 0;
    }
    return out.subarray(0, write);
  }

  function writeU16(buf, offset, value) {
    buf[offset] = value & 0xff;
    buf[offset + 1] = (value >>> 8) & 0xff;
  }

  function writeU32(buf, offset, value) {
    buf[offset] = value & 0xff;
    buf[offset + 1] = (value >>> 8) & 0xff;
    buf[offset + 2] = (value >>> 16) & 0xff;
    buf[offset + 3] = (value >>> 24) & 0xff;
  }

  function readU16(buf, offset) {
    return buf[offset] | (buf[offset + 1] << 8);
  }

  function readU32(buf, offset) {
    return (buf[offset] | (buf[offset + 1] << 8) |
      (buf[offset + 2] << 16) | (buf[offset + 3] << 24)) >>> 0;
  }

  function toUint32(value, field) {
    const n = Number(value == null ? 0 : value);
    if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) {
      throw new ProtocolError(`${field} must be a uint32`, 'range');
    }
    return n >>> 0;
  }

  function normalizeCrc32(value) {
    if (typeof value === 'string') {
      const s = value.trim();
      if (!/^[0-9a-fA-F]{1,8}$/.test(s)) {
        throw new ProtocolError('CRC32 must be a uint32 or 8-digit hex string', 'range');
      }
      return parseInt(s, 16) >>> 0;
    }
    return toUint32(value == null ? 0 : value, 'crc32');
  }

  function truncateUtf8(bytes, maxBytes) {
    if (bytes.length <= maxBytes) return bytes;
    let end = maxBytes;
    while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
    return bytes.subarray(0, end);
  }

  class ByteWriter {
    constructor() {
      this.buf = [];
      this.length = 0;
    }
    u8(v) {
      this.buf.push(v & 0xff);
      this.length += 1;
    }
    u16(v) {
      this.buf.push(v & 0xff, (v >>> 8) & 0xff);
      this.length += 2;
    }
    u32(v) {
      this.buf.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
      this.length += 4;
    }
    bytes(arr) {
      for (let i = 0; i < arr.length; i++) this.buf.push(arr[i]);
      this.length += arr.length;
    }
    string(value, maxBytes) {
      const raw = textEncoder.encode(value == null ? '' : String(value));
      const bytes = truncateUtf8(raw, maxBytes);
      this.u16(bytes.length);
      this.bytes(bytes);
    }
    toUint8Array() {
      return Uint8Array.from(this.buf);
    }
  }

  function makeReader(payload) {
    return { bytes: normalizeBytes(payload), pos: 0 };
  }

  function need(reader, count) {
    if (reader.pos + count > reader.bytes.length) {
      throw new ProtocolError('truncated payload', 'truncated');
    }
  }

  function readerU8(reader) {
    need(reader, 1);
    return reader.bytes[reader.pos++];
  }

  function readerU16(reader) {
    need(reader, 2);
    const v = readU16(reader.bytes, reader.pos);
    reader.pos += 2;
    return v;
  }

  function readerU32(reader) {
    need(reader, 4);
    const v = readU32(reader.bytes, reader.pos);
    reader.pos += 4;
    return v;
  }

  function readerString(reader) {
    const len = readerU16(reader);
    need(reader, len);
    const slice = reader.bytes.subarray(reader.pos, reader.pos + len);
    reader.pos += len;
    try {
      return textDecoder.decode(slice);
    } catch {
      throw new ProtocolError('invalid UTF-8 string', 'utf8');
    }
  }

  function expectEnd(reader) {
    if (reader.pos !== reader.bytes.length) {
      throw new ProtocolError('unexpected trailing payload bytes', 'payload');
    }
  }

  function expectNoPayload(payload) {
    if (payload.length !== 0) {
      throw new ProtocolError('message must not carry a payload', 'payload');
    }
  }

  function encodePacket({ type, seq = 0, offset = 0, payload = EMPTY } = {}) {
    if (!Number.isInteger(type) || !TYPE_NAMES[type]) {
      throw new ProtocolError(`unknown message type ${type}`, 'type');
    }
    const payloadBytes = normalizeBytes(payload);
    if (payloadBytes.length > MAX_PAYLOAD) {
      throw new ProtocolError(`payload ${payloadBytes.length} exceeds ${MAX_PAYLOAD} bytes`, 'length');
    }
    const seqValue = toUint32(seq, 'seq');
    const offsetValue = toUint32(offset, 'offset');
    const raw = new Uint8Array(HEADER_SIZE + payloadBytes.length + CRC_SIZE);
    raw[0] = MAGIC0;
    raw[1] = MAGIC1;
    raw[2] = VERSION;
    raw[3] = type;
    writeU32(raw, 4, seqValue);
    writeU32(raw, 8, offsetValue);
    writeU16(raw, 12, payloadBytes.length);
    raw.set(payloadBytes, HEADER_SIZE);
    const crc = crc32(raw.subarray(0, HEADER_SIZE + payloadBytes.length));
    writeU32(raw, HEADER_SIZE + payloadBytes.length, crc);
    const encoded = cobsEncode(raw);
    const frame = new Uint8Array(encoded.length + 1);
    frame.set(encoded, 0);
    frame[encoded.length] = 0;
    return frame;
  }

  function decodePacket(encoded) {
    const frame = normalizeBytes(encoded);
    if (frame.length === 0) throw new ProtocolError('empty frame', 'cobs');
    if (frame.length > MAX_ENCODED_FRAME) {
      throw new ProtocolError(`encoded frame ${frame.length} exceeds ${MAX_ENCODED_FRAME} bytes`, 'overflow');
    }
    const raw = cobsDecode(frame);
    if (raw.length < HEADER_SIZE + CRC_SIZE) {
      throw new ProtocolError('packet shorter than header plus CRC', 'length');
    }
    if (raw.length > MAX_RAW_PACKET) {
      throw new ProtocolError('packet exceeds maximum size', 'length');
    }
    if (raw[0] !== MAGIC0 || raw[1] !== MAGIC1) {
      throw new ProtocolError('bad magic', 'magic');
    }
    if (raw[2] !== VERSION) {
      throw new ProtocolError(`unsupported protocol version ${raw[2]}`, 'version');
    }
    const type = raw[3];
    if (!TYPE_NAMES[type]) {
      throw new ProtocolError(`unknown message type ${type}`, 'type');
    }
    const seq = readU32(raw, 4);
    const offset = readU32(raw, 8);
    const payloadLen = readU16(raw, 12);
    if (payloadLen > MAX_PAYLOAD) {
      throw new ProtocolError(`payload length ${payloadLen} exceeds ${MAX_PAYLOAD}`, 'length');
    }
    const expectedLen = HEADER_SIZE + payloadLen + CRC_SIZE;
    if (raw.length !== expectedLen) {
      throw new ProtocolError(`packet length ${raw.length} does not match header length ${expectedLen}`, 'length');
    }
    const crcOffset = HEADER_SIZE + payloadLen;
    const packetCrc = readU32(raw, crcOffset);
    const calcCrc = crc32(raw.subarray(0, crcOffset));
    if (packetCrc !== calcCrc) {
      throw new ProtocolError(
        `CRC32 mismatch (packet 0x${packetCrc.toString(16).padStart(8, '0')}, ` +
        `computed 0x${calcCrc.toString(16).padStart(8, '0')})`,
        'crc'
      );
    }
    return {
      type,
      typeName: TYPE_NAMES[type],
      seq,
      offset,
      payload: raw.subarray(HEADER_SIZE, crcOffset),
    };
  }

  function encodeMessage(message) {
    if (!message || typeof message.t !== 'string') {
      throw new ProtocolError('message.t must be a string', 'type');
    }
    const t = message.t;
    switch (t) {
      case 'hello': {
        const w = new ByteWriter();
        w.u16(Number(message.version == null ? message.fwVersion || 0 : message.version));
        w.u16(Number(message.width == null ? ART_W : message.width));
        w.u16(Number(message.height == null ? ART_H : message.height));
        return encodePacket({ type: MessageType.HELLO, seq: 0, offset: 0, payload: w.toUint8Array() });
      }
      case 'connect':
        return encodePacket({ type: MessageType.CONNECT, seq: 0, offset: 0 });
      case 'ping':
        return encodePacket({ type: MessageType.PING, seq: 0, offset: 0 });
      case 'pong':
        return encodePacket({ type: MessageType.PONG, seq: 0, offset: 0 });
      case 'clear':
        return encodePacket({ type: MessageType.CLEAR, seq: 0, offset: 0 });
      case 'brightness': {
        const v = Math.max(0, Math.min(255, Math.round(Number(message.v == null ? 255 : message.v))));
        if (!Number.isFinite(v)) throw new ProtocolError('brightness must be numeric', 'range');
        return encodePacket({ type: MessageType.BRIGHTNESS, seq: 0, offset: 0, payload: new Uint8Array([v]) });
      }
      case 'orientation':
        return encodePacket({
          type: MessageType.ORIENTATION,
          seq: 0,
          offset: 0,
          payload: new Uint8Array([message.portrait ? 1 : 0]),
        });
      case 'touch': {
        const w = new ByteWriter();
        w.string(message.zone || '', 63);
        return encodePacket({ type: MessageType.TOUCH, seq: 0, offset: 0, payload: w.toUint8Array() });
      }
      case 'need_art':
        return encodePacket({
          type: MessageType.NEED_ART,
          seq: toUint32(message.seq, 'seq'),
          offset: 0,
        });
      case 'art_chunk': {
        const seq = toUint32(message.seq, 'seq');
        const offset = toUint32(message.offset, 'offset');
        const data = normalizeBytes(message.data);
        if (data.length === 0 || data.length > ART_MAX_CHUNK_BYTES) {
          throw new ProtocolError(`artwork chunk length ${data.length} must be 1..${ART_MAX_CHUNK_BYTES}`, 'length');
        }
        if (data.length % ART_ROW_BYTES !== 0) {
          throw new ProtocolError(`artwork chunk length ${data.length} is not row aligned`, 'alignment');
        }
        if (offset % ART_ROW_BYTES !== 0) {
          throw new ProtocolError(`artwork chunk offset ${offset} is not row aligned`, 'alignment');
        }
        if (offset + data.length > ART_EXPECTED_BYTES) {
          throw new ProtocolError('artwork chunk exceeds image bounds', 'range');
        }
        return encodePacket({ type: MessageType.ART_CHUNK, seq, offset, payload: data });
      }
      case 'art_chunk_ok':
      case 'chunk_ack':
        return encodePacket({
          type: MessageType.CHUNK_ACK,
          seq: toUint32(message.seq, 'seq'),
          offset: toUint32(message.offset, 'offset'),
        });
      case 'art_ok':
        return encodePacket({
          type: MessageType.ART_OK,
          seq: toUint32(message.seq, 'seq'),
          offset: toUint32(message.offset == null ? ART_EXPECTED_BYTES : message.offset, 'offset'),
        });
      case 'art_bad': {
        const w = new ByteWriter();
        w.string(message.reason || 'unknown', 255);
        return encodePacket({
          type: MessageType.ART_BAD,
          seq: toUint32(message.seq, 'seq'),
          offset: 0,
          payload: w.toUint8Array(),
        });
      }
      case 'now': {
        const art = message.art || null;
        const w = new ByteWriter();
        const flags = (message.playing ? 1 : 0) | (art ? 2 : 0);
        w.u8(flags);
        w.u32(toUint32(message.pos_ms == null ? 0 : Math.round(message.pos_ms), 'pos_ms'));
        w.u32(toUint32(message.dur_ms == null ? 0 : Math.round(message.dur_ms), 'dur_ms'));
        if (art) {
          w.u32(toUint32(art.len == null ? ART_EXPECTED_BYTES : art.len, 'art.len'));
          w.u16(Number(art.w == null ? ART_W : art.w));
          w.u16(Number(art.h == null ? ART_H : art.h));
          w.u32(normalizeCrc32(art.crc32));
        } else {
          w.u32(0);
          w.u16(0);
          w.u16(0);
          w.u32(0);
        }
        w.string(message.title || '', TITLE_MAX_BYTES);
        w.string(message.artist || '', ARTIST_MAX_BYTES);
        w.string(message.album || '', ALBUM_MAX_BYTES);
        return encodePacket({
          type: MessageType.NOW,
          seq: art ? toUint32(art.seq, 'art.seq') : 0,
          offset: 0,
          payload: w.toUint8Array(),
        });
      }
      case 'lyrics': {
        const w = new ByteWriter();
        w.string(message.prev || '', LYRIC_MAX_BYTES);
        w.string(message.cur || '', LYRIC_MAX_BYTES);
        w.string(message.next || '', LYRIC_MAX_BYTES);
        return encodePacket({
          type: MessageType.LYRICS,
          seq: 0,
          offset: 0,
          payload: w.toUint8Array(),
        });
      }
      default:
        throw new ProtocolError(`unknown message type "${t}"`, 'type');
    }
  }

  function decodeMessage(packet) {
    if (!packet || !TYPE_NAMES[packet.type]) {
      throw new ProtocolError('invalid packet object', 'type');
    }
    const { type, seq, offset } = packet;
    const payload = normalizeBytes(packet.payload);
    switch (type) {
      case MessageType.HELLO: {
        if (payload.length !== 6) throw new ProtocolError('HELLO payload must be 6 bytes', 'payload');
        const r = makeReader(payload);
        const version = readerU16(r);
        const width = readerU16(r);
        const height = readerU16(r);
        expectEnd(r);
        return { t: 'hello', version, width, height };
      }
      case MessageType.CONNECT:
        expectNoPayload(payload);
        return { t: 'connect' };
      case MessageType.PING:
        expectNoPayload(payload);
        return { t: 'ping' };
      case MessageType.PONG:
        expectNoPayload(payload);
        return { t: 'pong' };
      case MessageType.CLEAR:
        expectNoPayload(payload);
        return { t: 'clear' };
      case MessageType.BRIGHTNESS:
        if (payload.length !== 1) throw new ProtocolError('BRIGHTNESS payload must be 1 byte', 'payload');
        return { t: 'brightness', v: payload[0] };
      case MessageType.ORIENTATION:
        if (payload.length !== 1) throw new ProtocolError('ORIENTATION payload must be 1 byte', 'payload');
        if (payload[0] > 1) throw new ProtocolError('ORIENTATION value must be 0 or 1', 'range');
        return { t: 'orientation', portrait: payload[0] === 1 };
      case MessageType.TOUCH: {
        const r = makeReader(payload);
        const zone = readerString(r);
        expectEnd(r);
        return { t: 'touch', ev: 'tap', zone };
      }
      case MessageType.NEED_ART:
        expectNoPayload(payload);
        return { t: 'need_art', seq };
      case MessageType.ART_CHUNK: {
        if (payload.length === 0 || payload.length > ART_MAX_CHUNK_BYTES) {
          throw new ProtocolError(`artwork chunk length ${payload.length} is invalid`, 'length');
        }
        if (payload.length % ART_ROW_BYTES !== 0) {
          throw new ProtocolError(`artwork chunk length ${payload.length} is not row aligned`, 'alignment');
        }
        if (offset % ART_ROW_BYTES !== 0) {
          throw new ProtocolError(`artwork chunk offset ${offset} is not row aligned`, 'alignment');
        }
        if (offset + payload.length > ART_EXPECTED_BYTES) {
          throw new ProtocolError('artwork chunk exceeds image bounds', 'range');
        }
        return { t: 'art_chunk', seq, offset, data: payload };
      }
      case MessageType.CHUNK_ACK:
        expectNoPayload(payload);
        return { t: 'art_chunk_ok', seq, offset };
      case MessageType.ART_OK:
        expectNoPayload(payload);
        return { t: 'art_ok', seq, offset };
      case MessageType.ART_BAD: {
        const r = makeReader(payload);
        const reason = readerString(r);
        expectEnd(r);
        return { t: 'art_bad', seq, reason };
      }
      case MessageType.NOW: {
        if (payload.length < 21) throw new ProtocolError('NOW payload too short', 'payload');
        const r = makeReader(payload);
        const flags = readerU8(r);
        const pos_ms = readerU32(r);
        const dur_ms = readerU32(r);
        const artLen = readerU32(r);
        const artW = readerU16(r);
        const artH = readerU16(r);
        const artCrc = readerU32(r);
        const title = readerString(r);
        const artist = readerString(r);
        const album = readerString(r);
        expectEnd(r);
        const playing = (flags & 1) !== 0;
        const hasArt = (flags & 2) !== 0;
        const art = hasArt
          ? { seq, w: artW, h: artH, len: artLen, crc32: artCrc }
          : null;
        return { t: 'now', title, artist, album, playing, pos_ms, dur_ms, art };
      }
      case MessageType.LYRICS: {
        const r = makeReader(payload);
        const prev = readerString(r);
        const cur = readerString(r);
        const next = readerString(r);
        expectEnd(r);
        return { t: 'lyrics', prev, cur, next };
      }
      default:
        throw new ProtocolError(`unsupported message type ${type}`, 'type');
    }
  }

  class FrameDecoder {
    constructor({ onMessage, onError, maxEncoded = MAX_ENCODED_FRAME } = {}) {
      this.onMessage = onMessage || null;
      this.onError = onError || null;
      this.maxEncoded = maxEncoded;
      this.buffer = new Uint8Array(maxEncoded);
      this.length = 0;
      this.overflow = false;
    }

    reset() {
      this.length = 0;
      this.overflow = false;
    }

    feed(chunk) {
      const bytes = normalizeBytes(chunk);
      const messages = [];
      const errors = [];
      const report = (err) => {
        const error = err instanceof ProtocolError ? err : new ProtocolError(String(err && err.message || err), 'decode');
        errors.push(error);
        if (this.onError) this.onError(error);
      };

      for (let i = 0; i < bytes.length; i++) {
        const b = bytes[i];
        if (b === 0) {
          if (this.overflow) {
            this.overflow = false;
            this.length = 0;
            continue;
          }
          if (this.length === 0) continue;
          const frame = this.buffer.subarray(0, this.length);
          this.length = 0;
          try {
            const message = decodeMessage(decodePacket(frame));
            messages.push(message);
            if (this.onMessage) this.onMessage(message);
          } catch (err) {
            report(err);
          }
          continue;
        }
        if (this.overflow) continue;
        if (this.length >= this.maxEncoded) {
          this.length = 0;
          this.overflow = true;
          report(new ProtocolError(`frame exceeds ${this.maxEncoded} encoded bytes`, 'overflow'));
          continue;
        }
        this.buffer[this.length++] = b;
      }
      return { messages, errors };
    }
  }

  return {
    MAGIC0,
    MAGIC1,
    VERSION,
    HEADER_SIZE,
    CRC_SIZE,
    MAX_PAYLOAD,
    MAX_RAW_PACKET,
    MAX_ENCODED_FRAME,
    MAX_FRAME_SIZE,
    ART_W,
    ART_H,
    ART_ROW_BYTES,
    ART_EXPECTED_BYTES,
    ART_MAX_CHUNK_BYTES,
    TITLE_MAX_BYTES,
    ARTIST_MAX_BYTES,
    ALBUM_MAX_BYTES,
    LYRIC_MAX_BYTES,
    MessageType,
    TYPE_NAMES,
    ProtocolError,
    crc32,
    cobsEncode,
    cobsDecode,
    encodePacket,
    decodePacket,
    encodeMessage,
    decodeMessage,
    FrameDecoder,
  };
});
