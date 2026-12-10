const {
  schematicIds,
  deleteSchematics,
  committed,
  bulkFailure,
} = require('../../../utils/schematicBulk');

async function removeSchematic(req, res) {
  let ids = [];
  try {
    ids = schematicIds([req.params.id]);
    const warnings = await deleteSchematics(req, ids, Object.hasOwn(req.body || {}, 'expectedVersion') ? { expectedVersion: req.body.expectedVersion } : {});
    return res.status(201).json(committed(ids, 'Schematic deleted.', warnings));
  } catch (error) {
    return bulkFailure(res, error, ids);
  }
}

module.exports = removeSchematic;
