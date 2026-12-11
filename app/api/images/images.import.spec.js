const os = require('os');
const path = require('path');
const fs = require('fs-extra');
const { QueryTypes } = require('sequelize');
const { __ } = require('i18n');

const config = require('../../../config');
const { sequelize } = require('../../models');
const { expectNoSideEffects, expectSideEffects, loadInitialState } = require('../../../spec/expectations/side-effects');
const { missingPropertyError } = require('../../../spec/expectations/errors');
const { freeze, testHttpRequest } = require('../../../spec/utils/api');
const { resetDatabase } = require('../../../spec/utils/db');
const { setUpGlobalHooks } = require('../../../spec/utils/hooks');
const { expect } = require('../../../spec/utils/chai');
const { createApplicationWithMocks } = require('../../../spec/utils/mocks');
const { ensureTranslation } = require('../../../spec/utils/i18n');
const { createUser, generateJwtFor } = require('../../../spec/fixtures/users');
const { createOwner } = require('../../../spec/fixtures/owners');
const { createCollection } = require('../../../spec/fixtures/collections');
const { createPhotographer } = require('../../../spec/fixtures/photographers');
const { createImage } = require('../../../spec/fixtures/images');
const { jpegSize } = require('../../utils/jpeg');

// This should be in every integration test file.
setUpGlobalHooks();

/** Synthetic 300 x 200 JPEG (gradient) */
const JPEG = fs.readFileSync(path.join(__dirname, '../../../spec/fixtures/files/import-300x200.jpg'));

/** Starts like a JPEG (FF D8 FF) but has no frame header: its size cannot be read */
const CORRUPTED_JPEG = Buffer.from([ 0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00 ]);

/** The JPEG fixture cut after its frame header (SOF0): its size can be read, but not its image data */
function withoutImageData() {
  const sof = JPEG.indexOf(Buffer.from([ 0xff, 0xc0 ]), 2);
  if (sof < 0) throw new Error('No SOF0 segment in the fixture');
  const end = sof + 2 + JPEG.readUInt16BE(sof + 2);
  return Buffer.concat([ JPEG.subarray(0, end), Buffer.from([ 0xff, 0xd9 ]) ]);
}

const jpegFile = (content = JPEG) => ({ content, filename: 'img-1.jpg', contentType: 'image/jpeg' });

/** Width and height of a generated JPEG file */
const fileSize = async file => jpegSize(await fs.readFile(file));

/** The JPEG fixture with other dimensions in its frame header (the image data is unchanged) */
function withDimensions(width, height) {
  const buffer = Buffer.from(JPEG);
  const { width: originalWidth } = jpegSize(JPEG);
  for (let offset = 2; offset < buffer.length; offset++) {
    if (buffer[offset] === 0xff && buffer[offset + 1] === 0xc0) {
      expect(buffer.readUInt16BE(offset + 7)).to.equal(originalWidth);
      buffer.writeUInt16BE(height, offset + 5);
      buffer.writeUInt16BE(width, offset + 7);
      return buffer;
    }
  }
  throw new Error('No SOF0 segment in the fixture');
}

/** JPEG segment (marker FF xx, length, data) */
const segment = (marker, data) => {
  const header = Buffer.from([ 0xff, marker, 0, 0 ]);
  header.writeUInt16BE(data.length + 2, 2);
  return Buffer.concat([ header, data ]);
};

/** The JPEG fixture with segments added just after its SOI marker (FF D8) */
const withSegments = (...segments) => Buffer.concat([ JPEG.subarray(0, 2), ...segments, JPEG.subarray(2) ]);

/** EXIF segment (APP1) with a single tag: orientation (big-endian TIFF) */
function exifOrientation(orientation) {
  const tiff = Buffer.from([
    0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, // header, first IFD at offset 8
    0x00, 0x01, // one entry
    0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, orientation, 0x00, 0x00, // orientation, SHORT
    0x00, 0x00, 0x00, 0x00 // no next IFD
  ]);
  return segment(0xe1, Buffer.concat([ Buffer.from('Exif\0\0', 'binary'), tiff ]));
}

/** Markers of the segments of a JPEG file before its image data (SOS) */
function jpegMarkers(buffer) {
  const markers = [];
  let offset = 2;
  while (offset + 4 <= buffer.length && buffer[offset + 1] !== 0xda) {
    markers.push(buffer[offset + 1]);
    offset += 2 + buffer.readUInt16BE(offset + 2);
  }
  return markers;
}

const validationError = (path, key, validation, params = {}) => ({
  location: 'body',
  path,
  message: ensureTranslation(key) && __(key, params),
  validation
});

describe('POST /images/import', () => {
  let app;
  let baseRequest;
  let dataDir;
  let defaultDataDir;

  beforeEach(async () => {
    await resetDatabase();
    ({ app } = createApplicationWithMocks());

    // Files written in a temporary directory
    defaultDataDir = config.dataDir;
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'smapshot-import-'));
    config.dataDir = dataDir;

    baseRequest = freeze({
      method: 'POST',
      path: '/images/import'
    });
  });

  afterEach(async () => {
    config.dataDir = defaultDataDir;
    await fs.remove(dataDir);
  });

  /** Valid multipart request, whose content does not matter for authorization */
  const anyImport = () => ({ fields: { data: '{}' }, files: { image: jpegFile() } });

  it('does not authorize a guest to import images', async () => {
    const initialState = await loadInitialState();

    const res = await testHttpRequest(app, { ...baseRequest, multipart: anyImport() });

    expect(res)
      .to.have.status(401)
      .and.to.matchResponseDocumentation();

    await expectNoSideEffects(app, initialState);
  });

  it('does not allow a volunteer to import images', async () => {
    const volunteer = await createUser({ roles: [ 'volunteer' ] });
    const initialState = await loadInitialState();

    const res = await testHttpRequest(app, {
      ...baseRequest,
      headers: { Authorization: `Bearer ${await generateJwtFor(volunteer)}` },
      multipart: anyImport()
    });

    expect(res)
      .to.have.status(403)
      .and.to.matchResponseDocumentation();

    await expectNoSideEffects(app, initialState);
  });

  describe('with default fixtures', () => {
    let owner, collection, token, photographer;
    let data;

    /** Request with the metadata (`data`) and, unless `file` is null, the image file */
    const importRequest = (overrides = {}, file = jpegFile()) => ({
      ...baseRequest,
      headers: { Authorization: `Bearer ${token}` },
      multipart: {
        fields: { data: JSON.stringify({ ...data, ...overrides }) },
        files: file ? { image: file } : {}
      }
    });

    const imagesDir = () => path.join(dataDir, 'collections', String(collection.id), 'images');

    const aprioriLocations = imageId => sequelize.query(
      `SELECT ST_X(geom) AS longitude, ST_Y(geom) AS latitude, ST_Z(geom) AS altitude, azimuth, exact
       FROM apriori_locations WHERE image_id = :imageId ORDER BY id`,
      { replacements: { imageId }, type: QueryTypes.SELECT }
    );

    const photographerIds = imageId => sequelize.query(
      'SELECT photographer_id FROM images_photographers WHERE image_id = :imageId',
      { replacements: { imageId }, type: QueryTypes.SELECT }
    ).then(rows => rows.map(r => r.photographer_id));

    beforeEach(async () => {
      owner = await createOwner();
      collection = await createCollection({ owner });
      const ownerAdmin = await createUser({ owner, roles: [ 'owner_admin' ] });
      token = await generateJwtFor(ownerAdmin);

      // The anonymous photographer has id 3
      photographer = await createPhotographer();
      await createPhotographer();
      await createPhotographer({ last_name: 'Anonyme', first_name: null, company: null, link: null });

      data = {
        original_id: 'orig-1',
        link_id: 'img-1',
        name: 'Lac Léman',
        title: 'Vue du lac',
        caption: null,
        license: 'CC BY',
        collection_id: collection.id,
        view_type: 'terrestrial',
        date_orig: 'vers 1920',
        date_shot: null,
        date_shot_min: '1915-01-01',
        date_shot_max: '1925-12-31',
        download_link: null,
        link: 'https://example.org/img-1',
        shop_link: null,
        photographer_id: photographer.id,
        width: 1500,
        height: 1000,
        apriori_altitude: null,
        apriori_location: {
          points: [ { longitude: 6.63, latitude: 46.52 } ],
          azimuth: null,
          exact: false
        }
      };
    });

    it('creates the image, its location and photographer, and stores the file', async () => {
      const initialState = await loadInitialState();

      const res = await testHttpRequest(app, importRequest());

      expect(res)
        .to.have.status(201)
        .and.to.matchResponseDocumentation();
      expect(res.body).to.deep.include({
        original_id: 'orig-1',
        link_id: 'img-1',
        collection_id: collection.id,
        owner_id: owner.id,
        state: 'initial',
        is_published: true,
        photographer_id: photographer.id,
        apriori_locations: 1,
        file: `collections/${collection.id}/images/1500/${res.body.id}.jpg`
      });

      await expectSideEffects(app, {
        ...initialState,
        databaseChanges: { images: 1, apriori_locations: 1 }
      });

      const image = await sequelize.query('SELECT * FROM images WHERE id = :id',
        { replacements: { id: res.body.id }, type: QueryTypes.SELECT }).then(rows => rows[0]);
      expect(image).to.include({
        name: 'Lac Léman',
        title: 'Vue du lac',
        orig_title: 'Vue du lac',
        license: 'CC BY',
        view_type: 'terrestrial',
        date_orig: 'vers 1920',
        width: 1500,
        height: 1000,
        exact_date: false,
        observation_enabled: true,
        correction_enabled: true,
        iiif_data: null,
        is_published: true
      });

      expect(await photographerIds(res.body.id)).to.deep.equal([ photographer.id ]);
      const [ location ] = await aprioriLocations(res.body.id);
      expect(location).to.include({ longitude: 6.63, latitude: 46.52, altitude: 1000, azimuth: null, exact: false });

      expect(await fileSize(path.join(imagesDir(), '1500', `${res.body.id}.jpg`))).to.deep.equal({ width: 300, height: 200 });
    });

    it('re-encodes the stored file without its metadata nor data appended to it', async () => {
      const secret = 'GPS 46.5197 N 6.6323 E, serial 0123456789';
      const content = Buffer.concat([
        withSegments(
          segment(0xe1, Buffer.from(`Exif\0\0${secret}`, 'binary')),
          segment(0xe1, Buffer.from(`http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>${secret}</x:xmpmeta>`, 'binary')),
          segment(0xfe, Buffer.from(secret))
        ),
        Buffer.from(secret)
      ]);

      const res = await testHttpRequest(app, importRequest({}, jpegFile(content)));
      expect(res).to.have.status(201);

      const stored = await fs.readFile(path.join(imagesDir(), '1500', `${res.body.id}.jpg`));
      expect(stored.includes(secret)).to.equal(false);
      expect(jpegMarkers(stored)).to.not.include.members([ 0xe1, 0xfe ]);
      expect(jpegSize(stored)).to.deep.equal({ width: 300, height: 200 });
      expect(stored.subarray(-2)).to.deep.equal(Buffer.from([ 0xff, 0xd9 ]));
      expect(await fs.readdir(path.join(imagesDir(), '1500'))).to.deep.equal([ `${res.body.id}.jpg` ]);
    });

    it('applies the EXIF orientation to the stored file', async () => {
      // 6: the image must be rotated by 90° clockwise to be displayed
      const res = await testHttpRequest(app, importRequest({}, jpegFile(withSegments(exifOrientation(6)))));
      expect(res).to.have.status(201);

      const dir = imagesDir();
      expect(await fileSize(path.join(dir, '1500', `${res.body.id}.jpg`))).to.deep.equal({ width: 200, height: 300 });
      expect(await fileSize(path.join(dir, '500', `${res.body.id}.jpg`))).to.deep.equal({ width: 333, height: 500 });
    });

    it('generates the other sizes and the tiles, named after the image id', async () => {
      const res = await testHttpRequest(app, importRequest());

      expect(res).to.have.status(201).and.to.matchResponseDocumentation();
      const id = res.body.id;
      const prefix = `collections/${collection.id}/images`;
      expect(res.body.generated).to.deep.equal([
        `${prefix}/thumbnails/${id}.jpg`,
        `${prefix}/500/${id}.jpg`,
        `${prefix}/1024/${id}.jpg`,
        `${prefix}/tiles/${id}.dzi`,
        `${prefix}/tiles/${id}_files`
      ]);

      // Same sizes as the former import script: proportions kept, except 1024 (square)
      const dir = imagesDir();
      expect(await fileSize(path.join(dir, 'thumbnails', `${id}.jpg`))).to.deep.equal({ width: 200, height: 133 });
      expect(await fileSize(path.join(dir, '500', `${id}.jpg`))).to.deep.equal({ width: 500, height: 333 });
      expect(await fileSize(path.join(dir, '1024', `${id}.jpg`))).to.deep.equal({ width: 1024, height: 1024 });

      expect(await fs.readFile(path.join(dir, 'tiles', `${id}.dzi`), 'utf8')).to.equal(
        '<?xml version="1.0" ?><Image xmlns="http://schemas.microsoft.com/deepzoom/2008" TileSize="126" Overlap="2" Format="jpg">' +
        '<Size Width="300" Height="200"/></Image>'
      );
      // 300 px: levels 0 (1 px) to 9 (full size, 3 x 2 tiles of 126 px with an overlap of 2 px)
      const tiles = path.join(dir, 'tiles', `${id}_files`);
      expect((await fs.readdir(tiles)).map(Number).sort((a, b) => a - b)).to.deep.equal([ 0, 1, 2, 3, 4, 5, 6, 7, 8, 9 ]);
      expect((await fs.readdir(path.join(tiles, '9'))).sort()).to.deep.equal([ '0_0.jpg', '0_1.jpg', '1_0.jpg', '1_1.jpg', '2_0.jpg', '2_1.jpg' ]);
      expect(await fileSize(path.join(tiles, '0', '0_0.jpg'))).to.deep.equal({ width: 1, height: 1 });
      expect(await fileSize(path.join(tiles, '9', '0_0.jpg'))).to.deep.equal({ width: 128, height: 128 });
      expect(await fileSize(path.join(tiles, '9', '1_1.jpg'))).to.deep.equal({ width: 130, height: 76 });
      expect(await fileSize(path.join(tiles, '9', '2_1.jpg'))).to.deep.equal({ width: 50, height: 76 });
    });

    it('marks an exact location as waiting for alignment', async () => {
      const res = await testHttpRequest(app, importRequest({
        apriori_altitude: 520,
        apriori_location: { points: [ { longitude: 6.63, latitude: 46.52 } ], azimuth: 90, exact: true }
      }));

      expect(res).to.have.status(201).and.to.matchResponseDocumentation();
      expect(res.body.state).to.equal('waiting_alignment');
      const [ location ] = await aprioriLocations(res.body.id);
      expect(location).to.include({ altitude: 520, exact: true });
      expect(Number(location.azimuth)).to.equal(90);
    });

    it('creates one a priori location per possible point, without azimuth nor exact', async () => {
      const points = [ { longitude: 6.1, latitude: 46.1 }, { longitude: 6.2, latitude: 46.2 }, { longitude: 6.3, latitude: 46.3 } ];
      const res = await testHttpRequest(app, importRequest({
        apriori_location: { points, azimuth: 90, exact: true }
      }));

      expect(res).to.have.status(201).and.to.matchResponseDocumentation();
      expect(res.body).to.include({ state: 'initial', apriori_locations: 3 });
      const locations = await aprioriLocations(res.body.id);
      expect(locations.map(l => [ l.longitude, l.latitude, l.azimuth, l.exact ])).to.deep.equal([
        [ 6.1, 46.1, null, false ], [ 6.2, 46.2, null, false ], [ 6.3, 46.3, null, false ]
      ]);
    });

    it('accepts http and https links', async () => {
      const res = await testHttpRequest(app, importRequest({
        link: 'HTTPS://example.org/image/1', download_link: 'http://example.org/1.jpg', shop_link: null
      }));
      expect(res).to.have.status(201);
    });

    it('uses the anonymous photographer (id 3) when none is given', async () => {
      const res = await testHttpRequest(app, importRequest({ photographer_id: null }));

      expect(res).to.have.status(201).and.to.matchResponseDocumentation();
      expect(res.body.photographer_id).to.equal(3);
      expect(await photographerIds(res.body.id)).to.deep.equal([ 3 ]);
    });

    it('imports a IIIF image without file', async () => {
      const iiif_data = { image_service3_url: 'https://www.e-rara.ch/zuz/i3f/v20/9380556' };
      const res = await testHttpRequest(app, importRequest({ iiif_data }, null));

      expect(res).to.have.status(201).and.to.matchResponseDocumentation();
      expect(res.body.file).to.equal(null);
      expect(res.body.generated).to.deep.equal([]);
      expect(res.body.is_published).to.equal(true);
      const [ image ] = await sequelize.query('SELECT iiif_data FROM images WHERE id = :id',
        { replacements: { id: res.body.id }, type: QueryTypes.SELECT });
      expect(image.iiif_data).to.deep.equal(iiif_data);
      expect(await fs.pathExists(path.join(dataDir, 'collections'))).to.equal(false);
    });

    describe('refuses', () => {
      let initialState;

      beforeEach(async () => {
        initialState = await loadInitialState();
      });

      afterEach(async () => {
        await expectNoSideEffects(app, initialState);
        expect(await fs.pathExists(path.join(dataDir, 'collections'))).to.equal(false);
      });

      it('a request without file', async () => {
        const res = await testHttpRequest(app, importRequest({}, null));
        expect(res)
          .to.have.requestBodyValidationErrors([ validationError('/image', 'images.import.fileRequired', 'fileRequired') ])
          .and.to.matchResponseDocumentation();
      });

      it('a file which is not a JPEG', async () => {
        const png = { content: Buffer.from('\x89PNG\r\n\x1a\n'), filename: 'img-1.png', contentType: 'image/png' };
        const res = await testHttpRequest(app, importRequest({}, png));
        expect(res)
          .to.have.requestBodyValidationErrors([ validationError('/image', 'images.import.notJpeg', 'notJpeg') ])
          .and.to.matchResponseDocumentation();
      });

      it('a JPEG whose size cannot be read', async () => {
        const res = await testHttpRequest(app, importRequest({}, jpegFile(CORRUPTED_JPEG)));
        expect(res)
          .to.have.requestBodyValidationErrors([ validationError('/image', 'images.import.unreadable', 'imageUnreadable') ])
          .and.to.matchResponseDocumentation();
      });

      it('a JPEG which cannot be decoded, without keeping its files', async () => {
        const res = await testHttpRequest(app, importRequest({}, jpegFile(withoutImageData())));
        expect(res)
          .to.have.requestBodyValidationErrors([ validationError('/image', 'images.import.unreadable', 'imageUnreadable') ])
          .and.to.matchResponseDocumentation();
        // the collection folder may remain, but without any file
        const dir = imagesDir();
        const remaining = await fs.pathExists(dir)
          ? (await Promise.all((await fs.readdir(dir)).map(folder => fs.readdir(path.join(dir, folder))))).flat()
          : [];
        expect(remaining).to.deep.equal([]);
        await fs.remove(path.join(dataDir, 'collections'));
      });

      it('an image larger than 3000 px on its longest side, without decoding it', async () => {
        const res = await testHttpRequest(app, importRequest({}, jpegFile(withDimensions(200, 3001))));
        expect(res)
          .to.have.requestBodyValidationErrors([
            validationError('/image', 'images.import.dimensionsTooLarge', 'imageTooLarge', { width: 200, height: 3001, max: 3000 })
          ])
          .and.to.matchResponseDocumentation();
      });

      it('a file larger than 20 MB', async () => {
        const big = Buffer.concat([ JPEG, Buffer.alloc(20 * 1024 * 1024) ]);
        const res = await testHttpRequest(app, importRequest({}, jpegFile(big)));
        expect(res)
          .to.have.requestBodyValidationErrors([
            validationError('/image', 'images.import.fileTooLarge', 'LIMIT_FILE_SIZE', { max: 20 })
          ])
          .and.to.matchResponseDocumentation();
      });

      it('metadata which are not JSON', async () => {
        const req = importRequest();
        const res = await testHttpRequest(app, {
          ...req,
          multipart: { ...req.multipart, fields: { data: '{ not json' } }
        });
        expect(res)
          .to.have.requestBodyValidationErrors([ validationError('/data', 'images.import.invalidData', 'invalidData') ])
          .and.to.matchResponseDocumentation();
      });

      it('a request without metadata', async () => {
        const req = importRequest();
        const res = await testHttpRequest(app, {
          ...req,
          multipart: { ...req.multipart, fields: {} }
        });
        expect(res)
          .to.have.requestBodyValidationErrors([ validationError('/data', 'images.import.invalidData', 'invalidData') ])
          .and.to.matchResponseDocumentation();
      });

      it('metadata without title', async () => {
        const res = await testHttpRequest(app, importRequest({ title: undefined }));
        expect(res)
          .to.have.requestBodyValidationErrors([ missingPropertyError({ property: 'title' }) ])
          .and.to.matchResponseDocumentation();
      });

      it('identifiers and name longer than their database columns', async () => {
        const res = await testHttpRequest(app, importRequest({
          original_id: 'o'.repeat(51), link_id: 'l'.repeat(51), name: 'n'.repeat(41)
        }));
        expect(res).to.have.status(422).and.to.matchResponseDocumentation();
        expect(res.body.errors.map(error => [ error.path, error.validation ])).to.have.deep.members([
          [ '/original_id', 'maxLength' ],
          [ '/link_id', 'maxLength' ],
          [ '/name', 'maxLength' ]
        ]);
      });

      it('links which are not web addresses (http or https)', async () => {
        const res = await testHttpRequest(app, importRequest({
          link: 'javascript:alert(document.cookie)',
          download_link: 'data:text/html,<script>alert(1)</script>',
          shop_link: 'https://shop.example.org/a b',
          iiif_data: { image_service3_url: 'file:///etc/passwd' }
        }));
        expect(res).to.have.status(422).and.to.matchResponseDocumentation();
        expect(res.body.errors.map(error => [ error.path, error.validation ])).to.deep.include.members([
          [ '/link', 'pattern' ],
          [ '/download_link', 'pattern' ],
          [ '/shop_link', 'pattern' ],
          [ '/iiif_data/image_service3_url', 'pattern' ]
        ]);
      });

      it('an original_id which already exists in the collection', async () => {
        await createImage({ collection, original_id: 'orig-1' });
        initialState = await loadInitialState();

        const res = await testHttpRequest(app, importRequest());
        expect(res)
          .to.have.requestBodyValidationErrors([
            validationError('/original_id', 'images.submitted.originalIdAlreadyExist', 'imageOriginalIdExist')
          ])
          .and.to.matchResponseDocumentation();
      });

      it('a photographer which does not exist', async () => {
        const res = await testHttpRequest(app, importRequest({ photographer_id: 999 }));
        expect(res)
          .to.have.requestBodyValidationErrors([
            validationError('/photographer_id', 'images.submitted.photographerDoesNotExist', 'imagePhotographerDoesNotExist')
          ])
          .and.to.matchResponseDocumentation();
      });

      it('a collection of another owner', async () => {
        const otherCollection = await createCollection();
        initialState = await loadInitialState();

        const res = await testHttpRequest(app, importRequest({ collection_id: otherCollection.id }));
        expect(res)
          .to.have.status(404)
          .and.to.matchResponseDocumentation();
      });

      it('everything if the file cannot be written', async () => {
        // The data directory is a file: the image folder cannot be created
        const notADirectory = path.join(dataDir, 'file');
        await fs.writeFile(notADirectory, '');
        config.dataDir = notADirectory;

        const res = await testHttpRequest(app, importRequest());
        expect(res).to.have.status(500);
        config.dataDir = dataDir;
      });
    });
  });
});
