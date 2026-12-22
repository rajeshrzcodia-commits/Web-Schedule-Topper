import { useState } from 'react';
import './LandingPage.css';
import { useNavigate } from 'react-router-dom';
import { Sun, Moon } from 'lucide-react';
import logo from '../assets/logo.png';

const THEME_STORAGE_KEY = 'dashboard-theme';
const SCAN_TIMEOUT_MS = 15000;
const DISALLOWED_MSG = 'Invalid or disallowed URL';
const INVALID_URL_MSG = 'Please enter a valid URL (http:// or https://).';

// Read the persisted theme once, before first paint, to avoid a light/dark flash.
const readSavedTheme = () => {
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'light' || saved === 'dark') {
      return saved;
    }
  } catch {
    // localStorage unavailable (private mode / blocked) - fall back to light.
  }
  return 'light';
};

// Client-side mirror of the server's private-host guard (the server remains authoritative).
const isPrivateHost = (hostname) => {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h === '0.0.0.0' || h === '::1' || h === '::') {
    return true;
  }
  const octets = h.split('.');
  if (octets.length !== 4 || !octets.every((part) => /^\d{1,3}$/.test(part))) {
    return false;
  }
  const [a, b] = octets.map(Number);
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
};

// Validate and normalize the URL; bare domains ("google.com", "hcltech.com") get https://.
const validateUrl = (value) => {
  const trimmed = value.trim();
  if (!trimmed) {
    return { valid: false, error: 'Site URL is required.' };
  }
  const withScheme = /^[a-z][a-z\d+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    return { valid: false, error: INVALID_URL_MSG };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false, error: INVALID_URL_MSG };
  }
  if (!parsed.hostname || isPrivateHost(parsed.hostname)) {
    return { valid: false, error: DISALLOWED_MSG };
  }
  return { valid: true, normalized: parsed.toString() };
};

const formatSsl = (sslValid) => {
  if (sslValid === true) {
    return 'SSL Valid';
  }
  if (sslValid === false) {
    return 'SSL Invalid';
  }
  return 'SSL N/A';
};

const LandingPage = () => {
  const navigate = useNavigate();

  const [url, setUrl] = useState('');
  const [error, setError] = useState(null);
  const [isScanning, setIsScanning] = useState(false);
  const [scanResult, setScanResult] = useState(null);
  const [theme, setTheme] = useState(readSavedTheme);

  const toggleTheme = () => {
    const nextTheme = theme === 'light' ? 'dark' : 'light';
    setTheme(nextTheme);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, nextTheme);
    } catch {
      // Persisting is best-effort; the in-memory theme still switches.
    }
  };

  const handleScan = async (e) => {
    e.preventDefault();
    if (isScanning) {
      return;
    }
    setError(null);

    const validation = validateUrl(url);
    if (!validation.valid) {
      setError(validation.error);
      setScanResult(null);
      return;
    }

    setIsScanning(true);
    setScanResult(null);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), SCAN_TIMEOUT_MS);

    try {
      const apiBase = import.meta.env.VITE_API_BASE_URL || '';
      const response = await fetch(`${apiBase}/api/public/scan-url`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: validation.normalized }),
        signal: controller.signal,
      });

      const data = await response.json().catch(() => ({}));

      if (!response.ok) {
        setScanResult({
          isUp: false,
          statusCode: null,
          responseTimeMs: null,
          sslValid: null,
          error: data.error || data.message || 'Scan failed. Please try again.',
        });
        return;
      }

      setScanResult({
        isUp: String(data.status || '').toUpperCase() === 'UP',
        statusCode: typeof data.statusCode === 'number' && data.statusCode > 0 ? data.statusCode : null,
        responseTimeMs: typeof data.responseTimeMs === 'number' ? data.responseTimeMs : null,
        sslValid: typeof data.sslValid === 'boolean' ? data.sslValid : null,
        error: data.error || null,
      });
    } catch (err) {
      setScanResult({
        isUp: false,
        statusCode: null,
        responseTimeMs: null,
        sslValid: null,
        error: err.name === 'AbortError' ? 'Scan timed out. Please try again.' : 'Network error. Please try again.',
      });
    } finally {
      clearTimeout(timeoutId);
      setIsScanning(false);
    }
  };

  // Plans are purchased from the authenticated Plans & Billing page. Visitors sign in
  // (or register) first and are sent there with the chosen plan, which resumes checkout.
  const logPlanSelection = (plan, price, sitesLimit, duration) => {
    if (import.meta.env.DEV) {
      console.log(
        '[WebScheduleTopper] Plan selected:',
        { plan, price, sitesLimit, duration }
      );
    }
    const next = encodeURIComponent(`/dashboard/billing?plan=${plan.toLowerCase()}`);
    const mode = plan === 'Free' ? '&mode=register' : '';
    navigate(`/login?next=${next}${mode}`);
  };

  return (
    <div className="landing-page" data-theme={theme}>
      <header className="landing-topbar">
        <div className="landing-brand">
          <img
            src={logo}
            alt="Web Schedule Topper"
            className="landing-brand-logo-img"
            onError={(e) => { e.target.style.display = 'none'; }}
          />
          <span className="landing-brand-name">Web Schedule Topper</span>
        </div>

        <nav className="landing-nav">
          <ul>
            <li>
              <a href="#instant-test">Instant Test</a>
            </li>
            <li>
              <a href="#pricing">Pricing</a>
            </li>
          </ul>
        </nav>

        <div className="landing-actions">
          <button
            className="landing-btn-theme-toggle"
            onClick={toggleTheme}
            aria-label={theme === 'light' ? 'Switch to dark mode' : 'Switch to light mode'}
          >
            {theme === 'light' ? <Moon size={18} aria-hidden="true" /> : <Sun size={18} aria-hidden="true" />}
          </button>
          <button className="landing-btn-login" onClick={() => navigate('/login')}>Login</button>
          <button className="landing-btn-getstarted" onClick={() => navigate('/login')}>Get Started Free</button>
        </div>
      </header>

      <section className="hero-section">
        <div className="hero-content">
          <h1>Monitor Your Websites Instantly. Know Before Your Users Do.</h1>
          <p>Track uptime, response times, and status codes in real time. Fast, reliable website monitoring with instant alerts.</p>
        </div>

        <div className="url-test-box" id="instant-test">
          <form onSubmit={handleScan} className="url-pill-bar" noValidate>
            <input
              type="text"
              inputMode="url"
              placeholder="https://example.com"
              className="url-input"
              aria-label="Website URL to check"
              aria-invalid={error ? 'true' : 'false'}
              aria-describedby={error ? 'url-input-error' : undefined}
              value={url}
              onChange={(e) => {
                setUrl(e.target.value);
                setError(null);
              }}
              autoComplete="off"
              spellCheck="false"
            />
            <button type="submit" className="url-btn-checknow" disabled={isScanning}>
              {isScanning ? 'Scanning…' : 'Check Now'}
            </button>
          </form>

          {error && <p className="url-input-error" id="url-input-error" role="alert">{error}</p>}

          <div className="scan-result-slot" aria-live="polite">
            {scanResult && (
              <div className="scan-result-strip">
                <span className={`scan-result-badge ${scanResult.isUp ? 'is-up' : 'is-down'}`}>
                  {scanResult.isUp ? 'UP' : 'DOWN'}
                </span>
                <span className="scan-result-divider" aria-hidden="true" />
                <span className="scan-result-item">
                  HTTP {scanResult.statusCode !== null ? scanResult.statusCode : 'N/A'}
                </span>
                <span className="scan-result-divider" aria-hidden="true" />
                <span className="scan-result-item">
                  {scanResult.responseTimeMs !== null ? `${scanResult.responseTimeMs} ms` : 'N/A'}
                </span>
                <span className="scan-result-divider" aria-hidden="true" />
                <span
                  className={`scan-result-item scan-result-ssl ${
                    scanResult.sslValid === true ? 'is-valid' : scanResult.sslValid === false ? 'is-invalid' : ''
                  }`}
                >
                  {formatSsl(scanResult.sslValid)}
                </span>
                {scanResult.error && (
                  <>
                    <span className="scan-result-divider" aria-hidden="true" />
                    <span className="scan-result-error" title={scanResult.error}>{scanResult.error}</span>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      </section>

      <section className="pricing-section" id="pricing">
        <div className="pricing-heading"><h2>Simple, Transparent Pricing &ndash; Choose your monitoring scale</h2></div>

        <div className="pricing-cards">
          <div className="pricing-card pricing-card-free">
            <div className="pricing-card-header"><span className="pricing-card-badge">Free</span></div>
            <div className="pricing-card-body"><h3>Free ($0 / Month)</h3><p>Up to 3 Sites</p><p>Forever Free</p><p>basic uptime monitoring & alerts</p></div>
            <div className="pricing-card-footer"><button type="button" className="pricing-card-button" onClick={() => logPlanSelection('Free', '$0', '3 Sites', 'Forever Free')}>Start Free</button></div>
          </div>

          <div className="pricing-card pricing-card-starter">
            <div className="pricing-card-header"><span className="pricing-card-badge">Starter</span></div>
            <div className="pricing-card-body"><h3>Starter ($10 / Month)</h3><p>Up to 10 Sites</p><p>1 Month validity</p><p>scheduled monitoring & alerts</p></div>
            <div className="pricing-card-footer"><button type="button" className="pricing-card-button" onClick={() => logPlanSelection('Starter', '$10', '10 Sites', '1 Month')}>Choose Starter</button></div>
          </div>

          <div className="pricing-card pricing-card-pro">
            <div className="pricing-card-header"><span className="pricing-card-badge pricing-card-badge-popular">Pro</span></div>
            <div className="pricing-card-body"><h3>Pro ($15 / Month)</h3><p>Up to 20 Sites</p><p>1 Month validity</p><p>multi-channel alerts & response analytics</p></div>
            <div className="pricing-card-footer"><button type="button" className="pricing-card-button" onClick={() => logPlanSelection('Pro', '$15', '20 Sites', '1 Month')}>Choose Pro</button></div>
          </div>

          <div className="pricing-card pricing-card-scale">
            <div className="pricing-card-header"><span className="pricing-card-badge">Scale</span></div>
            <div className="pricing-card-body"><h3>Scale ($20 / Month)</h3><p>Up to 30 Sites</p><p>1 Month validity</p><p>maximum site limit & priority monitoring</p></div>
            <div className="pricing-card-footer"><button type="button" className="pricing-card-button" onClick={() => logPlanSelection('Scale', '$20', '30 Sites', '1 Month')}>Choose Scale</button></div>
          </div>
        </div>
      </section>

      <footer className="landing-footer">
        <div className="landing-footer-brand"><span>Web Schedule Topper</span></div>
        <nav className="landing-footer-nav"><ul><li><a href="#">Privacy</a></li><li><a href="#">Terms</a></li><li><a href="#">Support</a></li></ul></nav>
      </footer>
    </div>
  );
};

export default LandingPage;
