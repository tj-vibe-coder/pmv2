/**
 * Guards for opening URLs that come from stored/API data (OneDrive webUrls,
 * project folder links, attachment links). A stored `javascript:` or `data:`
 * URL handed to window.open would run script in this origin, so only absolute
 * http(s) URLs are allowed.
 */
export function isSafeExternalUrl(url: unknown): url is string {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  // Absolute URLs only: no relative paths, no protocol-relative `//host`.
  // Browsers strip tabs/newlines and treat `\` as `/`, so reject those too.
  if (!/^https?:\/\//i.test(trimmed)) return false;
  if (/[\s\\]/.test(trimmed.slice(0, 10))) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  return !!parsed.hostname;
}

/**
 * A stored URL made safe for an `href`: the URL itself when it is an absolute
 * http(s) link, otherwise `undefined` (so the element renders with no link at
 * all). Use it wherever a link target comes from the API or from storage —
 * React does not block a `javascript:` URL in `href`, and a click on one would
 * run script in this origin.
 *
 * Links built this way should also carry
 * `target="_blank" rel="noopener noreferrer"`.
 */
export function safeHref(url: unknown): string | undefined {
  return isSafeExternalUrl(url) ? url.trim() : undefined;
}

/** Opens a stored URL in a new tab, or does nothing if it is not plain http(s). */
export function safeOpen(url: unknown): void {
  if (!isSafeExternalUrl(url)) {
    // eslint-disable-next-line no-console
    console.warn('[safeOpen] Blocked opening an unsafe URL', typeof url === 'string' ? url.slice(0, 80) : url);
    return;
  }
  window.open(url.trim(), '_blank', 'noopener,noreferrer');
}
