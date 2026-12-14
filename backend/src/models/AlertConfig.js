const mongoose = require('mongoose');

const alertConfigSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true, index: true },
  applyTo: { type: String, enum: ['All Schedules', 'Selected Schedules'], default: 'All Schedules' },
  scheduleIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Target' }],
  emailEnabled: { type: Boolean, default: false },
  alertEmail: { type: String, trim: true, default: '' },
  slackEnabled: { type: Boolean, default: false },
  slackWebhook: { type: String, trim: true, default: '' },
  webhookEnabled: { type: Boolean, default: false },
  webhookUrl: { type: String, trim: true, default: '' },
  notifyDown: { type: Boolean, default: false },
  notifyUp: { type: Boolean, default: false },
  failureThreshold: { type: Number, min: 1, max: 100, default: 3 },
}, { timestamps: true });

module.exports = mongoose.models.AlertConfig || mongoose.model('AlertConfig', alertConfigSchema);
