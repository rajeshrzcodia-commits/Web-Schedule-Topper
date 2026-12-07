const schedule = require('node-schedule');
const ScanResult = require('../models/ScanResult');
const EmailLog = require('../models/EmailLog');
const Target = require('../models/Target');
const AlertConfig = require('../models/AlertConfig');
const { isDbConnected } = require('../config/mongoose');
const { createLogger } = require('../config/logger');
const { fetchTargetsFromCsv } = require('./csvService');
const { checkTargets } = require('./uptimeService');
const { sendAlert, recordEmailEvent, sendConfiguredNotification } = require('./emailService');

const logger = createLogger('scheduler');

let scheduledJob = null;
let isRunning = false;
const pendingTargetScans = new Set();

const stateCache = new Map();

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
  const match = String(scheduleTime).match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return { hour: 0, minute: 0 };
  return {
    hour: Math.min(23, Math.max(0, parseInt(match[1], 10))),
    minute: Math.min(59, Math.max(0, parseInt(match[2], 10))),
  };
};

const isTargetDue = (target, now) => {
  const intervalMinutes =
    FREQUENCY_MINUTES[target.frequency] !== undefined
      ? FREQUENCY_MINUTES[target.frequency]
      : DEFAULT_FREQUENCY_MINUTES;
  const { hour, minute } = parseScheduleTime(target.scheduleTime);
  const last = stateCache.get(target.url);
  const lastScanTime = last ? new Date(last.timestamp) : null;

  // Never scanned before: always due on first run.
  if (!lastScanTime) return true;

  const intervalMs = intervalMinutes * 60 * 1000;
  let nextDue = new Date(lastScanTime.getTime() + intervalMs);

  // Respect the configured time of day: never run before today's scheduleTime.
  const todayScheduled = new Date(now);
  todayScheduled.setHours(hour, minute, 0, 0);
  if (nextDue < todayScheduled) nextDue = todayScheduled;

  return now >= nextDue;
};

// Cooldown to prevent threshold-alert spam while still re-alerting at/above threshold.
const ALERT_THRESHOLD_COOLDOWN_MS = 15 * 60 * 1000;
const thresholdAlertTimestamps = new Map();

const clearTargetRuntimeState = ({ id, url } = {}) => {
  if (url) {
    stateCache.delete(url);
    thresholdAlertTimestamps.delete(url);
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
      return pickNewer(doc, stateCache.get(url));
    } catch (error) {
      logger.warn(
        `Could not read previous state for ${url} from MongoDB (${error.message}); using in-memory state.`
      );
    }
  }
  return stateCache.get(url) || null;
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
    if (!wasUp && !isDown) return 'recovered';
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
      alertConfigs = new Map(savedConfigs.map((item) => [String(item.userId), item]));
      dbTargets = activeTargets.map((t) => ({
        url: t.url,
        name: t.name || '',
        expectedStatusCode: t.expectedStatusCode,
        alertEmail: t.alertEmail || '',
        scheduleTime: t.scheduleTime || '00:00',
        frequency: t.frequency || '',
        _id: t._id.toString(),
        userId: t.userId || null,
        targetId: String(t._id),
      }));
      logger.info(`Fetched ${dbTargets.length} active target(s) from database.`);
    } catch (error) {
      logger.warn(`Could not fetch active targets from database: ${error.message}`);
    }

    // --- Combine CSV and database targets, deduplicating by URL ---
    // Keep CSV's scan data when URLs overlap, while retaining each distinct
    // per-target email so URL deduplication cannot suppress recipients.
    const allTargets = [...csvTargets, ...dbTargets];
    const uniqueTargetsByUrl = new Map();
    for (const target of allTargets) {
      const targetAlertEmail =
        typeof target.alertEmail === 'string' ? target.alertEmail.trim() : '';
      const existing = uniqueTargetsByUrl.get(target.url);
      if (!existing) {
        uniqueTargetsByUrl.set(target.url, {
          ...target,
          alertEmails: targetAlertEmail ? [targetAlertEmail] : [],
        });
      } else if (
        targetAlertEmail &&
        !existing.alertEmails.includes(targetAlertEmail)
      ) {
        existing.alertEmails.push(targetAlertEmail);
      }
    }
    const uniqueTargets = [...uniqueTargetsByUrl.values()];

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

    const threshold = config.scan.consecutiveFailureThreshold || 3;

        for (const result of results) {
      try {
        const previousResult = await getPreviousState(result.url, result.userId);
        const consecutiveFailures = computeConsecutiveFailures(
          previousResult,
          result.status
        );

        const persistedResult = await persistResult(result, consecutiveFailures);

                stateCache.set(result.url, {
          status: result.status,
          consecutiveFailures,
          timestamp: new Date(),
        });

        const userAlertConfig = result.userId ? alertConfigs.get(String(result.userId)) : null;
        const resultThreshold = userAlertConfig ? userAlertConfig.failureThreshold : threshold;
        const alertType = determineAlertType(
          result,
          previousResult,
          consecutiveFailures,
          resultThreshold
        );

        let shouldSendAlert = true;
        if (alertType === 'threshold') {
          const nowMs = Date.now();
          const lastSent = thresholdAlertTimestamps.get(result.url) || 0;
          if (nowMs - lastSent < ALERT_THRESHOLD_COOLDOWN_MS) {
            shouldSendAlert = false;
          } else {
            thresholdAlertTimestamps.set(result.url, nowMs);
          }
        }

        if (alertType && shouldSendAlert) {
          if (userAlertConfig) {
            const selected = userAlertConfig.applyTo !== 'Selected Schedules' || (userAlertConfig.scheduleIds || []).some((id) => String(id) === String(result.targetId));
            const eventEnabled = alertType === 'recovered' ? userAlertConfig.notifyUp : userAlertConfig.notifyDown;
            if (!selected || !eventEnabled) continue;
            try {
              await sendConfiguredNotification(userAlertConfig, result, alertType);
            } catch (error) {
              logger.error(`Configured notification failed for ${result.name || result.url}: ${error.message}`);
              await recordEmailEvent({ target: result, eventType: 'alert', alertType, status: 'failed', error: error.message, scanResultId: persistedResult ? persistedResult._id : null });
            }
            continue;
          }
          const targetAlertEmails = Array.isArray(result.alertEmails)
            ? result.alertEmails
            : result.alertEmail && result.alertEmail.trim()
              ? [result.alertEmail.trim()]
              : [];
          // Fall back to ALERT_TO (config.smtp.to) when no per-target alert email is configured.
          const effectiveAlertEmails =
            targetAlertEmails.length > 0
              ? targetAlertEmails
              : config.smtp.to
                ? [config.smtp.to]
                : [];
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
              try {
                const targetSmtpConfig = {
                  ...config.smtp,
                  to: targetAlertEmail,
                };
                await sendAlert(targetSmtpConfig, {
                  type: alertType,
                  target: result,
                  result,
                  previousResult,
                  consecutiveFailures,
                  scanResultId: persistedResult ? persistedResult._id : null,
                });
                logger.info(
                  `Alert sent (${alertType}) for ${result.name || result.url}`
                );
              } catch (error) {
                logger.error(
                  `Failed to send "${alertType}" alert for ${result.name || result.url}: ${error.message}`
                );
              }
            }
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
