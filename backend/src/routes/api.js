const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const mongoose = require('mongoose');
const ScanResult = require('../models/ScanResult');
const EmailLog = require('../models/EmailLog');
const Target = require('../models/Target');
const User = require('../models/User');
const AlertConfig = require('../models/AlertConfig');
const { isDbConnected } = require('../config/mongoose');
const { config } = require('../config/env');
const { triggerManualScan, triggerTargetScan, clearTargetRuntimeState, isRunning } = require('../services/scheduler');
const { validateTargetUrl } = require('../services/csvService');
const { createLogger } = require('../config/logger');
const {
  sendConfirmation,
  sendConfiguredNotification,
  sendOtpEmail,
  maskEmail,
  UNVERIFIED_RECIPIENT_ERROR,
  generateOtp,
  hashOtp,
  OTP_EXPIRY_MINUTES,
  OTP_MAX_ATTEMPTS,
  OTP_LOCKOUT_MINUTES,
  OTP_RESEND_COOLDOWN_SECONDS,
} = require('../services/emailService');
const { validateWebhookUrl } = require('../services/webhookSecurity');
const { requireAuth } = require('../middleware/authMiddleware');
const { alertTestLimiter, otpLimiter, targetCreateLimiter } = require('../middleware/rateLimit');
const { getEffectivePlan } = require('../config/plans');
const { normalizeEmail, isVerifiedAlertEmail } = require('../services/alertEmailVerification');

const logger = createLogger('api');

const MAX_RESULT_LIMIT = 1000;
const DEFAULT_RESULT_LIMIT = 100;
const CONFIRMATION_EMAIL_TIMEOUT_MS = 20000;
const alertConfigDefaults = (email = '') => ({ applyTo: 'All Schedules', scheduleIds: [], emailEnabled: false, alertEmail: email, slackEnabled: false, slackWebhook: '', webhookEnabled: false, webhookUrl: '', notifyDown: false, notifyUp: false, failureThreshold: 3 });

const validateAlertConfig = (body) => {
  const fields = ['emailEnabled', 'slackEnabled', 'webhookEnabled', 'notifyDown', 'notifyUp'];
  if (!['All Schedules', 'Selected Schedules'].includes(body.applyTo)) return 'Invalid schedule selection';
  if (fields.some((field) => body[field] !== undefined && typeof body[field] !== 'boolean')) return 'Alert toggles must be boolean';
  const threshold = Number(body.failureThreshold);
  if (!Number.isInteger(threshold) || threshold < 1 || threshold > 100) return 'failureThreshold must be an integer from 1 to 100';
  if (body.alertEmail !== undefined && typeof body.alertEmail !== 'string') return 'alertEmail must be a string';
  const alertEmail = typeof body.alertEmail === 'string' ? body.alertEmail.trim() : '';
  if (body.emailEnabled === true && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(alertEmail)) return 'A valid alertEmail is required when email alerts are enabled';
  if (alertEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(alertEmail)) return 'alertEmail must be a valid email address';
  for (const field of ['slackWebhook', 'webhookUrl']) {
    if (body[field] !== undefined && typeof body[field] !== 'string') return `${field} must be a string`;
    const value = typeof body[field] === 'string' ? body[field].trim() : '';
    if (field === 'slackWebhook' && body.slackEnabled === true && !value) return 'slackWebhook is required when Slack integration is enabled';
    if (field === 'webhookUrl' && body.webhookEnabled === true && !value) return 'webhookUrl is required when webhooks are enabled';
    if (value) {
      const webhookError = validateWebhookUrl(value, { field, slack: field === 'slackWebhook' });
      if (webhookError) return webhookError;
    }
  }
  if (body.applyTo === 'Selected Schedules' && (!Array.isArray(body.scheduleIds) || body.scheduleIds.some((id) => !mongoose.Types.ObjectId.isValid(id)))) return 'Select valid schedules';
  return null;
};

// OTP state (hash, attempts, lockout) never leaves the server.
const OTP_PRIVATE_FIELDS = ['otpCode', 'otpExpiry', 'otpAttempts', 'otpLockedUntil', 'otpResendCooldownUntil'];
const toPublicAlertConfig = (alertConfig, loginEmail) => {
  const publicConfig = { ...alertConfig };
  OTP_PRIVATE_FIELDS.forEach((field) => { delete publicConfig[field]; });
  publicConfig.alertEmailVerified = isVerifiedAlertEmail(publicConfig.alertEmail, { loginEmail, alertConfig });
  return publicConfig;
};

const otpSmtpConfig = (to) => ({
  host: config.smtp.host,
  port: config.smtp.port,
  secure: config.smtp.secure,
  user: config.smtp.user,
  pass: config.smtp.pass,
  from: config.smtp.from,
  to,
});

/**
 * Send a verification OTP to a newly saved alert email. Respects the existing lockout and
 * resend cooldown. Returns true when an email was sent.
 */
const issueAlertEmailOtp = async (userId, email, current) => {
  const now = new Date();
  if (current && current.otpLockedUntil && new Date(current.otpLockedUntil) > now) return false;
  if (current && current.otpResendCooldownUntil && new Date(current.otpResendCooldownUntil) > now) return false;

  const otpCode = generateOtp();
  await AlertConfig.updateOne({ userId }, {
    otpCode: hashOtp(otpCode),
    otpExpiry: new Date(now.getTime() + OTP_EXPIRY_MINUTES * 60 * 1000),
    otpAttempts: 0,
    otpLockedUntil: null,
    otpResendCooldownUntil: new Date(now.getTime() + OTP_RESEND_COOLDOWN_SECONDS * 1000),
  });
  try {
    await sendOtpEmail(otpSmtpConfig(email), email, otpCode);
    return true;
  } catch (mailError) {
    logger.error(`Failed to send alert email verification OTP for user ${userId}: ${mailError.message}`);
    await AlertConfig.updateOne({ userId }, { otpCode: '', otpExpiry: null });
    return false;
  }
};

const sendError = (res, status, message) => {
  const errorMessage =
    config.nodeEnv === 'production' && status === 500
      ? 'Internal server error'
      : message || 'Internal server error';

  res.status(status).json({ error: errorMessage });
};

const clampLimit = (raw) => {
  const parsed = parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_RESULT_LIMIT;
  return Math.min(parsed, MAX_RESULT_LIMIT);
};

router.get('/', (req, res) => {
  res.status(200).json({
    service: 'Web Schedule Topper Backend',
    status: 'running',
    endpoints: {
      health: '/health',
      live: '/health/live',
      targets: '/api/targets',
      results: '/api/results',
      latest: '/api/results/latest',
      triggerScan: 'POST /api/scan (requires Authorization: Bearer <CRON_SECRET>)',
      cron: 'GET|POST /api/cron (requires Authorization: Bearer <CRON_SECRET>)',
      scanStatus: '/api/scan/status',
    },
  });
});

router.get('/health/live', (req, res) => {
  res.status(200).json({
    status: 'ok',
    timestamp: new Date().toISOString(),
  });
});

router.get('/health', (req, res) => {
  const dbReady = isDbConnected();
  res.status(dbReady ? 200 : 503).json({
    status: dbReady ? 'ok' : 'degraded',
    timestamp: new Date().toISOString(),
    database: dbReady ? 'connected' : 'disconnected',
  });
});

router.get('/api/targets', requireAuth, async (req, res) => {
  try {
    const targets = await Target.find({ userId: req.user.id })
      .sort({ createdAt: -1 })
      .lean();
    res.json({ count: targets.length, targets });
  } catch (error) {
    sendError(res, 500, error.message);
  }
});

router.get('/api/alert-config', requireAuth, async (req, res) => {
  try {
    const saved = await AlertConfig.findOne({ userId: req.user.id }).lean();
    const merged = { ...alertConfigDefaults(req.user.email || ''), ...(saved || {}), alertEmail: (saved && saved.alertEmail) || req.user.email || '' };
    res.json({ config: toPublicAlertConfig(merged, req.user.email) });
  } catch (error) { sendError(res, 500, error.message); }
});

router.put('/api/alert-config', requireAuth, async (req, res) => {
  try {
    const error = validateAlertConfig(req.body || {});
    if (error) return sendError(res, 400, error);
    const scheduleIds = req.body.applyTo === 'Selected Schedules' ? req.body.scheduleIds : [];
    const ownedCount = scheduleIds.length ? await Target.countDocuments({ _id: { $in: scheduleIds }, userId: req.user.id }) : 0;
    if (ownedCount !== scheduleIds.length) return sendError(res, 400, 'One or more selected schedules are invalid');

    const userEmail = (req.user && req.user.email) || '';
    const submittedAlertEmail = typeof req.body.alertEmail === 'string' ? req.body.alertEmail.trim() : '';
    const submittedAlterEmail = typeof req.body.alterEmail === 'string' ? req.body.alterEmail.trim() : '';

    // Determine the effective email used for alerts: alterEmail takes priority when set, else fallback to user email.
    const effectiveEmail = submittedAlterEmail || submittedAlertEmail || userEmail;

    const saved = await AlertConfig.findOne({ userId: req.user.id }).lean();

    // H4: the login email is trusted. Any other address (whether sent as alterEmail or alertEmail)
    // is saved as the alter email and stays unverified until its OTP is confirmed.
    const isLoginEmail = normalizeEmail(effectiveEmail) === normalizeEmail(userEmail);
    const alterEmail = isLoginEmail ? '' : effectiveEmail;
    const sameAlterEmail = Boolean(saved) && normalizeEmail(saved.alterEmail) === normalizeEmail(alterEmail);
    const alterEmailVerified = Boolean(alterEmail) && sameAlterEmail && Boolean(saved.alterEmailVerified);
    const alertEmailVerified = isLoginEmail || alterEmailVerified;
    const otpReset = saved && saved.alterEmail && !sameAlterEmail
      ? { otpCode: '', otpExpiry: null, otpAttempts: 0, otpLockedUntil: null, otpResendCooldownUntil: null }
      : {};

    const values = {
      ...alertConfigDefaults(userEmail),
      ...req.body,
      alertEmail: effectiveEmail,
      alterEmail,
      alterEmailVerified,
      alertEmailVerified,
      slackWebhook: typeof req.body.slackWebhook === 'string' ? req.body.slackWebhook.trim() : '',
      scheduleIds,
      failureThreshold: Number(req.body.failureThreshold),
      userId: req.user.id,
      ...otpReset,
    };

    // Strip OTP fields a client might submit; they are only ever set by the server.
    OTP_PRIVATE_FIELDS.forEach((field) => { if (!(field in otpReset)) delete values[field]; });
    delete values._id;

    const savedConfig = await AlertConfig.findOneAndUpdate({ userId: req.user.id }, values, { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }).lean();

    let verificationSent = false;
    if (!alertEmailVerified) {
      const pendingOtp = sameAlterEmail && savedConfig.otpCode && savedConfig.otpExpiry && new Date(savedConfig.otpExpiry) > new Date();
      if (!pendingOtp) verificationSent = await issueAlertEmailOtp(req.user.id, alterEmail, savedConfig);
    }
    const message = alertEmailVerified
      ? 'Alert settings saved.'
      : `Alert settings saved. Email alerts to ${alterEmail} are paused until it is verified${verificationSent ? ' — a verification code was sent to that address' : ''}.`;
    res.json({
      config: toPublicAlertConfig(savedConfig, userEmail),
      message,
      verificationRequired: !alertEmailVerified,
      verificationSent,
    });
  } catch (error) {
    if (error instanceof mongoose.Error.ValidationError || error instanceof mongoose.Error.CastError) {
      logger.warn(`Rejected invalid alert configuration for user ${req.user.id}: ${error.message}`);
      return sendError(res, 400, 'Invalid alert configuration. Check the submitted values and try again.');
    }
    logger.error(`Could not save alert configuration for user ${req.user.id}: ${error.message}`);
    sendError(res, 500, 'Unable to save alert configuration. Please try again.');
  }
});

router.post('/api/alert-config/test', requireAuth, alertTestLimiter, async (req, res) => {
  try {
    const error = validateAlertConfig(req.body || {});
    if (error) return sendError(res, 400, error);
    const settings = { ...alertConfigDefaults(req.user.email || ''), ...req.body, failureThreshold: Number(req.body.failureThreshold) };
    if (settings.emailEnabled === true) {
      const saved = await AlertConfig.findOne({ userId: req.user.id }).select('alterEmail alterEmailVerified').lean();
      if (!isVerifiedAlertEmail(settings.alertEmail, { loginEmail: req.user.email, alertConfig: saved })) {
        return res.status(403).json({
          error: 'This alert email is not verified. Verify it with the code sent to that address before sending a test email.',
          code: 'ALERT_EMAIL_UNVERIFIED',
        });
      }
    }
    const deliveries = await sendConfiguredNotification(settings, { name: 'Notification test', url: 'https://example.com', userId: req.user.id }, 'test');
    res.json({ message: `Test notification sent via ${deliveries.join(', ')}.`, deliveries });
  } catch (error) {
    logger.warn(`Alert configuration test delivery failed for user ${req.user.id}: ${error.message}`);
    sendError(res, 502, 'Test notification delivery failed. Check the alert configuration and try again.');
  }
});

router.post('/api/alert-config/send-otp', requireAuth, otpLimiter, async (req, res) => {
  try {
    const { email: alterEmail } = req.body || {};
    if (typeof alterEmail !== 'string' || !alterEmail.trim()) {
      return sendError(res, 400, 'A valid alter email is required.');
    }
    const trimmedEmail = alterEmail.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
      return sendError(res, 400, 'Invalid email address.');
    }

    // A first-time user may have no AlertConfig yet; the upsert below creates it so they can
    // verify an alternate email before their first save.
    const saved = (await AlertConfig.findOne({ userId: req.user.id }).lean()) || {};

    const now = new Date();
    if (saved.otpLockedUntil && new Date(saved.otpLockedUntil) > now) {
      return sendError(res, 429, `OTP attempts are locked. Try again after ${new Date(saved.otpLockedUntil).toISOString()}.`);
    }
    if (saved.otpResendCooldownUntil && new Date(saved.otpResendCooldownUntil) > now) {
      const remaining = Math.ceil((new Date(saved.otpResendCooldownUntil).getTime() - now.getTime()) / 1000);
      return sendError(res, 429, `Please wait ${remaining} second(s) before requesting another OTP.`);
    }

    const otpCode = generateOtp();
    const otpHash = hashOtp(otpCode);
    const otpExpiry = new Date(now.getTime() + OTP_EXPIRY_MINUTES * 60 * 1000);
    const otpResendCooldownUntil = new Date(now.getTime() + OTP_RESEND_COOLDOWN_SECONDS * 1000);

    await AlertConfig.findOneAndUpdate({ userId: req.user.id }, {
      alterEmail: trimmedEmail,
      alterEmailVerified: false,
      alertEmailVerified: isVerifiedAlertEmail(saved.alertEmail, { loginEmail: req.user.email, alertConfig: { alterEmail: trimmedEmail, alterEmailVerified: false } }),
      otpCode: otpHash,
      otpExpiry,
      otpAttempts: 0,
      otpLockedUntil: null,
      otpResendCooldownUntil,
    }, { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true });

    const smtpConfig = {
      host: config.smtp.host,
      port: config.smtp.port,
      secure: config.smtp.secure,
      user: config.smtp.user,
      pass: config.smtp.pass,
      from: config.smtp.from,
      to: trimmedEmail,
    };

    try {
      await sendOtpEmail(smtpConfig, trimmedEmail, otpCode);
      res.json({ message: `OTP sent to ${trimmedEmail}.`, email: trimmedEmail, expiresInMinutes: OTP_EXPIRY_MINUTES });
    } catch (mailError) {
      logger.error(`Failed to send OTP email to ${maskEmail(trimmedEmail)}: ${mailError.message}`);
      await AlertConfig.findOneAndUpdate({ userId: req.user.id }, { otpCode: '', otpExpiry: null });
      sendError(res, 502, 'Failed to send OTP email. Check SMTP configuration and try again.');
    }
  } catch (error) {
    logger.error(`Send OTP failed for user ${req.user.id}: ${error.message}`);
    sendError(res, 500, 'Unable to send OTP. Please try again.');
  }
});

router.post('/api/alert-config/verify-otp', requireAuth, otpLimiter, async (req, res) => {
  try {
    const { email: alterEmail, otp } = req.body || {};
    if (typeof alterEmail !== 'string' || !alterEmail.trim()) {
      return sendError(res, 400, 'A valid alter email is required.');
    }
    if (typeof otp !== 'string' || !/^\d{6}$/.test(otp.trim())) {
      return sendError(res, 400, 'A valid 6-digit OTP is required.');
    }

    const trimmedEmail = alterEmail.trim();
    const trimmedOtp = otp.trim();
    const now = new Date();

    const saved = await AlertConfig.findOne({ userId: req.user.id }).lean();
    if (!saved) {
      return sendError(res, 404, 'Alert configuration not found.');
    }

    if (saved.alterEmail !== trimmedEmail) {
      return sendError(res, 400, 'The OTP does not match the entered alter email. Request a new OTP.');
    }

    if (saved.otpLockedUntil && new Date(saved.otpLockedUntil) > now) {
      return sendError(res, 429, `OTP attempts are locked. Try again after ${new Date(saved.otpLockedUntil).toISOString()}.`);
    }

    if (!saved.otpCode || !saved.otpExpiry || new Date(saved.otpExpiry) <= now) {
      return sendError(res, 410, 'OTP has expired or is not available. Request a new OTP.');
    }

    // Atomically claim one attempt so parallel guesses cannot share a single count.
    // Each request gets a unique count, so at most OTP_MAX_ATTEMPTS guesses are ever compared.
    const attempt = await AlertConfig.findOneAndUpdate(
      { userId: req.user.id, otpLockedUntil: { $not: { $gt: now } } },
      { $inc: { otpAttempts: 1 } },
      { new: true }
    ).lean();
    if (!attempt) {
      return sendError(res, 429, 'OTP attempts are locked. Try again later.');
    }
    // Re-check on the fresh document: a concurrent request may have used, locked or replaced the code.
    if (!attempt.otpCode || !attempt.otpExpiry || new Date(attempt.otpExpiry) <= now) {
      return sendError(res, 410, 'OTP has expired or is not available. Request a new OTP.');
    }

    const otpAttempts = Number(attempt.otpAttempts || 0);
    const lockout = {
      otpLockedUntil: new Date(now.getTime() + OTP_LOCKOUT_MINUTES * 60 * 1000),
      otpCode: '',
      otpExpiry: null,
    };
    if (otpAttempts > OTP_MAX_ATTEMPTS) {
      await AlertConfig.findOneAndUpdate({ userId: req.user.id }, lockout, { new: true, runValidators: true });
      return sendError(res, 429, `Too many failed OTP attempts. Locked for ${OTP_LOCKOUT_MINUTES} minutes.`);
    }

    const isMatch = attempt.otpCode === hashOtp(trimmedOtp);
    if (isMatch) {
      const updateValues = {
        alterEmailVerified: true,
        alertEmailVerified: isVerifiedAlertEmail(attempt.alertEmail, { loginEmail: req.user.email, alertConfig: { alterEmail: attempt.alterEmail, alterEmailVerified: true } }),
        otpCode: '',
        otpExpiry: null,
        otpAttempts: 0,
        otpLockedUntil: null,
      };
      await AlertConfig.findOneAndUpdate({ userId: req.user.id }, updateValues, { new: true, runValidators: true });
      return res.json({ message: 'Alter Email verified successfully.', email: trimmedEmail, verified: true });
    }

    if (otpAttempts >= OTP_MAX_ATTEMPTS) {
      await AlertConfig.findOneAndUpdate({ userId: req.user.id }, lockout, { new: true, runValidators: true });
      return sendError(res, 429, `Too many failed OTP attempts. Locked for ${OTP_LOCKOUT_MINUTES} minutes.`);
    }

    const remaining = OTP_MAX_ATTEMPTS - otpAttempts;
    return sendError(res, 400, `Invalid OTP. ${remaining} attempt(s) remaining.`);
  } catch (error) {
    logger.error(`Verify OTP failed for user ${req.user.id}: ${error.message}`);
    sendError(res, 500, 'Unable to verify OTP. Please try again.');
  }
});

router.post('/api/alert-config/resend-otp', requireAuth, otpLimiter, async (req, res) => {
  try {
    const { email: alterEmail } = req.body || {};
    if (typeof alterEmail !== 'string' || !alterEmail.trim()) {
      return sendError(res, 400, 'A valid alter email is required.');
    }
    const trimmedEmail = alterEmail.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
      return sendError(res, 400, 'Invalid email address.');
    }

    const now = new Date();
    const saved = await AlertConfig.findOne({ userId: req.user.id }).lean();
    if (!saved) {
      return sendError(res, 404, 'Alert configuration not found.');
    }

    if (saved.alterEmail !== trimmedEmail) {
      return sendError(res, 400, 'No OTP request found for this email. Request a new OTP.');
    }

    if (saved.otpLockedUntil && new Date(saved.otpLockedUntil) > now) {
      return sendError(res, 429, `OTP attempts are locked. Try again after ${new Date(saved.otpLockedUntil).toISOString()}.`);
    }
    if (saved.otpResendCooldownUntil && new Date(saved.otpResendCooldownUntil) > now) {
      const remaining = Math.ceil((new Date(saved.otpResendCooldownUntil).getTime() - now.getTime()) / 1000);
      return sendError(res, 429, `Please wait ${remaining} second(s) before requesting another OTP.`);
    }

    const otpCode = generateOtp();
    const otpHash = hashOtp(otpCode);
    const otpExpiry = new Date(now.getTime() + OTP_EXPIRY_MINUTES * 60 * 1000);
    const otpResendCooldownUntil = new Date(now.getTime() + OTP_RESEND_COOLDOWN_SECONDS * 1000);

    await AlertConfig.findOneAndUpdate(
      { userId: req.user.id },
      {
        otpCode: otpHash,
        otpExpiry,
        otpAttempts: 0,
        otpLockedUntil: null,
        otpResendCooldownUntil,
        alterEmailVerified: false,
        alertEmailVerified: isVerifiedAlertEmail(saved.alertEmail, { loginEmail: req.user.email, alertConfig: { alterEmail: trimmedEmail, alterEmailVerified: false } }),
      },
      { new: true, runValidators: true }
    );

    const smtpConfig = {
      host: config.smtp.host,
      port: config.smtp.port,
      secure: config.smtp.secure,
      user: config.smtp.user,
      pass: config.smtp.pass,
      from: config.smtp.from,
      to: trimmedEmail,
    };

    try {
      await sendOtpEmail(smtpConfig, trimmedEmail, otpCode);
      res.json({ message: `OTP resent to ${trimmedEmail}.`, email: trimmedEmail, expiresInMinutes: OTP_EXPIRY_MINUTES });
    } catch (mailError) {
      logger.error(`Failed to resend OTP email to ${maskEmail(trimmedEmail)}: ${mailError.message}`);
      await AlertConfig.findOneAndUpdate({ userId: req.user.id }, { otpCode: '', otpExpiry: null });
      sendError(res, 502, 'Failed to resend OTP email. Check SMTP configuration and try again.');
    }
  } catch (error) {
    logger.error(`Resend OTP failed for user ${req.user.id}: ${error.message}`);
    sendError(res, 500, 'Unable to resend OTP. Please try again.');
  }
});

router.get('/api/targets/:id', requireAuth, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return sendError(res, 400, 'Invalid target ID');
    }
    const target = await Target.findOne({
      _id: req.params.id,
      userId: req.user.id,
    }).lean();
    if (!target) {
      return sendError(res, 404, 'Target not found');
    }
    res.json({ target });
  } catch (error) {
    sendError(res, 500, error.message);
  }
});

const ALLOWED_FREQUENCIES = [
  'Every 15 Mins',
  'Every 30 Mins',
  'Every Hour',
  'Every 6 Hours',
  'Every 12 Hours',
  'Daily',
];

router.post('/api/targets', requireAuth, targetCreateLimiter, async (req, res) => {
  try {
    const { url, name, scheduleTime, frequency, alertEmail, expectedStatusCode, active } = req.body;
    // Same type rules as PUT /api/targets/:id; type-check before any .trim() (null = not provided).
    for (const [field, value] of Object.entries({ name, scheduleTime, frequency, alertEmail })) {
      if (value !== undefined && value !== null && typeof value !== 'string') {
        return sendError(res, 400, `${field} must be a string`);
      }
    }
    if (active !== undefined && typeof active !== 'boolean') {
      return sendError(res, 400, 'active must be a boolean');
    }
    const targetAlertEmail = typeof alertEmail === 'string' ? alertEmail.trim() : '';
    if (targetAlertEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(targetAlertEmail)) {
      return sendError(res, 400, 'alertEmail must be a valid email address');
    }

    if (!url || typeof url !== 'string' || !url.trim()) {
      return sendError(res, 400, 'URL is required');
    }

    const validation = validateTargetUrl(url);
    if (!validation.valid) {
      return sendError(res, 400, validation.reason || 'Invalid URL');
    }

    const trimmedFrequency = frequency && typeof frequency === 'string' ? frequency.trim() : '';
    if (trimmedFrequency && !ALLOWED_FREQUENCIES.includes(trimmedFrequency)) {
      return sendError(res, 400, 'Invalid check frequency');
    }

    const trimmedExpectedStatusCode =
      expectedStatusCode !== undefined && expectedStatusCode !== null
        ? Number(expectedStatusCode)
        : 200;
    if (!Number.isInteger(trimmedExpectedStatusCode) || trimmedExpectedStatusCode < 100 || trimmedExpectedStatusCode > 599) {
      return sendError(res, 400, 'expectedStatusCode must be an integer between 100 and 599');
    }

    const derivedName = name && name.trim()
      ? name.trim()
      : validation.url
        ? new URL(validation.url).hostname || ''
        : '';

    // Enforce the account's site limit (expiry-aware effective plan; server-side only).
    const planOwner = await User.findById(req.user.id).select('plan siteLimit planExpiresAt').lean();
    const { plan: effectivePlan, siteLimit } = getEffectivePlan(planOwner);
    const siteLimitMessage = `Your ${effectivePlan.name} plan allows up to ${siteLimit} sites. Upgrade your plan in Plans & Billing to add more.`;
    const existingSites = await Target.countDocuments({ userId: req.user.id });
    if (existingSites >= siteLimit) {
      return res.status(403).json({ error: siteLimitMessage, code: 'SITE_LIMIT_REACHED', siteLimit, sitesUsed: existingSites });
    }

    const target = new Target({
      url: validation.url,
      name: derivedName,
      scheduleTime: scheduleTime && scheduleTime.trim() ? scheduleTime.trim() : '00:00',
      frequency: trimmedFrequency,
      alertEmail: targetAlertEmail,
      expectedStatusCode: trimmedExpectedStatusCode,
      active: active !== undefined ? active : true,
      userId: req.user.id,
      nextRunAt: Target.computeNextRunAt({
        scheduleTime: scheduleTime && scheduleTime.trim() ? scheduleTime.trim() : '00:00',
        frequency: trimmedFrequency,
      }),
    });

    await target.save();

    // Guard against concurrent creates slipping past the pre-check.
    const sitesAfterSave = await Target.countDocuments({ userId: req.user.id });
    if (sitesAfterSave > siteLimit) {
      await Target.deleteOne({ _id: target._id });
      return res.status(403).json({ error: siteLimitMessage, code: 'SITE_LIMIT_REACHED', siteLimit, sitesUsed: siteLimit });
    }

    // Non-blocking initial check for this target, bypassing the full CSV scan.
    triggerTargetScan(config, target._id.toString()).catch((scanErr) => {
      logger.error(`Initial scan failed for ${target.url}: ${scanErr.message}`);
    });

    let ownerEmail = typeof req.user?.email === 'string' ? req.user.email.trim() : '';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(ownerEmail)) {
      ownerEmail = '';
      try {
        const owner = await User.findById(target.userId).select('email').lean();
        const candidate = typeof owner?.email === 'string' ? owner.email.trim() : '';
        if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(candidate)) ownerEmail = candidate;
      } catch (lookupError) {
        logger.warn(`Could not resolve owner email for confirmation to ${target.url}: ${lookupError.message}`);
      }
    }
    const effectiveTo = targetAlertEmail || ownerEmail;

    const confirmationEmail = {
      status: effectiveTo ? 'failed' : 'skipped',
      to: effectiveTo,
      ...(effectiveTo ? {} : { error: 'No valid target or owner email is available.' }),
    };

    if (effectiveTo) {
      const targetSmtpConfig = { ...config.smtp, to: effectiveTo };
      let timeoutId;
      try {
        const sent = await Promise.race([
          sendConfirmation(targetSmtpConfig, effectiveTo, target),
          new Promise((resolve, reject) => {
            timeoutId = setTimeout(
              () => reject(Object.assign(
                new Error('Confirmation email timed out.'),
                { code: 'ETIMEDOUT' }
              )),
              CONFIRMATION_EMAIL_TIMEOUT_MS
            );
          }),
        ]);
        if (sent === false) {
          // Skipped: the recipient is not a verified address for this account.
          confirmationEmail.status = 'skipped';
          confirmationEmail.error = UNVERIFIED_RECIPIENT_ERROR;
        } else {
          confirmationEmail.status = 'sent';
          delete confirmationEmail.error;
        }
      } catch (mailError) {
        let safeMessage = mailError.message || 'SMTP delivery failed.';
        for (const secret of [config.smtp.user, config.smtp.pass]) {
          if (secret) safeMessage = safeMessage.replaceAll(secret, '[REDACTED]');
        }
        confirmationEmail.error = safeMessage;
        logger.error(`Confirmation email failed for ${target.url}: ${safeMessage}`);
      } finally {
        clearTimeout(timeoutId);
      }
    }

    res.status(201).json({ target, confirmationEmail });
  } catch (error) {
    if (error instanceof mongoose.Error.ValidationError || error instanceof mongoose.Error.CastError) {
      logger.warn(`Rejected invalid target for user ${req.user.id}: ${error.message}`);
      return sendError(res, 400, 'Invalid target settings. Check the submitted values and try again.');
    }
    sendError(res, 500, error.message);
  }
});

router.put('/api/targets/:id', requireAuth, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return sendError(res, 400, 'Invalid target ID');
    }

    const { url, name, scheduleTime, frequency, alertEmail, expectedStatusCode, active } = req.body;
    const update = {};

    // Same rules as POST /api/targets; type-check before any .trim().
    for (const [field, value] of Object.entries({ name, scheduleTime, frequency, alertEmail })) {
      if (value !== undefined && typeof value !== 'string') {
        return sendError(res, 400, `${field} must be a string`);
      }
    }
    if (alertEmail !== undefined && alertEmail.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(alertEmail.trim())) {
      return sendError(res, 400, 'alertEmail must be a valid email address');
    }
    if (frequency !== undefined && frequency.trim() && !ALLOWED_FREQUENCIES.includes(frequency.trim())) {
      return sendError(res, 400, 'Invalid check frequency');
    }
    let parsedExpectedStatusCode;
    if (expectedStatusCode !== undefined) {
      parsedExpectedStatusCode = expectedStatusCode !== null ? Number(expectedStatusCode) : 200;
      if (!Number.isInteger(parsedExpectedStatusCode) || parsedExpectedStatusCode < 100 || parsedExpectedStatusCode > 599) {
        return sendError(res, 400, 'expectedStatusCode must be an integer between 100 and 599');
      }
    }
    if (active !== undefined && typeof active !== 'boolean') {
      return sendError(res, 400, 'active must be a boolean');
    }

    if (url !== undefined) {
      if (!url || typeof url !== 'string' || !url.trim()) {
        return sendError(res, 400, 'URL is required');
      }
      const validation = validateTargetUrl(url);
      if (!validation.valid) {
        return sendError(res, 400, validation.reason || 'Invalid URL');
      }
      update.url = validation.url;
      if (!name) {
        update.name = new URL(validation.url).hostname || '';
      }
    }

    if (name !== undefined) update.name = name.trim();
    if (scheduleTime !== undefined) update.scheduleTime = scheduleTime.trim() || '00:00';
    if (frequency !== undefined) update.frequency = frequency.trim();
    if (alertEmail !== undefined) update.alertEmail = alertEmail.trim();
    if (expectedStatusCode !== undefined) update.expectedStatusCode = parsedExpectedStatusCode;
    if (active !== undefined) update.active = active;

    if (scheduleTime !== undefined || frequency !== undefined) {
      const currentTarget = await Target.findOne({ _id: req.params.id, userId: req.user.id }).lean();
      if (currentTarget) {
        const newScheduleTime = scheduleTime !== undefined ? scheduleTime.trim() || '00:00' : currentTarget.scheduleTime;
        const newFrequency = frequency !== undefined ? frequency.trim() : currentTarget.frequency;
        update.nextRunAt = Target.computeNextRunAt({ scheduleTime: newScheduleTime, frequency: newFrequency, timezone: currentTarget.timezone });
      }
    }

    const target = await Target.findOneAndUpdate(
      { _id: req.params.id, userId: req.user.id },
      update,
      { new: true, runValidators: true }
    ).lean();
    if (!target) {
      return sendError(res, 404, 'Target not found');
    }
    res.json({ target });
  } catch (error) {
    if (error instanceof mongoose.Error.ValidationError || error instanceof mongoose.Error.CastError) {
      logger.warn(`Rejected invalid target update for user ${req.user.id}: ${error.message}`);
      return sendError(res, 400, 'Invalid target settings. Check the submitted values and try again.');
    }
    sendError(res, 500, error.message);
  }
});

router.delete('/api/targets/:id', requireAuth, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return sendError(res, 400, 'Invalid target ID');
    }
    if (!isDbConnected()) {
      return sendError(res, 503, 'Database is unavailable; target and history were not deleted.');
    }
    if (!req.user || !mongoose.Types.ObjectId.isValid(req.user.id)) {
      return sendError(res, 400, 'Invalid user ID');
    }

    const userObjectId = new mongoose.Types.ObjectId(req.user.id);
    const deletedTarget = await Target.findOneAndDelete({
      _id: req.params.id,
      userId: userObjectId,
    });
    if (!deletedTarget) {
      return sendError(res, 404, 'Target not found');
    }

    const scanFilter = { userId: userObjectId, url: deletedTarget.url };
    const matchingScans = await ScanResult.find(scanFilter).select('_id').lean();
    const matchingScanIds = matchingScans.map((scan) => scan._id);
    const scanDeleteResult = await ScanResult.deleteMany(scanFilter);
    const emailDeleteResult = await EmailLog.deleteMany({
      userId: userObjectId,
      $or: [
        { targetUrl: deletedTarget.url },
        ...(matchingScanIds.length ? [{ scanResultId: { $in: matchingScanIds } }] : []),
      ],
    });

    try {
      const sharedTargetRemains = await Target.exists({ url: deletedTarget.url, userId: deletedTarget.userId });
      if (!sharedTargetRemains) {
        clearTargetRuntimeState({ id: deletedTarget._id, url: deletedTarget.url, userId: deletedTarget.userId });
      } else {
        clearTargetRuntimeState({ id: deletedTarget._id });
      }
    } catch (stateCleanupError) {
      logger.warn(`Could not clean runtime state after deleting target ${deletedTarget._id}: ${stateCleanupError.message}`);
      clearTargetRuntimeState({ id: deletedTarget._id });
    }
    res.json({
      message: 'Target and associated history deleted',
      target: deletedTarget,
      deletedCounts: {
        scanResults: scanDeleteResult.deletedCount || 0,
        emailLogs: emailDeleteResult.deletedCount || 0,
      },
    });
  } catch (error) {
    sendError(res, 500, error.message);
  }
});

router.get('/api/results', requireAuth, async (req, res) => {
  try {
    if (!isDbConnected()) return sendError(res, 503, 'Database is unavailable; scan results cannot be loaded.');
    const { url, status } = req.query;
    const limit = clampLimit(req.query.limit);
    const skip = Math.max(0, parseInt(req.query.skip, 10) || 0);
    if (url !== undefined && typeof url !== 'string') {
      return sendError(res, 400, 'url must be a string');
    }
    const filter = {
      userId: req.user.id,
      ...(url ? { url } : {}),
      ...(status ? { status } : {}),
    };
    if (status && !['up', 'down'].includes(status)) {
      return sendError(res, 400, 'status must be up or down');
    }
    const totalCount = await ScanResult.countDocuments(filter);
    const results = await ScanResult.find(filter)
      .sort({ timestamp: -1, _id: -1 })
      .skip(skip)
      .limit(limit)
      .lean();
    res.json({ count: results.length, totalCount, skip, limit, results });
  } catch (error) {
    sendError(res, 500, error.message);
  }
});

router.get('/api/history', requireAuth, async (req, res) => {
  try {
    if (!isDbConnected()) return sendError(res, 503, 'Database is unavailable; history cannot be loaded.');
    if (!mongoose.Types.ObjectId.isValid(req.user.id)) return sendError(res, 400, 'Invalid user ID');
    const userObjectId = new mongoose.Types.ObjectId(req.user.id);
    try {
      await EmailLog.createCollection();
    } catch (collectionError) {
      if (collectionError.codeName !== 'NamespaceExists') throw collectionError;
    }
    const limit = clampLimit(req.query.limit);
    const skip = Math.max(0, parseInt(req.query.skip, 10) || 0);
    const search = String(req.query.search || '').trim();
    const recordType = ['scan', 'email'].includes(req.query.recordType) ? req.query.recordType : null;
    const targetUrl = typeof req.query.targetUrl === 'string' ? req.query.targetUrl.trim() : '';
    const targetId = typeof req.query.targetId === 'string' ? req.query.targetId.trim() : '';
    if (targetUrl.length > 2048) return sendError(res, 400, 'History target URL is too long');
    if (targetId && !mongoose.Types.ObjectId.isValid(targetId)) return sendError(res, 400, 'Invalid targetId');
    const start = req.query.start ? new Date(req.query.start) : null;
    const end = req.query.end ? new Date(req.query.end) : null;
    if ((req.query.start && Number.isNaN(start.getTime())) || (req.query.end && Number.isNaN(end.getTime()))) {
      return sendError(res, 400, 'Invalid history date range');
    }
    if (start && end && start > end) return sendError(res, 400, 'History start date must be before end date');
    const escapedSearch = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pipeline = [
      { $match: { userId: userObjectId } },
      { $project: { _id: { $toString: '$_id' }, recordType: { $literal: 'scan' }, timestamp: 1, url: 1, name: 1, status: 1, statusCode: 1, responseTimeMs: 1, error: 1, errorMessage: '$error', consecutiveFailures: 1, eventType: { $literal: null }, emailStatus: { $literal: null }, alertType: { $literal: null }, recipientCount: { $literal: null }, targetId: { $toString: '$targetId' }, scheduledAt: 1, triggerSource: 1 } },
      { $unionWith: { coll: EmailLog.collection.name, pipeline: [
        { $match: { userId: userObjectId } },
        { $project: {
          _id: { $toString: '$_id' }, recordType: { $literal: 'email' }, timestamp: 1,
          url: '$targetUrl', name: '$targetName', status: '$status', statusCode: { $literal: null },
          responseTimeMs: { $literal: null }, error: 1, errorMessage: '$error', consecutiveFailures: { $literal: null },
          eventType: 1, emailStatus: '$status',
          alertType: {
            $let: {
              vars: {
                normalizedAlertType: { $toLower: { $trim: { input: { $convert: { input: '$alertType', to: 'string', onError: '', onNull: '' } } } } },
                normalizedStatus: { $toLower: { $convert: { input: '$status', to: 'string', onError: '', onNull: '' } } },
                normalizedRecipientCount: { $convert: { input: '$recipientCount', to: 'int', onError: 0, onNull: 0 } },
              },
              in: { $switch: {
                branches: [
                  { case: { $or: [
                    { $and: [{ $eq: ['$$normalizedStatus', 'skipped'] }, { $eq: ['$$normalizedRecipientCount', 0] }] },
                    { $in: ['$$normalizedAlertType', ['no email', 'no_email']] },
                  ] }, then: 'No Email' },
                  { case: { $eq: ['$$normalizedAlertType', 'test'] }, then: 'Test' },
                ],
                default: 'Email',
              } },
            },
          },
          recipientCount: { $convert: { input: '$recipientCount', to: 'int', onError: 0, onNull: 0 } },
          targetId: { $toString: '$targetId' },
          scheduledAt: '$scheduledAt',
          triggerSource: '$triggerSource',
        } },
      ] } },
      ...((recordType || targetUrl || targetId || start || end || search) ? [{ $match: {
        ...(recordType ? { recordType } : {}),
        ...(targetUrl ? { url: targetUrl } : {}),
        ...(targetId ? { targetId } : {}),
        ...(start || end ? { timestamp: { ...(start ? { $gte: start } : {}), ...(end ? { $lte: end } : {}) } } : {}),
        ...(search ? { $or: ['name', 'url', 'error', 'eventType', 'alertType', 'status', 'statusCode', 'responseTimeMs', 'consecutiveFailures', 'recipientCount', 'recordType', 'targetId', 'triggerSource'].map((field) => ({ [field]: { $regex: escapedSearch, $options: 'i' } })) } : {}),
      } }] : []),
      { $sort: { timestamp: -1, _id: -1 } },
      { $facet: { entries: [{ $skip: skip }, { $limit: limit }], total: [{ $count: 'count' }] } },
    ];
    const [page] = await ScanResult.aggregate(pipeline).allowDiskUse(true);
    const entries = page ? page.entries : [];
    const totalCount = page && page.total.length ? page.total[0].count : 0;
    res.json({ count: entries.length, totalCount, skip, limit, entries });
  } catch (error) {
    sendError(res, 500, error.message);
  }
});

router.delete('/api/results/down', requireAuth, async (req, res) => {
  try {
    if (!isDbConnected()) return sendError(res, 503, 'Database is unavailable; down logs were not cleared.');
    let deletedCount = 0;
    try {
      const session = await mongoose.startSession();
      try {
        await session.withTransaction(async () => {
          const downResults = await ScanResult.find({ status: 'down', userId: req.user.id })
            .select('_id')
            .session(session)
            .lean();
          const ids = downResults.map((result) => result._id);
          if (ids.length) await EmailLog.deleteMany({ scanResultId: { $in: ids }, userId: req.user.id }, { session });
          const deletion = await ScanResult.deleteMany({ status: 'down', userId: req.user.id }, { session });
          deletedCount = deletion.deletedCount || 0;
        });
      } finally {
        await session.endSession();
      }
    } catch (txError) {
      // Fall back to non-transactional deletion when transactions are unsupported (e.g. standalone MongoDB).
      logger.warn(`Transactional down-logs clear failed, falling back to non-transactional delete: ${txError.message}`);
      try {
        const downResults = await ScanResult.find({ status: 'down', userId: req.user.id }).select('_id').lean();
        const ids = downResults.map((result) => result._id);
        if (ids.length) await EmailLog.deleteMany({ scanResultId: { $in: ids }, userId: req.user.id });
        const deletion = await ScanResult.deleteMany({ status: 'down', userId: req.user.id });
        deletedCount = deletion.deletedCount || 0;
      } catch (fallbackError) {
        return sendError(res, 500, fallbackError.message || 'Failed to clear down logs from the database.');
      }
    }
    res.json({ message: 'Down logs cleared from the database.', deletedCount });
  } catch (error) {
    sendError(res, 500, error.message);
  }
});

router.delete('/api/results/:id', requireAuth, async (req, res) => {
  try {
    if (!isDbConnected()) return sendError(res, 503, 'Database is unavailable; the down log was not deleted.');
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return sendError(res, 400, 'Invalid result ID');
    let notFound = false;
    try {
      const session = await mongoose.startSession();
      try {
        await session.withTransaction(async () => {
          const result = await ScanResult.findOne({ _id: req.params.id, status: 'down', userId: req.user.id })
            .session(session)
            .lean();
          if (!result) {
            notFound = true;
            return;
          }
          await EmailLog.deleteMany({ scanResultId: result._id, userId: req.user.id }, { session });
          await ScanResult.deleteOne({ _id: result._id, status: 'down', userId: req.user.id }, { session });
        });
      } finally {
        await session.endSession();
      }
    } catch (txError) {
      // Fall back to non-transactional deletion when transactions are unsupported (e.g. standalone MongoDB).
      logger.warn(`Transactional down-log delete failed, falling back to non-transactional delete: ${txError.message}`);
      try {
        const result = await ScanResult.findOne({ _id: req.params.id, status: 'down', userId: req.user.id }).lean();
        if (!result) {
          notFound = true;
        } else {
          await EmailLog.deleteMany({ scanResultId: result._id, userId: req.user.id });
          await ScanResult.deleteOne({ _id: result._id, status: 'down', userId: req.user.id });
        }
      } catch (fallbackError) {
        return sendError(res, 500, fallbackError.message || 'Failed to delete down log from the database.');
      }
    }
    if (notFound) return sendError(res, 404, 'Down log not found');
    res.json({ message: 'Down log deleted from the database.', deletedCount: 1 });
  } catch (error) {
    sendError(res, 500, error.message);
  }
});

router.get('/api/results/latest', requireAuth, async (req, res) => {
  try {
    const results = await ScanResult.getLatestPerUrl(req.user.id);
    res.json({ count: results.length, results });
  } catch (error) {
    sendError(res, 500, error.message);
  }
});

// Constant-time check of `Authorization: Bearer <CRON_SECRET>`.
// Fails closed when CRON_SECRET is unset or empty.
const isAuthorizedCronRequest = (req) => {
  const secret = process.env.CRON_SECRET;
  if (typeof secret !== 'string' || !secret.trim()) return false;
  const provided = req.get('authorization');
  if (typeof provided !== 'string' || !provided) return false;
  const expectedBuf = Buffer.from(`Bearer ${secret}`, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');
  if (providedBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
};

// A global scan covers every user's sites, so it is restricted to the scheduler
// (CRON_SECRET). Missing credentials get 401; any other bearer token, including a
// normal user's session token, gets 403 so the client does not treat it as a logout.
const requireCronSecret = (req, res, next) => {
  if (isAuthorizedCronRequest(req)) return next();
  logger.warn(`Rejected unauthorized scan request ${req.method} ${req.originalUrl}`);
  if (!req.get('authorization')) return res.status(401).json({ error: 'Unauthorized' });
  return res.status(403).json({ error: 'Forbidden: global scans are restricted to the scheduler.' });
};

// Runs the full cycle and waits for it: on serverless the function may be frozen
// as soon as a response is sent, so the response must come after the work.
const runGlobalScan = async (req, res) => {
  if (isRunning()) {
    return res.status(409).json({ error: 'A scan cycle is already running.' });
  }

  try {
    const summary = await triggerManualScan(config);
    if (!summary) {
      return res.status(409).json({ error: 'A scan cycle is already running.' });
    }
    const { checked, down, failed, skippedDueToLimit, durationMs, error } = summary;
    if (error) {
      logger.error(`Global scan failed: ${error}`);
      return res.status(500).json({ ok: false, error: 'Scan cycle failed', checked, failed, skippedDueToLimit, durationMs });
    }
    return res.status(200).json({ ok: true, checked, down, skippedDueToLimit, failed, durationMs });
  } catch (error) {
    logger.error(`Global scan failed: ${error.message}`);
    return sendError(res, 500, 'Scan cycle failed');
  }
};

// Vercel Cron invokes the path with GET and sends `Authorization: Bearer $CRON_SECRET`;
// POST is kept for external schedulers (Docker / Node hosting).
router.get('/api/cron', requireCronSecret, runGlobalScan);
router.post('/api/cron', requireCronSecret, runGlobalScan);
router.post('/api/scan', requireCronSecret, runGlobalScan);

router.get('/api/scan/status', requireAuth, (req, res) => {
  res.json({
    running: isRunning(),
  });
});

module.exports = router;
