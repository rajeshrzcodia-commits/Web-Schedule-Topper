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
const { getEffectivePlan } = require('../config/plans');
const {
  FREQUENCY_MINUTES,
  DEFAULT_FREQUENCY_MINUTES,
  parseScheduleTime,
  computeNextRunAt,
} = require('../utils/schedule');

const logger = createLogger('scheduler');
const isValidEmail = (value) => typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());

let isRunning = false;
const pendingTargetScans = new Set();

// Sites are checked in small batches so a cycle stays within serverless time/memory
// limits and does not flood upstream servers. SCAN_CONCURRENCY is clamped to 1-10.
const MAX_SCAN_BATCH_SIZE = 10;
const DEFAULT_SCAN_BATCH_SIZE = 5;
const resolveBatchSize = (configured) => {
  const value = Number(configured);
  if (!Number.isInteger(value) || value < 1) return DEFAULT_SCAN_BATCH_SIZE;
  return Math.min(value, MAX_SCAN_BATCH_SIZE);
};

async function* checkTargetsInBatches(targets, options) {
  const { batchSize, ...checkOptions } = options;
  for (let i = 0; i < targets.length; i += batchSize) {
    const batch = targets.slice(i, i + batchSize);
    const results = await checkTargets(batch, { ...checkOptions, concurrency: batch.length });
    yield* results;
  }
}

/**
 * Enforce each owner's effective plan (expired paid plans fall back to Free) at scan time.
 * Only the owner's first `siteLimit` active sites, oldest first, are scanned; the rest are
 * skipped, never modified or deleted, until the plan is upgraded or renewed.
 * Targets without an owner (e.g. legacy/CSV) are not plan-limited.
 */
const applyPlanSiteLimits = async (activeTargets, owners, { targetId = null, now = new Date() } = {}) => {
  const ownersById = new Map(owners.map((owner) => [String(owner._id), owner]));
  const ownerIds = [...new Set(activeTargets.map((t) => String(t.userId || '')).filter(Boolean))];

  // A single-target scan must be ranked against all of its owner's active sites.
  const ranking = targetId && ownerIds.length
    ? await Target.find({ active: true, userId: { $in: ownerIds } })
      .sort({ createdAt: 1, _id: 1 })
      .select('_id userId')
      .lean()
    : activeTargets;

  const allowedIds = new Set();
  const usedByOwner = new Map();
  for (const target of ranking) {
    const ownerId = String(target.userId || '');
    if (!ownerId) continue;
    const { siteLimit } = getEffectivePlan(ownersById.get(ownerId), now);
    const used = usedByOwner.get(ownerId) || 0;
    if (used < siteLimit) {
      allowedIds.add(String(target._id));
      usedByOwner.set(ownerId, used + 1);
    }
  }

  const allowed = activeTargets.filter((t) => !t.userId || allowedIds.has(String(t._id)));
  return { allowed, skipped: activeTargets.length - allowed.length };
};

const computeNextDue = (target, from = new Date()) => (
  computeNextRunAt(target.scheduleTime || '00:00', target.frequency || '', target.timezone, from)
);

const isTargetDue = (target, now) => {
  if (!target.nextRunAt) return true;
  return now >= new Date(target.nextRunAt);
};

const ALERT_THRESHOLD_COOLDOWN_MS = 15 * 60 * 1000;
const DOWN_RECHECK_INTERVAL_MS = 15 * 60 * 1000;
const thresholdAlertTimestamps = new Map();
const thresholdDeliveryReceipts = new Map();

const runtimeKey = (url, userId) => JSON.stringify([userId ? String(userId) : '', String(url)]);

const clearTargetRuntimeState = ({ id, url, userId } = {}) => {
  if (url) {
    const key = runtimeKey(url, userId);
    thresholdAlertTimestamps.delete(key);
    thresholdDeliveryReceipts.delete(key);
  }
  if (id != null) {
    pendingTargetScans.delete(String(id));
  }
};

const getPreviousState = async (url, userId) => {
  if (isDbConnected()) {
    try {
      const doc = await ScanResult.getLastResult(url, userId);
      return doc;
    } catch (error) {
      logger.warn(
        `Could not read previous state for ${url} from MongoDB (${error.message})`
      );
    }
  }
  return null;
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

const persistResult = async (result, consecutiveFailures, triggerSource = 'scheduled') => {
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
      targetId: result.targetId || null,
      scheduledAt: result.scheduledAt || new Date(),
      triggerSource,
    });
    await scanDoc.save();
    return scanDoc;
  } catch (error) {
    logger.warn(
      `Could not persist scan result for ${result.url}: ${error.message}`
    );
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

const updateTargetRunTimes = async (targetId, lastRunAt, nextRunAt) => {
  if (!isDbConnected() || !targetId) return;
  try {
    await Target.findByIdAndUpdate(targetId, {
      lastRunAt,
      nextRunAt,
    }).exec();
  } catch (error) {
    logger.warn(`Could not update run times for target ${targetId}: ${error.message}`);
  }
};

const runScanCycle = async (config, options = {}) => {
  const { manual = false, targetId = null } = options;

  if (isRunning) {
    logger.warn('Scan cycle already running; skipping this tick.');
    return null;
  }
  isRunning = true;

  const startedAt = Date.now();
  const summary = { checked: 0, down: 0, failed: 0, skippedDueToLimit: 0, durationMs: 0, error: null };

  try {
    logger.info('Starting scan cycle...');

    let csvTargets = [];
    let csvError = null;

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

    let dbTargets = [];
    let alertConfigs = new Map();
    try {
      const targetFilter = { active: true };
      if (targetId) {
        targetFilter._id = targetId;
      }
      const foundTargets = await Target.find(targetFilter).sort({ createdAt: 1, _id: 1 }).lean();
      const userIds = [...new Set(foundTargets.map((target) => String(target.userId || '')).filter(Boolean))];
      const savedConfigs = userIds.length ? await AlertConfig.find({ userId: { $in: userIds } }).lean() : [];
      let owners = [];
      let ownersResolved = true;
      if (userIds.length) {
        try {
          owners = await User.find({ _id: { $in: userIds } }).select('email plan planExpiresAt').lean();
        } catch (ownerLookupError) {
          ownersResolved = false;
          logger.warn(`Could not resolve target owners: ${ownerLookupError.message}`);
        }
      }
      let activeTargets = foundTargets;
      if (ownersResolved) {
        const { allowed, skipped } = await applyPlanSiteLimits(foundTargets, owners, { targetId });
        activeTargets = allowed;
        summary.skippedDueToLimit = skipped;
        if (skipped > 0) logger.info(`Skipped ${skipped} target(s) beyond their owner's plan site limit.`);
      } else {
        // Fail open on a transient lookup error rather than silently stop monitoring paid users.
        logger.warn('Plan site limits not enforced this cycle: target owners could not be resolved.');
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
        timezone: t.timezone || '',
        _id: t._id.toString(),
        userId: t.userId || null,
        ownerEmail: ownerEmails.get(String(t.userId || '')) || '',
        targetId: String(t._id),
        nextRunAt: t.nextRunAt,
        lastRunAt: t.lastRunAt,
      }));
      logger.info(`Fetched ${dbTargets.length} active target(s) from database.`);
    } catch (error) {
      logger.warn(`Could not fetch active targets from database: ${error.message}`);
    }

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
      return summary;
    }

    const now = new Date();
    const targets = manual
      ? uniqueTargets
      : uniqueTargets.filter((t) => isTargetDue(t, now));

    if (targets.length === 0) {
      logger.info('No targets due for scan at this time.');
      return summary;
    }

    const results = checkTargetsInBatches(targets, {
      timeoutMs: config.scan.timeoutMs,
      maxRetries: config.scan.maxRetries,
      batchSize: resolveBatchSize(config.scan.concurrency),
    });

    const configuredThreshold = config.scan.consecutiveFailureThreshold;
    const threshold = Number.isInteger(configuredThreshold) && configuredThreshold > 0
      ? configuredThreshold
      : 3;

    for await (const result of results) {
      summary.checked += 1;
      if (result.status === 'down') summary.down += 1;
      try {
        const previousResult = await getPreviousState(result.url, result.userId);
        const consecutiveFailures = computeConsecutiveFailures(
          previousResult,
          result.status
        );

        const triggerSource = manual ? (targetId ? 'initial' : 'manual') : 'scheduled';
        const scheduledAt = result.scheduledAt || now;
        const resultWithMeta = { ...result, scheduledAt, triggerSource };

        const persistedResult = await persistResult(resultWithMeta, consecutiveFailures, triggerSource);
        if (!persistedResult) {
          summary.failed += 1;
          logger.warn(`Skipping notifications for ${result.url}: scan state was not persisted, so transition delivery cannot be made restart-safe.`);
          continue;
        }

        if (result.targetId) {
          const normalNextRun = computeNextDue(result, scheduledAt);
          let nextRunAt = normalNextRun;
          if (result.status === 'down') {
            // While DOWN, re-check within 15 minutes so recovery is detected quickly;
            // a sooner normal run is never delayed. UP results return to the normal frequency.
            const retryNextRun = new Date(Date.now() + DOWN_RECHECK_INTERVAL_MS);
            if (retryNextRun < normalNextRun) nextRunAt = retryNextRun;
          }
          await updateTargetRunTimes(result.targetId, scheduledAt, nextRunAt);
        }

        const stateKey = runtimeKey(result.url, result.userId);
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
            if (!selected || !eventEnabled) {
              await recordEmailEvent({
                target: { ...result, _id: result.targetId || result._id },
                eventType: 'alert',
                alertType,
                status: 'skipped',
                error: !selected
                  ? 'This schedule is not selected in Alert Configuration.'
                  : `${alertType === 'recovery' ? 'Notify when UP' : 'Notify when DOWN'} is turned off in Alert Configuration.`,
                scanResultId: persistedResult._id,
              });
              continue;
            }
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
              // Recipient priority: site Alert Email -> OTP-verified Alter Email -> login email.
              const selectedScopeEmail = selectedScope && isValidEmail(selectedScope.alertEmail) ? selectedScope.alertEmail.trim() : '';
              const verifiedAlterEmail = userAlertConfig.alterEmailVerified && isValidEmail(userAlertConfig.alterEmail) ? userAlertConfig.alterEmail.trim() : '';
              const selectedOwnerEmail = selectedScope && isValidEmail(selectedScope.ownerEmail) ? selectedScope.ownerEmail.trim() : '';
              const ownerEmail = isValidEmail(result.ownerEmail) ? result.ownerEmail.trim() : '';
              const emailRecipient = selectedScopeEmail || verifiedAlterEmail || selectedOwnerEmail || ownerEmail;
              const deliveries = await sendConfiguredNotification(userAlertConfig, notificationTarget, alertType, {
                ...deliveryOptions,
                emailRecipient,
                trustedRecipients: selectedScopeEmail ? [selectedScopeEmail] : [],
              });
              deliveryAttempted = true;
              deliverySucceeded = Array.isArray(deliveries) && deliveries.length > 0;
            } catch (error) {
              deliveryAttempted = true;
              deliverySucceeded = false;
              const errorMessage = error?.message || 'Unknown notification error';
              logger.error(`Configured notification failed for ${result.name || result.url}: ${errorMessage}`);
              if (!error?.emailEventRecorded) {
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
                  // The site's own Alert Email is delivered without OTP verification.
                  trustedRecipients: scope.alertEmail === targetAlertEmail ? [targetAlertEmail] : [],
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
        summary.failed += 1;
        logger.error(
          `Error while processing ${result.url}: ${error.message}`
        );
      }
    }

    logger.info(`Scan cycle completed: ${summary.checked} checked, ${summary.down} down, ${summary.failed} failed, ${summary.skippedDueToLimit} skipped due to plan limit.`);
    return summary;
  } catch (error) {
    summary.error = error.message;
    logger.error(`Scan cycle failed: ${error.message}`);
    return summary;
  } finally {
    summary.durationMs = Date.now() - startedAt;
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

// Single pending scheduler timer, tracked so stopScheduler can cancel it cleanly.
let schedulerTimer = null;
let schedulerStopped = false;
const scheduleSchedulerTimer = (fn, delayMs) => {
  if (schedulerStopped) return;
  if (schedulerTimer) clearTimeout(schedulerTimer);
  schedulerTimer = setTimeout(() => {
    schedulerTimer = null;
    fn();
  }, delayMs);
};

const startScheduler = (config) => {
  schedulerStopped = false;
  logger.info('Starting per-schedule scheduler (no global cron)...');

  const scheduleNextRun = async () => {
    if (!isDbConnected()) {
      logger.warn('Database not connected; retrying scheduler in 60s');
      scheduleSchedulerTimer(scheduleNextRun, 60000);
      return;
    }

    try {
      const targets = await Target.find({ active: true, nextRunAt: { $ne: null } })
        .select('_id nextRunAt')
        .lean();

      if (targets.length === 0) {
        logger.info('No active targets with nextRunAt; checking again in 60s');
        scheduleSchedulerTimer(scheduleNextRun, 60000);
        return;
      }

      const now = new Date();
      const dueTargets = targets.filter(t => t.nextRunAt && new Date(t.nextRunAt) <= now);

      if (dueTargets.length > 0) {
        logger.info(`${dueTargets.length} target(s) due for scan`);
        for (const target of dueTargets) {
          if (!isRunning) {
            await runScanCycle(config, { targetId: target._id.toString() });
          } else {
            pendingTargetScans.add(target._id.toString());
          }
        }
      }

      const futureTargets = targets
        .filter(t => t.nextRunAt && new Date(t.nextRunAt) > now)
        .sort((a, b) => new Date(a.nextRunAt) - new Date(b.nextRunAt));

      let nextCheckDelay = 60000;
      if (futureTargets.length > 0) {
        const nextDue = new Date(futureTargets[0].nextRunAt).getTime();
        nextCheckDelay = Math.max(1000, nextDue - Date.now() + 1000);
        nextCheckDelay = Math.min(nextCheckDelay, 3600000);
      }

      scheduleSchedulerTimer(scheduleNextRun, nextCheckDelay);
    } catch (error) {
      logger.error(`Scheduler error: ${error.message}`);
      scheduleSchedulerTimer(scheduleNextRun, 60000);
    }
  };

  runScanCycle(config);
  scheduleSchedulerTimer(scheduleNextRun, 5000);

  return { cancel: () => {} };
};

const stopScheduler = () => {
  schedulerStopped = true;
  if (schedulerTimer) {
    clearTimeout(schedulerTimer);
    schedulerTimer = null;
  }
  logger.info('Scheduler stopped (pending timer cancelled).');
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
  applyPlanSiteLimits,
  resolveBatchSize,
  determineAlertType,
  computeConsecutiveFailures,
  isRunning: () => isRunning,
  computeNextDue,
  parseScheduleTime,
  FREQUENCY_MINUTES,
  DEFAULT_FREQUENCY_MINUTES,
};