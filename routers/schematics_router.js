const express = require('express');
const { schematicUpload, uploadValidation, schematicHandler } = require('../middleware/schematicUpload');
const { body, check, validationResult } = require('express-validator');
const schematicsController = require('../controllers/schematics/schematicsController');

const router = express.Router();
router.use(require('./schematic_project_router'));
router.get('/upload-capabilities', (_req, res) => res.json({ review_contract_version: 1, max_file_bytes: Number(process.env.SCHEMATIC_MAX_FILE_BYTES || 10 * 1024 * 1024) }));
router.use(require('./schematic_personal_router'));
router.use(require('./schematic_bulk_router'));
router.post('/generate-metadata', require('../controllers/schematics/methods/generateMetadata').generateMetadata);

function handleValidationErrors(req, res, next) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    req.finishSchematicOperation?.();
    return res.status(400).json({ errors: errors.array() });
  }

  return next();
}

router.post(
  '/upload-fawe',
  schematicUpload,
  schematicHandler(schematicsController.uploadFawe),
);

router.post(
  '/upload',
  schematicUpload,
  uploadValidation,
  schematicHandler(schematicsController.uploadSchematic),
);

router.patch(
  '/:id',
  schematicUpload,
  [
    check('id').notEmpty().withMessage('ID parameter must not be empty!').escape(),
    body('schematicName').notEmpty().withMessage('Schematic name is required').if((_value, { req }) => !Object.hasOwn(req.body, 'expectedVersion')).escape(),
    body('blurHash').optional().escape(),
    body('blurHashWidth').optional().escape(),
    body('blurHashHeight').optional().escape(),
  ],
  handleValidationErrors,
  schematicHandler(schematicsController.updateSchematic),
);

router.get(
  '/',
  schematicsController.getAllSchematics,
);

router.get(
  '/tags',
  schematicsController.getAllTags,
);

router.get(
  '/:id/file',
  [
    check('id').notEmpty().withMessage('ID parameter must not be empty!').escape(),
  ],
  handleValidationErrors,
  schematicsController.getSchematicFile,
);

router.get(
  '/:id/fawe-string',
  [
    check('id').notEmpty().withMessage('ID parameter must not be empty!').escape(),
  ],
  handleValidationErrors,
  schematicsController.getSchematicFAWEString,
);

router.get(
  '/:id/collections',
  [
    check('id').notEmpty().withMessage('ID parameter must not be empty!').escape(),
  ],
  handleValidationErrors,
  schematicsController.getSchematicsCurrentCollections,
);

router.get(
  '/:id/image-url',
  [
    check('id').notEmpty().withMessage('ID parameter must not be empty!').escape(),
  ],
  handleValidationErrors,
  schematicsController.getSchematicImageUrl,
);

router.get(
  '/:id',
  [
    check('id').notEmpty().withMessage('Parameter for schematic not found').escape(),
  ],
  handleValidationErrors,
  schematicsController.getSchematic,
);

router.delete(
  '/:id',
  [
    check('id').notEmpty().withMessage('ID parameter must not be empty!').escape(),
  ],
  handleValidationErrors,
  schematicsController.removeSchematic,
);

module.exports = router;
