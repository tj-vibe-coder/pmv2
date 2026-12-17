import React, { createContext, useContext, useState, useEffect, ReactNode } from 'react';
import { User, LoginCredentials, AuthResponse } from '../types/User';
import { API_BASE } from '../config/api';
import { clearUserData } from '../utils/clearUserData';
import { SESSION_EXPIRED_EVENT } from '../utils/apiAuthFetch';
import { hardRedirectToLogin } from '../utils/hardRedirect';
import { getLoginDeviceToken, saveLoginDeviceToken } from '../utils/loginDevice';

// The phone-scanner page keeps its own short-lived token and shows its own
// "re-scan the QR" message when that expires; it must not be sent to /login.
const onScannerPage = (): boolean => /^\/scan\/?$/i.test(window.location.pathname);

interface AuthContextType {
  user: User | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  login: (credentials: LoginCredentials) => Promise<{ success: boolean; error?: string }>;
  updateCachedUser: (nextUser: User) => void;
  logout: () => void;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};

interface AuthProviderProps {
  children: ReactNode;
}

export const AuthProvider: React.FC<AuthProviderProps> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    const savedToken = localStorage.getItem('netpacific_token');
    if (!savedToken) {
      setIsLoading(false);
      return;
    }
    // Optimistically restore the cached user so we don't flash the login screen on
    // mount. /api/auth/me will refresh the data shortly after.
    const cachedUserRaw = localStorage.getItem('netpacific_user');
    if (cachedUserRaw) {
      try {
        setUser(JSON.parse(cachedUserRaw));
      } catch {
        // ignore malformed cache
      }
    }
    // Refetch current user from server so we have latest full_name and other fields.
    // IMPORTANT: only clear tokens on an explicit 401 from the server. Transient
    // network errors (CORS, dev-server restart, timing during an OAuth redirect chain,
    // offline mode, etc.) must NOT log the user out — that's user-hostile and was the
    // cause of an apparent logout when OneDrive's loginRedirect flow returned to the app.
    fetch(`${API_BASE}/api/auth/me`, { headers: { Authorization: `Bearer ${savedToken}` } })
      .then(async (res) => {
        if (res.status === 401) {
          // Real auth failure — token is invalid/expired. Clear and bail.
          clearUserData({ keepLastPage: true });
          setUser(null);
          if (!onScannerPage()) hardRedirectToLogin();
          return;
        }
        if (!res.ok) {
          // Server hiccup — keep the cached session, try again on next mount.
          // eslint-disable-next-line no-console
          console.warn(`[Auth] /api/auth/me returned ${res.status}; keeping cached session`);
          return;
        }
        const data = await res.json();
        if (data.success && data.user) {
          setUser(data.user);
          localStorage.setItem('netpacific_user', JSON.stringify(data.user));
        } else if (!data.success || data?.error === 'Unauthorized' || data?.error === 'Invalid token' || data?.code === 401) {
          // Server returned 200 with an explicit auth failure payload (older APIs did this).
          clearUserData({ keepLastPage: true });
          setUser(null);
          if (!onScannerPage()) hardRedirectToLogin();
        }
        // Else: keep the cached session as-is.
      })
      .catch((err) => {
        // Network error — keep the cached session, don't log the user out.
        // eslint-disable-next-line no-console
        console.warn('[Auth] /api/auth/me network error; keeping cached session:', err);
      })
      .finally(() => setIsLoading(false));
  }, []);

  // An API call answered 401 for the saved token: apiAuthFetch already cleared
  // the token, so drop the in-memory user and the rest of the per-user data
  // (shared devices), then load the login screen as a fresh page so nothing
  // the expired session had loaded (projects, quotations, clients, whiteboard)
  // stays in this tab's memory for whoever signs in next. The last-page memory
  // is kept in storage, so signing in again lands back where they were.
  useEffect(() => {
    const onExpired = () => {
      clearUserData({ keepLastPage: true });
      setUser(null);
      if (!onScannerPage()) hardRedirectToLogin();
    };
    window.addEventListener(SESSION_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired);
  }, []);

  const login = async (credentials: LoginCredentials): Promise<{ success: boolean; error?: string }> => {
    try {
      const response = await fetch(`${API_BASE}/api/auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        // device_token: this browser has signed in to the account before, so it
        // keeps its own attempt budget (see utils/loginDevice).
        body: JSON.stringify({ ...credentials, device_token: getLoginDeviceToken(String(credentials.username ?? '')) }),
      });

      const result: AuthResponse = await response.json();

      if (result.success && result.user && result.token) {
        saveLoginDeviceToken(String(credentials.username ?? ''), result.device_token);
        setUser(result.user);
        localStorage.setItem('netpacific_user', JSON.stringify(result.user));
        localStorage.setItem('netpacific_token', result.token);
        return { success: true };
      } else {
        return { success: false, error: result.error || 'Login failed' };
      }
    } catch (error) {
      console.error('Login error:', error);
      return { success: false, error: 'Network error occurred' };
    }
  };

  const updateCachedUser = (nextUser: User) => {
    setUser(nextUser);
    localStorage.setItem('netpacific_user', JSON.stringify(nextUser));
  };

  const logout = () => {
    let savedToken: string | null = null;
    try {
      savedToken = localStorage.getItem('netpacific_token');
    } catch {
      /* storage blocked */
    }
    setUser(null);
    // Token, cached user, last page and other per-user data (see
    // utils/clearUserData) so the next person on this device sees none.
    clearUserData();
    if (savedToken) {
      // Best-effort server-side session revocation. Never awaited/blocking —
      // the user is already logged out locally regardless of outcome.
      // `keepalive` lets the request finish while the page below reloads.
      try {
        fetch(`${API_BASE}/api/auth/logout`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${savedToken}` },
          keepalive: true,
        }).catch(() => {
          // Ignore — the session will also expire on its own TTL.
        });
      } catch {
        // Ignore — same as above.
      }
    }
    // Storage is clear; now drop everything held in memory (Zustand stores,
    // component caches) by loading the login screen as a fresh page.
    hardRedirectToLogin();
  };

  const value: AuthContextType = {
    user,
    isAuthenticated: !!user,
    isLoading,
    login,
    updateCachedUser,
    logout,
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};
