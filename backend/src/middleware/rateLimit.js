const { rateLimit } = require('express-rate-limit');

/**
 * Rate limiters. Client IPs come from `req.ip`, which honours the
 * `trust proxy` setting in app.js (needed behind Vercel / reverse proxies).
 *
 * The default store is in-memory, so on serverless each instance counts
 * separately; use a shared store (e.g. Redis) if strict global limits are needed.
 */

const createLimiter = ({ windowMs, limit, message, keyGenerator }) => rateLimit({
  windowMs,
  limit,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  ...(keyGenerator ? { keyGenerator } : {}),
  handler: (req, res) => res.status(429).json({ error: message }),
});

// Authenticated routes: count per user, falling back to IP. Must run after requireAuth.
const userOrIpKey = (req) => (req.user && req.user.id ? `user:${req.user.id}` : `ip:${req.ip}`);

const FIFTEEN_MINUTES = 15 * 60 * 1000;
const ONE_HOUR = 60 * 60 * 1000;
const ONE_MINUTE = 60 * 1000;

const loginLimiter = createLimiter({
  windowMs: FIFTEEN_MINUTES,
  limit: 10,
  message: 'Too many login attempts. Please try again in 15 minutes.',
});

const registerLimiter = createLimiter({
  windowMs: FIFTEEN_MINUTES,
  limit: 10,
  message: 'Too many registration attempts. Please try again in 15 minutes.',
});

const otpLimiter = createLimiter({
  windowMs: FIFTEEN_MINUTES,
  limit: 10,
  message: 'Too many verification code requests. Please try again in 15 minutes.',
});

const alertTestLimiter = createLimiter({
  windowMs: ONE_HOUR,
  limit: 5,
  keyGenerator: userOrIpKey,
  message: 'Too many test notifications. Please try again in an hour.',
});

const billingOrderLimiter = createLimiter({
  windowMs: ONE_MINUTE,
  limit: 5,
  keyGenerator: userOrIpKey,
  message: 'Too many payment requests. Please wait a minute and try again.',
});

// Site creation sends a confirmation email, so cap create/delete churn per user.
const targetCreateLimiter = createLimiter({
  windowMs: FIFTEEN_MINUTES,
  limit: 20,
  keyGenerator: userOrIpKey,
  message: 'Too many sites added. Please try again in 15 minutes.',
});

// Profile updates can check the current password; cap guessing per user.
const profileUpdateLimiter = createLimiter({
  windowMs: FIFTEEN_MINUTES,
  limit: 10,
  keyGenerator: userOrIpKey,
  message: 'Too many profile update attempts. Please try again in 15 minutes.',
});

const googleAuthLimiter = createLimiter({
  windowMs: FIFTEEN_MINUTES,
  limit: 10,
  message: 'Too many Google sign-in attempts. Please try again in 15 minutes.',
});

const forgotPasswordLimiter = createLimiter({
  windowMs: FIFTEEN_MINUTES,
  limit: 10,
  message: 'Too many password reset requests. Please try again in 15 minutes.',
});

const resetPasswordLimiter = createLimiter({
  windowMs: FIFTEEN_MINUTES,
  limit: 10,
  message: 'Too many password reset attempts. Please try again in 15 minutes.',
});

const publicScanLimiter = createLimiter({
  windowMs: ONE_MINUTE,
  limit: 20,
  message: 'Too many scan requests. Please try again in a minute.',
});

module.exports = {
  createLimiter,
  loginLimiter,
  registerLimiter,
  googleAuthLimiter,
  forgotPasswordLimiter,
  resetPasswordLimiter,
  otpLimiter,
  alertTestLimiter,
  billingOrderLimiter,
  publicScanLimiter,
  targetCreateLimiter,
  profileUpdateLimiter,
};
