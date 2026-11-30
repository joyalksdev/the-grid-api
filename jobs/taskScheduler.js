// backend/jobs/taskScheduler.js
const cron = require('node-cron');
const Task = require('../models/Task');
const Booking = require('../models/Booking');
const Screen = require('../models/Screen');
const { getIO, releaseSlotLock } = require('../socket');
const { sendBackgroundPushNotification } = require('../utils/webPushService');

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000; // UTC+5:30

// In-memory trackers for background push alerts on active console sessions
const pushedFiveMinWarnings = new Set();
const pushedTimeUpAlerts = new Set();

/**
 * Returns the exact UTC Date corresponding to 00:00:00.000 today in Asia/Kolkata (IST),
 * regardless of the host server's OS timezone (UTC on Render/Railway/Vercel).
 */
function getStartOfTodayIST(now = new Date()) {
  const istTime = new Date(now.getTime() + IST_OFFSET_MS);
  istTime.setUTCHours(0, 0, 0, 0);
  return new Date(istTime.getTime() - IST_OFFSET_MS);
}

/**
 * Returns the day of the week (0 = Sunday ... 6 = Saturday) in Asia/Kolkata (IST).
 */
function getCurrentDayOfWeekIST(now = new Date()) {
  const istTime = new Date(now.getTime() + IST_OFFSET_MS);
  return istTime.getUTCDay();
}

/**
 * Idempotent daily & weekly task rollover & 24-hour cleanup:
 * 1. Resets any 'daily' or 'weekly' tasks completed before today's IST midnight back to 'pending'.
 * 2. Flags any 'daily' tasks still pending from before today's IST midnight as overdue.
 * 3. Cleans up 'regular' or 'scheduled' tasks that were completed >24 hours ago.
 *
 * Safe to run at midnight via cron, on server startup, and lazily on GET /api/tasks.
 */
async function ensureDailyTaskRollover() {
  const now = new Date();
  const startOfTodayIST = getStartOfTodayIST(now);
  const twentyFourHoursAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);

  // 1. Flag uncompleted pending daily tasks from previous days as overdue
  const overdueRes = await Task.updateMany(
    {
      $or: [{ taskType: 'daily' }, { taskType: { $exists: false } }],
      status: 'pending',
      isOverdue: { $ne: true },
      $and: [
        {
          $or: [
            { lastResetAt: { $lt: startOfTodayIST } },
            { lastResetAt: { $exists: false }, createdAt: { $lt: startOfTodayIST } },
          ],
        },
      ],
    },
    {
      $set: {
        isOverdue: true,
        priority: 'urgent',
        lastResetAt: now,
      },
    }
  );

  // 2. Reset daily AND weekly tasks that were completed before today's IST midnight (or >24h ago)
  // For weekly tasks, resetting after the day passes guarantees they are fresh for the next week.
  const resetRes = await Task.updateMany(
    {
      $or: [{ taskType: 'daily' }, { taskType: 'weekly' }, { taskType: { $exists: false } }],
      status: { $in: ['completed', 'verified'] },
      $and: [
        {
          $or: [
            { completedAt: { $lt: startOfTodayIST } },
            { completedAt: { $lte: twentyFourHoursAgo } },
            { completedAt: null, updatedAt: { $lt: startOfTodayIST } },
            { completedAt: { $exists: false }, updatedAt: { $lt: startOfTodayIST } },
          ],
        },
      ],
    },
    {
      $set: {
        status: 'pending',
        completedBy: null,
        completedAt: null,
        isOverdue: false,
        lastResetAt: now,
      },
    }
  );

  // 3. Auto-clear one-off regular/scheduled tasks that were completed over 24 hours ago
  const clearedOneOffs = await Task.deleteMany({
    taskType: { $in: ['regular', 'scheduled'] },
    status: { $in: ['completed', 'verified'] },
    $or: [
      { completedAt: { $ne: null, $lte: twentyFourHoursAgo } },
      { completedAt: null, updatedAt: { $lte: twentyFourHoursAgo } },
    ],
  });

  const modifiedTotal =
    (overdueRes.modifiedCount || 0) +
    (resetRes.modifiedCount || 0) +
    (clearedOneOffs.deletedCount || 0);

  if (modifiedTotal > 0) {
    try {
      const io = getIO();
      if (io) io.emit('tasks_rolled_over');
    } catch (_) {}
    console.log(
      `✅ Daily task rollover applied (reset: ${resetRes.modifiedCount || 0}, overdue: ${
        overdueRes.modifiedCount || 0
      }, archived 24h one-offs: ${clearedOneOffs.deletedCount || 0})`
    );
  }

  return modifiedTotal;
}

const initTaskScheduler = () => {
  console.log('⏰ Task scheduler initialized');

  // Run an immediate catch-up check on server startup in case server slept through midnight
  ensureDailyTaskRollover().catch((err) =>
    console.error('Startup task rollover check error:', err.message)
  );

  // 1. Midnight Rollover (00:00 every day IST) + hourly catch-up check
  cron.schedule(
    '0 * * * *',
    async () => {
      try {
        await ensureDailyTaskRollover();
      } catch (error) {
        console.error('Error during task rollover check:', error);
      }
    },
    {
      timezone: 'Asia/Kolkata',
    }
  );

  // 2. Minute Check for Scheduled Task Timers
  cron.schedule(
    '* * * * *',
    async () => {
      try {
        const now = new Date();

        const dueScheduledTasks = await Task.find({
          taskType: 'scheduled',
          status: 'pending',
          isNotified: false,
          scheduledFor: { $lte: now },
        }).populate('assignedTo', 'name username role');

        for (const task of dueScheduledTasks) {
          task.isNotified = true;
          await task.save();

          try {
            const io = getIO();
            if (io) {
              io.emit('scheduled_task_due', {
                taskId: task._id,
                title: task.title,
                description: task.description,
                assignedTo: task.assignedTo,
                priority: task.priority,
                scheduledFor: task.scheduledFor,
              });
            }
          } catch (_) {}

          sendBackgroundPushNotification({
            title: `Scheduled Task Due · ${task.title}`,
            body: task.description || 'A scheduled floor task is now due.',
            url: '/tasks',
            tag: `task-due-${task._id}`,
            priority: task.priority === 'urgent' ? 'critical' : 'important',
          }).catch(() => {});
        }
      } catch (error) {
        console.error('Error checking scheduled task timers:', error);
      }
    },
    {
      timezone: 'Asia/Kolkata',
    }
  );

  // 3. Minute Check for Expired Pending Bookings (Auto-release after 15 mins)
  cron.schedule(
    '* * * * *',
    async () => {
      try {
        const cutoff = new Date(Date.now() - 15 * 60 * 1000);
        const expiredPending = await Booking.find({
          status: 'pending',
          $or: [
            { expiresAt: { $ne: null, $lte: new Date() } },
            { createdAt: { $lte: cutoff } },
          ],
        });

        if (expiredPending.length > 0) {
          for (const b of expiredPending) {
            await Booking.findByIdAndDelete(b._id);
            const scrCode = b.station
              ? `Screen${(b.station.match(/(\d+)/) || [null, '1'])[1]}`
              : 'Screen1';
            releaseSlotLock(scrCode, b.date, b.startTime);
          }

          try {
            const io = getIO();
            if (io) {
              io.emit('booking_deleted', {
                message: 'Expired pending bookings auto-released',
              });
              io.emit('slot_unlocked');
            }
          } catch (_) {}

          console.log(
            `🧹 Auto-released ${expiredPending.length} expired pending bookings`
          );
        }
      } catch (error) {
        console.error(
          'Error auto-releasing expired pending bookings:',
          error.message
        );
      }
    },
    {
      timezone: 'Asia/Kolkata',
    }
  );

  // 4. Every 30s Check for Active Station Session Ending Warnings (5m left) & Time-Up Push Alerts
  // Ensures iOS & Android devices receive push notifications even when the app is completely closed
  setInterval(async () => {
    try {
      const occupiedScreens = await Screen.find({
        status: 'occupied',
        'activeSession.endTime': { $ne: null },
      }).lean();

      const nowMs = Date.now();
      const FIVE_MINS_MS = 5 * 60 * 1000;

      for (const scr of occupiedScreens) {
        const endMs = new Date(scr.activeSession.endTime).getTime();
        if (isNaN(endMs)) continue;

        const remainingMs = endMs - nowMs;
        const player = scr.activeSession.player || 'Player';
        const sessionKey = `${scr.screenId || scr._id}_${endMs}`;

        // 5-Minute Warning Push
        if (
          remainingMs > 0 &&
          remainingMs <= FIVE_MINS_MS &&
          !pushedFiveMinWarnings.has(sessionKey)
        ) {
          pushedFiveMinWarnings.add(sessionKey);
          sendBackgroundPushNotification({
            title: `Ending Soon · ${scr.name}`,
            body: `${player}'s session on ${scr.name} has 5 minutes remaining.`,
            url: '/screens',
            tag: `warn-${sessionKey}`,
            priority: 'important',
          }).catch(() => {});
        }

        // Time-Up Checkout Push
        if (remainingMs <= 0 && !pushedTimeUpAlerts.has(sessionKey)) {
          pushedTimeUpAlerts.add(sessionKey);
          sendBackgroundPushNotification({
            title: `Time Up · ${scr.name}`,
            body: `${player}'s session on ${scr.name} has finished and is ready for checkout.`,
            url: '/screens',
            tag: `timeup-${sessionKey}`,
            priority: 'critical',
          }).catch(() => {});
        }
      }
    } catch (_) {}
  }, 30000);
};

module.exports = initTaskScheduler;
module.exports.ensureDailyTaskRollover = ensureDailyTaskRollover;
module.exports.getCurrentDayOfWeekIST = getCurrentDayOfWeekIST;
