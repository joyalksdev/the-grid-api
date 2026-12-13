// backend/middleware/brandUpload.js — Memory-buffered multer uploader supporting PNG, JPG, WEBP, SVG & ICO brand assets
const multer = require('multer');

const ALLOWED_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/svg+xml',
  'image/x-icon',
  'image/vnd.microsoft.icon',
  'application/octet-stream', // Some browsers/OS send .ico with generic octet-stream
]);

const ALLOWED_EXT_RE = /\.(png|jpe?g|webp|svg|ico)$/i;

const brandUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 3 * 1024 * 1024 }, // 3MB max per brand asset
  fileFilter: (req, file, cb) => {
    const mimeOk = ALLOWED_MIMES.has(String(file.mimetype || '').toLowerCase());
    const extOk = ALLOWED_EXT_RE.test(String(file.originalname || ''));
    if (mimeOk || extOk) {
      return cb(null, true);
    }
    return cb(
      new Error('Unsupported file format. Please upload PNG, JPG, WEBP, SVG, or ICO.')
    );
  },
});

module.exports = brandUpload;
