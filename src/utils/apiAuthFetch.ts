import { API_BASE } from '../config/api';

const TOKEN_KEY = 'netpacific_token';

// True only for this app's own API (same origin, or the dev API host) — the
// token must never be attached to Graph, Gemini or any other third party.
export function isOwnApiUrl(rawUrl: string, pageHref: string = window.location.href, apiBase: string = API_BASE): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl, pageHref);
  } catch {
    return false;
  }
  const pageOrigin = new URL(pageHref).origin;
  const apiOrigin = apiBase ? new URL(apiBase, pageHref).origin : pageOrigin;
  if (url.origin !== pageOrigin && url.origin !== apiOrigin) return false;
  return /^\/api(\/|$)/i.test(url.pathname);
}

const USER_KEY = 'netpacific_user';

/** Fired on window after a 401 cleared the saved session (AuthContext listens). */
export const SESSION_EXPIRED_EVENT = 'netpacific:session-expired';

function readToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null; // storage blocked
  }
}

/**
 * A 401 from our API means the token that was sent is no longer valid (the
 * server answers 403, not 401, for "logged in but not allowed here", including
 * phone-scanner sessions outside their routes). Clear the saved session — but
 * only if the request carried the token that is still saved, so a stale
 * request, a login attempt, or a call made with some other token never logs
 * out a newer session.
 */
export function handleUnauthorizedResponse(rawUrl: string, sentAuthorization: string | null): boolean {
  let path = '';
  try {
    path = new URL(rawUrl, window.location.href).pathname;
  } catch {
    return false;
  }
  if (/^\/api\/auth\/login\/?$/i.test(path)) return false;
  const stored = readToken();
  if (!stored || sentAuthorization !== `Bearer ${stored}`) return false;
  try {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
  } catch {
    return false;
  }
  window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
  return true;
}

/**
 * The server requires a login on every /api route. Most pages send their own
 * Authorization header, but some fetches never did (they relied on routes that
 * used to be open), so this adds the saved token to any API request that lacks
 * one. A header a caller sets explicitly always wins. A 401 answer to the saved
 * token clears the session (see handleUnauthorizedResponse).
 */
export function installApiAuthFetch(): void {
  const nativeFetch = window.fetch.bind(window);
  window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!isOwnApiUrl(url)) return nativeFetch(input, init);
    const token = readToken();
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    let request: Promise<Response>;
    if (!token || headers.has('Authorization')) {
      request = nativeFetch(input, init);
    } else {
      headers.set('Authorization', `Bearer ${token}`);
      request = nativeFetch(input, { ...init, headers });
    }
    const sentAuthorization = headers.get('Authorization');
    return request.then((res) => {
      if (res.status === 401) handleUnauthorizedResponse(url, sentAuthorization);
      return res;
    });
  };
}
