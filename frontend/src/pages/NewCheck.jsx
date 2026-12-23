import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Mail, Globe, Calendar, Clock, Play, Save } from 'lucide-react';
import './NewCheck.css';
import { createTarget, scanPublicUrl } from '../api/endpoints';
import { ApiError } from '../api/client';

const FREQUENCIES = [
  'Every 15 Mins',
  'Every 30 Mins',
  'Every Hour',
  'Every 6 Hours',
  'Every 12 Hours',
  'Daily',
];

const generateTimeOptions = () => {
  const options = ['00:00'];
  for (let i = 0; i < 24; i++) {
    const hour = i === 0 || i === 12 ? 12 : i % 12;
    const ampm = i < 12 ? 'AM' : 'PM';
    options.push(`${hour}:00 ${ampm}`);
  }
  return options;
};

const TIME_OPTIONS = generateTimeOptions();

export default function NewCheck() {
  const navigate = useNavigate();
  const [siteUrl, setSiteUrl] = useState('');
  const [scheduleName, setScheduleName] = useState('');
  const [frequency, setFrequency] = useState('Every 15 Mins');
  const [scheduleTime, setScheduleTime] = useState('00:00');
  const [alertEmail, setAlertEmail] = useState('');

  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState(null);
  const [scanStatus, setScanStatus] = useState('idle');
  const [isTesting, setIsTesting] = useState(false);
  const [testError, setTestError] = useState(null);
  const [lastTestResult, setLastTestResult] = useState(null);
  const [siteUrlError, setSiteUrlError] = useState(null);
  const [alertEmailError, setAlertEmailError] = useState(null);
  const [confirmationNotice, setConfirmationNotice] = useState(null);

  const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  const isValidUrl = (value) => {
    if (!value || !value.trim()) {return false;}
    try {
      const url = new URL(value.trim());
      return url.protocol === 'http:' || url.protocol === 'https:';
    } catch {
      return false;
    }
  };

  const validateSiteUrl = (value) => {
    if (!value || !value.trim()) {return 'Site URL is required.';}
    if (!isValidUrl(value)) {return 'Please enter a valid URL (http:// or https://).';}
    return null;
  };

  const validateAlertEmail = (value) => {
    const trimmed = value.trim();
    if (!trimmed) {return null;} // optional
    if (!EMAIL_REGEX.test(trimmed)) {return 'Please enter a valid email address.';}
    return null;
  };

  const handleSave = async (e) => {
    e.preventDefault();
    setIsSaving(true);
    setSaveError(null);
    setConfirmationNotice(null);

    const urlError = validateSiteUrl(siteUrl);
    if (urlError) {
      setSiteUrlError(urlError);
      setIsSaving(false);
      return;
    }
    setSiteUrlError(null);

    const emailError = validateAlertEmail(alertEmail);
    if (emailError) {
      setAlertEmailError(emailError);
      setIsSaving(false);
      return;
    }
    setAlertEmailError(null);

    try {
      const payload = {
        url: siteUrl.trim(),
        name: scheduleName.trim() || '',
        scheduleTime: scheduleTime.trim() || '00:00',
        frequency: frequency.trim() || '',
        alertEmail: alertEmail.trim() || '',
        expectedStatusCode: 200,
        active: true,
      };

      const response = await createTarget(payload);
      setSaveError(null);
      setLastTestResult(null);
      // The backend starts the initial scan asynchronously. Live Monitor owns
      // status polling and can show Checking... while the result is pending.
      setScanStatus('running');
      const confirmation = response?.confirmationEmail;
      if (confirmation && confirmation.status !== 'sent') {
        // Monitoring has started; stay here so the user sees why no confirmation email arrived.
        const recipient = confirmation.to ? ` to ${confirmation.to}` : '';
        const reason = confirmation.error ? ` ${confirmation.error}` : '';
        setConfirmationNotice(`Site added and monitoring started, but the confirmation email${recipient} was ${confirmation.status === 'skipped' ? 'skipped' : 'not sent'}.${reason}`);
        setSiteUrl('');
        setScheduleName('');
        return;
      }
      navigate('/dashboard/live-monitor');
    } catch (error) {
      if (error instanceof ApiError) {
        setSaveError(error?.message || 'Failed to save target. Please try again.');
      } else {
        setSaveError('An unexpected error occurred while saving.');
      }
    } finally {
      setIsSaving(false);
    }
  };

  const handleQuickTest = async (e) => {
    e.preventDefault();
    setIsTesting(true);
    setTestError(null);
    setLastTestResult(null);

    const urlError = validateSiteUrl(siteUrl);
    if (urlError) {
      setSiteUrlError(urlError);
      setIsTesting(false);
      return;
    }
    setSiteUrlError(null);

    try {
      // Checks only the entered URL; it never triggers a scan of saved schedules.
      const result = await scanPublicUrl(siteUrl.trim());
      setLastTestResult({
        url: result?.url || siteUrl.trim(),
        status: typeof result?.status === 'string' ? result.status.toLowerCase() : 'unknown',
        statusCode: result?.statusCode || null,
        responseTimeMs: typeof result?.responseTimeMs === 'number' ? result.responseTimeMs : null,
        error: result?.error || null,
        timestamp: result?.checkedAt || new Date().toISOString(),
      });
    } catch (error) {
      if (error instanceof ApiError) {
        setTestError(error?.message || 'Quick test failed. Please try again.');
      } else {
        setTestError(error?.message || 'Quick test failed. Please try again.');
      }
    } finally {
      setIsTesting(false);
    }
  };

  return (
    <div className="newcheck-page">
      <form onSubmit={handleSave} className="newcheck-form" noValidate>
        <div className="newcheck-field">
          <label className="newcheck-label">Site URL</label>
          <div className="newcheck-input-wrapper">
            <span className="newcheck-input-addon"><Globe size={16} strokeWidth={1.8} /></span>
            <input
              type="text"
              placeholder="https://example.com"
              className="newcheck-input"
              value={siteUrl}
              onChange={(e) => setSiteUrl(e.target.value)}
              onBlur={() => setSiteUrlError(validateSiteUrl(siteUrl))}
              spellCheck={false}
            />
          </div>
          {siteUrlError && (
            <p className="error-message" style={{ marginTop: '6px', color: '#DC2626', fontSize: '12px' }}>
              {siteUrlError}
            </p>
          )}
        </div>

        <div className="newcheck-field">
          <label className="newcheck-label">Schedule Name</label>
          <input
            type="text"
            placeholder="Site Name"
            className="newcheck-input newcheck-schedule-input"
            value={scheduleName}
            onChange={(e) => setScheduleName(e.target.value)}
          />
        </div>

        <div className="newcheck-fields-row">
          <div className="newcheck-field">
            <label className="newcheck-label">Check Frequency</label>
            <div className="newcheck-input-wrapper">
              <span className="newcheck-input-addon"><Clock size={16} strokeWidth={1.8} /></span>
              <select
                className="newcheck-select"
                value={frequency}
                onChange={(e) => setFrequency(e.target.value)}
              >
                {FREQUENCIES.map((f) => (
                  <option key={f} value={f}>{f}</option>
                ))}
              </select>
            </div>
          </div>

          <div className="newcheck-field">
            <label className="newcheck-label">Schedule Time</label>
            <div className="newcheck-input-wrapper">
              <span className="newcheck-input-addon"><Calendar size={16} strokeWidth={1.8} /></span>
              <select
                className="newcheck-select"
                value={scheduleTime}
                onChange={(e) => setScheduleTime(e.target.value)}
              >
                {TIME_OPTIONS.map((t) => (
                  <option key={t} value={t}>{t}</option>
                ))}
              </select>
            </div>
          </div>
        </div>

        <div className="newcheck-field">
          <label className="newcheck-label">Alert Email</label>
          <div className="newcheck-input-wrapper">
            <span className="newcheck-input-addon"><Mail size={16} strokeWidth={1.8} /></span>
            <input
              type="email"
              placeholder="alerts@example.com"
              className="newcheck-input"
              value={alertEmail}
              onChange={(e) => {
                setAlertEmail(e.target.value);
                setAlertEmailError(validateAlertEmail(e.target.value));
              }}
              onBlur={() => setAlertEmailError(validateAlertEmail(alertEmail))}
            />
          </div>
          <p style={{ marginTop: '6px', color: '#6B7280', fontSize: '12px' }}>
            Leave blank to use your login email.
          </p>
          {alertEmailError && (
            <p className="error-message" style={{ marginTop: '6px', color: '#DC2626', fontSize: '12px' }}>
              {alertEmailError}
            </p>
          )}
        </div>

        <div className="newcheck-actions">
          <button
            type="button"
            className="newcheck-btn-quick-test"
            onClick={handleQuickTest}
            disabled={isTesting}
          >
            {isTesting ? (
              <span>Testing...</span>
            ) : (
              <>
                <Play size={16} strokeWidth={2} /> Run Quick Test
              </>
            )}
          </button>
          <button
            type="submit"
            className="newcheck-btn-save"
            disabled={isSaving}
          >
            {isSaving ? (
              <span>Saving...</span>
            ) : (
              <>
                <Save size={16} strokeWidth={2} /> Save & Start Monitoring
              </>
            )}
          </button>
        </div>

        {saveError && (
          <p className="error-message" style={{ marginTop: '8px', color: '#DC2626', fontSize: '12px' }}>
            {saveError}
          </p>
        )}
        {confirmationNotice && (
          <p role="status" style={{ marginTop: '8px', color: '#B45309', fontSize: '12px' }}>
            {confirmationNotice}{' '}
            <button
              type="button"
              onClick={() => navigate('/dashboard/live-monitor')}
              style={{ background: 'none', border: 'none', padding: 0, color: '#2563EB', fontSize: '12px', textDecoration: 'underline', cursor: 'pointer' }}
            >
              Go to Live Monitor
            </button>
          </p>
        )}
        {scanStatus === 'running' && (
          <p style={{ marginTop: '8px', color: '#2563EB', fontSize: '12px', fontStyle: 'italic' }}>
            Initial scan running\u2026 results will appear in Live Monitor shortly.
          </p>
        )}
        {scanStatus === 'failed' && (
          <p style={{ marginTop: '8px', color: '#DC2626', fontSize: '12px', fontStyle: 'italic' }}>
            Initial scan did not complete in time. Results may still appear in Live Monitor.
          </p>
        )}
        {testError && (
          <p className="error-message" style={{ marginTop: '8px', color: '#DC2626', fontSize: '12px' }}>
            {testError}
          </p>
        )}

        {lastTestResult && (
          <div style={{ marginTop: '12px', padding: '10px', border: '1px solid #E5E7EB', borderRadius: '8px', background: '#F9FAFB', fontSize: '13px', color: '#111827' }}>
            <div style={{ fontWeight: 600, marginBottom: '4px' }}>Quick Test Result</div>
            <div><strong>URL:</strong> {lastTestResult.url}</div>
            <div><strong>Status:</strong> {lastTestResult.status}</div>
            {lastTestResult.statusCode !== null && <div><strong>HTTP Status:</strong> {lastTestResult.statusCode}</div>}
            {lastTestResult.responseTimeMs !== null && <div><strong>Response Time:</strong> {lastTestResult.responseTimeMs} ms</div>}
            {lastTestResult.error && <div><strong>Error:</strong> {lastTestResult.error}</div>}
          </div>
        )}
      </form>
    </div>
  );
}
