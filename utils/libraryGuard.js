const User = require('../models/user');

// Hierarchy and schematic-reference writers acquire this first in their DB
// transaction. The shared write coordinates separate API processes too.
async function lockLibrary(ownerId, session) {
  const owner = await User.findOneAndUpdate(
    { _id: ownerId },
    { $inc: { collection_tree_revision: 1 } },
    { new: true, session },
  )
    .select('_id collections')
    .lean();
  if (!owner)
    throw Object.assign(new Error('Studio owner not found.'), { status: 404 });
  return owner;
}

module.exports = { lockLibrary };
