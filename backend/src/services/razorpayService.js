const crypto = require('crypto');
const Razorpay = require('razorpay');
const { config } = require('../config/env');

let client = null;

/** Lazily-initialized Razorpay SDK client (null when keys are not configured). */
const getRazorpayClient = () => {
  if (!config.razorpay.enabled) return null;
  if (!client) {
    client = new Razorpay({
      key_id: config.razorpay.keyId,
      key_secret: config.razorpay.keySecret,
    });
  }
  return client;
};

const isRazorpayConfigured = () => config.razorpay.enabled;

/**
 * Verify the Checkout success signature:
 *   expected = HMAC_SHA256(order_id + "|" + payment_id, RAZORPAY_KEY_SECRET) as hex
 * Compared in constant time.
 */
const verifyPaymentSignature = ({ orderId, paymentId, signature }) => {
  if (!config.razorpay.keySecret) return false;
  if (![orderId, paymentId, signature].every((value) => typeof value === 'string' && value.length > 0)) {
    return false;
  }
  const expected = crypto
    .createHmac('sha256', config.razorpay.keySecret)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(signature, 'utf8');
  if (expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
};

/**
 * Verify a webhook delivery: x-razorpay-signature = HMAC_SHA256(raw body, RAZORPAY_WEBHOOK_SECRET) hex.
 * Must be given the exact raw bytes received. Fails closed when the secret is not configured.
 */
const verifyWebhookSignature = (rawBody, signature) => {
  const secret = config.razorpay.webhookSecret;
  if (!secret || !Buffer.isBuffer(rawBody) || typeof signature !== 'string' || !signature) return false;
  const expectedBuf = Buffer.from(crypto.createHmac('sha256', secret).update(rawBody).digest('hex'), 'utf8');
  const providedBuf = Buffer.from(signature.trim(), 'utf8');
  if (expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
};

/** Pull a readable message out of a Razorpay SDK error ({ statusCode, error: { description } }). */
const describeRazorpayError = (err) => {
  const description = err && err.error && (err.error.description || err.error.reason);
  return description || (err && err.message) || 'Razorpay request failed';
};

module.exports = {
  getRazorpayClient,
  isRazorpayConfigured,
  verifyPaymentSignature,
  verifyWebhookSignature,
  describeRazorpayError,
};
