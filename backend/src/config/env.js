require('dotenv').config();

const warnMissing = (name) => {
  console.warn(`[env] Warning: ${name} is not set.`);
};

const getString = (name) => {
  const value = process.env[name];
  if (!value) {
    warnMissing(name);
  }
  return value;
};

const getNumber = (name) => {
  const raw = process.env[name];
  if (!raw) {
    warnMissing(name);
    return undefined;
  }
  const value = parseInt(raw, 10);
  if (Number.isNaN(value)) {
    warnMissing(name);
    return undefined;
  }
  return value;
};

const getPositiveInteger = (name, fallback) => {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    console.warn(`[env] Warning: ${name} must be a positive integer; defaulting to ${fallback}.`);
    return fallback;
  }
  return value;
};

const getBoolean = (name) => {
  const raw = process.env[name];
  if (!raw) {
    warnMissing(name);
    return undefined;
  }
  return ['true', '1', 'yes'].includes(String(raw).toLowerCase());
};

const config = {
  nodeEnv: getString('NODE_ENV'),
  port: getNumber('PORT'),
  logLevel: getString('LOG_LEVEL'),

  apiKey: getString('API_KEY'),

  auth: {
    secret: getString('AUTH_SECRET') || 'wst-dev-fallback-secret-do-not-use-in-production',
  },

  googleClientId: getString('GOOGLE_CLIENT_ID') || '',

  mongodb: {
    uri: getString('MONGODB_URI'),
  },

  googleSheet: {
    csvUrl: getString('GOOGLE_SHEET_CSV_URL'),
  },

  scan: {
    timeoutMs: getNumber('SCAN_TIMEOUT_MS'),
    maxRetries: getNumber('MAX_RETRIES'),
    consecutiveFailureThreshold: getPositiveInteger('CONSECUTIVE_FAILURES_THRESHOLD', 3),
    concurrency: getNumber('SCAN_CONCURRENCY'),
    retentionDays: Math.max(1, getNumber('SCAN_RETENTION_DAYS') || 30),
  },

  smtp: {
    host: getString('SMTP_HOST'),
    port: getNumber('SMTP_PORT'),
    secure: getBoolean('SMTP_SECURE'),
    user: getString('SMTP_USER'),
    pass: getString('SMTP_PASS'),
    from: getString('ALERT_FROM'),
  },

  ecomm: {
    privateKeyPath: getString('ECOMM_PRIVATE_KEY_PATH'),
    privateKeyEnv: getString('ECOMM_PRIVATE_KEY'),
  },

  razorpay: (() => {
    const keyId = (process.env.RAZORPAY_KEY_ID || '').trim();
    const keySecret = (process.env.RAZORPAY_KEY_SECRET || '').trim();
    if (!keyId || !keySecret) {
      console.warn('[env] Warning: RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET are not set; paid plan checkout is disabled.');
    }
    const rawCurrency = (process.env.RAZORPAY_CURRENCY || 'INR').trim().toUpperCase();
    const currency = ['INR', 'USD'].includes(rawCurrency) ? rawCurrency : 'INR';
    if (currency !== rawCurrency) {
      console.warn(`[env] Warning: RAZORPAY_CURRENCY must be INR or USD; defaulting to INR.`);
    }
    const DEFAULT_USD_INR_RATE = 85;
    const rawRate = process.env.RAZORPAY_USD_INR_RATE;
    let usdInrRate = Number(rawRate);
    if (!rawRate || !Number.isFinite(usdInrRate) || usdInrRate <= 0) {
      if (currency === 'INR') {
        console.warn(`[env] Warning: RAZORPAY_USD_INR_RATE is not set or invalid; using fixed rate ${DEFAULT_USD_INR_RATE}.`);
      }
      usdInrRate = DEFAULT_USD_INR_RATE;
    }
    const webhookSecret = (process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();
    if (!webhookSecret) {
      console.warn('[env] Warning: RAZORPAY_WEBHOOK_SECRET is not set; /api/billing/webhook rejects all events.');
    }
    return {
      keyId,
      keySecret,
      webhookSecret,
      enabled: Boolean(keyId && keySecret),
      testMode: keyId.startsWith('rzp_test_'),
      currency,
      usdInrRate,
    };
  })(),
};

// Production guard: API_KEY is required to protect API routes when running in production.
if (config.nodeEnv === 'production' && !config.apiKey) {
  const error = new Error(
    '[env] FATAL: API_KEY is not set in production mode. Refusing to start.'
  );
  console.error(error.message);
  throw error;
}

if (config.nodeEnv === 'production' && !process.env.AUTH_SECRET) {
  const error = new Error(
    '[env] FATAL: AUTH_SECRET is not set in production mode. Refusing to start.'
  );
  console.error(error.message);
  throw error;
}

module.exports = { config };
