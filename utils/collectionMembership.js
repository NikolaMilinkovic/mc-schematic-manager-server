const mongoose = require('mongoose');
const { Collection, resolveStudioContext } = require('../controllers/schematics/methods/shared');

const MAX_MEMBERSHIP_CHANGES = 500;

function membershipError(status, message, details = {}) {
  return Object.assign(new Error(message), { status, ...details });
}

function objectId(value) {
  if (typeof value !== 'string' || !/^[a-f\d]{24}$/i.test(value)) {
    throw membershipError(400, 'Invalid schematic or collection ID.');
  }
  return new mongoose.Types.ObjectId(value);
}

function membershipDelta(body) {
  if (!body || Object.hasOwn(body, 'schematicIds') ||
      !Array.isArray(body.addedSchematicIds) || !Array.isArray(body.removedSchematicIds)) {
    throw membershipError(400, 'Reload this page before editing collection membership.', { code: 'COLLECTION_DELTA_REQUIRED' });
  }
  if (body.addedSchematicIds.length + body.removedSchematicIds.length > MAX_MEMBERSHIP_CHANGES) {
    throw membershipError(400, `Save at most ${MAX_MEMBERSHIP_CHANGES} membership changes at once.`);
  }
  const normalize = (values) => [...new Map(values.map(value => {
    const id = objectId(value);
    return [String(id), id];
  })).values()];
  const added = normalize(body.addedSchematicIds);
  const removed = normalize(body.removedSchematicIds);
  const removedSet = new Set(removed.map(String));
  if (added.some(id => removedSet.has(String(id)))) {
    throw membershipError(400, 'The same schematic cannot be added and removed in one save.');
  }
  return { added, removed };
}

async function editableCollection(req, id, { context, includeMembers = false, permission = 'edit_collection', fields, session } = {}) {
  const collectionId = objectId(id);
  if (!req.user) throw membershipError(401, 'Authentication required.');
  if (!req.user.permissions?.collection?.[permission]) {
    throw membershipError(403, `You do not have permission to ${permission === 'remove_collection' ? 'remove' : 'edit'} collections.`);
  }
  const resolved = context || await resolveStudioContext(req);
  const { ownerUser, studio } = resolved;
  if (!ownerUser || !studio) throw membershipError(404, 'Studio not found.');
  if (!(ownerUser.collections || []).some(ownedId => String(ownedId) === String(collectionId))) {
    throw membershipError(403, 'Collection not owned by this studio.');
  }
  const collection = await Collection.findById(collectionId).select(fields || (includeMembers ? '_id schematics' : '_id')).session(session ?? null).lean();
  if (!collection) throw membershipError(404, 'Collection not found.');
  return { ...resolved, collection };
}

function membershipFailure(res, error) {
  return res.status(error.status || 500).json({
    message: error.status ? error.message : 'Could not update collection membership. Reload to check the result before retrying.',
    ...(error.code && typeof error.code === 'string' ? { code: error.code } : {}),
    ...(error.invalidAddedSchematicIds ? { invalidAddedSchematicIds: error.invalidAddedSchematicIds } : {}),
  });
}

module.exports = { MAX_MEMBERSHIP_CHANGES, objectId, membershipDelta, membershipError, editableCollection, membershipFailure };
