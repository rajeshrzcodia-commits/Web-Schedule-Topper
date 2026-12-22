const crypto = require('crypto');
const express = require('express');
const router = express.Router();
const User = require('../models/User');
const {
  requireAuth,
  generateToken,
} = require('../middleware/authMiddleware');
const { config } = require('../config/env');
const {
  loginLimiter,
  registerLimiter,
  googleAuthLimiter,
  forgotPasswordLimiter,
  resetPasswordLimiter,
  profileUpdateLimiter,
} = require('../middleware/rateLimit');
const { sendPasswordResetEmail } = require('../services/emailService');
const { createLogger } = require('../config/logger');

const logger = createLogger('auth');

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const RESET_TOKEN_TTL_MINUTES = 30;
const FORGOT_PASSWORD_MESSAGE = 'If an account exists for that email, a password reset link has been sent.';

// Never expose raw internal error text in production 500 responses.
const internalErrorMessage = (error, fallback) => (
  config.nodeEnv === 'production' ? fallback : (error.message || fallback)
);

const hashResetToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

// Reset links point at the configured frontend, never at a request-supplied host.
const getFrontendBaseUrl = () => {
  const configured = process.env.FRONTEND_URL
    || String(process.env.CORS_ORIGIN || '').split(',').map((s) => s.trim()).find(Boolean)
    || 'http://localhost:5001';
  return configured.trim().replace(/\/+$/, '');
};

const serializeUser = (user) => ({
  id: user._id.toString(),
  name: user.name,
  email: user.email,
  username: user.username || null,
  authProvider: user.authProvider,
  hasPassword: Boolean(user.passwordHash),
});

const validateRegisterBody = (body) => {
  const { name, email, password, username } = body;

  if (!name || typeof name !== 'string' || !name.trim()) {
    return { valid: false, message: 'Full name is required' };
  }
  if (!email || typeof email !== 'string' || !email.trim()) {
    return { valid: false, message: 'Email is required' };
  }
  if (!EMAIL_REGEX.test(email.trim())) {
    return { valid: false, message: 'Invalid email address' };
  }
  if (!password || typeof password !== 'string') {
    return { valid: false, message: 'Password is required' };
  }
  const pwResult = User.validatePassword(password);
  if (!pwResult.valid) {
    return { valid: false, message: pwResult.message };
  }
  const unResult = User.validateUsername(username);
  if (!unResult.valid) {
    return { valid: false, message: unResult.message };
  }

  return { valid: true, name: name.trim(), email: email.trim().toLowerCase(), password, username: unResult.username };
};

const validateLoginBody = (body) => {
  const { password } = body;
  const identifier = [body.identifier, body.email, body.username]
    .find((value) => typeof value === 'string' && value.trim());

  if (!identifier) {
    return { valid: false, message: 'Identifier is required' };
  }
  if (typeof password !== 'string' || !password.trim()) {
    return { valid: false, message: 'Password is required' };
  }

  return { valid: true, identifier: identifier.trim(), password };
};

// POST /api/auth/register
router.post('/register', registerLimiter, async (req, res) => {
  try {
    const validation = validateRegisterBody(req.body);
    if (!validation.valid) {
      return res.status(400).json({ error: validation.message });
    }

    const { name, email, password, username } = validation;

    const existingByEmail = await User.findOne({ email }).lean();
    if (existingByEmail) {
      return res.status(409).json({ error: 'Email already registered' });
    }

    if (username) {
      const existingByUsername = await User.findOne({ username }).lean();
      if (existingByUsername) {
        return res.status(409).json({ error: 'Username already taken' });
      }
    }

    const passwordHash = User.hashPassword(password);

    const user = new User({
      name,
      email,
      username: username || undefined,
      passwordHash,
      authProvider: 'local',
    });

    await user.save();

    const token = generateToken(user._id.toString(), user.tokenVersion || 0);

    return res.status(201).json({
      token,
      user: serializeUser(user),
    });
  } catch (error) {
    logger.error(`Register error: ${error.message}`);
    if (error.code === 11000) {
      const field = error.keyValue && error.keyValue.email ? 'email' : 'username';
      return res.status(409).json({ error: `${field.charAt(0).toUpperCase() + field.slice(1)} already registered` });
    }
    return res.status(500).json({ error: internalErrorMessage(error, 'Registration failed') });
  }
});

// POST /api/auth/login
router.post('/login', loginLimiter, async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const validation = validateLoginBody(body);
    if (!validation.valid) {
      return res.status(400).json({ error: validation.message });
    }

    const { identifier, password } = validation;
    const trimmed = identifier.trim();

    const normalized = trimmed.toLowerCase();
    let user = await User.findOne({ email: normalized }).lean();
    if (!user) user = await User.findOne({ username: normalized }).lean();

    if (!user) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    if (user.authProvider === 'google' && !user.passwordHash) {
      return res.status(401).json({
        error: 'This account uses Google sign-in and does not have a password. Continue with Google.',
        googleSignIn: true,
      });
    }

    if (!user.passwordHash) {
      return res.status(401).json({
        error: 'This account does not have a local password. Continue with Google sign-in.',
        googleSignIn: true,
      });
    }

    if (!User.verifyPassword(password, user.passwordHash)) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const token = generateToken(user._id.toString(), user.tokenVersion || 0);

    return res.status(200).json({
      token,
      user: serializeUser(user),
    });
  } catch (error) {
    logger.error(`Login error: ${error.message}`);
    return res.status(500).json({ error: internalErrorMessage(error, 'Login failed') });
  }
});

// POST /api/auth/google
router.post('/google', googleAuthLimiter, async (req, res) => {
  try {
    const { credential } = req.body;

    if (!credential || typeof credential !== 'string') {
      return res.status(400).json({ error: 'Google credential is required' });
    }

    if (!config.googleClientId) {
      return res.status(503).json({ error: 'Google Sign-In is not configured on the server.' });
    }

    let tokenInfo;
    try {
      const response = await fetch(
        `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`
      );
      if (!response.ok) {
        throw new Error(`Google tokeninfo returned ${response.status}`);
      }
      tokenInfo = await response.json();
    } catch (error) {
      logger.error(`Google token verification failed: ${error.message}`);
      return res.status(400).json({ error: 'Google ID token verification failed' });
    }

    if (config.googleClientId && tokenInfo.aud !== config.googleClientId) {
      return res.status(400).json({ error: 'Google token audience mismatch' });
    }

    if (tokenInfo.email_verified !== true && tokenInfo.email_verified !== 'true') {
      return res.status(403).json({ error: 'Your Google account email is not verified. Verify it with Google, then try again.', code: 'GOOGLE_EMAIL_UNVERIFIED' });
    }

    if (typeof tokenInfo.sub !== 'string' || !tokenInfo.sub.trim()) {
      return res.status(400).json({ error: 'Google token is missing a valid subject' });
    }

    const googleId = tokenInfo.sub.trim();
    const email = (tokenInfo.email || '').toLowerCase().trim();
    const name = tokenInfo.name || email.split('@')[0] || 'Google User';

    if (!email) {
      return res.status(400).json({ error: 'Google account has no email' });
    }

    let user = await User.findOne({ googleId }).lean();

    if (!user) {
      const existing = await User.findOne({ email }).lean();
      if (existing) {
        if (existing.googleId && existing.googleId !== googleId) {
          return res.status(409).json({
            error: 'This email is already linked to a different Google account.',
            code: 'GOOGLE_ACCOUNT_MISMATCH',
          });
        }
        // Never merge into an account whose email ownership was not proven: whoever created it
        // (e.g. an unverified password signup) would otherwise keep access to this Google user.
        if (!existing.emailVerified) {
          logger.warn(`Refused Google link to unverified account ${existing._id}`);
          return res.status(409).json({
            error: 'An account with this email already exists but its email address has not been verified. '
              + 'Sign in with your password, or use "Forgot Password?" to verify this email and set a new password. '
              + 'You can sign in with Google after that.',
            code: 'ACCOUNT_EMAIL_UNVERIFIED',
          });
        }
        user = await User.findByIdAndUpdate(
          existing._id,
          { googleId, authProvider: 'google', emailVerified: true },
          { new: true, lean: true }
        );
      } else {
        const created = new User({
          name,
          email,
          authProvider: 'google',
          googleId,
          passwordHash: '',
          emailVerified: true,
        });
        await created.save();
        user = created.toObject();
      }
    } else if (!user.emailVerified && user.email === email) {
      await User.updateOne({ _id: user._id }, { emailVerified: true });
    }

    const token = generateToken(user._id.toString(), user.tokenVersion || 0);

    return res.status(200).json({
      token,
      user: serializeUser(user),
    });
  } catch (error) {
    logger.error(`Google auth error: ${error.message}`);
    return res.status(500).json({ error: internalErrorMessage(error, 'Google authentication failed') });
  }
});

// POST /api/auth/forgot-password
// Always answers with the same generic message so it cannot be used to discover accounts.
router.post('/forgot-password', forgotPasswordLimiter, async (req, res) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  if (!email || !EMAIL_REGEX.test(email)) {
    return res.status(400).json({ error: 'Enter a valid email address.' });
  }

  try {
    const user = await User.findOne({ email }).select('_id email passwordHash').lean();
    if (user && user.passwordHash) {
      const token = crypto.randomBytes(32).toString('hex');
      await User.updateOne(
        { _id: user._id },
        {
          passwordResetTokenHash: hashResetToken(token),
          passwordResetExpiresAt: new Date(Date.now() + RESET_TOKEN_TTL_MINUTES * 60 * 1000),
        }
      );
      const resetUrl = `${getFrontendBaseUrl()}/reset-password?token=${token}`;
      // Fire-and-forget so the response does not wait on (or reveal) SMTP timing.
      sendPasswordResetEmail({ ...config.smtp, to: user.email }, user.email, resetUrl, RESET_TOKEN_TTL_MINUTES)
        .catch((mailError) => {
          logger.error(`Password reset email failed for user ${user._id}: ${mailError.message}`);
        });
    }
  } catch (error) {
    logger.error(`Forgot password error: ${error.message}`);
  }

  return res.status(200).json({ message: FORGOT_PASSWORD_MESSAGE });
});

// POST /api/auth/reset-password
router.post('/reset-password', resetPasswordLimiter, async (req, res) => {
  try {
    const { token, password } = req.body || {};
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token.trim())) {
      return res.status(400).json({ error: 'This reset link is invalid or has expired. Request a new one.', code: 'RESET_TOKEN_INVALID' });
    }
    const pwResult = User.validatePassword(password);
    if (!pwResult.valid) {
      return res.status(400).json({ error: pwResult.message });
    }

    // Atomic match-and-clear makes the token single-use even under concurrent requests.
    // Bumping tokenVersion invalidates every existing session token.
    const updated = await User.findOneAndUpdate(
      { passwordResetTokenHash: hashResetToken(token.trim()), passwordResetExpiresAt: { $gt: new Date() } },
      {
        $set: { passwordHash: User.hashPassword(password), emailVerified: true },
        $unset: { passwordResetTokenHash: '', passwordResetExpiresAt: '' },
        $inc: { tokenVersion: 1 },
      },
      { new: true, lean: true }
    );
    if (!updated) {
      return res.status(400).json({ error: 'This reset link is invalid or has expired. Request a new one.', code: 'RESET_TOKEN_INVALID' });
    }

    logger.info(`Password reset completed for user ${updated._id}`);
    return res.status(200).json({ message: 'Your password has been reset. You can now sign in with your new password.' });
  } catch (error) {
    logger.error(`Reset password error: ${error.message}`);
    return res.status(500).json({ error: 'Password reset failed. Please try again.' });
  }
});

// GET /api/auth/me (protected)
router.get('/me', requireAuth, (req, res) => {
  return res.status(200).json({ user: req.user });
});

// PUT /api/auth/profile (protected)
router.put('/profile', requireAuth, profileUpdateLimiter, async (req, res) => {
  try {
    const { name, currentPassword, newPassword } = req.body;
    const updates = {};

    if (name !== undefined) {
      if (typeof name !== 'string' || !name.trim()) {
        return res.status(400).json({ error: 'Name must be a non-empty string' });
      }
      updates.name = name.trim();
    }

    if (newPassword !== undefined && newPassword !== null) {
      if (!currentPassword || typeof currentPassword !== 'string') {
        return res.status(400).json({ error: 'Current password is required to change password' });
      }
      const passwordCheck = User.validatePassword(newPassword);
      if (!passwordCheck.valid) {
        return res.status(400).json({ error: passwordCheck.message });
      }

      const user = await User.findById(req.user.id).lean();
      if (!user || !user.passwordHash) {
        return res.status(400).json({ error: 'No local password set for this account' });
      }
      const valid = User.verifyPassword(currentPassword, user.passwordHash);
      if (!valid) {
        // 400, not 401: a wrong current password is a form error, not an expired session.
        return res.status(400).json({ error: 'Current password is incorrect', code: 'CURRENT_PASSWORD_INCORRECT' });
      }
      updates.passwordHash = User.hashPassword(newPassword);
    }

    const passwordChanged = Boolean(updates.passwordHash);
    // Bumping tokenVersion on a password change invalidates every other session token.
    const updateOps = passwordChanged ? { $set: updates, $inc: { tokenVersion: 1 } } : updates;
    const updated = await User.findByIdAndUpdate(req.user.id, updateOps, {
      new: true,
      lean: true,
    });

    if (!updated) {
      return res.status(404).json({ error: 'User not found' });
    }

    return res.status(200).json({
      ...(passwordChanged ? { token: generateToken(updated._id.toString(), updated.tokenVersion || 0) } : {}),
      user: {
        id: updated._id.toString(),
        name: updated.name,
        email: updated.email,
        authProvider: updated.authProvider,
        hasPassword: Boolean(updated.passwordHash),
      },
    });
  } catch (error) {
    logger.error(`Profile update error: ${error.message}`);
    return res.status(500).json({ error: internalErrorMessage(error, 'Profile update failed') });
  }
});

// POST /api/auth/logout
router.post('/logout', requireAuth, async (req, res) => {
  try {
    await User.findByIdAndUpdate(req.user.id, { $inc: { tokenVersion: 1 } });
    return res.status(200).json({ ok: true });
  } catch (error) {
    logger.error(`Logout error: ${error.message}`);
    return res.status(500).json({ error: 'Logout failed' });
  }
});

module.exports = router;

