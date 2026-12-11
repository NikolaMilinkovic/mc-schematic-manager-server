const express = require('express');
const { platformCapabilities } = require('../utils/platformContracts');

const router = express.Router();

router.get('/capabilities', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!req.user) return res.status(401).json({ message: 'Authentication required.' });
  try {
    return res.json(platformCapabilities(process.env, req.app.locals.projectCatalog));
  } catch {
    return res.status(503).json({ code: 'PLATFORM_CONFIG_INVALID', message: 'Platform configuration is unavailable.' });
  }
});

module.exports = router;
