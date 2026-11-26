// backend/config/pricing.js
const DEFAULT_PRICING_MATRIX = {
  Single: {
    sessions: { 15: 50, 30: 90, 60: 160 },
    extensions: { 15: 50, 30: 80, 60: 130 }
  },
  Dual: {
    sessions: { 15: 80, 30: 140, 60: 250 },
    extensions: { 15: 80, 30: 120, 60: 190 }
  },
  Triple: {
    sessions: { 15: 100, 30: 180, 60: 310 },
    extensions: { 15: 100, 30: 160, 60: 270 }
  },
  Big: {
    sessions: { 15: 120, 30: 220, 60: 380 },
    extensions: { 15: 120, 30: 200, 60: 340 }
  },
  SimDrive: {
    sessions: { 15: 90, 30: 170, 60: 290 },
    extensions: { 15: 80, 30: 150, 60: 260 }
  },
  'GTA 6': {
    sessions: { 30: 150, 60: 250 },
    extensions: { 30: 130, 60: 230 }
  }
};

function isGta6Mode(mode) {
  if (!mode) return false;
  const s = String(mode).trim();
  return s === 'GTA 6' || s === 'GTA6_Launch' || s === 'GTA6' || /^gta\s*(6|vi)/i.test(s);
}

function normalizeModeName(mode) {
  if (!mode) return 'Single';
  if (isGta6Mode(mode)) return 'GTA 6';
  return String(mode).trim();
}

const calculateSessionCost = (mode, duration, isExtension = false, activeMatrix = DEFAULT_PRICING_MATRIX) => {
  const category = isExtension ? 'extensions' : 'sessions';
  const normalized = normalizeModeName(mode);
  const modePricing =
    activeMatrix[normalized] ||
    activeMatrix[mode] ||
    (isGta6Mode(mode) ? activeMatrix['GTA 6'] || activeMatrix.GTA6_Launch : null);

  if (!modePricing || !modePricing[category] || !modePricing[category][duration]) {
    return 0;
  }

  return modePricing[category][duration];
};

const getAvailableDurations = (mode) => (isGta6Mode(mode) ? [30, 60] : [15, 30, 60]);

const getPlayersCount = (mode) => {
  if (mode === 'SimDrive' || mode === 'Single' || isGta6Mode(mode)) return 1;
  if (mode === 'Dual') return 2;
  if (mode === 'Triple') return 3;
  if (mode === 'Big') return 4;
  return 1;
};

module.exports = {
  DEFAULT_PRICING_MATRIX,
  isGta6Mode,
  normalizeModeName,
  calculateSessionCost,
  getAvailableDurations,
  getPlayersCount
};