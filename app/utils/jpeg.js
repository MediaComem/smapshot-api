/** JPEG files start with FF D8 FF (start of image, then the marker of a first segment). */
const isJpeg = buffer => buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;

/**
 * Width and height of a JPEG, read in its frame header (SOF segment) without
 * decoding the image: a small file can describe a huge image (e.g. 20000 x 20000 px
 * in 6 MB), whose decoding would need gigabytes of memory.
 *
 * @param {Buffer} buffer content of the JPEG file
 * @returns {{ width: number, height: number }|null} null if no valid frame header is found
 */
function jpegSize(buffer) {
  if (!isJpeg(buffer)) return null;

  let offset = 2;
  while (offset + 4 <= buffer.length) {
    if (buffer[offset] !== 0xff) return null;
    const marker = buffer[offset + 1];

    // Fill byte, or markers without length (TEM, RST0-7)
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    // End of image or start of scan before any frame header
    if (marker === 0xd9 || marker === 0xda) return null;

    const length = buffer.readUInt16BE(offset + 2);
    if (length < 2) return null;

    // SOF0 to SOF15, except DHT (C4), JPG (C8) and DAC (CC)
    if (marker >= 0xc0 && marker <= 0xcf && ![ 0xc4, 0xc8, 0xcc ].includes(marker)) {
      if (offset + 9 > buffer.length) return null;
      const height = buffer.readUInt16BE(offset + 5);
      const width = buffer.readUInt16BE(offset + 7);
      return width && height ? { width, height } : null;
    }
    offset += 2 + length;
  }
  return null;
}

module.exports = { isJpeg, jpegSize };
