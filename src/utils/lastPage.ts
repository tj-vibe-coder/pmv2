const LAST_PAGE_KEY = 'pmv2:lastPage';

// Routes that should never be remembered as "the page to resume into" — either
// because they're transient/non-landing (login, a bare scan action) or because
// resuming into them would be a no-op or a loop.
const EXCLUDED_PATHS = ['/', '/login', '/scan'];

// Pages whose query string can ask for an action (the clock page's QR link is
// `/employee/clock?scan=1`). They are remembered as the bare page only, so
// resuming can never replay the action.
const BARE_ONLY_PATHS = ['/employee/clock'];

// Query parameters that ask a page to do something and must never be resumed.
const ACTION_PARAMS = ['scan'];

/**
 * The path that is safe to remember / resume for `path`, or null when it must
 * not be remembered at all. Only same-app relative paths pass (guards against
 * a protocol-relative value such as "//evil.com" ending up in storage).
 */
export function resumablePath(path: unknown): string | null {
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || path.includes('\\')) return null;
  const hashAt = path.indexOf('#');
  const hash = hashAt >= 0 ? path.slice(hashAt) : '';
  const beforeHash = hashAt >= 0 ? path.slice(0, hashAt) : path;
  const queryAt = beforeHash.indexOf('?');
  const pathname = queryAt >= 0 ? beforeHash.slice(0, queryAt) : beforeHash;
  const query = queryAt >= 0 ? beforeHash.slice(queryAt + 1) : '';

  // Routes match without regard to case or a trailing slash, so compare that way.
  const bare = (pathname.length > 1 ? pathname.replace(/\/+$/, '') || '/' : pathname).toLowerCase();
  if (EXCLUDED_PATHS.includes(bare)) return null;
  if (BARE_ONLY_PATHS.includes(bare)) return bare;
  if (!query) return `${pathname}${hash}`;

  let params: URLSearchParams;
  try {
    params = new URLSearchParams(query);
  } catch {
    return pathname;
  }
  const hadAction = ACTION_PARAMS.some((name) => params.has(name));
  if (!hadAction) return `${pathname}?${query}${hash}`;
  ACTION_PARAMS.forEach((name) => params.delete(name));
  const rest = params.toString();
  // Belt and braces: whatever happened above, nothing with `scan=` leaves here.
  if (/(^|&)scan=/i.test(rest)) return pathname;
  return `${pathname}${rest ? `?${rest}` : ''}${hash}`;
}

export function saveLastPage(path: string): void {
  const safe = resumablePath(path);
  if (!safe) return;
  try { localStorage.setItem(LAST_PAGE_KEY, safe); } catch { /* storage unavailable (private mode, quota) */ }
}

export function getLastPage(): string | null {
  let path: string | null;
  try { path = localStorage.getItem(LAST_PAGE_KEY); } catch { return null; }
  // Re-checked on the way out too: a value saved by an older build (or put
  // there by hand) may still carry `?scan=1`.
  return resumablePath(path);
}

export function clearLastPage(): void {
  try { localStorage.removeItem(LAST_PAGE_KEY); } catch { /* ignore */ }
}
