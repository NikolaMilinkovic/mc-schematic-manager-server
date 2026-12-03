const mongoose = require('mongoose');
const User = require('../models/user');
const StudioUser = require('../models/studioUser');

const summaryFields = { _id: 1, name: 1, tags: 1, tag_ids: 1, image: 1, blur_hash: 1 };
const summaryProjection = {
  ...summaryFields,
  schematicCount: { $size: { $ifNull: ['$schematics', []] } },
};

function collectionSummary(collection) {
  const summary = {};
  for (const field of Object.keys(summaryFields)) {
    if (collection[field] !== undefined) summary[field] = collection[field];
  }
  return { ...summary, schematicCount: (collection.schematics || []).length };
}

// Reading does not require permission to edit collections.
async function readableCollectionIds(req) {
  if (!req.user) throw Object.assign(new Error('Authentication required.'), { status: 401 });
  let ownerId = req.user._id;
  if (req.user.role === 'studio_user') {
    const member = await StudioUser.findById(req.user._id).select('parent_user_id').lean();
    ownerId = member?.parent_user_id;
  }
  const owner = ownerId && await User.findById(ownerId).select('collections').lean();
  if (!owner) throw Object.assign(new Error('User not found.'), { status: 401 });
  // Aggregations do not apply Mongoose's query casting.
  return (owner.collections || []).map(value => new mongoose.Types.ObjectId(String(value)));
}

module.exports = { summaryProjection, collectionSummary, readableCollectionIds };
