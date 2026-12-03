const express = require('express');
const uploadSchematic = require('../../../controllers/schematics/methods/uploadSchematic');
const { schematicUpload, uploadValidation, schematicHandler } = require('../../../middleware/schematicUpload');

const router = express.Router();
router.post('/', schematicUpload, uploadValidation, schematicHandler(uploadSchematic));
module.exports = router;
