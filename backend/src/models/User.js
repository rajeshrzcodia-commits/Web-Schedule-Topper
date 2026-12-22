const mongoose = require('mongoose');
const crypto = require('crypto');

const USERNAME_REGEX = /^[a-z0-9_]{3,30}$/;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PASSWORD_MIN_LENGTH = 8;

const hashPassword = (password) => {
  const salt = crypto.randomBytes(16).toString('hex');
  const derivedKey = crypto.scryptSync(password, salt, 64);
  return `${salt}:${derivedKey.toString('hex')}`;
};

const verifyPassword = (password, storedHash) => {
  const [salt, key] = storedHash.split(':');
  if (!salt || !key) return false;
  const derivedKey = crypto.scryptSync(password, salt, 64);
  const derivedBuf = Buffer.from(derivedKey.toString('hex'));
  const storedBuf = Buffer.from(key);
  if (derivedBuf.length !== storedBuf.length) return false;
  return crypto.timingSafeEqual(derivedBuf, storedBuf);
};

const validatePassword = (password) => {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN_LENGTH) {
    return { valid: false, message: `Password must be at least ${PASSWORD_MIN_LENGTH} characters long` };
  }
  if (!/[A-Z]/.test(password)) {
    return { valid: false, message: 'Password must contain at least one uppercase letter (A-Z)' };
  }
  if (!/[0-9]/.test(password)) {
    return { valid: false, message: 'Password must contain at least one number' };
  }
  return { valid: true };
};

const validateUsername = (username) => {
  if (!username || typeof username !== 'string' || !username.trim()) return { valid: true, username: '' };
  const trimmed = username.trim().toLowerCase();
  if (!USERNAME_REGEX.test(trimmed)) {
    return { valid: false, message: 'Username must be 3–30 characters and contain only lowercase letters, numbers, and underscores' };
  }
  return { valid: true, username: trimmed };
};

const userSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
    },
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      validate: {
        validator: (v) => EMAIL_REGEX.test(v),
        message: 'Invalid email address',
      },
    },
    username: {
      type: String,
      unique: true,
      sparse: true,
      lowercase: true,
      trim: true,
      validate: {
        validator: (v) => !v || USERNAME_REGEX.test(v),
        message: 'Username must be 3–30 characters and contain only lowercase letters, numbers, and underscores',
      },
    },
    passwordHash: {
      type: String,
      default: '',
    },
    authProvider: {
      type: String,
      enum: ['local', 'google'],
      default: 'local',
    },
    googleId: {
      type: String,
      default: '',
    },
    tokenVersion: {
      type: Number,
      default: 0,
      min: 0,
    },
    // True once ownership of `email` is proven: Google sign-in with a verified
    // Google email, or completing a password reset sent to that address.
    emailVerified: {
      type: Boolean,
      default: false,
    },
    // Password reset: only the SHA-256 hash of the emailed token is stored.
    passwordResetTokenHash: {
      type: String,
      default: '',
      select: false,
    },
    passwordResetExpiresAt: {
      type: Date,
      default: null,
      select: false,
    },
    // Billing plan. Existing users without these fields are treated as Free / 3 sites.
    // The effective plan (expiry-aware) is resolved by config/plans.getEffectivePlan.
    plan: {
      type: String,
      enum: ['free', 'starter', 'pro', 'scale'],
      default: 'free',
    },
    siteLimit: {
      type: Number,
      default: 3,
      min: 0,
    },
    planActivatedAt: {
      type: Date,
      default: null,
    },
    planExpiresAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: { createdAt: 'createdAt', updatedAt: 'updatedAt' },
  },
);

// Prevent passwordHash from leaking in JSON/Object responses by default.
const stripSecrets = (doc, ret) => {
  delete ret.passwordHash;
  delete ret.passwordResetTokenHash;
  delete ret.passwordResetExpiresAt;
  return ret;
};
userSchema.set('toJSON', { virtuals: true, versionKey: false, transform: stripSecrets });
userSchema.set('toObject', { virtuals: true, versionKey: false, transform: stripSecrets });

userSchema.statics.hashPassword = hashPassword;
userSchema.statics.verifyPassword = verifyPassword;
userSchema.statics.validatePassword = validatePassword;
userSchema.statics.validateUsername = validateUsername;

userSchema.pre('save', async function (next) {
  // Normalize email.
  if (this.email) this.email = String(this.email).trim().toLowerCase();

  // Normalize username if provided.
  if (this.username) {
    this.username = String(this.username).trim().toLowerCase();
    if (!USERNAME_REGEX.test(this.username)) {
      return next(new Error('Username must be 3–30 characters and contain only lowercase letters, numbers, and underscores'));
    }
  }

  // Hash password only if provided/modified for local auth.
  if (this.isModified('password') && this.password) {
    const pwResult = validatePassword(this.password);
    if (!pwResult.valid) {
      return next(new Error(pwResult.message));
    }
    this.passwordHash = hashPassword(this.password);
    this.password = undefined;
  }

  next();
});

const User = mongoose.model('User', userSchema);

module.exports = User;
module.exports.hashPassword = hashPassword;
module.exports.verifyPassword = verifyPassword;
module.exports.validatePassword = validatePassword;
module.exports.validateUsername = validateUsername;
