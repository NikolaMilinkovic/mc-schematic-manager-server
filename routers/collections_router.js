const express = require('express');
const { resolveStudioContext } = require('../controllers/schematics/methods/shared');
const { objectId, membershipError } = require('../utils/collectionMembership');
const { tagTransaction } = require('../utils/studioTags');
const { moveInput, parentId } = require('../utils/collectionHierarchy');
const { layoutSnapshot, placementInput, placeCollection, resetOrder, setPinned } = require('../utils/collectionOrdering');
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
    const { nodes, owner, version } = await tagTransaction(session => layoutSnapshot(ownerUser._id, session));
    res.json({
      studio_id: String(studio._id),
      ordering_version: 1,
      layout_version: version,
      root_sort_mode: owner.root_collection_sort_mode ?? 'alphabetical',
      collections: nodes.map(node => ({
        _id: String(node._id), name: node.name,
        parent_id: node.parent_id == null ? null : String(node.parent_id),
        hierarchy_version: node.hierarchy_version ?? 0,
        child_sort_mode: node.child_sort_mode ?? 'alphabetical',
        is_pinned: node.is_pinned === true,
        ...(node.sort_order != null ? { sort_order: node.sort_order } : {}),
      })),
    });
  } catch (error) { return hierarchyFailure(res, error, 'Could not load collections. Try again.'); }
});

router.patch('/order', async (req, res) => {
  try {
    const { ownerUser } = await context(req);
    if (!req.user.permissions?.collection?.edit_collection) throw membershipError(403, 'You do not have permission to organize collections.');
    if (!req.body || !Object.hasOwn(req.body, 'parent_id') || req.body.mode !== 'alphabetical') throw membershipError(400, 'Choose a collection level and alphabetical sorting.');
    const parent = parentId(req.body.parent_id);
    const result = await tagTransaction(session => resetOrder(ownerUser._id, parent, req.body.layout_version, session));
    res.json({ ...result, message: 'Collections sorted alphabetically.' });
  } catch (error) { return hierarchyFailure(res, error, 'Could not confirm sorting. Reload the tree before retrying.'); }
});

router.patch('/:id/pin', async (req, res) => {
  try {
    const { ownerUser } = await context(req);
    if (!req.user.permissions?.collection?.edit_collection) throw membershipError(403, 'You do not have permission to organize collections.');
    const id = objectId(req.params.id);
    const result = await tagTransaction(session => setPinned(ownerUser._id, id, req.body?.is_pinned, req.body?.layout_version, session));
    res.json({ ...result, message: req.body.is_pinned ? 'Collection pinned.' : 'Collection unpinned.' });
  } catch (error) { return hierarchyFailure(res, error, 'Could not confirm the pin. Reload the tree before retrying.'); }
});

router.patch('/:id/placement', async (req, res) => {
  try {
    const { ownerUser } = await context(req);
    if (!req.user.permissions?.collection?.edit_collection) throw membershipError(403, 'You do not have permission to organize collections.');
    const id = objectId(req.params.id);
    const input = placementInput(req.body);
    const result = await tagTransaction(session => placeCollection(ownerUser._id, id, input, session));
    res.json({ ...result, message: result.changed ? 'Collection moved.' : 'Collection is already in that position.' });
  } catch (error) { return hierarchyFailure(res, error, 'Could not confirm the move. Reload the tree before retrying.'); }
});

router.patch('/:id/parent', async (req, res) => {
  try {
    const { ownerUser } = await context(req);
    if (!req.user.permissions?.collection?.edit_collection) throw membershipError(403, 'You do not have permission to move collections.');
    const id = objectId(req.params.id);
    const { parent, version } = moveInput(req.body);
    const result = await tagTransaction(session => placeCollection(ownerUser._id, id, {
      parent, placement: { type: 'auto' }, nodeVersion: version,
    }, session));
    return res.json({ ...result, message: result.changed ? 'Collection moved.' : 'Collection is already in that collection.' });
  } catch (error) { return hierarchyFailure(res, error, 'Could not move collection. Reload the tree to check the result before retrying.'); }
});

module.exports = router;
