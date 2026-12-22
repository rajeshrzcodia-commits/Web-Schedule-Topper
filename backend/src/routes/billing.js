const express = require('express');
const User = require('../models/User');
const Target = require('../models/Target');
const PaymentOrder = require('../models/PaymentOrder');
const { requireAuth } = require('../middleware/authMiddleware');
const { billingOrderLimiter } = require('../middleware/rateLimit');
const { config } = require('../config/env');
const { createLogger } = require('../config/logger');
const {
  PLANS,
  PLAN_IDS,
  FREE_PLAN_ID,
  getPlan,
  isPaidPlan,
  getChargeForPlan,
  getEffectivePlan,
  toPublicPlan,
} = require('../config/plans');
const {
  getRazorpayClient,
  isRazorpayConfigured,
  verifyPaymentSignature,
  verifyWebhookSignature,
  describeRazorpayError,
} = require('../services/razorpayService');

const router = express.Router();
const logger = createLogger('billing');

const DAY_MS = 24 * 60 * 60 * 1000;

const sendError = (res, status, message, code) => {
  const body = { error: status === 500 && config.nodeEnv === 'production' ? 'Internal server error' : message };
  if (code) body.code = code;
  return res.status(status).json(body);
};

/** Plan state returned to the client after every billing action. */
const buildPlanState = async (user) => {
  const effective = getEffectivePlan(user);
  const sitesUsed = await Target.countDocuments({ userId: user._id });
  return {
    plan: effective.plan.id,
    planName: effective.plan.name,
    siteLimit: effective.siteLimit,
    sitesUsed,
    expiresAt: effective.expiresAt ? effective.expiresAt.toISOString() : null,
    activatedAt: user.planActivatedAt ? new Date(user.planActivatedAt).toISOString() : null,
    expiredPlan: effective.expiredPlanId,
    // Stored values, so the client/tester can confirm what is persisted in MongoDB.
    stored: {
      plan: user.plan || FREE_PLAN_ID,
      siteLimit: typeof user.siteLimit === 'number' ? user.siteLimit : PLANS[FREE_PLAN_ID].siteLimit,
      planExpiresAt: user.planExpiresAt ? new Date(user.planExpiresAt).toISOString() : null,
    },
  };
};

// An order marked 'failed' (e.g. an earlier bad signature or transient error) can still
// be paid once a valid payment is proven. Only 'paid' is terminal.
const CLAIMABLE_ORDER_STATUSES = ['created', 'failed'];
const WEBHOOK_PAYMENT_EVENTS = new Set(['payment.captured', 'order.paid']);

/**
 * Atomically claim an order as paid and apply its plan to the order's owner.
 * Idempotent: if the order is already paid, nothing is extended and { applied: false } is returned.
 */
const applyPaidOrder = async (paymentOrder, paymentId) => {
  const claimed = await PaymentOrder.findOneAndUpdate(
    { _id: paymentOrder._id, status: { $in: CLAIMABLE_ORDER_STATUSES } },
    { status: 'paid', razorpayPaymentId: paymentId, paidAt: new Date(), failureReason: '' },
    { new: true }
  );
  if (!claimed) {
    return { applied: false, user: await User.findById(paymentOrder.userId).lean() };
  }

  const plan = getPlan(claimed.planId);
  try {
    const now = new Date();
    // Single atomic pipeline update: concurrent paid orders extend one after another from the
    // stored expiry, and remaining days of any active paid plan (renewal or plan change) carry over.
    const updatedUser = await User.findOneAndUpdate(
      { _id: claimed.userId },
      [{
        $set: {
          plan: plan.id,
          siteLimit: plan.siteLimit,
          planActivatedAt: now,
          planExpiresAt: {
            $add: [
              {
                $cond: [
                  { $and: [{ $ne: ['$plan', FREE_PLAN_ID] }, { $gt: ['$planExpiresAt', now] }] },
                  '$planExpiresAt',
                  now,
                ],
              },
              plan.validityDays * DAY_MS,
            ],
          },
        },
      }],
      { new: true, lean: true }
    );
    if (!updatedUser || updatedUser.plan !== plan.id || updatedUser.siteLimit !== plan.siteLimit) {
      throw new Error('Plan update was not persisted');
    }
    return { applied: true, user: updatedUser, order: claimed, plan };
  } catch (applyError) {
    // Release the claim so verification or a webhook retry can apply it again.
    await PaymentOrder.updateOne({ _id: claimed._id }, { status: 'created', failureReason: `Apply failed: ${applyError.message}` });
    throw applyError;
  }
};

const loadUser = async (req, res) => {
  const user = await User.findById(req.user.id).lean();
  if (!user) {
    sendError(res, 404, 'User not found');
    return null;
  }
  return user;
};

// GET /api/billing/plans — catalogue with server-computed charge amounts.
router.get('/plans', (req, res) => {
  try {
    return res.json({
      plans: PLAN_IDS.map((id) => toPublicPlan(PLANS[id])),
      checkout: {
        enabled: isRazorpayConfigured(),
        testMode: config.razorpay.testMode,
        currency: config.razorpay.currency,
      },
    });
  } catch (error) {
    logger.error(`Plan catalogue error: ${error.message}`);
    return sendError(res, 500, error.message);
  }
});

// GET /api/billing/me — current user's effective plan and site usage.
router.get('/me', requireAuth, async (req, res) => {
  try {
    const user = await loadUser(req, res);
    if (!user) return undefined;
    return res.json({ planState: await buildPlanState(user) });
  } catch (error) {
    logger.error(`Plan state error: ${error.message}`);
    return sendError(res, 500, error.message);
  }
});

// POST /api/billing/free — activate the Free plan without any payment.
router.post('/free', requireAuth, async (req, res) => {
  try {
    const user = await loadUser(req, res);
    if (!user) return undefined;

    const effective = getEffectivePlan(user);
    if (isPaidPlan(effective.plan)) {
      return sendError(
        res,
        409,
        `Your ${effective.plan.name} plan is active until ${effective.expiresAt.toISOString().slice(0, 10)}. It switches to Free automatically when it expires.`,
        'PAID_PLAN_ACTIVE'
      );
    }

    const free = PLANS[FREE_PLAN_ID];
    const updated = await User.findByIdAndUpdate(
      user._id,
      { plan: free.id, siteLimit: free.siteLimit, planActivatedAt: new Date(), planExpiresAt: null },
      { new: true, lean: true, runValidators: true }
    );
    logger.info(`Free plan activated user=${user._id} siteLimit=${updated.siteLimit}`);
    return res.json({ ok: true, planState: await buildPlanState(updated) });
  } catch (error) {
    logger.error(`Free plan activation error: ${error.message}`);
    return sendError(res, 500, error.message);
  }
});

// POST /api/billing/orders — create a Razorpay order for a paid plan (server-priced).
router.post('/orders', requireAuth, billingOrderLimiter, async (req, res) => {
  try {
    const plan = getPlan(req.body && req.body.planId);
    if (!plan) return sendError(res, 400, 'Unknown plan', 'INVALID_PLAN');
    if (!isPaidPlan(plan)) {
      return sendError(res, 400, 'The Free plan does not require payment. Use the Free plan endpoint.', 'FREE_PLAN_NO_ORDER');
    }

    const razorpay = getRazorpayClient();
    if (!razorpay) {
      return sendError(res, 503, 'Payments are not configured on the server.', 'PAYMENTS_DISABLED');
    }

    const user = await loadUser(req, res);
    if (!user) return undefined;

    const effective = getEffectivePlan(user);
    if (isPaidPlan(effective.plan) && plan.siteLimit < effective.plan.siteLimit) {
      return sendError(
        res,
        409,
        `Your ${effective.plan.name} plan is active until ${effective.expiresAt.toISOString().slice(0, 10)}. You can choose a lower plan after it expires.`,
        'DOWNGRADE_NOT_ALLOWED'
      );
    }

    const charge = getChargeForPlan(plan);
    const receipt = `wst_${String(user._id).slice(-8)}_${Date.now()}`; // <= 40 ASCII chars

    let order;
    try {
      order = await razorpay.orders.create({
        amount: charge.amount,
        currency: charge.currency,
        receipt,
        notes: { userId: String(user._id), planId: plan.id, priceUsd: String(plan.priceUsd) },
      });
    } catch (rzpError) {
      const message = describeRazorpayError(rzpError);
      logger.error(`Razorpay order create failed plan=${plan.id} currency=${charge.currency} amount=${charge.amount}: ${message}`);
      const hint = charge.currency !== 'INR'
        ? ' If this is a currency error, enable International Payments in the Razorpay Dashboard or set RAZORPAY_CURRENCY=INR.'
        : '';
      return sendError(res, 502, `Could not create payment order: ${message}.${hint}`, 'ORDER_CREATE_FAILED');
    }

    // Razorpay echoes the order back; make sure it matches what we asked for.
    if (order.amount !== charge.amount || order.currency !== charge.currency) {
      logger.error(`Razorpay order mismatch order_id=${order.id} sent=${charge.amount} ${charge.currency} got=${order.amount} ${order.currency}`);
      return sendError(res, 502, 'Payment order amount mismatch.', 'ORDER_MISMATCH');
    }

    await PaymentOrder.create({
      userId: user._id,
      planId: plan.id,
      razorpayOrderId: order.id,
      amount: order.amount,
      currency: order.currency,
      priceUsd: plan.priceUsd,
      testMode: config.razorpay.testMode,
    });

    logger.info(
      `Razorpay order created order_id=${order.id} plan=${plan.id} currency=${order.currency} ` +
      `amount=${order.amount} (smallest unit) display=${charge.displayAmount} priceUsd=${plan.priceUsd}` +
      `${charge.usdInrRate ? ` usdInrRate=${charge.usdInrRate}` : ''} testMode=${config.razorpay.testMode} user=${user._id}`
    );

    return res.status(201).json({
      order_id: order.id,
      amount: order.amount,
      currency: order.currency,
      key_id: config.razorpay.keyId,
      testMode: config.razorpay.testMode,
      displayAmount: charge.displayAmount,
      plan: toPublicPlan(plan),
      prefill: { name: user.name || '', email: user.email || '' },
    });
  } catch (error) {
    logger.error(`Order creation error: ${error.message}`);
    return sendError(res, 500, error.message);
  }
});

// POST /api/billing/verify — verify the Checkout signature, then activate the plan.
router.post('/verify', requireAuth, async (req, res) => {
  try {
    const {
      razorpay_order_id: orderId,
      razorpay_payment_id: paymentId,
      razorpay_signature: signature,
    } = req.body || {};

    if (![orderId, paymentId, signature].every((value) => typeof value === 'string' && value.trim())) {
      return sendError(res, 400, 'razorpay_order_id, razorpay_payment_id and razorpay_signature are required.', 'INVALID_PAYLOAD');
    }

    const paymentOrder = await PaymentOrder.findOne({ razorpayOrderId: orderId, userId: req.user.id });
    if (!paymentOrder) return sendError(res, 404, 'Payment order not found for this account.', 'ORDER_NOT_FOUND');

    // Idempotent: the same successful payment verified twice returns the current state.
    if (paymentOrder.status === 'paid') {
      if (paymentOrder.razorpayPaymentId !== paymentId) {
        return sendError(res, 409, 'This order has already been paid.', 'ORDER_ALREADY_PAID');
      }
      const user = await loadUser(req, res);
      if (!user) return undefined;
      return res.json({ ok: true, alreadyApplied: true, planState: await buildPlanState(user) });
    }

    if (!verifyPaymentSignature({ orderId, paymentId, signature })) {
      paymentOrder.status = 'failed';
      paymentOrder.failureReason = 'Invalid signature';
      await paymentOrder.save();
      logger.warn(`Payment signature verification FAILED order_id=${orderId} payment_id=${paymentId} user=${req.user.id}`);
      return sendError(res, 400, 'Payment verification failed: invalid signature.', 'INVALID_SIGNATURE');
    }

    // Defense in depth: confirm the payment with Razorpay and capture it if only authorized.
    const razorpay = getRazorpayClient();
    if (razorpay) {
      let payment = null;
      try {
        payment = await razorpay.payments.fetch(paymentId);
      } catch (rzpError) {
        // Only a failed lookup falls back to the signature, which already proves the payment for this order.
        logger.warn(`Could not fetch payment ${paymentId} (signature valid, continuing): ${describeRazorpayError(rzpError)}`);
      }
      if (payment) {
        if (payment.order_id !== orderId || payment.amount !== paymentOrder.amount || payment.currency !== paymentOrder.currency) {
          logger.error(`Payment/order mismatch payment_id=${paymentId} order_id=${orderId} payment=${payment.amount} ${payment.currency} order=${paymentOrder.amount} ${paymentOrder.currency}`);
          return sendError(res, 400, 'Payment does not match the order.', 'PAYMENT_MISMATCH');
        }
        if (payment.status === 'failed') {
          return sendError(res, 400, 'Payment failed at Razorpay.', 'PAYMENT_FAILED');
        }
        if (payment.status === 'authorized') {
          try {
            await razorpay.payments.capture(paymentId, paymentOrder.amount, paymentOrder.currency);
            logger.info(`Payment captured payment_id=${paymentId} amount=${paymentOrder.amount} ${paymentOrder.currency}`);
          } catch (captureError) {
            // Uncaptured payments are auto-refunded, so never grant the plan here. The order stays
            // claimable: a retry of /verify or the payment.captured webhook applies it once funds are captured.
            logger.warn(`Payment capture failed payment_id=${paymentId} order_id=${orderId}: ${describeRazorpayError(captureError)}`);
            return sendError(res, 502, 'Payment capture pending; please retry shortly.', 'CAPTURE_PENDING');
          }
        }
      }
    }

    // Claim atomically (created or failed -> paid) so concurrent verify/webhook calls apply the plan once.
    const { applied, user: updatedUser, order: claimed, plan } = await applyPaidOrder(paymentOrder, paymentId);
    if (!applied) {
      if (!updatedUser) return sendError(res, 404, 'User not found');
      return res.json({ ok: true, alreadyApplied: true, planState: await buildPlanState(updatedUser) });
    }

    logger.info(
      `Payment verified order_id=${orderId} payment_id=${paymentId} amount=${claimed.amount} ${claimed.currency} ` +
      `plan=${plan.id} siteLimit=${updatedUser.siteLimit} expiresAt=${updatedUser.planExpiresAt.toISOString()} user=${req.user.id}`
    );

    return res.json({ ok: true, planState: await buildPlanState(updatedUser) });
  } catch (error) {
    logger.error(`Payment verification error: ${error.message}`);
    return sendError(res, 500, error.message);
  }
});

// POST /api/billing/webhook — Razorpay server-to-server events (no user session).
// req.body is the raw Buffer (see app.js) so the signature is checked over the exact bytes sent.
// Activates the plan even if the browser closed before /verify ran.
router.post('/webhook', async (req, res) => {
  if (!config.razorpay.webhookSecret) {
    logger.error('Rejected Razorpay webhook: RAZORPAY_WEBHOOK_SECRET is not configured.');
    return sendError(res, 503, 'Payment webhook is not configured on the server.', 'WEBHOOK_NOT_CONFIGURED');
  }
  if (!verifyWebhookSignature(req.body, req.get('x-razorpay-signature'))) {
    logger.warn('Rejected Razorpay webhook: missing or invalid x-razorpay-signature.');
    return sendError(res, 400, 'Invalid webhook signature.', 'INVALID_SIGNATURE');
  }

  let event;
  try {
    event = JSON.parse(req.body.toString('utf8'));
  } catch {
    return sendError(res, 400, 'Invalid webhook payload.', 'INVALID_PAYLOAD');
  }

  const payment = event && event.payload && event.payload.payment && event.payload.payment.entity;
  if (!event || !WEBHOOK_PAYMENT_EVENTS.has(event.event) || !payment || payment.status !== 'captured'
    || typeof payment.id !== 'string' || typeof payment.order_id !== 'string') {
    // Acknowledge events we do not act on so Razorpay does not retry them.
    return res.json({ ok: true, ignored: true });
  }

  try {
    const paymentOrder = await PaymentOrder.findOne({ razorpayOrderId: payment.order_id });
    if (!paymentOrder) {
      logger.warn(`Webhook ${event.event}: no PaymentOrder for order_id=${payment.order_id}; ignoring.`);
      return res.json({ ok: true, ignored: true });
    }
    if (payment.amount !== paymentOrder.amount || payment.currency !== paymentOrder.currency) {
      logger.error(`Webhook payment/order mismatch payment_id=${payment.id} order_id=${payment.order_id} payment=${payment.amount} ${payment.currency} order=${paymentOrder.amount} ${paymentOrder.currency}`);
      return res.json({ ok: true, ignored: true });
    }
    if (paymentOrder.status === 'paid') {
      if (paymentOrder.razorpayPaymentId !== payment.id) {
        logger.warn(`Webhook: order_id=${payment.order_id} already paid by ${paymentOrder.razorpayPaymentId}; extra payment ${payment.id} not applied.`);
      }
      return res.json({ ok: true, alreadyApplied: true });
    }

    const { applied, user } = await applyPaidOrder(paymentOrder, payment.id);
    if (applied) {
      logger.info(`Webhook ${event.event} applied order_id=${payment.order_id} payment_id=${payment.id} plan=${user.plan} expiresAt=${new Date(user.planExpiresAt).toISOString()} user=${user._id}`);
    }
    return res.json({ ok: true, applied, alreadyApplied: !applied });
  } catch (error) {
    // Non-2xx makes Razorpay retry the delivery later.
    logger.error(`Webhook processing error: ${error.message}`);
    return sendError(res, 500, 'Webhook processing failed.');
  }
});

module.exports = router;
