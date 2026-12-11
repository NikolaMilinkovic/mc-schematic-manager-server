const router = require('express').Router();
const service = require('../utils/projectService');
const { projectCatalogAvailable } = require('../utils/projectReadiness');

router.use((req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  if (!req.user) return res.status(401).json({ message: 'Authentication required.' });
  if (!projectCatalogAvailable(req.app.locals.projectCatalog)) {
    return res.status(503).json({ code: 'PROJECT_CATALOG_UNAVAILABLE', message: 'Project catalog is unavailable.' });
  }
  next();
});

function handle(work, status = 200) {
  return async (req, res) => {
    try { return res.status(status).json(await work(req)); }
    catch (error) { return service.projectFailure(res, error); }
  };
}

router.get('/', handle(service.listProjects));
router.post('/', handle(service.createProject, 201));
router.put('/member-permissions/:id', handle(req => service.setMemberProjectPermissions(req, req.params.id)));
router.get('/:id', handle(req => service.getProject(req, req.params.id)));
router.patch('/:id', handle(req => service.updateProject(req, req.params.id)));
router.delete('/:id', handle(req => service.deleteProject(req, req.params.id)));

module.exports = router;
