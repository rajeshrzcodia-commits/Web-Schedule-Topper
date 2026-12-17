const express = require('express');
const net = require('net');
const dns = require('dns').promises;
const axios = require('axios');

const router = express.Router();

const ipRateLimiter = new Map();
const RATE_LIMIT_MAX = 15;
const RATE_LIMIT_WINDOW = 60 * 1000;
const SCAN_TIMEOUT_MS = 8000;
const MAX_REDIRECTS = 5;
const DISALLOWED_MSG = 'Invalid or disallowed URL';
const DISALLOWED_CODE = 'ERR_DISALLOWED_TARGET';

setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of ipRateLimiter) {
    if (now - entry.timestamp > RATE_LIMIT_WINDOW) ipRateLimiter.delete(ip);
  }
}, RATE_LIMIT_WINDOW).unref();

// True for loopback, private, link-local, CGNAT, unspecified, multicast and reserved ranges.
const isBlockedIp = (ip) => {
  const family = net.isIP(ip);
  if (family === 4) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    );
  }
  if (family === 6) {
    const lower = ip.toLowerCase();
    const mappedDotted = lower.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (mappedDotted) return isBlockedIp(mappedDotted[1]);
    const mappedHex = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      return isBlockedIp(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    return lower === '::' || lower === '::1' || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower) || /^ff/.test(lower);
  }
  return false;
};

const isBlockedHostname = (hostname) => {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  return isBlockedIp(h);
};

const validateUrl = (urlString) => {
  if (typeof urlString !== 'string' || urlString.trim().length === 0) return { valid: false, error: DISALLOWED_MSG };
  let url;
  try { url = new URL(urlString.trim()); } catch { return { valid: false, error: DISALLOWED_MSG }; }
  if (!['http:', 'https:'].includes(url.protocol)) return { valid: false, error: DISALLOWED_MSG };
  if (isBlockedHostname(url.hostname)) return { valid: false, error: DISALLOWED_MSG };
  return { valid: true, url };
};

const disallowedError = () => {
  const err = new Error(DISALLOWED_MSG);
  err.code = DISALLOWED_CODE;
  return err;
};

// DNS lookup used for every connection (including each redirect hop):
// rejects hostnames that resolve to a private/internal address (DNS-rebinding / SSRF guard).
const safeLookup = async (hostname, options) => {
  const addresses = await dns.lookup(hostname, { ...options, all: true });
  if (addresses.length === 0 || addresses.some((entry) => isBlockedIp(entry.address))) {
    throw disallowedError();
  }
  return addresses;
};

// Runs before each redirect is followed: blocks non-HTTP(S) schemes and private literal IPs / localhost.
const guardRedirect = (options) => {
  if (!['http:', 'https:'].includes(options.protocol) || isBlockedHostname(options.hostname)) {
    throw disallowedError();
  }
};

const CERT_ERROR_CODES = new Set([
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'CERT_REVOKED',
  'CERT_UNTRUSTED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

const isCertError = (err) => CERT_ERROR_CODES.has(err.code) || /certificate|CERT_/i.test(err.message || '');

// The guard error may be wrapped (axios -> follow-redirects -> guard), so walk the cause chain.
const isDisallowedError = (err) => {
  for (let current = err, depth = 0; current && depth < 5; current = current.cause, depth += 1) {
    if (current.code === DISALLOWED_CODE) return true;
  }
  return false;
};

const describeError = (err) => {
  if (isCertError(err)) return `SSL certificate error (${err.code || 'invalid certificate'})`;
  if (err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT' || /timeout/i.test(err.message || '')) return 'Request timed out';
  if (err.code === 'ENOTFOUND' || err.code === 'EAI_AGAIN') return 'Domain could not be resolved';
  if (err.code === 'ECONNREFUSED') return 'Connection refused';
  if (err.code === 'ECONNRESET') return 'Connection reset by server';
  if (err.code === 'EHOSTUNREACH' || err.code === 'ENETUNREACH') return 'Host unreachable';
  if (err.code === 'ERR_FR_TOO_MANY_REDIRECTS') return `Too many redirects (more than ${MAX_REDIRECTS})`;
  return err.message || 'Request failed';
};

router.post('/scan-url', async (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || '';
  const now = Date.now();
  const entry = ipRateLimiter.get(ip);
  if (entry && now - entry.timestamp < RATE_LIMIT_WINDOW) {
    entry.count += 1;
    if (entry.count > RATE_LIMIT_MAX) return res.status(429).json({ error: 'Too many scan requests. Please try again in a minute.' });
  } else { ipRateLimiter.set(ip, { count: 1, timestamp: now }); }

  const { url: urlString } = req.body || {};
  const validation = validateUrl(urlString || '');
  if (!validation.valid) return res.status(400).json({ error: validation.error || DISALLOWED_MSG });

  const validatedUrl = validation.url.toString();
  const startTime = Date.now();

  try {
    const response = await axios({
      method: 'get',
      url: validatedUrl,
      timeout: SCAN_TIMEOUT_MS,
      maxRedirects: MAX_REDIRECTS,
      beforeRedirect: guardRedirect,
      lookup: safeLookup,
      proxy: false,
      validateStatus: () => true,
      headers: { 'User-Agent': 'Web-Schedule-Topper-Public-Scanner/1.0', 'Accept': '*/*' },
    });
    const elapsed = Date.now() - startTime;
    const code = response.status;
    // Evaluate SSL on the final URL after redirects (e.g. http -> https upgrades).
    const finalUrl = response.request?.res?.responseUrl || validatedUrl;
    const finalIsHttps = new URL(finalUrl).protocol === 'https:';
    // A completed HTTPS response means the TLS handshake passed certificate verification.
    const sslValid = finalIsHttps ? true : null;
    const status = code >= 200 && code < 400 ? 'UP' : 'DOWN';
    return res.json({ success: true, url: validatedUrl, status, statusCode: code, responseTimeMs: elapsed, sslValid, checkedAt: new Date().toISOString() });
  } catch (err) {
    if (isDisallowedError(err)) return res.status(400).json({ error: DISALLOWED_MSG });
    const elapsed = Date.now() - startTime;
    // SSL is only "invalid" when the failure is a certificate error; otherwise it could not be determined.
    const sslValid = isCertError(err) ? false : null;
    return res.json({
      success: false,
      url: validatedUrl,
      status: 'DOWN',
      statusCode: err.response?.status || 0,
      responseTimeMs: elapsed,
      sslValid,
      error: describeError(err),
      checkedAt: new Date().toISOString(),
    });
  }
});

module.exports = router;
