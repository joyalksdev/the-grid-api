// backend/controllers/serviceLogController.js
const mongoose = require('mongoose');
const ServiceLog = require('../models/ServiceLog');
const Hardware = require('../models/HardwareDevice');
const User = require('../models/User');
const ActivityLog = require('../models/ActivityLog');
const Task = require('../models/Task');
const Booking = require('../models/Booking');
const Notification = require('../models/Notification');
const { getIO, getOnlineUserIds, getActiveSlotLocks } = require('../socket');
const { ensureDailyTaskRollover } = require('../jobs/taskScheduler');
const { logAppEvent } = require('../utils/serviceLogger');
const { version: APP_VERSION } = require('../package.json');

/**
 * @desc    Get all developer audit / activity / error logs with filtering
 * @route   GET /api/service-logs
 * @access  Private
 */
const getServiceLogs = async (req, res) => {
  try {
    const { status, category, severity, eventType, search, limit = 150 } = req.query;
    const query = {};

    if (status && status !== 'all') {
      query.status = status;
    }
    if (category && category !== 'all') {
      if (category === 'deletions') {
        query.$or = [
          { eventType: { $regex: /DELETED|ARCHIVED|REVOKED|RESET/i } },
          { severity: 'danger' },
        ];
      } else {
        query.category = category;
      }
    }
    if (severity && severity !== 'all') {
      query.severity = severity;
    }
    if (eventType && eventType !== 'all') {
      query.eventType = eventType.toUpperCase();
    }
    if (search && search.trim()) {
      const safe = search.trim().replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
      const regex = { $regex: safe, $options: 'i' };
      const searchClauses = [
        { tagId: regex },
        { eventType: regex },
        { issueDescription: regex },
        { actionTaken: regex },
        { actorName: regex },
        { targetId: regex },
      ];
      if (query.$or) {
        query.$and = [{ $or: query.$or }, { $or: searchClauses }];
        delete query.$or;
      } else {
        query.$or = searchClauses;
      }
    }

    const logs = await ServiceLog.find(query)
      .populate('device', 'name assetId category station status serialNumber')
      .populate('servicedBy', 'name username email photoUrl role')
      .sort({ createdAt: -1 })
      .limit(Math.min(Number(limit) || 150, 300))
      .lean();

    res.status(200).json(logs);
  } catch (error) {
    res.status(500).json({ message: error.message || 'Failed to fetch developer logs' });
  }
};

/**
 * @desc    Create a manual ServiceLog / Developer Note entry
 * @route   POST /api/service-logs
 * @access  Private
 */
const createServiceLog = async (req, res) => {
  try {
    const {
      device,
      tagId,
      eventType,
      category,
      severity,
      priority,
      issueDescription,
      actionTaken,
      cost,
      status,
      metadata,
    } = req.body;

    if (!issueDescription || !issueDescription.trim()) {
      return res.status(400).json({ message: 'Event description is required' });
    }

    let linkedDevice = null;
    if (device && mongoose.Types.ObjectId.isValid(device)) {
      linkedDevice = await Hardware.findById(device);
    }

    const resolvedTagId =
      (tagId && tagId.trim().toUpperCase()) ||
      linkedDevice?.assetId ||
      `DEV-${Math.floor(1000 + Math.random() * 9000)}`;

    const resolvedStatus = ['logged', 'reported', 'in_repair', 'resolved'].includes(status)
      ? status
      : 'logged';

    const actorHandle = req.user?.username
      ? `@${req.user.username}`
      : req.user?.name || 'Admin';

    const newLog = await ServiceLog.create({
      device: linkedDevice ? linkedDevice._id : null,
      tagId: resolvedTagId,
      eventType: (eventType || 'MANUAL_DEV_LOG').toUpperCase(),
      category: category || 'system',
      severity: severity || 'info',
      priority: priority || 'medium',
      issueDescription: issueDescription.trim(),
      actionTaken: actionTaken ? actionTaken.trim() : '',
      actorName: actorHandle,
      servicedBy: req.user?._id || null,
      metadata: metadata || {},
      cost: Number(cost) >= 0 ? Number(cost) : 0,
      status: resolvedStatus,
      resolvedAt: resolvedStatus === 'resolved' ? new Date() : null,
    });

    const populated = await ServiceLog.findById(newLog._id)
      .populate('device', 'name assetId category station status serialNumber')
      .populate('servicedBy', 'name username email photoUrl role')
      .lean();

    try {
      getIO().emit('service_log_created', populated);
    } catch (_) {}

    res.status(201).json(populated);
  } catch (error) {
    res.status(500).json({ message: error.message || 'Failed to create log entry' });
  }
};

/**
 * @desc    Capture frontend React ErrorBoundary crash, window.onerror, or unhandledrejection
 * @route   POST /api/service-logs/client-error
 * @access  Private (Any authenticated user / operator)
 */
const reportClientError = async (req, res) => {
  try {
    const {
      errorName,
      message,
      stack,
      componentStack,
      route,
      userAgent,
      source = 'react_error_boundary',
    } = req.body || {};

    if (!message) {
      return res.status(400).json({ message: 'Error message is required' });
    }

    const created = await logAppEvent({
      req,
      action:
        source === 'unhandledrejection'
          ? 'CLIENT_PROMISE_REJECTION'
          : source === 'window_onerror'
          ? 'CLIENT_RUNTIME_ERROR'
          : 'REACT_UI_CRASH',
      category: 'error',
      severity: 'critical',
      title: `Frontend Error (${errorName || 'Error'}): ${String(message).slice(0, 180)}`,
      details: `Route: ${route || 'Unknown'} · Source: ${source}`,
      targetId: route || '/',
      targetModel: 'ClientApp',
      metadata: {
        errorName: errorName || 'Error',
        message,
        route,
        source,
        userAgent,
        stack: stack ? String(stack).slice(0, 2000) : undefined,
        componentStack: componentStack
          ? String(componentStack).slice(0, 1500)
          : undefined,
      },
    });

    res.status(201).json({ ok: true, log: created });
  } catch (error) {
    res.status(500).json({ message: error.message || 'Failed to record client error' });
  }
};

/**
 * @desc    Update a ServiceLog entry (e.g., mark error resolved or add developer notes)
 * @route   PATCH /api/service-logs/:id
 * @access  Private
 */
const updateServiceLog = async (req, res) => {
  try {
    const log = await ServiceLog.findById(req.params.id);
    if (!log) {
      return res.status(404).json({ message: 'Log entry not found' });
    }

    const {
      tagId,
      category,
      severity,
      priority,
      issueDescription,
      actionTaken,
      cost,
      status,
    } = req.body;

    if (tagId !== undefined) log.tagId = String(tagId).trim().toUpperCase();
    if (category !== undefined) log.category = category;
    if (severity !== undefined) log.severity = severity;
    if (priority !== undefined) log.priority = priority;
    if (issueDescription !== undefined) log.issueDescription = issueDescription.trim();
    if (actionTaken !== undefined) log.actionTaken = actionTaken.trim();
    if (cost !== undefined) log.cost = Math.max(0, Number(cost) || 0);

    if (status && ['logged', 'reported', 'in_repair', 'resolved'].includes(status)) {
      const wasResolved = log.status === 'resolved';
      log.status = status;
      if (status === 'resolved' && !wasResolved) {
        log.resolvedAt = new Date();
      } else if (status !== 'resolved') {
        log.resolvedAt = null;
      }
    }

    await log.save();

    const populated = await ServiceLog.findById(log._id)
      .populate('device', 'name assetId category station status serialNumber')
      .populate('servicedBy', 'name username email photoUrl role')
      .lean();

    try {
      getIO().emit('service_log_updated', populated);
    } catch (_) {}

    res.status(200).json(populated);
  } catch (error) {
    res.status(500).json({ message: error.message || 'Failed to update log entry' });
  }
};

/**
 * @desc    Delete a single ServiceLog entry
 * @route   DELETE /api/service-logs/:id
 * @access  Private (Admin / Owner)
 */
const deleteServiceLog = async (req, res) => {
  try {
    const log = await ServiceLog.findById(req.params.id);
    if (!log) {
      return res.status(404).json({ message: 'Log entry not found' });
    }

    await log.deleteOne();

    try {
      getIO().emit('service_log_deleted', { id: req.params.id });
    } catch (_) {}

    res.status(200).json({ message: 'Log entry deleted', id: req.params.id });
  } catch (error) {
    res.status(500).json({ message: error.message || 'Failed to delete log entry' });
  }
};

/**
 * @desc    Clear resolved or old audit logs in bulk
 * @route   DELETE /api/service-logs/clear/:scope
 * @access  Private (Admin / Owner)
 */
const clearServiceLogs = async (req, res) => {
  try {
    const { scope } = req.params;
    let filter = {};
    if (scope === 'errors') {
      filter = { category: 'error' };
    } else if (scope === 'resolved') {
      filter = { status: 'resolved' };
    } else if (scope === 'info') {
      filter = { severity: 'info' };
    }

    const result = await ServiceLog.deleteMany(filter);

    try {
      getIO().emit('service_logs_cleared', { scope, deletedCount: result.deletedCount });
    } catch (_) {}

    res.status(200).json({
      message: `Cleared ${result.deletedCount || 0} log entries`,
      deletedCount: result.deletedCount || 0,
    });
  } catch (error) {
    res.status(500).json({ message: error.message || 'Failed to clear logs' });
  }
};

/**
 * @desc    Get Unified System Activity Stream & Runtime Diagnostics for Developer Tools
 * @route   GET /api/service-logs/telemetry
 * @access  Private (Admin / Owner)
 */
const getDeveloperTelemetry = async (req, res) => {
  try {
    const onlineIds = getOnlineUserIds();
    const activeSlotLocks = getActiveSlotLocks();

    const [
      onlineUsersDocs,
      recentlyActiveUsers,
      counts,
      severityCountsAgg,
    ] = await Promise.all([
      onlineIds.length > 0
        ? User.find({ _id: { $in: onlineIds } })
            .select('name username role photoUrl email lastActive lastLogin')
            .lean()
        : [],
      User.find({ lastActive: { $ne: null } })
        .select('name username role photoUrl lastActive lastLogin isActive isArchived')
        .sort({ lastActive: -1 })
        .limit(12)
        .lean(),
      Promise.all([
        User.countDocuments({}),
        ActivityLog.countDocuments({}),
        ServiceLog.countDocuments({}),
        Task.countDocuments({}),
        Booking.countDocuments({}),
        Hardware.countDocuments({}),
        Notification.countDocuments({}),
      ]),
      ServiceLog.aggregate([
        {
          $group: {
            _id: '$severity',
            count: { $sum: 1 },
          },
        },
      ]),
    ]);

    const severityBreakdown = {
      info: 0,
      success: 0,
      warning: 0,
      danger: 0,
      critical: 0,
    };
    severityCountsAgg.forEach((item) => {
      if (item._id && severityBreakdown[item._id] !== undefined) {
        severityBreakdown[item._id] = item.count;
      }
    });

    const mem = process.memoryUsage();

    res.status(200).json({
      runtime: {
        status: 'healthy',
        apiVersion: APP_VERSION,
        uptimeSeconds: Math.floor(process.uptime()),
        nodeVersion: process.version,
        mongoState:
          mongoose.connection.readyState === 1 ? 'connected' : 'connecting',
        memoryRssMb: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
        memoryHeapMb: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
        activeSocketUsersCount: onlineIds.length,
        activeSlotLocksCount: activeSlotLocks.length,
        serverTimeIST: new Date().toLocaleString('en-IN', {
          timeZone: 'Asia/Kolkata',
        }),
      },
      collections: {
        users: counts[0],
        sessionLogs: counts[1],
        serviceLogs: counts[2],
        tasks: counts[3],
        bookings: counts[4],
        hardware: counts[5],
        notifications: counts[6],
      },
      severityBreakdown,
      onlineUsers: onlineUsersDocs,
      recentlyActiveUsers: recentlyActiveUsers.filter(
        (u) => !['admin', 'owner'].includes(String(u.role || '').toLowerCase())
      ),
      activeSlotLocks,
    });
  } catch (error) {
    res.status(500).json({
      message: error.message || 'Failed to load developer telemetry',
    });
  }
};

/**
 * @desc    Trigger daily/weekly task rollover check manually from DevTools
 * @route   POST /api/service-logs/trigger-rollover
 * @access  Private (Admin / Owner)
 */
const triggerRolloverCheck = async (req, res) => {
  try {
    const modifiedCount = await ensureDailyTaskRollover();
    await logAppEvent({
      req,
      action: 'DEV_ROLLOVER_TRIGGERED',
      category: 'system',
      severity: 'info',
      title: `Developer triggered IST task rollover check (${modifiedCount} tasks updated)`,
      details: 'Manual cron verification from Developer Tools',
      targetModel: 'Task',
      metadata: { modifiedCount },
    });
    res.status(200).json({
      message: `Rollover check complete (${modifiedCount} task records updated)`,
      modifiedCount,
    });
  } catch (error) {
    res.status(500).json({ message: error.message || 'Rollover check failed' });
  }
};

module.exports = {
  getServiceLogs,
  createServiceLog,
  reportClientError,
  updateServiceLog,
  deleteServiceLog,
  clearServiceLogs,
  getDeveloperTelemetry,
  triggerRolloverCheck,
};
