const schedule = require('node-schedule');
const ScanResult = require('../models/ScanResult');
const EmailLog = require('../models/EmailLog');
const Target = require('../models/Target');
const User = require('../models/User');
const AlertConfig = require('../models/AlertConfig');
const { isDbConnected } = require('../config/mongoose');
const { createLogger } = require('../config/logger');
const { fetchTargetsFromCsv } = require('./csvService');
const { checkTargets } = require('./uptimeService');
const { sendAlert, recordEmailEvent, sendConfiguredNotification, notificationReceiptKey } = require('./emailService');

const logger = createLogger('scheduler');
const isValidEmail = (value) => typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());

let scheduledJob = null;
let isRunning = false;
const pendingTargetScans = new Set();

const stateCache = new Map();
const runtimeKey = (url, userId) => JSON.stringify([userId ? String(userId) : '', String(url)]);

const FREQUENCY_MINUTES = {
  'Every 15 Mins': 15,
  'Every 30 Mins': 30,
  'Every Hour': 60,
  'Every 6 Hours': 360,
  'Every 12 Hours': 720,
  Daily: 1440,
};

const DEFAULT_FREQUENCY_MINUTES = 1440; // Daily

const parseScheduleTime = (scheduleTime = '00:00') => {
  const time = String(scheduleTime).trim();

  // 24-hour format: HH:MM (e.g., "00:00", "14:30")
  const match24 = time.match(/^(\d{1,2}):(\d{2})$/);
  if (match24) {
    return {
      hour: Math.min(23, Math.max(0, parseInt(match24[1], 10))),
      minute: Math.min(59, Math.max(0, parseInt(match24[2], 10))),
    };
  }

  // 12-hour format with AM/PM: H:00 AM/PM (e.g., "12:00 AM", "1:00 PM")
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

const isTargetDue = (target, now) => {
  const last = stateCache.get(runtimeKey(target.url, target.userId));
  const lastScanTime = last ? new Date(last.timestamp) : null;

  // Never scanned before: always due on first run.
  if (!lastScanTime) return true;

  const schedules = Array.isArray(target.targetScopes) && target.targetScopes.length
    ? target.targetScopes
    : [target];
  return schedules.some((scope) => {
    const intervalMinutes = FREQUENCY_MINUTES[scope.frequency || target.frequency] !== undefined
      ? FREQUENCY_MINUTES[scope.frequency || target.frequency]
      : DEFAULT_FREQUENCY_MINUTES;
    const { hour, minute } = parseScheduleTime(scope.scheduleTime || target.scheduleTime);
    let nextDue = new Date(lastScanTime.getTime() + intervalMinutes * 60 * 1000);

    // Any matching schedule becoming due makes the shared URL due for one check.
    const todayScheduled = new Date(now);
    todayScheduled.setHours(hour, minute, 0, 0);
    if (nextDue < todayScheduled) nextDue = todayScheduled;
    return now >= nextDue;
  });
};

// Cooldown to prevent threshold-alert spam while still re-alerting at/above threshold.
const ALERT_THRESHOLD_COOLDOWN_MS = 15 * 60 * 1000;
const thresholdAlertTimestamps = new Map();
const thresholdDeliveryReceipts = new Map();

const clearTargetRuntimeState = ({ id, url, userId } = {}) => {
  if (url) {
    const key = runtimeKey(url, userId);
    stateCache.delete(key);
    thresholdAlertTimestamps.delete(key);
    thresholdDeliveryReceipts.delete(key);
  }
  if (id != null) {
    pendingTargetScans.delete(String(id));
  }
};

const pickNewer = (a, b) => {
  if (!a) return b;
  if (!b) return a;
  const aTime = new Date(a.timestamp || 0).getTime();
  const bTime = new Date(b.timestamp || 0).getTime();
  return aTime >= bTime ? a : b;
};

const getPreviousState = async (url, userId) => {
  if (isDbConnected()) {
    try {
      const doc = await ScanResult.getLastResult(url, userId);
      return pickNewer(doc, stateCache.get(runtimeKey(url, userId)));
    } catch (error) {
      logger.warn(
        `Could not read previous state for ${url} from MongoDB (${error.message}); using in-memory state.`
      );
    }
  }
  return stateCache.get(runtimeKey(url, userId)) || null;
};

const computeConsecutiveFailures = (previousState, status) => {
  if (!previousState) return status === 'down' ? 1 : 0;
  if (status === 'down') return (previousState.consecutiveFailures || 0) + 1;
  return 0; 
};

const determineAlertType = (
  result,
  previousResult,
  consecutiveFailures,
  threshold
) => {
  const wasUp = !previousResult || previousResult.status === 'up';
  const isDown = result.status === 'down';

    if (wasUp && isDown) return 'down';
    if (!wasUp && !isDown) return 'recovery';
      if (isDown && consecutiveFailures >= threshold) return 'threshold';
  return null;
};

const persistResult = async (result, consecutiveFailures) => {
  if (!isDbConnected()) {
    logger.warn(
      'MongoDB is unavailable; skipping persistence for this result. Alerts are still delivered.'
    );
    return null;
  }
  try {
    const scanDoc = new ScanResult({
      url: result.url,
      name: result.name,
      status: result.status,
      statusCode: result.statusCode,
      responseTimeMs: result.responseTimeMs,
      error: result.error,
      consecutiveFailures,
      userId: result.userId || null,
    });
    await scanDoc.save();
    return scanDoc;
  } catch (error) {
    logger.warn(
      `Could not persist scan result for ${result.url}: ${error.message}`
    );
    // Record a history-visible error entry when DB is connected.
    if (isDbConnected()) {
      try {
        await EmailLog.create({
          targetId: null,
          scanResultId: null,
          targetUrl: result.url,
          targetName: result.name || '',
          eventType: 'alert',
          alertType: 'error',
          status: 'failed',
          recipientCount: 0,
          userId: result.userId || null,
          error: `Persistence failed: ${error.message}`,
        });
      } catch (logErr) {
        logger.warn(
          `Could not record persistence error to EmailLog for ${result.url}: ${logErr.message}`
        );
      }
    }
    return null;
  }
};

const runScanCycle = async (config, options = {}) => {
  const { manual = false, targetId = null } = options;

  if (isRunning) {
    logger.warn('Scan cycle already running; skipping this tick.');
    return;
  }
  isRunning = true;

  try {
    logger.info('Starting scan cycle...');

    let csvTargets = [];
    let csvError = null;

    // New target checks bypass the optional CSV fetch so a slow CSV source
    // cannot delay the first status result for a just-created schedule.
    if (!targetId && (!config.googleSheet || !config.googleSheet.csvUrl)) {
      logger.warn(
        'GOOGLE_SHEET_CSV_URL is not configured. The cycle will continue with database targets only.'
      );
    } else if (!targetId) {
      try {
        csvTargets = await fetchTargetsFromCsv(config.googleSheet.csvUrl, config.scan.timeoutMs || 15000);
        logger.info(`Fetched ${csvTargets.length} target(s) from CSV.`);
      } catch (error) {
        csvError = error.message;
        logger.error(`Could not fetch targets from the CSV: ${csvError}`);
        // Record a history-visible error entry when DB is connected.
        if (isDbConnected()) {
          try {
            await EmailLog.create({
              targetId: null,
              scanResultId: null,
              targetUrl: config.googleSheet.csvUrl || 'csv-source',
              targetName: 'CSV Import',
              eventType: 'alert',
              alertType: 'error',
              status: 'failed',
              recipientCount: 0,
              error: `CSV fetch failed: ${csvError}`,
            });
          } catch (logErr) {
            logger.warn(
              `Could not record CSV fetch error to EmailLog: ${logErr.message}`
            );
          }
        }
      }
    }

    // --- Fetch active targets from the Target/Schedule database collection ---
    let dbTargets = [];
    let alertConfigs = new Map();
    try {
      const targetFilter = { active: true };
      if (targetId) {
        targetFilter._id = targetId;
      }
      const activeTargets = await Target.find(targetFilter).lean();
      const userIds = [...new Set(activeTargets.map((target) => String(target.userId || '')).filter(Boolean))];
      const savedConfigs = userIds.length ? await AlertConfig.find({ userId: { $in: userIds } }).lean() : [];
      let owners = [];
      if (userIds.length) {
        try {
          owners = await User.find({ _id: { $in: userIds } }).select('email').lean();
        } catch (ownerLookupError) {
          logger.warn(`Could not resolve target owner emails: ${ownerLookupError.message}`);
        }
      }
      alertConfigs = new Map(savedConfigs.map((item) => [String(item.userId), item]));
      const ownerEmails = new Map(owners.map((owner) => [String(owner._id), typeof owner.email === 'string' ? owner.email.trim() : '']));
      dbTargets = activeTargets.map((t) => ({
        url: t.url,
        name: t.name || '',
        expectedStatusCode: t.expectedStatusCode,
        alertEmail: t.alertEmail || '',
        scheduleTime: t.scheduleTime || '00:00',
        frequency: t.frequency || '',
        _id: t._id.toString(),
        userId: t.userId || null,
        ownerEmail: ownerEmails.get(String(t.userId || '')) || '',
        targetId: String(t._id),
      }));
      logger.info(`Fetched ${dbTargets.length} active target(s) from database.`);
    } catch (error) {
      logger.warn(`Could not fetch active targets from database: ${error.message}`);
    }

    // --- Combine CSV and database targets, deduplicating by URL ---
    // Group duplicate URLs only within the same owner so selected schedule
    // matching and alert settings remain isolated across users.
    const allTargets = [...csvTargets, ...dbTargets];
    const uniqueTargetsByScope = new Map();
    for (const target of allTargets) {
      const targetAlertEmail =
        typeof target.alertEmail === 'string' ? target.alertEmail.trim() : '';
      const targetScope = {
        targetId: target.targetId || target._id || null,
        alertEmail: targetAlertEmail,
        ownerEmail: typeof target.ownerEmail === 'string' ? target.ownerEmail.trim() : '',
        name: target.name || '',
        frequency: target.frequency || '',
        scheduleTime: target.scheduleTime || '00:00',
      };
      const groupKey = runtimeKey(target.url, target.userId);
      const existing = uniqueTargetsByScope.get(groupKey);
      if (!existing) {
        uniqueTargetsByScope.set(groupKey, {
          ...target,
          targetScopes: [targetScope],
        });
      } else if (!existing.targetScopes.some((scope) => String(scope.targetId || '') === String(targetScope.targetId || '') && scope.alertEmail === targetScope.alertEmail)) {
        existing.targetScopes.push(targetScope);
      }
    }
    const uniqueTargets = [...uniqueTargetsByScope.values()];

    if (uniqueTargets.length === 0) {
      if (csvError) {
        logger.warn('No valid targets found in CSV and no active database targets; nothing to scan.');
      } else {
        logger.warn('No valid targets found in CSV; nothing to scan.');
      }
      return;
    }

    const now = new Date();
    const targets = manual
      ? uniqueTargets
      : uniqueTargets.filter((t) => isTargetDue(t, now));

    const results = await checkTargets(targets, {
      timeoutMs: config.scan.timeoutMs,
      maxRetries: targetId ? 0 : config.scan.maxRetries,
      concurrency: config.scan.concurrency,
    });
    logger.info(`Completed ${results.length} uptime check(s).`);

    const configuredThreshold = config.scan.consecutiveFailureThreshold;
    const threshold = Number.isInteger(configuredThreshold) && configuredThreshold > 0
      ? configuredThreshold
      : 3;

        for (const result of results) {
      try {
        const previousResult = await getPreviousState(result.url, result.userId);
        const consecutiveFailures = computeConsecutiveFailures(
          previousResult,
          result.status
        );

        const persistedResult = await persistResult(result, consecutiveFailures);
        if (!persistedResult) {
          logger.warn(`Skipping notifications for ${result.url}: scan state was not persisted, so transition delivery cannot be made restart-safe.`);
          continue;
        }

        const stateKey = runtimeKey(result.url, result.userId);
        stateCache.set(stateKey, {
          status: result.status,
          consecutiveFailures,
          timestamp: new Date(),
        });
        if (result.status === 'up') {
          thresholdAlertTimestamps.delete(stateKey);
          thresholdDeliveryReceipts.delete(stateKey);
        }

        const userAlertConfig = result.userId ? alertConfigs.get(String(result.userId)) : null;
        const configuredUserThreshold = Number(userAlertConfig && userAlertConfig.failureThreshold);
        const resultThreshold = Number.isInteger(configuredUserThreshold) && configuredUserThreshold > 0
          ? configuredUserThreshold
          : threshold;
        const alertType = determineAlertType(
          result,
          previousResult,
          consecutiveFailures,
          resultThreshold
        );

        let shouldSendAlert = true;
        if (alertType === 'threshold') {
          const nowMs = Date.now();
          const lastSent = thresholdAlertTimestamps.get(stateKey) || 0;
          if (nowMs - lastSent < ALERT_THRESHOLD_COOLDOWN_MS) {
            shouldSendAlert = false;
          } else if (lastSent) {
            thresholdAlertTimestamps.delete(stateKey);
            thresholdDeliveryReceipts.delete(stateKey);
          }
        }

        if (alertType && shouldSendAlert) {
          let deliveryAttempted = false;
          let deliverySucceeded = true;
          const deliveryReceipts = alertType === 'threshold'
            ? (thresholdDeliveryReceipts.get(stateKey) || new Set())
            : null;
          if (userAlertConfig) {
            const targetScopes = Array.isArray(result.targetScopes) ? result.targetScopes : [{ targetId: result.targetId }];
            const selected = userAlertConfig.applyTo !== 'Selected Schedules' || targetScopes.some((scope) =>
              scope.targetId && (userAlertConfig.scheduleIds || []).some((id) => String(id) === String(scope.targetId))
            );
            const eventEnabled = alertType === 'recovery' ? userAlertConfig.notifyUp : userAlertConfig.notifyDown;
            if (!selected || !eventEnabled) continue;
            const selectedScope = targetScopes.find((scope) =>
              userAlertConfig.applyTo !== 'Selected Schedules' || (userAlertConfig.scheduleIds || []).some((id) => String(id) === String(scope.targetId))
            ) || targetScopes[0];
            const notificationTarget = {
              ...result,
              _id: selectedScope && selectedScope.targetId ? selectedScope.targetId : result._id,
              targetId: selectedScope && selectedScope.targetId ? selectedScope.targetId : result.targetId,
              name: selectedScope && selectedScope.name ? selectedScope.name : result.name,
            };
            try {
              const deliveryOptions = alertType === 'threshold'
                ? {
                  hasDelivered: (channel, destination) => deliveryReceipts.has(notificationReceiptKey(channel, destination)),
                  onDelivered: (channel, destination) => deliveryReceipts.add(notificationReceiptKey(channel, destination)),
                }
                : {};
              const selectedScopeEmail = selectedScope && isValidEmail(selectedScope.alertEmail) ? selectedScope.alertEmail.trim() : '';
              const selectedOwnerEmail = selectedScope && isValidEmail(selectedScope.ownerEmail) ? selectedScope.ownerEmail.trim() : '';
              const ownerEmail = isValidEmail(result.ownerEmail) ? result.ownerEmail.trim() : '';
              const emailRecipient = selectedScopeEmail || selectedOwnerEmail || ownerEmail;
              const deliveries = await sendConfiguredNotification(userAlertConfig, notificationTarget, alertType, {
                ...deliveryOptions,
                emailRecipient,
              });
              deliveryAttempted = true;
              deliverySucceeded = Array.isArray(deliveries) && deliveries.length > 0;
            } catch (error) {
              deliveryAttempted = true;
              deliverySucceeded = false;
              const errorMessage = error?.message || 'Unknown notification error';
              logger.error(`Configured notification failed for ${result.name || result.url}: ${errorMessage}`);
              if (!error?.emailEventRecorded) {
                // Avoid recording a conflicting 'failed' EmailLog when email was already
                // delivered and logged as 'sent' but a later channel (Slack/webhook) failed.
                const alreadySent = await EmailLog.findOne({
                  scanResultId: persistedResult._id,
                  userId: result.userId || null,
                  eventType: 'alert',
                  alertType,
                  status: 'sent',
                });
                if (!alreadySent) {
                  await recordEmailEvent({ target: notificationTarget, eventType: 'alert', alertType, status: 'failed', error: errorMessage, scanResultId: persistedResult._id });
                }
              }
            }
            if (alertType === 'threshold' && deliveryAttempted && deliverySucceeded) {
              thresholdAlertTimestamps.set(stateKey, Date.now());
              thresholdDeliveryReceipts.delete(stateKey);
            } else if (alertType === 'threshold' && deliveryReceipts.size > 0) {
              thresholdDeliveryReceipts.set(stateKey, deliveryReceipts);
            }
            continue;
          }
          const targetScopes = Array.isArray(result.targetScopes) ? result.targetScopes : [{ targetId: result.targetId, alertEmail: result.alertEmail || '' }];
          const targetAlertEmails = [...new Set(targetScopes.map((scope) => {
            const explicit = typeof scope.alertEmail === 'string' ? scope.alertEmail.trim() : '';
            const ownerEmail = typeof scope.ownerEmail === 'string' ? scope.ownerEmail.trim() : '';
            const recipient = explicit || ownerEmail;
            return isValidEmail(recipient) ? recipient : '';
          }).filter(Boolean))];
          const effectiveAlertEmails = targetAlertEmails;
          if (effectiveAlertEmails.length === 0) {
            logger.info(
              `Alert skipped for ${result.name || result.url}: no alertEmail configured. Down alert email not sent.`
            );
            await recordEmailEvent({
              target: result,
              eventType: 'alert',
              alertType,
              status: 'skipped',
              scanResultId: persistedResult ? persistedResult._id : null,
            });
          } else {
            for (const targetAlertEmail of effectiveAlertEmails) {
              const scope = targetScopes.find((item) => item.alertEmail === targetAlertEmail) || targetScopes[0];
              const scopedTarget = {
                ...result,
                _id: scope.targetId || result._id,
                targetId: scope.targetId || result.targetId,
                name: scope.name || result.name,
              };
              const receiptKey = alertType === 'threshold'
                ? notificationReceiptKey('email', targetAlertEmail)
                : null;
              if (receiptKey && deliveryReceipts.has(receiptKey)) {
                deliveryAttempted = true;
                continue;
              }
              try {
                const targetSmtpConfig = {
                  ...config.smtp,
                  to: targetAlertEmail,
                };
                deliveryAttempted = true;
                const sent = await sendAlert(targetSmtpConfig, {
                  type: alertType,
                  target: scopedTarget,
                  result,
                  previousResult,
                  consecutiveFailures,
                  scanResultId: persistedResult._id,
                });
                if (sent === true) {
                  logger.info(`Alert sent (${alertType}) for ${result.name || result.url}`);
                  if (receiptKey) deliveryReceipts.add(receiptKey);
                } else {
                  deliverySucceeded = false;
                }
              } catch (error) {
                deliveryAttempted = true;
                deliverySucceeded = false;
                logger.error(
                  `Failed to send "${alertType}" alert for ${result.name || result.url}: ${error.message}`
                );
              }
            }
          }
          if (alertType === 'threshold' && deliveryAttempted && deliverySucceeded) {
            thresholdAlertTimestamps.set(stateKey, Date.now());
            thresholdDeliveryReceipts.delete(stateKey);
          } else if (alertType === 'threshold' && deliveryReceipts.size > 0) {
            thresholdDeliveryReceipts.set(stateKey, deliveryReceipts);
          }
        }
      } catch (error) {
                logger.error(
          `Error while processing ${result.url}: ${error.message}`
        );
      }
    }

    logger.info('Scan cycle completed.');
  } catch (error) {
    logger.error(`Scan cycle failed: ${error.message}`);
  } finally {
    isRunning = false;
    if (pendingTargetScans.size > 0) {
      const targetIds = [...pendingTargetScans];
      pendingTargetScans.clear();
      setImmediate(() => {
        targetIds.forEach((targetId) => {
          triggerTargetScan(config, targetId).catch((error) => {
            logger.error(`Queued initial scan failed for target ${targetId}: ${error.message}`);
          });
        });
      });
    }
  }
};

const startScheduler = (config) => {
  if (scheduledJob) {
    logger.warn('Scheduler already running.');
    return scheduledJob;
  }

  if (!config.googleSheet || !config.googleSheet.csvUrl) {
    logger.error(
      'GOOGLE_SHEET_CSV_URL is not configured. The scheduler will start but every cycle will be skipped until it is set.'
    );
  }
  if (!config.smtp || !config.smtp.user || !config.smtp.pass) {
    logger.warn(
      'SMTP_USER / SMTP_PASS are not configured. Email alerts are disabled until they are set.'
    );
  }

    runScanCycle(config);

  scheduledJob = schedule.scheduleJob(
    config.scan.intervalCron,
    () => runScanCycle(config)
  );

  if (!scheduledJob) {
    logger.error(
      `Invalid cron expression "${config.scan.intervalCron}". The scheduler was not started.`
    );
    return null;
  }

  logger.info(
    `Scheduler started with cron: ${config.scan.intervalCron}`
  );
  return scheduledJob;
};

const stopScheduler = () => {
  if (scheduledJob) {
    scheduledJob.cancel();
    scheduledJob = null;
    logger.info('Scheduler stopped.');
  }
};

const triggerManualScan = (config) => {
  return runScanCycle(config, { manual: true });
};

const triggerTargetScan = (config, targetId) => {
  if (isRunning) {
    pendingTargetScans.add(targetId);
    return Promise.resolve();
  }
  return runScanCycle(config, { manual: true, targetId });
};

module.exports = {
  startScheduler,
  stopScheduler,
  triggerManualScan,
  triggerTargetScan,
  clearTargetRuntimeState,
  runScanCycle,
  determineAlertType,
  computeConsecutiveFailures,
  isRunning: () => isRunning,
  getStateCache: () => stateCache,
};
