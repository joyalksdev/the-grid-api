// models/ServiceLog.js
const mongoose = require('mongoose');

const ServiceLogSchema = new mongoose.Schema(
  {
    // Legacy & optional hardware link (null for general app activity / audit / error events)
    device: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Hardware',
      default: null,
    },
    tagId: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
    },
    // Developer Event & Audit Log fields
    eventType: {
      type: String,
      uppercase: true,
      trim: true,
      default: 'SYSTEM_EVENT',
    },
    category: {
      type: String,
      enum: [
        'logs',
        'users',
        'bookings',
        'tasks',
        'pricing',
        'games',
        'screens',
        'hardware',
        'auth',
        'error',
        'system',
        'network',
        'software',
        'console',
        'maintenance',
      ],
      default: 'system',
    },
    severity: {
      type: String,
      enum: ['info', 'warning', 'danger', 'critical', 'success'],
      default: 'info',
    },
    priority: {
      type: String,
      enum: ['low', 'medium', 'high', 'critical'],
      default: 'medium',
    },
    issueDescription: {
      type: String,
      required: [true, 'Event or issue description is required'],
      trim: true,
    },
    actionTaken: {
      type: String,
      trim: true,
      default: '',
    },
    actorName: {
      type: String,
      trim: true,
      default: 'System',
    },
    servicedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    targetId: {
      type: String,
      default: null,
    },
    targetModel: {
      type: String,
      default: null,
    },
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    cost: {
      type: Number,
      default: 0,
      min: 0,
    },
    status: {
      type: String,
      enum: ['logged', 'reported', 'in_repair', 'resolved'],
      default: 'logged',
    },
    resolvedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

ServiceLogSchema.index({ createdAt: -1 });
ServiceLogSchema.index({ category: 1, severity: 1 });
ServiceLogSchema.index({ eventType: 1 });

module.exports = mongoose.model('ServiceLog', ServiceLogSchema);
