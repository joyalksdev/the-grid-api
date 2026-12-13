// backend/models/BrandSettings.js — Singleton workspace branding, Home Screen icon & seasonal occasion presets
const mongoose = require('mongoose');

const BrandPresetSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 40,
    },
    appName: {
      type: String,
      default: 'THE GRID',
      trim: true,
      maxlength: 48,
    },
    shortName: {
      type: String,
      default: 'The Grid',
      trim: true,
      maxlength: 20,
    },
    logoUrl: {
      type: String,
      default: '/logo.png',
      trim: true,
    },
    faviconUrl: {
      type: String,
      default: '/grid.ico',
      trim: true,
    },
    appIconUrl: {
      type: String,
      default: '/logo.png',
      trim: true,
    },
    iconBgColor: {
      type: String,
      default: '#05070E',
      trim: true,
    },
    occasionName: {
      type: String,
      default: '',
      trim: true,
      maxlength: 36,
    },
    ambientEffect: {
      type: String,
      enum: ['none', 'snow', 'sparkle', 'confetti'],
      default: 'none',
    },
  },
  { timestamps: true }
);

const BrandSettingsSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      default: 'default',
      unique: true,
    },
    appName: {
      type: String,
      default: 'THE GRID',
      trim: true,
      maxlength: 48,
    },
    shortName: {
      type: String,
      default: 'The Grid',
      trim: true,
      maxlength: 20,
    },
    logoUrl: {
      type: String,
      default: '/logo.png',
      trim: true,
    },
    faviconUrl: {
      type: String,
      default: '/grid.ico',
      trim: true,
    },
    appIconUrl: {
      type: String,
      default: '/logo.png',
      trim: true,
    },
    iconBgColor: {
      type: String,
      default: '#05070E',
      trim: true,
    },
    occasionName: {
      type: String,
      default: '',
      trim: true,
      maxlength: 36,
    },
    ambientEffect: {
      type: String,
      enum: ['none', 'snow', 'sparkle', 'confetti'],
      default: 'none',
    },
    presets: {
      type: [BrandPresetSchema],
      default: [],
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    updatedByName: {
      type: String,
      default: '',
    },
  },
  {
    timestamps: true,
  }
);

module.exports = mongoose.model('BrandSettings', BrandSettingsSchema);
