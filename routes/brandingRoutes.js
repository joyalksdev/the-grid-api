// backend/routes/brandingRoutes.js
const express = require('express');
const router = express.Router();
const { protect, authorizeRoles } = require('../middleware/authMiddleware');
const brandUpload = require('../middleware/brandUpload');
const {
  getBranding,
  getDynamicManifest,
  updateBranding,
  saveBrandingPreset,
  applyBrandingPreset,
  deleteBrandingPreset,
} = require('../controllers/brandingController');

// Public GETs so Sign In, Onboarding, Reset Password & PWA Installers read live Logo, Favicon & Home Screen Icon
router.get('/', getBranding);
router.get('/manifest.webmanifest', getDynamicManifest);

// Admin / Owner only routes for uploading/editing Logo, Favicon, Home Screen App Icon & Occasion Presets
router.put(
  '/',
  protect,
  authorizeRoles('admin', 'owner'),
  brandUpload.fields([
    { name: 'logo', maxCount: 1 },
    { name: 'favicon', maxCount: 1 },
    { name: 'appIcon', maxCount: 1 },
  ]),
  updateBranding
);

router.post(
  '/presets',
  protect,
  authorizeRoles('admin', 'owner'),
  saveBrandingPreset
);

router.post(
  '/presets/:presetId/apply',
  protect,
  authorizeRoles('admin', 'owner'),
  applyBrandingPreset
);

router.delete(
  '/presets/:presetId',
  protect,
  authorizeRoles('admin', 'owner'),
  deleteBrandingPreset
);

module.exports = router;
