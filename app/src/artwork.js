'use strict';

const Jimp = require('jimp');

const ART_W = 150;
const ART_H = 150;

let crcTable = null;
function buildCrcTable() {
  crcTable = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c;
  }
}

/** Standard zlib CRC32, returned as 8 lowercase hex chars. */
function crc32(buf) {
  if (!crcTable) buildCrcTable();
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = crcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  crc = (crc ^ 0xffffffff) >>> 0;
  return crc.toString(16).padStart(8, '0');
}

/** Convert Jimp RGBA pixel data to 150x150 RGB565 little-endian. */
function rgb565FromRgba(rgba, width, height) {
  const out = Buffer.alloc(width * height * 2);
  let o = 0;
  for (let i = 0; i < width * height; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const v = ((r & 0xf8) << 8) | ((g & 0xfc) << 3) | (b >> 3);
    out[o++] = v & 0xff;
    out[o++] = (v >> 8) & 0xff;
  }
  return out;
}

/** Decode an image buffer, crop-fit to 150x150 and convert to RGB565. */
async function artworkFromBuffer(buffer) {
  const image = await Jimp.read(buffer);
  image.cover(ART_W, ART_H);
  const rgb565 = rgb565FromRgba(image.bitmap.data, ART_W, ART_H);
  return { buffer: rgb565, crc32: crc32(rgb565), width: ART_W, height: ART_H };
}

/** Fetch a Spotify image URL and convert it to device-ready artwork. */
async function artworkFromUrl(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`image HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  return artworkFromBuffer(buf);
}

/** Generate a gradient test card, used to verify the display link without Spotify. */
async function testPattern() {
  const img = new Jimp(ART_W, ART_H, 0x000000ff);
  // Diagonal gradient with colour bars, so scaling and channel order are obvious
  // on the panel: red top-left, green bottom-left, blue top-right.
  img.scan(0, 0, ART_W, ART_H, function (x, y, idx) {
    const fx = x / (ART_W - 1);
    const fy = y / (ART_H - 1);
    this.bitmap.data[idx] = Math.round((1 - fx) * (1 - fy) * 255);
    this.bitmap.data[idx + 1] = Math.round(fy * 200 + 40);
    this.bitmap.data[idx + 2] = Math.round(fx * 255);
    this.bitmap.data[idx + 3] = 255;
  });
  const png = await img.getBufferAsync(Jimp.MIME_PNG);
  return artworkFromBuffer(png);
}

module.exports = { artworkFromUrl, artworkFromBuffer, testPattern, rgb565FromRgba, crc32, ART_W, ART_H };
