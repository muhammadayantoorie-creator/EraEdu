import axios from 'axios';

export const SESSION_EXPIRED_EVENT = 'eraedu:session-expired';
let sessionExpiryNotified = false;
let readSessionAccount: () => string | null | undefined = () => undefined;

// Registered by the auth store after initialization to avoid an import cycle.
export const setSessionAccountReader = (reader: typeof readSessionAccount) => {
  readSessionAccount = reader;
};

const isSessionEntryEndpoint = (url = '') =>
  /^\/auth\/(login|register|logout|forgot-password|reset-password|verify-student-otp)(?:[/?]|$)/.test(url);

const normalizeApiBaseUrl = (value?: string) => {
  if (!value) return value;
  const trimmed = value.replace(/\/$/, '');
  return trimmed.endsWith('/api') ? trimmed : `${trimmed}/api`;
};

// On Vercel, frontend/vercel.json proxies /api to the backend. Calling it
// same-origin keeps the session cookie first-party: *.vercel.app is a public
// suffix, so a cookie set by a different *.vercel.app backend is third-party
// and is dropped by Safari, Brave, Chrome Incognito, and Chrome with
// third-party cookies blocked (every request after sign-in then fails 401).
const isVercelHostedFrontend = () =>
  typeof window !== 'undefined' && /\.vercel\.app$/i.test(window.location.hostname);

// Create axios instance
const api = axios.create({
  // In dev we proxy /api -> http://localhost:5000 via vite.config.ts.
  // Elsewhere (e.g. GitHub Pages) VITE_API_URL points to the deployed backend.
  baseURL: isVercelHostedFrontend()
    ? '/api'
    : normalizeApiBaseUrl(import.meta.env.VITE_API_URL) ?? '/api',
  headers: {
    'Content-Type': 'application/json',
  },
  withCredentials: true,
});

// Bind protected requests to the account displayed in this tab. Authentication
// still comes exclusively from the server-verified cookie or Bearer token.
api.interceptors.request.use(
  (config) => {
    const account = readSessionAccount();
    if (account && !isSessionEntryEndpoint(config.url)) {
      config.headers.set('X-EraEdu-Account', account);
    }
    return config;
  },
  (error) => {
    return Promise.reject(error);
  }
);

// Add a response interceptor to handle errors
api.interceptors.response.use(
  (response) => {
    if (response.config.url?.includes('/auth/login') || response.config.url?.includes('/auth/me')) {
      sessionExpiryNotified = false;
    }
    return response;
  },
  (error) => {
    // Notify the app when an existing protected session has been revoked.
    const status = error.response?.status;
    const code = error.response?.data?.error?.code;
    // A temporary account-state lookup failure must not masquerade as logout.
    if (status === 401 || (status === 403 && (code === 'ACCOUNT_SUSPENDED' || code === 'ACCOUNT_ROLE_INVALID'))) {
      const url: string = error.config?.url ?? '';
      const isAuthEndpoint = url === '/auth/me' || isSessionEntryEndpoint(url);
      if (!isAuthEndpoint && !sessionExpiryNotified) {
        sessionExpiryNotified = true;
        window.dispatchEvent(new CustomEvent(SESSION_EXPIRED_EVENT, { detail: { code } }));
      }
    }
    return Promise.reject(error);
  }
);

export default api;
