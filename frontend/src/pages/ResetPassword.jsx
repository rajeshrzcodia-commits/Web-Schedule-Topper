import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Eye, EyeOff } from 'lucide-react';
import { ApiError } from '../api/client';
import { resetPassword } from '../api/endpoints';
import useStoredTheme from '../hooks/useStoredTheme';
import logo from '../assets/logo.png';
import './Auth.css';

const TOKEN_PATTERN = /^[a-f0-9]{64}$/;

// Same rules as registration (enforced again by the backend).
const PASSWORD_RULES = [
  { label: '8+ characters', test: (value) => value.length >= 8, message: 'Password must be at least 8 characters' },
  { label: 'Uppercase (A-Z)', test: (value) => /[A-Z]/.test(value), message: 'Password must contain at least one uppercase letter' },
  { label: 'Number (0-9)', test: (value) => /[0-9]/.test(value), message: 'Password must contain at least one number' },
];

export default function ResetPassword() {
  const theme = useStoredTheme();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const token = (searchParams.get('token') || '').trim();
  const tokenLooksValid = TOKEN_PATTERN.test(token);

  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [errors, setErrors] = useState({});
  const [submitError, setSubmitError] = useState('');
  const [successMessage, setSuccessMessage] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);

  const handleSubmit = async (event) => {
    event.preventDefault();
    setSubmitError('');
    const nextErrors = {};
    const failedRule = PASSWORD_RULES.find((rule) => !rule.test(password));
    if (failedRule) {nextErrors.password = failedRule.message;}
    if (!confirmPassword) {nextErrors.confirmPassword = 'Please confirm your new password';}
    else if (confirmPassword !== password) {nextErrors.confirmPassword = 'Passwords do not match';}
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length) {return;}

    setIsSubmitting(true);
    try {
      const result = await resetPassword(token, password);
      setSuccessMessage(result?.message || 'Your password has been reset. You can now sign in with your new password.');
      setPassword('');
      setConfirmPassword('');
    } catch (error) {
      setSubmitError(error instanceof ApiError ? error.message : 'Password reset failed. Please try again.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const renderBody = () => {
    if (successMessage) {
      return (
        <>
          <div className="auth-success-banner" role="status">{successMessage}</div>
          <button type="button" className="btn-signin auth-btn-signin" onClick={() => navigate('/login', { replace: true })}>
            Go to Sign In
          </button>
        </>
      );
    }
    if (!tokenLooksValid) {
      return (
        <>
          <div className="auth-error-banner" role="alert">This reset link is invalid or incomplete. Request a new one.</div>
          <Link to="/forgot-password" className="btn-signin auth-btn-signin auth-link-button">Request New Link</Link>
        </>
      );
    }
    return (
      <form onSubmit={handleSubmit} className="login-form auth-form" noValidate>
        <div className="field auth-field">
          <label className="field-label auth-field-label" htmlFor="reset-password">New Password</label>
          <div className="input-wrapper auth-input-wrapper">
            <input
              id="reset-password"
              type={showPassword ? 'text' : 'password'}
              placeholder="New password"
              className={`field-input auth-field-input ${errors.password ? 'auth-field-input-error' : ''}`}
              value={password}
              onChange={(event) => { setPassword(event.target.value); if (errors.password) {setErrors({ ...errors, password: '' });} }}
              autoComplete="new-password"
              autoFocus
            />
            <button type="button" className="password-toggle" onClick={() => setShowPassword(!showPassword)} aria-label={showPassword ? 'Hide password' : 'Show password'}>
              {showPassword ? <EyeOff size={18} strokeWidth={2.5} /> : <Eye size={18} strokeWidth={2.5} />}
            </button>
          </div>
          <div className="auth-password-rules">
            {PASSWORD_RULES.map(({ label, test }) => {
              const satisfied = test(password);
              return (
                <span key={label} className={satisfied ? 'is-satisfied' : ''}>
                  <span aria-hidden="true">{satisfied ? '✓' : '✗'}</span>{label}
                </span>
              );
            })}
          </div>
          {errors.password && <p className="error-message auth-field-error">{errors.password}</p>}
        </div>
        <div className="field auth-field">
          <label className="field-label auth-field-label" htmlFor="reset-confirm-password">Confirm New Password</label>
          <div className="input-wrapper auth-input-wrapper">
            <input
              id="reset-confirm-password"
              type={showPassword ? 'text' : 'password'}
              placeholder="Confirm new password"
              className={`field-input auth-field-input ${errors.confirmPassword ? 'auth-field-input-error' : ''}`}
              value={confirmPassword}
              onChange={(event) => { setConfirmPassword(event.target.value); if (errors.confirmPassword) {setErrors({ ...errors, confirmPassword: '' });} }}
              autoComplete="new-password"
            />
          </div>
          {errors.confirmPassword && <p className="error-message auth-field-error">{errors.confirmPassword}</p>}
        </div>
        {submitError && <div className="auth-error-banner" role="alert">{submitError}</div>}
        <button type="submit" className="btn-signin auth-btn-signin" disabled={isSubmitting}>
          {isSubmitting ? 'Resetting password...' : 'Reset Password'}
        </button>
      </form>
    );
  };

  return (
    <main className="login-page auth-page" data-theme={theme}>
      <section className="login-card auth-card" aria-labelledby="reset-title">
        {logo && <img src={logo} alt="Web Schedule Topper" className="login-logo auth-logo" onError={(event) => { event.currentTarget.style.display = 'none'; }} />}
        <h1 id="reset-title" className="login-title auth-title">Reset Password</h1>
        {!successMessage && tokenLooksValid && <p className="auth-hint">Choose a new password. You&apos;ll be signed out of all other sessions.</p>}
        {renderBody()}
        <p className="footer-text auth-footer"><Link to="/login" className="signup-link auth-footer-link">Back to Sign In</Link></p>
      </section>
    </main>
  );
}
