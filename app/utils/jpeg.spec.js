const path = require('path');
const fs = require('fs-extra');

const { expect } = require('../../spec/utils/chai');
const { jpegSize } = require('./jpeg');

const JPEG = fs.readFileSync(path.join(__dirname, '../../spec/fixtures/files/import-300x200.jpg'));

describe('jpegSize', () => {
  it('reads the width and height in the frame header', () => {
    expect(jpegSize(JPEG)).to.deep.equal({ width: 300, height: 200 });
  });

  it('returns null for a file which is not a JPEG', () => {
    expect(jpegSize(Buffer.from('GIF89a......'))).to.equal(null);
    expect(jpegSize(Buffer.alloc(0))).to.equal(null);
  });

  it('returns null for a truncated JPEG, without reading outside the file', () => {
    expect(jpegSize(Buffer.from([ 0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00 ]))).to.equal(null);
    expect(jpegSize(JPEG.subarray(0, 30))).to.equal(null);
  });
});
