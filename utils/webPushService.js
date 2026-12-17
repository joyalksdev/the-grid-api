// backend/utils/webPushService.js
const webpush = require('web-push');
const PushSubscription = require('../models/PushSubscription');
const VapidConfig = require('../models/VapidConfig');
const BrandSettings = require('../models/BrandSettings');

let vapidKeysCache = null;
let initialized = false;
let brandIconCache = { url: '/logo.png', expiresAt: 0 };

function clearBrandIconCache() {
  brandIconCache = { url: '/logo.png', expiresAt: 0 };
}

async function getActivePushIconUrl() {
  const now = Date.now();
  if (brandIconCache.expiresAt > now && brandIconCache.url) {
    return brandIconCache.url;
  }
  try {
    const brand = await BrandSettings.findOne({ key: 'default' })
      .select('appIconUrl logoUrl faviconUrl')
      .lean();
    let resolved =
      brand?.appIconUrl || brand?.logoUrl || brand?.faviconUrl || '/logo.png';

    // Android NotificationManager cannot render SVG or inline SVG data URIs
    if (resolved.startsWith('data:image/svg')) {
      resolved = '/logo.png';
    } else if (
      resolved.includes('res.cloudinary.com') &&
      resolved.includes('/image/upload/')
    ) {
      resolved = resolved.replace(
        '/image/upload/',
        '/image/upload/w_192,h_192,c_fit,f_png/'
      );
    } else if (/\.svg(\?|$)/i.test(resolved)) {
      resolved = '/logo.png';
    }

    brandIconCache = { url: resolved, expiresAt: now + 60 * 1000 };
    return resolved;
  } catch {
    return '/logo.png';
  }
}

/**
 * Ensures VAPID keys exist (uses env vars if provided, or auto-generates and stores in MongoDB once)
 */
async function ensureVapidInitialized() {
  if (initialized && vapidKeysCache?.publicKey) {
    return vapidKeysCache;
  }

  let publicKey = process.env.VAPID_PUBLIC_KEY;
  let privateKey = process.env.VAPID_PRIVATE_KEY;
  const subject =
    process.env.VAPID_SUBJECT || 'mailto:support@thegridgaming.fun';

  if (!publicKey || !privateKey) {
    let config = await VapidConfig.findOne().lean();
    if (!config) {
      const generated = webpush.generateVAPIDKeys();
      const created = await VapidConfig.create({
        publicKey: generated.publicKey,
        privateKey: generated.privateKey,
        subject,
      });
      config = created.toObject();
      console.log('🔔 Generated & persisted Web Push VAPID keys in MongoDB');
    }
    publicKey = config.publicKey;
    privateKey = config.privateKey;
  }

  webpush.setVapidDetails(subject, publicKey, privateKey);
  vapidKeysCache = { publicKey, privateKey, subject };
  initialized = true;
  return vapidKeysCache;
}

/**
 * Returns the public VAPID key for client PushManager.subscribe()
 */
async function getPublicVapidKey() {
  const keys = await ensureVapidInitialized();
  return keys.publicKey;
}

/**
 * Sends a native background Web Push notification ONLY to active, non-archived authenticated staff/admin devices.
 * Automatically purges orphaned/deactivated/revoked subscriptions and deduplicates by endpoint.
 */
async function sendBackgroundPushNotification({
  title,
  body,
  url = '/',
  tag = 'grid-alert',
  priority = 'normal',
  targetUserIds = null,
} = {}) {
  try {
    await ensureVapidInitialized();

    const query = {};
    if (Array.isArray(targetUserIds) && targetUserIds.length > 0) {
      query.user = { $in: targetUserIds };
    }

    const rawSubscriptions = await PushSubscription.find(query)
      .populate('user', 'isActive isArchived status')
      .lean();
    if (!rawSubscriptions.length) return { sent: 0 };

    const staleIds = [];
    const uniqueByEndpoint = new Map();

    for (const sub of rawSubscriptions) {
      const u = sub.user;
      const isAuthorizedActiveUser =
        Boolean(u) &&
        u.isActive !== false &&
        u.isArchived !== true &&
        u.status !== 'inactive';

      if (!isAuthorizedActiveUser) {
        staleIds.push(sub._id);
        continue;
      }

      if (sub.endpoint && !uniqueByEndpoint.has(sub.endpoint)) {
        uniqueByEndpoint.set(sub.endpoint, sub);
      }
    }

    if (staleIds.length > 0) {
      PushSubscription.deleteMany({ _id: { $in: staleIds } }).catch(() => {});
    }

    const subscriptions = Array.from(uniqueByEndpoint.values());
    if (!subscriptions.length) return { sent: 0 };

    const iconUrl = await getActivePushIconUrl();

    const payload = JSON.stringify({
      title: title || 'The Grid — Console Alert',
      body: body || '',
      url: url || '/',
      tag: tag || `grid-${Date.now()}`,
      priority,
      icon: iconUrl,
      badge: iconUrl,
      timestamp: Date.now(),
    });

    let sent = 0;
    await Promise.all(
      subscriptions.map(async (sub) => {
        try {
          await webpush.sendNotification(
            {
              endpoint: sub.endpoint,
              keys: {
                p256dh: sub.keys.p256dh,
                auth: sub.keys.auth,
              },
            },
            payload,
            {
              TTL: 60 * 60, // 1 hour
              urgency:
                priority === 'critical' || priority === 'important'
                  ? 'high'
                  : 'normal',
            }
          );
          sent += 1;
        } catch (err) {
          // 404/410 = expired/revoked; 400/401/403 = VAPID key mismatch or invalid FCM token
          console.warn(
            `[webPushService] Delivery failed (${err.statusCode || 'err'}) for ${sub.platform || 'device'}:`,
            err.body || err.message
          );
          if ([400, 401, 403, 404, 410].includes(err.statusCode)) {
            await PushSubscription.deleteOne({ _id: sub._id }).catch(() => {});
          }
        }
      })
    );

    return { sent };
  } catch (err) {
    console.error('[webPushService] Push dispatch error:', err.message);
    return { sent: 0 };
  }
}

module.exports = {
  ensureVapidInitialized,
  getPublicVapidKey,
  sendBackgroundPushNotification,
  clearBrandIconCache,
};
