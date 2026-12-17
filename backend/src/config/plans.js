/**
 * Centralized plan catalogue — the single source of truth for prices, site limits
 * and validity. The server never trusts a price, amount or limit sent by the client.
 *
 * Prices are defined in USD (what the pricing page shows). The currency actually
 * charged through Razorpay is controlled by RAZORPAY_CURRENCY:
 *   - INR (default): USD price is converted with RAZORPAY_USD_INR_RATE. Works on every
 *     Indian Razorpay account, including test mode.
 *   - USD: charged in cents. Requires "International Payments" to be enabled on the
 *     Razorpay account (Account & Settings), otherwise order creation fails.
 */
const { config } = require('./env');

const PLAN_VALIDITY_DAYS = 30;

const PLANS = Object.freeze({
  free: Object.freeze({
    id: 'free',
    name: 'Free',
    priceUsd: 0,
    siteLimit: 3,
    validityDays: null, // forever
    features: 'Basic uptime monitoring & alerts',
  }),
  starter: Object.freeze({
    id: 'starter',
    name: 'Starter',
    priceUsd: 10,
    siteLimit: 10,
    validityDays: PLAN_VALIDITY_DAYS,
    features: 'Scheduled monitoring & alerts',
  }),
  pro: Object.freeze({
    id: 'pro',
    name: 'Pro',
    priceUsd: 15,
    siteLimit: 20,
    validityDays: PLAN_VALIDITY_DAYS,
    features: 'Multi-channel alerts & response analytics',
  }),
  scale: Object.freeze({
    id: 'scale',
    name: 'Scale',
    priceUsd: 20,
    siteLimit: 30,
    validityDays: PLAN_VALIDITY_DAYS,
    features: 'Maximum site limit & priority monitoring',
  }),
});

const PLAN_IDS = Object.keys(PLANS);
const FREE_PLAN_ID = 'free';
const MIN_AMOUNT_SUBUNITS = 100; // Razorpay minimum: 1.00 in INR / USD

const getPlan = (planId) => {
  const key = typeof planId === 'string' ? planId.trim().toLowerCase() : '';
  return Object.prototype.hasOwnProperty.call(PLANS, key) ? PLANS[key] : null;
};

const isPaidPlan = (plan) => Boolean(plan) && plan.priceUsd > 0;

/**
 * Server-computed charge for a plan: { currency, amount (smallest unit), displayAmount }.
 * Amounts are integers in paise (INR) or cents (USD).
 */
const getChargeForPlan = (plan) => {
  const { currency, usdInrRate } = config.razorpay;
  const amount = currency === 'USD'
    ? Math.round(plan.priceUsd * 100)
    : Math.round(plan.priceUsd * usdInrRate * 100);
  if (!Number.isInteger(amount) || amount < MIN_AMOUNT_SUBUNITS) {
    throw new Error(`Computed amount ${amount} ${currency} for plan ${plan.id} is below the Razorpay minimum`);
  }
  return {
    currency,
    amount,
    displayAmount: `${currency === 'USD' ? '$' : '₹'}${(amount / 100).toFixed(2)}`,
    usdInrRate: currency === 'INR' ? usdInrRate : null,
  };
};

/**
 * Resolve a user's effective plan: a paid plan past its expiry falls back to Free.
 * Accepts a lean user document or a mongoose document.
 */
const getEffectivePlan = (user, now = new Date()) => {
  const stored = getPlan(user && user.plan) || PLANS[FREE_PLAN_ID];
  const expiresAt = user && user.planExpiresAt ? new Date(user.planExpiresAt) : null;
  const expired = isPaidPlan(stored) && (!expiresAt || expiresAt <= now);
  const plan = expired ? PLANS[FREE_PLAN_ID] : stored;
  return {
    plan,
    siteLimit: plan.siteLimit,
    expiresAt: isPaidPlan(plan) ? expiresAt : null,
    expiredPlanId: expired ? stored.id : null,
  };
};

const toPublicPlan = (plan) => ({
  id: plan.id,
  name: plan.name,
  priceUsd: plan.priceUsd,
  siteLimit: plan.siteLimit,
  validityDays: plan.validityDays,
  features: plan.features,
  charge: isPaidPlan(plan) ? getChargeForPlan(plan) : null,
});

module.exports = {
  PLANS,
  PLAN_IDS,
  FREE_PLAN_ID,
  PLAN_VALIDITY_DAYS,
  getPlan,
  isPaidPlan,
  getChargeForPlan,
  getEffectivePlan,
  toPublicPlan,
};
