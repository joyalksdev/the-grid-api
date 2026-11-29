// backend/utils/serviceLogger.js
const ServiceLog = require('../models/ServiceLog');
const { getIO } = require('../socket');

/**
 * Central Socket-Enabled Developer Audit & Event Logger Utility.
 * Records every critical app mutation, deletion, settings change, or uncaught error
 * into the `ServiceLog` collection and broadcasts `service_log_created` via Socket.IO in real time.
 *
 * @param {Object} options
 * @param {Object} [options.req] - Express request (automatically extracts req.user, IP, method, path)
 * @param {Object} [options.actor] - Explicit user object if req is not passed
 * @param {string} [options.action] - Event identifier e.g. 'LOG_DELETED', 'USER_ARCHIVED', 'BOOKING_REFUNDED', 'CLIENT_ERROR'
 * @param {string} [options.category] - 'logs' | 'users' | 'bookings' | 'tasks' | 'pricing' | 'games' | 'screens' | 'auth' | 'error' | 'system'
 * @param {string} [options.severity] - 'info' | 'warning' | 'danger' | 'critical' | 'success'
 * @param {string} options.title - Human-readable summary of what happened
 * @param {string} [options.details] - Detailed context (before/after values, reason, or stack summary)
 * @param {string} [options.targetId] - Affected document ID or code (e.g. 'LOG-104', '#GRID-882')
 * @param {string} [options.targetModel] - Affected collection/model name
 * @param {Object} [options.metadata] - Structured JSON snapshot (deleted record, payload diff, stack trace)
 */
const logAppEvent = async ({
  req = null,
  actor = null,
  action = 'APP_EVENT',
  category = 'system',
  severity = 'info',
  title = 'Application Event',
  details = '',
  targetId = null,
  targetModel = null,
  metadata = {},
} = {}) => {
  try {
    const user = actor || req?.user || null;
    const userId = user?._id || user?.id || null;
    const actorHandle = user?.username
      ? `@${user.username}`
      : user?.name || (req ? 'Anonymous / Public' : 'System');

    const normalizedEvent = String(action || 'APP_EVENT')
      .trim()
      .toUpperCase()
      .replace(/\s+/g, '_');

    const shortPrefix = normalizedEvent.split('_')[0].slice(0, 4) || 'EVT';
    const tagId = `${shortPrefix}-${Math.floor(1000 + Math.random() * 9000)}`;

    const priorityMap = {
      critical: 'critical',
      danger: 'high',
      warning: 'medium',
      success: 'low',
      info: 'low',
    };

    const enrichedMetadata = {
      ...metadata,
      ...(req
        ? {
            method: req.method,
            path: req.originalUrl || req.url,
            ip:
              req.headers?.['x-forwarded-for']?.split(',')[0]?.trim() ||
              req.ip ||
              undefined,
          }
        : {}),
    };

    const created = await ServiceLog.create({
      tagId,
      eventType: normalizedEvent,
      category,
      severity,
      priority: priorityMap[severity] || 'medium',
      issueDescription: String(title).trim(),
      actionTaken: String(details || '').trim(),
      actorName: actorHandle,
      servicedBy: userId,
      targetId: targetId ? String(targetId) : null,
      targetModel: targetModel ? String(targetModel) : null,
      metadata: enrichedMetadata,
      cost: 0,
      status: severity === 'critical' ? 'reported' : 'logged',
    });

    const populated = await ServiceLog.findById(created._id)
      .populate('servicedBy', 'name username email photoUrl role')
      .lean();

    try {
      const io = getIO();
      if (io) {
        io.emit('service_log_created', populated);
      }
    } catch (_) {
      // Socket not yet initialized
    }

    return populated;
  } catch (err) {
    console.error('[serviceLogger] Failed to record app event:', err.message);
    return null;
  }
};

module.exports = {
  logAppEvent,
};
