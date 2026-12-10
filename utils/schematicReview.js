const { Schematic, Collection } = require('../controllers/schematics/methods/shared');
const { personalTransaction, personalReadTransaction } = require('./schematicPersonalState');
const { assignmentIds, touchTagIds, validateTagIds, tagError } = require('./studioTags');
const { objectId } = require('./collectionMembership');
const { parseCollectionIds, assertOwnedCollections } = require('./schematicWrites');
const { schematicDescription } = require('./schematicDescription');

function expectedVersion(value) {
  if (typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value)) value = Number(value);
  if (!Number.isSafeInteger(value) || value < 0 || value >= Number.MAX_SAFE_INTEGER)
    throw tagError(400, 'A valid schematic version is required.', 'SCHEMATIC_VERSION_INVALID');
  return value;
}
const versionOf = row => row.__v ?? 0;
const versionFilter = version => version === 0 ? { $or: [{ __v: 0 }, { __v: { $exists: false } }] } : { __v: version };
function assertVersion(row, version) {
  if (versionOf(row) !== version)
    throw tagError(409, 'This schematic changed. Load current details or reapply your edits.', 'SCHEMATIC_EDIT_CONFLICT');
}
function collectionIds(value) {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { throw tagError(400, 'Invalid collection baseline.', 'SCHEMATIC_MEMBERSHIP_INVALID'); }
  }
  if (!Array.isArray(value) || value.length > 1000)
    throw tagError(400, 'Invalid collection baseline.', 'SCHEMATIC_MEMBERSHIP_INVALID');
  return [...new Set(value.map(id => String(objectId(id))))].sort();
}
const sameIds = (a, b) => a.length === b.length && a.every((id, index) => id === b[index]);
async function memberships(context, id, session) {
  return Collection.find({ _id: { $in: context.owner.collections || [] }, schematics: id })
    .select('_id name').session(session).sort({ _id: 1 }).lean();
}
const publicCollections = rows => rows.map(row => ({ collection_id: String(row._id), collection_name: row.name }));

async function readMemberships(req) {
  const id = objectId(req.params.id);
  return personalReadTransaction(req, async (context, session) => {
    const asset = await Schematic.findOne({ _id: id, studio_id: context.studio._id }).select('_id __v').session(session).lean();
    if (!asset) throw tagError(404, 'Schematic not found.', 'SCHEMATIC_UNAVAILABLE');
    return { currentCollections: publicCollections(await memberships(context, id, session)), schematic_version: versionOf(asset) };
  });
}

async function updateReviewSchematic(req, res) {
  const id = objectId(req.params.id);
  const version = expectedVersion(req.body.expectedVersion);
  if (req.file || req.body.image || req.body.blurHash)
    throw tagError(400, 'Review supports metadata changes only.', 'SCHEMATIC_REVIEW_METADATA_ONLY');
  if (typeof req.body.schematicName !== 'string' || !req.body.schematicName.trim())
    throw tagError(400, 'Schematic name is required.', 'SCHEMATIC_NAME_INVALID');
  const changes = { name: req.body.schematicName.trim(), description: schematicDescription(req.body.description), tag_ids: assignmentIds(req.body) };
  const membershipKeys = ['expectedCollectionIds', 'updatedCollections', 'removedCollections'];
  const editingMembership = membershipKeys.some(key => Object.hasOwn(req.body, key));
  if (editingMembership && !membershipKeys.every(key => Object.hasOwn(req.body, key)))
    throw tagError(400, 'A complete collection baseline and delta are required.', 'SCHEMATIC_MEMBERSHIP_INVALID');
  const expected = editingMembership ? collectionIds(req.body.expectedCollectionIds) : [];
  const added = editingMembership ? parseCollectionIds(req.body.updatedCollections) : [];
  const removed = editingMembership ? parseCollectionIds(req.body.removedCollections) : [];
  if (added.length + removed.length > 1000 || added.some(id => removed.includes(id)))
    throw tagError(400, 'Invalid collection delta.', 'SCHEMATIC_MEMBERSHIP_INVALID');

  let saved;
  try { saved = await personalTransaction(req, async (context, session) => {
    if (!context.actor.permissions?.schematic?.edit_schematic)
      throw tagError(403, 'You do not have permission to edit schematics.', 'FORBIDDEN');
    const asset = await Schematic.findOne({ _id: id, studio_id: context.studio._id }).select('_id __v').session(session).lean();
    if (!asset) throw tagError(404, 'Schematic not found.', 'SCHEMATIC_UNAVAILABLE');
    assertVersion(asset, version);
    const current = await memberships(context, id, session);
    if (editingMembership) {
      if (!sameIds(current.map(row => String(row._id)).sort(), expected))
        throw tagError(409, 'Collection membership changed. Load current details or reapply your changes.', 'SCHEMATIC_MEMBERSHIP_CONFLICT');
      assertOwnedCollections(context.owner, added, removed);
      const available = await Collection.countDocuments({ _id: { $in: [...added, ...removed] } }).session(session);
      if (available !== new Set([...added, ...removed]).size)
        throw tagError(409, 'A selected collection is unavailable.', 'SCHEMATIC_MEMBERSHIP_CONFLICT');
    }
    await touchTagIds(context.studio._id, changes.tag_ids, session);
    const tags = await validateTagIds(context.studio._id, changes.tag_ids, session);
    const result = await Schematic.updateOne({ _id: id, studio_id: context.studio._id, ...versionFilter(version) },
      { $set: changes, $inc: { __v: 1 } }, { runValidators: true, session });
    if (!result.matchedCount) assertVersion({ __v: -1 }, version);
    if (removed.length) await Collection.updateMany({ _id: { $in: removed } }, { $pull: { schematics: id }, $set: { last_updated: new Date() } }, { session });
    if (added.length) await Collection.updateMany({ _id: { $in: added } }, { $addToSet: { schematics: id }, $set: { last_updated: new Date() } }, { session });
    const names = new Map(tags.map(tag => [String(tag._id), tag.name]));
    return { schematic_id: String(id), name: changes.name, description: changes.description,
      tag_ids: changes.tag_ids.map(String), tags: changes.tag_ids.map(tag => names.get(String(tag))),
      version: version + 1, currentCollections: publicCollections(await memberships(context, id, session)), warnings: [] };
  });
  } catch (error) {
    if (error.commitUncertain) { error.code = 'SCHEMATIC_SAVE_UNCERTAIN'; error.status = 503; }
    throw error;
  }
  return res.json(saved);
}

module.exports = { expectedVersion, versionOf, versionFilter, assertVersion, readMemberships, updateReviewSchematic };
