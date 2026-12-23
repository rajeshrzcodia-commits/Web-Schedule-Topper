const User = require('../models/User');
const AlertConfig = require('../models/AlertConfig');

/**
 * Alert email verification rules (H4).
 *
 * A recipient is verified for a user when it is:
 *   - the user's own login email (the account's identity address), or
 *   - the alternate address saved on their AlertConfig after OTP verification, or
 *   - an address the caller explicitly trusts (`trustedEmails`): the Alert Email the owner
 *     entered on the site itself (target.alertEmail). AlertConfig.alterEmail never qualifies
 *     this way; it still needs OTP verification.
 */

const normalizeEmail = (value) => (typeof value === 'string' ? value.trim().toLowerCase() : '');

const isVerifiedAlertEmail = (email, { loginEmail, alertConfig, trustedEmails } = {}) => {
  const candidate = normalizeEmail(email);
  if (!candidate) return false;
  if (candidate === normalizeEmail(loginEmail)) return true;
  if (Array.isArray(trustedEmails) && trustedEmails.some((trusted) => normalizeEmail(trusted) === candidate)) return true;
  return Boolean(
    alertConfig
    && alertConfig.alterEmailVerified
    && normalizeEmail(alertConfig.alterEmail) === candidate
  );
};

/**
 * Split recipients into verified and unverified for a user.
 * Targets without an owner (legacy / CSV sheet, configured by the operator) are not restricted.
 */
const partitionRecipientsForUser = async (userId, recipients, { trustedEmails = [] } = {}) => {
  const list = Array.isArray(recipients) ? recipients : [];
  if (!userId || list.length === 0) return { allowed: list, blocked: [] };

  const [user, alertConfig] = await Promise.all([
    User.findById(userId).select('email').lean(),
    AlertConfig.findOne({ userId }).select('alterEmail alterEmailVerified').lean(),
  ]);
  const context = { loginEmail: user && user.email, alertConfig, trustedEmails };

  const allowed = [];
  const blocked = [];
  for (const recipient of list) {
    (isVerifiedAlertEmail(recipient, context) ? allowed : blocked).push(recipient);
  }
  return { allowed, blocked };
};

module.exports = {
  normalizeEmail,
  isVerifiedAlertEmail,
  partitionRecipientsForUser,
};
