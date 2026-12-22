const crypto = require('crypto');
const { config } = require('../config/env');
const { createLogger } = require('../config/logger');

const logger = createLogger('auth');

const PUBLIC_PATHS = new Set(['/health', '/health/live', '/api/public']);

// Exempt all auth routes from the global API-key check so local login/register
// and Google Sign-In work without requiring x-api-key.
const AUTH_PATH_PREFIX = '/api/auth';

const safeCompare = (a, b) => {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
};

const apiKeyAuth = (req, res, next) => {
  // Allow CORS preflight (OPTIONS) requests to pass through unauthenticated.
  // Origin validation is handled by the cors middleware before this runs.
  if (req.method === 'OPTIONS') return next();

  // Health probes must succeed without credentials so external uptime monitors work.
  if (PUBLIC_PATHS.has(req.path)) return next();

  // Cron requests authenticate in the route with Authorization: Bearer <CRON_SECRET>.
  // Vercel Cron uses GET; external schedulers may use POST. POST /api/scan uses the same guard.
  if ((req.method === 'GET' || req.method === 'POST') && req.path === '/api/cron') return next();
  if (req.method === 'POST' && req.path === '/api/scan') return next();
  // Razorpay webhooks authenticate with x-razorpay-signature, checked in the route.
  if (req.method === 'POST' && req.path === '/api/billing/webhook') return next();

  // Exempt all /api/auth routes so login/register/Google work without an API key.
  if (req.path.startsWith(AUTH_PATH_PREFIX)) return next();

  if (!config.apiKey) return next();
  if (req.path.startsWith('/api/public')) return next();

  // Header only: query-string keys would leak into access logs and browser history.
  const provided = req.get('x-api-key');
  if (provided && safeCompare(provided, config.apiKey)) return next();

  logger.warn(`Rejected unauthorized request to ${req.method} ${req.originalUrl}`);
  return res.status(401).json({ error: 'Unauthorized' });
};

module.exports = { apiKeyAuth, safeCompare, PUBLIC_PATHS };
''
