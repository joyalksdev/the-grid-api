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
 * Helper to normalize payment type labels consistently across prepay & checkout
 */
const normalizePaymentType = (paymentType) => {
  if (!paymentType) return 'Cash';
  const lower = String(paymentType).toLowerCase();
  if (lower.includes('split')) return 'Split';
  if (lower.includes('upi') || lower.includes('gpay')) return 'UPI';
  if (lower.includes('card')) return 'Card';
  return 'Cash';
};

/**
 * Helper to parse and validate split breakdown when paymentType is 'Split'
 */
const parseSplitBreakdown = (normalizedPayment, splitDetails, totalAmount) => {
  if (normalizedPayment !== 'Split') {
    return { valid: true, splitDetails: { cashAmount: 0, upiAmount: 0 } };
  }
  const cash = Number(splitDetails?.cashAmount || 0);
  const upi = Number(splitDetails?.upiAmount || 0);
  if (!Number.isFinite(cash) || !Number.isFinite(upi) || cash < 0 || upi < 0 || cash + upi !== totalAmount) {
    return {
      valid: false,
      error: 'Split payment cash and UPI amounts must equal the total final cost.'
    };
  }
  return { valid: true, splitDetails: { cashAmount: cash, upiAmount: upi } };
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

    const { player, mode, playersCount, duration, cost, earlyPayment } = req.body;
    const normalizedMode = normalizeModeName(mode);
    const parsedDuration = Number(duration) || 30;
    const estimatedCost = cost !== undefined ? Number(cost) : calculateSessionCost(normalizedMode, parsedDuration, false);

    let prepaidFields = {
      isPrepaid: false,
      paidAmount: 0,
      discountAmount: 0,
      paymentType: null,
      splitDetails: { cashAmount: 0, upiAmount: 0 },
      paidAt: null
    };

    if (earlyPayment && earlyPayment.isPrepaid) {
      const paidAmount = Number(earlyPayment.paidAmount);
      if (!Number.isFinite(paidAmount) || paidAmount < 0) {
        return res.status(400).json({ error: 'Invalid early payment amount' });
      }
      const normalizedPay = normalizePaymentType(earlyPayment.paymentType);
      const splitCheck = parseSplitBreakdown(normalizedPay, earlyPayment.splitDetails, paidAmount);
      if (!splitCheck.valid) {
        return res.status(400).json({ error: splitCheck.error });
      }
      const discountAmount =
        earlyPayment.discountAmount !== undefined
          ? Math.max(0, Number(earlyPayment.discountAmount) || 0)
          : Math.max(0, estimatedCost - paidAmount);

      prepaidFields = {
        isPrepaid: true,
        paidAmount,
        discountAmount,
        paymentType: normalizedPay,
        splitDetails: splitCheck.splitDetails,
        paidAt: new Date()
      };
    }

    const startTime = new Date();
    const endTime = new Date(startTime.getTime() + parsedDuration * 60 * 1000);

    screen.status = 'occupied';
    screen.activeSession = {
      player: (player || '').trim() || 'Guest',
      mode: normalizedMode,
      playersCount: playersCount || getPlayersCount(normalizedMode),
      duration: parsedDuration,
      estimatedCost,
      startTime: startTime.toISOString(),
      endTime: endTime.toISOString(),
      ...prepaidFields
    };

    await screen.save();

    getIO().emit('screen_updated', screen);

    sendBackgroundPushNotification({
      title: `Session Started · ${screen.name}`,
      body: `${screen.activeSession.player} started ${parsedDuration}m (${normalizedMode}) on ${screen.name}.`,
      url: '/screens',
      tag: `session-start-${screenId}`,
    }).catch(() => {});

    logAppEvent({
      req,
      action: 'STATION_SESSION_STARTED',
      category: 'screens',
      severity: 'info',
      title: `Started session on ${screen.name} for ${screen.activeSession.player}`,
      details: `Mode: ${normalizedMode} · Duration: ${parsedDuration}m · Est: ₹${screen.activeSession.estimatedCost}${prepaidFields.isPrepaid ? ` · Pre-Paid: ₹${prepaidFields.paidAmount} (${prepaidFields.paymentType})` : ''}`,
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
 * @desc    Record early payment on an active session without ending the timer
 * @route   POST /api/screens/:id/prepay
 */
const recordEarlyPayment = async (req, res, next) => {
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
      return res.status(400).json({ error: 'No active session to record early payment' });
    }

    const { finalCost, discountAmount, paymentType, splitDetails } = req.body;
    const finalAmount =
      finalCost !== undefined
        ? Number(finalCost)
        : Number(screen.activeSession.estimatedCost || 0);

    if (!Number.isFinite(finalAmount) || finalAmount < 0) {
      return res.status(400).json({ error: 'Invalid payment amount' });
    }

    const normalizedPayment = normalizePaymentType(paymentType);
    const splitCheck = parseSplitBreakdown(normalizedPayment, splitDetails, finalAmount);
    if (!splitCheck.valid) {
      return res.status(400).json({ error: splitCheck.error });
    }

    const computedDiscount =
      discountAmount !== undefined
        ? Math.max(0, Number(discountAmount) || 0)
        : Math.max(0, Number(screen.activeSession.estimatedCost || 0) - finalAmount);

    screen.activeSession.isPrepaid = true;
    screen.activeSession.paidAmount = finalAmount;
    screen.activeSession.discountAmount = computedDiscount;
    screen.activeSession.paymentType = normalizedPayment;
    screen.activeSession.splitDetails = splitCheck.splitDetails;
    screen.activeSession.paidAt = new Date();

    await screen.save();

    getIO().emit('screen_updated', screen);

    logAppEvent({
      req,
      action: 'STATION_EARLY_PAYMENT',
      category: 'screens',
      severity: 'success',
      title: `Early payment received on ${screen.name} (${screen.activeSession.player})`,
      details: `Received ₹${finalAmount} via ${normalizedPayment}${computedDiscount > 0 ? ` · Discount: ₹${computedDiscount}` : ''} · Est: ₹${screen.activeSession.estimatedCost}`,
      targetId: `Screen-${screenId}`,
      targetModel: 'Screen',
      metadata: {
        screenId,
        player: screen.activeSession.player,
        paidAmount: finalAmount,
        discountAmount: computedDiscount,
        paymentType: normalizedPayment,
        splitDetails: splitCheck.splitDetails
      }
    });

    res.json({
      message: 'Early payment recorded successfully',
      screen
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc    Cancel / undo a mistakenly started session without logging revenue
 * @route   POST /api/screens/:id/cancel
 */
const cancelSession = async (req, res, next) => {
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
      return res.status(400).json({ error: 'No active session to cancel' });
    }

    const cancelledSession = screen.activeSession.toObject
      ? screen.activeSession.toObject()
      : { ...screen.activeSession };

    const reason = (req.body?.reason || '').trim() || 'Started by mistake';

    screen.status = 'available';
    screen.activeSession = null;
    await screen.save();

    // Broadcast cancellation event before screen_updated so clients show "Cancelled" instead of "Checkout"
    getIO().emit('screen_session_cancelled', {
      screenId,
      name: screen.name,
      player: cancelledSession.player,
      reason
    });
    getIO().emit('screen_updated', screen);

    logAppEvent({
      req,
      action: 'STATION_SESSION_CANCELLED',
      category: 'screens',
      severity: 'warning',
      title: `Cancelled session on ${screen.name} (${cancelledSession.player})`,
      details: `Mode: ${cancelledSession.mode} · Duration: ${cancelledSession.duration}m · Reason: ${reason}${cancelledSession.isPrepaid ? ` · Was Prepaid: ₹${cancelledSession.paidAmount}` : ''}`,
      targetId: `Screen-${screenId}`,
      targetModel: 'Screen',
      metadata: {
        screenId,
        reason,
        cancelledSession
      }
    });

    res.json({
      message: 'Session cancelled successfully',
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

    const effectivePaymentInput = paymentType || activeSessionData.paymentType || 'Cash';
    const normalizedPayment = normalizePaymentType(effectivePaymentInput);

    const defaultCost = activeSessionData.isPrepaid
      ? Number(activeSessionData.paidAmount || 0)
      : Number(activeSessionData.estimatedCost || 0);
    const finalAmount = finalCost !== undefined ? Number(finalCost) : defaultCost;

    if (!Number.isFinite(finalAmount) || finalAmount < 0) {
      return res.status(400).json({ error: 'Invalid final cost' });
    }

    const effectiveSplit = splitDetails || activeSessionData.splitDetails;
    const splitCheck = parseSplitBreakdown(normalizedPayment, effectiveSplit, finalAmount);
    if (!splitCheck.valid) {
      return res.status(400).json({ error: splitCheck.error });
    }
    const parsedSplitDetails = splitCheck.splitDetails;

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
  checkoutSession,
  cancelSession,
  recordEarlyPayment
};