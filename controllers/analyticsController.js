// backend/controllers/analyticsController.js
const ActivityLog = require('../models/ActivityLog');
const User = require('../models/User');
const HardwareDevice = require('../models/HardwareDevice');
const ServiceLog = require('../models/ServiceLog');
const Task = require('../models/Task');
const Screen = require('../models/Screen');
const Booking = require('../models/Booking');

const IST_TIMEZONE = 'Asia/Kolkata';
const GTA6_DEFAULT_INVESTMENT = Number(process.env.GTA6_SETUP_COST) || 25000;

/**
 * Safe Mongo expression to extract numeric minutes from duration string (e.g., "75 Mins" -> 75)
 */
const safeDurationExpr = {
  $convert: {
    input: {
      $arrayElemAt: [
        { $split: [{ $toString: { $ifNull: ['$duration', '0'] } }, ' '] },
        0
      ]
    },
    to: 'double',
    onError: 0,
    onNull: 0
  }
};

/**
 * Split-aware Cash Revenue expression for ActivityLog
 */
const cashRevenueExpr = {
  $cond: [
    { $eq: [{ $toLower: { $ifNull: ['$payment', ''] } }, 'cash'] },
    '$cost',
    {
      $cond: [
        { $eq: [{ $toLower: { $ifNull: ['$payment', ''] } }, 'split'] },
        { $ifNull: ['$splitDetails.cashAmount', 0] },
        0
      ]
    }
  ]
};

/**
 * Split-aware UPI/GPay Revenue expression for ActivityLog
 */
const upiRevenueExpr = {
  $cond: [
    {
      $or: [
        { $regexMatch: { input: { $ifNull: ['$payment', ''] }, regex: /upi/i } },
        { $regexMatch: { input: { $ifNull: ['$payment', ''] }, regex: /gpay/i } }
      ]
    },
    '$cost',
    {
      $cond: [
        { $eq: [{ $toLower: { $ifNull: ['$payment', ''] } }, 'split'] },
        { $ifNull: ['$splitDetails.upiAmount', 0] },
        0
      ]
    }
  ]
};

/**
 * Helper to generate start, end, and previous period dates for delta comparison
 */
const getDateRange = (range, customStart, customEnd) => {
  const now = new Date();
  let start = null;
  let end = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);

  if (range === 'today') {
    start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  } else if (range === '7d') {
    start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6, 0, 0, 0, 0);
  } else if (range === '30d') {
    start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29, 0, 0, 0, 0);
  } else if (range === 'this_month') {
    start = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
  } else if (range === '3m') {
    start = new Date(now.getFullYear(), now.getMonth() - 3, now.getDate(), 0, 0, 0, 0);
  } else if (range === 'custom' && customStart) {
    const s = new Date(customStart);
    if (!isNaN(s.getTime())) {
      start = new Date(s.getFullYear(), s.getMonth(), s.getDate(), 0, 0, 0, 0);
    }
    if (customEnd) {
      const e = new Date(customEnd);
      if (!isNaN(e.getTime())) {
        end = new Date(e.getFullYear(), e.getMonth(), e.getDate(), 23, 59, 59, 999);
      }
    }
  }

  let prevStart = null;
  let prevEnd = null;
  if (start && end && range !== 'all') {
    const spanMs = end.getTime() - start.getTime() + 1;
    prevEnd = new Date(start.getTime() - 1);
    prevStart = new Date(prevEnd.getTime() - spanMs + 1);
  }

  return { start, end, prevStart, prevEnd };
};

/**
 * Helper to extract base station name and game mode from ActivityLog.screen
 * e.g. "Screen 1 (GTA 6)" -> { station: "Screen 1", mode: "GTA 6" }
 */
function parseScreenAndMode(rawScreen = '') {
  const str = String(rawScreen || 'Default Station').trim();
  const match = str.match(/^(.*?)\s*\(([^)]+)\)\s*$/);
  if (match) {
    const baseName = match[1].trim() || 'Default Station';
    const rawMode = match[2].trim();
    const isGta6 = /gta\s*(6|vi)/i.test(rawMode);
    return {
      station: baseName,
      mode: isGta6 ? 'GTA 6' : rawMode
    };
  }
  const isGta6 = /gta\s*(6|vi)/i.test(str);
  return {
    station: str,
    mode: isGta6 ? 'GTA 6' : 'Single'
  };
}

function calcDeltaPct(current, previous) {
  if (!previous || previous <= 0) {
    return current > 0 ? 100 : 0;
  }
  return Math.round(((current - previous) / previous) * 100);
}

function formatHour12(hour24) {
  if (hour24 === null || hour24 === undefined || isNaN(hour24)) return 'N/A';
  const h = Number(hour24);
  return `${h % 12 || 12} ${h >= 12 ? 'PM' : 'AM'}`;
}

/**
 * @desc    Get aggregated business analytics, GTA 6 ROI, live hardware, bookings, and task metrics
 * @route   GET /api/analytics
 * @access  Private (Owner / Admin)
 */
const ALLOWED_RANGES = new Set(['today', '7d', '30d', 'this_month', '3m', 'all', 'custom']);

const getDashboardAnalytics = async (req, res, next) => {
  try {
    const rawRange = String(req.query.range || '30d').trim();
    const range = ALLOWED_RANGES.has(rawRange) ? rawRange : '30d';
    const { startDate, endDate, gta6Target } = req.query;
    const { start, end, prevStart, prevEnd } = getDateRange(range, startDate, endDate);
    const parsedTarget = Number(gta6Target);
    const investmentTarget =
      !isNaN(parsedTarget) && parsedTarget >= 1000 && parsedTarget <= 10000000
        ? Math.round(parsedTarget)
        : GTA6_DEFAULT_INVESTMENT;

    // Build base date filter query matching timestamp or createdAt
    const logMatchQuery = {};
    if (start && end && range !== 'all') {
      logMatchQuery.$or = [
        { timestamp: { $gte: start, $lte: end } },
        { createdAt: { $gte: start, $lte: end } }
      ];
    }

    // 1. REVENUE, SPLIT-AWARE CASH/UPI & SESSION METRICS AGGREGATION
    const revenueMetrics = await ActivityLog.aggregate([
      { $match: logMatchQuery },
      {
        $group: {
          _id: null,
          totalRevenue: { $sum: '$cost' },
          totalSessions: { $sum: 1 },
          totalDurationMins: { $sum: safeDurationExpr },
          cashRevenue: { $sum: cashRevenueExpr },
          upiRevenue: { $sum: upiRevenueExpr }
        }
      }
    ]);

    const revStats = revenueMetrics[0] || {
      totalRevenue: 0,
      totalSessions: 0,
      totalDurationMins: 0,
      cashRevenue: 0,
      upiRevenue: 0
    };

    const avgRevenuePerSession = revStats.totalSessions
      ? Math.round(revStats.totalRevenue / revStats.totalSessions)
      : 0;
    const avgDurationMins = revStats.totalSessions
      ? Math.round(revStats.totalDurationMins / revStats.totalSessions)
      : 0;

    // 1b. PREVIOUS PERIOD COMPARISON FOR DELTA BADGES
    let prevStats = {
      totalRevenue: 0,
      totalSessions: 0,
      avgRevenuePerSession: 0
    };

    if (prevStart && prevEnd) {
      const prevMatch = {
        $or: [
          { timestamp: { $gte: prevStart, $lte: prevEnd } },
          { createdAt: { $gte: prevStart, $lte: prevEnd } }
        ]
      };
      const prevAgg = await ActivityLog.aggregate([
        { $match: prevMatch },
        {
          $group: {
            _id: null,
            totalRevenue: { $sum: '$cost' },
            totalSessions: { $sum: 1 }
          }
        }
      ]);
      if (prevAgg[0]) {
        prevStats = {
          totalRevenue: prevAgg[0].totalRevenue || 0,
          totalSessions: prevAgg[0].totalSessions || 0,
          avgRevenuePerSession: prevAgg[0].totalSessions
            ? Math.round(prevAgg[0].totalRevenue / prevAgg[0].totalSessions)
            : 0
        };
      }
    }

    const deltas = {
      revenuePct: prevStart ? calcDeltaPct(revStats.totalRevenue, prevStats.totalRevenue) : null,
      sessionsPct: prevStart ? calcDeltaPct(revStats.totalSessions, prevStats.totalSessions) : null,
      avgSessionPct: prevStart
        ? calcDeltaPct(avgRevenuePerSession, prevStats.avgRevenuePerSession)
        : null
    };

    // 2. DAILY REVENUE TREND FOR CHARTS (IST Timezone + Zero-Fill for Continuous Ranges)
    const dailyTrend = await ActivityLog.aggregate([
      { $match: logMatchQuery },
      {
        $group: {
          _id: {
            $dateToString: {
              format: '%Y-%m-%d',
              date: { $ifNull: ['$timestamp', '$createdAt'] },
              timezone: IST_TIMEZONE
            }
          },
          revenue: { $sum: '$cost' },
          sessions: { $sum: 1 },
          gta6Revenue: {
            $sum: {
              $cond: [
                { $regexMatch: { input: { $ifNull: ['$screen', ''] }, regex: /gta\s*(6|vi)/i } },
                '$cost',
                0
              ]
            }
          },
          gta6Sessions: {
            $sum: {
              $cond: [
                { $regexMatch: { input: { $ifNull: ['$screen', ''] }, regex: /gta\s*(6|vi)/i } },
                1,
                0
              ]
            }
          }
        }
      },
      { $sort: { _id: 1 } }
    ]);

    const trendMap = new Map();
    dailyTrend.forEach((item) => {
      if (item._id) {
        trendMap.set(item._id, item);
      }
    });

    const chartData = [];
    const canZeroFill =
      start &&
      end &&
      range !== 'all' &&
      Math.round((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24)) <= 95;

    if (canZeroFill) {
      const cursor = new Date(start.getFullYear(), start.getMonth(), start.getDate());
      const endDay = new Date(end.getFullYear(), end.getMonth(), end.getDate());

      while (cursor <= endDay) {
        const yyyy = cursor.getFullYear();
        const mm = String(cursor.getMonth() + 1).padStart(2, '0');
        const dd = String(cursor.getDate()).padStart(2, '0');
        const key = `${yyyy}-${mm}-${dd}`;
        const existing = trendMap.get(key);
        const label = cursor.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

        chartData.push({
          date: key,
          label,
          revenue: existing?.revenue || 0,
          sessions: existing?.sessions || 0,
          gta6Revenue: existing?.gta6Revenue || 0,
          gta6Sessions: existing?.gta6Sessions || 0
        });

        cursor.setDate(cursor.getDate() + 1);
      }
    } else {
      dailyTrend
        .filter((item) => item._id !== null)
        .forEach((item) => {
          const d = new Date(item._id);
          const label = isNaN(d.getTime())
            ? item._id
            : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
          chartData.push({
            date: item._id,
            label,
            revenue: item.revenue || 0,
            sessions: item.sessions || 0,
            gta6Revenue: item.gta6Revenue || 0,
            gta6Sessions: item.gta6Sessions || 0
          });
        });
    }

    // 3. BUSIEST PEAK HOURS ANALYSIS (IST Timezone)
    const hourlyDistribution = await ActivityLog.aggregate([
      { $match: logMatchQuery },
      {
        $group: {
          _id: {
            $hour: {
              date: { $ifNull: ['$timestamp', '$createdAt'] },
              timezone: IST_TIMEZONE
            }
          },
          count: { $sum: 1 },
          revenue: { $sum: '$cost' }
        }
      },
      { $sort: { count: -1, revenue: -1 } }
    ]);

    const peakHourIndex = hourlyDistribution.length > 0 ? hourlyDistribution[0]._id : null;
    const peakHourFormatted =
      peakHourIndex !== null ? formatHour12(peakHourIndex) : 'No Data';

    // Build sorted hourly traffic array for lounge operating hours (9 AM to 11 PM + any active hours)
    const hourMap = new Map();
    hourlyDistribution.forEach((h) => {
      if (h._id !== null && h._id !== undefined) {
        hourMap.set(Number(h._id), { sessions: h.count, revenue: h.revenue });
      }
    });

    const hourlyTraffic = [];
    for (let h = 10; h <= 23; h++) {
      const entry = hourMap.get(h) || { sessions: 0, revenue: 0 };
      hourlyTraffic.push({
        hour: h,
        label: formatHour12(h),
        sessions: entry.sessions,
        revenue: entry.revenue
      });
    }

    // 4. STATION OCCUPANCY & MODE BREAKDOWN (Normalized Base Station vs Mode)
    const rawScreenBreakdown = await ActivityLog.aggregate([
      { $match: logMatchQuery },
      {
        $group: {
          _id: '$screen',
          value: { $sum: '$cost' },
          sessions: { $sum: 1 },
          totalMinutes: { $sum: safeDurationExpr }
        }
      }
    ]);

    const stationMap = new Map();
    const modeMap = new Map();

    rawScreenBreakdown.forEach((row) => {
      const { station, mode } = parseScreenAndMode(row._id);

      const prevSt = stationMap.get(station) || {
        name: station,
        value: 0,
        sessions: 0,
        totalMinutes: 0
      };
      prevSt.value += row.value || 0;
      prevSt.sessions += row.sessions || 0;
      prevSt.totalMinutes += row.totalMinutes || 0;
      stationMap.set(station, prevSt);

      const prevMode = modeMap.get(mode) || {
        name: mode,
        value: 0,
        sessions: 0,
        totalMinutes: 0
      };
      prevMode.value += row.value || 0;
      prevMode.sessions += row.sessions || 0;
      prevMode.totalMinutes += row.totalMinutes || 0;
      modeMap.set(mode, prevMode);
    });

    const stationList = Array.from(stationMap.values()).sort((a, b) => b.value - a.value);
    const modeList = Array.from(modeMap.values()).sort((a, b) => b.value - a.value);

    // 5. TOP GAMERS LEADERBOARD
    const topGamers = await ActivityLog.aggregate([
      { $match: logMatchQuery },
      {
        $group: {
          _id: { $trim: { input: '$player' } },
          spent: { $sum: '$cost' },
          sessions: { $sum: 1 },
          totalMins: { $sum: safeDurationExpr }
        }
      },
      { $sort: { spent: -1 } },
      { $limit: 6 }
    ]);

    const topPlayers = topGamers.map((p) => ({
      name: p._id || 'Anonymous Player',
      spent: p.spent,
      sessions: p.sessions,
      totalMins: p.totalMins
    }));

    // 6. STAFF SALES & TRANSACTION PERFORMANCE (ObjectId-linked & Split-aware)
    const staffPerformance = await ActivityLog.aggregate([
      { $match: logMatchQuery },
      {
        $group: {
          _id: { $ifNull: ['$loggedBy', { $ifNull: ['$operatorName', 'System Staff'] }] },
          loggedById: { $first: '$loggedBy' },
          fallbackName: { $first: { $ifNull: ['$operatorName', 'System Staff'] } },
          totalRevenue: { $sum: '$cost' },
          sessionsLogged: { $sum: 1 },
          totalMinutes: { $sum: safeDurationExpr },
          cashCollected: { $sum: cashRevenueExpr },
          upiCollected: { $sum: upiRevenueExpr }
        }
      },
      { $sort: { totalRevenue: -1 } }
    ]);

    const staffObjectIds = staffPerformance
      .map((s) => s.loggedById)
      .filter(Boolean);

    const staffUsers =
      staffObjectIds.length > 0
        ? await User.find({ _id: { $in: staffObjectIds } })
            .select('name username photoUrl role isArchived')
            .lean()
        : [];

    const staffUserMap = new Map(staffUsers.map((u) => [String(u._id), u]));

    const staffAnalytics = staffPerformance.map((staff) => {
      const liveUser = staff.loggedById ? staffUserMap.get(String(staff.loggedById)) : null;
      return {
        userId: liveUser?._id || staff.loggedById || null,
        name: liveUser?.name || staff.fallbackName || String(staff._id),
        username: liveUser?.username || null,
        photoUrl: liveUser?.photoUrl || null,
        role: liveUser?.role || 'operator',
        totalRevenue: staff.totalRevenue,
        sessionsLogged: staff.sessionsLogged,
        totalMinutes: staff.totalMinutes,
        avgPerSession: staff.sessionsLogged
          ? Math.round(staff.totalRevenue / staff.sessionsLogged)
          : 0,
        cashCollected: staff.cashCollected,
        upiCollected: staff.upiCollected
      };
    });

    // 7. HARDWARE & SERVICE EXPENSES METRICS
    const serviceCostAgg = await ServiceLog.aggregate([
      {
        $group: {
          _id: null,
          totalRepairExpenses: { $sum: '$cost' },
          totalServiceLogs: { $sum: 1 }
        }
      }
    ]);

    const allHardware = await HardwareDevice.find({}).lean();
    const activeDeviceCount = allHardware.filter((d) => d.status === 'active').length;
    const maintenanceDeviceCount = allHardware.filter((d) => d.status === 'maintenance').length;
    const hardwareIssueCount = allHardware.reduce((acc, d) => {
      const hasActive = d.activeIssue && d.activeIssue.description ? 1 : 0;
      const historyCount = Array.isArray(d.maintenanceHistory) ? d.maintenanceHistory.length : 0;
      return acc + hasActive + historyCount;
    }, 0);

    const hardwareStats = {
      totalRepairExpenses: serviceCostAgg[0]?.totalRepairExpenses || 0,
      totalIssuesReported:
        (serviceCostAgg[0]?.totalServiceLogs || 0) + hardwareIssueCount,
      activeDevices: activeDeviceCount,
      maintenanceDevices: maintenanceDeviceCount
    };

    // 8. STAFF TASK COMPLETION PERFORMANCE
    const taskMatchQuery = {};
    if (start && end && range !== 'all') {
      taskMatchQuery.$or = [
        { createdAt: { $gte: start, $lte: end } },
        { completedAt: { $gte: start, $lte: end } }
      ];
    }

    const totalTasks = await Task.countDocuments(taskMatchQuery);
    const completedTasks = await Task.countDocuments({ ...taskMatchQuery, status: 'completed' });
    const verifiedTasks = await Task.countDocuments({ ...taskMatchQuery, status: 'verified' });
    const pendingTasks = await Task.countDocuments({ ...taskMatchQuery, status: 'pending' });

    const taskStats = {
      totalTasks,
      completed: completedTasks + verifiedTasks,
      pending: pendingTasks,
      completionRatePct: totalTasks
        ? Math.round(((completedTasks + verifiedTasks) / totalTasks) * 100)
        : 0
    };

    // 9. LIVE SCREEN STATES
    const screens = await Screen.find({}).sort({ screenId: 1 }).lean();

    // 10. GTA 6 ₹25,000 INVESTMENT ROI & LAUNCH ANALYTICS
    const gta6LogMatchAllTime = {
      screen: { $regex: /gta\s*(6|vi)/i }
    };
    const gta6LogMatchPeriod = {
      ...logMatchQuery,
      screen: { $regex: /gta\s*(6|vi)/i }
    };

    const [gta6AllTimeLogsAgg, gta6PeriodLogsAgg, gta6TopPlayersAgg, gta6ScreensAgg, gta6Bookings] =
      await Promise.all([
        ActivityLog.aggregate([
          { $match: gta6LogMatchAllTime },
          {
            $group: {
              _id: null,
              revenue: { $sum: '$cost' },
              sessions: { $sum: 1 },
              totalMinutes: { $sum: safeDurationExpr },
              cashRevenue: { $sum: cashRevenueExpr },
              upiRevenue: { $sum: upiRevenueExpr },
              firstSessionAt: { $min: { $ifNull: ['$timestamp', '$createdAt'] } }
            }
          }
        ]),
        ActivityLog.aggregate([
          { $match: gta6LogMatchPeriod },
          {
            $group: {
              _id: null,
              revenue: { $sum: '$cost' },
              sessions: { $sum: 1 },
              totalMinutes: { $sum: safeDurationExpr },
              cashRevenue: { $sum: cashRevenueExpr },
              upiRevenue: { $sum: upiRevenueExpr }
            }
          }
        ]),
        ActivityLog.aggregate([
          { $match: gta6LogMatchAllTime },
          {
            $group: {
              _id: { $trim: { input: '$player' } },
              spent: { $sum: '$cost' },
              sessions: { $sum: 1 },
              totalMins: { $sum: safeDurationExpr }
            }
          },
          { $sort: { spent: -1 } },
          { $limit: 5 }
        ]),
        ActivityLog.aggregate([
          { $match: gta6LogMatchAllTime },
          {
            $group: {
              _id: '$screen',
              revenue: { $sum: '$cost' },
              sessions: { $sum: 1 },
              totalMins: { $sum: safeDurationExpr }
            }
          }
        ]),
        Booking.find({
          $or: [
            { mode: { $in: ['GTA 6', 'GTA6_Launch', 'GTA6'] } },
            { source: 'gta6_manual' },
            { selectedGames: { $elemMatch: { $regex: /gta\s*(vi|6)|grand theft auto/i } } }
          ]
        })
          .sort({ date: -1, startTime: -1 })
          .lean()
      ]);

    const gta6AllTimeLogStats = gta6AllTimeLogsAgg[0] || {
      revenue: 0,
      sessions: 0,
      totalMinutes: 0,
      cashRevenue: 0,
      upiRevenue: 0,
      firstSessionAt: null
    };

    const gta6PeriodLogStats = gta6PeriodLogsAgg[0] || {
      revenue: 0,
      sessions: 0,
      totalMinutes: 0,
      cashRevenue: 0,
      upiRevenue: 0
    };

    // Normalize GTA 6 screen breakdown (Screen 1 vs Screen 2)
    const gta6StationMap = new Map();
    gta6ScreensAgg.forEach((s) => {
      const { station } = parseScreenAndMode(s._id);
      const existing = gta6StationMap.get(station) || {
        station,
        revenue: 0,
        sessions: 0,
        totalMins: 0
      };
      existing.revenue += s.revenue || 0;
      existing.sessions += s.sessions || 0;
      existing.totalMins += s.totalMins || 0;
      gta6StationMap.set(station, existing);
    });

    // Summarize GTA 6 bookings
    const confirmedGta6Bookings = gta6Bookings.filter(
      (b) => b.status === 'confirmed' || b.status === 'checked_in' || b.status === 'completed'
    );
    const pendingGta6Bookings = gta6Bookings.filter((b) => b.status === 'pending');

    const gta6BookingConfirmedRevenue = confirmedGta6Bookings.reduce(
      (sum, b) => sum + Number(b.totalAmount ?? b.estimatedCost ?? 0),
      0
    );
    const gta6BookingPendingRevenue = pendingGta6Bookings.reduce(
      (sum, b) => sum + Number(b.totalAmount ?? b.estimatedCost ?? 0),
      0
    );
    const gta6ExtensionBookingsCount = confirmedGta6Bookings.filter(
      (b) => Number(b.extensionDuration || 0) > 0
    ).length;

    // Total Recovered combines completed walk-in/checkout GTA 6 ActivityLogs
    // plus any confirmed pre-paid GTA 6 bookings not yet checked out into ActivityLog
    const activeConfirmedOnlyBookingsRevenue = gta6Bookings
      .filter((b) => b.status === 'confirmed' || b.status === 'checked_in')
      .reduce((sum, b) => sum + Number(b.totalAmount ?? b.estimatedCost ?? 0), 0);

    const gta6TotalRecovered = gta6AllTimeLogStats.revenue + activeConfirmedOnlyBookingsRevenue;
    const gta6RemainingToBreakEven = Math.max(0, investmentTarget - gta6TotalRecovered);
    const gta6NetProfit = Math.max(0, gta6TotalRecovered - investmentTarget);
    const gta6RecoveryPct = Math.min(
      100,
      Math.round((gta6TotalRecovered / investmentTarget) * 1000) / 10
    );
    const gta6RoiMultiplier =
      Math.round((gta6TotalRecovered / investmentTarget) * 100) / 100;

    // Calculate daily velocity & estimated sessions/days to break even
    const avgGta6SessionValue =
      gta6AllTimeLogStats.sessions > 0
        ? Math.round(gta6AllTimeLogStats.revenue / gta6AllTimeLogStats.sessions)
        : 250; // Default 60m GTA 6 rate (₹250)

    const sessionsNeededToBreakEven =
      gta6RemainingToBreakEven > 0
        ? Math.ceil(gta6RemainingToBreakEven / Math.max(150, avgGta6SessionValue))
        : 0;

    const hoursNeededAt250 =
      gta6RemainingToBreakEven > 0 ? Math.ceil(gta6RemainingToBreakEven / 250) : 0;

    let activeDaysSinceFirstGta6 = 1;
    if (gta6AllTimeLogStats.firstSessionAt) {
      const diffMs = Date.now() - new Date(gta6AllTimeLogStats.firstSessionAt).getTime();
      activeDaysSinceFirstGta6 = Math.max(1, Math.ceil(diffMs / (1000 * 60 * 60 * 24)));
    }
    const gta6DailyVelocity =
      gta6TotalRecovered > 0 ? Math.round(gta6TotalRecovered / activeDaysSinceFirstGta6) : 0;
    const estimatedDaysToBreakEven =
      gta6RemainingToBreakEven > 0 && gta6DailyVelocity > 0
        ? Math.ceil(gta6RemainingToBreakEven / gta6DailyVelocity)
        : null;

    const gta6Analytics = {
      investmentTarget,
      totalRecovered: gta6TotalRecovered,
      logRevenueAllTime: gta6AllTimeLogStats.revenue,
      activeBookingsRevenue: activeConfirmedOnlyBookingsRevenue,
      bookingConfirmedRevenue: gta6BookingConfirmedRevenue,
      bookingPendingRevenue: gta6BookingPendingRevenue,
      remainingToBreakEven: gta6RemainingToBreakEven,
      netProfit: gta6NetProfit,
      recoveryPct: gta6RecoveryPct,
      roiMultiplier: gta6RoiMultiplier,
      isBreakEven: gta6TotalRecovered >= investmentTarget,
      allTimeSessions: gta6AllTimeLogStats.sessions,
      allTimeMinutes: gta6AllTimeLogStats.totalMinutes,
      allTimeHours: Math.round((gta6AllTimeLogStats.totalMinutes / 60) * 10) / 10,
      periodRevenue: gta6PeriodLogStats.revenue,
      periodSessions: gta6PeriodLogStats.sessions,
      periodMinutes: gta6PeriodLogStats.totalMinutes,
      periodShareOfTotalRevenuePct: revStats.totalRevenue
        ? Math.round((gta6PeriodLogStats.revenue / revStats.totalRevenue) * 1000) / 10
        : 0,
      avgRevenuePerSession: avgGta6SessionValue,
      sessionsNeededToBreakEven,
      hoursNeededAt250,
      dailyVelocity: gta6DailyVelocity,
      estimatedDaysToBreakEven,
      confirmedBookingsCount: confirmedGta6Bookings.length,
      pendingBookingsCount: pendingGta6Bookings.length,
      extensionBookingsCount: gta6ExtensionBookingsCount,
      stationBreakdown: Array.from(gta6StationMap.values()).sort((a, b) => b.revenue - a.revenue),
      topPlayers: gta6TopPlayersAgg.map((p) => ({
        name: p._id || 'Guest Player',
        spent: p.spent,
        sessions: p.sessions,
        totalMins: p.totalMins
      }))
    };

    // 11. LIVE BOOKINGS & RESERVATION QUEUE SNAPSHOT
    const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: IST_TIMEZONE }); // YYYY-MM-DD in IST
    const [pendingBookingsList, todayBookingsList, bookingStatusCounts] = await Promise.all([
      Booking.find({ status: 'pending' })
        .sort({ createdAt: -1 })
        .limit(5)
        .lean(),
      Booking.find({
        date: todayStr,
        status: { $in: ['confirmed', 'checked_in', 'pending'] }
      })
        .sort({ startTime: 1 })
        .limit(6)
        .lean(),
      Booking.aggregate([
        {
          $group: {
            _id: '$status',
            count: { $sum: 1 },
            revenue: { $sum: { $ifNull: ['$totalAmount', '$estimatedCost'] } }
          }
        }
      ])
    ]);

    const statusSummary = {};
    bookingStatusCounts.forEach((s) => {
      statusSummary[s._id || 'unknown'] = {
        count: s.count || 0,
        revenue: s.revenue || 0
      };
    });

    const bookingStats = {
      todayDate: todayStr,
      pendingCount: statusSummary.pending?.count || 0,
      pendingRevenue: statusSummary.pending?.revenue || 0,
      confirmedCount:
        (statusSummary.confirmed?.count || 0) + (statusSummary.checked_in?.count || 0),
      completedCount: statusSummary.completed?.count || 0,
      refundedCount: statusSummary.refunded?.count || 0,
      pendingQueue: pendingBookingsList.map((b) => ({
        _id: b._id,
        orderId: b.orderId || b.bookingCode,
        customerName: b.customerName,
        phoneNumber: b.phoneNumber,
        station: b.station,
        mode: b.mode,
        date: b.date,
        startTime: b.startTime,
        duration: b.duration,
        totalAmount: b.totalAmount ?? b.estimatedCost ?? 0
      })),
      todayUpcoming: todayBookingsList.map((b) => ({
        _id: b._id,
        orderId: b.orderId || b.bookingCode,
        customerName: b.customerName,
        phoneNumber: b.phoneNumber,
        station: b.station,
        mode: b.mode,
        date: b.date,
        startTime: b.startTime,
        duration: b.duration,
        status: b.status,
        totalAmount: b.totalAmount ?? b.estimatedCost ?? 0
      }))
    };

    // FINAL RESPONSE
    res.json({
      timeframe: range,
      summary: {
        totalRevenue: revStats.totalRevenue,
        cashRevenue: revStats.cashRevenue,
        upiRevenue: revStats.upiRevenue,
        totalSessions: revStats.totalSessions,
        totalDurationMins: revStats.totalDurationMins,
        avgRevenuePerSession,
        avgDurationMins,
        peakHourFormatted,
        deltas
      },
      chartData,
      hourlyTraffic,
      stationList,
      modeList,
      topPlayers,
      staffAnalytics,
      hardwareStats,
      taskStats,
      screens,
      gta6Analytics,
      bookingStats
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getDashboardAnalytics
};
