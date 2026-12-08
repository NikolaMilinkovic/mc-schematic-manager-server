const Collection = require('../models/collection');
const User = require('../models/user');
const { objectId, membershipError } = require('./collectionMembership');
const {
  hierarchySnapshot,
  requireNode,
  validatePlacement,
  parentId,
} = require('./collectionHierarchy');

const collator = new Intl.Collator('en', {
  numeric: true,
  sensitivity: 'base',
});
const sameId = (a, b) => String(a ?? '') === String(b ?? '');
const alphabetical = (a, b) =>
  collator.compare(a.name, b.name) ||
  String(a._id).localeCompare(String(b._id));
const mode = (value) => (value === 'manual' ? 'manual' : 'alphabetical');

function sortMode(nodes, owner, parent) {
  return mode(
    parent == null
      ? owner.root_collection_sort_mode
      : requireNode(nodes, parent).child_sort_mode,
  );
}

function orderedChildren(nodes, parent, sorting = 'alphabetical') {
  return nodes
    .filter((node) => sameId(node.parent_id, parent))
    .sort(
      (a, b) =>
        Number(b.is_pinned === true) - Number(a.is_pinned === true) ||
        (sorting === 'manual'
          ? (a.sort_order ?? Infinity) - (b.sort_order ?? Infinity)
          : 0) || alphabetical(a, b),
    );
}

async function layoutOwner(ownerId, session) {
  return User.findById(ownerId)
    .select('collection_layout_revision root_collection_sort_mode')
    .session(session)
    .lean();
}

async function layoutSnapshot(ownerId, session, lock = false) {
  const nodes = await hierarchySnapshot(ownerId, session, { lock });
  const owner = await layoutOwner(ownerId, session);
  return { nodes, owner, version: owner.collection_layout_revision ?? 0 };
}

async function bumpLayout(ownerId, session) {
  await User.updateOne(
    { _id: ownerId },
    { $inc: { collection_layout_revision: 1 } },
    { session },
  );
}

async function writeRanks(nodes, session) {
  if (nodes.length)
    await Collection.bulkWrite(
      nodes.map((node, index) => ({
        updateOne: {
          filter: { _id: node._id },
          update: { $set: { sort_order: index } },
        },
      })),
      { session },
    );
}

async function setMode(ownerId, parent, sorting, session) {
  if (parent == null)
    await User.updateOne(
      { _id: ownerId },
      { $set: { root_collection_sort_mode: sorting } },
      { session },
    );
  else
    await Collection.updateOne(
      { _id: parent },
      { $set: { child_sort_mode: sorting } },
      { session },
    );
}

function requireVersion(value, current) {
  if (!Number.isSafeInteger(value) || value < 0)
    throw membershipError(
      400,
      'Reload the collection tree before organizing collections.',
    );
  if (value !== current)
    throw membershipError(
      409,
      'Collection order changed. Reload the tree and choose the placement again.',
      { code: 'COLLECTION_LAYOUT_CONFLICT' },
    );
}

function placementInput(body) {
  if (!body || !Object.hasOwn(body, 'parent_id'))
    throw membershipError(400, 'Choose a destination collection.');
  const parent = parentId(body.parent_id);
  const placement = body.placement;
  if (!placement || !['auto', 'before', 'end'].includes(placement.type))
    throw membershipError(400, 'Choose a valid collection placement.');
  const before =
    placement.type === 'before' ? objectId(placement.collection_id) : null;
  if (placement.type !== 'before' && Object.hasOwn(placement, 'collection_id'))
    throw membershipError(400, 'This placement does not accept an anchor.');
  if (!Number.isSafeInteger(body.layout_version) || body.layout_version < 0)
    throw membershipError(
      400,
      'Reload the collection tree before organizing collections.',
    );
  return {
    parent,
    placement: { type: placement.type, before },
    layoutVersion: body.layout_version,
  };
}

async function placeCollection(
  ownerId,
  id,
  { parent, placement, layoutVersion, nodeVersion },
  session,
) {
  const { nodes, owner, version } = await layoutSnapshot(
    ownerId,
    session,
    true,
  );
  if (layoutVersion !== undefined) requireVersion(layoutVersion, version);
  const node = requireNode(nodes, id);
  if (
    nodeVersion !== undefined &&
    (node.hierarchy_version ?? 0) !== nodeVersion
  )
    throw membershipError(
      409,
      'This collection moved. Reload the tree and choose its parent again.',
      { code: 'COLLECTION_MOVE_CONFLICT' },
    );
  validatePlacement(nodes, id, parent);
  const sameParent = sameId(node.parent_id, parent);
  const unchanged = () => ({
    collection: node,
    layout_version: version,
    changed: false,
  });
  // A parent-only request must never turn an unchanged destination into a reorder.
  if (sameParent && placement.type === 'auto') return unchanged();
  const destinationMode = sortMode(nodes, owner, parent);
  const sourceMode = sortMode(nodes, owner, node.parent_id);
  const previous = orderedChildren(nodes, parent, destinationMode);
  const destination = previous.filter((value) => !sameId(value._id, id));
  let index = destination.length;
  if (placement.type === 'before') {
    index = destination.findIndex((value) =>
      sameId(value._id, placement.before),
    );
    if (index < 0)
      throw membershipError(
        409,
        'The placement target is unavailable in this collection. Reload the tree.',
        { code: 'COLLECTION_LAYOUT_CONFLICT' },
      );
  }
  destination.splice(index, 0, node);
  if (placement.type !== 'auto' && destination.some((value, i) =>
    i > 0 && value.is_pinned === true && destination[i - 1].is_pinned !== true,
  ))
    throw membershipError(400, 'Pinned collections must stay above unpinned collections.');
  if (
    sameParent &&
    destination.every((value, i) => sameId(value._id, previous[i]?._id))
  )
    return unchanged();
  const manual = placement.type !== 'auto' || destinationMode === 'manual';
  await Collection.updateOne(
    { _id: id },
    {
      $set: { parent_id: parent, last_updated: new Date() },
      ...(!sameParent ? { $inc: { hierarchy_version: 1 } } : {}),
      ...(!manual ? { $unset: { sort_order: '' } } : {}),
    },
    { session },
  );
  if (manual) {
    await writeRanks(destination, session);
    await setMode(ownerId, parent, 'manual', session);
  }
  if (!sameParent && sourceMode === 'manual')
    await writeRanks(
      orderedChildren(nodes, node.parent_id, sourceMode).filter(
        (value) => !sameId(value._id, id),
      ),
      session,
    );
  await bumpLayout(ownerId, session);
  const collection = await Collection.findById(id)
    .select('_id name parent_id hierarchy_version sort_order child_sort_mode is_pinned')
    .session(session)
    .lean();
  return { collection, layout_version: version + 1, changed: true };
}

async function resetOrder(ownerId, parent, expectedVersion, session) {
  const { nodes, owner, version } = await layoutSnapshot(
    ownerId,
    session,
    true,
  );
  requireVersion(expectedVersion, version);
  if (parent != null) requireNode(nodes, parent);
  if (sortMode(nodes, owner, parent) === 'alphabetical')
    return { layout_version: version, changed: false };
  const ids = orderedChildren(nodes, parent).map((node) => node._id);
  if (ids.length)
    await Collection.updateMany(
      { _id: { $in: ids } },
      { $unset: { sort_order: '' } },
      { session },
    );
  await setMode(ownerId, parent, 'alphabetical', session);
  await bumpLayout(ownerId, session);
  return { layout_version: version + 1, changed: true };
}

async function setPinned(ownerId, id, pinned, expectedVersion, session) {
  if (typeof pinned !== 'boolean')
    throw membershipError(400, 'Choose whether to pin the collection.');
  const { nodes, version } = await layoutSnapshot(ownerId, session, true);
  requireVersion(expectedVersion, version);
  const node = requireNode(nodes, id);
  if ((node.is_pinned === true) === pinned)
    return { layout_version: version, changed: false };
  await Collection.updateOne(
    { _id: id },
    { $set: { is_pinned: pinned } },
    { session },
  );
  await bumpLayout(ownerId, session);
  return { layout_version: version + 1, changed: true };
}

// Called by creation after the existing hierarchy snapshot has acquired the guard.
async function newCollectionOrder(ownerId, nodes, parent, session) {
  const owner = await layoutOwner(ownerId, session);
  if (sortMode(nodes, owner, parent) !== 'manual') return {};
  const children = orderedChildren(nodes, parent, 'manual');
  await writeRanks(children, session);
  return { sort_order: children.length };
}

module.exports = {
  alphabetical,
  orderedChildren,
  layoutSnapshot,
  bumpLayout,
  placementInput,
  placeCollection,
  resetOrder,
  setPinned,
  newCollectionOrder,
};
