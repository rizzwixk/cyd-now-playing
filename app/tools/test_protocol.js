'use strict';

// Unit tests for the USB serial protocol v2 encoding/decoding (no Electron needed).
const assert = require('assert');
const P = require('../src/protocol');

const bytesEqual = (a, b) => Buffer.from(a).equals(Buffer.from(b));

function roundTrip(message) {
  const frame = P.encodeMessage(message);
  assert.strictEqual(frame[frame.length - 1], 0, 'frame must end with 0x00 delimiter');
  for (let i = 0; i < frame.length - 1; i++) {
    assert.notStrictEqual(frame[i], 0, 'COBS frame must not contain 0x00 before delimiter');
  }
  const decoder = new P.FrameDecoder();
  const { messages, errors } = decoder.feed(frame);
  assert.strictEqual(errors.length, 0, `unexpected frame error: ${errors[0] && errors[0].message}`);
  assert.strictEqual(messages.length, 1, 'expected exactly one decoded message');
  return messages[0];
}

function rawFromFrame(frame) {
  return P.cobsDecode(frame.subarray(0, frame.length - 1));
}

function frameFromRaw(raw) {
  const encoded = P.cobsEncode(raw);
  const out = new Uint8Array(encoded.length + 1);
  out.set(encoded, 0);
  out[encoded.length] = 0;
  return out;
}

function writeCrc(raw) {
  const crcOffset = raw.length - 4;
  const crc = P.crc32(raw.subarray(0, crcOffset));
  raw[crcOffset] = crc & 0xff;
  raw[crcOffset + 1] = (crc >>> 8) & 0xff;
  raw[crcOffset + 2] = (crc >>> 16) & 0xff;
  raw[crcOffset + 3] = (crc >>> 24) & 0xff;
  return raw;
}

function expectError(fn, code, label) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `${label}: expected an error`);
  assert.strictEqual(caught.code, code, `${label}: expected code ${code}, got ${caught.code} (${caught.message})`);
}

function testCrcKnownVector() {
  assert.strictEqual(P.crc32(Buffer.from('123456789')), 0xcbf43926);
}

function testCobsRoundTrip() {
  const lengths = [0, 1, 2, 253, 254, 255, 256, 1500, P.MAX_RAW_PACKET];
  for (const len of lengths) {
    const patterns = [
      new Uint8Array(len), // all zeros
      new Uint8Array(len).fill(0xff), // worst-case non-zero blocks
      Uint8Array.from({ length: len }, (_, i) => (i * 73 + 19) & 0xff),
    ];
    for (const data of patterns) {
      const encoded = P.cobsEncode(data);
      for (let i = 0; i < encoded.length; i++) {
        assert.notStrictEqual(encoded[i], 0, 'COBS output must not contain zero bytes');
      }
      const decoded = P.cobsDecode(encoded);
      assert.ok(bytesEqual(decoded, data), `COBS round trip failed for length ${len}`);
    }
  }
  const maxRaw = P.MAX_RAW_PACKET;
  assert.strictEqual(P.cobsEncode(new Uint8Array(maxRaw).fill(0xff)).length, P.MAX_ENCODED_FRAME);
  assert.strictEqual(P.MAX_ENCODED_FRAME, 1524);
  assert.strictEqual(P.MAX_FRAME_SIZE, 1525);
  expectError(() => P.cobsDecode(new Uint8Array([5, 1])), 'cobs', 'truncated COBS block');
}

function testHeaderLayout() {
  const frame = P.encodePacket({
    type: P.MessageType.NOW,
    seq: 0x11223344,
    offset: 0x55667788,
    payload: new Uint8Array([0xaa, 0xbb]),
  });
  const raw = rawFromFrame(frame);
  assert.strictEqual(raw.length, P.HEADER_SIZE + 2 + P.CRC_SIZE);
  assert.strictEqual(raw[0], 0x43);
  assert.strictEqual(raw[1], 0x59);
  assert.strictEqual(raw[2], P.VERSION);
  assert.strictEqual(raw[3], P.MessageType.NOW);
  assert.deepStrictEqual(Array.from(raw.subarray(4, 8)), [0x44, 0x33, 0x22, 0x11]);
  assert.deepStrictEqual(Array.from(raw.subarray(8, 12)), [0x88, 0x77, 0x66, 0x55]);
  assert.deepStrictEqual(Array.from(raw.subarray(12, 14)), [0x02, 0x00]);
  assert.deepStrictEqual(Array.from(raw.subarray(14, 16)), [0xaa, 0xbb]);
  const expectedCrc = P.crc32(raw.subarray(0, 16));
  const crc = raw[16] | (raw[17] << 8) | (raw[18] << 16) | (raw[19] << 24);
  assert.strictEqual(crc >>> 0, expectedCrc);
  const packet = P.decodePacket(frame.subarray(0, frame.length - 1));
  assert.strictEqual(packet.type, P.MessageType.NOW);
  assert.strictEqual(packet.seq, 0x11223344);
  assert.strictEqual(packet.offset, 0x55667788);
  assert.ok(bytesEqual(packet.payload, new Uint8Array([0xaa, 0xbb])));
}

function testControlMessages() {
  assert.deepStrictEqual(roundTrip({ t: 'connect' }), { t: 'connect' });
  assert.deepStrictEqual(roundTrip({ t: 'ping' }), { t: 'ping' });
  assert.deepStrictEqual(roundTrip({ t: 'pong' }), { t: 'pong' });
  assert.deepStrictEqual(roundTrip({ t: 'clear' }), { t: 'clear' });
  assert.deepStrictEqual(roundTrip({ t: 'brightness', v: 128 }), { t: 'brightness', v: 128 });
  assert.deepStrictEqual(roundTrip({ t: 'orientation', portrait: true }), { t: 'orientation', portrait: true });
  assert.deepStrictEqual(roundTrip({ t: 'orientation', portrait: false }), { t: 'orientation', portrait: false });
  assert.deepStrictEqual(
    roundTrip({ t: 'hello', version: 2, width: 150, height: 150 }),
    { t: 'hello', version: 2, width: 150, height: 150 }
  );
  assert.deepStrictEqual(roundTrip({ t: 'touch', zone: 'playpause' }), {
    t: 'touch', ev: 'tap', zone: 'playpause',
  });
  assert.deepStrictEqual(roundTrip({ t: 'need_art', seq: 123456 }), { t: 'need_art', seq: 123456 });
  assert.deepStrictEqual(
    roundTrip({ t: 'art_chunk_ok', seq: 7, offset: 3000 }),
    { t: 'art_chunk_ok', seq: 7, offset: 3000 }
  );
  assert.deepStrictEqual(
    roundTrip({ t: 'art_ok', seq: 7, offset: 45000 }),
    { t: 'art_ok', seq: 7, offset: 45000 }
  );
  assert.deepStrictEqual(
    roundTrip({ t: 'art_bad', seq: 7, reason: 'crc' }),
    { t: 'art_bad', seq: 7, reason: 'crc' }
  );
  assert.deepStrictEqual(
    roundTrip({ t: 'lyrics', prev: 'Yesterday', cur: "Here's today", next: 'Tomorrow' }),
    { t: 'lyrics', prev: 'Yesterday', cur: "Here's today", next: 'Tomorrow' }
  );
  const longLyrics = roundTrip({ t: 'lyrics', prev: 'a'.repeat(300), cur: 'b'.repeat(300), next: 'c'.repeat(300) });
  assert.ok(Buffer.byteLength(longLyrics.prev, 'utf8') <= P.LYRIC_MAX_BYTES);
  assert.ok(Buffer.byteLength(longLyrics.cur, 'utf8') <= P.LYRIC_MAX_BYTES);
  assert.ok(Buffer.byteLength(longLyrics.next, 'utf8') <= P.LYRIC_MAX_BYTES);

  const art = { seq: 42, w: 150, h: 150, len: 45000, crc32: 0x1234abcd };
  const now = roundTrip({
    t: 'now',
    title: 'Björk – Jóga 🎵',
    artist: 'Artist',
    album: 'Album',
    playing: true,
    pos_ms: 61000,
    dur_ms: 200000,
    art,
  });
  assert.deepStrictEqual(now, {
    t: 'now',
    title: 'Björk – Jóga 🎵',
    artist: 'Artist',
    album: 'Album',
    playing: true,
    pos_ms: 61000,
    dur_ms: 200000,
    art,
  });

  const noArt = roundTrip({
    t: 'now', title: 'Title', artist: '', album: '', playing: false, pos_ms: 0, dur_ms: 0,
  });
  assert.strictEqual(noArt.art, null);

  // Hex CRC strings from artwork.js are accepted on encode.
  const hexCrc = roundTrip({
    t: 'now', title: 'T', artist: 'A', album: 'B', playing: false, pos_ms: 1, dur_ms: 2,
    art: { seq: 9, w: 150, h: 150, len: 45000, crc32: 'deadbeef' },
  });
  assert.strictEqual(hexCrc.art.crc32, 0xdeadbeef);

  // Overlong metadata is truncated to fixed UTF-8 byte budgets without splitting code points.
  const longNow = roundTrip({
    t: 'now',
    title: '😀'.repeat(100),
    artist: 'a'.repeat(300),
    album: 'é'.repeat(300),
    playing: true,
    pos_ms: 0,
    dur_ms: 0,
  });
  assert.ok(Buffer.byteLength(longNow.title, 'utf8') <= P.TITLE_MAX_BYTES);
  assert.ok(Buffer.byteLength(longNow.artist, 'utf8') <= P.ARTIST_MAX_BYTES);
  assert.ok(Buffer.byteLength(longNow.album, 'utf8') <= P.ALBUM_MAX_BYTES);
}

function testMaxAndFinalPacketSizes() {
  const seq = 99;
  const maxData = Uint8Array.from({ length: 1500 }, (_, i) => (i * 29 + 7) & 0xff);
  const maxFrame = P.encodeMessage({ t: 'art_chunk', seq, offset: 0, data: maxData });
  assert.ok(maxFrame.length <= P.MAX_FRAME_SIZE, `max frame ${maxFrame.length} > ${P.MAX_FRAME_SIZE}`);
  const decoder = new P.FrameDecoder();
  const maxResult = decoder.feed(maxFrame);
  assert.strictEqual(maxResult.errors.length, 0);
  assert.strictEqual(maxResult.messages.length, 1);
  assert.strictEqual(maxResult.messages[0].offset, 0);
  assert.strictEqual(maxResult.messages[0].data.length, 1500);
  assert.ok(bytesEqual(maxResult.messages[0].data, maxData));

  // A shorter, row-aligned final packet is also valid.
  const tailData = Uint8Array.from({ length: 300 }, (_, i) => i & 0xff);
  const tail = roundTrip({ t: 'art_chunk', seq, offset: P.ART_EXPECTED_BYTES - 300, data: tailData });
  assert.strictEqual(tail.offset, 44700);
  assert.strictEqual(tail.data.length, 300);
  assert.ok(bytesEqual(tail.data, tailData));

  // Full 45,000-byte image: 30 packets, final packet at offset 43,500.
  const image = Uint8Array.from({ length: P.ART_EXPECTED_BYTES }, (_, i) => (i * 13 + 3) & 0xff);
  const streamDecoder = new P.FrameDecoder();
  const decoded = [];
  let frames = 0;
  for (let offset = 0; offset < image.length; offset += P.ART_MAX_CHUNK_BYTES) {
    const data = image.subarray(offset, Math.min(offset + P.ART_MAX_CHUNK_BYTES, image.length));
    const frame = P.encodeMessage({ t: 'art_chunk', seq, offset, data });
    assert.ok(frame.length <= P.MAX_FRAME_SIZE);
    const res = streamDecoder.feed(frame);
    assert.strictEqual(res.errors.length, 0);
    decoded.push(...res.messages);
    frames++;
  }
  assert.strictEqual(frames, 30);
  assert.strictEqual(decoded.length, 30);
  assert.strictEqual(decoded[decoded.length - 1].offset, 43500);
  assert.strictEqual(decoded[decoded.length - 1].data.length, 1500);
  const rebuilt = Buffer.concat(decoded.map((m) => Buffer.from(m.data)));
  assert.ok(rebuilt.equals(Buffer.from(image)));

  expectError(() => P.encodeMessage({
    t: 'art_chunk', seq, offset: 0, data: new Uint8Array(1800),
  }), 'length', 'oversized artwork chunk');
  expectError(() => P.encodeMessage({
    t: 'art_chunk', seq, offset: 0, data: new Uint8Array(301),
  }), 'alignment', 'non-row-aligned chunk');
  expectError(() => P.encodeMessage({
    t: 'art_chunk', seq, offset: 150, data: new Uint8Array(300),
  }), 'alignment', 'non-row-aligned offset');
  expectError(() => P.encodeMessage({
    t: 'art_chunk', seq, offset: 43800, data: new Uint8Array(1500),
  }), 'range', 'chunk past end of image');
  expectError(() => P.encodePacket({
    type: P.MessageType.ART_CHUNK, seq, offset: 0, payload: new Uint8Array(P.MAX_PAYLOAD + 1),
  }), 'length', 'payload over maximum');
}

function testCrcFailureAndRecovery() {
  const seq = 5;
  const goodFrame = P.encodeMessage({
    t: 'art_chunk', seq, offset: 300, data: Uint8Array.from({ length: 300 }, (_, i) => i & 0xff),
  });
  const corruptedRaw = rawFromFrame(goodFrame);
  corruptedRaw[P.HEADER_SIZE + 10] ^= 0x01;
  const badFrame = frameFromRaw(corruptedRaw);

  const decoder = new P.FrameDecoder();
  const badResult = decoder.feed(badFrame);
  assert.strictEqual(badResult.messages.length, 0);
  assert.strictEqual(badResult.errors.length, 1);
  assert.strictEqual(badResult.errors[0].code, 'crc');

  const goodResult = decoder.feed(goodFrame);
  assert.strictEqual(goodResult.errors.length, 0);
  assert.strictEqual(goodResult.messages.length, 1);
  assert.strictEqual(goodResult.messages[0].t, 'art_chunk');

  // Corrupting the CRC field itself must also be rejected.
  const badCrcRaw = rawFromFrame(goodFrame);
  badCrcRaw[badCrcRaw.length - 1] ^= 0x80;
  expectError(() => P.decodePacket(P.cobsEncode(badCrcRaw)), 'crc', 'bad packet CRC');
}

function testMalformedAndTruncated() {
  const goodFrame = P.encodeMessage({ t: 'ping' });

  const magicRaw = rawFromFrame(goodFrame);
  magicRaw[0] = 0x00;
  expectError(() => P.decodePacket(frameFromRaw(magicRaw).subarray(0, -1)), 'magic', 'bad magic');

  const versionRaw = rawFromFrame(goodFrame);
  versionRaw[2] = 3;
  expectError(() => P.decodePacket(frameFromRaw(versionRaw).subarray(0, -1)), 'version', 'bad version');

  const typeRaw = rawFromFrame(goodFrame);
  typeRaw[3] = 99;
  writeCrc(typeRaw);
  expectError(() => P.decodePacket(frameFromRaw(typeRaw).subarray(0, -1)), 'type', 'unknown type');

  const lengthRaw = rawFromFrame(P.encodeMessage({
    t: 'now', title: 'x', artist: '', album: '', playing: false, pos_ms: 0, dur_ms: 0,
  }));
  lengthRaw[12] = (lengthRaw[12] + 1) & 0xff;
  writeCrc(lengthRaw);
  expectError(() => P.decodePacket(frameFromRaw(lengthRaw).subarray(0, -1)), 'length', 'length mismatch');

  expectError(() => P.decodePacket(new Uint8Array([1, 1, 1])), 'length', 'too small raw packet');

  // Invalid UTF-8 string in ART_BAD.
  const badStringRaw = new Uint8Array(P.HEADER_SIZE + 3 + P.CRC_SIZE);
  badStringRaw[0] = P.MAGIC0;
  badStringRaw[1] = P.MAGIC1;
  badStringRaw[2] = P.VERSION;
  badStringRaw[3] = P.MessageType.ART_BAD;
  badStringRaw[12] = 3;
  badStringRaw[14] = 1;
  badStringRaw[15] = 0;
  badStringRaw[16] = 0xff;
  writeCrc(badStringRaw);
  const badStringFrame = frameFromRaw(badStringRaw);
  {
    const d = new P.FrameDecoder();
    const res = d.feed(badStringFrame);
    assert.strictEqual(res.messages.length, 0);
    assert.strictEqual(res.errors.length, 1);
    assert.strictEqual(res.errors[0].code, 'utf8');
    assert.strictEqual(d.feed(goodFrame).messages.length, 1);
  }

  // Truncated COBS block and truncated valid frame, each followed by a delimiter.
  {
    const d = new P.FrameDecoder();
    const res = d.feed(new Uint8Array([5, 1, 0]));
    assert.strictEqual(res.messages.length, 0);
    assert.strictEqual(res.errors.length, 1);
    assert.strictEqual(res.errors[0].code, 'cobs');
    const next = d.feed(goodFrame);
    assert.strictEqual(next.errors.length, 0);
    assert.strictEqual(next.messages.length, 1);
  }
  {
    const d = new P.FrameDecoder();
    const truncated = goodFrame.subarray(0, goodFrame.length - 3);
    const res = d.feed(truncated);
    assert.strictEqual(res.messages.length, 0);
    assert.strictEqual(res.errors.length, 0); // incomplete until delimiter
    const flushed = d.feed(new Uint8Array([0]));
    assert.strictEqual(flushed.messages.length, 0);
    assert.strictEqual(flushed.errors.length, 1);
    const next = d.feed(goodFrame);
    assert.strictEqual(next.messages.length, 1);
    assert.strictEqual(next.errors.length, 0);
  }
  // Truncated frame with its delimiter followed immediately by a valid frame.
  {
    const d = new P.FrameDecoder();
    const truncated = goodFrame.subarray(0, goodFrame.length - 3);
    const combined = new Uint8Array(truncated.length + 1 + goodFrame.length);
    combined.set(truncated, 0);
    combined[truncated.length] = 0;
    combined.set(goodFrame, truncated.length + 1);
    const res = d.feed(combined);
    assert.strictEqual(res.messages.length, 1);
    assert.strictEqual(res.messages[0].t, 'ping');
    assert.strictEqual(res.errors.length, 1);
  }
}

function testResynchronization() {
  const ping = P.encodeMessage({ t: 'ping' });
  const pong = P.encodeMessage({ t: 'pong' });

  // Stream split into byte-sized chunks, with empty delimiters and garbage.
  const stream = Buffer.concat([
    Buffer.from([0, 0, 0xde, 0xad, 0xbe, 0xef, 0]),
    Buffer.from(ping),
    Buffer.from([0, 0]),
    Buffer.from(pong),
    Buffer.from([0]),
  ]);
  const decoder = new P.FrameDecoder();
  const messages = [];
  const errors = [];
  for (let i = 0; i < stream.length; i++) {
    const res = decoder.feed(stream.subarray(i, i + 1));
    messages.push(...res.messages);
    errors.push(...res.errors);
  }
  assert.deepStrictEqual(messages.map((m) => m.t), ['ping', 'pong']);
  assert.strictEqual(errors.length, 1); // the garbage frame
  assert.ok(['cobs', 'magic', 'length'].includes(errors[0].code));

  // Oversized frame overflows the bounded buffer, is dropped, and decoding resumes.
  const overflowDecoder = new P.FrameDecoder();
  const tooLong = new Uint8Array(P.MAX_ENCODED_FRAME + 20).fill(0x55);
  const overflowResult = overflowDecoder.feed(Buffer.concat([Buffer.from(tooLong), Buffer.from([0]), Buffer.from(ping)]));
  assert.strictEqual(overflowResult.messages.length, 1);
  assert.strictEqual(overflowResult.messages[0].t, 'ping');
  assert.strictEqual(overflowResult.errors.length, 1);
  assert.strictEqual(overflowResult.errors[0].code, 'overflow');

  // Payload parser rejects short/trailing payloads and wrong fixed sizes.
  expectError(() => P.decodeMessage({ type: P.MessageType.HELLO, seq: 0, offset: 0, payload: new Uint8Array(5) }), 'payload', 'short HELLO');
  expectError(() => P.decodeMessage({ type: P.MessageType.CONNECT, seq: 0, offset: 0, payload: new Uint8Array([1]) }), 'payload', 'CONNECT with payload');
  expectError(() => P.decodeMessage({ type: P.MessageType.NOW, seq: 0, offset: 0, payload: new Uint8Array(20) }), 'payload', 'short NOW');
  expectError(() => P.decodeMessage({ type: P.MessageType.BRIGHTNESS, seq: 0, offset: 0, payload: new Uint8Array(0) }), 'payload', 'short BRIGHTNESS');
  expectError(() => P.decodeMessage({ type: P.MessageType.ORIENTATION, seq: 0, offset: 0, payload: new Uint8Array(0) }), 'payload', 'short ORIENTATION');
  expectError(() => P.decodeMessage({ type: P.MessageType.ORIENTATION, seq: 0, offset: 0, payload: new Uint8Array([2]) }), 'range', 'invalid ORIENTATION value');

  // Malformed art chunk payloads are rejected by decodeMessage.
  const artChunkPacket = P.decodePacket(ping.subarray(0, ping.length - 1));
  expectError(() => P.decodeMessage({
    type: P.MessageType.ART_CHUNK, seq: 1, offset: 0, payload: new Uint8Array(301),
  }), 'alignment', 'malformed art chunk');
  assert.ok(artChunkPacket);
}

const tests = [
  ['CRC32 known vector', testCrcKnownVector],
  ['COBS round trip', testCobsRoundTrip],
  ['Header layout', testHeaderLayout],
  ['Control messages', testControlMessages],
  ['Maximum and final packet sizes', testMaxAndFinalPacketSizes],
  ['CRC failure and recovery', testCrcFailureAndRecovery],
  ['Malformed and truncated frames', testMalformedAndTruncated],
  ['Resynchronization', testResynchronization],
];

let passed = 0;
for (const [name, fn] of tests) {
  try {
    fn();
    passed++;
    console.log(`ok - ${name}`);
  } catch (err) {
    console.error(`FAIL - ${name}: ${err && err.stack ? err.stack : err}`);
    process.exitCode = 1;
  }
}
if (!process.exitCode) {
  console.log(`protocol test ok: ${passed}/${tests.length} checks passed`);
}
