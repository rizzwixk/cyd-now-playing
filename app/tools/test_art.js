'use strict';

// Unit test for the RGB565 + CRC artwork conversion (no Electron needed).
const Jimp = require('jimp');
const { artworkFromBuffer, rgb565FromRgba, crc32 } = require('../src/artwork');

async function main() {
  const img = new Jimp(200, 120, 0x000000ff);
  // left half pure red, right half pure blue
  img.scan(0, 0, 100, 120, function (x, y, idx) {
    this.bitmap.data[idx] = 255;
    this.bitmap.data[idx + 1] = 0;
    this.bitmap.data[idx + 2] = 0;
    this.bitmap.data[idx + 3] = 255;
  });
  img.scan(100, 0, 100, 120, function (x, y, idx) {
    this.bitmap.data[idx] = 0;
    this.bitmap.data[idx + 1] = 0;
    this.bitmap.data[idx + 2] = 255;
    this.bitmap.data[idx + 3] = 255;
  });

  const assert = (cond, msg) => {
    if (!cond) throw new Error(msg);
  };

  const formats = [
    ['JPEG', Jimp.MIME_JPEG],
    ['PNG', Jimp.MIME_PNG],
    ['GIF', Jimp.MIME_GIF],
    ['BMP', Jimp.MIME_BMP],
  ];

  const results = {};
  for (const [name, mime] of formats) {
    const encoded = await img.getBufferAsync(mime);
    const art = await artworkFromBuffer(encoded);
    assert(art.buffer.length === 150 * 150 * 2, `${name} artwork length must be 45000`);
    assert(art.width === 150 && art.height === 150, `${name} artwork dimensions`);
    assert(crc32(art.buffer) === art.crc32, `${name} crc must match buffer`);
    const px = art.buffer.readUInt16LE(0);
    if (name === 'PNG') {
      // red in RGB565 = 0xF800 (PNG is lossless; lossy/palette formats may vary slightly)
      assert(px === 0xf800, `top-left pixel should be red 0xF800, got 0x${px.toString(16)}`);
    }
    results[name] = {
      bytes: art.buffer.length,
      crc: art.crc32,
      firstPixel: '0x' + px.toString(16),
    };
  }

  const rgba = Buffer.from([255, 0, 0, 255]);
  const one = rgb565FromRgba(rgba, 1, 1);
  assert(one.readUInt16LE(0) === 0xf800, 'rgb565 red');

  console.log('artwork test ok:', results);
}

main().catch((err) => {
  console.error('artwork test FAILED:', err.message);
  process.exit(1);
});
