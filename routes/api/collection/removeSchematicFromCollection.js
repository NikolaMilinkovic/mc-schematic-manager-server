const express = require('express');
const multer = require('multer');
const { objectId } = require('../../../utils/collectionMembership');
const {
  updateMembership,
  committed,
  bulkFailure,
} = require('../../../utils/schematicBulk');
const router = express.Router();
router.post('/:id', multer().none(), async (req, res) => {
  let ids = [];
  try {
    ids = [objectId(req.params.id)];
    await updateMembership(req, req.body?.collectionId, [], ids);
    return res.json({
      ...committed(ids, 'Schematic removed from collection.'),
      status: 200,
    });
  } catch (error) {
    return bulkFailure(res, error, ids);
  }
});
module.exports = router;
