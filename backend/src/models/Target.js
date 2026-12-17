const mongoose = require('mongoose');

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
  const FREQUENCY_MINUTES = {
    'Every 15 Mins': 15,
    'Every 30 Mins': 30,
    'Every Hour': 60,
    'Every 6 Hours': 360,
    'Every 12 Hours': 720,
    Daily: 1440,
  };
  const DEFAULT_FREQUENCY_MINUTES = 1440;

  const parseScheduleTime = (scheduleTime = '00:00') => {
    const time = String(scheduleTime).trim();
    const match24 = time.match(/^(\d{1,2}):(\d{2})$/);
    if (match24) {
      return {
        hour: Math.min(23, Math.max(0, parseInt(match24[1], 10))),
        minute: Math.min(59, Math.max(0, parseInt(match24[2], 10))),
      };
    }
    const match12 = time.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
    if (match12) {
      let hour = parseInt(match12[1], 10);
      const minute = Math.min(59, Math.max(0, parseInt(match12[2], 10)));
      const isPM = match12[3].toUpperCase() === 'PM';
      if (isPM && hour !== 12) hour += 12;
      if (!isPM && hour === 12) hour = 0;
      return { hour: Math.min(23, Math.max(0, hour)), minute };
    }
    return { hour: 0, minute: 0 };
  };

  const frequency = target.frequency || '';
  const scheduleTime = target.scheduleTime || '00:00';
  const intervalMinutes = FREQUENCY_MINUTES[frequency] !== undefined
    ? FREQUENCY_MINUTES[frequency]
    : DEFAULT_FREQUENCY_MINUTES;
  const { hour, minute } = parseScheduleTime(scheduleTime);

  const base = new Date(from);
  base.setHours(hour, minute, 0, 0);

  const daysInterval = Math.floor(intervalMinutes / 1440);

  if (daysInterval >= 1) {
    // Daily or longer: next occurrence at scheduleTime on or after base
    if (base <= from) {
      base.setDate(base.getDate() + daysInterval);
    }
    return base;
  }

  // Sub-daily intervals: find the next interval boundary at or after scheduleTime
  const baseTime = base.getTime();
  const intervalMs = intervalMinutes * 60 * 1000;
  let nextDue = new Date(Math.ceil((from.getTime() - baseTime) / intervalMs) * intervalMs + baseTime);
  if (nextDue < base) {
    nextDue = new Date(baseTime);
  }
  if (nextDue <= from) {
    nextDue = new Date(nextDue.getTime() + intervalMs);
  }
  return nextDue;
};

module.exports = Target;