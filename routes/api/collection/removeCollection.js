const express = require('express');
const { removeFromCloudinary } = require('../../../services/cloudinary');
const Collection = require('../../../models/collection');
const User = require('../../../models/user');
const { editableCollection, membershipError } = require('../../../utils/collectionMembership');
const { tagTransaction } = require('../../../utils/studioTags');
const { hierarchySnapshot, requireNode } = require('../../../utils/collectionHierarchy');
const router = express.Router();
const { bumpLayout } = require('../../../utils/collectionOrdering');

router.post('/:id', async (req, res) => {
  try {
    const { collection, ownerUser } = await editableCollection(req, req.params.id, {
      permission: 'remove_collection', fields: '_id image',
    });
    const deleted = await tagTransaction(async session => {
      const nodes = await hierarchySnapshot(ownerUser._id, session, { lock: true });
      requireNode(nodes, collection._id);
      if (nodes.some(node => String(node.parent_id) === String(collection._id))) {
        throw membershipError(409, 'Move or remove child collections before deleting this collection.', { code: 'COLLECTION_HAS_CHILDREN' });
      }
      const removed = await Collection.findOneAndDelete({ _id: collection._id }, { session }).select('_id image').lean();
      if (!removed) throw membershipError(404, 'Collection not found.');
      await User.updateOne({ _id: ownerUser._id }, { $pull: { collections: collection._id } }, { session });
      await bumpLayout(ownerUser._id, session);
      return removed;
    });

    let cleanupWarning = false;
    if (deleted.image?.publicId) {
      try {
        await removeFromCloudinary(deleted.image.publicId);
      } catch (error) {
        cleanupWarning = true;
        console.error('Collection removed; image cleanup failed.', error.message);
      }
    }
    return res.status(200).json({
      message: cleanupWarning ? 'Collection removed; image cleanup needs attention.' : 'Collection removed successfully!',
      status: 200,
    });
  } catch (error) {
    return res.status(error.status || 500).json({
      message: error.status ? error.message : 'Could not remove collection. Reload to check the result before retrying.',
      ...(typeof error.code === 'string' ? { code: error.code } : {}),
    });
  }
});

module.exports = router;
