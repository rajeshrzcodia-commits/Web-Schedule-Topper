/**
 * API endpoints for the Web Schedule Topper frontend.
 *
 * Each function returns a promise that resolves to the parsed JSON body
 * or rejects with an ApiError (see src/api/client.js).
 *
 * Paths are relative to API_BASE_URL. In development API_BASE_URL is empty
 * and Vite's proxy forwards /api and /health to the backend. In production
 * set VITE_API_BASE_URL to your backend origin.
 */

import { apiClient } from './client';

// ---------------------------------------------------------------------------
// Health / readiness
// ---------------------------------------------------------------------------

/** Liveness probe (always 200 when backend is up). */
export const fetchLiveness = () => apiClient.get('/health/live');

/** Readiness probe (200 if DB connected, 503 if degraded). */
export const fetchReadiness = () => apiClient.get('/health');

// ---------------------------------------------------------------------------
// Targets / schedules
// ---------------------------------------------------------------------------

/** List distinct monitored URLs. */
export const fetchTargets = () => apiClient.get('/api/targets');
export const fetchAlertConfig = () => apiClient.get('/api/alert-config');
export const saveAlertConfig = (payload) => apiClient.put('/api/alert-config', payload);
export const testAlertConfig = (payload) => apiClient.post('/api/alert-config/test', payload);
export const sendOtp = (payload) => apiClient.post('/api/alert-config/send-otp', payload);
export const verifyOtp = (payload) => apiClient.post('/api/alert-config/verify-otp', payload);
export const resendOtp = (payload) => apiClient.post('/api/alert-config/resend-otp', payload);

/** Create a new monitoring target/schedule. */
export const createTarget = (payload) => apiClient.post('/api/targets', payload);

/** Update an existing target/schedule (partial fields). */
export const updateTarget = (id, payload) => apiClient.put(`/api/targets/${id}`, payload);

/** Delete a target/schedule by ID. */
export const deleteTarget = (id) => apiClient.delete(`/api/targets/${id}`);

// ---------------------------------------------------------------------------
// Scan results
// ---------------------------------------------------------------------------

/**
 * List scan results.
 * @param {Object} params
 * @param {string} [params.url]   Filter by target URL
 * @param {number} [params.limit] Max number of results (clamped by backend)
 */
export const fetchResults = (params = {}) => {
  const query = new URLSearchParams();
  if (params.url) {query.set('url', params.url);}
  if (params.status) {query.set('status', params.status);}
  if (params.limit) {query.set('limit', String(params.limit));}
  if (params.skip !== undefined) {query.set('skip', String(params.skip));}
  const qs = query.toString() ? `?${query.toString()}` : '';
  return apiClient.get(`/api/results${qs}`);
};

/** List paginated scan and email event history. */
export const fetchHistory = (params = {}) => {
  const query = new URLSearchParams();
  if (params.search) {query.set('search', params.search);}
  if (params.limit !== undefined) {query.set('limit', String(params.limit));}
  if (params.skip !== undefined) {query.set('skip', String(params.skip));}
  if (params.recordType) {query.set('recordType', params.recordType);}
  if (params.start) {query.set('start', params.start);}
  if (params.end) {query.set('end', params.end);}
  if (params.targetUrl) {query.set('targetUrl', params.targetUrl);}
  if (params.targetId) {query.set('targetId', params.targetId);}
  const qs = query.toString() ? `?${query.toString()}` : '';
  return apiClient.get(`/api/history${qs}`);
};

/** Get the latest result per monitored URL. */
export const fetchLatestResults = () => apiClient.get('/api/results/latest');

// ---------------------------------------------------------------------------
// Scan control
// ---------------------------------------------------------------------------

/**
 * Trigger a global scan cycle. Restricted to the scheduler (CRON_SECRET) on the
 * backend; normal user sessions receive 403.
 */
export const triggerScan = () => apiClient.post('/api/scan');

/** Check a single URL once (no account data involved). */
export const scanPublicUrl = (url) => apiClient.post('/api/public/scan-url', { url });

/** Get current scan status (running / interval cron). */
export const getScanStatus = () => apiClient.get('/api/scan/status');

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

/** Register a new user (email/password). */
export const registerUser = (payload) => apiClient.post('/api/auth/register', payload);

/** Login with email/password. */
export const loginUser = (payload) => apiClient.post('/api/auth/login', payload);

/** Login with Google ID token (credential). */
export const loginWithGoogle = (payload) => apiClient.post('/api/auth/google', payload);

/** Request a password reset link (always resolves with a generic message). */
export const requestPasswordReset = (email) => apiClient.post('/api/auth/forgot-password', { email });

/** Set a new password using the token from the reset link. */
export const resetPassword = (token, password) => apiClient.post('/api/auth/reset-password', { token, password });

/** Get current authenticated user (protected). */
export const fetchCurrentUser = () => apiClient.get('/api/auth/me');

/** Update user profile (protected). */
export const updateUserProfile = (payload) => apiClient.put('/api/auth/profile', payload);

/** Logout (clears session on server). */
export const logoutUser = () => apiClient.post('/api/auth/logout');

// ---------------------------------------------------------------------------
// Billing / plans (server owns prices, amounts and site limits)
// ---------------------------------------------------------------------------

/** Plan catalogue with server-computed charge amounts and checkout mode. */
export const fetchPlans = () => apiClient.get('/api/billing/plans');

/** Current user's effective plan, site limit and sites used. */
export const fetchPlanState = () => apiClient.get('/api/billing/me');

/** Activate the Free plan (no payment). */
export const selectFreePlan = () => apiClient.post('/api/billing/free', {});

/** Create a Razorpay order for a paid plan; only the plan ID is sent. */
export const createPlanOrder = (planId) => apiClient.post('/api/billing/orders', { planId });

/** Verify a Razorpay Checkout payment and activate the plan. */
export const verifyPlanPayment = (payload) => apiClient.post('/api/billing/verify', payload);
