const User = require('../models/user');
const Collection = require('../models/collection');
const { objectId, membershipError } = require('./collectionMembership');

const MAX_COLLECTION_DEPTH = 64;

function parentId(value) {
  if (value === null) return null;
  return objectId(value);
}

function moveInput(body) {
  if (!body || !Object.hasOwn(body, 'parent_id') ||
      !Number.isSafeInteger(body.version) || body.version < 0) {
    throw membershipError(400, 'Choose a parent and reload the collection tree before moving.', { code: 'COLLECTION_VERSION_REQUIRED' });
  }
  return { parent: parentId(body.parent_id), version: body.version };
}

// Missing parents on legacy documents mean root. An invalid existing graph must
// fail closed rather than silently hide folders or expose another studio's data.
function validateHierarchy(nodes) {
  const parents = new Map(nodes.map(node => [String(node._id), node.parent_id == null ? null : String(node.parent_id)]));
  const depths = new Map();
  for (const id of parents.keys()) {
    let cursor = id;
    const path = [];
    const visiting = new Set();
    while (cursor !== null && !depths.has(cursor)) {
      if (!parents.has(cursor)) throw membershipError(409, 'A parent collection is unavailable. Reload the library.', { code: 'COLLECTION_PARENT_UNAVAILABLE' });
      if (visiting.has(cursor)) throw membershipError(409, 'Collections cannot contain themselves or their ancestors.', { code: 'COLLECTION_CYCLE' });
      visiting.add(cursor);
      path.push(cursor);
      cursor = parents.get(cursor);
    }
    let depth = cursor === null ? 0 : depths.get(cursor);
    while (path.length) {
      if (++depth > MAX_COLLECTION_DEPTH) throw membershipError(409, `Collections support at most ${MAX_COLLECTION_DEPTH} levels.`, { code: 'COLLECTION_DEPTH_LIMIT' });
      depths.set(path.pop(), depth);
    }
  }
  return parents;
}

async function hierarchySnapshot(ownerId, session, { lock = false } = {}) {
  // Every structural writer touches this document before reading the graph.
  // Concurrent transactions therefore retry with the winning graph/ownership.
  const owner = lock
    ? await User.findOneAndUpdate({ _id: ownerId }, { $inc: { collection_tree_revision: 1 } }, { new: true, session }).select('collections').lean()
    : await User.findById(ownerId).select('collections').session(session).lean();
  if (!owner) throw membershipError(404, 'Studio owner not found.');
  const nodes = await Collection.find({ _id: { $in: owner.collections || [] } })
    .select('_id name parent_id hierarchy_version').session(session).lean();
  validateHierarchy(nodes);
  return nodes;
}

function requireNode(nodes, id) {
  const node = nodes.find(value => String(value._id) === String(id));
  if (!node) throw membershipError(404, 'Collection not found in this studio.');
  return node;
}

function validatePlacement(nodes, id, parent) {
  if (parent !== null) requireNode(nodes, parent);
  validateHierarchy([
    ...nodes.filter(node => String(node._id) !== String(id)),
    { _id: id, parent_id: parent },
  ]);
}

module.exports = { MAX_COLLECTION_DEPTH, parentId, moveInput, validateHierarchy, hierarchySnapshot, requireNode, validatePlacement };
