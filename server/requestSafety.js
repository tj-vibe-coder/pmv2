'use strict';

// Request-body checks shared by every /api write (mounted in server.js after the
// body parsers).
//
// 1. Stored links. Many records keep a link the app later opens or renders
//    (invoice scan_file.onedrive_web_url, project attachments, folder URLs,
//    whiteboard links, receipt webUrl). A `javascript:` or `data:text/html`
//    value there runs script in whoever clicks it, on the app's origin, where
//    the login token lives. Any field whose name ends in url/uri/href/link/src
//    must hold an http(s) link, a relative path, or an inline image.
// 2. Dotted keys. Firestore's update() reads a top-level key with a dot as a
//    nested field path, so `{"awarded.price": 1}` rewrites a field a handler
//    meant to protect by stripping `awarded`. Handlers that spread a request
//    body into update() use stripDottedKeys().

const URL_KEY = /(url|uri|href|link|src)$/i;
const SAFE_INLINE_IMAGE = /^data:image\/(png|jpe?g|webp|gif|heic|heif);base64,/i;
const MAX_DEPTH = 12;

// Browsers ignore leading whitespace/control characters and tabs/newlines
// inside a scheme ("java\tscript:"), so compare the cleaned-up form.
function normalizedScheme(value) {
  const cleaned = String(value).replace(/[\u0000- \u007f-\u009f]/g, '').toLowerCase();
  const m = cleaned.match(/^([a-z][a-z0-9+.-]*):/);
  return m ? { scheme: m[1], cleaned } : { scheme: null, cleaned };
}

function isSafeStoredUrl(value) {
  if (typeof value !== 'string' || value === '') return true;
  const { scheme, cleaned } = normalizedScheme(value);
  if (!scheme) return true; // relative path, plain text, or empty
  if (scheme === 'http' || scheme === 'https' || scheme === 'mailto' || scheme === 'tel') return true;
  if (scheme === 'data') return SAFE_INLINE_IMAGE.test(cleaned);
  return false; // javascript:, vbscript:, file:, blob:, odopen:, ...
}

// Returns the dotted path of the first unsafe link in `body`, or null.
function findUnsafeUrl(body, prefix = '', depth = 0) {
  if (!body || typeof body !== 'object' || depth > MAX_DEPTH) return null;
  for (const [key, value] of Object.entries(body)) {
    const here = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') {
      if (URL_KEY.test(key) && !isSafeStoredUrl(value)) return here;
    } else if (value && typeof value === 'object') {
      const found = findUnsafeUrl(value, here, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function stripDottedKeys(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
  return Object.fromEntries(Object.entries(obj).filter(([key]) => !key.includes('.')));
}

function createUnsafeUrlGuard() {
  return function unsafeUrlGuard(req, res, next) {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    if (!/^\/api(\/|$)/i.test(req.path)) return next();
    const field = findUnsafeUrl(req.body);
    if (field) return res.status(400).json({ success: false, error: `Field "${field}" must be an http(s) link` });
    return next();
  };
}

module.exports = { isSafeStoredUrl, findUnsafeUrl, stripDottedKeys, createUnsafeUrlGuard };
