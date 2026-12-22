import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Eye, EyeOff } from 'lucide-react';
import { ApiError } from '../api/client';
import { useAuth } from '../context/AuthContext';
import logo from '../assets/logo.png';
import './Auth.css';

export default function Login() {
  const navigate = useNavigate();
  const location = useLocation();
  const { login, register, loginWithGoogle, isAuthenticated, loading } = useAuth();
  const [mode, setMode] = useState('signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [username, setUsername] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [errors, setErrors] = useState({});
  const [submitError, setSubmitError] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  const [googleScriptError, setGoogleScriptError] = useState('');
  const [googleReady, setGoogleReady] = useState(
    () => typeof window !== 'undefined' && Boolean(window.google?.accounts?.id)
  );
  const [theme, setTheme] = useState('light');
  const googleInitialized = useRef(false);
  // Only same-site paths ("/x", never "//host" or "/\host") are allowed as post-login redirects.
  const rawNext = new URLSearchParams(location.search).get('next');
  const next = rawNext && rawNext.startsWith('/') && !rawNext.startsWith('//') && !rawNext.includes('\\')
    ? rawNext
    : null;

  // Sync Login with the app-wide persisted theme (light/dark) so it never
  // renders stuck in the wrong theme when the rest of the app is in the other.
  useLayoutEffect(() => {
    try {
      const savedTheme = window.localStorage.getItem('dashboard-theme');
      if (savedTheme === 'light' || savedTheme === 'dark') {
        setTheme(savedTheme);
      }
    } catch {
      // Storage may be unavailable in private/restricted browsing contexts.
    }
  }, []);

  // Keep theme in sync across tabs when the theme toggle changes it elsewhere.
  useEffect(() => {
    const handleStorage = (event) => {
      if (event.key === 'dashboard-theme' && (event.newValue === 'light' || event.newValue === 'dark')) {
        setTheme(event.newValue);
      }
    };
    window.addEventListener('storage', handleStorage);
    return () => window.removeEventListener('storage', handleStorage);
  }, []);

  useEffect(() => {
    if (isAuthenticated) {navigate(next || '/dashboard', { replace: true });}
  }, [isAuthenticated, navigate, next]);

  useEffect(() => {
    if (new URLSearchParams(location.search).get('mode') === 'register') {setMode('register');}
  }, [location.search]);

  useEffect(() => {
    const script = document.getElementById('google-identity-services');
    const updateReady = () => setGoogleReady(Boolean(window.google?.accounts?.id));
    const onError = () => {
      setGoogleReady(false);
      setGoogleScriptError('Google Sign-In could not load. Check your connection and try again.');
    };
    script?.addEventListener('load', updateReady);
    script?.addEventListener('error', onError);
    updateReady();
    return () => {
      script?.removeEventListener('load', updateReady);
      script?.removeEventListener('error', onError);
    };
  }, []);

  const clearErrors = () => {
    setErrors({});
    setSubmitError('');
  };

  const handleSignIn = async (event) => {
    event.preventDefault();
    clearErrors();
    const nextErrors = {};
    const identifier = email.trim();
    if (!identifier) {nextErrors.email = 'Please enter your email, username, or name';}
    if (!password) {nextErrors.password = 'Please enter your password';}
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length) {return;}
    setIsSubmitting(true);
    try {
      await login(identifier, password);
      navigate(next || '/dashboard', { replace: true });
    } catch (error) {
      setSubmitError(error instanceof ApiError && error.status === 401
        ? 'Invalid email/username or password'
        : error instanceof ApiError ? error.message : 'Sign in failed. Please try again.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleRegister = async (event) => {
    event.preventDefault();
    clearErrors();
    const nextErrors = {};
    if (!name.trim()) {nextErrors.name = 'Full name is required';}
    if (!email.trim()) {nextErrors.email = 'Email is required';}
    else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {nextErrors.email = 'Invalid email address';}
    if (!password) {nextErrors.password = 'Password is required';}
    else if (password.length < 8) {nextErrors.password = 'Password must be at least 8 characters';}
    else if (!/[A-Z]/.test(password)) {nextErrors.password = 'Password must contain at least one uppercase letter';}
    else if (!/[0-9]/.test(password)) {nextErrors.password = 'Password must contain at least one number';}
    if (!confirmPassword) {nextErrors.confirmPassword = 'Please confirm your password';}
    else if (confirmPassword !== password) {nextErrors.confirmPassword = 'Passwords do not match';}
    if (username.trim() && !/^[a-z0-9_]{3,30}$/.test(username.trim().toLowerCase())) {
      nextErrors.username = 'Username must be 3–30 lowercase letters, numbers, or underscores';
    }
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length) {return;}
    setIsSubmitting(true);
    try {
      await register({
        name: name.trim(),
        email: email.trim(),
        password,
        username: username.trim().toLowerCase() || undefined,
      });
      navigate(next || '/dashboard', { replace: true });
    } catch (error) {
      setSubmitError(error instanceof ApiError ? error.message : 'Registration failed. Please try again.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleGoogleCredential = useCallback(async (credential) => {
    if (!credential) {
      setSubmitError('Google did not return a sign-in credential. Please try again.');
      return;
    }
    setGoogleLoading(true);
    setSubmitError('');
    try {
      await loginWithGoogle(credential);
      navigate(next || '/dashboard', { replace: true });
    } catch (error) {
      setSubmitError(error instanceof ApiError ? error.message : 'Google sign-in failed. Please try again.');
    } finally {
      setGoogleLoading(false);
    }
  }, [loginWithGoogle, navigate, next]);

  const handleGoogleSignIn = () => {
    if (!googleLoading && window.google?.accounts?.id) {
      window.google.accounts.id.prompt();
    }
  };

  useEffect(() => {
    if (!googleReady || !import.meta.env.VITE_GOOGLE_CLIENT_ID || googleInitialized.current) {return;}
    try {
      window.google.accounts.id.initialize({
        client_id: import.meta.env.VITE_GOOGLE_CLIENT_ID,
        callback: (response) => handleGoogleCredential(response?.credential),
      });
      googleInitialized.current = true;
    } catch (error) {
      setGoogleScriptError(error instanceof Error ? error.message : 'Google Sign-In could not be initialized.');
    }
  }, [googleReady, handleGoogleCredential]);

  const googleConfigured = Boolean(import.meta.env.VITE_GOOGLE_CLIENT_ID && googleReady);

  return (
    <main className="login-page auth-page" data-theme={theme}>
      <section className="login-card auth-card" aria-labelledby="login-title">
        {loading ? <div className="auth-loading">Loading...</div> : <>
          {logo && <img src={logo} alt="Web Schedule Topper" className="login-logo auth-logo" onError={(event) => { event.currentTarget.style.display = 'none'; }} />}
          <h1 id="login-title" className="login-title auth-title">Web Schedule Topper</h1>
          <p className="login-subtitle auth-subtitle">{mode === 'signin' ? 'Welcome Back' : 'Create your account'}</p>

          {submitError && mode !== 'signin' && <div className="auth-error-banner" role="alert">{submitError}</div>}

          {mode === 'signin' && <>
            {googleScriptError ? <p className="auth-google-note" role="status">{googleScriptError}</p>
              : googleConfigured ? (
                <button type="button" className="google-signin-btn auth-google-signin-btn" onClick={handleGoogleSignIn} disabled={googleLoading}>
                  <span className="google-icon auth-google-icon">
                   <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24">
                    <path fill="#4285F4" d="M23.745 12.27c0-.79-.07-1.54-.19-2.27h-11.3v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58v3h3.86c2.26-2.09 3.56-5.17 3.56-9.82z"/>
                    <path fill="#34A853" d="M12.255 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96h-3.98v3.09C3.515 21.3 7.565 24 12.255 24z"/>
                    <path fill="#FBBC05" d="M5.525 14.29c-.25-.72-.38-1.49-.38-2.29s.14-1.57.38-2.29V6.62h-3.98a11.86 11.86 0 000 10.76l3.98-3.09z"/>
                    <path fill="#EA4335" d="M12.255 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C18.205 1.19 15.495 0 12.255 0 7.565 0 3.515 2.7 1.545 6.62l3.98 3.09c.95-2.85 3.6-4.96 6.73-4.96z"/>
                  </svg>
                  </span>
                  <span className="google-text auth-google-text">Sign in with Google</span>
                </button>
              )
                : <p className="auth-google-note">{import.meta.env.VITE_GOOGLE_CLIENT_ID ? 'Loading Google Identity Services…' : 'Google Sign-In is not configured.'}</p>}
            {googleLoading && <p className="auth-google-note" role="status">Signing in with Google…</p>}
            <div className="divider auth-divider"><span className="divider-line auth-divider-line" /><span className="divider-text auth-divider-text">or</span><span className="divider-line auth-divider-line" /></div>
          </>}

          {mode === 'signin' ? (
            <form onSubmit={handleSignIn} className="login-form auth-form" noValidate>
              <div className="field auth-field">
                <label className="field-label auth-field-label" htmlFor="login-email">Email/Username</label>
                <div className="input-wrapper auth-input-wrapper"><input id="login-email" type="text" placeholder="Email / Username" className={`field-input auth-field-input ${errors.email ? 'auth-field-input-error' : ''}`} value={email} onChange={(event) => { setEmail(event.target.value); if (errors.email) {setErrors({ ...errors, email: '' });} }} autoComplete="email" autoCapitalize="none" spellCheck={false} /></div>
                {errors.email && <p className="error-message auth-field-error">{errors.email}</p>}
              </div>
              <div className="field auth-field">
                <label className="field-label auth-field-label" htmlFor="login-password">Password</label>
                <div className="input-wrapper auth-input-wrapper"><input id="login-password" type={showPassword ? 'text' : 'password'} placeholder="Password" className={`field-input auth-field-input ${errors.password ? 'auth-field-input-error' : ''}`} value={password} onChange={(event) => { setPassword(event.target.value); if (errors.password) {setErrors({ ...errors, password: '' });} }} autoComplete="current-password" /><button type="button" className="password-toggle" onClick={() => setShowPassword(!showPassword)} aria-label={showPassword ? 'Hide password' : 'Show password'}>{showPassword ? <EyeOff size={18} strokeWidth={2.5} /> : <Eye size={18} strokeWidth={2.5} />}</button></div>
                {errors.password && <p className="error-message auth-field-error">{errors.password}</p>}
              </div>
              <div className="forgot-wrapper"><a href="/forgot-password" className="forgot-link" onClick={(event) => { event.preventDefault(); navigate('/forgot-password'); }}>Forgot Password?</a></div>
              {submitError && <div className="auth-error-banner" role="alert">{submitError}</div>}
              <button type="submit" className="btn-signin auth-btn-signin" disabled={isSubmitting}>{isSubmitting ? 'Signing in...' : 'Sign In'}</button>
            </form>
          ) : (
            <form onSubmit={handleRegister} className="login-form auth-form" noValidate>
              <div className="field auth-field"><label className="field-label auth-field-label" htmlFor="register-name">Full Name</label><div className="input-wrapper auth-input-wrapper"><input id="register-name" type="text" placeholder="Your full name" className={`field-input auth-field-input ${errors.name ? 'auth-field-input-error' : ''}`} value={name} onChange={(event) => { setName(event.target.value); if (errors.name) {setErrors({ ...errors, name: '' });} }} autoComplete="name" /></div>{errors.name && <p className="error-message auth-field-error">{errors.name}</p>}</div>
              <div className="field auth-field"><label className="field-label auth-field-label" htmlFor="register-email">Email Address</label><div className="input-wrapper auth-input-wrapper"><input id="register-email" type="email" placeholder="your@gmail.com" className={`field-input auth-field-input ${errors.email ? 'auth-field-input-error' : ''}`} value={email} onChange={(event) => { setEmail(event.target.value); if (errors.email) {setErrors({ ...errors, email: '' });} }} autoComplete="email" autoCapitalize="none" spellCheck={false} /></div>{errors.email && <p className="error-message auth-field-error">{errors.email}</p>}</div>
              <div className="field auth-field"><label className="field-label auth-field-label" htmlFor="register-username">Username (optional)</label><div className="input-wrapper auth-input-wrapper"><input id="register-username" type="text" placeholder="your_username" className={`field-input auth-field-input ${errors.username ? 'auth-field-input-error' : ''}`} value={username} onChange={(event) => { setUsername(event.target.value); if (errors.username) {setErrors({ ...errors, username: '' });} }} autoComplete="username" /></div>{errors.username && <p className="error-message auth-field-error">{errors.username}</p>}</div>
              <div className="field auth-field">
                <label className="field-label auth-field-label" htmlFor="register-password">Password</label>
                <div className="input-wrapper auth-input-wrapper"><input id="register-password" type={showPassword ? 'text' : 'password'} placeholder="Password" className={`field-input auth-field-input ${errors.password ? 'auth-field-input-error' : ''}`} value={password} onChange={(event) => { setPassword(event.target.value); if (errors.password) {setErrors({ ...errors, password: '' });} }} autoComplete="new-password" /><button type="button" className="password-toggle" onClick={() => setShowPassword(!showPassword)} aria-label={showPassword ? 'Hide password' : 'Show password'}>{showPassword ? <EyeOff size={18} strokeWidth={2.5} /> : <Eye size={18} strokeWidth={2.5} />}</button></div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px 16px', marginTop: '8px' }}>
                  {[
                    { label: '8+ characters', satisfied: password.length >= 8 },
                    { label: 'Uppercase (A-Z)', satisfied: /[A-Z]/.test(password) },
                    { label: 'Number (0-9)', satisfied: /[0-9]/.test(password) },
                  ].map(({ label, satisfied }) => (
                    <span key={label} style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', color: satisfied ? 'inherit' : '#888', fontWeight: satisfied ? 700 : 400 }}>
                      <span aria-hidden="true">{satisfied ? '✓' : '✗'}</span>{label}
                    </span>
                  ))}
                </div>
                {errors.password && <p className="error-message auth-field-error">{errors.password}</p>}
              </div>
              <div className="field auth-field"><label className="field-label auth-field-label" htmlFor="register-confirm-password">Confirm Password</label><div className="input-wrapper auth-input-wrapper"><input id="register-confirm-password" type={showConfirmPassword ? 'text' : 'password'} placeholder="Confirm Password" className={`field-input auth-field-input ${errors.confirmPassword ? 'auth-field-input-error' : ''}`} value={confirmPassword} onChange={(event) => { setConfirmPassword(event.target.value); if (errors.confirmPassword) {setErrors({ ...errors, confirmPassword: '' });} }} autoComplete="new-password" /><button type="button" className="password-toggle" onClick={() => setShowConfirmPassword(!showConfirmPassword)} aria-label={showConfirmPassword ? 'Hide password' : 'Show password'}>{showConfirmPassword ? <EyeOff size={18} strokeWidth={2.5} /> : <Eye size={18} strokeWidth={2.5} />}</button></div>{errors.confirmPassword && <p className="error-message auth-field-error">{errors.confirmPassword}</p>}</div>
              <button type="submit" className="btn-signin auth-btn-signin" disabled={isSubmitting}>{isSubmitting ? 'Creating account...' : 'Create Account'}</button>
            </form>
          )}

          <p className="footer-text auth-footer">{mode === 'signin' ? "Don't have an account? " : 'Already have an account? '}<a href="#" className="signup-link auth-footer-link" onClick={(event) => { event.preventDefault(); setMode(mode === 'signin' ? 'register' : 'signin'); clearErrors(); }}>{mode === 'signin' ? 'Sign Up' : 'Sign In'}</a></p>
        </>}
      </section>
    </main>
  );
}
