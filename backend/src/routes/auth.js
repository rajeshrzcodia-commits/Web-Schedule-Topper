const express = require('express');
const router = express.Router();
const User = require('../models/User');
const {
  requireAuth,
  generateToken,
} = require('../middleware/authMiddleware');
const { config } = require('../config/env');
const { createLogger } = require('../config/logger');

const logger = createLogger('auth');

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PASSWORD_MIN_LENGTH = 8;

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
router.post('/register', async (req, res) => {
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
    return res.status(500).json({ error: error.message || 'Registration failed' });
  }
});

// POST /api/auth/login
router.post('/login', async (req, res) => {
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
      const escapedName = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const matchingNames = await User.find({ name: new RegExp(`^${escapedName}$`, 'i') }).limit(2).lean();
      if (matchingNames.length === 1) [user] = matchingNames;
    }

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
    return res.status(500).json({ error: error.message || 'Login failed' });
  }
});

// POST /api/auth/google
router.post('/google', async (req, res) => {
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
      return res.status(400).json({ error: 'Google account email must be verified' });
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
      user = await User.findOne({ email }).lean();
    }

    if (!user) {
      user = new User({
        name,
        email,
        authProvider: 'google',
        googleId,
        passwordHash: '',
      });
      await user.save();
      user = user.toObject ? user.toObject() : user;
    } else if (user.authProvider === 'local' && !user.googleId) {
      user.googleId = googleId;
      user.authProvider = 'google';
      await User.findByIdAndUpdate(user._id, {
        googleId,
        authProvider: 'google',
      });
      user = await User.findById(user._id).lean();
    }

    const token = generateToken(user._id.toString(), user.tokenVersion || 0);

    return res.status(200).json({
      token,
      user: serializeUser(user),
    });
  } catch (error) {
    logger.error(`Google auth error: ${error.message}`);
    return res.status(500).json({ error: error.message || 'Google authentication failed' });
  }
});

// GET /api/auth/me (protected)
router.get('/me', requireAuth, (req, res) => {
  return res.status(200).json({ user: req.user });
});

// PUT /api/auth/profile (protected)
router.put('/profile', requireAuth, async (req, res) => {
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
      if (typeof newPassword !== 'string' || newPassword.length < PASSWORD_MIN_LENGTH) {
        return res.status(400).json({ error: `New password must be at least ${PASSWORD_MIN_LENGTH} characters` });
      }

      const user = await User.findById(req.user.id).lean();
      if (!user || !user.passwordHash) {
        return res.status(400).json({ error: 'No local password set for this account' });
      }
      const valid = User.verifyPassword(currentPassword, user.passwordHash);
      if (!valid) {
        return res.status(401).json({ error: 'Current password is incorrect' });
      }
      updates.passwordHash = User.hashPassword(newPassword);
    }

    const updated = await User.findByIdAndUpdate(req.user.id, updates, {
      new: true,
      lean: true,
    });

    if (!updated) {
      return res.status(404).json({ error: 'User not found' });
    }

    return res.status(200).json({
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
    return res.status(500).json({ error: error.message || 'Profile update failed' });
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

