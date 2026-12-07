const path = require('path');
const { spawn } = require('child_process');
const fs = require('fs-extra');

const config = require('../../config');

const SCRIPT = path.join(config.root, 'app', 'utils', 'generate_image_sizes.py');

/** Maximum duration of the generation of one image (ms). */
const TIMEOUT = 60 * 1000;

/** Error raised when the source image cannot be read (corrupted file). */
class UnreadableImageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UnreadableImageError';
  }
}

/**
 * Paths of all the files of an image, relative to the images directory of its
 * collection: the 1500 px version and the sizes generated from it.
 *
 * @param {number} imageId
 * @returns {string[]}
 */
const imageFiles = imageId => [
  `1500/${imageId}.jpg`,
  `thumbnails/${imageId}.jpg`,
  `500/${imageId}.jpg`,
  `1024/${imageId}.jpg`,
  `tiles/${imageId}.dzi`,
  `tiles/${imageId}_files`
];

/**
 * Generates the thumbnail, 500 px, 1024 px and Deep Zoom tiles of an image from
 * its 1500 px version (`<imagesDir>/1500/<imageId>.jpg`), with the Python
 * script generate_image_sizes.py (OpenCV).
 *
 * @param {string} imagesDir images directory of the collection
 * @param {number} imageId
 * @returns {Promise<string[]>} generated paths, relative to imagesDir
 * @throws {UnreadableImageError} if the source image cannot be read
 */
function generateImageSizes(imagesDir, imageId) {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', [ SCRIPT, imagesDir, String(imageId) ], { timeout: TIMEOUT });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) {
        try {
          return resolve(JSON.parse(stdout));
        } catch (err) {
          return reject(new Error(`Unexpected output of generate_image_sizes.py: ${stdout}`));
        }
      }
      const detail = stderr.trim() || (signal ? `killed (${signal})` : `exit code ${code}`);
      reject(code === 2 ? new UnreadableImageError(detail) : new Error(`Image sizes generation failed: ${detail}`));
    });
  });
}

/**
 * Removes all the files of an image (see imageFiles). Missing files are ignored.
 *
 * @param {string} imagesDir
 * @param {number} imageId
 */
function removeImageFiles(imagesDir, imageId) {
  return Promise.all(imageFiles(imageId).map(file => fs.remove(path.join(imagesDir, file))));
}

module.exports = { UnreadableImageError, generateImageSizes, imageFiles, removeImageFiles };
