const nodemailer = require('nodemailer');
const { createHash, randomInt } = require('node:crypto');
const { createLogger } = require('../config/logger');
const EmailLog = require('../models/EmailLog');
const { isDbConnected } = require('../config/mongoose');
const { config } = require('../config/env');
const { postJsonSafely } = require('./webhookSecurity');
const { partitionRecipientsForUser } = require('./alertEmailVerification');

const logger = createLogger('email');

// Mask an address (or comma-separated list) for logs: "rajesh@x.com" -> "r***@x.com".
const maskEmail = (value) => {
  if (!value) return 'NOT_SET';
  return String(value)
    .split(',')
    .map((part) => {
      const trimmed = part.trim();
      const at = trimmed.lastIndexOf('@');
      if (at <= 0) return '***';
      return `${trimmed[0]}***${trimmed.slice(at)}`;
    })
    .join(', ');
};

// Verbose SMTP diagnostics: never emitted in production; shown only at LOG_LEVEL=debug.
const emailDebug = (message) => {
  if (process.env.NODE_ENV === 'production') return;
  logger.debug(message);
};

const notificationReceiptKey = (channel, destination) => {
  const normalizedDestination = String(destination).trim();
  return createHash('sha256')
    .update(`${channel}:${channel === 'email' ? normalizedDestination.toLowerCase() : normalizedDestination}`)
    .digest('hex');
};

let transporter = null;
let transporterConfigHash = null;

const recordEmailEvent = async ({ target, eventType, alertType = '', status, recipientCount = 0, error = null, scanResultId = null }) => {
  if (!target || !target.url) {
    logger.warn(`Could not persist ${eventType} email log: target details are missing.`);
    return;
  }
  if (!isDbConnected()) {
    logger.warn(`Could not persist ${eventType} email log for ${target.url}: MongoDB is unavailable.`);
    return;
  }
  try {
    const normalizedAlertType = typeof alertType === 'string' ? alertType.trim() : '';
    const parsedRecipientCount = Number(recipientCount);
    await EmailLog.create({
      targetId: target._id || null,
      scanResultId: scanResultId || null,
      targetUrl: target.url,
      targetName: target.name || '',
      eventType,
      alertType: normalizedAlertType || (eventType === 'confirmation' ? 'confirmation' : 'alert'),
      status,
      recipientCount: Number.isInteger(parsedRecipientCount) && parsedRecipientCount >= 0 ? parsedRecipientCount : 0,
      userId: target.userId || null,
      error: error || null,
    });
  } catch (logError) {
    logger.warn(`Could not persist ${eventType} email log for ${target.url}: ${logError.message}`);
  }
};

// Safe debug helper: never prints passwords, secrets, or full SMTP credentials.
const debugSmtp = (label, smtpConfig) => {
  emailDebug(
    `[email-debug] ${label} | host=${smtpConfig.host} | port=${smtpConfig.port} | secure=${smtpConfig.secure} | user=${smtpConfig.user ? 'SET' : 'NOT_SET'} | pass=${smtpConfig.pass ? 'SET' : 'NOT_SET'} | from=${maskEmail(smtpConfig.from)} | to=${maskEmail(smtpConfig.to)}`
  );
};

const escapeHtml = (value) =>
  String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

// Email timestamps are shown in IST (Asia/Kolkata), e.g. "23 Dec 2026, 01:00:00 pm IST".
const formatIST = (dateInput = new Date()) => {
  const date = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(date.getTime())) return String(dateInput);
  return (
    date.toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
    }) + ' IST'
  );
};

// Schedule times are interpreted in IST; label them unless already labelled.
const formatScheduleTimeIST = (scheduleTime) => {
  const value = String(scheduleTime || '00:00');
  return value.includes('IST') ? value : `${value} IST`;
};

const renderUrl = (url) => {
  const safe = escapeHtml(url);
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return `<a href="${safe}">${safe}</a>`;
    }
  } catch (error) {
      }
  return safe;
};

const parseRecipients = (to) => {
  if (!to || typeof to !== 'string') return [];
  const entries = to
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  const recipients = entries.filter((entry) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(entry));
  const skippedCount = entries.length - recipients.length;
  if (skippedCount) logger.warn(`Skipped ${skippedCount} invalid email recipient entr${skippedCount === 1 ? 'y' : 'ies'}.`);
  return recipients;
};

const createTransporter = (smtpConfig) => {
  debugSmtp('createTransporter', smtpConfig);
  transporter = nodemailer.createTransport({
    host: smtpConfig.host,
    port: smtpConfig.port,
    secure: smtpConfig.secure,
    auth: {
      user: smtpConfig.user,
      pass: smtpConfig.pass,
    },
    connectionTimeout: 10000,
    greetingTimeout: 5000,
    socketTimeout: 10000,
  });

  transporterConfigHash = JSON.stringify({
    host: smtpConfig.host,
    port: smtpConfig.port,
    secure: smtpConfig.secure,
    user: smtpConfig.user,
    from: smtpConfig.from,
    to: smtpConfig.to,
  });

  emailDebug(`[email-debug] Transporter created and cached (config hash set).`);
  return transporter;
};

const getTransporter = (smtpConfig) => {
  const currentHash = JSON.stringify({
    host: smtpConfig.host,
    port: smtpConfig.port,
    secure: smtpConfig.secure,
    user: smtpConfig.user,
    from: smtpConfig.from,
    to: smtpConfig.to,
  });

  if (!transporter) {
    emailDebug(`[email-debug] getTransporter: no cached transporter, creating new one.`);
    return createTransporter(smtpConfig);
  }

  if (currentHash !== transporterConfigHash) {
    emailDebug(
      `[email-debug] getTransporter: SMTP config changed since last creation; recreating transporter.`
    );
    return createTransporter(smtpConfig);
  }

  emailDebug(`[email-debug] getTransporter: reusing cached transporter.`);
  return transporter;
};

const UNVERIFIED_RECIPIENT_ERROR = 'Alert email address is not verified. Verify it in Alert Configuration to receive email alerts.';

const sendAlert = async (smtpConfig, alert) => {
  const { type, target } = alert;
  emailDebug(
    `[email-debug] sendAlert START | type=${type} | target=${target.name || target.url} | url=${target.url}`
  );

  let recipients = parseRecipients(smtpConfig.to);
  emailDebug(
    `[email-debug] sendAlert | recipients parsed=${recipients.length} | from=${maskEmail(smtpConfig.from)} | to=${maskEmail(smtpConfig.to)}`
  );
  if (recipients.length === 0) {
    emailDebug(
      `[email-debug] sendAlert SKIPPED | no alertEmail configured for target ${target.name || target.url}. Down alert email not sent.`
    );
    logger.info(
      `Down alert email skipped for ${target.name || target.url}: no alertEmail configured.`
    );
    await recordEmailEvent({ target, eventType: 'alert', alertType: type, status: 'skipped', scanResultId: alert.scanResultId });
    return false;
  }

  // H4: only verified addresses may receive alert email; unverified ones are skipped, never thrown.
  // The site's own Alert Email (alert.trustedRecipients) is accepted without OTP.
  let unverifiedRecipients = [];
  try {
    const { allowed, blocked } = await partitionRecipientsForUser(target.userId, recipients, { trustedEmails: alert.trustedRecipients });
    recipients = allowed;
    unverifiedRecipients = blocked;
  } catch (verifyError) {
    logger.warn(`Could not check alert recipient verification for ${target.name || target.url}: ${verifyError.message}`);
    unverifiedRecipients = recipients;
    recipients = [];
  }
  if (unverifiedRecipients.length > 0) {
    logger.info(`Alert email skipped for ${unverifiedRecipients.length} unverified recipient(s) of ${target.name || target.url}.`);
  }
  if (recipients.length === 0) {
    await recordEmailEvent({ target, eventType: 'alert', alertType: type, status: 'skipped', error: UNVERIFIED_RECIPIENT_ERROR, scanResultId: alert.scanResultId });
    return false;
  }
  if (!smtpConfig.from) {
    emailDebug(
      '[email-debug] sendAlert FAILED | no alert sender configured. Set ALERT_FROM.'
    );
    const error = new Error('No alert sender configured. Set ALERT_FROM.');
    await recordEmailEvent({ target, eventType: 'alert', alertType: type, status: 'failed', recipientCount: recipients.length, error: error.message, scanResultId: alert.scanResultId });
    error.emailEventRecorded = true;
    throw error;
  }

  const tx = getTransporter(smtpConfig);

  const { result, previousResult, consecutiveFailures } = alert;

  const targetLabel = escapeHtml(target.name || target.url);

  const subjectMap = {
    down: `[ALERT] Target DOWN: ${target.name || target.url}`,
    threshold: `[ALERT] Failure threshold reached: ${target.name || target.url}`,
    recovery: `[RECOVERED] Target back UP: ${target.name || target.url}`,
  };

      const subject = (
    subjectMap[type] || `[ALERT] ${target.name || target.url}`
  ).replace(/[\r]+/g, ' ');

  emailDebug(
    `[email-debug] sendAlert | subject="${subject}" | status=${result.status} | statusCode=${result.statusCode} | consecutiveFailures=${consecutiveFailures} | error=${result.error || 'None'}`
  );

  const previousStatusRow = previousResult
    ? `<tr><td style="font-weight:bold;">Previous Status</td><td>${escapeHtml(
        previousResult.status
      )}</td></tr>`
    : '';
  const previousTimestampRow = previousResult
    ? `<tr><td style="font-weight:bold;">Previous Timestamp</td><td>${escapeHtml(
        formatIST(previousResult.timestamp)
      )}</td></tr>`
    : '';

  const html = `
    <h2>${escapeHtml(subject)}</h2>
    <table border="0" cellpadding="6" cellspacing="0" style="border-collapse:collapse; font-family: Arial, sans-serif; font-size: 14px;">
      <tr><td style="font-weight:bold;">Target</td><td>${targetLabel}</td></tr>
      <tr><td style="font-weight:bold;">URL</td><td>${renderUrl(result.url)}</td></tr>
      <tr><td style="font-weight:bold;">Type</td><td>${escapeHtml(type)}</td></tr>
      <tr><td style="font-weight:bold;">Status</td><td>${escapeHtml(
        result.status
      )}</td></tr>
      <tr><td style="font-weight:bold;">HTTP Status Code</td><td>${escapeHtml(
        result.statusCode ?? 'N/A'
      )}</td></tr>
      <tr><td style="font-weight:bold;">Response Time</td><td>${escapeHtml(
        result.responseTimeMs ?? 'N/A'
      )} ms</td></tr>
      <tr><td style="font-weight:bold;">Consecutive Failures</td><td>${escapeHtml(
        consecutiveFailures ?? 0
      )}</td></tr>
      <tr><td style="font-weight:bold;">Error</td><td>${escapeHtml(
        result.error ?? 'None'
      )}</td></tr>
      <tr><td style="font-weight:bold;">Timestamp</td><td>${escapeHtml(
        formatIST(new Date())
      )}</td></tr>
      ${previousStatusRow}
      ${previousTimestampRow}
    </table>
    <p style="margin-top:20px; color:#666; font-size:12px;">
      Sent by Backend Monitoring System. Do not reply to this email.
    </p>
  `;

  try {
    emailDebug(
      `[email-debug] sendAlert SEND | type=${type} | recipients=${recipients.length}`
    );
    await tx.sendMail({
      from: smtpConfig.from,
      to: recipients,
      subject,
      html,
    });
    await recordEmailEvent({ target, eventType: 'alert', alertType: type, status: 'sent', recipientCount: recipients.length, scanResultId: alert.scanResultId });
    emailDebug(
      `[email-debug] sendAlert SUCCESS | type=${type} | sent to ${recipients.length} recipient(s)`
    );
    logger.info(`Alert "${type}" sent to ${recipients.length} recipient(s).`);
    return true;
  } catch (sendError) {
    await recordEmailEvent({ target, eventType: 'alert', alertType: type, status: 'failed', recipientCount: recipients.length, error: sendError.message, scanResultId: alert.scanResultId });
    sendError.emailEventRecorded = true;
    emailDebug(
      `[email-debug] sendAlert FAILED | type=${type} | target=${target.name || target.url} | error=${sendError.message}`
    );
    logger.error(`Failed to send alert "${type}" for ${target.name || target.url}: ${sendError.message}`);
    throw sendError;
  }
};

const sendConfirmation = async (smtpConfig, toEmail, target) => {
  emailDebug(
    `[email-debug] sendConfirmation START | to=${maskEmail(toEmail)} | target=${target.name || target.url} | url=${target.url}`
  );

  let recipients = parseRecipients(toEmail);
  emailDebug(
    `[email-debug] sendConfirmation | recipients parsed=${recipients.length} | from=${maskEmail(smtpConfig.from)}`
  );
  if (recipients.length === 0) {
    emailDebug(
      `[email-debug] sendConfirmation SKIPPED | no alertEmail configured for target ${target.name || target.url}. Confirmation email not sent.`
    );
    logger.info(
      `Confirmation email skipped for ${target.name || target.url}: no alertEmail configured.`
    );
    await recordEmailEvent({ target, eventType: 'confirmation', alertType: 'confirmation', status: 'skipped', recipientCount: recipients.length });
    return false;
  }

  // H4: same rule as sendAlert. The site's own Alert Email (target.alertEmail) is accepted
  // without OTP; any other non-login address still needs verification.
  let unverifiedRecipients = [];
  try {
    const { allowed, blocked } = await partitionRecipientsForUser(target.userId, recipients, { trustedEmails: [target.alertEmail] });
    recipients = allowed;
    unverifiedRecipients = blocked;
  } catch (verifyError) {
    logger.warn(`Could not check confirmation recipient verification for ${target.name || target.url}: ${verifyError.message}`);
    unverifiedRecipients = recipients;
    recipients = [];
  }
  if (unverifiedRecipients.length > 0) {
    logger.info(`Confirmation email skipped for ${unverifiedRecipients.length} unverified recipient(s) of ${target.name || target.url}.`);
  }
  if (recipients.length === 0) {
    await recordEmailEvent({ target, eventType: 'confirmation', alertType: 'confirmation', status: 'skipped', recipientCount: 0, error: UNVERIFIED_RECIPIENT_ERROR });
    return false;
  }
  if (!smtpConfig.from) {
    emailDebug(
      '[email-debug] sendConfirmation FAILED | no alert sender configured. Set ALERT_FROM.'
    );
    const error = new Error('No alert sender configured. Set ALERT_FROM.');
    await recordEmailEvent({ target, eventType: 'confirmation', alertType: 'confirmation', status: 'failed', recipientCount: recipients.length, error: error.message });
    throw error;
  }

  const tx = getTransporter(smtpConfig);
  const targetLabel = escapeHtml(target.name || target.url);

  const subject = `[Confirmation] Uptime monitoring added: ${target.name || target.url}`;

  emailDebug(
    `[email-debug] sendConfirmation | subject="${subject}" | frequency=${target.frequency || 'Daily'} | scheduleTime=${target.scheduleTime || '00:00'}`
  );

  const html = `
    <h2>${escapeHtml(subject)}</h2>
    <table border="0" cellpadding="6" cellspacing="0" style="border-collapse:collapse; font-family: Arial, sans-serif; font-size: 14px;">
      <tr><td style="font-weight:bold;">Target</td><td>${targetLabel}</td></tr>
      <tr><td style="font-weight:bold;">URL</td><td>${renderUrl(target.url)}</td></tr>
      <tr><td style="font-weight:bold;">Frequency</td><td>${escapeHtml(target.frequency || 'Daily')}</td></tr>
      <tr><td style="font-weight:bold;">Schedule Time</td><td>${escapeHtml(formatScheduleTimeIST(target.scheduleTime))}</td></tr>
      <tr><td style="font-weight:bold;">Alert Email</td><td>${escapeHtml(toEmail)}</td></tr>
      <tr><td style="font-weight:bold;">Status</td><td>Active</td></tr>
      <tr><td style="font-weight:bold;">Timestamp</td><td>${escapeHtml(formatIST(new Date()))}</td></tr>
    </table>
    <p style="margin-top:20px; color:#666; font-size:12px;">
      You have been added to uptime monitoring. You will receive alerts when this site goes down or recovers.
    </p>
  `;

  try {
    emailDebug(
      `[email-debug] sendConfirmation SEND | recipients=${recipients.length}`
    );
    await tx.sendMail({
      from: smtpConfig.from,
      to: recipients,
      subject,
      html,
    });
    await recordEmailEvent({ target, eventType: 'confirmation', alertType: 'confirmation', status: 'sent', recipientCount: recipients.length });
    emailDebug(
      `[email-debug] sendConfirmation SUCCESS | sent to ${recipients.length} recipient(s) for ${target.name || target.url}`
    );
    logger.info(`Confirmation email sent to ${recipients.length} recipient(s) for ${target.name || target.url}.`);
    return true;
  } catch (sendError) {
    await recordEmailEvent({ target, eventType: 'confirmation', alertType: 'confirmation', status: 'failed', recipientCount: recipients.length, error: sendError.message });
    emailDebug(
      `[email-debug] sendConfirmation FAILED | target=${target.name || target.url} | error=${sendError.message}`
    );
    logger.error(`Confirmation email failed for ${target.name || target.url}: ${sendError.message}`);
    throw sendError;
  }
};

const OTP_EXPIRY_MINUTES = 10;
const OTP_MAX_ATTEMPTS = 5;
const OTP_LOCKOUT_MINUTES = 15;
const OTP_RESEND_COOLDOWN_SECONDS = 60;

// Cryptographically secure 6-digit code.
const generateOtp = () => String(randomInt(100000, 1000000));

const hashOtp = (code) => {
  const crypto = require('node:crypto');
  return crypto.createHash('sha256').update(String(code)).digest('hex');
};

const sendOtpEmail = async (smtpConfig, toEmail, otpCode) => {
  emailDebug(
    `[email-debug] sendOtpEmail START | to=${maskEmail(toEmail)}`
  );

  const recipients = parseRecipients(toEmail);
  if (recipients.length === 0) {
    const error = new Error('No valid recipient email for OTP.');
    logger.info(`OTP email skipped: no valid recipient ${maskEmail(toEmail)}.`);
    throw error;
  }
  if (!smtpConfig.from) {
    const error = new Error('No alert sender configured. Set ALERT_FROM.');
    logger.error(`OTP email failed: ${error.message}`);
    throw error;
  }

  const tx = getTransporter(smtpConfig);

  const subject = `[Web Schedule Topper] Your OTP verification code`;
  const html = `
    <h2>OTP Verification</h2>
    <p>You requested to set an Alter Email for uptime alert notifications.</p>
    <p style="font-size:24px; font-weight:bold; letter-spacing:4px; background:#f3f4f6; padding:12px; display:inline-block; border-radius:6px;">${escapeHtml(otpCode)}</p>
    <p>This code expires in ${OTP_EXPIRY_MINUTES} minutes. Do not share it with anyone.</p>
    <p style="margin-top:20px; color:#666; font-size:12px;">Sent by Web Schedule Topper. Do not reply to this email.</p>
  `;

  try {
    await tx.sendMail({
      from: smtpConfig.from,
      to: recipients,
      subject,
      html,
    });
    logger.info(`OTP email sent to ${recipients.length} recipient(s).`);
    return true;
  } catch (sendError) {
    logger.error(`Failed to send OTP email to ${maskEmail(toEmail)}: ${sendError.message}`);
    throw sendError;
  }
};

/** Password reset email with a single-use link. */
const sendPasswordResetEmail = async (smtpConfig, toEmail, resetUrl, expiresInMinutes) => {
  const recipients = parseRecipients(toEmail);
  if (recipients.length === 0) throw new Error('No valid recipient email for password reset.');
  if (!smtpConfig.from) throw new Error('No sender configured. Set ALERT_FROM.');

  const tx = getTransporter(smtpConfig);
  const safeUrl = escapeHtml(resetUrl);
  const html = `
    <h2>Reset your password</h2>
    <p>We received a request to reset the password for your Web Schedule Topper account.</p>
    <p><a href="${safeUrl}" style="display:inline-block; background:#127854; color:#ffffff; padding:10px 18px; border-radius:8px; text-decoration:none; font-weight:bold;">Reset password</a></p>
    <p>Or open this link: <br><a href="${safeUrl}">${safeUrl}</a></p>
    <p>This link expires in ${escapeHtml(expiresInMinutes)} minutes and can be used once. If you did not request a reset, you can ignore this email.</p>
    <p style="margin-top:20px; color:#666; font-size:12px;">Sent by Web Schedule Topper. Do not reply to this email.</p>
  `;

  await tx.sendMail({
    from: smtpConfig.from,
    to: recipients,
    subject: '[Web Schedule Topper] Reset your password',
    html,
  });
  logger.info('Password reset email sent.');
  return true;
};

const sendConfiguredNotification = async (settings, target, type = 'test', options = {}) => {
  const message = { type, target: target || { name: 'Notification test', url: 'https://example.com' }, result: { status: type === 'recovery' ? 'up' : 'down', url: (target && target.url) || 'https://example.com', statusCode: null, responseTimeMs: null, error: type === 'test' ? 'Test notification' : null }, consecutiveFailures: 0, trustedRecipients: options.trustedRecipients };
  const deliveries = [];
  let emailSkipped = false;
  if (settings.emailEnabled) {
    const configuredRecipient = typeof options.emailRecipient === 'string'
      ? options.emailRecipient
      : settings.alertEmail;
    const to = typeof configuredRecipient === 'string' ? configuredRecipient.trim() : '';
    let unverified = false;
    if (parseRecipients(to).length > 0 && message.target.userId) {
      try {
        const { allowed } = await partitionRecipientsForUser(message.target.userId, parseRecipients(to), { trustedEmails: options.trustedRecipients });
        unverified = allowed.length === 0;
      } catch (verifyError) {
        logger.warn(`Could not check alert recipient verification: ${verifyError.message}`);
        unverified = true;
      }
    }
    if (unverified) {
      // Skip cleanly: other channels still deliver and the scheduler does not treat this as an error.
      emailSkipped = true;
      await recordEmailEvent({ target: message.target, eventType: 'alert', alertType: type, status: 'skipped', error: UNVERIFIED_RECIPIENT_ERROR });
    } else if (parseRecipients(to).length > 0) {
      if (options.hasDelivered?.('email', to)) {
        deliveries.push('email');
      } else if (await sendAlert({ ...config.smtp, to }, message)) {
        deliveries.push('email');
        options.onDelivered?.('email', to);
      }
    } else if (options.emailRecipient !== undefined) {
      emailSkipped = true;
      await recordEmailEvent({ target: message.target, eventType: 'alert', alertType: type, status: 'skipped', error: 'No valid target or owner email is available.' });
    }
  }
  const payload = JSON.stringify({ text: `Web Schedule Topper ${type}: ${message.target.name || message.target.url}` });
  if (settings.slackEnabled && settings.slackWebhook) {
    if (options.hasDelivered?.('slack', settings.slackWebhook)) {
      deliveries.push('Slack');
    } else {
      await postJsonSafely(settings.slackWebhook, payload, { field: 'slackWebhook', slack: true });
      deliveries.push('Slack');
      options.onDelivered?.('slack', settings.slackWebhook);
    }
  }
  if (settings.webhookEnabled && settings.webhookUrl) {
    if (options.hasDelivered?.('webhook', settings.webhookUrl)) {
      deliveries.push('webhook');
    } else {
      await postJsonSafely(settings.webhookUrl, payload);
      deliveries.push('webhook');
      options.onDelivered?.('webhook', settings.webhookUrl);
    }
  }
  if (!deliveries.length && !emailSkipped) {
    if (settings.emailEnabled) {
      const configuredRecipient = typeof options.emailRecipient === 'string'
        ? options.emailRecipient
        : settings.alertEmail;
      const to = typeof configuredRecipient === 'string' ? configuredRecipient.trim() : '';
      if (parseRecipients(to).length === 0) {
        throw new Error('Email alerts are enabled but no valid recipient email is configured.');
      }
    }
    throw new Error('No enabled notification channel is configured.');
  }
  return deliveries;
};

module.exports = {
  createTransporter,
  getTransporter,
  sendAlert,
  sendConfirmation,
  escapeHtml,
  maskEmail,
  parseRecipients,
  recordEmailEvent,
  sendConfiguredNotification,
  notificationReceiptKey,
  sendOtpEmail,
  sendPasswordResetEmail,
  UNVERIFIED_RECIPIENT_ERROR,
  generateOtp,
  hashOtp,
  OTP_EXPIRY_MINUTES,
  OTP_MAX_ATTEMPTS,
  OTP_LOCKOUT_MINUTES,
  OTP_RESEND_COOLDOWN_SECONDS,
};
