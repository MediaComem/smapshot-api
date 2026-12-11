const path = require('path');
const { spawn } = require('child_process');
const fs = require('fs-extra');

const config = require('../../config');

const SCRIPT = path.join(config.root, 'app', 'utils', 'generate_image_sizes.py');

/** Maximum duration of the generation of one image (ms). */
const TIMEOUT = 60 * 1000;

/** Exit code of the script when the source image cannot be read (same in generate_image_sizes.py) */
const EXIT_UNREADABLE_IMAGE = 2;

/**
 * Limits the number of tasks running at the same time: the others wait, in order.
 *
 * @param {number} max
 * @returns {function(function(): Promise): Promise} runs a task when a slot is free
 */
function createLimiter(max) {
  let active = 0;
  const waiting = [];

  const runNext = async () => {
    if (active >= max || !waiting.length) return;
    const { task, resolve, reject } = waiting.shift();
    active++;
    try {
      resolve(await task());
    } catch (err) {
      reject(err);
    } finally {
      active--;
      runNext();
    }
  };

  return task => new Promise((resolve, reject) => {
    waiting.push({ task, resolve, reject });
    runNext();
  });
}

/** Generations of image sizes: CPU and memory intensive, a few at a time (config.imageSizesConcurrency) */
const limitGeneration = createLimiter(config.imageSizesConcurrency);

/** Error raised when the source image cannot be read (corrupted file). */
class UnreadableImageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UnreadableImageError';
  }
}

/**
 * Paths of the files generated from the 1500 px version of an image by
 * generate_image_sizes.py, relative to the images directory of its collection.
 *
 * @param {number} imageId
 * @returns {string[]}
 */
const generatedFiles = imageId => [
  `thumbnails/${imageId}.jpg`,
  `500/${imageId}.jpg`,
  `1024/${imageId}.jpg`,
  `tiles/${imageId}.dzi`,
  `tiles/${imageId}_files`
];

/** Paths of all the files of an image: the 1500 px version and the files generated from it. */
const imageFiles = imageId => [ `1500/${imageId}.jpg`, ...generatedFiles(imageId) ];

/**
 * Re-encodes the 1500 px version of an image (`<imagesDir>/1500/<imageId>.jpg`)
 * to remove its metadata (EXIF, GPS position, XMP, comments...), then generates
 * from it the thumbnail, 500 px, 1024 px and Deep Zoom tiles, with the Python
 * script generate_image_sizes.py (OpenCV). At most config.imageSizesConcurrency
 * generations run at the same time; the others wait.
 *
 * @param {string} imagesDir images directory of the collection
 * @param {number} imageId
 * @returns {Promise<string[]>} generated paths, relative to imagesDir
 * @throws {UnreadableImageError} if the source image cannot be read
 */
function generateImageSizes(imagesDir, imageId) {
  return limitGeneration(() => runGeneration(imagesDir, imageId));
}

function runGeneration(imagesDir, imageId) {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', [ SCRIPT, imagesDir, String(imageId) ], {
      timeout: TIMEOUT,
      stdio: [ 'ignore', 'ignore', 'pipe' ]
    });
    let stderr = '';
    child.stderr.on('data', data => { stderr += data; });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) return resolve(generatedFiles(imageId));
      const detail = stderr.trim() || (signal ? `killed (${signal})` : `exit code ${code}`);
      reject(code === EXIT_UNREADABLE_IMAGE ? new UnreadableImageError(detail) : new Error(`Image sizes generation failed: ${detail}`));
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

module.exports = { UnreadableImageError, createLimiter, generateImageSizes, removeImageFiles };
