const router = require('express').Router();
const { assignSchematics, assignmentFailure } = require('../utils/schematicProjects');

router.put('/projects', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  try { return res.json(await assignSchematics(req)); }
  catch (error) { return assignmentFailure(res, error); }
});
router.put('/:id/project', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  try { return res.json(await assignSchematics(req, req.params.id)); }
  catch (error) { return assignmentFailure(res, error); }
});

module.exports = router;
