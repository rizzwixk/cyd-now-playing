# USB Serial Protocol v2

The CYD USB link runs at **921600 baud, 8N1**. Every message in both directions
uses protocol v2. The old newline-delimited JSON/Base64 protocol is gone:
**update the desktop app and flash the firmware as a pair** — v2 is not
compatible with earlier app or firmware builds.

## Framing

Each packet is encoded with COBS (Consistent Overhead Byte Stuffing) and
terminated by a single `0x00` delimiter byte. A `0x00` byte never appears inside
a COBS-encoded frame, so the delimiter always marks a frame boundary.

```
+--------------------------- COBS-encoded raw packet ---------------------------+----+
| header (14 bytes) | payload (0..1500 bytes) | CRC32 (4 bytes, LE) | ...COBS | 0x00 |
+-----------------------------------------------------------------------------------+----+
```

The **raw packet** before COBS encoding has this fixed header:

| Offset | Size | Field | Notes |
|---:|---:|---|---|
| 0 | 2 | `magic` | ASCII `CY` (`0x43 0x59`) |
| 2 | 1 | `version` | `2` |
| 3 | 1 | `type` | message type (table below) |
| 4 | 4 | `seq` | `uint32` little-endian; artwork sequence where applicable |
| 8 | 4 | `offset` | `uint32` little-endian; artwork byte offset where applicable |
| 12 | 2 | `payload_len` | `uint16` little-endian; 0..1500 |
| 14 | `payload_len` | `payload` | type-specific data |
| 14 + `payload_len` | 4 | `crc32` | `uint32` little-endian |

- All multi-byte integer fields are **little-endian** unless stated otherwise.
- `crc32` is the standard zlib CRC32 (polynomial `0xEDB88320`, initial
  `0xFFFFFFFF`, final XOR `0xFFFFFFFF`) computed over the `14 + payload_len`
  bytes of the header and payload (the CRC field itself is not included).
- Maximum payload is **1500 bytes** (maximum raw packet 1518 bytes, maximum
  COBS-encoded frame 1524 bytes, maximum framed packet including `0x00` 1525).
- Receivers ignore empty frames (consecutive `0x00` bytes). If a frame
  overflows the bounded buffer, fails COBS decoding, has invalid header/length,
  or fails CRC32, it is dropped and parsing resumes at the next `0x00`
  delimiter.
- Strings are **length-prefixed UTF-8**: `uint16` byte length followed by that
  many UTF-8 bytes (no trailing NUL).

## Message types

| Type | Name | Direction | Payload |
|---:|---|---|---|
| 1 | `HELLO` | device → app | `fw_version u16`, `art_w u16`, `art_h u16` |
| 2 | `CONNECT` | app → device | empty; marks the app connected |
| 3 | `PING` | app → device | empty; device replies `PONG` and marks connected |
| 4 | `PONG` | device → app | empty |
| 5 | `NOW` | app → device | playback + artwork metadata (below) |
| 6 | `CLEAR` | app → device | empty; clears track and stops any artwork transfer |
| 7 | `BRIGHTNESS` | app → device | `value u8` (0..255) |
| 8 | `TOUCH` | device → app | `zone` string (`prev`, `playpause`, `next`) |
| 9 | `NEED_ART` | device → app | empty; `seq` = requested artwork sequence, `offset` = 0 |
| 10 | `ART_CHUNK` | app → device | raw RGB565 little-endian bytes |
| 11 | `CHUNK_ACK` | device → app | empty; `seq` = artwork seq, `offset` = next expected byte offset |
| 12 | `ART_OK` | device → app | empty; `seq` = artwork seq, `offset` = 45000 |
| 13 | `ART_BAD` | device → app | `reason` string; `seq` = rejected artwork seq |
| 14 | `LYRICS` | app → device | `prev`, `cur`, `next` strings (the active lyric window) |
| 15 | `ORIENTATION` | app → device | `portrait u8`: 0 = landscape 320×240, 1 = portrait 240×320 |

### `NOW` payload

Header: `seq` = artwork sequence (0 when no artwork), `offset` = 0.

| Payload offset | Size | Field |
|---:|---:|---|
| 0 | 1 | `flags`: bit 0 = `playing`, bit 1 = `has_art` |
| 1 | 4 | `pos_ms u32` |
| 5 | 4 | `dur_ms u32` |
| 9 | 4 | `art_len u32` (45000 when artwork is present, else 0) |
| 13 | 2 | `art_w u16` (150 when artwork is present, else 0) |
| 15 | 2 | `art_h u16` (150 when artwork is present, else 0) |
| 17 | 4 | `art_crc32 u32` (CRC32 of the complete 45,000-byte RGB565 image) |
| 21 | var | `title` string |
| ... | var | `artist` string |
| ... | var | `album` string |

The firmware stores metadata in buffers of 160/128/128 bytes; the app truncates
UTF-8 titles/artists/albums to 159/127/127 bytes before encoding. If `has_art`
is set but the dimensions/length are not 150×150/45,000 bytes, the firmware
treats the track as having no artwork. If the sequence is not already valid and
no transfer for it is active, the device sends `NEED_ART`.

### Artwork transfer

- Artwork is always **150×150 RGB565 little-endian** = **45,000 bytes**; one row
  is 300 bytes.
- `ART_CHUNK` carries raw RGB565 bytes directly in the payload (no Base64/JSON).
  Payload length must be **1..1500 bytes**, a multiple of **300 bytes** (row
  aligned), and at most **1500 bytes** (five rows per packet by convention).
  `offset` must be row aligned, start at 0, and advance contiguously; the app
  sends up to 1,500 bytes per packet.
- Each packet has its own header/CRC32. In addition, the complete image CRC32
  is carried in `NOW.art_crc32`; the firmware checks it once all 45,000 bytes
  have arrived.
- For every accepted non-final chunk the device replies `CHUNK_ACK` with
  `offset` set to the total number of bytes accepted so far (the next expected
  offset). The app advances to that offset and sends the next chunk.
- After the final chunk, if the whole-image CRC32 matches, the device replies
  `ART_OK` (header `seq` = artwork seq, `offset` = 45000). On any validation or
  CRC failure the device replies `ART_BAD` with a reason string such as `crc`,
  `packet_crc`, `length`, `offset`, `range`, `seq`, or `oom`; the app logs the
  rejection and re-announces the current track.

### `LYRICS` payload

The desktop app tracks playback position locally between Spotify polls and
sends a new `LYRICS` packet whenever the active timestamped line changes. Each
of the three length-prefixed UTF-8 strings is limited to 191 bytes. The
previous, current, and next lines are sent to the device. The display wraps the
current line in full and scrolls finished lines downward as the next one enters.
An empty window displays the app's status message (for example `Instrumental`
or `Lyrics unavailable`). `CLEAR` clears the lyrics along with the track.

### `ORIENTATION` payload

A single byte, `0` for landscape (320×240, TFT rotation 1) or `1` for portrait
(240×320, TFT rotation 0 unless `PORTRAIT_ROTATION` is set to 2 at build time).
The firmware applies the layout and rotation immediately, repaints the current
screen (track, artwork from cache, lyrics, progress, or the idle/empty screen)
in the new geometry, and stores the choice in NVS so it survives reboots. Any
other payload length or value is ignored.

The desktop app sends `ORIENTATION` automatically whenever the display
connects, using its saved **Portrait mode** setting, and again whenever that
setting is toggled. Touch input is rotated with the panel so zones and the
previous/next swipe keep matching what is on screen.

### Notes

- Control messages without artwork fields use `seq = 0`, `offset = 0`.
- The firmware configures a **4 KB UART RX ring** before `Serial.begin()`.
- Malformed, truncated, oversized, or bad-CRC frames are never queued for
  display; the parser recovers at the next `0x00` delimiter.
