// backend/routes/serviceLogRoutes.js
const express = require('express');
const router = express.Router();
const {
  getServiceLogs,
  createServiceLog,
  reportClientError,
  updateServiceLog,
  deleteServiceLog,
  clearServiceLogs,
  getDeveloperTelemetry,
  triggerRolloverCheck,
} = require('../controllers/serviceLogController');
const { protect, authorizeRoles } = require('../middleware/authMiddleware');

router.use(protect);

// Client Error Catcher endpoint (any authenticated user/operator can report a crash)
router.post('/client-error', reportClientError);

// Developer Telemetry & Diagnostics (Admin / Owner)
router.get('/telemetry', authorizeRoles('admin', 'owner'), getDeveloperTelemetry);
router.post(
  '/trigger-rollover',
  authorizeRoles('admin', 'owner'),
  triggerRolloverCheck
);
router.delete(
  '/clear/:scope',
  authorizeRoles('admin', 'owner'),
  clearServiceLogs
);

// Developer Audit & Event Logs CRUD
router
  .route('/')
  .get(authorizeRoles('admin', 'owner'), getServiceLogs)
  .post(authorizeRoles('admin', 'owner'), createServiceLog);

router
  .route('/:id')
  .patch(authorizeRoles('admin', 'owner'), updateServiceLog)
  .put(authorizeRoles('admin', 'owner'), updateServiceLog)
  .delete(authorizeRoles('admin', 'owner'), deleteServiceLog);

module.exports = router;
