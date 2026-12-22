/**
 * Shared, dependency-free scheduling helpers used by the Target model and the scheduler.
 * Schedule times are interpreted in the target's IANA timezone (via Intl.DateTimeFormat),
 * not in the server's local timezone.
 */

const FREQUENCY_MINUTES = {
  'Every 15 Mins': 15,
  'Every 30 Mins': 30,
  'Every Hour': 60,
  'Every 6 Hours': 360,
  'Every 12 Hours': 720,
  Daily: 1440,
};

const DEFAULT_FREQUENCY_MINUTES = 1440;
const DEFAULT_TIMEZONE = 'Asia/Kolkata';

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

const formatterCache = new Map();

/** Returns a cached formatter for a valid IANA timezone, or null if the zone is invalid. */
const getFormatter = (timeZone) => {
  if (formatterCache.has(timeZone)) return formatterCache.get(timeZone);
  let formatter = null;
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    formatter = null;
  }
  formatterCache.set(timeZone, formatter);
  return formatter;
};

const isValidTimezone = (timeZone) => typeof timeZone === 'string' && timeZone.trim() !== '' && getFormatter(timeZone) !== null;

const resolveTimezone = (timeZone) => (isValidTimezone(timeZone) ? timeZone : DEFAULT_TIMEZONE);

/** Wall-clock parts of `ms` in `timeZone`. */
const getZonedParts = (ms, timeZone) => {
  const parts = {};
  for (const { type, value } of getFormatter(timeZone).formatToParts(new Date(ms))) {
    if (type !== 'literal') parts[type] = parseInt(value, 10);
  }
  return parts;
};

/** Offset (ms) of `timeZone` from UTC at instant `ms`. */
const getOffsetMs = (ms, timeZone) => {
  const p = getZonedParts(ms, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - (ms - (ms % 1000));
};

/** UTC instant for a wall-clock time in `timeZone` (handles DST; day overflow is normalized). */
const zonedTimeToUtcMs = (year, month, day, hour, minute, timeZone) => {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const firstOffset = getOffsetMs(guess, timeZone);
  const candidate = guess - firstOffset;
  const secondOffset = getOffsetMs(candidate, timeZone);
  return secondOffset === firstOffset ? candidate : guess - secondOffset;
};

/**
 * Compute the next run time for a schedule.
 * @param {string} scheduleTime - "HH:mm" or "h:mm AM/PM" (wall-clock time in `timezone`)
 * @param {string} frequency - One of FREQUENCY_MINUTES keys (unknown values default to Daily)
 * @param {string} [timezone] - IANA timezone; invalid/missing falls back to DEFAULT_TIMEZONE
 * @param {Date} [now] - Reference time
 * @returns {Date}
 */
const computeNextRunAt = (scheduleTime, frequency, timezone, now = new Date()) => {
  const from = new Date(now);
  const timeZone = resolveTimezone(timezone);
  const intervalMinutes = FREQUENCY_MINUTES[frequency || ''] !== undefined
    ? FREQUENCY_MINUTES[frequency || '']
    : DEFAULT_FREQUENCY_MINUTES;
  const { hour, minute } = parseScheduleTime(scheduleTime || '00:00');

  const today = getZonedParts(from.getTime(), timeZone);
  const baseTime = zonedTimeToUtcMs(today.year, today.month, today.day, hour, minute, timeZone);

  const daysInterval = Math.floor(intervalMinutes / 1440);

  if (daysInterval >= 1) {
    // Daily or longer: next occurrence at scheduleTime on or after base.
    if (baseTime <= from.getTime()) {
      return new Date(zonedTimeToUtcMs(today.year, today.month, today.day + daysInterval, hour, minute, timeZone));
    }
    return new Date(baseTime);
  }

  // Sub-daily intervals: find the next interval boundary at or after scheduleTime.
  const intervalMs = intervalMinutes * 60 * 1000;
  let nextDue = Math.ceil((from.getTime() - baseTime) / intervalMs) * intervalMs + baseTime;
  if (nextDue < baseTime) {
    nextDue = baseTime;
  }
  if (nextDue <= from.getTime()) {
    nextDue += intervalMs;
  }
  return new Date(nextDue);
};

module.exports = {
  FREQUENCY_MINUTES,
  DEFAULT_FREQUENCY_MINUTES,
  DEFAULT_TIMEZONE,
  parseScheduleTime,
  isValidTimezone,
  computeNextRunAt,
};
