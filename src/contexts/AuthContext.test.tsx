import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import { AuthProvider, useAuth } from './AuthContext';
import { SESSION_EXPIRED_EVENT } from '../utils/apiAuthFetch';
import { hardRedirectToLogin } from '../utils/hardRedirect';

jest.mock('../utils/hardRedirect', () => ({ hardRedirectToLogin: jest.fn() }));

const redirect = hardRedirectToLogin as jest.Mock;
const TEST_USER = { id: 'u1', username: 'tester', role: 'admin' };

const Probe: React.FC = () => {
  const { user, isLoading, logout } = useAuth();
  return (
    <div>
      <span data-testid="who">{isLoading ? 'loading' : user ? user.username : 'signed-out'}</span>
      <button onClick={logout}>logout</button>
    </div>
  );
};

function jsonResponse(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

function seedSession() {
  localStorage.setItem('netpacific_token', 'tok-1');
  localStorage.setItem('netpacific_user', JSON.stringify(TEST_USER));
  localStorage.setItem('pmv2:lastPage', '/projects/7');
  localStorage.setItem('savedIdCards', '[{"id":"card-1"}]');
}

describe('AuthProvider: leaving a session', () => {
  const realFetch = global.fetch;
  let fetchMock: jest.Mock;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    redirect.mockClear();
    fetchMock = jest.fn(async (url: RequestInfo | URL) => {
      if (String(url).endsWith('/api/auth/me')) return jsonResponse(200, { success: true, user: TEST_USER });
      return jsonResponse(200, { success: true });
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    global.fetch = realFetch;
    jest.restoreAllMocks();
  });

  async function renderSignedIn() {
    seedSession();
    render(<AuthProvider><Probe /></AuthProvider>);
    await waitFor(() => expect(screen.getByTestId('who')).toHaveTextContent('tester'));
  }

  it('logout clears the session, tells the server, then loads /login as a fresh page', async () => {
    await renderSignedIn();
    expect(redirect).not.toHaveBeenCalled();

    act(() => { screen.getByText('logout').click(); });

    expect(screen.getByTestId('who')).toHaveTextContent('signed-out');
    expect(localStorage.getItem('netpacific_token')).toBeNull();
    expect(localStorage.getItem('netpacific_user')).toBeNull();
    expect(localStorage.getItem('pmv2:lastPage')).toBeNull();
    const logoutCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/api/auth/logout'));
    expect(logoutCall).toBeTruthy();
    expect(logoutCall![1]).toMatchObject({ method: 'POST', keepalive: true, headers: { Authorization: 'Bearer tok-1' } });
    // The full page load is what empties the in-memory stores for the next user.
    expect(redirect).toHaveBeenCalledTimes(1);
  });

  it('an expired session reloads to /login but keeps the page to come back to', async () => {
    await renderSignedIn();

    act(() => { window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT)); });

    expect(screen.getByTestId('who')).toHaveTextContent('signed-out');
    expect(localStorage.getItem('netpacific_token')).toBeNull();
    expect(localStorage.getItem('pmv2:lastPage')).toBe('/projects/7');
    expect(redirect).toHaveBeenCalledTimes(1);
  });

  it('a 401 from /api/auth/me on start-up does the same', async () => {
    fetchMock.mockImplementation(async () => jsonResponse(401, { error: 'Invalid token' }));
    seedSession();
    render(<AuthProvider><Probe /></AuthProvider>);
    await waitFor(() => expect(screen.getByTestId('who')).toHaveTextContent('signed-out'));
    expect(localStorage.getItem('netpacific_token')).toBeNull();
    expect(localStorage.getItem('pmv2:lastPage')).toBe('/projects/7');
    expect(redirect).toHaveBeenCalled();
  });

  it('a server hiccup or network error keeps the session and does not reload', async () => {
    fetchMock.mockImplementation(async () => jsonResponse(503, {}));
    seedSession();
    render(<AuthProvider><Probe /></AuthProvider>);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId('who')).toHaveTextContent('tester'));
    expect(localStorage.getItem('netpacific_token')).toBe('tok-1');
    expect(redirect).not.toHaveBeenCalled();
  });

  it('neither logout nor expiry wipes ID cards saved only in this browser', async () => {
    await renderSignedIn();
    act(() => { window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT)); });
    expect(localStorage.getItem('savedIdCards')).toBe('[{"id":"card-1"}]');
    act(() => { screen.getByText('logout').click(); });
    expect(localStorage.getItem('savedIdCards')).toBe('[{"id":"card-1"}]');
  });
});
