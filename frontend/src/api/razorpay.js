/**
 * Razorpay Checkout helpers. The checkout script is loaded on demand the first
 * time a paid plan is selected, so it never loads for visitors who don't pay.
 */

const CHECKOUT_SRC = 'https://checkout.razorpay.com/v1/checkout.js';
let loader = null;

export const loadRazorpayCheckout = () => {
  if (typeof window !== 'undefined' && window.Razorpay) {
    return Promise.resolve(window.Razorpay);
  }
  if (!loader) {
    loader = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = CHECKOUT_SRC;
      script.async = true;
      script.onload = () => {
        if (window.Razorpay) {
          resolve(window.Razorpay);
        } else {
          loader = null;
          reject(new Error('Razorpay Checkout failed to initialise.'));
        }
      };
      script.onerror = () => {
        loader = null;
        script.remove();
        reject(new Error('Could not load Razorpay Checkout. Check your connection or ad blocker and try again.'));
      };
      document.body.appendChild(script);
    });
  }
  return loader;
};

/**
 * Open Checkout for a backend-created order.
 * Resolves with { razorpay_order_id, razorpay_payment_id, razorpay_signature } on success.
 * Rejects with { cancelled: true } when the user closes the modal, or an Error on payment failure.
 */
export const openRazorpayCheckout = async (order, { themeColor = '#127854' } = {}) => {
  const Razorpay = await loadRazorpayCheckout();
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (fn, value) => {
      if (!settled) {
        settled = true;
        fn(value);
      }
    };

    const checkout = new Razorpay({
      key: order.key_id,
      order_id: order.order_id,
      amount: order.amount,
      currency: order.currency,
      name: 'Web Schedule Topper',
      description: `${order.plan.name} plan - ${order.plan.siteLimit} sites, ${order.plan.validityDays} days`,
      prefill: order.prefill || {},
      notes: { planId: order.plan.id },
      theme: { color: themeColor },
      handler: (response) => settle(resolve, response),
      modal: {
        // A failed attempt keeps the modal open so the user can retry; only report
        // the failure once they close it without a successful payment.
        ondismiss: () => settle(reject, lastFailure ? new Error(lastFailure) : { cancelled: true }),
      },
    });

    let lastFailure = null;
    checkout.on('payment.failed', (response) => {
      const description = response && response.error && response.error.description;
      lastFailure = description || 'Payment failed. Please try again.';
    });

    checkout.open();
  });
};
