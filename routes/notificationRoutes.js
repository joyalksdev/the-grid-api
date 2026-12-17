// backend/routes/notificationRoutes.js
const express = require('express');
const router = express.Router();
const { protect, authorizeRoles } = require('../middleware/authMiddleware');
const {
  getNotifications,
  createNotification,
  markNotificationRead,
  markAllNotificationsRead,
  acknowledgeNotification,
  deleteNotification,
  getPushPublicKey,
  subscribePush,
  unsubscribePush,
  sendTestPush,
} = require('../controllers/notificationController');

router.use(protect);

router.get('/push-key', getPushPublicKey);
router.post('/push-subscribe', subscribePush);
router.post('/push-unsubscribe', unsubscribePush);
router.post('/test-push', sendTestPush);

router.get('/', getNotifications);
router.post('/', authorizeRoles('admin', 'owner'), createNotification);
router.patch('/read-all', markAllNotificationsRead);
router.patch('/:id/read', markNotificationRead);
router.patch('/:id/acknowledge', acknowledgeNotification);
router.delete('/:id', authorizeRoles('admin', 'owner'), deleteNotification);

module.exports = router;
