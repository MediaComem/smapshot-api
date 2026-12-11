const path = require('path');
const fs = require('fs-extra');
const multer = require('multer');

const config = require('../../../config');
const models = require('../../models');
const utils = require('../../utils/express');
const { requestBodyValidationError } = require('../../utils/errors');
const { UnreadableImageError, generateImageSizes, removeImageFiles } = require('../../utils/image-sizes');
const { jpegSize } = require('../../utils/jpeg');

/** Maximum size of the uploaded image file (bytes). */
const MAX_FILE_SIZE = 20 * 1024 * 1024;

/**
 * Maximum size of the longest side of the uploaded image (px). Checked before decoding it:
 * a small file can describe a huge image, whose decoding would need gigabytes of memory.
 */
const MAX_IMAGE_DIMENSION = 3000;

/** Photographer used when none is given (« Anonyme »). */
const ANONYMOUS_PHOTOGRAPHER_ID = 3;

/** Default altitude of the a priori locations, as in POST /images. */
const DEFAULT_ALTITUDE = 1000;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE, files: 1, fields: 1 }
}).single('image');

const validationError = (req, path, message, validation) =>
  requestBodyValidationError(req, [ { location: 'body', path, message, validation } ]);

/** JPEG files start with FF D8 FF. */
const isJpeg = buffer => buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;

/** Directory of the images of a collection (1500, thumbnails, 500, 1024, tiles). */
const collectionImagesDir = collectionId => path.join(config.dataDir, 'collections', String(collectionId), 'images');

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

  // The file is required unless the image is served by a IIIF server (then it is ignored)
  if (!iiifData && !req.file) {
    throw validationError(req, '/image', req.__('images.import.fileRequired'), 'fileRequired');
  }
  if (!iiifData && !isJpeg(req.file.buffer)) {
    throw validationError(req, '/image', req.__('images.import.notJpeg'), 'notJpeg');
  }
  if (!iiifData) {
    const size = jpegSize(req.file.buffer);
    if (!size) {
      throw validationError(req, '/image', req.__('images.import.unreadable'), 'imageUnreadable');
    }
    if (Math.max(size.width, size.height) > MAX_IMAGE_DIMENSION) {
      const message = req.__('images.import.dimensionsTooLarge', { ...size, max: MAX_IMAGE_DIMENSION });
      throw validationError(req, '/image', message, 'imageTooLarge');
    }
  }

  const existingImage = await models.images.findOne({
    where: { original_id: body.original_id, collection_id: body.collection_id }
  });
  if (existingImage) {
    throw validationError(req, '/original_id', req.__('images.submitted.originalIdAlreadyExist'), 'imageOriginalIdExist');
  }

  const photographerId = body.photographer_id || ANONYMOUS_PHOTOGRAPHER_ID;
  const photographer = await models.photographers.findByPk(photographerId);
  if (!photographer) {
    throw validationError(req, '/photographer_id', req.__('images.submitted.photographerDoesNotExist'), 'imagePhotographerDoesNotExist');
  }

  // A single point keeps its azimuth and « exact » flag; several points are possible locations
  const { points } = body.apriori_location;
  const single = points.length === 1;
  const exact = single && Boolean(body.apriori_location.exact);
  const state = exact ? 'waiting_alignment' : 'initial';
  const altitude = body.apriori_altitude === null || body.apriori_altitude === undefined
    ? DEFAULT_ALTITUDE
    : body.apriori_altitude;

  // 1. Data, in a short transaction: the image is created unpublished. The sizes are
  //    generated afterwards, so that a database connection is not held during the generation.
  const image = await models.sequelize.transaction(async transaction => {
    const newImage = await models.images.create({
      original_id: body.original_id,
      link_id: body.link_id,
      name: body.name,
      state,
      original_state: state,
      owner_id: req.collection.owner_id,
      collection_id: body.collection_id,
      // Published once the files are ready (step 3)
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
      observation_enabled: body.observation_enabled === undefined ? true : body.observation_enabled,
      correction_enabled: body.correction_enabled === undefined ? true : body.correction_enabled,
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

    await newImage.addPhotographer(photographer, { transaction });

    await models.apriori_locations.bulkCreate(points.map(point => ({
      image_id: newImage.id,
      original_id: newImage.original_id,
      geom: models.sequelize.fn(
        'ST_SetSRID',
        models.sequelize.fn('ST_MakePoint', point.longitude, point.latitude, altitude),
        '4326'
      ),
      azimuth: single ? body.apriori_location.azimuth : null,
      exact
    })), { transaction });

    return newImage;
  });

  // 2. Files, outside of any transaction: the uploaded file, named after the id of the
  //    image in the database (not after the uploaded file), and the sizes generated from it
  //    (a few generations at a time, see generateImageSizes).
  const imagesDir = collectionImagesDir(image.collection_id);
  let generatedFiles = [];
  try {
    if (!iiifData) {
      await fs.outputFile(path.join(imagesDir, '1500', `${image.id}.jpg`), req.file.buffer);
      generatedFiles = await generateImageSizes(imagesDir, image.id);
    }

    // 3. Everything is ready: the image is published
    await image.update({ is_published: true });
  } catch (err) {
    // Nothing is kept: neither the files already written, nor the image and its data
    const logError = removeErr => utils.getLogger(req).error(removeErr);
    await removeImageFiles(imagesDir, image.id).catch(logError);
    await removeImage(image.id).catch(logError);
    if (err instanceof UnreadableImageError) {
      throw validationError(req, '/image', req.__('images.import.unreadable'), 'imageUnreadable');
    }
    throw err;
  }

  const relative = file => path.posix.join('collections', String(image.collection_id), 'images', file);

  res.status(201).send({
    id: image.id,
    original_id: image.original_id,
    link_id: image.link_id,
    collection_id: image.collection_id,
    owner_id: image.owner_id,
    state: image.state,
    is_published: image.is_published,
    photographer_id: photographer.id,
    apriori_locations: points.length,
    file: iiifData ? null : relative(`1500/${image.id}.jpg`),
    generated: generatedFiles.map(relative)
  });
});
