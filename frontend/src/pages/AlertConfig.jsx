import { useState, useCallback, useEffect } from 'react';
import { useOutletContext } from 'react-router-dom';
import { Mail, Slack, Link, AlertCircle, CheckCircle, Save, Phone } from 'lucide-react';
import { fetchAlertConfig, fetchTargets, saveAlertConfig, testAlertConfig } from '../api/endpoints';
import './AlertConfig.css';

const DEFAULT_EMAIL = 'default_user@example.com';

export default function AlertConfig() {
  const { user } = useOutletContext() || {};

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

  const [testResult, setTestResult] = useState(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isTesting, setIsTesting] = useState(false);

  const showToast = useCallback((type, message) => {
    setToast({ type, message });
    setTimeout(() => setToast(null), 3000);
  }, []);

  useEffect(() => {
    let active = true;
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
        setEmailEnabled(serverConfig.emailEnabled); setEmail(serverConfig.alertEmail);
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
    });
    return () => { active = false; };
  }, [user]);

  const payload = () => ({ applyTo, scheduleIds: applyTo === 'Selected Schedules' ? scheduleIds : [], emailEnabled, alertEmail: email.trim(), slackEnabled, slackWebhook: slackWebhook.trim(), webhookEnabled, webhookUrl: webhookUrl.trim(), notifyDown, notifyUp, failureThreshold: Number(failureThreshold) });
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
  const applyConfig = (saved) => {
    setApplyTo(saved.applyTo); setScheduleIds([...saved.scheduleIds]); setEmailEnabled(saved.emailEnabled); setEmail(saved.alertEmail);
    setSlackEnabled(saved.slackEnabled); setSlackWebhook(saved.slackWebhook); setWebhookEnabled(saved.webhookEnabled); setWebhookUrl(saved.webhookUrl);
    setNotifyDown(saved.notifyDown); setNotifyUp(saved.notifyUp); setFailureThreshold(saved.failureThreshold);
  };
  const handleTestNotifications = async () => {
    const settings = payload();
    const error = validateForm(settings);
    if (error) { setValidationError(error); setTestResult(''); return; }
    setValidationError('');
    setTestResult('Sending test notification...');
    setIsTesting(true);
    try {
      const result = await testAlertConfig(settings);
      setTestResult(result?.message || 'Test notification sent.');
    } catch (error) {
      setTestResult(error?.message || 'Could not send test notification.');
    } finally {
      setIsTesting(false);
    }
  };
  const handleSaveSettings = async (e) => {
    e.preventDefault();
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
  return (
    <div className="alertconfig-page">
      <div className="alertconfig-container">

        <form onSubmit={handleSaveSettings} className="alertconfig-form" noValidate>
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
                  Email Alerts
                </label>
                <div className="alertconfig-input-wrap">
                  <span className="alertconfig-input-addon">
                    <Mail size={14} strokeWidth={1.6} />
                  </span>
                  <input
                    type="email"
                    placeholder="default_user@example.com"
                    className="alertconfig-field-input"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    disabled={!emailEnabled}
                  />
                </div>
                <p className="alertconfig-channel-hint">
                  Default registered email: {defaultEmail}
                </p>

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
              disabled={isTesting}
              onClick={handleTestNotifications}
            >
              {isTesting ? 'Sending test notification...' : 'Test Notifications'}
            </button>
            <button type="button" className="alertconfig-btn-test" disabled={!config} onClick={() => { if (config) { applyConfig(config); setValidationError(''); setTestResult(null); } }}>Reset</button>
            <button type="submit" className="alertconfig-btn-save" disabled={isSaving}>
              {isSaving ? 'Saving...' : (<><Save size={16} strokeWidth={2} /> Save Settings</>)}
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
