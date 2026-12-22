import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  fetchPlans,
  fetchPlanState,
  selectFreePlan,
  createPlanOrder,
  verifyPlanPayment,
} from '../api/endpoints';
import { openRazorpayCheckout } from '../api/razorpay';
import './Billing.css';

const formatDate = (iso) => {
  if (!iso) {
    return '';
  }
  return new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
};

const errorMessage = (err, fallback) => (err && err.message) || fallback;

export default function Billing() {
  const navigate = useNavigate();
  const location = useLocation();

  const [plans, setPlans] = useState([]);
  const [checkoutInfo, setCheckoutInfo] = useState(null);
  const [planState, setPlanState] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [busyPlan, setBusyPlan] = useState(null);
  const [notice, setNotice] = useState(null); // { type: 'success' | 'error' | 'info', text }
  const autoStarted = useRef(false);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const [catalogue, me] = await Promise.all([fetchPlans(), fetchPlanState()]);
      setPlans(Array.isArray(catalogue?.plans) ? catalogue.plans : []);
      setCheckoutInfo(catalogue?.checkout || null);
      setPlanState(me?.planState || null);
    } catch (err) {
      setLoadError(errorMessage(err, 'Could not load plans. Please try again.'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const activateFree = useCallback(async () => {
    setBusyPlan('free');
    setNotice(null);
    try {
      const result = await selectFreePlan();
      setPlanState(result.planState);
      setNotice({ type: 'success', text: `Free plan active - up to ${result.planState.siteLimit} sites.` });
    } catch (err) {
      setNotice({ type: 'error', text: errorMessage(err, 'Could not activate the Free plan.') });
    } finally {
      setBusyPlan(null);
    }
  }, []);

  const startCheckout = useCallback(async (plan) => {
    setBusyPlan(plan.id);
    setNotice(null);
    let paymentReceived = false;
    try {
      const order = await createPlanOrder(plan.id);
      if (import.meta.env.DEV) {
        console.info('[WebScheduleTopper] Razorpay order created:', {
          order_id: order.order_id,
          amount: order.amount,
          currency: order.currency,
          displayAmount: order.displayAmount,
          plan: order.plan.id,
          testMode: order.testMode,
        });
      }

      const payment = await openRazorpayCheckout(order);
      paymentReceived = true;
      setNotice({ type: 'info', text: 'Payment received - verifying...' });

      const result = await verifyPlanPayment({
        razorpay_order_id: payment.razorpay_order_id,
        razorpay_payment_id: payment.razorpay_payment_id,
        razorpay_signature: payment.razorpay_signature,
      });
      setPlanState(result.planState);
      setNotice({
        type: 'success',
        text: `${result.planState.planName} plan active - up to ${result.planState.siteLimit} sites until ${formatDate(result.planState.expiresAt)}.`,
      });
    } catch (err) {
      if (err && err.cancelled) {
        setNotice({ type: 'info', text: 'Checkout closed. No payment was made.' });
      } else if (paymentReceived && err && (err.code === 'NETWORK_ERROR' || err.code === 'TIMEOUT')) {
        // Razorpay already took the payment; the server (or its webhook) can still apply the plan.
        setNotice({ type: 'info', text: 'Payment received; confirming…' });
        fetchPlanState()
          .then((me) => {
            if (me?.planState) {setPlanState(me.planState);}
          })
          .catch(() => {});
      } else {
        setNotice({ type: 'error', text: errorMessage(err, 'Payment could not be completed.') });
      }
    } finally {
      setBusyPlan(null);
    }
  }, []);

  const handleSelect = useCallback((plan) => {
    if (import.meta.env.DEV) {
      console.log('[WebScheduleTopper] Plan selected:', {
        plan: plan.name,
        price: `$${plan.priceUsd}`,
        sitesLimit: `${plan.siteLimit} Sites`,
        duration: plan.validityDays ? `${plan.validityDays} days` : 'Forever Free',
      });
    }
    if (plan.priceUsd > 0) {
      startCheckout(plan);
    } else {
      activateFree();
    }
  }, [activateFree, startCheckout]);

  // Resume a plan chosen on the landing page (/dashboard/billing?plan=starter) once.
  useEffect(() => {
    if (loading || autoStarted.current || !plans.length || !planState) {
      return;
    }
    const requested = new URLSearchParams(location.search).get('plan');
    if (!requested) {
      return;
    }
    autoStarted.current = true;
    navigate('/dashboard/billing', { replace: true });
    const plan = plans.find((p) => p.id === requested.toLowerCase());
    if (!plan || (plan.id === planState.plan && plan.priceUsd === 0)) {
      return;
    }
    handleSelect(plan);
  }, [loading, plans, planState, location.search, navigate, handleSelect]);

  if (loading) {
    return <div className="billing-page"><p className="billing-muted">Loading plans...</p></div>;
  }

  if (loadError) {
    return (
      <div className="billing-page">
        <div className="billing-notice billing-notice-error" role="alert">{loadError}</div>
        <button type="button" className="billing-btn billing-btn-secondary" onClick={() => { setLoading(true); load(); }}>Retry</button>
      </div>
    );
  }

  const currentPlan = plans.find((p) => p.id === planState?.plan);
  const currentLimit = planState?.siteLimit || 0;
  const usagePct = currentLimit ? Math.min(100, Math.round((planState.sitesUsed / currentLimit) * 100)) : 0;
  const paidActive = Boolean(currentPlan && currentPlan.priceUsd > 0);

  const buttonFor = (plan) => {
    const isCurrent = plan.id === planState?.plan;
    if (plan.priceUsd === 0) {
      if (isCurrent) {
        return { label: 'Current plan', disabled: true };
      }
      return paidActive
        ? { label: 'After current plan ends', disabled: true }
        : { label: 'Start Free', disabled: false };
    }
    if (!checkoutInfo?.enabled) {
      return { label: 'Payments unavailable', disabled: true };
    }
    if (isCurrent) {
      return { label: `Renew ${plan.name}`, disabled: false };
    }
    if (paidActive && plan.siteLimit < currentLimit) {
      return { label: 'After current plan ends', disabled: true };
    }
    return { label: `Choose ${plan.name}`, disabled: false };
  };

  return (
    <div className="billing-page">
      <section className="billing-summary" aria-label="Current plan">
        <div className="billing-summary-main">
          <span className="billing-eyebrow">Current plan</span>
          <h2 className="billing-summary-plan">{planState?.planName || 'Free'}</h2>
          <p className="billing-muted">
            {planState?.expiresAt ? `Active until ${formatDate(planState.expiresAt)}` : 'Forever free'}
          </p>
        </div>
        <div className="billing-usage">
          <div className="billing-usage-label">
            <span>Sites used</span>
            <strong>{planState?.sitesUsed ?? 0} / {currentLimit}</strong>
          </div>
          <div className="billing-usage-bar" role="progressbar" aria-valuemin={0} aria-valuemax={currentLimit} aria-valuenow={planState?.sitesUsed ?? 0}>
            <div className={`billing-usage-fill ${usagePct >= 100 ? 'is-full' : ''}`} style={{ width: `${usagePct}%` }} />
          </div>
        </div>
      </section>

      {planState?.expiredPlan && (
        <div className="billing-notice billing-notice-info">
          Your {planState.expiredPlan} plan has expired. You are on the Free plan ({currentLimit} sites) until you renew.
        </div>
      )}

      {checkoutInfo?.testMode && (
        <div className="billing-notice billing-notice-test">
          <strong>Test mode.</strong> No real money is charged. Pay with UPI ID success@razorpay or a card from Razorpay&apos;s test card list.
          {checkoutInfo.currency === 'INR' && ' Plans are priced in USD and charged in INR at a fixed rate.'}
        </div>
      )}

      {notice && (
        <div className={`billing-notice billing-notice-${notice.type}`} role={notice.type === 'error' ? 'alert' : 'status'}>
          {notice.text}
        </div>
      )}

      <div className="billing-cards">
        {plans.map((plan) => {
          const isCurrent = plan.id === planState?.plan;
          const button = buttonFor(plan);
          return (
            <div key={plan.id} className={`billing-card ${isCurrent ? 'is-current' : ''}`}>
              <div className="billing-card-header">
                <span className="billing-card-badge">{plan.name}</span>
                {isCurrent && <span className="billing-card-current">Current</span>}
              </div>
              <h3 className="billing-card-price">
                ${plan.priceUsd}<span> / Month</span>
              </h3>
              <ul className="billing-card-features">
                <li>Up to {plan.siteLimit} Sites</li>
                <li>{plan.validityDays ? '1 Month validity' : 'Forever Free'}</li>
                <li>{plan.features}</li>
              </ul>
              {plan.charge && (
                <p className="billing-card-charge">
                  Charged as {plan.charge.displayAmount} {plan.charge.currency}
                </p>
              )}
              <button
                type="button"
                className={`billing-btn ${plan.priceUsd > 0 ? 'billing-btn-primary' : 'billing-btn-secondary'}`}
                disabled={button.disabled || busyPlan !== null}
                onClick={() => handleSelect(plan)}
              >
                {busyPlan === plan.id ? 'Please wait...' : button.label}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
