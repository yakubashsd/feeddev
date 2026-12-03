'use strict';
const sharp = require('sharp');
async function createCianSafeImage(input) {
  const size = 1024;
  const safeSize = Math.round(size * .88);
  const scaled = await sharp(input).resize({ width: safeSize, height: safeSize, fit: 'inside' }).toBuffer({ resolveWithObject: true });
  return sharp({ create: { width: size, height: size, channels: 3, background: '#ffffff' } })
    .composite([{ input: scaled.data, left: Math.round((size - scaled.info.width) / 2), top: Math.round((size - scaled.info.height) / 2) }])
    .jpeg({ quality: 90, mozjpeg: true }).toBuffer();
}
module.exports = { createCianSafeImage };
