'use strict';

// Attempt limiter for the public auth routes, kept in Firestore so it holds
// across Cloud Functions instances. One doc per (kind, key):
//   login_throttle/<kind>:<key> = { count, windowStart, lockedUntil }
// `kind` separates policies (login per account, register per address, ...).
// Keys are lower-cased so "Admin" and "admin" share a budget.

const DEFAULT_POLICY = { max: 5, windowMs: 15 * 60 * 1000, lockMs: 15 * 60 * 1000 };

function docId(kind, key) {
  const clean = String(key || '').trim().toLowerCase().replace(/[\/\s]+/g, '_').slice(0, 200) || 'unknown';
  return `${kind}:${clean}`;
}

function createLoginThrottle({ db, collection = 'login_throttle', now = Date.now, policies = {} }) {
  const policyFor = (kind) => ({ ...DEFAULT_POLICY, ...(policies[kind] || {}) });

  // Resolves to { locked, retryAfterMs }. Read-only.
  async function check(kind, key) {
    const snap = await db.collection(collection).doc(docId(kind, key)).get();
    const data = snap.exists ? snap.data() : null;
    const t = now();
    if (data && data.lockedUntil && data.lockedUntil > t) return { locked: true, retryAfterMs: data.lockedUntil - t };
    return { locked: false, retryAfterMs: 0 };
  }

  // Counts one attempt. Resolves to { locked, retryAfterMs } for the state after it.
  async function hit(kind, key) {
    const { max, windowMs, lockMs } = policyFor(kind);
    const ref = db.collection(collection).doc(docId(kind, key));
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const t = now();
      const prev = snap.exists ? snap.data() : {};
      const inWindow = prev.windowStart && t - prev.windowStart < windowMs;
      const count = (inWindow ? Number(prev.count) || 0 : 0) + 1;
      const next = { count, windowStart: inWindow ? prev.windowStart : t, lockedUntil: null, updatedAt: t };
      if (count >= max) next.lockedUntil = t + lockMs;
      tx.set(ref, next);
      return next.lockedUntil ? { locked: true, retryAfterMs: next.lockedUntil - t } : { locked: false, retryAfterMs: 0 };
    });
  }

  // Counts this attempt BEFORE the caller checks a password, in one
  // transaction, and refuses once the budget is used up. Unlike check() + hit(),
  // a burst of parallel requests can't all pass a read made before any of them
  // was counted: at most `max` attempts get through per window. The caller
  // clears the budget after a success.
  // Resolves to { allowed, locked, retryAfterMs }.
  async function reserve(kind, key) {
    const { max, windowMs, lockMs } = policyFor(kind);
    const ref = db.collection(collection).doc(docId(kind, key));
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const t = now();
      const prev = snap.exists ? snap.data() : {};
      if (prev.lockedUntil && prev.lockedUntil > t) return { allowed: false, locked: true, retryAfterMs: prev.lockedUntil - t };
      const inWindow = prev.windowStart && t - prev.windowStart < windowMs;
      const count = (inWindow ? Number(prev.count) || 0 : 0) + 1;
      const next = { count, windowStart: inWindow ? prev.windowStart : t, lockedUntil: null, updatedAt: t };
      if (count >= max) next.lockedUntil = t + lockMs; // this is the last allowed attempt
      tx.set(ref, next);
      return { allowed: true, locked: !!next.lockedUntil, retryAfterMs: next.lockedUntil ? next.lockedUntil - t : 0 };
    });
  }

  async function clear(kind, key) {
    await db.collection(collection).doc(docId(kind, key)).delete();
  }

  return { check, hit, reserve, clear, policyFor };
}

// Client address for the per-address limits.
// Google's front end APPENDS the address it saw to any X-Forwarded-For the
// caller sent, so the leftmost entry is caller-controlled. CLIENT_IP_HOPS says
// how many proxy entries sit to the right of the real client: 0 = the rightmost
// entry is the client (direct Cloud Run), 1 = one proxy in front (e.g. Firebase
// Hosting's CDN). Unset keeps the old leftmost behaviour; the server logs the
// header's shape once so the right value can be read from the logs. The
// per-account limits and the global backstops in server.js don't depend on it.
let loggedShape = false;
function clientAddress(req, hopsSetting = process.env.CLIENT_IP_HOPS) {
  const entries = String((req.headers && req.headers['x-forwarded-for']) || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!loggedShape && entries.length) {
    loggedShape = true;
    console.log(`[throttle] x-forwarded-for has ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}; CLIENT_IP_HOPS=${hopsSetting === undefined ? 'unset' : hopsSetting}`);
  }
  const hops = hopsSetting === undefined || hopsSetting === '' ? null : Number(hopsSetting);
  let picked;
  if (hops === null || !Number.isInteger(hops) || hops < 0) picked = entries[0];
  else picked = entries[Math.max(0, entries.length - 1 - hops)];
  return picked || (req.ip ? String(req.ip) : 'unknown');
}

function retryMinutes(ms) {
  return Math.max(1, Math.ceil(ms / 60000));
}

module.exports = { createLoginThrottle, clientAddress, retryMinutes, docId, DEFAULT_POLICY };
