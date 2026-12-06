// controllers/screenController.js — Live lounge station lifecycle (start, extend, checkout -> ActivityLog + Socket + Web Push)
const Screen = require('../models/Screen');
const ActivityLog = require('../models/ActivityLog');
const { calculateSessionCost, getPlayersCount, normalizeModeName } = require('../config/pricing');
const { getIO } = require('../socket');
const { logAppEvent } = require('../utils/serviceLogger');
const { sendBackgroundPushNotification } = require('../utils/webPushService');

/**
 * Helper to generate the next sequential logId
 */
const getNextLogId = async () => {
  const lastLog = await ActivityLog.findOne().sort({ _id: -1 }).select('logId').lean();

  if (!lastLog || !lastLog.logId) {
    return 'LOG-1001';
  }

  const currentNum = parseInt(lastLog.logId.replace('LOG-', ''), 10);
  if (isNaN(currentNum)) {
    return 'LOG-1001';
  }

  return `LOG-${currentNum + 1}`;
};

/**
 * @desc    Get all screens with current status
 * @route   GET /api/screens
 */
const getScreens = async (req, res, next) => {
  try {
    const screens = await Screen.find({}).sort({ screenId: 1 });
    res.json(screens);
  } catch (error) {
    next(error);
  }
};

/**
 * @desc    Start a new session on a screen
 * @route   POST /api/screens/:id/start
 */
const startSession = async (req, res, next) => {
  try {
    const screenId = parseInt(req.params.id, 10);

    if (isNaN(screenId)) {
      return res.status(400).json({ error: 'Invalid screen ID' });
    }

    const screen = await Screen.findOne({ screenId });

    if (!screen) {
      return res.status(404).json({ error: 'Screen not found' });
    }

    if (screen.status === 'occupied') {
      return res.status(400).json({ error: 'Screen is already occupied' });
    }

    const { player, mode, playersCount, duration, cost } = req.body;
    const normalizedMode = normalizeModeName(mode);

    const startTime = new Date();
    const endTime = new Date(startTime.getTime() + duration * 60 * 1000);

    screen.status = 'occupied';
    screen.activeSession = {
      player: (player || '').trim() || 'Guest',
      mode: normalizedMode,
      playersCount: playersCount || getPlayersCount(normalizedMode),
      duration,
      estimatedCost: cost || calculateSessionCost(normalizedMode, duration, false),
      startTime: startTime.toISOString(),
      endTime: endTime.toISOString()
    };

    await screen.save();

    getIO().emit('screen_updated', screen);

    sendBackgroundPushNotification({
      title: `Session Started · ${screen.name}`,
      body: `${screen.activeSession.player} started ${duration}m (${normalizedMode}) on ${screen.name}.`,
      url: '/screens',
      tag: `session-start-${screenId}`,
    }).catch(() => {});

    logAppEvent({
      req,
      action: 'STATION_SESSION_STARTED',
      category: 'screens',
      severity: 'info',
      title: `Started session on ${screen.name} for ${screen.activeSession.player}`,
      details: `Mode: ${normalizedMode} · Duration: ${duration}m · Est: ₹${screen.activeSession.estimatedCost}`,
      targetId: `Screen-${screenId}`,
      targetModel: 'Screen',
    });

    res.json({
      message: 'Session started successfully',
      screen
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc    Extend an existing session
 * @route   POST /api/screens/:id/extend
 */
const extendSession = async (req, res, next) => {
  try {
    const screenId = parseInt(req.params.id, 10);
    const additionalMinutes = parseInt(req.body.additionalMinutes, 10) || 30;

    if (isNaN(screenId)) {
      return res.status(400).json({ error: 'Invalid screen ID' });
    }

    const screen = await Screen.findOne({ screenId });

    if (!screen) {
      return res.status(404).json({ error: 'Screen not found' });
    }

    if (screen.status !== 'occupied' || !screen.activeSession) {
      return res.status(400).json({ error: 'No active session to extend' });
    }

    const { mode } = screen.activeSession;
    const extensionCost = calculateSessionCost(mode, additionalMinutes, true);

    const currentEnd = new Date(screen.activeSession.endTime);
    const extendedEnd = new Date(currentEnd.getTime() + additionalMinutes * 60 * 1000);

    screen.activeSession.duration += additionalMinutes;
    screen.activeSession.endTime = extendedEnd.toISOString();
    screen.activeSession.estimatedCost = (screen.activeSession.estimatedCost || 0) + extensionCost;

    await screen.save();

    getIO().emit('screen_updated', screen);

    sendBackgroundPushNotification({
      title: `Session Extended · ${screen.name}`,
      body: `+${additionalMinutes}m added for ${screen.activeSession.player} on ${screen.name}.`,
      url: '/screens',
      tag: `session-ext-${screenId}`,
    }).catch(() => {});

    logAppEvent({
      req,
      action: 'STATION_SESSION_EXTENDED',
      category: 'screens',
      severity: 'info',
      title: `Extended ${screen.name} session by +${additionalMinutes}m (+₹${extensionCost})`,
      details: `Player: ${screen.activeSession.player} · Total Duration: ${screen.activeSession.duration}m`,
      targetId: `Screen-${screenId}`,
      targetModel: 'Screen',
    });

    res.json({
      message: 'Session extended successfully',
      screen
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc    Checkout a session and log the transaction
 * @route   POST /api/screens/:id/checkout
 */
const checkoutSession = async (req, res, next) => {
  try {
    const screenId = parseInt(req.params.id, 10);

    if (isNaN(screenId)) {
      return res.status(400).json({ error: 'Invalid screen ID' });
    }

    const screen = await Screen.findOne({ screenId });

    if (!screen) {
      return res.status(404).json({ error: 'Screen not found' });
    }

    if (screen.status !== 'occupied' || !screen.activeSession) {
      return res.status(400).json({ error: 'No active session to checkout' });
    }

    // Snapshot activeSession before clearing it on Screen so ActivityLog & Socket payload retain full session data
    const activeSessionData = screen.activeSession.toObject
      ? screen.activeSession.toObject()
      : { ...screen.activeSession };

    const { finalCost, paymentType, splitDetails } = req.body;

    let normalizedPayment = 'Cash';
    if (paymentType) {
      const lower = paymentType.toLowerCase();
      if (lower.includes('split')) {
        normalizedPayment = 'Split';
      } else if (lower.includes('upi') || lower.includes('gpay')) {
        normalizedPayment = 'UPI';
      } else if (lower.includes('card')) {
        normalizedPayment = 'Card';
      } else {
        normalizedPayment = paymentType;
      }
    }

    const finalAmount = finalCost !== undefined ? Number(finalCost) : Number(activeSessionData.estimatedCost);

    // Validate Split amounts if payment is Split
    let parsedSplitDetails = { cashAmount: 0, upiAmount: 0 };
    if (normalizedPayment === 'Split') {
      const cash = Number(splitDetails?.cashAmount || 0);
      const upi = Number(splitDetails?.upiAmount || 0);
      if (cash + upi !== finalAmount) {
        return res.status(400).json({ error: 'Split payment cash and UPI amounts must equal the total final cost.' });
      }
      parsedSplitDetails = { cashAmount: cash, upiAmount: upi };
    }

    const logId = await getNextLogId();

    const timeString = new Date().toLocaleTimeString('en-IN', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
      timeZone: 'Asia/Kolkata'
    });

    // Capture staff details from req.user securely via auth middleware
    const staffUser = req.user;
    const operatorName = staffUser ? (staffUser.name || staffUser.username) : 'System Staff';

    const logEntry = new ActivityLog({
      logId,
      player: activeSessionData.player,
      screen: `${screen.name} (${activeSessionData.mode})`,
      duration: `${activeSessionData.duration} Mins`,
      cost: finalAmount,
      payment: normalizedPayment,
      splitDetails: parsedSplitDetails,
      loggedBy: staffUser ? staffUser._id : null,
      operatorName,
      timestamp: new Date()
    });

    await logEntry.save();

    // Reset screen status
    screen.status = 'available';
    screen.activeSession = null;
    await screen.save();

    const formattedLog = {
      id: logId,
      player: activeSessionData.player,
      screen: `${screen.name} (${activeSessionData.mode})`,
      duration: `${activeSessionData.duration} Mins`,
      cost: finalAmount,
      payment: normalizedPayment,
      splitDetails: parsedSplitDetails,
      loggedBy: staffUser ? staffUser._id : null,
      operatorName,
      time: timeString
    };

    getIO().emit('screen_updated', screen);
    getIO().emit('log_added', formattedLog);

    sendBackgroundPushNotification({
      title: `${screen.name} Checked Out (${logId})`,
      body: `${activeSessionData.player} checked out · ₹${finalAmount} (${normalizedPayment}).`,
      url: '/logs',
      tag: `session-checkout-${screenId}`,
    }).catch(() => {});

    logAppEvent({
      req,
      action: 'STATION_SESSION_CHECKOUT',
      category: 'screens',
      severity: 'success',
      title: `Checked out ${screen.name} (${activeSessionData.player}) → ${logId}`,
      details: `Collected ₹${finalAmount} via ${normalizedPayment} · Duration: ${activeSessionData.duration}m (${activeSessionData.mode})`,
      targetId: logId,
      targetModel: 'ActivityLog',
      metadata: formattedLog,
    });

    res.json({
      message: 'Checkout completed successfully',
      screen,
      logEntry: formattedLog
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getScreens,
  startSession,
  extendSession,
  checkoutSession
};