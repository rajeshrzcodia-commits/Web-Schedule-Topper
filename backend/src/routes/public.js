const express = require('express');
const axios = require('axios');
const {
  DISALLOWED_MSG,
  isBlockedHostname,
  isDisallowedError,
  safeLookup,
  guardRedirect,
} = require('../utils/urlSecurity');
const { publicScanLimiter } = require('../middleware/rateLimit');

const router = express.Router();

const SCAN_TIMEOUT_MS = 8000;
const MAX_REDIRECTS = 5;
// Only the status matters; cap the body so a huge response cannot exhaust memory.
const MAX_RESPONSE_BYTES = 1_000_000;

// Over the cap, axios rejects without `response`, but the request still holds the status code.
const oversizeStatusCode = (err) => {
  if (!err || err.code !== 'ERR_BAD_RESPONSE' || !/maxContentLength/.test(err.message || '')) return null;
  const status = err.request && err.request.res && err.request.res.statusCode;
  return Number.isInteger(status) ? status : null;
};

// SSRF guards (blocked ranges, DNS-rebinding lookup, redirect hook) live in utils/urlSecurity.
const validateUrl = (urlString) => {
  if (typeof urlString !== 'string' || urlString.trim().length === 0) return { valid: false, error: DISALLOWED_MSG };
  let url;
  try { url = new URL(urlString.trim()); } catch { return { valid: false, error: DISALLOWED_MSG }; }
  if (!['http:', 'https:'].includes(url.protocol)) return { valid: false, error: DISALLOWED_MSG };
  if (isBlockedHostname(url.hostname)) return { valid: false, error: DISALLOWED_MSG };
  return { valid: true, url };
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

router.post('/scan-url', publicScanLimiter, async (req, res) => {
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
      maxContentLength: MAX_RESPONSE_BYTES,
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
    // Oversized body: the server answered, so report it by status code like a normal response.
    const oversizeStatus = oversizeStatusCode(err);
    if (oversizeStatus !== null) {
      let finalIsHttps = validation.url.protocol === 'https:';
      try { finalIsHttps = new URL(err.request.res.responseUrl || validatedUrl).protocol === 'https:'; } catch { /* keep the original scheme */ }
      const status = oversizeStatus >= 200 && oversizeStatus < 400 ? 'UP' : 'DOWN';
      return res.json({ success: true, url: validatedUrl, status, statusCode: oversizeStatus, responseTimeMs: elapsed, sslValid: finalIsHttps ? true : null, checkedAt: new Date().toISOString() });
    }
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
