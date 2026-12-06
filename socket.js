// backend/socket.js — Socket.IO server managing live staff presence, 5-min booking slot locks, and floor broadcasts
// Note: onlineUsers and slotLocks live in Node memory (fine for a single Hostinger instance; use Redis if scaling out).
const { Server } = require('socket.io');
const User = require('./models/User');

let io;

// In-memory 5-minute TTL slot lock registry
// key: `${screenCode}_${date}_${startTime}` -> { screenCode, date, startTime, duration, socketId, expiresAt, timeoutId }
const slotLocks = new Map();
const LOCK_TTL_MS = 5 * 60 * 1000; // 300 seconds (5 minutes)

// Real-time User Presence Registry
// userId (string) -> { sockets: Set<socketId>, connectedAt: number, lastHeartbeatAt: number }
const onlineUsers = new Map();
// socketId -> userId (string)
const socketToUser = new Map();

const getOnlineUserIds = () => Array.from(onlineUsers.keys());

const isUserOnline = (userId) => {
  if (!userId) return false;
  const entry = onlineUsers.get(String(userId));
  return Boolean(entry && entry.sockets && entry.sockets.size > 0);
};

const broadcastPresenceList = () => {
  if (!io) return;
  io.emit('presence_list', {
    onlineUserIds: getOnlineUserIds(),
    timestamp: new Date().toISOString(),
  });
};

const markUserOffline = async (userId, reason = 'disconnect') => {
  if (!userId) return;
  const idStr = String(userId);
  const now = new Date();

  onlineUsers.delete(idStr);

  // Persist exact logout / disconnect time as lastActive in MongoDB
  try {
    await User.updateOne({ _id: idStr }, { $set: { lastActive: now } });
  } catch (_) {}

  if (io) {
    io.emit('user_presence_changed', {
      userId: idStr,
      isOnline: false,
      lastActiveAt: now.toISOString(),
      reason,
    });
    broadcastPresenceList();
  }
};

const serializeLocks = (filterDate = null) => {
  const now = Date.now();
  const active = [];
  for (const [key, lock] of slotLocks.entries()) {
    if (lock.expiresAt <= now) {
      clearTimeout(lock.timeoutId);
      slotLocks.delete(key);
      continue;
    }
    if (!filterDate || lock.date === filterDate) {
      active.push({
        key,
        screenCode: lock.screenCode,
        date: lock.date,
        startTime: lock.startTime,
        duration: lock.duration,
        socketId: lock.socketId,
        expiresAt: lock.expiresAt,
      });
    }
  }
  return active;
};

const broadcastLocks = () => {
  if (!io) return;
  io.emit('slots_locked_updated', serializeLocks());
};

const lockSlot = (
  screenCode,
  date,
  startTime,
  ttlMs = LOCK_TTL_MS,
  duration = 60
) => {
  if (!screenCode || !date || !startTime) return false;
  const key = `${screenCode}_${date}_${startTime}`;
  const existing = slotLocks.get(key);
  if (existing) {
    clearTimeout(existing.timeoutId);
  }

  const now = Date.now();
  const durationMs = Number(ttlMs) || LOCK_TTL_MS;
  const expiresAt = now + durationMs;
  const timeoutId = setTimeout(() => {
    slotLocks.delete(key);
    broadcastLocks();
  }, durationMs);

  slotLocks.set(key, {
    screenCode,
    date,
    startTime,
    duration: Number(duration) || 60,
    socketId: 'server_hold',
    expiresAt,
    timeoutId,
  });

  broadcastLocks();
  return true;
};

const releaseSlotLock = (screenCode, date, startTime) => {
  const key = `${screenCode}_${date}_${startTime}`;
  const existing = slotLocks.get(key);
  if (existing) {
    clearTimeout(existing.timeoutId);
    slotLocks.delete(key);
    broadcastLocks();
    return true;
  }
  return false;
};

const initSocket = (server, allowedOrigins) => {
  io = new Server(server, {
    cors: {
      origin: (origin, callback) => {
        const isLocalhost =
          origin && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
        const isVercelPreview = origin && /\.vercel\.app$/i.test(origin);
        if (
          !origin ||
          (Array.isArray(allowedOrigins) && allowedOrigins.includes(origin)) ||
          isLocalhost ||
          isVercelPreview
        ) {
          callback(null, true);
        } else {
          callback(new Error('CORS policy blocks this origin'));
        }
      },
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'DELETE'],
    },
    transports: ['polling', 'websocket'],
    allowEIO3: true,
  });

  io.on('connection', (socket) => {
    console.log(`⚡ Socket connected: ${socket.id}`);

    // Send current locked slots & live presence list on connect
    socket.emit('slots_locked_updated', serializeLocks());
    socket.emit('presence_list', {
      onlineUserIds: getOnlineUserIds(),
      timestamp: new Date().toISOString(),
    });

    socket.on('join_screen', (screenId) => {
      socket.join(`screen_${screenId}`);
    });

    // Register user-specific private room AND mark user online in real-time presence registry
    socket.on('join_user', async (payload) => {
      const rawId =
        typeof payload === 'object' && payload !== null
          ? payload.userId || payload._id
          : payload;
      if (!rawId) return;

      const idStr = String(rawId);
      socket.join(`user_${idStr}`);
      socketToUser.set(socket.id, idStr);

      const now = new Date();
      const existing = onlineUsers.get(idStr);
      const wasOffline = !existing || existing.sockets.size === 0;

      if (existing) {
        existing.sockets.add(socket.id);
        existing.lastHeartbeatAt = now.getTime();
      } else {
        onlineUsers.set(idStr, {
          sockets: new Set([socket.id]),
          connectedAt: now.getTime(),
          lastHeartbeatAt: now.getTime(),
        });
      }

      try {
        await User.updateOne({ _id: idStr }, { $set: { lastActive: now } });
      } catch (_) {}

      if (wasOffline) {
        io.emit('user_presence_changed', {
          userId: idStr,
          isOnline: true,
          lastActiveAt: now.toISOString(),
        });
      }
      broadcastPresenceList();
    });

    // Periodic client activity heartbeat while session is active
    socket.on('user_heartbeat', async (payload) => {
      const rawId =
        (typeof payload === 'object' && payload !== null
          ? payload.userId
          : payload) || socketToUser.get(socket.id);
      if (!rawId) return;

      const idStr = String(rawId);
      const now = new Date();
      const existing = onlineUsers.get(idStr);

      if (existing) {
        existing.sockets.add(socket.id);
        existing.lastHeartbeatAt = now.getTime();
      } else {
        onlineUsers.set(idStr, {
          sockets: new Set([socket.id]),
          connectedAt: now.getTime(),
          lastHeartbeatAt: now.getTime(),
        });
        io.emit('user_presence_changed', {
          userId: idStr,
          isOnline: true,
          lastActiveAt: now.toISOString(),
        });
        broadcastPresenceList();
      }

      try {
        await User.updateOne({ _id: idStr }, { $set: { lastActive: now } });
      } catch (_) {}
    });

    // Explicit logout signal from client before redirect
    socket.on('leave_user', async (payload) => {
      const rawId =
        (typeof payload === 'object' && payload !== null
          ? payload.userId
          : payload) || socketToUser.get(socket.id);
      socketToUser.delete(socket.id);
      if (!rawId) return;
      await markUserOffline(String(rawId), 'logout');
    });

    // Real-time 5-minute slot locking for online booking flow
    socket.on('lock_slot', (payload = {}) => {
      const { screenCode, date, startTime, duration = 60 } = payload;
      if (!screenCode || !date || !startTime) return;

      for (const [k, l] of slotLocks.entries()) {
        if (l.socketId === socket.id && k !== `${screenCode}_${date}_${startTime}`) {
          clearTimeout(l.timeoutId);
          slotLocks.delete(k);
        }
      }

      const key = `${screenCode}_${date}_${startTime}`;
      const existing = slotLocks.get(key);
      const now = Date.now();

      if (existing && existing.expiresAt > now && existing.socketId !== socket.id) {
        socket.emit('slot_lock_rejected', {
          screenCode,
          date,
          startTime,
          reason: 'This time slot is currently being booked by another player.',
        });
        return;
      }

      if (existing) {
        clearTimeout(existing.timeoutId);
      }

      const expiresAt = now + LOCK_TTL_MS;
      const timeoutId = setTimeout(() => {
        slotLocks.delete(key);
        broadcastLocks();
      }, LOCK_TTL_MS);

      slotLocks.set(key, {
        screenCode,
        date,
        startTime,
        duration: Number(duration) || 60,
        socketId: socket.id,
        expiresAt,
        timeoutId,
      });

      broadcastLocks();
    });

    socket.on('release_slot', (payload = {}) => {
      const { screenCode, date, startTime } = payload;
      if (!screenCode || !date || !startTime) return;
      const key = `${screenCode}_${date}_${startTime}`;
      const existing = slotLocks.get(key);
      if (existing && existing.socketId === socket.id) {
        clearTimeout(existing.timeoutId);
        slotLocks.delete(key);
        broadcastLocks();
      }
    });

    socket.on('disconnect', async (reason) => {
      let changed = false;
      for (const [k, l] of slotLocks.entries()) {
        if (l.socketId === socket.id) {
          clearTimeout(l.timeoutId);
          slotLocks.delete(k);
          changed = true;
        }
      }
      if (changed) {
        broadcastLocks();
      }

      // Check if this socket belonged to a logged-in user
      const userId = socketToUser.get(socket.id);
      socketToUser.delete(socket.id);
      if (userId) {
        const entry = onlineUsers.get(userId);
        if (entry) {
          entry.sockets.delete(socket.id);
          if (entry.sockets.size === 0) {
            await markUserOffline(userId, 'disconnect');
          }
        }
      }

      console.log(`❌ Socket disconnected (${socket.id}): ${reason}`);
    });
  });

  return io;
};

const getIO = () => {
  if (!io) {
    throw new Error('Socket.io has not been initialized!');
  }
  return io;
};

module.exports = {
  initSocket,
  getIO,
  getActiveSlotLocks: serializeLocks,
  lockSlot,
  releaseSlotLock,
  getOnlineUserIds,
  isUserOnline,
  markUserOffline,
};
