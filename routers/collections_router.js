const express = require('express');
const Collection = require('../models/collection');
const { resolveStudioContext } = require('../controllers/schematics/methods/shared');
const { objectId, membershipError } = require('../utils/collectionMembership');
const { tagTransaction } = require('../utils/studioTags');
const { moveInput, hierarchySnapshot, requireNode, validatePlacement } = require('../utils/collectionHierarchy');
const router = express.Router();

function hierarchyFailure(res, error, fallback) {
  return res.status(error.status || 500).json({
    message: error.status ? error.message : fallback,
    ...(typeof error.code === 'string' ? { code: error.code } : {}),
  });
}

async function context(req) {
  if (!req.user) throw membershipError(401, 'Authentication required.');
  const resolved = await resolveStudioContext(req);
  if (!resolved.ownerUser || !resolved.studio) throw membershipError(404, 'Studio not found.');
  return resolved;
}

router.get('/tree', async (req, res) => {
  try {
    const { ownerUser, studio } = await context(req);
    const nodes = await tagTransaction(session => hierarchySnapshot(ownerUser._id, session));
    res.json({
      studio_id: String(studio._id),
      collections: nodes.map(node => ({
        _id: String(node._id), name: node.name,
        parent_id: node.parent_id == null ? null : String(node.parent_id),
        hierarchy_version: node.hierarchy_version ?? 0,
      })),
    });
  } catch (error) { return hierarchyFailure(res, error, 'Could not load collections. Try again.'); }
});

router.patch('/:id/parent', async (req, res) => {
  try {
    const { ownerUser } = await context(req);
    if (!req.user.permissions?.collection?.edit_collection) throw membershipError(403, 'You do not have permission to move collections.');
    const id = objectId(req.params.id);
    const { parent, version } = moveInput(req.body);
    const collection = await tagTransaction(async session => {
      const nodes = await hierarchySnapshot(ownerUser._id, session, { lock: true });
      const node = requireNode(nodes, id);
      if ((node.hierarchy_version ?? 0) !== version) throw membershipError(409, 'This collection moved. Reload the tree and choose its parent again.', { code: 'COLLECTION_MOVE_CONFLICT' });
      validatePlacement(nodes, id, parent);
      const updated = await Collection.findOneAndUpdate({ _id: id }, {
        $set: { parent_id: parent, last_updated: new Date() },
        $inc: { hierarchy_version: 1 },
      }, { new: true, session }).select('_id name parent_id hierarchy_version').lean();
      if (!updated) throw membershipError(404, 'Collection not found.');
      return updated;
    });
    return res.json({ collection, message: 'Collection moved.' });
  } catch (error) { return hierarchyFailure(res, error, 'Could not move collection. Reload the tree to check the result before retrying.'); }
});

module.exports = router;
