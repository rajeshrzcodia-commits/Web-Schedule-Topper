const axios = require('axios');
const axiosRetry = require('axios-retry').default;
const { createLogger } = require('../config/logger');
const { config } = require('../config/env');
const {
  checkUrlSafety,
  allowLocalTargets,
  isDisallowedError,
  createSafeLookup,
  createRedirectGuard,
} = require('../utils/urlSecurity');

const logger = createLogger('uptime');

const DISALLOWED_TARGET_ERROR = 'Blocked: URL resolves to a private, internal or otherwise non-public address';

// Fallback when SCAN_TIMEOUT_MS is unset: a target that never answers must not hold the scan cycle forever.
const DEFAULT_SCAN_TIMEOUT_MS = 15000;
// Uptime only needs the status code; cap the body so a huge response cannot exhaust memory.
const MAX_RESPONSE_BYTES = 1_000_000;

/**
 * A body over MAX_RESPONSE_BYTES still means the server answered. axios rejects without a
 * `response`, but the underlying request keeps the status code; return it, else null.
 */
const oversizeStatusCode = (error) => {
  if (!error || error.code !== 'ERR_BAD_RESPONSE' || !/maxContentLength/.test(error.message || '')) return null;
  const status = error.request && error.request.res && error.request.res.statusCode;
  return Number.isInteger(status) ? status : null;
};

// SSRF guards applied to every request and every redirect hop.
const strictGuards = { lookup: createSafeLookup(), beforeRedirect: createRedirectGuard() };
// Only used when ALLOW_LOCAL_TARGETS=true outside production (see utils/urlSecurity).
const localGuards = {
  lookup: createSafeLookup({ allowLocal: true }),
  beforeRedirect: createRedirectGuard({ allowLocal: true }),
};

const client = axios.create({
  headers: {
    'User-Agent': 'uptime-monitor/1.0',
    Accept: '*/*',
  },
  validateStatus: (status) => status < 500,
  maxRedirects: 5,
  maxContentLength: MAX_RESPONSE_BYTES,
  // Never route through an environment proxy: the proxy would resolve the target
  // itself and bypass the DNS-rebinding guard.
  proxy: false,
});

axiosRetry(client, {
  retries: config.scan.maxRetries,
  retryDelay: axiosRetry.exponentialDelay,
  retryCondition: (error) => {
        if (isDisallowedError(error)) return false;
        // The site answered; re-downloading an oversized body would only repeat the same result.
        if (oversizeStatusCode(error) !== null) return false;
        if (axiosRetry.isNetworkOrIdempotentRequestError(error)) return true;
        if (error.response && error.response.status >= 500) return true;
    return false;
  },
  shouldResetTimeout: true,
});

const checkUrl = async (url, options = {}) => {
  const {
    timeoutMs = config.scan.timeoutMs || DEFAULT_SCAN_TIMEOUT_MS,
    maxRetries = config.scan.maxRetries,
    expectedStatusCode,
  } = options;
  const allowLocal = allowLocalTargets();

  // Node skips custom DNS lookup for IP-literal hosts, so check the URL itself first.
  // This also covers targets saved before the SSRF guard existed.
  if (!checkUrlSafety(url, { allowLocal }).valid) {
    logger.warn(`Blocked check of disallowed target URL: ${url}`);
    return {
      status: 'down',
      statusCode: null,
      responseTimeMs: 0,
      error: DISALLOWED_TARGET_ERROR,
    };
  }

  const startTime = process.hrtime.bigint();

  try {
    const response = await client.get(url, {
      timeout: timeoutMs || DEFAULT_SCAN_TIMEOUT_MS,
      'axios-retry': { retries: maxRetries },
      ...(allowLocal ? localGuards : strictGuards),
    });

    const endTime = process.hrtime.bigint();
    const responseTimeMs = Number(endTime - startTime) / 1_000_000;
    const statusCode = response.status;

        const is2xx = statusCode >= 200 && statusCode < 300;
        const isSuccess =
      expectedStatusCode !== undefined && expectedStatusCode !== null
        ? statusCode === expectedStatusCode || is2xx
        : is2xx;

    return {
      status: isSuccess ? 'up' : 'down',
      statusCode,
      responseTimeMs: Math.round(responseTimeMs),
      error: isSuccess ? null : `Unexpected status code: ${statusCode}`,
    };
  } catch (error) {
    const endTime = process.hrtime.bigint();
    const responseTimeMs = Number(endTime - startTime) / 1_000_000;

    // Oversized body: judge the site by its status code, exactly like a normal response.
    const oversizeStatus = oversizeStatusCode(error);
    if (oversizeStatus !== null) {
      const isOversizeSuccess =
        (oversizeStatus >= 200 && oversizeStatus < 300)
        || (expectedStatusCode !== undefined && expectedStatusCode !== null && oversizeStatus === expectedStatusCode);
      return {
        status: isOversizeSuccess ? 'up' : 'down',
        statusCode: oversizeStatus,
        responseTimeMs: Math.round(responseTimeMs),
        error: isOversizeSuccess ? null : `Unexpected status code: ${oversizeStatus}`,
      };
    }

    const statusCode = error.response ? error.response.status : null;

    let message;
    if (isDisallowedError(error)) {
      message = DISALLOWED_TARGET_ERROR;
    } else if (statusCode !== null) {
      message = `Unexpected status code: ${statusCode}`;
    } else if (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT') {
      message = 'Request timed out';
    } else {
      message = error.message || 'Request failed';
    }

    return {
      status: 'down',
      statusCode,
      responseTimeMs: Math.round(responseTimeMs),
      error: message,
    };
  }
};

const checkTargets = async (targets, options = {}) => {
  const {
    timeoutMs = config.scan.timeoutMs || DEFAULT_SCAN_TIMEOUT_MS,
    maxRetries = config.scan.maxRetries,
    concurrency = config.scan.concurrency,
  } = options;

  if (!Array.isArray(targets) || targets.length === 0) return [];

  const results = new Array(targets.length);
  let cursor = 0;

  const worker = async () => {
    for (;;) {
      const index = cursor++;
      if (index >= targets.length) return;
      const target = targets[index];
      try {
        const check = await checkUrl(target.url, {
          timeoutMs,
          maxRetries,
          expectedStatusCode: target.expectedStatusCode,
        });
                        results[index] = { ...target, ...check };
      } catch (error) {
                        logger.error(
          `Unexpected error while checking ${target.url}: ${error.message}`
        );
        results[index] = {
          ...target,
          status: 'down',
          statusCode: null,
          responseTimeMs: null,
          error: error.message || 'Request failed',
        };
      }
    }
  };

  const workerCount = Math.max(1, Math.min(concurrency, targets.length));
  await Promise.all(
    Array.from({ length: workerCount }, () => worker())
  );

  return results;
};

module.exports = { checkUrl, checkTargets };
