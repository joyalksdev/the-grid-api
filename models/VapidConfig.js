// backend/models/VapidConfig.js
const mongoose = require('mongoose');

const VapidConfigSchema = new mongoose.Schema(
  {
    publicKey: {
      type: String,
      required: true,
    },
    privateKey: {
      type: String,
      required: true,
    },
    subject: {
      type: String,
      default: 'mailto:support@thegridgaming.fun',
    },
  },
  {
    timestamps: true,
  }
);

module.exports = mongoose.model('VapidConfig', VapidConfigSchema);
