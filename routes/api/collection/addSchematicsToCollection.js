const express = require('express');
const Schematic = require('../../../models/schematic');
const Collection = require('../../../models/collection');
const { membershipDelta, editableCollection, membershipFailure, membershipError } = require('../../../utils/collectionMembership');

const router = express.Router();

router.post('/:id', async (req, res) => {
  try {
    const { added, removed } = membershipDelta(req.body);
    const { collection, studio } = await editableCollection(req, req.params.id);
    if (added.length) {
      const available = await Schematic.find({ studio_id: studio._id, _id: { $in: added } }).select('_id').lean();
      const availableIds = new Set(available.map(item => String(item._id)));
      const invalidAddedSchematicIds = added.map(String).filter(id => !availableIds.has(id));
      if (invalidAddedSchematicIds.length) {
        throw membershipError(409, 'Some selected schematics are no longer available. Other changes have been kept; review and save again.', {
          code: 'COLLECTION_ADDITIONS_UNAVAILABLE', invalidAddedSchematicIds,
        });
      }
    }
    if (added.length || removed.length) {
      // Both sets operate on the array at commit time in one document write.
      // IDs are explicitly BSON values because Mongoose does not cast pipelines.
      const result = await Collection.updateOne({ _id: collection._id }, [{ $set: {
        schematics: { $setUnion: [{ $setDifference: [{ $ifNull: ['$schematics', []] }, removed] }, added] },
        last_updated: '$$NOW',
      } }]);
      if (!result.matchedCount) throw membershipError(404, 'Collection not found.');
    }
    return res.status(200).json({ message: 'Collection membership saved.', collection_id: collection._id });
  } catch (error) {
    return membershipFailure(res, error);
  }
});

module.exports = router;
