// backend/models/PushSubscription.js
const mongoose = require('mongoose');

const PushSubscriptionSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    endpoint: {
      type: String,
      required: true,
      unique: true,
    },
    keys: {
      p256dh: {
        type: String,
        required: true,
      },
      auth: {
        type: String,
        required: true,
      },
    },
    userAgent: {
      type: String,
      default: '',
    },
    platform: {
      type: String,
      default: 'web',
    },
  },
  {
    timestamps: true,
  }
);

PushSubscriptionSchema.index({ user: 1 });

module.exports = mongoose.model('PushSubscription', PushSubscriptionSchema);
