const { readMemberships } = require('../../../utils/schematicReview');

async function getSchematicsCurrentCollections(req, res) {
  try {
    return res.json(await readMemberships(req));
  } catch (error) {
    return res.status(error.status || 500).json({ code: error.code || 'SCHEMATIC_MEMBERSHIP_FAILED',
      message: error.status ? error.message : 'Could not load collection membership.' });
  }
}

module.exports = getSchematicsCurrentCollections;
