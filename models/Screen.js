const mongoose = require('mongoose');

/**
 * Session schema embedded within Screen
 * Represents an active gaming session
 */
const sessionSchema = new mongoose.Schema({
  player: {
    type: String,
    required: true
  },
  mode: {
    type: String,
    enum: ['Single', 'Dual', 'Triple', 'Big', 'SimDrive', 'GTA 6', 'GTA6_Launch'],
    required: true
  },
  playersCount: {
    type: Number,
    default: 1
  },
  duration: {
    type: Number,
    required: true
  },
  estimatedCost: {
    type: Number,
    required: true
  },
  startTime: {
    type: Date,
    required: true
  },
  endTime: {
    type: Date,
    required: true
  },
  isPrepaid: {
    type: Boolean,
    default: false
  },
  paidAmount: {
    type: Number,
    default: 0
  },
  discountAmount: {
    type: Number,
    default: 0
  },
  paymentType: {
    type: String,
    enum: ['Cash', 'UPI', 'Card', 'Split', null],
    default: null
  },
  splitDetails: {
    cashAmount: { type: Number, default: 0 },
    upiAmount: { type: Number, default: 0 }
  },
  paidAt: {
    type: Date,
    default: null
  }
}, { _id: false });

/**
 * Screen schema
 * Represents a gaming station/terminal
 */
const ScreenSchema = new mongoose.Schema({
  screenId: {
    type: Number,
    required: true,
    unique: true
  },
  name: {
    type: String,
    required: true
  },
  type: {
    type: String,
    enum: ['Console', 'SimDrive'],
    required: true
  },
  status: {
    type: String,
    enum: ['available', 'occupied'],
    default: 'available'
  },
  activeSession: {
    type: sessionSchema,
    default: null
  }
}, {
  timestamps: false
});

// Secondary indexes for performance
ScreenSchema.index({ status: 1 });

const Screen = mongoose.model('Screen', ScreenSchema);

module.exports = Screen;