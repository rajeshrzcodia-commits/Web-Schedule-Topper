import { useState } from 'react';
import { Link } from 'react-router-dom';
import { ApiError } from '../api/client';
import { requestPasswordReset } from '../api/endpoints';
import useStoredTheme from '../hooks/useStoredTheme';
import logo from '../assets/logo.png';
import './Auth.css';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export default function ForgotPassword() {
  const theme = useStoredTheme();
  const [email, setEmail] = useState('');
  const [fieldError, setFieldError] = useState('');
  const [submitError, setSubmitError] = useState('');
  const [successMessage, setSuccessMessage] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);

  const handleSubmit = async (event) => {
    event.preventDefault();
    setSubmitError('');
    const trimmed = email.trim();
    if (!EMAIL_REGEX.test(trimmed)) {
      setFieldError('Enter a valid email address.');
      return;
    }
    setFieldError('');
    setIsSubmitting(true);
    try {
      const result = await requestPasswordReset(trimmed);
      setSuccessMessage(result?.message || 'If an account exists for that email, a password reset link has been sent.');
    } catch (error) {
      setSubmitError(error instanceof ApiError ? error.message : 'Could not send the reset link. Please try again.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <main className="login-page auth-page" data-theme={theme}>
      <section className="login-card auth-card" aria-labelledby="forgot-title">
        {logo && <img src={logo} alt="Web Schedule Topper" className="login-logo auth-logo" onError={(event) => { event.currentTarget.style.display = 'none'; }} />}
        <h1 id="forgot-title" className="login-title auth-title">Forgot Password</h1>
        <p className="auth-hint">Enter your account email and we&apos;ll send you a link to reset your password.</p>

        {successMessage ? (
          <>
            <div className="auth-success-banner" role="status">{successMessage}</div>
            <p className="auth-hint">The link expires in 30 minutes. Check your spam folder if it doesn&apos;t arrive.</p>
          </>
        ) : (
          <form onSubmit={handleSubmit} className="login-form auth-form" noValidate>
            <div className="field auth-field">
              <label className="field-label auth-field-label" htmlFor="forgot-email">Email Address</label>
              <div className="input-wrapper auth-input-wrapper">
                <input
                  id="forgot-email"
                  type="email"
                  placeholder="your@gmail.com"
                  className={`field-input auth-field-input ${fieldError ? 'auth-field-input-error' : ''}`}
                  value={email}
                  onChange={(event) => { setEmail(event.target.value); if (fieldError) {setFieldError('');} }}
                  autoComplete="email"
                  autoCapitalize="none"
                  spellCheck={false}
                  autoFocus
                />
              </div>
              {fieldError && <p className="error-message auth-field-error">{fieldError}</p>}
            </div>
            {submitError && <div className="auth-error-banner" role="alert">{submitError}</div>}
            <button type="submit" className="btn-signin auth-btn-signin" disabled={isSubmitting}>
              {isSubmitting ? 'Sending link...' : 'Send Reset Link'}
            </button>
          </form>
        )}

        <p className="footer-text auth-footer">Remembered it? <Link to="/login" className="signup-link auth-footer-link">Back to Sign In</Link></p>
      </section>
    </main>
  );
}
