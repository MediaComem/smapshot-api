"""
Generates the sizes of an image used by Smapshot from its 1500 px version,
like the former import script (smapshotutils/python_scripts/smapshot.py):

    thumbnails/{id}.jpg   200 px on the longest side
    500/{id}.jpg          500 px on the longest side
    1024/{id}.jpg         1024 x 1024 (stretched: texture of the 3D model)
    tiles/{id}.dzi        Deep Zoom image (tiles of 126 px, overlap of 2 px)
    tiles/{id}_files/{level}/{column}_{row}.jpg

Usage: python3 generate_image_sizes.py <images_dir> <image_id>
The source is <images_dir>/1500/<image_id>.jpg. It is first re-encoded in place:
only the pixels are kept, without any metadata (EXIF with GPS position, camera
serial number, XMP, comments, embedded thumbnail...) nor extra data appended to
the file. Its EXIF orientation is applied to the pixels by OpenCV when reading it.

The list of these files is also kept by image-sizes.js (generatedFiles), which
removes them when the import fails: keep both in sync.
Exit codes: 0 success, 2 unreadable source image (EXIT_UNREADABLE_IMAGE, also in
image-sizes.js), 1 other error.
"""

import math
import os
import sys

import cv2

EXIT_UNREADABLE_IMAGE = 2

JPEG_QUALITY = 90
SOURCE_QUALITY = 95

# Reduced versions, by folder: size of their longest side (px)
LONGEST_SIDES = {
    'thumbnails': 200,
    '500': 500
}
# Texture of the 3D model, in the folder of the same name: TEXTURE_SIZE x TEXTURE_SIZE (stretched)
TEXTURE_SIZE = 1024
TILE_SIZE = 126
TILE_OVERLAP = 2
TILE_QUALITY = 80
TILE_FORMAT = 'jpg'
DZI_NAMESPACE = 'http://schemas.microsoft.com/deepzoom/2008'


def resize(image, width, height):
    """Resizes with the best filter for reducing (area) or enlarging (cubic)."""
    current_height, current_width = image.shape[:2]
    shrinking = width <= current_width and height <= current_height
    return cv2.resize(image, (width, height), interpolation=cv2.INTER_AREA if shrinking else cv2.INTER_CUBIC)


def fit_longest_side(image, size):
    """Resizes so that the longest side is `size` px, keeping the proportions."""
    height, width = image.shape[:2]
    if width > height:
        return resize(image, size, max(1, round(height * size / width)))
    return resize(image, max(1, round(width * size / height)), size)


def write_jpeg(path, image, quality=JPEG_QUALITY):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    if not cv2.imwrite(path, image, [cv2.IMWRITE_JPEG_QUALITY, quality]):
        raise IOError('Cannot write ' + path)


def tile_bounds(column, row, level_width, level_height):
    """Bounds (x1, y1, x2, y2) of a tile, overlap included (same as deepzoom2.py of the former import)."""
    x = column * TILE_SIZE - (0 if column == 0 else TILE_OVERLAP)
    y = row * TILE_SIZE - (0 if row == 0 else TILE_OVERLAP)
    w = min(TILE_SIZE + (1 if column == 0 else 2) * TILE_OVERLAP, level_width - x)
    h = min(TILE_SIZE + (1 if row == 0 else 2) * TILE_OVERLAP, level_height - y)
    return x, y, x + w, y + h


def write_tiles(images_dir, image_id, image):
    """Writes the Deep Zoom pyramid: level 0 is 1 px, the last level is the full image."""
    height, width = image.shape[:2]
    num_levels = int(math.ceil(math.log(max(width, height), 2))) + 1
    files_dir = os.path.join(images_dir, 'tiles', '%s_files' % image_id)

    for level in range(num_levels):
        scale = math.pow(0.5, num_levels - 1 - level)
        level_width = int(math.ceil(width * scale))
        level_height = int(math.ceil(height * scale))
        level_image = image if level == num_levels - 1 else resize(image, level_width, level_height)
        level_dir = os.path.join(files_dir, str(level))
        os.makedirs(level_dir, exist_ok=True)

        for column in range(int(math.ceil(level_width / TILE_SIZE))):
            for row in range(int(math.ceil(level_height / TILE_SIZE))):
                x1, y1, x2, y2 = tile_bounds(column, row, level_width, level_height)
                tile_path = os.path.join(level_dir, '%d_%d.%s' % (column, row, TILE_FORMAT))
                write_jpeg(tile_path, level_image[y1:y2, x1:x2], TILE_QUALITY)

    descriptor = (
        '<?xml version="1.0" ?><Image xmlns="%s" TileSize="%d" Overlap="%d" Format="%s">'
        '<Size Width="%d" Height="%d"/></Image>'
    ) % (DZI_NAMESPACE, TILE_SIZE, TILE_OVERLAP, TILE_FORMAT, width, height)
    with open(os.path.join(images_dir, 'tiles', '%s.dzi' % image_id), 'w') as f:
        f.write(descriptor)


def main(images_dir, image_id):
    source = os.path.join(images_dir, '1500', '%s.jpg' % image_id)
    image = cv2.imread(source, cv2.IMREAD_COLOR)
    if image is None:
        sys.stderr.write('Unreadable image: %s\n' % source)
        return EXIT_UNREADABLE_IMAGE

    # Re-encoded in place: the image is already decoded, and on failure the import removes all its files
    write_jpeg(source, image, SOURCE_QUALITY)

    for folder, size in LONGEST_SIDES.items():
        write_jpeg(os.path.join(images_dir, folder, '%s.jpg' % image_id), fit_longest_side(image, size))
    texture = resize(image, TEXTURE_SIZE, TEXTURE_SIZE)
    write_jpeg(os.path.join(images_dir, str(TEXTURE_SIZE), '%s.jpg' % image_id), texture)
    write_tiles(images_dir, image_id, image)
    return 0


if __name__ == '__main__':
    if len(sys.argv) != 3:
        sys.stderr.write('Usage: generate_image_sizes.py <images_dir> <image_id>\n')
        sys.exit(1)
    sys.exit(main(sys.argv[1], sys.argv[2]))
