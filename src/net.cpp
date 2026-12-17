#include <Arduino.h>
#include <esp_system.h>

#include "config.h"
#include "state.h"
#include "net.h"

// USB serial protocol v2.
//
// Every device message is a COBS-encoded binary frame terminated by 0x00.
// The raw packet before COBS is:
//   magic[2] ("CY") | version u8 | type u8 | seq u32 LE | offset u32 LE |
//   payload_len u16 LE | payload | crc32 u32 LE
// The CRC32 covers the header and payload (everything before the CRC field).
// Control payloads use little-endian fixed-width fields and length-prefixed
// UTF-8 strings (u16 length + bytes). Artwork chunks are raw RGB565 LE bytes.

static constexpr uint8_t MSG_HELLO     = 1;
static constexpr uint8_t MSG_CONNECT   = 2;
static constexpr uint8_t MSG_PING      = 3;
static constexpr uint8_t MSG_PONG      = 4;
static constexpr uint8_t MSG_NOW       = 5;
static constexpr uint8_t MSG_CLEAR     = 6;
static constexpr uint8_t MSG_BRIGHTNESS = 7;
static constexpr uint8_t MSG_TOUCH     = 8;
static constexpr uint8_t MSG_NEED_ART  = 9;
static constexpr uint8_t MSG_ART_CHUNK = 10;
static constexpr uint8_t MSG_CHUNK_ACK = 11;
static constexpr uint8_t MSG_ART_OK    = 12;
static constexpr uint8_t MSG_ART_BAD   = 13;
static constexpr uint8_t MSG_LYRICS    = 14;
static constexpr uint8_t MSG_ORIENTATION = 15;
static constexpr uint8_t MSG_MAX       = MSG_ORIENTATION;

// Worst-case COBS expansion of the largest raw packet (1518 + ceil(1518/254)).
static constexpr size_t RX_ENCODED_MAX =
    PROTO_MAX_PACKET + (PROTO_MAX_PACKET + 253) / 254;
static_assert(RX_ENCODED_MAX == 1524, "unexpected COBS buffer size");

// Bounded RX/TX buffers. The parser discards bytes until the next 0x00
// delimiter when a frame overflows, is malformed, or fails validation.
static uint8_t rxEncoded[RX_ENCODED_MAX];
static size_t rxEncodedLen = 0;
static bool rxOverflow = false;
static uint8_t rxRaw[PROTO_MAX_PACKET];

static uint8_t txRaw[PROTO_MAX_PACKET];
static uint8_t txEncoded[RX_ENCODED_MAX];

static uint32_t lastHelloMs = 0;
static uint32_t lastHostMessageMs = 0;
static uint32_t artRxSeq = 0;
static uint32_t artRxGot = 0;
static uint32_t artRxCrc = 0;
static uint32_t artExpectedCrc = 0;
static bool artRxActive = false;
static uint32_t artLastGoodSeq = 0;

static uint32_t rd32(const uint8_t* p) {
  return (uint32_t)p[0] | ((uint32_t)p[1] << 8) |
         ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static uint16_t rd16(const uint8_t* p) {
  return (uint16_t)p[0] | ((uint16_t)p[1] << 8);
}

static void wr32(uint8_t* p, uint32_t v) {
  for (int i = 0; i < 4; i++) p[i] = (uint8_t)(v >> (8 * i));
}

static void wr16(uint8_t* p, uint16_t v) {
  p[0] = (uint8_t)v;
  p[1] = (uint8_t)(v >> 8);
}

static uint32_t crc32Step(uint32_t crc, const uint8_t* data, size_t len) {
  crc = ~crc;
  for (size_t i = 0; i < len; ++i) {
    crc ^= data[i];
    for (int b = 0; b < 8; ++b) {
      crc = (crc >> 1) ^ (0xEDB88320UL & (uint32_t)(-(int32_t)(crc & 1)));
    }
  }
  return ~crc;
}

static size_t cobsEncode(const uint8_t* src, size_t len, uint8_t* dst) {
  if (len == 0) {
    dst[0] = 1;
    return 1;
  }
  size_t read = 0;
  size_t write = 1;
  size_t codePos = 0;
  uint8_t code = 1;
  while (read < len) {
    if (src[read] == 0) {
      dst[codePos] = code;
      codePos = write++;
      code = 1;
      read++;
    } else {
      dst[write++] = src[read++];
      code++;
      if (code == 0xFF && read < len) {
        dst[codePos] = code;
        codePos = write++;
        code = 1;
      }
    }
  }
  dst[codePos] = code;
  return write;
}

static bool cobsDecode(const uint8_t* src, size_t len, uint8_t* dst, size_t cap, size_t& outLen) {
  if (len == 0) return false;
  size_t read = 0;
  size_t write = 0;
  while (read < len) {
    const uint8_t code = src[read++];
    if (code == 0) return false;
    const size_t copy = (size_t)code - 1;
    if (copy > len - read) return false;
    if (write + copy > cap) return false;
    if (copy) memcpy(dst + write, src + read, copy);
    read += copy;
    write += copy;
    if (code < 0xFF && read < len) {
      if (write >= cap) return false;
      dst[write++] = 0;
    }
  }
  outLen = write;
  return true;
}

static uint16_t writeStringField(uint8_t* dst, const char* value, size_t maxLen) {
  size_t len = value ? strlen(value) : 0;
  if (len > maxLen) len = maxLen;
  wr16(dst, (uint16_t)len);
  if (len) memcpy(dst + 2, value, len);
  return (uint16_t)(2 + len);
}

static bool readStringField(const uint8_t* src, size_t len, size_t& pos,
                            char* dst, size_t cap) {
  if (pos + 2 > len || cap == 0) return false;
  const uint16_t n = rd16(src + pos);
  pos += 2;
  if ((size_t)n > len - pos) return false;
  size_t copy = n;
  if (copy > cap - 1) copy = cap - 1;
  if (copy) memcpy(dst, src + pos, copy);
  dst[copy] = '\0';
  pos += n;
  return true;
}

static void sendPacket(uint8_t type, uint32_t seq = 0, uint32_t off = 0,
                       const uint8_t* payload = nullptr, uint16_t n = 0) {
  if (n > PROTO_MAX_PAYLOAD) return;
  txRaw[0] = PROTO_MAGIC_0;
  txRaw[1] = PROTO_MAGIC_1;
  txRaw[2] = PROTOCOL_VERSION;
  txRaw[3] = type;
  wr32(txRaw + 4, seq);
  wr32(txRaw + 8, off);
  wr16(txRaw + 12, n);
  if (n && payload) memcpy(txRaw + PROTO_HEADER_SIZE, payload, n);
  const uint32_t crc = crc32Step(0, txRaw, PROTO_HEADER_SIZE + n);
  wr32(txRaw + PROTO_HEADER_SIZE + n, crc);
  const size_t rawLen = PROTO_HEADER_SIZE + (size_t)n + PROTO_CRC_SIZE;
  const size_t encLen = cobsEncode(txRaw, rawLen, txEncoded);
  Serial.write(txEncoded, encLen);
  Serial.write((uint8_t)0x00);
}

static void sendHello() {
  uint8_t p[6];
  wr16(p, FW_VERSION);
  wr16(p + 2, ART_W);
  wr16(p + 4, ART_H);
  sendPacket(MSG_HELLO, 0, 0, p, sizeof(p));
}

static void startArt(uint32_t seq, uint32_t crc) {
  artRxActive = true;
  artRxSeq = seq;
  artRxGot = 0;
  artRxCrc = 0;
  artExpectedCrc = crc;
  stateLock();
  ++g_state.artAttempt;
  stateUnlock();
  sendPacket(MSG_NEED_ART, seq, 0);
}

static void failArt(const char* reason) {
  if (!artRxActive) return;
  const uint32_t seq = artRxSeq;
  artRxActive = false;
  stateLock();
  g_state.artFailed = true;
  g_state.artFailedSeq = seq;
  stateUnlock();
  uint8_t payload[80];
  const uint16_t n = writeStringField(payload, reason ? reason : "unknown", 63);
  sendPacket(MSG_ART_BAD, seq, 0, payload, n);
}

static void stopArt() {
  artRxActive = false;
  artLastGoodSeq = 0;
}

static void handleNow(uint32_t hdrSeq, const uint8_t* p, uint16_t n) {
  if (n < 21) return;
  const uint8_t flags = p[0];
  const bool playing = (flags & 0x01) != 0;
  const uint32_t pos = rd32(p + 1);
  const uint32_t dur = rd32(p + 5);
  const uint32_t artLen = rd32(p + 9);
  const uint16_t artW = rd16(p + 13);
  const uint16_t artH = rd16(p + 15);
  const uint32_t artCrc = rd32(p + 17);

  size_t offset = 21;
  char title[TITLE_LEN] = "";
  char artist[ARTIST_LEN] = "";
  char album[ALBUM_LEN] = "";
  if (!readStringField(p, n, offset, title, sizeof(title)) ||
      !readStringField(p, n, offset, artist, sizeof(artist)) ||
      !readStringField(p, n, offset, album, sizeof(album))) {
    return;
  }
  if (offset != n) return;

  const bool hasArt = ((flags & 0x02) != 0) && hdrSeq != 0 &&
                      artLen == ART_EXPECTED_BYTES &&
                      artW == ART_W && artH == ART_H;

  stateLock();
  g_state.hasTrack = true;
  strlcpy(g_state.title, title, sizeof(g_state.title));
  strlcpy(g_state.artist, artist, sizeof(g_state.artist));
  strlcpy(g_state.album, album, sizeof(g_state.album));
  g_state.playing = playing;
  g_state.posMs = pos;
  g_state.durMs = dur;
  g_state.artSeq = hasArt ? hdrSeq : 0;
  g_state.artValid = hasArt;
  stateUnlock();

  if (!hasArt) {
    stopArt();
  } else if (hdrSeq != artLastGoodSeq && !(artRxActive && artRxSeq == hdrSeq)) {
    startArt(hdrSeq, artCrc);
  }
}

static void handleLyrics(const uint8_t* p, uint16_t n) {
  char prev[LYRIC_LEN] = "";
  char cur[LYRIC_LEN] = "";
  char next[LYRIC_LEN] = "";
  size_t offset = 0;
  if (!readStringField(p, n, offset, prev, sizeof(prev)) ||
      !readStringField(p, n, offset, cur, sizeof(cur)) ||
      !readStringField(p, n, offset, next, sizeof(next)) ||
      offset != n) {
    return;
  }
  stateLock();
  strlcpy(g_state.lyricPrev, prev, sizeof(g_state.lyricPrev));
  strlcpy(g_state.lyricCur, cur, sizeof(g_state.lyricCur));
  strlcpy(g_state.lyricNext, next, sizeof(g_state.lyricNext));
  ++g_state.lyricsRev;
  stateUnlock();
}

static void handleArtChunk(uint32_t seq, uint32_t offset, const uint8_t* p, uint16_t n) {
  if (!artRxActive) return;
  if (seq != artRxSeq) { failArt("seq"); return; }
  if (n == 0 || n > ART_CHUNK_MAX_BYTES || (n % ART_ROW_BYTES) != 0) {
    failArt("length");
    return;
  }
  if ((offset % ART_ROW_BYTES) != 0) { failArt("offset"); return; }
  if (offset != artRxGot) { failArt("offset"); return; }
  if (offset > ART_EXPECTED_BYTES || (uint32_t)n > ART_EXPECTED_BYTES - offset) {
    failArt("range");
    return;
  }

  const uint32_t nextGot = offset + n;
  const uint32_t nextCrc = crc32Step(artRxCrc, p, n);
  const bool finalChunk = (nextGot == ART_EXPECTED_BYTES);
  // Validate the whole-image CRC before queuing the final chunk for display.
  if (finalChunk && nextCrc != artExpectedCrc) {
    failArt("crc");
    return;
  }

  uint16_t* pixels = (uint16_t*)malloc(n);
  if (!pixels) { failArt("oom"); return; }
  memcpy(pixels, p, n);

  ArtChunk chunk;
  chunk.seq = seq;
  chunk.row = (uint16_t)(offset / ART_ROW_BYTES);
  chunk.rows = (uint16_t)(n / ART_ROW_BYTES);
  chunk.data = pixels;
  if (xQueueSend(g_artQueue, &chunk, 0) != pdTRUE) {
    free(pixels);
    failArt("ui_busy");
    return;
  }

  artRxCrc = nextCrc;
  artRxGot = nextGot;
  if (finalChunk) {
    artRxActive = false;
    artLastGoodSeq = seq;
    sendPacket(MSG_ART_OK, seq, ART_EXPECTED_BYTES);
  } else {
    sendPacket(MSG_CHUNK_ACK, seq, artRxGot);
  }
}

static void dispatch(uint8_t type, uint32_t seq, uint32_t off,
                     const uint8_t* p, uint16_t n) {
  switch (type) {
    case MSG_CONNECT:
      if (n != 0) return;
      lastHostMessageMs = millis();
      stateLock();
      g_state.appConnected = true;
      stateUnlock();
      break;
    case MSG_PING:
      if (n != 0) return;
      lastHostMessageMs = millis();
      stateLock();
      g_state.appConnected = true;
      stateUnlock();
      sendPacket(MSG_PONG);
      break;
    case MSG_NOW:
      lastHostMessageMs = millis();
      handleNow(seq, p, n);
      break;
    case MSG_LYRICS:
      lastHostMessageMs = millis();
      handleLyrics(p, n);
      break;
    case MSG_CLEAR:
      if (n != 0) return;
      lastHostMessageMs = millis();
      stateLock();
      g_state.hasTrack = false;
      g_state.artValid = false;
      g_state.artSeq = 0;
      g_state.lyricPrev[0] = '\0';
      g_state.lyricCur[0] = '\0';
      g_state.lyricNext[0] = '\0';
      ++g_state.lyricsRev;
      stateUnlock();
      stopArt();
      break;
    case MSG_BRIGHTNESS:
      if (n != 1) return;
      lastHostMessageMs = millis();
      stateLock();
      g_state.brightness = p[0];
      stateUnlock();
      break;
    case MSG_ORIENTATION:
      if (n != 1 || p[0] > 1) return;
      lastHostMessageMs = millis();
      stateLock();
      g_state.portrait = p[0];
      stateUnlock();
      break;
    case MSG_ART_CHUNK:
      lastHostMessageMs = millis();
      handleArtChunk(seq, off, p, n);
      break;
    default:
      break;
  }
}

static void handleEncodedFrame(const uint8_t* encoded, size_t len) {
  size_t rawLen = 0;
  if (!cobsDecode(encoded, len, rxRaw, sizeof(rxRaw), rawLen)) {
    if (artRxActive) failArt("framing");
    return;
  }
  if (rawLen < PROTO_HEADER_SIZE + PROTO_CRC_SIZE) {
    if (artRxActive) failArt("length");
    return;
  }
  if (rxRaw[0] != PROTO_MAGIC_0 || rxRaw[1] != PROTO_MAGIC_1 ||
      rxRaw[2] != PROTOCOL_VERSION) {
    if (artRxActive) failArt("framing");
    return;
  }
  const uint8_t type = rxRaw[3];
  if (type < MSG_HELLO || type > MSG_MAX) {
    if (artRxActive) failArt("type");
    return;
  }
  const uint32_t seq = rd32(rxRaw + 4);
  const uint32_t off = rd32(rxRaw + 8);
  const uint16_t payloadLen = rd16(rxRaw + 12);
  if (payloadLen > PROTO_MAX_PAYLOAD) {
    if (artRxActive) failArt("length");
    return;
  }
  const size_t expectedLen = PROTO_HEADER_SIZE + (size_t)payloadLen + PROTO_CRC_SIZE;
  if (rawLen != expectedLen || rawLen > PROTO_MAX_PACKET) {
    if (artRxActive) failArt("length");
    return;
  }
  const uint32_t packetCrc = rd32(rxRaw + PROTO_HEADER_SIZE + payloadLen);
  const uint32_t calcCrc = crc32Step(0, rxRaw, PROTO_HEADER_SIZE + payloadLen);
  if (packetCrc != calcCrc) {
    if (artRxActive) failArt("packet_crc");
    return;
  }
  dispatch(type, seq, off, rxRaw + PROTO_HEADER_SIZE, payloadLen);
}

void netSetup() {
  // Must be set before Serial.begin() so the UART driver allocates a 4 KB ring.
  Serial.setRxBufferSize(SERIAL_RX_BUFFER);
  Serial.begin(SERIAL_BAUD);

  rxEncodedLen = 0;
  rxOverflow = false;
  artRxActive = false;
  artLastGoodSeq = 0;
  artRxGot = 0;
  artRxCrc = 0;

  const uint64_t mac = ESP.getEfuseMac();
  char id[24];
  snprintf(id, sizeof(id), "cyd-%06llx", (unsigned long long)(mac & 0xFFFFFF));
  stateLock();
  g_state.appConnected = false;
  strlcpy(g_state.id, id, sizeof(g_state.id));
  strlcpy(g_state.name, "Desk CYD", sizeof(g_state.name));
  stateUnlock();
  lastHelloMs = 0;
  lastHostMessageMs = millis();
}

void netLoop() {
  while (Serial.available() > 0) {
    const uint8_t b = (uint8_t)Serial.read();
    if (b == 0x00) {
      if (rxOverflow) {
        // Discard the oversized frame; the delimiter re-arms the parser.
        rxOverflow = false;
        rxEncodedLen = 0;
        continue;
      }
      if (rxEncodedLen > 0) {
        handleEncodedFrame(rxEncoded, rxEncodedLen);
        rxEncodedLen = 0;
      }
      continue;
    }
    if (rxOverflow) continue;
    if (rxEncodedLen < sizeof(rxEncoded)) {
      rxEncoded[rxEncodedLen++] = b;
    } else {
      rxEncodedLen = 0;
      rxOverflow = true;
      if (artRxActive) failArt("framing");
    }
  }

  if ((uint32_t)(millis() - lastHelloMs) >= 1000) {
    lastHelloMs = millis();
    bool connected;
    stateLock();
    connected = g_state.appConnected;
    stateUnlock();
    if (!connected) sendHello();
  }

  if ((uint32_t)(millis() - lastHostMessageMs) > 6000) {
    bool wasConnected;
    stateLock();
    wasConnected = g_state.appConnected;
    g_state.appConnected = false;
    stateUnlock();
    if (wasConnected) stopArt();
  }

  TouchEvent event;
  while (xQueueReceive(g_eventQueue, &event, 0) == pdTRUE) {
    uint8_t payload[ZONE_LEN + 2];
    const uint16_t n = writeStringField(payload, event.zone, sizeof(event.zone) - 1);
    sendPacket(MSG_TOUCH, 0, 0, payload, n);
  }

  bool wanted = false;
  uint32_t seq = 0;
  stateLock();
  if (g_state.artWanted) {
    wanted = g_state.artValid && g_state.hasTrack && g_state.appConnected && g_state.artSeq;
    seq = g_state.artSeq;
    g_state.artWanted = false;
  }
  stateUnlock();
  if (wanted && !artRxActive && seq != artLastGoodSeq) {
    startArt(seq, artExpectedCrc);
  }
}
