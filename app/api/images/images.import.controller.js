const path = require('path');
const fs = require('fs-extra');
const multer = require('multer');

const config = require('../../../config');
const models = require('../../models');
const utils = require('../../utils/express');
const { requestBodyValidationError } = require('../../utils/errors');
const { UnreadableImageError, generateImageSizes, removeImageFiles } = require('../../utils/image-sizes');
const { jpegSize } = require('../../utils/jpeg');
const { ANONYMOUS_PHOTOGRAPHER_ID, DEFAULT_APRIORI_ALTITUDE, aprioriPoint } = require('./images.utils');

/** Maximum size of the uploaded image file (bytes). */
const MAX_FILE_SIZE = 20 * 1024 * 1024;

/**
 * Maximum size of the longest side of the uploaded image (px). Checked before decoding it:
 * a small file can describe a huge image, whose decoding would need gigabytes of memory.
 */
const MAX_IMAGE_DIMENSION = 3000;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE, files: 1, fields: 1 }
}).single('image');

const validationError = (req, path, message, validation) =>
  requestBodyValidationError(req, [ { location: 'body', path, message, validation } ]);

/** The value, or the fallback if it is null or missing. */
const valueOr = (value, fallback) => (value === null || value === undefined ? fallback : value);

/** JPEG files start with FF D8 FF. */
const isJpeg = buffer => buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;

/** Path of the images of a collection (1500, thumbnails, 500, 1024, tiles), relative to the data directory. */
const collectionImagesPath = collectionId => path.posix.join('collections', String(collectionId), 'images');

/**
 * Reads the multipart request: the image file (field `image`, kept in req.file)
 * and the metadata (field `data`, JSON), which replaces req.body so that it can
 * be validated like any JSON body.
 */
exports.parseImportRequest = (req, res, next) => {
  upload(req, res, err => {
    if (err instanceof multer.MulterError) {
      const message = err.code === 'LIMIT_FILE_SIZE'
        ? req.__('images.import.fileTooLarge', { max: MAX_FILE_SIZE / 1024 / 1024 })
        : req.__('images.import.invalidMultipart');
      return next(validationError(req, `/${err.field || ''}`, message, err.code));
    } else if (err) {
      return next(err);
    }

    let data;
    try {
      data = JSON.parse(req.body && req.body.data);
    } catch (e) {
      data = undefined;
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return next(validationError(req, '/data', req.__('images.import.invalidData'), 'invalidData'));
    }

    req.body = data;
    next();
  });
};

/**
 * Removes an image which could not be completed, and its data (a priori locations;
 * the link to its photographer is removed by the database, ON DELETE CASCADE).
 *
 * @param {number} imageId
 */
function removeImage(imageId) {
  return models.sequelize.transaction(async transaction => {
    await models.apriori_locations.destroy({ where: { image_id: imageId }, transaction });
    await models.images.destroy({ where: { id: imageId }, transaction });
  });
}

// POST /images/import
// ===================

exports.importImage = utils.route(async (req, res) => {
  const body = req.body;
  const iiifData = body.iiif_data || null;
  // The file is ignored when the image is served by a IIIF server
  const file = iiifData ? null : req.file;

  if (!iiifData) assertValidUpload(req, file);
  await assertOriginalIdIsFree(req, body);
  const photographer = await findPhotographer(req, body.photographer_id || ANONYMOUS_PHOTOGRAPHER_ID);

  // The image is created unpublished, in a short transaction; its files are generated
  // afterwards, so that a database connection is not held during the generation.
  const image = await createUnpublishedImage(req, body, photographer, iiifData);
  const generatedFiles = await storeFilesAndPublish(req, image, file);

  const relative = name => path.posix.join(collectionImagesPath(image.collection_id), name);
  res.status(201).send({
    id: image.id,
    original_id: image.original_id,
    link_id: image.link_id,
    collection_id: image.collection_id,
    owner_id: image.owner_id,
    state: image.state,
    is_published: image.is_published,
    photographer_id: photographer.id,
    apriori_locations: body.apriori_location.points.length,
    file: file ? relative(`1500/${image.id}.jpg`) : null,
    generated: generatedFiles.map(relative)
  });
});

/**
 * The uploaded file is required, and must be a JPEG of at most MAX_IMAGE_DIMENSION px
 * on its longest side (read in its header, before decoding it).
 */
function assertValidUpload(req, file) {
  const fileError = (key, validation, params) => validationError(req, '/image', req.__(key, params), validation);

  if (!file) throw fileError('images.import.fileRequired', 'fileRequired');
  if (!isJpeg(file.buffer)) throw fileError('images.import.notJpeg', 'notJpeg');

  const size = jpegSize(file.buffer);
  if (!size) throw fileError('images.import.unreadable', 'imageUnreadable');
  if (Math.max(size.width, size.height) > MAX_IMAGE_DIMENSION) {
    throw fileError('images.import.dimensionsTooLarge', 'imageTooLarge', { ...size, max: MAX_IMAGE_DIMENSION });
  }
}

async function assertOriginalIdIsFree(req, body) {
  const existingImage = await models.images.findOne({
    where: { original_id: body.original_id, collection_id: body.collection_id }
  });
  if (existingImage) {
    throw validationError(req, '/original_id', req.__('images.submitted.originalIdAlreadyExist'), 'imageOriginalIdExist');
  }
}

async function findPhotographer(req, photographerId) {
  const photographer = await models.photographers.findByPk(photographerId);
  if (!photographer) {
    throw validationError(req, '/photographer_id', req.__('images.submitted.photographerDoesNotExist'), 'imagePhotographerDoesNotExist');
  }
  return photographer;
}

/**
 * Creates the image (unpublished), its link to its photographer and its a priori locations.
 * A single point keeps its azimuth and « exact » flag; several points are possible locations.
 */
function createUnpublishedImage(req, body, photographer, iiifData) {
  const { points, azimuth } = body.apriori_location;
  const single = points.length === 1;
  const exact = single && Boolean(body.apriori_location.exact);
  const state = exact ? 'waiting_alignment' : 'initial';
  const altitude = valueOr(body.apriori_altitude, DEFAULT_APRIORI_ALTITUDE);

  return models.sequelize.transaction(async transaction => {
    const image = await models.images.create({
      original_id: body.original_id,
      link_id: body.link_id,
      name: body.name,
      state,
      original_state: state,
      owner_id: req.collection.owner_id,
      collection_id: body.collection_id,
      // Published once its files are ready (storeFilesAndPublish)
      is_published: false,
      date_inserted: models.sequelize.literal('current_timestamp'),
      iiif_data: iiifData ? { image_service3_url: iiifData.image_service3_url } : null,
      framing_mode: 'single_image',
      tilt_shift: false,
      title: body.title,
      orig_title: body.title,
      caption: body.caption,
      orig_caption: body.caption,
      license: body.license,
      download_link: body.download_link,
      link: body.link,
      shop_link: body.shop_link,
      observation_enabled: valueOr(body.observation_enabled, true),
      correction_enabled: valueOr(body.correction_enabled, true),
      view_type: body.view_type,
      height: body.height,
      width: body.width,
      date_orig: body.date_orig,
      exact_date: Boolean(body.date_shot),
      date_shot: body.date_shot,
      date_shot_min: body.date_shot_min,
      date_shot_max: body.date_shot_max,
      apriori_altitude: body.apriori_altitude
    }, { transaction });

    await image.addPhotographer(photographer, { transaction });

    await models.apriori_locations.bulkCreate(points.map(point => ({
      image_id: image.id,
      original_id: image.original_id,
      geom: aprioriPoint(point.longitude, point.latitude, altitude),
      azimuth: single ? azimuth : null,
      exact
    })), { transaction });

    return image;
  });
}

/**
 * Stores the uploaded file, named after the id of the image (not after the uploaded file),
 * generates the other sizes from it (a few generations at a time, see generateImageSizes),
 * then publishes the image. On failure nothing is kept: neither the files, nor the image.
 *
 * @returns {Promise<string[]>} generated files, relative to the images directory of the collection
 */
async function storeFilesAndPublish(req, image, file) {
  const imagesDir = path.join(config.dataDir, collectionImagesPath(image.collection_id));
  try {
    let generatedFiles = [];
    if (file) {
      await fs.outputFile(path.join(imagesDir, '1500', `${image.id}.jpg`), file.buffer);
      generatedFiles = await generateImageSizes(imagesDir, image.id);
    }
    await image.update({ is_published: true });
    return generatedFiles;
  } catch (err) {
    const logError = removeErr => utils.getLogger(req).error(removeErr);
    await removeImageFiles(imagesDir, image.id).catch(logError);
    await removeImage(image.id).catch(logError);
    if (err instanceof UnreadableImageError) {
      throw validationError(req, '/image', req.__('images.import.unreadable'), 'imageUnreadable');
    }
    throw err;
  }
}
