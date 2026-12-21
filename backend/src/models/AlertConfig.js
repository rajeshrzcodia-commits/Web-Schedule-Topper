const mongoose = require('mongoose');

const alertConfigSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true, index: true },
  applyTo: { type: String, enum: ['All Schedules', 'Selected Schedules'], default: 'All Schedules' },
  scheduleIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Target' }],
  emailEnabled: { type: Boolean, default: false },
  alertEmail: { type: String, trim: true, default: '' },
  // Whether `alertEmail` may receive email: true for the login email or an OTP-verified address.
  alertEmailVerified: { type: Boolean, default: false },
  slackEnabled: { type: Boolean, default: false },
  slackWebhook: { type: String, trim: true, default: '' },
  webhookEnabled: { type: Boolean, default: false },
  webhookUrl: { type: String, trim: true, default: '' },
  notifyDown: { type: Boolean, default: false },
  notifyUp: { type: Boolean, default: false },
  failureThreshold: { type: Number, min: 1, max: 100, default: 3 },

  // Alter Email + OTP verification fields
  alterEmail: { type: String, trim: true, default: '' },
  alterEmailVerified: { type: Boolean, default: false },
  otpCode: { type: String, trim: true, default: '' },
  otpExpiry: { type: Date, default: null },
  otpAttempts: { type: Number, default: 0, min: 0 },
  otpLockedUntil: { type: Date, default: null },
  otpResendCooldownUntil: { type: Date, default: null },
}, { timestamps: true });

module.exports = mongoose.models.AlertConfig || mongoose.model('AlertConfig', alertConfigSchema);
