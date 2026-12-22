const mongoose = require('mongoose');
const { computeNextRunAt, isValidTimezone, DEFAULT_TIMEZONE } = require('../utils/schedule');

const targetSchema = new mongoose.Schema(
  {
    url: {
      type: String,
      required: [true, 'URL is required'],
      trim: true,
      index: true,
    },
    name: {
      type: String,
      trim: true,
      default: '',
    },
    scheduleTime: {
      type: String,
      default: '00:00',
    },
    frequency: {
      type: String,
      trim: true,
      default: '',
      validate: {
        validator: (v) => !v || ['Every 15 Mins', 'Every 30 Mins', 'Every Hour', 'Every 6 Hours', 'Every 12 Hours', 'Daily'].includes(v),
        message: 'Invalid check frequency',
      },
    },
    alertEmail: {
      type: String,
      trim: true,
      default: '',
      validate: {
        validator: (v) => !v || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v),
        message: 'alertEmail must be a valid email address',
      },
    },
    expectedStatusCode: {
      type: Number,
      default: 200,
      min: 100,
      max: 599,
    },
    active: {
      type: Boolean,
      default: true,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      index: true,
    },
    // IANA timezone in which scheduleTime is interpreted (server timezone is never used).
    timezone: {
      type: String,
      default: DEFAULT_TIMEZONE,
      trim: true,
      validate: {
        validator: (v) => !v || isValidTimezone(v),
        message: 'Invalid timezone',
      },
    },
    nextRunAt: {
      type: Date,
      index: true,
    },
    lastRunAt: {
      type: Date,
    },
  },
  {
    timestamps: { createdAt: 'createdAt', updatedAt: 'updatedAt' },
  }
);

/**
 * Derive `name` from the URL hostname when it is not explicitly provided.
 */
targetSchema.pre('save', function (next) {
  if (!this.name) {
    try {
      this.name = new URL(this.url).hostname || '';
    } catch {
      this.name = '';
    }
  }
  next();
});

const Target = mongoose.model('Target', targetSchema);

/**
 * Compute the next run time for a target based on its frequency and scheduleTime.
 * @param {Object} target - The target document or object with frequency and scheduleTime
 * @param {Date} [from] - The reference time (defaults to now)
 * @returns {Date} The next scheduled run time
 */
Target.computeNextRunAt = function (target, from = new Date()) {
  return computeNextRunAt(target.scheduleTime || '00:00', target.frequency || '', target.timezone, from);
};

module.exports = Target;