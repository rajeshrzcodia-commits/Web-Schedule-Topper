import { useState, useCallback, useEffect, useRef } from 'react';
import { useOutletContext } from 'react-router-dom';
import { Mail, Slack, Link, AlertCircle, CheckCircle, Save, Phone } from 'lucide-react';
import {
  fetchAlertConfig,
  fetchTargets,
  saveAlertConfig,
  testAlertConfig,
  sendOtp,
  verifyOtp,
  resendOtp,
} from '../api/endpoints';
import './AlertConfig.css';

const DEFAULT_EMAIL = 'default_user@example.com';

// Same normalization as the backend, so "User@X.com" and "user@x.com" are treated as one address.
const normalizeEmail = (value) => (typeof value === 'string' ? value.trim().toLowerCase() : '');

// The backend sends OTP lockout times as ISO strings; show them in the user's local time.
const localizeOtpMessage = (message) => (
  typeof message === 'string'
    ? message.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, (iso) => {
      const date = new Date(iso);
      return Number.isNaN(date.getTime()) ? iso : date.toLocaleTimeString();
    })
    : message
);

function OTPBoxes({ value, onChange, disabled, error, autoFocus }) {
  const inputsRef = useRef([]);
  const length = 6;

  const handleKeyDown = (e, index) => {
    if (e.key >= '0' && e.key <= '9') {
      e.preventDefault();
      const nextValue = value.substring(0, index) + e.key + value.substring(index + 1);
      onChange(nextValue);
      if (index < length - 1) {
        inputsRef.current[index + 1]?.focus();
      }
    } else if (e.key === 'Backspace') {
      if (value[index] === '') {
        if (index > 0) {
          inputsRef.current[index - 1]?.focus();
        }
      } else {
        const nextValue = String(value.substring(0, index)) + String(value.substring(index + 1));
        onChange(nextValue);
      }
    } else if (e.key === 'ArrowLeft' && index > 0) {
      e.preventDefault();
      inputsRef.current[index - 1]?.focus();
    } else if (e.key === 'ArrowRight' && index < length - 1) {
      e.preventDefault();
      inputsRef.current[index + 1]?.focus();
    }
  };

  const handlePaste = (e, index) => {
    e.preventDefault();
    const pasteData = e.clipboardData.getData('text');
    const digits = pasteData.replace(/\D/g, '').slice(0, length - index);
    if (digits.length > 0) {
      let nextValue = value;
      for (let i = 0; i < digits.length; i++) {
        nextValue = nextValue.substring(0, index + i) + digits[i] + nextValue.substring(index + i + 1);
      }
      onChange(nextValue);
      const nextFocusIndex = Math.min(index + digits.length, length - 1);
      inputsRef.current[nextFocusIndex]?.focus();
    }
  };

  const handleChange = (e, index) => {
    const digit = e.target.value.replace(/\D/g, '').slice(0, 1);
    const nextValue = value.substring(0, index) + digit + value.substring(index + 1);
    onChange(nextValue);
    if (digit && index < length - 1) {
      inputsRef.current[index + 1]?.focus();
    }
  };

  useEffect(() => {
    if (autoFocus && inputsRef.current[0]) {
      inputsRef.current[0].focus();
    }
  }, [autoFocus]);

  return (
    <div className="alertconfig-otp-boxes" role="group" aria-label="Enter 6-digit OTP">
      <label className="alertconfig-otp-label">Enter OTP</label>
      <div className="alertconfig-otp-boxes-row">
        {[...Array(length)].map((_, i) => (
          <input
            key={i}
            ref={(el) => { inputsRef.current[i] = el; }}
            type="text"
            inputMode="numeric"
            pattern="[0-9]*"
            maxLength={1}
            className={`alertconfig-otp-box ${error ? 'alertconfig-otp-box-error' : ''} ${value[i] ? 'alertconfig-otp-box-filled' : ''}`}
            value={value[i] || ''}
            onChange={(e) => handleChange(e, i)}
            onKeyDown={(e) => handleKeyDown(e, i)}
            onPaste={(e) => handlePaste(e, i)}
            disabled={disabled}
            autoComplete="one-time-code"
            aria-label={`OTP digit ${i + 1}`}
          />
        ))}
      </div>
    </div>
  );
}

export default function AlertConfig() {
  const { user } = useOutletContext() || {};
  const userEmail = (user && user.email) || '';

  const [toast, setToast] = useState(null);

  const [applyTo, setApplyTo] = useState('All Schedules');
  const [scheduleIds, setScheduleIds] = useState([]);
  const [targets, setTargets] = useState([]);
  const [emailEnabled, setEmailEnabled] = useState(false);
  const [email, setEmail] = useState((user && user.email) || DEFAULT_EMAIL);
  const [slackEnabled, setSlackEnabled] = useState(false);
  const [slackWebhook, setSlackWebhook] = useState('');
  const [webhookEnabled, setWebhookEnabled] = useState(false);
  const [webhookUrl, setWebhookUrl] = useState('');
  const [notifyDown, setNotifyDown] = useState(false);
  const [notifyUp, setNotifyUp] = useState(false);
  const [failureThreshold, setFailureThreshold] = useState('3');
  const [config, setConfig] = useState(null);
  const [validationError, setValidationError] = useState('');

  // Alter Email + OTP verification state
  const [otpSent, setOtpSent] = useState(false);
  const [otpVerified, setOtpVerified] = useState(false);
  // The Alter Email the server already holds as OTP-verified, so re-entering it needs no new OTP.
  const [savedVerifiedAlterEmail, setSavedVerifiedAlterEmail] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [otpError, setOtpError] = useState('');
  const [otpSuccess, setOtpSuccess] = useState('');
  const [isSendingOtp, setIsSendingOtp] = useState(false);
  const [isVerifyingOtp, setIsVerifyingOtp] = useState(false);
  const [resendCooldownSeconds, setResendCooldownSeconds] = useState(0);
  const [_otpAttemptsRemaining, setOtpAttemptsRemaining] = useState(0);

  const [testResult, setTestResult] = useState(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isTesting, setIsTesting] = useState(false);
  // True until the saved config has been fetched, so Save/Test can't act on placeholder defaults.
  const [isLoading, setIsLoading] = useState(true);
  // Persists across renders so the OTP resend countdown can always be cleared.
  const resendIntervalRef = useRef(null);
  const toastTimeoutRef = useRef(null);
  const emailInputRef = useRef(null);

  useEffect(() => () => {
    if (resendIntervalRef.current) {
      clearInterval(resendIntervalRef.current);
      resendIntervalRef.current = null;
    }
    if (toastTimeoutRef.current) {
      clearTimeout(toastTimeoutRef.current);
      toastTimeoutRef.current = null;
    }
  }, []);

  const showToast = useCallback((type, message) => {
    setToast({ type, message });
    if (toastTimeoutRef.current) {clearTimeout(toastTimeoutRef.current);}
    toastTimeoutRef.current = setTimeout(() => {
      toastTimeoutRef.current = null;
      setToast(null);
    }, 3000);
  }, []);

  useEffect(() => {
    let active = true;
    setIsLoading(true);
    Promise.allSettled([fetchAlertConfig(), fetchTargets()]).then(([configResult, targetResult]) => {
      if (!active) { return; }
      if (targetResult.status === 'fulfilled' && Array.isArray(targetResult.value?.targets)) {
        setTargets(targetResult.value.targets.filter((target) => target && target._id));
      } else {
        setTargets([]);
        setValidationError('Could not load schedules. Refresh and try again before selecting schedules.');
      }
      if (configResult.status === 'fulfilled') {
        const saved = configResult.value?.config && typeof configResult.value.config === 'object' ? configResult.value.config : {};
        const savedScheduleIds = Array.isArray(saved.scheduleIds) ? saved.scheduleIds : [];
        const serverConfig = { applyTo: saved.applyTo === 'Selected Schedules' ? saved.applyTo : 'All Schedules', scheduleIds: savedScheduleIds.map((id) => String(id && id._id ? id._id : id)).filter((id) => id && id !== '[object Object]'), emailEnabled: Boolean(saved.emailEnabled), alertEmail: typeof saved.alertEmail === 'string' && saved.alertEmail ? saved.alertEmail : (user && user.email) || DEFAULT_EMAIL, slackEnabled: Boolean(saved.slackEnabled), slackWebhook: typeof saved.slackWebhook === 'string' ? saved.slackWebhook : '', webhookEnabled: Boolean(saved.webhookEnabled), webhookUrl: typeof saved.webhookUrl === 'string' ? saved.webhookUrl : '', notifyDown: Boolean(saved.notifyDown), notifyUp: Boolean(saved.notifyUp), failureThreshold: String(saved.failureThreshold || 3) };
        setConfig(serverConfig);
        setApplyTo(serverConfig.applyTo); setScheduleIds(serverConfig.scheduleIds);
        setEmailEnabled(serverConfig.emailEnabled);
        const savedAlterEmail = typeof saved.alterEmail === 'string' ? saved.alterEmail : '';
        const savedAlterEmailVerified = Boolean(saved.alterEmailVerified);
        setEmail(savedAlterEmail || serverConfig.alertEmail);
        setOtpVerified(savedAlterEmailVerified && savedAlterEmail ? savedAlterEmailVerified : false);
        setSavedVerifiedAlterEmail(savedAlterEmailVerified ? savedAlterEmail : '');
        setOtpSent(Boolean(savedAlterEmail && savedAlterEmailVerified));
        setSlackEnabled(serverConfig.slackEnabled); setSlackWebhook(serverConfig.slackWebhook);
        setWebhookEnabled(serverConfig.webhookEnabled); setWebhookUrl(serverConfig.webhookUrl);
        setNotifyDown(serverConfig.notifyDown); setNotifyUp(serverConfig.notifyUp);
        setFailureThreshold(serverConfig.failureThreshold);
      } else {
        if (user && user.email) { setEmail(user.email); }
        setValidationError('Could not load alert settings. Please refresh and try again.');
      }
    }).catch(() => {
      if (active) {
        setValidationError('Could not load alert settings. Please refresh and try again.');
      }
    }).finally(() => {
      if (active) {
        setIsLoading(false);
      }
    });
    return () => { active = false; };
  }, [user]);

  const payload = () => ({ applyTo, scheduleIds: applyTo === 'Selected Schedules' ? scheduleIds : [], emailEnabled, alertEmail: email.trim(), alterEmail: isAlterEmailDifferent(email) ? email.trim() : '', slackEnabled, slackWebhook: slackWebhook.trim(), webhookEnabled, webhookUrl: webhookUrl.trim(), notifyDown, notifyUp, failureThreshold: Number(failureThreshold) });
  const isPrivateIpHostname = (hostname) => {
    const h = hostname.toLowerCase();
    return /^(10\.|127\.|169\.254\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.|0\.|2(2[4-9]|3[0-9])\.|2(4[0-9]|5[0-5])\.)/.test(h);
  };

  const validateForm = (settings) => {
    // M2: email required when enabled; format validated whenever non-empty.
    const emailValue = typeof settings.alertEmail === 'string' ? settings.alertEmail.trim() : '';
    if (settings.emailEnabled && !emailValue) {
      return 'Enter a valid email address to enable email alerts.';
    }
    if (emailValue && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailValue)) {
      return 'Enter a valid email address.';
    }

    // M1: failureThreshold must be an integer between 1 and 100.
    const threshold = Number(settings.failureThreshold);
    if (!Number.isInteger(threshold) || threshold < 1 || threshold > 100) {
      return 'Failure threshold must be an integer between 1 and 100.';
    }

    // M3 + M4: Slack webhook URL required when enabled; format validated whenever non-empty.
    const slackValue = typeof settings.slackWebhook === 'string' ? settings.slackWebhook.trim() : '';
    if (settings.slackEnabled && !slackValue) {
      return 'Slack webhook URL is required when Slack integration is enabled.';
    }
    if (slackValue) {
      try {
        const url = new URL(slackValue);
        if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'hooks.slack.com' || (url.port && url.port !== '443') || url.port === '0' || !/^\/services\/[^/]+\/[^/]+\/[^/]+\/?$/.test(url.pathname) || url.username || url.password || url.hash) {
          throw new Error();
        }
      } catch {
        return 'Enter a valid HTTPS Slack incoming webhook URL.';
      }
    }

    // M3 + M4: Webhook URL required when enabled; format validated whenever non-empty.
    const webhookValue = typeof settings.webhookUrl === 'string' ? settings.webhookUrl.trim() : '';
    if (settings.webhookEnabled && !webhookValue) {
      return 'Webhook URL is required when webhooks are enabled.';
    }
    if (webhookValue) {
      try {
        const url = new URL(webhookValue);
        if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.hash || url.port === '0' || url.hostname.toLowerCase() === 'localhost' || /\.(localhost|local|internal|home|lan|test|invalid|onion)$/i.test(url.hostname) || isPrivateIpHostname(url.hostname)) {
          throw new Error();
        }
      } catch {
        return 'Enter a valid public HTTP(S) URL to enable webhooks.';
      }
    }

    return '';
  };

  // ---- Alter Email + OTP handlers ----

  const isAlterEmailDifferent = (emailValue) => {
    const normalized = normalizeEmail(emailValue);
    return Boolean(normalized) && normalized !== normalizeEmail(userEmail);
  };

  const resetOtpState = () => {
    setOtpSent(false);
    setOtpVerified(false);
    setOtpCode('');
    setOtpError('');
    setOtpSuccess('');
    setResendCooldownSeconds(0);
    setOtpAttemptsRemaining(0);
  };

  const startResendCooldown = () => {
    // Never run two countdowns at once.
    if (resendIntervalRef.current) {
      clearInterval(resendIntervalRef.current);
      resendIntervalRef.current = null;
    }
    setResendCooldownSeconds(60);
    const interval = setInterval(() => {
      setResendCooldownSeconds((prev) => {
        if (prev <= 1) {
          clearInterval(interval);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    resendIntervalRef.current = interval;
    return interval;
  };

  const handleSendOtp = async () => {
    const emailValue = typeof email === 'string' ? email.trim() : '';
    if (!isAlterEmailDifferent(emailValue)) {
      setOtpError('Enter an email address different from your logged-in email.');
      return;
    }
    setOtpError('');
    setOtpSuccess('');
    setIsSendingOtp(true);
    try {
      const result = await sendOtp({ email: emailValue });
      setOtpSent(true);
      setOtpVerified(false);
      setOtpCode('');
      setOtpSuccess(result?.message || `OTP sent to ${emailValue}.`);
      startResendCooldown();
    } catch (error) {
      setOtpSent(false);
      setOtpVerified(false);
      setOtpError(localizeOtpMessage(error?.message) || 'Failed to send OTP. Please try again.');
    } finally {
      setIsSendingOtp(false);
    }
  };

  const handleVerifyOtp = async () => {
    const emailValue = typeof email === 'string' ? email.trim() : '';
    const code = typeof otpCode === 'string' ? otpCode.trim() : '';
    if (!isAlterEmailDifferent(emailValue)) {
      setOtpError('Enter an email address different from your logged-in email.');
      return;
    }
    if (!/^\d{6}$/.test(code)) {
      setOtpError('Please enter a valid 6-digit OTP.');
      return;
    }
    setOtpError('');
    setOtpSuccess('');
    setIsVerifyingOtp(true);
    try {
      const result = await verifyOtp({ email: emailValue, otp: code });
      setOtpVerified(true);
      setSavedVerifiedAlterEmail(emailValue);
      setOtpSent(false);
      setOtpCode('');
      setOtpSuccess(result?.message || 'Alter Email verified successfully.');
      if (resendIntervalRef.current) { clearInterval(resendIntervalRef.current); resendIntervalRef.current = null; }
      setResendCooldownSeconds(0);
    } catch (error) {
      setOtpError(localizeOtpMessage(error?.message) || 'Invalid or expired OTP. Please request a new one.');
    } finally {
      setIsVerifyingOtp(false);
    }
  };

  const handleResendOtp = async () => {
    const emailValue = typeof email === 'string' ? email.trim() : '';
    if (!isAlterEmailDifferent(emailValue)) {
      setOtpError('Enter an email address different from your logged-in email.');
      return;
    }
    setOtpError('');
    setOtpSuccess('');
    setIsSendingOtp(true);
    try {
      const result = await resendOtp({ email: emailValue });
      setOtpSent(true);
      setOtpVerified(false);
      setOtpCode('');
      setOtpSuccess(result?.message || `OTP resent to ${emailValue}.`);
      startResendCooldown();
    } catch (error) {
      setOtpSent(false);
      setOtpVerified(false);
      setOtpError(localizeOtpMessage(error?.message) || 'Failed to resend OTP. Please try again.');
    } finally {
      setIsSendingOtp(false);
    }
  };

  const applyConfig = (saved) => {
    setApplyTo(saved.applyTo); setScheduleIds([...saved.scheduleIds]); setEmailEnabled(saved.emailEnabled); setEmail(saved.alertEmail);
    setSlackEnabled(saved.slackEnabled); setSlackWebhook(saved.slackWebhook); setWebhookEnabled(saved.webhookEnabled); setWebhookUrl(saved.webhookUrl);
    setNotifyDown(saved.notifyDown); setNotifyUp(saved.notifyUp); setFailureThreshold(saved.failureThreshold);
    // Restore OTP verified state from saved config
    const savedAlterEmail = typeof saved.alterEmail === 'string' ? saved.alterEmail : '';
    setOtpVerified(Boolean(saved.alterEmailVerified) && Boolean(savedAlterEmail));
    setSavedVerifiedAlterEmail(saved.alterEmailVerified ? savedAlterEmail : '');
    setOtpSent(Boolean(savedAlterEmail));
  };
  const handleTestNotifications = async () => {
    if (isLoading) {
      return;
    }
    const settings = payload();
    const error = validateForm(settings);
    if (error) { setValidationError(error); setTestResult(''); return; }
    // Block test when an unverified Alter Email is set.
    const emailValue = typeof settings.alterEmail === 'string' && settings.alterEmail ? settings.alterEmail : settings.alertEmail;
    if (settings.alterEmail && !otpVerified) {
      setValidationError('Please verify the Alter Email with OTP before sending a test notification.');
      setTestResult('');
      return;
    }
    setValidationError('');
    setTestResult('Sending test notification...');
    setIsTesting(true);
    try {
      const result = await testAlertConfig({ ...settings, alertEmail: emailValue });
      setTestResult(result?.message || 'Test notification sent.');
    } catch (error) {
      setTestResult(error?.message || 'Could not send test notification.');
    } finally {
      setIsTesting(false);
    }
  };
  const handleSaveSettings = async (e) => {
    e.preventDefault();
    // Never save before the saved config has loaded, or after a failed load (would overwrite it with defaults).
    if (isLoading || !config) {
      return;
    }
    // M5: Selected Schedules with zero selection
    if (applyTo === 'Selected Schedules' && scheduleIds.length === 0) {
      if (targets.length === 0) {
        setValidationError('No schedules are available to select. Create a schedule first.');
      } else {
        setValidationError('Select at least one schedule when "Apply to Schedule" is set to "Selected Schedules".');
      }
      return;
    }
    const settings = payload();
    const error = validateForm(settings);
    if (error) { setValidationError(error); return; }
    // Block save when an unverified Alter Email is set.
    if (settings.alterEmail && !otpVerified) {
      setValidationError('Please verify the new email with OTP before saving.');
      return;
    }
    setValidationError('');
    setIsSaving(true);
    try {
      const result = await saveAlertConfig(settings);
      const saved = result?.config && typeof result.config === 'object' ? result.config : {};
      const snapshot = {
        ...settings,
        ...saved,
        applyTo: saved.applyTo === 'Selected Schedules' ? saved.applyTo : settings.applyTo,
        scheduleIds: (Array.isArray(saved.scheduleIds) ? saved.scheduleIds : settings.scheduleIds).map((id) => String(id && id._id ? id._id : id)).filter((id) => id && id !== '[object Object]'),
        emailEnabled: typeof saved.emailEnabled === 'boolean' ? saved.emailEnabled : settings.emailEnabled,
        alertEmail: typeof saved.alertEmail === 'string' ? saved.alertEmail : settings.alertEmail,
        alterEmail: typeof saved.alterEmail === 'string' ? saved.alterEmail : settings.alterEmail,
        slackEnabled: typeof saved.slackEnabled === 'boolean' ? saved.slackEnabled : settings.slackEnabled,
        slackWebhook: typeof saved.slackWebhook === 'string' ? saved.slackWebhook : settings.slackWebhook,
        webhookEnabled: typeof saved.webhookEnabled === 'boolean' ? saved.webhookEnabled : settings.webhookEnabled,
        webhookUrl: typeof saved.webhookUrl === 'string' ? saved.webhookUrl : settings.webhookUrl,
        notifyDown: typeof saved.notifyDown === 'boolean' ? saved.notifyDown : settings.notifyDown,
        notifyUp: typeof saved.notifyUp === 'boolean' ? saved.notifyUp : settings.notifyUp,
        failureThreshold: String(saved.failureThreshold || settings.failureThreshold || 3),
      };
      setConfig(snapshot); applyConfig(snapshot); showToast('success', 'Alert configurations saved successfully!'); setTestResult(null);
    }
    catch (error) { showToast('error', error?.message || 'Could not save alert settings.'); }
    finally {
      setIsSaving(false);
    }
  };
  const defaultEmail = (user && user.email) || DEFAULT_EMAIL;
  // The login email is verified by default; any other address needs OTP verification (enforced server-side too).
  const alertEmailIsVerified = !isAlterEmailDifferent(email) || otpVerified;
  // Inline Verify only for a different, unverified email with no OTP pending.
  const showInlineVerify = isAlterEmailDifferent(email) && !otpVerified && !otpSent;
  const testBlockedByVerification = emailEnabled && !alertEmailIsVerified;
  return (
    <div className="alertconfig-page">
      <div className="alertconfig-container">

        <form onSubmit={handleSaveSettings} className="alertconfig-form" noValidate aria-busy={isLoading}>
          {isLoading && <p className="alertconfig-channel-hint" role="status">Loading your saved alert settings...</p>}
          <div className="alertconfig-dropdown-group">
            <label className="alertconfig-field-label">Apply to Schedule</label>
            <select
              className="alertconfig-select"
              value={applyTo}
              onChange={(e) => setApplyTo(e.target.value)}
            >
              <option value="All Schedules">All Schedules</option>
              <option value="Selected Schedules">Selected Schedules</option>
            </select>
            {applyTo === 'Selected Schedules' && (
              <div className="alertconfig-card-body" role="group" aria-label="Select schedules">
                {targets.map((target) => <label className="alertconfig-checkbox" key={target._id}>
                  <input type="checkbox" checked={scheduleIds.includes(target._id)} onChange={(event) => setScheduleIds((current) => event.target.checked ? [...current, target._id] : current.filter((id) => id !== target._id))} />
                  <span className="alertconfig-checkmark"></span>{target.name || target.url}
                </label>)}
                {targets.length === 0 && <p className="alertconfig-channel-hint">No schedules are available.</p>}
              </div>
            )}
          </div>

          <div className="alertconfig-cards-grid">
            <div className="alertconfig-card alertconfig-card-left">
              <div className="alertconfig-card-header">
                <span className="alertconfig-card-icon">
                  <Mail size={16} strokeWidth={1.8} />
                </span>
                <h3 className="alertconfig-card-title">NOTIFICATION CHANNELS</h3>
              </div>
              <div className="alertconfig-card-body">
                <label className="alertconfig-checkbox">
                  <input
                    type="checkbox"
                    checked={emailEnabled}
                    onChange={() => setEmailEnabled(!emailEnabled)}
                  />
                  <span className="alertconfig-checkmark"></span>
                  Alter Email
                </label>
                <div className="alertconfig-input-wrap">
                  <span className="alertconfig-input-addon">
                    <Mail size={14} strokeWidth={1.6} />
                  </span>
                  <input
                    ref={emailInputRef}
                    type="email"
                    placeholder="default_user@example.com"
                    className="alertconfig-field-input"
                    value={email}
                    onChange={(e) => {
                      const nextEmail = e.target.value.trim();
                      setEmail(nextEmail);
                      // Re-entering the already verified Alter Email keeps it verified (no Verify button).
                      if (savedVerifiedAlterEmail && normalizeEmail(nextEmail) === normalizeEmail(savedVerifiedAlterEmail)) {
                        setOtpVerified(true);
                        setOtpError('');
                        setOtpSuccess('');
                      } else if ((otpVerified || otpSent) && isAlterEmailDifferent(nextEmail)) {
                        // Editing the Alter Email invalidates a verified state or a pending OTP.
                        setOtpVerified(false);
                        setOtpSent(false);
                        setOtpCode('');
                        setOtpError('');
                        setOtpSuccess('');
                        setResendCooldownSeconds(0);
                      }
                    }}
                    disabled={!emailEnabled}
                  />
                  {/* Inline status: Verified badge, or a Verify button for a new unverified email. */}
                  {email.trim() && alertEmailIsVerified && (
                    <span className="alertconfig-verify-badge is-verified" role="status" style={{ alignSelf: 'center', marginRight: '6px' }}>
                      Verified
                    </span>
                  )}
                  {showInlineVerify && (
                    <button
                      type="button"
                      className="alertconfig-btn-alter"
                      style={{ height: '30px', marginRight: '5px', flexShrink: 0, background: '#16a34a', color: '#ffffff', border: 'none', borderRadius: '6px', padding: '4px 12px', fontSize: '13px', fontWeight: 500, cursor: 'pointer' }}
                      onMouseEnter={(e) => { if (!e.currentTarget.disabled) { e.currentTarget.style.background = '#15803d'; } }}
                      onMouseLeave={(e) => { e.currentTarget.style.background = '#16a34a'; }}
                      disabled={isSendingOtp || !emailEnabled}
                      onClick={handleSendOtp}
                    >
                      {isSendingOtp ? 'Sending OTP...' : 'Verify'}
                    </button>
                  )}
                  {isAlterEmailDifferent(email) && !alertEmailIsVerified && otpSent && (
                    <span className="alertconfig-verify-badge is-unverified" role="status" style={{ alignSelf: 'center', marginRight: '6px' }}>
                      Unverified
                    </span>
                  )}
                </div>
                {!isAlterEmailDifferent(email) && (
                  <>
                    <p className="alertconfig-channel-hint">
                      Default registered email: {defaultEmail}
                    </p>
                    <p className="alertconfig-channel-hint">
                      Using your login email. Enter a different email to verify via OTP.
                    </p>
                  </>
                )}

                {/* Alter Email OTP verification UI (Verify button is inline in the input above) */}
                {isAlterEmailDifferent(email) && (otpVerified || otpSent || otpError || otpSuccess) && (
                  <div className="alertconfig-otp-group">
                    {!otpVerified && (
                      <>
                        {otpSent && (
                          <>
                            <OTPBoxes
                              value={otpCode}
                              onChange={setOtpCode}
                              disabled={isVerifyingOtp}
                              error={Boolean(otpError)}
                              autoFocus
                            />
                            <div className="alertconfig-otp-actions">
                              <button
                                type="button"
                                className="alertconfig-btn-alter"
                                disabled={isVerifyingOtp || !/^\d{6}$/.test(otpCode)}
                                onClick={handleVerifyOtp}
                              >
                                {isVerifyingOtp ? 'Verifying...' : 'Verify OTP'}
                              </button>
                              {resendCooldownSeconds > 0 ? (
                                <button
                                  type="button"
                                  className="alertconfig-btn-alter alertconfig-btn-resend"
                                  disabled
                                >
                                  Resend OTP ({resendCooldownSeconds}s)
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="alertconfig-btn-alter alertconfig-btn-resend"
                                  disabled={!otpSent}
                                  onClick={handleResendOtp}
                                >
                                  Resend OTP
                                </button>
                              )}
                            </div>
                          </>
                        )}
                        {otpError && <p className="alertconfig-channel-hint alertconfig-otp-error">{otpError}</p>}
                        {otpSuccess && <p className="alertconfig-channel-hint alertconfig-otp-success">{otpSuccess}</p>}
                      </>
                    )}
                    {otpVerified && (
                      <>
                        <span className="alertconfig-channel-hint alertconfig-otp-verified" role="status">
                          {otpSuccess ? '✓ Email changed and verified' : '✔ Alter Email verified'}
                        </span>
                        <button
                          type="button"
                          className="alertconfig-btn-alter alertconfig-btn-resend"
                          onClick={() => {
                            // Let the user type a new address; the inline Verify button appears once it differs.
                            emailInputRef.current?.focus();
                            emailInputRef.current?.select();
                          }}
                        >
                            Change Email
                        </button>
                      </>
                    )}
                  </div>
                )}

                <label className="alertconfig-checkbox">
                  <input
                    type="checkbox"
                    checked={slackEnabled}
                    onChange={() => setSlackEnabled(!slackEnabled)}
                  />
                  <span className="alertconfig-checkmark"></span>
                  Slack Integration
                </label>
                <div className="alertconfig-input-wrap">
                  <span className="alertconfig-input-addon">
                    <Slack size={14} strokeWidth={1.6} />
                  </span>
                  <input
                    type="url"
                    placeholder="https://hooks.slack.com/services/..."
                    className="alertconfig-field-input"
                    value={slackWebhook}
                    onChange={(e) => setSlackWebhook(e.target.value)}
                    disabled={!slackEnabled}
                  />
                </div>
                <p className="alertconfig-channel-hint">
                  Incoming Webhook URL for Slack notifications.
                </p>

                <label className="alertconfig-checkbox">
                  <input
                    type="checkbox"
                    checked={webhookEnabled}
                    onChange={() => setWebhookEnabled(!webhookEnabled)}
                  />
                  <span className="alertconfig-checkmark"></span>
                  Webhooks
                </label>
                <div className="alertconfig-input-wrap">
                  <span className="alertconfig-input-addon">
                    <Link size={14} strokeWidth={1.6} />
                  </span>
                  <input
                    type="url"
                    placeholder="https://your-endpoint.com/webhook"
                    className="alertconfig-field-input"
                    value={webhookUrl}
                    onChange={(e) => setWebhookUrl(e.target.value)}
                    disabled={!webhookEnabled}
                  />
                </div>
                <p className="alertconfig-channel-hint">
                  Optional custom webhook endpoint.
                </p>
              </div>
            </div>
            <div className="alertconfig-card alertconfig-card-right">
              <div className="alertconfig-card-header">
                <span className="alertconfig-card-icon">
                  <AlertCircle size={16} strokeWidth={1.8} />
                </span>
                <h3 className="alertconfig-card-title">TRIGGER CONDITIONS</h3>
              </div>
              <div className="alertconfig-card-body">
                <label className="alertconfig-checkbox alertconfig-checkbox-block">
                  <input
                    type="checkbox"
                    checked={notifyDown}
                    onChange={() => setNotifyDown(!notifyDown)}
                  />
                  <span className="alertconfig-checkmark"></span>
                  Notify on: Failed / Down
                </label>
                <label className="alertconfig-checkbox alertconfig-checkbox-block">
                  <input
                    type="checkbox"
                    checked={notifyUp}
                    onChange={() => setNotifyUp(!notifyUp)}
                  />
                  <span className="alertconfig-checkmark"></span>
                  Notify on: Recovered / Up
                </label>
                <div className="alertconfig-threshold-group">
                  <label className="alertconfig-field-label">Send alert after</label>
                  <div className="alertconfig-input-wrap alertconfig-input-compact">
                    <input
                      type="number"
                      min="1"
                      max="100"
                      step="1"
                      placeholder="3"
                      className="alertconfig-field-input"
                      value={failureThreshold}
                      onChange={(e) => setFailureThreshold(e.target.value)}
                    />
                    <span className="alertconfig-input-addon">consecutive failures</span>
                  </div>
                </div>
              </div>
            </div>
          </div>

          {testResult && (
            <div className="alertconfig-test-result">
              <Phone size={14} strokeWidth={1.6} className="alertconfig-test-icon" />
              <span className="alertconfig-test-message">{testResult}</span>
            </div>
          )}

          {validationError && <p className="alertconfig-channel-hint" role="alert">{validationError}</p>}

          <div className="alertconfig-form-actions">
            <button
              type="button"
              className="alertconfig-btn-test"
              disabled={isLoading || isTesting || testBlockedByVerification}
              title={testBlockedByVerification ? 'Verify the alert email before sending a test notification.' : undefined}
              onClick={handleTestNotifications}
            >
              {isTesting ? 'Sending test notification...' : 'Test Notifications'}
            </button>
            <button type="button" className="alertconfig-btn-test" disabled={!config} onClick={() => { 
  if (config) {
    resetOtpState();
    setEmail(userEmail);
    setApplyTo(config.applyTo);
    setScheduleIds(config.scheduleIds ? [...config.scheduleIds] : []);
    setEmailEnabled(config.emailEnabled);
    setSlackEnabled(config.slackEnabled);
    setSlackWebhook(config.slackWebhook || '');
    setWebhookEnabled(config.webhookEnabled);
    setWebhookUrl(config.webhookUrl || '');
    setNotifyDown(config.notifyDown);
    setNotifyUp(config.notifyUp);
    setFailureThreshold(config.failureThreshold || '3');
    setValidationError('');
    setTestResult(null);
  }
}}>Reset</button>
            <button type="submit" className="alertconfig-btn-save" disabled={isLoading || isSaving || !config}>
              {isLoading ? 'Loading...' : isSaving ? 'Saving...' : (<><Save size={16} strokeWidth={2} /> Save Settings</>)}
            </button>
          </div>
        </form>

        {toast && (
          <div
            className={`alertconfig-toast alertconfig-toast--${toast.type}`}
            role="alert"
            aria-live="polite"
          >
            {toast.type === 'success' && (
              <CheckCircle size={16} strokeWidth={2} className="alertconfig-toast-icon" />
            )}
            <span className="alertconfig-toast-message">{toast.message}</span>
          </div>
        )}
      </div>
    </div>
  );
}
