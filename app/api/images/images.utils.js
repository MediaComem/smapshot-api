const { sequelize } = require('../../models');

/** Photographer of an image when none is given (« Anonyme »). */
exports.ANONYMOUS_PHOTOGRAPHER_ID = 3;

/** Altitude of an a priori location when none is given (m). */
exports.DEFAULT_APRIORI_ALTITUDE = 1000;

/**
 * Geometry of an a priori location (PostGIS point with altitude, WGS 84).
 *
 * @param {number} longitude
 * @param {number} latitude
 * @param {number} altitude
 */
exports.aprioriPoint = (longitude, latitude, altitude) =>
  sequelize.fn('ST_SetSRID', sequelize.fn('ST_MakePoint', longitude, latitude, altitude), '4326');

/**
 * Returns the query scope that represents the images that are owned by the same
 * owner as the authenticated user's (or all images for super administrators).
 * The user must be either an owner administrator or an owner validator, or a
 * super administrator.
 *
 * @param {express.Request} req - The Express request object.
 * @returns {Object} Where clauses for a sequelize query.
 */
exports.getOwnerScope = req => {
  const where = {};

  const user = req.user;
  if (user.hasRole('owner_admin') || user.hasRole('owner_validator')) {
    const owner_id = user.owner_id;
    if (!owner_id) {
      throw new Error(`Owner administrator/validator ${user.id} has no owner ID`);
    }

    // An owner administrator or validator can only access images linked to the
    // same owner.
    where.owner_id = owner_id;
  } else if (!user.isSuperAdmin()) {
    // A super administrator can access all images. Any other user should not
    // reach this point.
    throw new Error(`Cannot determine owner scope for user ${user.id} with unsupported role(s) ${user.roles.join(', ')}`);
  }

  return { where };
};

