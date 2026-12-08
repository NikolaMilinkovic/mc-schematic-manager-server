const express = require('express');
const { removeStudioMember, personalFailure } = require('../../utils/schematicPersonalState');
const router = express.Router();

router.post('/', async (req, res) => {
  try {
    await removeStudioMember(req, req.body?.customId);
    return res.status(200).json({ message: 'User successfully removed.' });
  } catch (error) {
    return personalFailure(res, error);
  }
});

module.exports = router;
