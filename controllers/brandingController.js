// backend/controllers/brandingController.js — Public read, Dynamic PWA Manifest, Admin/Owner update & Occasion Presets
const BrandSettings = require('../models/BrandSettings');
const cloudinary = require('../config/cloudinary');
const { getIO } = require('../socket');
const { logAppEvent } = require('../utils/serviceLogger');
const { clearBrandIconCache } = require('../utils/webPushService');

const DEFAULTS = {
  appName: 'THE GRID',
  shortName: 'The Grid',
  logoUrl: '/logo.png',
  faviconUrl: '/grid.ico',
  appIconUrl: '/logo.png',
  iconBgColor: '#05070E',
  occasionName: '',
  ambientEffect: 'none',
};

const VALID_EFFECTS = new Set(['none', 'snow', 'sparkle', 'confetti']);

function sanitizeAssetUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return trimmed;
  }
  if (/^data:image\/(svg\+xml|png|x-icon|vnd\.microsoft\.icon|webp);base64,/i.test(trimmed)) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Strips executable script tags and inline event handlers from uploaded SVGs for strict XSS safety.
 */
function sanitizeSvgString(svgText) {
  return String(svgText || '')
    .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '')
    .replace(/<foreignObject[\s\S]*?>[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/javascript:/gi, '');
}

/**
 * Uploads a multer memory-buffered file (PNG, JPG, WEBP, SVG, ICO) to Cloudinary cleanly.
 * For SVG/ICO, falls back gracefully to a safe base64 data URI if Cloudinary restricts raw vector/ico format.
 */
async function storeBrandAssetFile(file, fieldLabel) {
  if (!file || !file.buffer) return null;

  const origName = String(file.originalname || '').toLowerCase();
  const mime = String(file.mimetype || '').toLowerCase();
  const isSvg = mime.includes('svg') || origName.endsWith('.svg');
  const isIco = mime.includes('icon') || origName.endsWith('.ico');

  let bufferToStore = file.buffer;
  let effectiveMime = mime || 'image/png';

  if (isSvg) {
    const cleanSvg = sanitizeSvgString(file.buffer.toString('utf8'));
    bufferToStore = Buffer.from(cleanSvg, 'utf8');
    effectiveMime = 'image/svg+xml';
  } else if (isIco) {
    effectiveMime = 'image/x-icon';
  }

  const dataUri = `data:${effectiveMime};base64,${bufferToStore.toString('base64')}`;

  try {
    const uploadOpts = {
      folder: 'grid_branding',
      public_id: `${fieldLabel}_${Date.now()}`,
      resource_type: 'image',
    };
    const result = await cloudinary.uploader.upload(dataUri, uploadOpts);
    if (result?.secure_url) {
      return result.secure_url;
    }
  } catch (cloudErr) {
    // If Cloudinary rejects SVG/ICO due to account format rules, safely persist compact inline data URI
    if ((isSvg || isIco) && bufferToStore.length <= 220 * 1024) {
      console.warn(
        `[Branding] Cloudinary skipped ${fieldLabel} (${cloudErr.message}); using sanitized inline data URI.`
      );
      return dataUri;
    }
    throw cloudErr;
  }

  return dataUri;
}

function sanitizeHexColor(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'none' || trimmed === 'transparent') {
    return 'none';
  }
  if (/^#[0-9a-f]{6}$/.test(trimmed)) {
    return trimmed.toUpperCase();
  }
  return null;
}

function formatBrandingPayload(settings) {
  return {
    appName: settings?.appName || DEFAULTS.appName,
    shortName: settings?.shortName || DEFAULTS.shortName,
    logoUrl: settings?.logoUrl || DEFAULTS.logoUrl,
    faviconUrl: settings?.faviconUrl || DEFAULTS.faviconUrl,
    appIconUrl: settings?.appIconUrl || settings?.logoUrl || DEFAULTS.appIconUrl,
    iconBgColor: settings?.iconBgColor || DEFAULTS.iconBgColor,
    occasionName: settings?.occasionName || '',
    ambientEffect: VALID_EFFECTS.has(settings?.ambientEffect)
      ? settings.ambientEffect
      : 'none',
    presets: Array.isArray(settings?.presets) ? settings.presets : [],
    updatedAt: settings?.updatedAt || null,
    updatedByName: settings?.updatedByName || '',
  };
}

/**
 * Transforms a Cloudinary asset URL into a square padded PNG icon of exact dimensions
 * with the chosen Home Screen tile background color so iOS & Android PWA icons look native.
 */
function buildSizedIconUrl(rawUrl, size, bgHex, originFallback) {
  if (!rawUrl) return `${originFallback}/logo.png`;

  if (rawUrl.startsWith('data:')) {
    return rawUrl;
  }

  if (rawUrl.startsWith('/')) {
    return originFallback ? `${originFallback}${rawUrl}` : rawUrl;
  }

  // Apply Cloudinary square sizing — full-bleed (no app bg) when bgHex === 'none', padded tile otherwise
  if (rawUrl.includes('res.cloudinary.com') && rawUrl.includes('/image/upload/')) {
    if (bgHex === 'none') {
      const transform = `w_${size},h_${size},c_fill,g_auto,f_png`;
      return rawUrl.replace('/image/upload/', `/image/upload/${transform}/`);
    }
    const safeHex = (bgHex || '#05070E').replace('#', '');
    const pad = Math.round(size * 0.82);
    const transform = `w_${pad},h_${pad},c_fit/w_${size},h_${size},c_pad,b_rgb:${safeHex},f_png`;
    return rawUrl.replace('/image/upload/', `/image/upload/${transform}/`);
  }

  return rawUrl;
}

/**
 * @desc    Get active app branding (logo, favicon, Home Screen icon, occasion theme, presets)
 * @route   GET /api/branding
 * @access  Public
 */
const getBranding = async (req, res) => {
  try {
    const settings = await BrandSettings.findOne({ key: 'default' }).lean();
    res.json(formatBrandingPayload(settings));
  } catch (err) {
    console.error('[Branding] Failed to fetch settings:', err.message);
    res.json({ ...DEFAULTS, presets: [], updatedAt: null, updatedByName: '' });
  }
};

/**
 * @desc    Serve a live dynamic Web App Manifest so "Add to Home Screen" uses the active custom App Icon & Occasion Name
 * @route   GET /api/branding/manifest.webmanifest
 * @access  Public
 */
const getDynamicManifest = async (req, res) => {
  try {
    const settings = await BrandSettings.findOne({ key: 'default' }).lean();
    const brand = formatBrandingPayload(settings);

    const rawOrigin = typeof req.query?.origin === 'string' ? req.query.origin.trim() : '';
    let origin = process.env.CLIENT_URL || 'https://app.thegridgaming.fun';
    if (rawOrigin) {
      try {
        const parsed = new URL(rawOrigin);
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
          origin = parsed.origin;
        }
      } catch {
        // Keep default origin
      }
    }

    const icon192 = buildSizedIconUrl(brand.appIconUrl, 192, brand.iconBgColor, origin);
    const icon512 = buildSizedIconUrl(brand.appIconUrl, 512, brand.iconBgColor, origin);

    const manifestBg =
      brand.iconBgColor && brand.iconBgColor !== 'none'
        ? brand.iconBgColor
        : '#05070E';

    const manifest = {
      name: `${brand.appName} — Console`,
      short_name: brand.shortName || 'The Grid',
      description: 'Private Lounge Operations Console',
      start_url: `${origin}/`,
      scope: `${origin}/`,
      display: 'standalone',
      display_override: ['standalone', 'window-controls-overlay'],
      orientation: 'portrait',
      background_color: manifestBg,
      theme_color: manifestBg,
      categories: ['business', 'productivity'],
      icons: [
        {
          src: icon192,
          sizes: '192x192',
          type: 'image/png',
          purpose: 'any',
        },
        {
          src: icon512,
          sizes: '512x512',
          type: 'image/png',
          purpose: 'any',
        },
        {
          src: icon512,
          sizes: '512x512',
          type: 'image/png',
          purpose: 'maskable',
        },
      ],
      shortcuts: [
        {
          name: 'Live Stations',
          short_name: 'Stations',
          url: `${origin}/screens`,
          icons: [{ src: icon192, sizes: '192x192' }],
        },
        {
          name: 'Bookings',
          short_name: 'Bookings',
          url: `${origin}/booking`,
          icons: [{ src: icon192, sizes: '192x192' }],
        },
        {
          name: 'Floor Checklist',
          short_name: 'Tasks',
          url: `${origin}/tasks`,
          icons: [{ src: icon192, sizes: '192x192' }],
        },
      ],
    };

    res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.json(manifest);
  } catch (err) {
    console.error('[Branding] Dynamic manifest error:', err.message);
    res.status(500).json({ error: 'Failed to generate manifest' });
  }
};

/**
 * @desc    Update app logo, favicon, Home Screen app icon, tile color, and occasion theme
 * @route   PUT /api/branding
 * @access  Private (Admin / Owner)
 */
const updateBranding = async (req, res) => {
  try {
    let settings = await BrandSettings.findOne({ key: 'default' });
    if (!settings) {
      settings = new BrandSettings({ key: 'default', ...DEFAULTS });
    }

    const before = {
      appName: settings.appName,
      shortName: settings.shortName,
      logoUrl: settings.logoUrl,
      faviconUrl: settings.faviconUrl,
      appIconUrl: settings.appIconUrl,
      iconBgColor: settings.iconBgColor,
      occasionName: settings.occasionName,
      ambientEffect: settings.ambientEffect,
    };

    const {
      appName,
      shortName,
      logoUrl,
      faviconUrl,
      appIconUrl,
      iconBgColor,
      occasionName,
      ambientEffect,
      resetLogo,
      resetFavicon,
      resetAppIcon,
      useLogoAsAppIcon,
    } = req.body || {};

    if (typeof appName === 'string' && appName.trim().length > 0) {
      settings.appName = appName.trim().slice(0, 48);
    }

    if (typeof shortName === 'string' && shortName.trim().length > 0) {
      settings.shortName = shortName.trim().slice(0, 20);
    }

    if (occasionName !== undefined) {
      settings.occasionName = String(occasionName || '').trim().slice(0, 36);
    }

    if (ambientEffect !== undefined) {
      const cleanEffect = String(ambientEffect).trim().toLowerCase();
      if (VALID_EFFECTS.has(cleanEffect)) {
        settings.ambientEffect = cleanEffect;
      }
    }

    if (iconBgColor !== undefined && String(iconBgColor).trim() !== '') {
      const safeColor = sanitizeHexColor(iconBgColor);
      if (!safeColor) {
        return res.status(400).json({ error: 'Icon background color must be a valid 6-digit hex color (e.g. #05070E).' });
      }
      settings.iconBgColor = safeColor;
    }

    // Logo update
    if (resetLogo === 'true' || resetLogo === true) {
      settings.logoUrl = DEFAULTS.logoUrl;
    } else if (req.files?.logo?.[0]) {
      settings.logoUrl = await storeBrandAssetFile(req.files.logo[0], 'logo');
    } else if (logoUrl !== undefined && String(logoUrl).trim() !== '') {
      const safeLogo = sanitizeAssetUrl(logoUrl);
      if (!safeLogo) {
        return res.status(400).json({ error: 'Logo URL must be a valid https:// URL or /relative path.' });
      }
      settings.logoUrl = safeLogo;
    }

    // Favicon update
    if (resetFavicon === 'true' || resetFavicon === true) {
      settings.faviconUrl = DEFAULTS.faviconUrl;
    } else if (req.files?.favicon?.[0]) {
      settings.faviconUrl = await storeBrandAssetFile(req.files.favicon[0], 'favicon');
    } else if (faviconUrl !== undefined && String(faviconUrl).trim() !== '') {
      const safeFavicon = sanitizeAssetUrl(faviconUrl);
      if (!safeFavicon) {
        return res.status(400).json({ error: 'Favicon URL must be a valid https:// URL or /relative path.' });
      }
      settings.faviconUrl = safeFavicon;
    }

    // Home Screen App Icon update
    if (resetAppIcon === 'true' || resetAppIcon === true) {
      settings.appIconUrl = DEFAULTS.appIconUrl;
    } else if (useLogoAsAppIcon === 'true' || useLogoAsAppIcon === true) {
      settings.appIconUrl = settings.logoUrl;
    } else if (req.files?.appIcon?.[0]) {
      settings.appIconUrl = await storeBrandAssetFile(req.files.appIcon[0], 'app_icon');
    } else if (appIconUrl !== undefined && String(appIconUrl).trim() !== '') {
      const safeAppIcon = sanitizeAssetUrl(appIconUrl);
      if (!safeAppIcon) {
        return res.status(400).json({ error: 'Home Screen App Icon URL must be a valid https:// URL or /relative path.' });
      }
      settings.appIconUrl = safeAppIcon;
    }

    settings.updatedBy = req.user?._id || null;
    settings.updatedByName = req.user?.name || req.user?.username || 'Admin';

    await settings.save();
    clearBrandIconCache();

    const payload = formatBrandingPayload(settings);

    try {
      getIO().emit('branding_updated', payload);
    } catch (_) {}

    logAppEvent({
      req,
      action: 'BRANDING_UPDATED',
      category: 'settings',
      severity: 'info',
      title: `Updated workspace branding${settings.occasionName ? ` (${settings.occasionName})` : ''}`,
      details: `App: ${settings.appName} (${settings.shortName}) · Effect: ${settings.ambientEffect} · Tile: ${settings.iconBgColor}`,
      targetId: 'default',
      targetModel: 'BrandSettings',
      metadata: { before, after: payload },
    });

    res.json({
      message: 'Branding updated successfully',
      branding: payload,
    });
  } catch (err) {
    console.error('[Branding] Update error:', err.message);
    res.status(500).json({ error: err.message || 'Failed to update branding' });
  }
};

/**
 * @desc    Save current active branding as a reusable seasonal/occasion preset
 * @route   POST /api/branding/presets
 * @access  Private (Admin / Owner)
 */
const saveBrandingPreset = async (req, res) => {
  try {
    const presetName = String(req.body?.name || '').trim().slice(0, 40);
    if (!presetName) {
      return res.status(400).json({ error: 'Please provide a preset name (e.g. Christmas 2026).' });
    }

    let settings = await BrandSettings.findOne({ key: 'default' });
    if (!settings) {
      settings = new BrandSettings({ key: 'default', ...DEFAULTS });
    }

    if (settings.presets.length >= 12) {
      return res.status(400).json({ error: 'Maximum of 12 saved occasion kits reached. Delete an older preset first.' });
    }

    settings.presets.unshift({
      name: presetName,
      appName: settings.appName || DEFAULTS.appName,
      shortName: settings.shortName || DEFAULTS.shortName,
      logoUrl: settings.logoUrl || DEFAULTS.logoUrl,
      faviconUrl: settings.faviconUrl || DEFAULTS.faviconUrl,
      appIconUrl: settings.appIconUrl || settings.logoUrl || DEFAULTS.appIconUrl,
      iconBgColor: settings.iconBgColor || DEFAULTS.iconBgColor,
      occasionName: settings.occasionName || presetName,
      ambientEffect: settings.ambientEffect || 'none',
    });

    await settings.save();

    const payload = formatBrandingPayload(settings);
    try {
      getIO().emit('branding_updated', payload);
    } catch (_) {}

    res.status(201).json({
      message: `Saved occasion kit "${presetName}"`,
      branding: payload,
    });
  } catch (err) {
    console.error('[Branding] Save preset error:', err.message);
    res.status(500).json({ error: err.message || 'Failed to save preset' });
  }
};

/**
 * @desc    1-Click activate a saved occasion preset
 * @route   POST /api/branding/presets/:presetId/apply
 * @access  Private (Admin / Owner)
 */
const applyBrandingPreset = async (req, res) => {
  try {
    const { presetId } = req.params;
    const settings = await BrandSettings.findOne({ key: 'default' });
    if (!settings) {
      return res.status(404).json({ error: 'No branding settings found' });
    }

    const preset = settings.presets.id(presetId);
    if (!preset) {
      return res.status(404).json({ error: 'Occasion preset not found' });
    }

    settings.appName = preset.appName || DEFAULTS.appName;
    settings.shortName = preset.shortName || DEFAULTS.shortName;
    settings.logoUrl = preset.logoUrl || DEFAULTS.logoUrl;
    settings.faviconUrl = preset.faviconUrl || DEFAULTS.faviconUrl;
    settings.appIconUrl = preset.appIconUrl || preset.logoUrl || DEFAULTS.appIconUrl;
    settings.iconBgColor = preset.iconBgColor || DEFAULTS.iconBgColor;
    settings.occasionName = preset.occasionName || preset.name;
    settings.ambientEffect = preset.ambientEffect || 'none';
    settings.updatedBy = req.user?._id || null;
    settings.updatedByName = req.user?.name || req.user?.username || 'Admin';

    await settings.save();
    clearBrandIconCache();

    const payload = formatBrandingPayload(settings);
    try {
      getIO().emit('branding_updated', payload);
    } catch (_) {}

    logAppEvent({
      req,
      action: 'BRANDING_PRESET_APPLIED',
      category: 'settings',
      severity: 'info',
      title: `Activated occasion branding kit "${preset.name}"`,
      details: `App: ${settings.appName} (${settings.shortName}) · Effect: ${settings.ambientEffect}`,
      targetId: String(preset._id),
      targetModel: 'BrandSettings',
    });

    res.json({
      message: `Activated "${preset.name}"`,
      branding: payload,
    });
  } catch (err) {
    console.error('[Branding] Apply preset error:', err.message);
    res.status(500).json({ error: err.message || 'Failed to apply preset' });
  }
};

/**
 * @desc    Delete a saved occasion preset
 * @route   DELETE /api/branding/presets/:presetId
 * @access  Private (Admin / Owner)
 */
const deleteBrandingPreset = async (req, res) => {
  try {
    const { presetId } = req.params;
    const settings = await BrandSettings.findOne({ key: 'default' });
    if (!settings) {
      return res.status(404).json({ error: 'No branding settings found' });
    }

    const preset = settings.presets.id(presetId);
    if (!preset) {
      return res.status(404).json({ error: 'Occasion preset not found' });
    }

    preset.deleteOne();
    await settings.save();

    const payload = formatBrandingPayload(settings);
    try {
      getIO().emit('branding_updated', payload);
    } catch (_) {}

    res.json({
      message: 'Occasion preset removed',
      branding: payload,
    });
  } catch (err) {
    console.error('[Branding] Delete preset error:', err.message);
    res.status(500).json({ error: err.message || 'Failed to delete preset' });
  }
};

module.exports = {
  getBranding,
  getDynamicManifest,
  updateBranding,
  saveBrandingPreset,
  applyBrandingPreset,
  deleteBrandingPreset,
};
