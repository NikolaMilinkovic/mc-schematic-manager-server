const express = require('express');
const multer = require('multer');
const Collection = require('../../../models/collection');
const { editableCollection, membershipFailure, membershipError, objectId } = require('../../../utils/collectionMembership');

const router = express.Router();
router.post('/:id', multer().none(), async (req, res) => {
  try {
    const schematicId = objectId(req.params.id);
    const { collection } = await editableCollection(req, req.body?.collectionId);
    const result = await Collection.updateOne({ _id: collection._id }, {
      $pull: { schematics: schematicId }, $set: { last_updated: new Date() },
    });
    if (!result.matchedCount) throw membershipError(404, 'Collection not found.');
    return res.status(200).json({ message: 'Schematic removed from collection successfully.', status: 200 });
  } catch (error) {
    return membershipFailure(res, error);
  }
});
module.exports = router;
