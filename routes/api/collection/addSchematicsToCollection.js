const express = require('express');
const { membershipDelta } = require('../../../utils/collectionMembership');
const {
  updateMembership,
  committed,
  bulkFailure,
} = require('../../../utils/schematicBulk');
const router = express.Router();

router.post('/:id', async (req, res) => {
  let ids = [];
  try {
    const { added, removed } = membershipDelta(req.body);
    ids = [...added, ...removed];
    const collectionId = await updateMembership(
      req,
      req.params.id,
      added,
      removed,
    );
    return res.json({
      ...committed(ids, 'Collection membership saved.'),
      collection_id: collectionId,
    });
  } catch (error) {
    return bulkFailure(res, error, ids);
  }
});

module.exports = router;
