require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');
const { createProductHistoryRouter } = require('./server/calcsheetProductHistoryRouter');
const { validateQuotationPurchaseTiming } = require('./server/calcsheetPurchaseTiming');
const { resolveActiFronting } = require('./server/actiFronting');
const { loadAiAssistConfig } = require('./server/aiAssist/config');
const { createAiAssistRouter } = require('./server/aiAssist/router');
const { createToolRegistry: createAiAssistToolRegistry } = require('./server/aiAssist/tools');
const { buildTextSystemInstruction } = require('./server/aiAssist/prompt');
const { createAssistChatClient } = require('./server/aiAssist/providers');
const { GoogleGenAI: AiAssistGoogleGenAI } = require('@google/genai');
const { createFinanceTraceRouter } = require('./server/financeTraceRouter');
const { createBackupsRouter } = require('./server/backups/router');
const { createSoaRouter } = require('./server/soa/soaRouter');
const { createBlsRouter } = require('./server/bls/blsRouter');
const { createApiAccessGate, PUBLIC_ROUTES, routeMatches, normalizeApiPath } = require('./server/apiAccess');
const { createUnsafeUrlGuard, stripDottedKeys } = require('./server/requestSafety');
const agentAccess = require('./server/agentAccess');
const { hashPassword, verifyPassword, isHashed } = require('./server/passwords');
const { createLoginThrottle, clientAddress, retryMinutes } = require('./server/loginThrottle');
const { createChangePasswordHandler } = require('./server/changePassword');

// Production = Cloud Functions (K_SERVICE) or an explicit NODE_ENV; everything
// else is a dev machine.
const IS_PRODUCTION = process.env.NODE_ENV === 'production' || !!process.env.K_SERVICE;

const app = express();
const PORT = process.env.PORT || 3001;

const ALLOWED_ORIGINS = [
  'https://pm.iocontroltech.com',
  'https://pmv2-851ae.web.app',
  'https://pmv2-851ae.firebaseapp.com',
];
app.use(cors({
  origin: (origin, callback) => {
    if (!origin || ALLOWED_ORIGINS.includes(origin)) return callback(null, true);
    // Dev only: allow localhost and private-LAN origins so you can test from a phone/other device on the same network.
    if (!IS_PRODUCTION &&
        /^http:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+):\d+$/.test(origin)) {
      return callback(null, true);
    }
    // Not allowed: answer without CORS headers so the browser blocks it, rather
    // than throwing (which turned every such request into a 500). Non-browser
    // callers still have to pass the /api login gate below.
    callback(null, false);
  },
  credentials: true,
}));
// Every /api route requires an approved user unless server/apiAccess.js lists it
// as public. Keep this above all routes (server/apiAccess.test.js checks). It
// runs before the body parsers (it only reads headers), so an anonymous caller
// can't make the function buffer a 50 MB body before being turned away.
app.use(createApiAccessGate({ getCurrentUser, isActiveUser }));
// Public routes (login, register, ...) only ever carry a few fields.
const smallJson = express.json({ limit: '64kb' });
const largeJson = express.json({ limit: '50mb' });
const smallForm = express.urlencoded({ extended: true, limit: '64kb' });
const largeForm = express.urlencoded({ extended: true, limit: '50mb' });
const isPublicApiRequest = (req) => routeMatches(PUBLIC_ROUTES, req.method, normalizeApiPath(req.path));
// Only /api requests have bodies worth reading (the gate above has already
// vetted those); anything else is never parsed, so a large anonymous POST to
// some other path costs nothing. (On Cloud Functions the platform itself reads
// the request body first, up to its own ~32 MB limit — that part can't be
// changed from here.)
const isApiPath = (req) => /^\/api(\/|$)/i.test(req.path);
const pickParser = (small, large) => (req, res, next) => {
  if (!isApiPath(req)) return next();
  return (isPublicApiRequest(req) ? small : large)(req, res, next);
};
app.use(pickParser(smallJson, largeJson));
app.use(pickParser(smallForm, largeForm));
// Links stored in any record must be http(s) (see server/requestSafety.js).
app.use(createUnsafeUrlGuard());

// Initialize Firebase Admin (Firestore)
const admin = require('firebase-admin');
if (!admin.apps.length) {
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
  } else {
    admin.initializeApp();
  }
}
const db = admin.firestore();
const FieldValue = admin.firestore.FieldValue;

// Attempt limits on the public auth routes (see server/loginThrottle.js). The
// per-address budgets are generous because the office shares one address.
const loginThrottle = createLoginThrottle({
  db,
  policies: {
    login: { max: 5, windowMs: 15 * 60 * 1000, lockMs: 15 * 60 * 1000 },
    // A browser that has signed in to this account before (see knownLoginDevice).
    'login-device': { max: 5, windowMs: 15 * 60 * 1000, lockMs: 15 * 60 * 1000 },
    'login-ip': { max: 30, windowMs: 15 * 60 * 1000, lockMs: 15 * 60 * 1000 },
    // max counts the attempt that gets refused, so these allow 5 per hour.
    register: { max: 6, windowMs: 60 * 60 * 1000, lockMs: 60 * 60 * 1000 },
    forgot: { max: 6, windowMs: 60 * 60 * 1000, lockMs: 60 * 60 * 1000 },
    // Company-wide backstops, keyed on 'all': they hold even when the address
    // is spoofed (see clientAddress / CLIENT_IP_HOPS). A real team of five never
    // comes near them; hitting one only delays sign-ups / reset requests.
    'register-all': { max: 30, windowMs: 60 * 60 * 1000, lockMs: 30 * 60 * 1000 },
    'forgot-all': { max: 30, windowMs: 60 * 60 * 1000, lockMs: 30 * 60 * 1000 },
    // Project numbers taken from the shared counter, per signed-in user.
    counter: { max: 60, windowMs: 60 * 60 * 1000, lockMs: 15 * 60 * 1000 },
    // Paid Gemini calls (receipt parse / crop detect), per signed-in user.
    'ai-receipt': { max: 300, windowMs: 60 * 60 * 1000, lockMs: 30 * 60 * 1000 },
  },
});
const tooManyAttempts = (ms) => {
  const m = retryMinutes(ms);
  return `Too many attempts. Try again in ${m} minute${m === 1 ? '' : 's'}.`;
};

console.log('Connected to Firebase Firestore');
// Accounts are created only through /api/auth/register or the superadmin user
// management screen — there is no startup seed.
if (require.main === module) {
  startServer();
}

async function syncOperationsStatusToCalcsheet(mainProjectId, projectData) {
  const calcsheetProjectId = projectData?.calcsheet_project_id;
  if (!calcsheetProjectId) return;
  try {
    const now = new Date().toISOString();
    const ref = db.collection('calcsheet_projects').doc(String(calcsheetProjectId));
    const doc = await ref.get();
    if (!doc.exists) return;
    await ref.update({
      mainProjectId: String(mainProjectId),
      mainProjectStatus: projectData.project_status || '',
      mainProjectProgressPercent: Number(projectData.actual_site_progress_percent || 0),
      mainProjectCompletionDate: projectData.completion_date || null,
      mainProjectStatusSyncedAt: now,
    });
  } catch (err) {
    console.error('[projects] failed to sync operations status to calcsheet:', {
      mainProjectId,
      calcsheetProjectId: projectData?.calcsheet_project_id,
      err: err && err.message,
    });
  }
}

function stripUndefinedFields(obj) {
  return Object.fromEntries(Object.entries(obj || {}).filter(([, value]) => value !== undefined));
}

function primaryClientContact(client) {
  const contacts = Array.isArray(client?.contacts) ? client.contacts : [];
  return contacts.find((c) => c.isPrimary) || contacts[0] || null;
}

// Login sessions live in `auth_sessions`, doc id = SHA-256 of the bearer token
// (see sessionDocId below). The token is a crypto-random 256-bit value the
// server generates (see mintAuthSession) and can look up but never has to decode. This replaces an earlier scheme where
// the token was an unsigned base64(userId:username:timestamp) string that
// anyone who learned/guessed a user's Firestore doc id could forge by hand,
// with no expiry ever enforced. See docs/agent/PROJECT_STATE.md 2026-08-17.
const AUTH_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days, absolute
// Sessions minted before this version are refused. Bumping it logs everyone out
// once (done for v2 after the 2026-10 audit: full backups had carried live tokens;
// v3 on 2026-12-16 when session docs started to be keyed by the token's hash).
const AUTH_SESSION_VERSION = 3;

// Session docs (auth_sessions, scanner_sessions) are keyed by the SHA-256 of the
// bearer token, never the token itself, so anyone who can read Firestore (the
// console, an export, a backup) still can't sign in as a user. Same idea as the
// agent keys in server/agentAccess.js.
function sessionDocId(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

async function mintAuthSession(userId, username) {
  const token = crypto.randomBytes(32).toString('hex');
  await db.collection('auth_sessions').doc(sessionDocId(token)).set({
    userId,
    username,
    v: AUTH_SESSION_VERSION,
    createdAt: Date.now(),
    expiresAt: Date.now() + AUTH_SESSION_TTL_MS,
  });
  return token;
}

// Ends every login and phone-scanner session of a user, except the caller's own
// `keepToken` (so a superadmin editing their own account isn't logged out).
// Used when a password, role or approval changes, or the user is deleted.
async function revokeUserSessions(userId, keepToken) {
  for (const collection of ['auth_sessions', 'scanner_sessions']) {
    const snap = await db.collection(collection).where('userId', '==', String(userId)).get();
    const keepId = keepToken ? sessionDocId(keepToken) : null;
    const refs = snap.docs.filter((d) => d.id !== keepId).map((d) => d.ref);
    for (let i = 0; i < refs.length; i += 500) {
      const batch = db.batch();
      refs.slice(i, i + 500).forEach((ref) => batch.delete(ref));
      await batch.commit();
    }
  }
  // A phone-pairing code not yet used would still mint a scanner session.
  try {
    const pairings = await db.collection('qr_pairings').where('userId', '==', String(userId)).get();
    await Promise.all(pairings.docs.map((d) => d.ref.delete()));
  } catch (e) {
    console.error('Could not clear phone pairings:', e.message);
  }
}

function bearerToken(req) {
  const authHeader = req.headers.authorization;
  return authHeader && authHeader.startsWith('Bearer ') ? authHeader.substring(7) : null;
}

// Helper: get current user from Bearer token. Resolved once per request — the
// /api access gate and the route handler share the lookup.
function getCurrentUser(req) {
  if (!req._currentUserPromise) req._currentUserPromise = lookupCurrentUser(req);
  return req._currentUserPromise;
}

async function lookupCurrentUser(req) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.substring(7);
  try {
    // Agent API keys ('agk_'): limited to AGENT_ROUTES by the /api gate.
    if (agentAccess.isAgentKey(token)) return await agentAccess.lookupAgentKey(db, token);
    // Scanner (QR-paired) sessions use 'scan_'-prefixed tokens; everything
    // else is a login session minted by mintAuthSession.
    if (token.startsWith('scan_')) {
      const sessSnap = await db.collection('scanner_sessions').doc(sessionDocId(token)).get();
      if (!sessSnap.exists) return null;
      const sess = sessSnap.data();
      if (!sess || Date.now() > sess.expiresAt) return null;
      const su = await db.collection('users').doc(sess.userId).get();
      if (!su.exists) return null;
      // The document's own id always wins over a stored `id` field.
      const scanner = { ...su.data(), id: su.id, scannerScope: true };
      delete scanner.agentScope; // set only by lookupAgentKey, never from a stored field
      return scanner;
    }
    const sessSnap = await db.collection('auth_sessions').doc(sessionDocId(token)).get();
    if (!sessSnap.exists) return null;
    const sess = sessSnap.data();
    if (!sess || Date.now() > sess.expiresAt || (sess.v || 1) < AUTH_SESSION_VERSION) return null;
    const userDoc = await db.collection('users').doc(sess.userId).get();
    if (!userDoc.exists) return null;
    // The document's own id always wins over a stored `id` field, and the
    // scope flags are set only by the token type, never from stored fields.
    const found = { ...userDoc.data(), id: userDoc.id };
    delete found.agentScope; delete found.scannerScope;
    return found;
  } catch (e) {
    return null;
  }
}

// Liquidation form numbers (LQ<YY>-<###>-<INITIALS>) are assigned on submit by
// server/liquidationFormNo.js; see the header there for why.
const liqFormNo = require('./server/liquidationFormNo');
const liqFormYy = () => phYearMonth(new Date()).slice(0, 2);
const previewLiquidationFormNo = (user) => liqFormNo.previewLiquidationFormNo(db, user, liqFormYy());
const allocateLiquidationFormNo = (user) => liqFormNo.allocateLiquidationFormNo(db, user, liqFormYy());

// Graph calls relabelReceipts needs to move draft-time receipts into the folder
// for the number assigned on submit.
async function liquidationReceiptGraph() {
  const token = await getGraphAppToken();
  const driveId = await resolveCorporateDriveId(token);
  const base = `https://graph.microsoft.com/v1.0/drives/${driveId}/items`;
  const call = async (url, opts = {}) => {
    const resp = await fetch(url, { ...opts, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' } });
    if (resp.status === 204) return null;
    const body = await resp.json().catch(() => ({}));
    if (!resp.ok) throw Object.assign(new Error(JSON.stringify(body)), { status: resp.status });
    return body;
  };
  return {
    // Receipt ids come from the submitted form, so only ever move/rename items
    // that live under Liquidation Receipts (relabelReceipts counts a refusal as
    // a failed move and leaves the receipt where it is).
    async getItem(id) {
      const item = await call(`${base}/${encodeURIComponent(id)}`);
      const p = item && item.parentReference && typeof item.parentReference.path === 'string' ? item.parentReference.path : '';
      let relative = p.slice(p.indexOf('root:') + 'root:'.length);
      try { relative = decodeURIComponent(relative); } catch (_) { /* keep as-is */ }
      if (p.indexOf('root:') === -1 || relative.split('/').filter(Boolean)[0] !== 'Liquidation Receipts') {
        throw new Error('receipt is not under Liquidation Receipts');
      }
      return item;
    },
    updateItem: (id, patch) => call(`${base}/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
    async ensureSiblingFolder(folderId, name) {
      const folder = await call(`${base}/${encodeURIComponent(folderId)}`);
      const yearId = folder.parentReference.id;
      try {
        return (await call(`${base}/${encodeURIComponent(yearId)}:/${encodeURIComponent(name)}`)).id;
      } catch (err) {
        if (err.status !== 404) throw err;
        return (await call(`${base}/${encodeURIComponent(yearId)}/children`, { method: 'POST', body: JSON.stringify({ name, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' }) })).id;
      }
    },
    async deleteFolderIfEmpty(folderId) {
      const folder = await call(`${base}/${encodeURIComponent(folderId)}`);
      if (folder.folder && folder.folder.childCount === 0) await call(`${base}/${encodeURIComponent(folderId)}`, { method: 'DELETE' });
    },
  };
}

// Best-effort: a Graph failure leaves the receipts where they were (links still work).
async function relabelLiquidationReceipts(receipts, provisionalNo, formNo) {
  const oldNo = String(provisionalNo || '').trim() || 'draft';
  if (!receipts.some(r => r && r.oneDriveId) || oldNo === formNo) return receipts;
  try {
    const result = await liqFormNo.relabelReceipts(receipts, oldNo, formNo, await liquidationReceiptGraph());
    if (result.failed) console.warn(`[liquidation] ${result.failed} receipt(s) not moved from ${oldNo} to ${formNo}`);
    return result.receipts;
  } catch (err) {
    console.warn(`[liquidation] receipt relabel ${oldNo} -> ${formNo} skipped:`, err.message);
    return receipts;
  }
}

// The folder key a browser sends with a submit is only a preview. If it is the
// real number of another submitted liquidation, moving "its" receipts would
// move that form's files — so the move is skipped for such a key.
async function isOtherLiquidationFormNo(provisionalNo, ownId) {
  const no = String(provisionalNo || '').trim();
  if (!no) return false;
  const snap = await db.collection('liquidations').where('form_no', '==', no).limit(2).get();
  return snap.docs.some((d) => d.id !== ownId && (d.data() || {}).status === 'submitted');
}

function isActiveUser(user) {
  if (!user) return false;
  return user.role === 'superadmin' || user.approved === 1 || user.approved === true;
}

async function requireActiveUser(req, res) {
  const user = await getCurrentUser(req);
  if (!user || !isActiveUser(user)) {
    res.status(401).json({ error: 'Unauthorized' });
    return null;
  }
  return user;
}

// ========== MICROSOFT GRAPH APP-ONLY (CLIENT CREDENTIALS) HELPER ==========
// Server-side OneDrive/Graph access using app-only auth (no signed-in user).
// Used by the receipt-scanning feature to read the corporate proposal drive.
let graphTokenCache = null; // { token, expiresAt }

async function getGraphAppToken() {
  if (graphTokenCache && Date.now() < graphTokenCache.expiresAt) {
    return graphTokenCache.token;
  }
  const tenantId = process.env.ONEDRIVE_TENANT_ID;
  const clientId = process.env.ONEDRIVE_CLIENT_ID;
  const clientSecret = process.env.ONEDRIVE_CLIENT_SECRET;
  const driveOwner = process.env.ONEDRIVE_DRIVE_OWNER;
  if (!tenantId) throw new Error('OneDrive not configured: ONEDRIVE_TENANT_ID');
  if (!clientId) throw new Error('OneDrive not configured: ONEDRIVE_CLIENT_ID');
  if (!clientSecret) throw new Error('OneDrive not configured: ONEDRIVE_CLIENT_SECRET');
  if (!driveOwner) throw new Error('OneDrive not configured: ONEDRIVE_DRIVE_OWNER');

  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: clientId,
    client_secret: clientSecret,
    scope: 'https://graph.microsoft.com/.default',
  });
  const resp = await fetch(`https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error('Graph token error: ' + text);
  }
  const json = await resp.json();
  graphTokenCache = {
    token: json.access_token,
    expiresAt: Date.now() + (json.expires_in - 60) * 1000,
  };
  return graphTokenCache.token;
}

async function resolveCorporateDriveId(token) {
  const owner = process.env.ONEDRIVE_DRIVE_OWNER;
  const resp = await fetch(
    `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(owner)}/drive`,
    { headers: { Authorization: 'Bearer ' + token } }
  );
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(text);
  }
  const body = await resp.json();
  // Remember the drive's own web host: a stored shortcut may only point there.
  try { if (body.webUrl) corporateDriveHost = new URL(body.webUrl).hostname.toLowerCase(); } catch (_) { /* keep the last known host */ }
  return body.id;
}
let corporateDriveHost = '';

// ========== AUTH ROUTES ==========

function userResponse(id, user) {
  return {
    id,
    username: user.username,
    email: user.email,
    role: user.role,
    approved: user.approved ? 1 : 0,
    full_name: user.full_name || null,
    designation: user.designation || null,
    contact_number: user.contact_number || null,
    project_monitoring: !!user.project_monitoring,
    created_at: user.created_at,
    updated_at: user.updated_at,
  };
}

let dummyHashPromise = null;
const dummyPasswordHash = () => {
  if (!dummyHashPromise) {
    dummyHashPromise = hashPassword(crypto.randomBytes(16).toString('hex'));
    // A failed hash must not be remembered, or every unknown username would error from then on.
    dummyHashPromise.catch(() => { dummyHashPromise = null; });
  }
  return dummyHashPromise;
};

// Five wrong passwords lock an account for 15 minutes, which also lets anyone
// who knows a username keep its owner out. So a browser that has signed in to
// the account before gets a token and its own attempt budget: guesses made
// elsewhere lock everyone except the devices the owner actually uses. The
// token is not a credential — it only picks which budget an attempt uses.
const loginDeviceId = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
async function knownLoginDevice(token, username) {
  if (typeof token !== 'string' || !/^[a-f0-9]{48}$/.test(token)) return null;
  const id = loginDeviceId(token);
  const snap = await db.collection('login_devices').doc(id).get();
  return snap.exists && String((snap.data() || {}).username || '') === String(username).trim().toLowerCase() ? id : null;
}

app.post('/api/auth/login', async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.json({ success: false, error: 'Username and password are required' });
  if (typeof username !== 'string' || typeof password !== 'string' || username.length > 200 || password.length > 1000) {
    return res.json({ success: false, error: 'Invalid credentials' });
  }
  const address = clientAddress(req);
  try {
    const deviceId = await knownLoginDevice(req.body.device_token, username);
    const userBudget = deviceId ? ['login-device', deviceId] : ['login', username];
    // Every attempt is counted BEFORE the password is checked, in a transaction
    // (loginThrottle.reserve), so a burst of parallel requests gets at most the
    // allowed number of guesses. Locked accounts/addresses get no check at all.
    const [byUser, byAddress] = await Promise.all([
      loginThrottle.reserve(userBudget[0], userBudget[1]),
      loginThrottle.reserve('login-ip', address),
    ]);
    const refused = !byUser.allowed ? byUser : !byAddress.allowed ? byAddress : null;
    if (refused) return res.status(429).json({ success: false, error: tooManyAttempts(refused.retryAfterMs) });

    const snap = await db.collection('users').where('username', '==', String(username)).get();
    // An unknown username still costs one password hash, so response time
    // doesn't reveal which usernames exist.
    if (snap.empty) await verifyPassword(String(password), await dummyPasswordHash());
    const checked = await Promise.all(snap.docs.map(async (doc) => {
      const data = doc.data();
      const result = await verifyPassword(String(password), data.password_hash);
      // An old-format record is compared without the slow hash: spend the same
      // time on a miss, so the reply's speed doesn't single those accounts out.
      if (!result.ok && !isHashed(data.password_hash)) await verifyPassword(String(password), await dummyPasswordHash());
      return { doc, data, ...result };
    }));
    const candidates = checked
      .filter((entry) => entry.ok)
      .sort((a, b) => {
        const aActive = isActiveUser(a.data) ? 1 : 0;
        const bActive = isActiveUser(b.data) ? 1 : 0;
        if (aActive !== bActive) return bActive - aActive;
        const aUpdated = Number(a.data.updated_at || a.data.created_at || 0);
        const bUpdated = Number(b.data.updated_at || b.data.created_at || 0);
        return bUpdated - aUpdated;
      });
    if (candidates.length === 0) {
      // Unknown username and wrong password count the same (already counted
      // above), so the reply can't be used to tell which usernames exist.
      const hitLock = byUser.locked ? byUser : byAddress.locked ? byAddress : null;
      if (hitLock) return res.status(429).json({ success: false, error: tooManyAttempts(hitLock.retryAfterMs) });
      return res.json({ success: false, error: 'Invalid credentials' });
    }
    const { doc: userDoc, data: user, needsUpgrade } = candidates[0];
    const approved = user.approved === 1 || user.approved === true;
    if (!approved && user.role !== 'superadmin') return res.json({ success: false, error: 'Account pending approval. Contact an administrator.' });
    if (needsUpgrade) {
      // Legacy base64 record: rewrite as a real hash now that we hold the
      // plaintext. updated_at is left alone so duplicate-username ordering
      // (see CLAUDE.md follow-up #12) doesn't change.
      try {
        await userDoc.ref.update({ password_hash: await hashPassword(String(password)) });
      } catch (e) {
        console.error(`Password hash upgrade failed for ${user.username}:`, e.message);
      }
    }
    // Only this account's (or device's) count is cleared: the address budget
    // stays, so one valid login can't be used to reset it for guessing others.
    await loginThrottle.clear(userBudget[0], userBudget[1]);
    const token = await mintAuthSession(userDoc.id, user.username);
    let deviceToken;
    if (!deviceId) {
      deviceToken = crypto.randomBytes(24).toString('hex');
      await db.collection('login_devices').doc(loginDeviceId(deviceToken))
        .set({ username: String(user.username || username).trim().toLowerCase(), user_id: userDoc.id, created_at: Date.now() })
        .catch(() => { deviceToken = undefined; });
    }
    res.json({ success: true, user: userResponse(userDoc.id, user), token, ...(deviceToken ? { device_token: deviceToken } : {}) });
  } catch (err) {
    console.error('Database error during login:', err);
    res.json({ success: false, error: 'Database error' });
  }
});

app.post('/api/auth/logout', async (req, res) => {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.substring(7);
    // Best-effort revocation of the login or phone-scanner session; never let
    // a delete failure block the client from logging out locally. (Agent keys
    // are revoked from their own page.)
    if (!agentAccess.isAgentKey(token)) {
      try {
        await db.collection(token.startsWith('scan_') ? 'scanner_sessions' : 'auth_sessions').doc(sessionDocId(token)).delete();
      } catch (e) {
        console.error('Error revoking session on logout:', e.message);
      }
    }
  }
  res.json({ success: true });
});

// Passwords set anywhere (register, admin create/edit, reset) need this length;
// change-password uses the same rule (server/changePassword.js).
const MIN_PASSWORD_LENGTH = 8;
const PASSWORD_TOO_SHORT = `Password must be at least ${MIN_PASSWORD_LENGTH} characters long`;

// Usernames and emails are unique regardless of case, so "tjc" can't sit next to
// "TJC" (allow-lists such as AI Assist compare upper-cased usernames). Firestore
// has no case-insensitive query and `users` is small, so compare in memory.
async function findUserConflict({ username, email, excludeId = null }) {
  const norm = (v) => String(v || '').trim().toLowerCase();
  const wantUser = username !== undefined ? norm(username) : null;
  const wantEmail = email !== undefined ? norm(email) : null;
  const snap = await db.collection('users').select('username', 'email').get();
  for (const doc of snap.docs) {
    if (excludeId && doc.id === excludeId) continue;
    const d = doc.data();
    if (wantUser && norm(d.username) === wantUser) return 'username';
    if (wantEmail && norm(d.email) === wantEmail) return 'email';
  }
  return null;
}

app.post('/api/auth/register', async (req, res) => {
  const body = req.body || {};
  const username = typeof body.username === 'string' ? body.username.trim() : '';
  const email = typeof body.email === 'string' ? body.email.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  const role = body.role === undefined ? 'user' : body.role;
  if (!username || !email || !password) return res.json({ success: false, error: 'Username, email, and password are required' });
  if (password.length < MIN_PASSWORD_LENGTH) return res.json({ success: false, error: PASSWORD_TOO_SHORT });
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(email)) return res.json({ success: false, error: 'Please enter a valid email address' });
  if (!['user', 'viewer'].includes(role)) return res.json({ success: false, error: 'Invalid role specified' });
  try {
    for (const [kind, key] of [['register', clientAddress(req)], ['register-all', 'all']]) {
      const budget = await loginThrottle.hit(kind, key);
      if (budget.locked) return res.status(429).json({ success: false, error: tooManyAttempts(budget.retryAfterMs) });
    }
    if (await findUserConflict({ username, email })) return res.json({ success: false, error: 'Username or email already exists' });
    const passwordHash = await hashPassword(String(password));
    const createdAt = Math.floor(Date.now() / 1000);
    const ref = await db.collection('users').add({ username, email, password_hash: passwordHash, role, approved: 0, full_name: null, designation: null, contact_number: null, created_at: createdAt, updated_at: createdAt });
    console.log(`New user registered: ${username} (${email}) with role: ${role} (pending approval)`);
    res.json({ success: true, message: 'Account created. You will be able to log in after an administrator approves your account.', user: { id: ref.id, username, email, role, approved: 0, created_at: createdAt } });
  } catch (err) {
    console.error('Error creating user:', err);
    res.json({ success: false, error: 'Failed to create user account' });
  }
});

app.get('/api/auth/me', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user || !isActiveUser(user)) return res.status(401).json({ success: false, error: 'Invalid token' });
  res.json({ success: true, user: userResponse(user.id, user) });
});

// Public: a user who can't sign in asks a superadmin to reset their password.
// There is no email channel, so this just files an in-app request that admins
// action from the User Approvals page. The response is deliberately generic so
// it can't be used to probe which usernames/emails exist.
app.post('/api/auth/forgot-password', async (req, res) => {
  const identifier = String((req.body && req.body.identifier) || '').trim();
  const generic = { success: true, message: 'If that account exists, an administrator has been notified to reset your password.' };
  if (!identifier) return res.status(400).json({ success: false, error: 'Enter your username or email.' });
  try {
    for (const [kind, key] of [['forgot', clientAddress(req)], ['forgot-all', 'all']]) {
      const budget = await loginThrottle.hit(kind, key);
      if (budget.locked) return res.status(429).json({ success: false, error: tooManyAttempts(budget.retryAfterMs) });
    }
    let snap = await db.collection('users').where('username', '==', identifier).limit(1).get();
    if (snap.empty) snap = await db.collection('users').where('email', '==', identifier).limit(1).get();
    if (snap.empty) return res.json(generic); // unknown account — say nothing
    const userDoc = snap.docs[0];
    const u = userDoc.data();
    const now = Math.floor(Date.now() / 1000);
    // Coalesce repeat requests: bump the existing pending one instead of piling up.
    const existing = await db.collection('password_reset_requests')
      .where('user_id', '==', userDoc.id).where('status', '==', 'pending').limit(1).get();
    if (!existing.empty) {
      await existing.docs[0].ref.update({ requested_at: now, request_count: FieldValue.increment(1) });
    } else {
      await db.collection('password_reset_requests').add({
        user_id: userDoc.id, username: u.username || '', email: u.email || '',
        status: 'pending', requested_at: now, request_count: 1, resolved_by: null, resolved_at: null,
      });
    }
    console.log(`Password reset requested for ${u.username}`);
    res.json(generic);
  } catch (err) {
    console.error('Error creating password reset request:', err);
    res.json(generic); // never leak details on the public endpoint
  }
});

// Signed-in user changes their own password (see server/changePassword.js).
app.post('/api/auth/change-password', createChangePasswordHandler({
  db, getCurrentUser, verifyPassword, hashPassword, revokeUserSessions, bearerToken, loginThrottle, tooManyAttempts,
}));

// ========== USERS ROUTES ==========
const usersRouter = express.Router();

async function listAllUsers(req, res) {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  if (user.role !== 'superadmin') return res.status(403).json({ success: false, error: 'Superadmin only' });
  try {
    const snap = await db.collection('users').get();
    const users = snap.docs.map(doc => userResponse(doc.id, doc.data())).sort((a, b) => (a.created_at || 0) - (b.created_at || 0));
    res.json({ success: true, users });
  } catch (err) {
    console.error('Error fetching users:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
}
app.get('/api/users', listAllUsers);
usersRouter.get('/', listAllUsers);

// Superadmin-only direct create — unlike /api/auth/register (self-service,
// role limited to user/viewer, always starts unapproved), this can set any
// role and is approved=1 immediately so the account is usable right away.
usersRouter.post('/', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  if (user.role !== 'superadmin') return res.status(403).json({ success: false, error: 'Superadmin only' });
  const { username, email, password, full_name, designation, contact_number, role = 'user', approved = 1 } = req.body;
  const nextUsername = String(username || '').trim();
  const nextEmail = String(email || '').trim();
  const nextPassword = String(password || '');
  if (!nextUsername) return res.status(400).json({ success: false, error: 'Username is required' });
  if (!nextEmail) return res.status(400).json({ success: false, error: 'Email is required' });
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(nextEmail)) return res.status(400).json({ success: false, error: 'Please enter a valid email address' });
  if (nextPassword.length < MIN_PASSWORD_LENGTH) return res.status(400).json({ success: false, error: PASSWORD_TOO_SHORT });
  if (!['superadmin', 'admin', 'user', 'viewer', 'tax_filer'].includes(role)) return res.status(400).json({ success: false, error: 'Invalid role specified' });
  try {
    const conflict = await findUserConflict({ username: nextUsername, email: nextEmail });
    if (conflict === 'username') return res.status(409).json({ success: false, error: 'Username already exists' });
    if (conflict === 'email') return res.status(409).json({ success: false, error: 'Email already exists' });
    const passwordHash = await hashPassword(nextPassword);
    const now = Math.floor(Date.now() / 1000);
    const ref = await db.collection('users').add({
      username: nextUsername,
      email: nextEmail,
      password_hash: passwordHash,
      role,
      approved: approved ? 1 : 0,
      full_name: full_name ? String(full_name).trim() : null,
      designation: designation ? String(designation).trim() : null,
      contact_number: contact_number ? String(contact_number).trim() : null,
      created_at: now,
      updated_at: now,
    });
    console.log(`User ${nextUsername} created by superadmin ${user.username} with role: ${role}`);
    const doc = await ref.get();
    res.status(201).json({ success: true, message: 'User created', user: userResponse(doc.id, doc.data()) });
  } catch (err) {
    console.error('Error creating user:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

usersRouter.get('/staff-contacts', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  try {
    const snap = await db.collection('users').where('approved', '==', 1).get();
    const contacts = snap.docs
      .map((doc) => {
        const d = doc.data();
        return {
          id: doc.id,
          username: d.username || '',
          full_name: d.full_name || '',
          designation: d.designation || '',
          email: d.email || '',
          contact_number: d.contact_number || '',
        };
      })
      .filter((u) => u.full_name)
      // The outside bookkeeper and viewer accounts get names and titles, not
      // staff phone numbers and emails.
      .map((c) => (['tax_filer', 'viewer'].includes(user.role) ? { ...c, email: '', contact_number: '' } : c));
    res.json({ success: true, contacts });
  } catch (err) {
    console.error('Error fetching staff contacts:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

usersRouter.get('/pending', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  if (user.role !== 'superadmin') return res.status(403).json({ success: false, error: 'Superadmin only' });
  try {
    const snap = await db.collection('users').where('approved', '==', 0).get();
    const users = snap.docs.map(doc => { const d = doc.data(); return { id: doc.id, username: d.username, email: d.email, role: d.role, created_at: d.created_at }; }).sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
    res.json({ success: true, users });
  } catch (err) {
    console.error('Error fetching pending users:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

// Superadmin: list pending password-reset requests (see /api/auth/forgot-password).
usersRouter.get('/reset-requests', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  if (user.role !== 'superadmin') return res.status(403).json({ success: false, error: 'Superadmin only' });
  try {
    const snap = await db.collection('password_reset_requests').where('status', '==', 'pending').get();
    const requests = snap.docs
      .map(doc => { const d = doc.data(); return { id: doc.id, user_id: d.user_id, username: d.username, email: d.email, requested_at: d.requested_at, request_count: d.request_count || 1 }; })
      .sort((a, b) => (b.requested_at || 0) - (a.requested_at || 0));
    res.json({ success: true, requests });
  } catch (err) {
    console.error('Error fetching reset requests:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

// Superadmin: resolve a reset request — set a new password (status 'resolved')
// or dismiss it without changing anything (status 'dismissed').
usersRouter.post('/reset-requests/:id/resolve', async (req, res) => {
  const reqId = req.params.id;
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  if (user.role !== 'superadmin') return res.status(403).json({ success: false, error: 'Superadmin only' });
  const { password } = req.body || {};
  try {
    const ref = db.collection('password_reset_requests').doc(reqId);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ success: false, error: 'Request not found' });
    const reqData = doc.data();
    const now = Math.floor(Date.now() / 1000);
    let status = 'dismissed';
    if (password !== undefined && String(password).length > 0) {
      const nextPassword = String(password);
      if (nextPassword.length < MIN_PASSWORD_LENGTH) return res.status(400).json({ success: false, error: PASSWORD_TOO_SHORT });
      const userRef = db.collection('users').doc(String(reqData.user_id));
      const userDoc = await userRef.get();
      if (!userDoc.exists) return res.status(404).json({ success: false, error: 'User no longer exists' });
      await userRef.update({ password_hash: await hashPassword(nextPassword), updated_at: now });
      await revokeUserSessions(userRef.id, bearerToken(req));
      status = 'resolved';
    }
    await ref.update({ status, resolved_by: user.username, resolved_at: now });
    res.json({ success: true, status, message: status === 'resolved' ? 'Password reset' : 'Request dismissed' });
  } catch (err) {
    console.error('Error resolving reset request:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

usersRouter.patch('/:id', async (req, res) => {
  const targetId = req.params.id;
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  if (user.role !== 'superadmin') return res.status(403).json({ success: false, error: 'Superadmin only' });
  const { username, email, password, full_name, designation, contact_number, role, approved, project_monitoring } = req.body;
  const updates = {};
  if (username !== undefined) {
    const nextUsername = String(username).trim();
    if (!nextUsername) return res.status(400).json({ success: false, error: 'Username is required' });
    updates.username = nextUsername;
  }
  if (email !== undefined) {
    const nextEmail = String(email).trim();
    if (!nextEmail) return res.status(400).json({ success: false, error: 'Email is required' });
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(nextEmail)) return res.status(400).json({ success: false, error: 'Please enter a valid email address' });
    updates.email = nextEmail;
  }
  if (password !== undefined && String(password).length > 0) {
    const nextPassword = String(password);
    // Your own password is changed where the current one is asked for, so a
    // session left open (or stolen) can't quietly take the account over.
    if (String(targetId) === String(user.id)) return res.status(400).json({ success: false, error: 'Use Change Password to change your own password' });
    if (nextPassword.length < MIN_PASSWORD_LENGTH) return res.status(400).json({ success: false, error: PASSWORD_TOO_SHORT });
    updates.password_hash = await hashPassword(nextPassword);
  }
  if (full_name !== undefined) updates.full_name = full_name == null ? null : String(full_name).trim();
  if (designation !== undefined) updates.designation = designation == null ? null : String(designation).trim();
  if (contact_number !== undefined) updates.contact_number = contact_number == null ? null : String(contact_number).trim();
  if (role !== undefined && ['superadmin', 'admin', 'user', 'viewer', 'tax_filer'].includes(role)) updates.role = role;
  if (approved !== undefined) updates.approved = approved ? 1 : 0;
  // Lets a staff account open Project Monitoring (client route guard).
  if (project_monitoring !== undefined) updates.project_monitoring = !!project_monitoring;
  if (Object.keys(updates).length === 0) return res.status(400).json({ success: false, error: 'No valid fields to update' });
  updates.updated_at = Math.floor(Date.now() / 1000);
  try {
    const ref = db.collection('users').doc(targetId);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ success: false, error: 'User not found' });
    const currentData = doc.data();
    if (
      currentData.role === 'superadmin' &&
      ((updates.role && updates.role !== 'superadmin') || updates.approved === 0)
    ) {
      const saSnap = await db.collection('users').where('role', '==', 'superadmin').get();
      if (saSnap.size <= 1) return res.status(400).json({ success: false, error: 'Cannot remove access from the last superadmin' });
    }
    if (updates.username || updates.email) {
      const conflict = await findUserConflict({ username: updates.username, email: updates.email, excludeId: targetId });
      if (conflict === 'username') return res.status(409).json({ success: false, error: 'Username already exists' });
      if (conflict === 'email') return res.status(409).json({ success: false, error: 'Email already exists' });
    }
    await ref.update(updates);
    const accessChanged = updates.password_hash
      || (updates.role && updates.role !== currentData.role)
      || (updates.approved === 0 && currentData.approved !== 0);
    if (accessChanged) await revokeUserSessions(targetId, bearerToken(req));
    const updatedDoc = await ref.get();
    const d = updatedDoc.data();
    res.json({
      success: true,
      message: 'User updated',
      user: userResponse(updatedDoc.id, d),
    });
  } catch (err) {
    console.error('Error updating user:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

usersRouter.post('/:id/approve', async (req, res) => {
  const targetId = req.params.id;
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  if (user.role !== 'superadmin') return res.status(403).json({ success: false, error: 'Superadmin only' });
  try {
    const ref = db.collection('users').doc(targetId);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ success: false, error: 'User not found' });
    await ref.update({ approved: 1, updated_at: Math.floor(Date.now() / 1000) });
    console.log(`User ${targetId} approved by superadmin ${user.username}`);
    res.json({ success: true, message: 'User approved' });
  } catch (err) {
    console.error('Error approving user:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

async function deleteUserHandler(req, res) {
  const targetId = req.params.id;
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  if (user.role !== 'superadmin') return res.status(403).json({ success: false, error: 'Superadmin only' });
  if (user.id === targetId) return res.status(400).json({ success: false, error: 'You cannot delete your own account' });
  try {
    const targetRef = db.collection('users').doc(targetId);
    const target = await targetRef.get();
    if (!target.exists) return res.status(404).json({ success: false, error: 'User not found' });
    if (target.data().role === 'superadmin') {
      const saSnap = await db.collection('users').where('role', '==', 'superadmin').get();
      if (saSnap.size <= 1) return res.status(400).json({ success: false, error: 'Cannot delete the last superadmin' });
    }
    await targetRef.delete();
    await revokeUserSessions(targetId);
    console.log(`User ${targetId} deleted by superadmin ${user.username}`);
    res.json({ success: true, message: 'User deleted' });
  } catch (err) {
    console.error('Error deleting user:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
}
app.delete('/api/users/:id', deleteUserHandler);
usersRouter.delete('/:id', deleteUserHandler);
app.use('/api/users', usersRouter);

// ========== PROJECTS ROUTES ==========

function formatProject(doc) {
  // Spread data first so a stray stored `id` field can't clobber the real
  // Firestore doc id — see the calcsheet projects/presets POST fix for the
  // same pattern (CLAUDE.md follow-up #8).
  const { id: _staleId, ...data } = doc.data();
  return { ...data, id: doc.id };
}

app.get('/api/projects', async (req, res) => {
  const { status, year, search, client, category } = req.query;
  try {
    const snap = await db.collection('projects').orderBy('created_at', 'desc').get();
    let rows = snap.docs.map(formatProject);
    if (status) rows = rows.filter(r => r.project_status === status);
    if (year) rows = rows.filter(r => r.year === parseInt(year));
    if (category) rows = rows.filter(r => r.project_category === category);
    if (client) rows = rows.filter(r => r.account_name === client);
    if (search) {
      const term = search.toLowerCase();
      rows = rows.filter(r => (r.project_name || '').toLowerCase().includes(term) || (r.account_name || '').toLowerCase().includes(term) || (r.ovp_number || '').toLowerCase().includes(term));
    }
    res.json(rows);
  } catch (err) {
    console.error('Error fetching projects:', err);
    res.status(500).json({ error: 'Failed to fetch projects' });
  }
});

app.get('/api/projects/count', async (req, res) => {
  try {
    const snap = await db.collection('projects').count().get();
    res.json({ count: snap.data().count });
  } catch (err) {
    console.error('Error fetching project count:', err);
    res.status(500).json({ error: 'Failed to fetch project count' });
  }
});

app.get('/api/projects/unique/statuses', async (req, res) => {
  try {
    const snap = await db.collection('projects').select('project_status').get();
    const statuses = [...new Set(snap.docs.map(d => d.data().project_status).filter(Boolean))].sort();
    res.json(statuses);
  } catch (err) {
    console.error('Error fetching unique statuses:', err);
    res.status(500).json({ error: 'Failed to fetch statuses' });
  }
});

app.get('/api/projects/unique/years', async (req, res) => {
  try {
    const snap = await db.collection('projects').select('year').get();
    const years = [...new Set(snap.docs.map(d => d.data().year).filter(Boolean))].sort((a, b) => b - a);
    res.json(years);
  } catch (err) {
    console.error('Error fetching unique years:', err);
    res.status(500).json({ error: 'Failed to fetch years' });
  }
});

app.get('/api/projects/unique/categories', async (req, res) => {
  try {
    const snap = await db.collection('projects').select('project_category').get();
    const categories = [...new Set(snap.docs.map(d => d.data().project_category).filter(Boolean))].sort();
    res.json(categories);
  } catch (err) {
    console.error('Error fetching unique categories:', err);
    res.status(500).json({ error: 'Failed to fetch categories' });
  }
});

app.get('/api/projects/unique/clients', async (req, res) => {
  try {
    const [clientsSnap, projectsSnap] = await Promise.all([
      db.collection('clients').select('client_name').get(),
      db.collection('projects').select('account_name', 'client_id').get(),
    ]);
    const names = new Set();
    clientsSnap.docs.forEach(d => { if (d.data().client_name) names.add(d.data().client_name); });
    projectsSnap.docs.forEach(d => { const data = d.data(); if (!data.client_id && data.account_name) names.add(data.account_name); });
    res.json([...names].sort());
  } catch (err) {
    console.error('Error fetching unique clients:', err);
    res.status(500).json({ error: 'Failed to fetch clients' });
  }
});

app.get('/api/projects/:id', async (req, res) => {
  try {
    const doc = await db.collection('projects').doc(req.params.id).get();
    if (!doc.exists) return res.status(404).json({ error: 'Project not found' });
    res.json(formatProject(doc));
  } catch (err) {
    console.error('Error fetching project:', err);
    res.status(500).json({ error: 'Failed to fetch project' });
  }
});

app.post('/api/projects', async (req, res) => {
  const projectData = stripDottedKeys({ ...req.body });
  delete projectData.id;
  try {
    if (projectData.client_id) {
      const clientDoc = await db.collection('clients').doc(String(projectData.client_id)).get();
      if (clientDoc.exists) {
        const c = clientDoc.data();
        const primary = primaryClientContact(c);
        projectData.account_name = c.name || c.client_name || projectData.account_name || '';
        projectData.client_approver = [
          primary?.name || c.contact_person,
          primary?.position || c.designation,
        ].filter(Boolean).join(' – ').trim() || projectData.client_approver || '';
      }
    }
    const now = new Date().toISOString();
    const ref = await db.collection('projects').add(stripUndefinedFields({ ...projectData, created_at: now, updated_at: now }));
    res.status(201).json({ id: ref.id, message: 'Project created successfully' });
  } catch (err) {
    console.error('Error creating project:', err);
    res.status(500).json({
      error: 'Failed to create project',
      details: process.env.NODE_ENV === 'production' ? undefined : err.message,
    });
  }
});

// Admin/superadmin only (bulk import and bulk delete replace or wipe the whole
// project list; staff edit projects one at a time).
const isAdminRole = (user) => !!user && (user.role === 'superadmin' || user.role === 'admin');

// Calcsheet project fields only the server sets: the award lock (/award,
// /unaward) and the Project List link (sync-main / link-existing). A forged
// `awarded` or `mainProjectId` would push a made-up price into a real project.
const CALCSHEET_SERVER_FIELDS = ['awarded', 'createdBy', 'createdByName'];
const isMainProjectField = (key) => /^mainProject/.test(key);

async function requireAdminUser(req, res) {
  const user = await requireActiveUser(req, res);
  if (!user) return null;
  if (user.role !== 'superadmin' && user.role !== 'admin') {
    res.status(403).json({ success: false, error: 'Admin only' });
    return null;
  }
  return user;
}

app.post('/api/projects/bulk', async (req, res) => {
  if (!(await requireAdminUser(req, res))) return;
  const projects = req.body.projects;
  if (!Array.isArray(projects)) return res.status(400).json({ error: 'Projects must be an array' });
  try {
    const now = new Date().toISOString();
    const BATCH_SIZE = 500;
    let successCount = 0;
    const errors = [];
    for (let i = 0; i < projects.length; i += BATCH_SIZE) {
      const chunk = projects.slice(i, i + BATCH_SIZE);
      const batch = db.batch();
      chunk.forEach((project, idx) => {
        try {
          const ref = db.collection('projects').doc();
          batch.set(ref, {
            item_no: project.item_no || 0, year: project.year || new Date().getFullYear(), am: project.am || '',
            ovp_number: project.ovp_number || '', po_number: project.po_number || '', po_date: project.po_date || null,
            client_status: project.client_status || '', account_name: project.account_name || '', project_name: project.project_name || '',
            project_category: project.project_category || '', project_location: project.project_location || '', scope_of_work: project.scope_of_work || '',
            qtn_no: project.qtn_no || '', ovp_category: project.ovp_category || '', contract_amount: project.contract_amount || 0,
            updated_contract_amount: project.updated_contract_amount || 0, down_payment_percent: project.down_payment_percent || 0,
            retention_percent: project.retention_percent || 0, start_date: project.start_date || null, duration_days: project.duration_days || 0,
            completion_date: project.completion_date || null, payment_schedule: project.payment_schedule || '', payment_terms: project.payment_terms || '',
            bonds_requirement: project.bonds_requirement || '', project_director: project.project_director || '', client_approver: project.client_approver || '',
            progress_billing_schedule: project.progress_billing_schedule || '', mobilization_date: project.mobilization_date || null,
            updated_completion_date: project.updated_completion_date || null, project_status: project.project_status || 'OPEN',
            actual_site_progress_percent: project.actual_site_progress_percent || 0, actual_progress: project.actual_progress || 0,
            evaluated_progress_percent: project.evaluated_progress_percent || 0, evaluated_progress: project.evaluated_progress || 0,
            for_rfb_percent: project.for_rfb_percent || 0, for_rfb_amount: project.for_rfb_amount || 0, rfb_date: project.rfb_date || null,
            type_of_rfb: project.type_of_rfb || '', work_in_progress_ap: project.work_in_progress_ap || 0, work_in_progress_ep: project.work_in_progress_ep || 0,
            updated_contract_balance_percent: project.updated_contract_balance_percent || 0, total_contract_balance: project.total_contract_balance || 0,
            updated_contract_balance_net_percent: project.updated_contract_balance_net_percent || 0, updated_contract_balance_net: project.updated_contract_balance_net || 0,
            remarks: project.remarks || '', contract_billed_gross_percent: project.contract_billed_gross_percent || 0, contract_billed: project.contract_billed || 0,
            contract_billed_net_percent: project.contract_billed_net_percent || 0, amount_contract_billed_net: project.amount_contract_billed_net || 0,
            for_retention_billing_percent: project.for_retention_billing_percent || 0, amount_for_retention_billing: project.amount_for_retention_billing || 0,
            retention_status: project.retention_status || '', unevaluated_progress: project.unevaluated_progress || 0,
            with_acti: project.with_acti || false, partner_id: project.partner_id || null, partner_name: project.partner_name || '',
            created_at: now, updated_at: now,
          });
          successCount++;
        } catch (error) {
          errors.push(`Row ${i + idx + 1}: ${error.message}`);
        }
      });
      await batch.commit();
    }
    res.json({ success: true, addedCount: successCount, errors });
  } catch (err) {
    console.error('Error bulk creating projects:', err);
    res.status(500).json({ error: 'Failed to save projects' });
  }
});

// What a non-admin may change on a Project List record. The link to its
// Calcsheet project is set only by the link/sync routes. Staff without the
// "Project Monitoring" tick never see the project pages; the report tabs they
// do use save just the project's OneDrive folder and its site progress.
const PROJECT_LINK_FIELDS = ['calcsheet_project_id', 'calcsheet_code', 'source_module'];
const PROJECT_FIELDS_FOR_ANY_STAFF = ['executionFolderId', 'executionFolderUrl', 'actual_site_progress_percent'];
function projectUpdateForUser(user, body) {
  const data = stripDottedKeys({ ...(body || {}) });
  delete data.id;
  if (isAdminRole(user)) return { data };
  for (const key of PROJECT_LINK_FIELDS) delete data[key];
  if (!user.project_monitoring) {
    for (const key of Object.keys(data)) if (!PROJECT_FIELDS_FOR_ANY_STAFF.includes(key)) delete data[key];
    if (!Object.keys(data).length) return { error: 'Editing a project needs Project Monitoring access; ask a superadmin.' };
  }
  if (data.executionFolderId !== undefined && data.executionFolderId !== null && !/^[A-Za-z0-9!_-]{1,200}$/.test(String(data.executionFolderId))) {
    return { error: 'Invalid folder id' };
  }
  if (data.executionFolderUrl && !/^https:\/\//i.test(String(data.executionFolderUrl))) return { error: 'Invalid folder link' };
  if (data.actual_site_progress_percent !== undefined) {
    const pct = Number(data.actual_site_progress_percent);
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) return { error: 'Progress must be between 0 and 100' };
  }
  return { data };
}

app.put('/api/projects/:id', async (req, res) => {
  const { id } = req.params;
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  const allowed = projectUpdateForUser(user, req.body);
  if (allowed.error) return res.status(403).json({ error: allowed.error });
  const projectData = allowed.data;
  try {
    if (projectData.client_id) {
      const clientDoc = await db.collection('clients').doc(String(projectData.client_id)).get();
      if (clientDoc.exists) {
        const c = clientDoc.data();
        const primary = primaryClientContact(c);
        projectData.account_name = c.name || c.client_name || projectData.account_name || '';
        projectData.client_approver = [
          primary?.name || c.contact_person,
          primary?.position || c.designation,
        ].filter(Boolean).join(' – ').trim() || projectData.client_approver || '';
      }
    }
    projectData.updated_at = new Date().toISOString();
    const cleanProjectData = stripUndefinedFields(projectData);
    const ref = db.collection('projects').doc(id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Project not found' });
    await ref.update(cleanProjectData);
    await syncOperationsStatusToCalcsheet(id, { ...doc.data(), ...cleanProjectData });
    res.json({ message: 'Project updated successfully' });
  } catch (err) {
    console.error('Error updating project:', err);
    res.status(500).json({
      error: 'Failed to update project',
      details: process.env.NODE_ENV === 'production' ? undefined : err.message,
    });
  }
});

app.delete('/api/projects', async (req, res) => {
  if (!(await requireAdminUser(req, res))) return;
  const { ids } = req.body;
  if (!Array.isArray(ids)) return res.status(400).json({ error: 'IDs must be an array' });
  try {
    const BATCH_SIZE = 500;
    let deletedCount = 0;
    for (let i = 0; i < ids.length; i += BATCH_SIZE) {
      const batch = db.batch();
      ids.slice(i, i + BATCH_SIZE).forEach(id => { batch.delete(db.collection('projects').doc(String(id))); deletedCount++; });
      await batch.commit();
    }
    res.json({ success: true, deletedCount });
  } catch (err) {
    console.error('Error deleting projects:', err);
    res.status(500).json({ error: 'Failed to delete projects' });
  }
});

// ========== STATS ==========
app.get('/api/stats', async (req, res) => {
  try {
    const snap = await db.collection('projects').get();
    const projects = snap.docs.map(d => d.data());
    const statusCounts = {};
    const directorCounts = {};
    let totalContractValue = 0;
    let totalBilled = 0;
    projects.forEach(p => {
      if (p.project_status) statusCounts[p.project_status] = (statusCounts[p.project_status] || 0) + 1;
      if (p.project_director) directorCounts[p.project_director] = (directorCounts[p.project_director] || 0) + 1;
      totalContractValue += p.updated_contract_amount || 0;
      totalBilled += p.contract_billed || 0;
    });
    res.json({
      totalProjects: [{ count: projects.length }],
      projectsByStatus: Object.entries(statusCounts).map(([project_status, count]) => ({ project_status, count })),
      projectsByDirector: Object.entries(directorCounts).map(([project_director, count]) => ({ project_director, count })),
      totalContractValue: [{ total: totalContractValue }],
      totalBilled: [{ total: totalBilled }],
    });
  } catch (err) {
    console.error('Error fetching stats:', err);
    res.status(500).json({ error: 'Failed to fetch stats' });
  }
});

// ========== CLIENTS ROUTES (unified schema: camelCase + contacts[]) ==========

function primaryContactOf(contacts) {
  if (!Array.isArray(contacts) || contacts.length === 0) return null;
  return contacts.find((c) => c && c.isPrimary) || contacts[0];
}

function clientApproverString(contacts) {
  const p = primaryContactOf(contacts);
  if (!p) return '';
  return [p.name, p.position].filter(Boolean).join(' – ').trim();
}

// ── Whiteboard (app-wide — notes, to-dos, updates) ───────────────────────────
// Pops up once per login session (Header.tsx) plus a quick-access button.
// Every item has a visibility: 'public' (everyone sees it) or 'private' (only
// the creator — filtered server-side here, not just hidden in the UI). Two
// separate equality-only queries (visibility==public; visibility==private AND
// createdBy==me) merged in memory — both single/double `==` filters, served
// by Firestore's automatic per-field indexes (zig-zag merge), no composite
// index needed. The sets are disjoint by construction (an item can't be both
// public and private), so no de-dup step is needed on merge.

// Which board column (if any) a logged-in user IS — needed so the person a
// public to-do is assigned to can tick it. Login accounts don't store this,
// so match any word of their full name / username / email local-part
// against each person's aliases. Keep in sync with WHITEBOARD_PEOPLE's
// aliases in src/types/Whiteboard.ts. Returns null for anyone else.
const WHITEBOARD_PERSON_ALIASES = {
  tj: ['tj', 'tjc', 'tyrone', 'caballero'],
  rj: ['rj', 'rjr', 'reuel', 'rivera'],
  renzel: ['renzel', 'punongbayan'],
  nylle: ['nylle', 'managa'],
  kim: ['kim', 'solis'],
};
// Link validation, repeat dates and "done by" rules live in server/whiteboardRules.js (unit-tested).
const {
  sanitizeWhiteboardLink, WHITEBOARD_RECURRENCES, SERVER_ONLY_FIELDS, applyDoneTransition, phToday,
  sanitizeRecurrenceDay, firstDueDate,
  canViewWhiteboardItem, addSubtask, setSubtaskDone, removeSubtask, addUpdate, removeUpdate,
} = require('./server/whiteboardRules');

// Team-wide lists on the board (src/types/Whiteboard.ts WHITEBOARD_CATEGORIES).
const WHITEBOARD_CATEGORIES = ['general', 'project', 'sales', 'finance'];

function whiteboardPersonOf(user) {
  const words = [user.full_name, user.username, String(user.email || '').split('@')[0]]
    .filter(Boolean)
    .flatMap((s) => String(s).toLowerCase().split(/[^a-z]+/))
    .filter(Boolean);
  for (const [key, aliases] of Object.entries(WHITEBOARD_PERSON_ALIASES)) {
    if (words.some((w) => aliases.includes(w))) return key;
  }
  return null;
}

app.get('/api/whiteboard', async (req, res) => {
  try {
    const user = await requireActiveUser(req, res);
    if (!user) return;
    const [publicSnap, generalSnap, privateSnap] = await Promise.all([
      db.collection('whiteboard_items').where('visibility', '==', 'public').get(),
      db.collection('whiteboard_items').where('visibility', '==', 'general').get(),
      db.collection('whiteboard_items').where('visibility', '==', 'private').where('createdBy', '==', user.id).get(),
    ]);
    const items = [...publicSnap.docs, ...generalSnap.docs, ...privateSnap.docs]
      .map((d) => { const { id: _id, ...data } = d.data(); return { ...data, id: d.id }; })
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    res.json({ success: true, items });
  } catch (err) { res.status(500).json({ error: 'Failed to get whiteboard items' }); }
});

app.post('/api/whiteboard', async (req, res) => {
  try {
    const user = await requireActiveUser(req, res);
    if (!user) return;
    const { visibility, text, done, dueDate, assignedTo, recurrence, recurrenceDay } = req.body || {};
    // 'general' = the team-wide General updates list (the whole shared board):
    // always a to-do, visible to everyone, never assigned to a person.
    const kind = visibility === 'general' ? 'todo' : (req.body || {}).kind;
    const link = sanitizeWhiteboardLink(req.body && req.body.link);
    if (link === false) return res.status(400).json({ error: 'Invalid link' });
    if (!['update', 'note', 'todo'].includes(kind)) return res.status(400).json({ error: 'Invalid kind' });
    if (!['public', 'private', 'general'].includes(visibility)) return res.status(400).json({ error: 'Invalid visibility' });
    const category = (req.body || {}).category || 'general';
    if (!WHITEBOARD_CATEGORIES.includes(category)) return res.status(400).json({ error: 'Invalid category' });
    if (typeof text !== 'string' || !text.trim() || text.length > 5000) return res.status(400).json({ error: 'Text is required (5,000 characters at most)' });
    if (dueDate !== undefined && dueDate !== null && dueDate !== '' && !(typeof dueDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dueDate))) {
      return res.status(400).json({ error: 'Due date must be YYYY-MM-DD' });
    }
    // A repeating to-do needs a due date to repeat from — default to today (Philippine time).
    if (recurrence && (kind !== 'todo' || !WHITEBOARD_RECURRENCES.includes(recurrence))) return res.status(400).json({ error: 'Invalid recurrence' });
    // Specific day of a repeat: a weekday (weekly) or a day of the month / last day (monthly).
    const recDay = recurrence ? sanitizeRecurrenceDay(recurrence, recurrenceDay) : null;
    if (recDay === false) return res.status(400).json({ error: 'Invalid recurrence day' });
    // assignedTo picks the board column (see WHITEBOARD_PEOPLE) — required
    // for a public sticky note (it needs somewhere to live on the board),
    // irrelevant for a private one (shown in "Just for me" instead).
    if (visibility === 'public' && !Object.keys(WHITEBOARD_PERSON_ALIASES).includes(assignedTo)) {
      return res.status(400).json({ error: 'assignedTo is required for a public item' });
    }
    const now = new Date().toISOString();
    const doc = {
      kind, visibility, text: String(text).trim(),
      ...(visibility === 'public' ? { assignedTo } : {}),
      ...(visibility === 'general' ? { category } : {}),
      ...(kind === 'todo' ? { done: !!done, ...(dueDate || recurrence ? { dueDate: dueDate || firstDueDate(recurrence, recDay, phToday()) } : {}) } : {}),
      ...(recurrence ? { recurrence, ...(recDay !== null ? { recurrenceDay: recDay } : {}) } : {}),
      ...(link ? { link } : {}),
      createdBy: user.id,
      createdByName: user.full_name || user.username || 'Someone',
      createdAt: now, updatedAt: now,
    };
    const ref = await db.collection('whiteboard_items').add(doc);
    res.json({ success: true, item: { ...doc, id: ref.id } });
  } catch (err) { res.status(500).json({ error: 'Failed to post whiteboard item' }); }
});

app.put('/api/whiteboard/:id', async (req, res) => {
  try {
    const user = await requireActiveUser(req, res);
    if (!user) return;
    const ref = db.collection('whiteboard_items').doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'Item not found' });
    const existing = snap.data();
    const isOwner = existing.createdBy === user.id;
    // Every edit — including dragging a note to another column — is
    // poster-only, with one exception: the person a PUBLIC to-do is assigned
    // to may tick/untick its `done` checkbox (and nothing else).
    const isAssigneeDoneToggle =
      !isOwner && existing.kind === 'todo' && existing.visibility === 'public' &&
      !!existing.assignedTo && existing.assignedTo === whiteboardPersonOf(user) &&
      Object.keys(req.body || {}).every((k) => k === 'done');
    // Shared team lists (and items from the old per-person 'public' columns,
    // which now show in General too): anyone signed in may tick them done or
    // move them to another list (General / Project / Sales / Finance);
    // editing the text or deleting stays poster-only.
    const bodyKeys = Object.keys(req.body || {});
    const isGeneralShared =
      !isOwner && ['general', 'public'].includes(existing.visibility) && bodyKeys.length > 0 &&
      bodyKeys.every((k) => k === 'done' || k === 'category');
    if (!isOwner && !isAssigneeDoneToggle && !isGeneralShared) return res.status(403).json({ error: 'Not allowed to edit this item' });
    const patch = isAssigneeDoneToggle ? { done: !!req.body.done }
      : isGeneralShared ? {
        ...('done' in req.body ? { done: !!req.body.done } : {}),
        ...('category' in req.body ? { category: req.body.category } : {}),
      }
      : { ...req.body };
    // Who-did-it / bookkeeping fields are server-only — never taken from the client.
    for (const f of SERVER_ONLY_FIELDS) delete patch[f];
    for (const key of Object.keys(patch)) if (key.includes('.') || key.includes('/')) delete patch[key];
    // One item with a non-text body or a made-up date breaks the board for
    // everyone who opens it, so both are checked like a new post.
    if ('text' in patch && (typeof patch.text !== 'string' || !patch.text.trim() || patch.text.length > 5000)) {
      return res.status(400).json({ error: 'Text is required (5,000 characters at most)' });
    }
    if ('dueDate' in patch && patch.dueDate !== null && patch.dueDate !== '' && !(typeof patch.dueDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(patch.dueDate))) {
      return res.status(400).json({ error: 'Due date must be YYYY-MM-DD' });
    }
    if ('category' in patch && !WHITEBOARD_CATEGORIES.includes(patch.category)) return res.status(400).json({ error: 'Invalid category' });
    let defaultedDueDate = null;
    if ('recurrence' in patch || 'recurrenceDay' in patch) {
      const rule = 'recurrence' in patch ? (patch.recurrence || null) : (existing.recurrence || null);
      if (!rule) {
        patch.recurrence = FieldValue.delete();
        patch.recurrenceDay = FieldValue.delete();
      } else {
        if (!WHITEBOARD_RECURRENCES.includes(rule) || existing.kind !== 'todo') return res.status(400).json({ error: 'Invalid recurrence' });
        // Changing the rule without sending a day resets the day (a weekday means nothing for "monthly").
        const dayInput = 'recurrenceDay' in patch ? patch.recurrenceDay : ('recurrence' in patch ? null : existing.recurrenceDay);
        const day = sanitizeRecurrenceDay(rule, dayInput);
        if (day === false) return res.status(400).json({ error: 'Invalid recurrence day' });
        patch.recurrence = rule;
        patch.recurrenceDay = day === null ? FieldValue.delete() : day;
        const hasDue = 'dueDate' in patch ? !!patch.dueDate : !!existing.dueDate;
        if (!hasDue) { defaultedDueDate = firstDueDate(rule, day, phToday()); patch.dueDate = defaultedDueDate; }
      }
    }
    if ('assignedTo' in patch) {
      if (patch.assignedTo === null || patch.assignedTo === '') patch.assignedTo = FieldValue.delete();
      else if (!Object.keys(WHITEBOARD_PERSON_ALIASES).includes(patch.assignedTo)) return res.status(400).json({ error: 'Invalid assignedTo' });
    }
    // Owner edits may set, change, or clear (null) the link — validate it.
    if (!isAssigneeDoneToggle && 'link' in patch) {
      const link = sanitizeWhiteboardLink(patch.link);
      if (link === false) return res.status(400).json({ error: 'Invalid link' });
      patch.link = link;
    }
    const nowIso = new Date().toISOString();
    const { patch: finalPatch, spawn } = applyDoneTransition({
      existing, existingId: snap.id, patch, nowIso, deleteField: FieldValue.delete(),
      actor: { id: user.id, name: user.full_name || user.username || 'Someone' },
    });
    let spawned = null;
    if (spawn) {
      // Ticking a repeating to-do creates the next one — atomically with marking this one done.
      const nextRef = db.collection('whiteboard_items').doc();
      const batch = db.batch();
      batch.set(nextRef, spawn);
      batch.update(ref, { ...finalPatch, spawnedNextId: nextRef.id, updatedAt: nowIso });
      await batch.commit();
      spawned = { ...spawn, id: nextRef.id };
    } else {
      await ref.update({ ...finalPatch, updatedAt: nowIso });
    }
    const ticked = 'done' in finalPatch && finalPatch.done === true && !existing.done;
    res.json({
      success: true,
      ...(ticked ? { doneBy: user.id, doneByName: user.full_name || user.username || 'Someone', doneAt: nowIso } : {}),
      ...(defaultedDueDate ? { dueDate: defaultedDueDate } : {}),
      ...(spawned ? { spawned } : {}),
    });
  } catch (err) { res.status(500).json({ error: 'Failed to update whiteboard item' }); }
});

// Subtasks and status notes — each change is a read-modify-write of one array on the item, done in a
// transaction so two people posting at once can't overwrite each other. `apply` (see
// server/whiteboardRules.js) returns { error, status } or { patch, response }.
async function mutateWhiteboardItem(req, res, apply) {
  const user = await requireActiveUser(req, res);
  if (!user) return;
  const ref = db.collection('whiteboard_items').doc(req.params.id);
  const nowIso = new Date().toISOString();
  const actor = { id: user.id, name: user.full_name || user.username || 'Someone' };
  const outcome = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    // A private item is invisible to everyone but its poster — same answer as a missing one.
    if (!snap.exists || !canViewWhiteboardItem(snap.data(), user.id)) return { status: 404, error: 'Item not found' };
    const existing = snap.data();
    const result = apply({ existing, actor, isOwner: existing.createdBy === user.id, nowIso });
    if (result.error) return result;
    tx.update(ref, { ...result.patch, updatedAt: nowIso });
    return { response: { success: true, ...result.response, updatedAt: nowIso } };
  });
  if (outcome.error) return res.status(outcome.status).json({ error: outcome.error });
  res.json(outcome.response);
}

// Add a subtask — anyone who can see the item (the poster and the person who added it can remove it again).
app.post('/api/whiteboard/:id/subtasks', async (req, res) => {
  try {
    await mutateWhiteboardItem(req, res, ({ existing, actor, nowIso }) => {
      const out = addSubtask(existing.subtasks, { id: crypto.randomUUID(), text: (req.body || {}).text, actor, nowIso });
      return out.error ? out : { patch: { subtasks: out.subtasks }, response: { subtasks: out.subtasks } };
    });
  } catch (err) { res.status(500).json({ error: 'Failed to add subtask' }); }
});

// Tick / untick a subtask — anyone who can see the item.
app.put('/api/whiteboard/:id/subtasks/:subtaskId', async (req, res) => {
  try {
    await mutateWhiteboardItem(req, res, ({ existing, actor, nowIso }) => {
      const out = setSubtaskDone(existing.subtasks, req.params.subtaskId, !!(req.body || {}).done, { actor, nowIso });
      return out.error ? out : { patch: { subtasks: out.subtasks }, response: { subtasks: out.subtasks } };
    });
  } catch (err) { res.status(500).json({ error: 'Failed to update subtask' }); }
});

app.delete('/api/whiteboard/:id/subtasks/:subtaskId', async (req, res) => {
  try {
    await mutateWhiteboardItem(req, res, ({ existing, actor, isOwner }) => {
      const out = removeSubtask(existing.subtasks, req.params.subtaskId, { actorId: actor.id, isOwner });
      return out.error ? out : { patch: { subtasks: out.subtasks }, response: { subtasks: out.subtasks } };
    });
  } catch (err) { res.status(500).json({ error: 'Failed to delete subtask' }); }
});

// Post a dated status note — anyone who can see the item, optionally moving the progress bar with it.
app.post('/api/whiteboard/:id/updates', async (req, res) => {
  try {
    await mutateWhiteboardItem(req, res, ({ existing, actor, nowIso }) => {
      const { text, progress } = req.body || {};
      const out = addUpdate(existing.updates, { id: crypto.randomUUID(), text, progress, actor, nowIso });
      if (out.error) return out;
      return {
        patch: { updates: out.updates, progress: out.progress === null ? FieldValue.delete() : out.progress },
        response: { updates: out.updates, progress: out.progress },
      };
    });
  } catch (err) { res.status(500).json({ error: 'Failed to post note' }); }
});

app.delete('/api/whiteboard/:id/updates/:updateId', async (req, res) => {
  try {
    await mutateWhiteboardItem(req, res, ({ existing, actor, isOwner }) => {
      const out = removeUpdate(existing.updates, req.params.updateId, { actorId: actor.id, isOwner });
      if (out.error) return out;
      return {
        patch: { updates: out.updates, progress: out.progress === null ? FieldValue.delete() : out.progress },
        response: { updates: out.updates, progress: out.progress },
      };
    });
  } catch (err) { res.status(500).json({ error: 'Failed to delete note' }); }
});

app.delete('/api/whiteboard/:id', async (req, res) => {
  try {
    const user = await requireActiveUser(req, res);
    if (!user) return;
    const ref = db.collection('whiteboard_items').doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'Item not found' });
    const existing = snap.data();
    // Only the poster can delete their own item — no admin override.
    if (existing.createdBy !== user.id) return res.status(403).json({ error: 'Only the poster can delete this item' });
    await ref.delete();
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Failed to delete whiteboard item' }); }
});

app.get('/api/clients', async (req, res) => {
  try {
    const snap = await db.collection('clients').orderBy('name').get();
    res.json(snap.docs.map(doc => ({ id: doc.id, ...doc.data() })));
  } catch (err) {
    console.error('Error fetching clients:', err);
    res.status(500).json({ error: 'Failed to fetch clients' });
  }
});

app.get('/api/clients/:id', async (req, res) => {
  try {
    const doc = await db.collection('clients').doc(req.params.id).get();
    if (!doc.exists) return res.status(404).json({ error: 'Client not found' });
    res.json({ id: doc.id, ...doc.data() });
  } catch (err) {
    console.error('Error fetching client:', err);
    res.status(500).json({ error: 'Failed to fetch client' });
  }
});

app.post('/api/clients', async (req, res) => {
  const { code, name, address, plant, paymentTerms, am, contacts } = req.body || {};
  if (!name || !name.trim()) return res.status(400).json({ error: 'Client name is required' });
  if (!Array.isArray(contacts) || contacts.length === 0) {
    return res.status(400).json({ error: 'At least one contact is required' });
  }
  try {
    const now = new Date().toISOString();
    const body = {
      code: (code || '').trim().toUpperCase().slice(0, 4),
      name: name.trim(),
      address: address || '',
      plant: (plant || '').trim(),
      paymentTerms: paymentTerms || '',
      am: am || '',
      contacts: contacts.map((c) => ({
        id: c.id || Math.random().toString(36).slice(2, 10),
        name: (c.name || '').trim(),
        position: c.position || '',
        email: c.email || '',
        phone: c.phone || '',
        gender: c.gender || '',
        isPrimary: !!c.isPrimary,
        notes: c.notes || '',
      })),
      createdAt: now,
      updatedAt: now,
    };
    // Ensure at least one is primary
    if (!body.contacts.some((c) => c.isPrimary)) body.contacts[0].isPrimary = true;
    const ref = await db.collection('clients').add(body);
    res.status(201).json({ id: ref.id, ...body });
  } catch (err) {
    console.error('Error creating client:', err);
    res.status(500).json({ error: 'Failed to create client' });
  }
});

app.put('/api/clients/:id', async (req, res) => {
  const { id } = req.params;
  const { code, name, address, plant, paymentTerms, am, contacts } = req.body || {};
  if (!name || !name.trim()) return res.status(400).json({ error: 'Client name is required' });
  if (!Array.isArray(contacts) || contacts.length === 0) {
    return res.status(400).json({ error: 'At least one contact is required' });
  }
  try {
    const ref = db.collection('clients').doc(id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Client not found' });
    const now = new Date().toISOString();
    const cleanedContacts = contacts.map((c) => ({
      id: c.id || Math.random().toString(36).slice(2, 10),
      name: (c.name || '').trim(),
      position: c.position || '',
      email: c.email || '',
      phone: c.phone || '',
      gender: c.gender || '',
      isPrimary: !!c.isPrimary,
      notes: c.notes || '',
    }));
    if (!cleanedContacts.some((c) => c.isPrimary)) cleanedContacts[0].isPrimary = true;
    const trimmedName = name.trim();
    await ref.update({
      code: (code || '').trim().toUpperCase().slice(0, 4),
      name: trimmedName,
      address: address || '',
      plant: (plant || '').trim(),
      paymentTerms: paymentTerms || '',
      am: am || '',
      contacts: cleanedContacts,
      updatedAt: now,
    });
    // Cascade to projects.account_name and projects.client_approver (derived from primary contact)
    const approver = clientApproverString(cleanedContacts);
    const projectsSnap = await db.collection('projects').where('client_id', '==', id).get();
    if (!projectsSnap.empty) {
      const batch = db.batch();
      projectsSnap.docs.forEach((pDoc) => batch.update(pDoc.ref, {
        account_name: trimmedName,
        client_approver: approver,
        updated_at: now,
      }));
      await batch.commit();
    }
    res.json({ message: 'Client updated successfully' });
  } catch (err) {
    console.error('Error updating client:', err);
    res.status(500).json({ error: 'Failed to update client' });
  }
});

app.delete('/api/clients/:id', async (req, res) => {
  try {
    const ref = db.collection('clients').doc(req.params.id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Client not found' });
    await ref.delete();
    res.json({ message: 'Client deleted successfully' });
  } catch (err) {
    console.error('Error deleting client:', err);
    res.status(500).json({ error: 'Failed to delete client' });
  }
});

// ========== EXPENSE ROUTES (static) ==========
app.get('/api/expenses/categories', (req, res) => res.json([]));
app.get('/api/expenses', (req, res) => res.json([]));
app.post('/api/expenses', (req, res) => {
  const { projectId, category, description, amount, date } = req.body;
  if (!projectId || !category || !description || !amount) return res.status(400).json({ error: 'Missing required fields' });
  res.status(201).json({ success: true, expense: { id: Date.now().toString(), projectId, category, description, amount: parseFloat(amount), date: date || new Date().toISOString(), status: 'pending', created_at: new Date().toISOString() } });
});

// ========== PROJECT EXPENSES ==========
// Firestore collection: project_expenses
// Fields: projectId, projectName, description, amount, date (YYYY-MM-DD),
//   category, createdAt (ISO), createdBy (userId), sourceType
//   (manual|liquidation_sync|po_sync|migrated), + optional source FK fields.

app.get('/api/project-expenses/summary', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  try {
    const { year } = req.query;
    const snap = await db.collection('project_expenses').get();
    let rows = snap.docs.map(doc => doc.data());
    if (year) rows = rows.filter(r => r.date && String(r.date).startsWith(String(year)));
    const total = rows.reduce((s, r) => s + (Number(r.amount) || 0), 0);
    res.json({ success: true, total, count: rows.length, year: year || 'all' });
  } catch (err) {
    console.error('Error fetching project_expenses summary:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

app.get('/api/project-expenses', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  const isAdmin = user.role === 'superadmin' || user.role === 'admin';
  try {
    const { projectId, year, sourceType } = req.query;
    let query = db.collection('project_expenses');
    if (projectId) query = query.where('projectId', '==', String(projectId));
    if (sourceType) query = query.where('sourceType', '==', String(sourceType));
    const snap = await query.get();
    let rows = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    // Non-admins normally see only the project_expenses they created. System-generated sync rows
    // (PO/liquidation/migrated) have no natural per-user owner, so expose them to every finance user —
    // otherwise the per-project Expense Monitoring list would hide costs (e.g. synced PO items or
    // liquidation rows) the company P&L still counts, producing a confusing reconciliation gap.
    // In-memory filter only, so no Firestore composite index is needed. tax_filer is exempted
    // entirely — the Tax Filer Ledger needs full company expense visibility for BIR substantiation;
    // it's a read-only role (write access stays admin/owner-gated separately in the PATCH handler).
    if (!isAdmin && user.role !== 'tax_filer') {
      const SYNC_SOURCE_TYPES = new Set(['po_sync', 'liquidation_sync', 'migrated']);
      rows = rows.filter(r => r.createdBy === user.id || SYNC_SOURCE_TYPES.has(r.sourceType));
    }
    if (year) rows = rows.filter(r => r.date && String(r.date).startsWith(String(year)));
    rows.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    res.json({ success: true, expenses: rows });
  } catch (err) {
    console.error('Error fetching project_expenses:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

app.post('/api/project-expenses/migrate-from-localstorage', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  if (user.role !== 'superadmin' && user.role !== 'admin') {
    return res.status(403).json({ success: false, error: 'Admin only' });
  }
  try {
    const { expenses } = req.body;
    if (!Array.isArray(expenses) || expenses.length === 0) {
      return res.status(400).json({ success: false, error: 'expenses array required' });
    }
    // Dedup: load all existing migratedId values to avoid double-migration
    const existingSnap = await db.collection('project_expenses')
      .where('sourceType', '==', 'migrated').select('migratedId').get();
    const seenIds = new Set(existingSnap.docs.map(d => d.data().migratedId).filter(Boolean));
    const now = new Date().toISOString();
    // Firestore batch limit is 500; chunk if needed
    const toInsert = expenses.filter(e => e.id && e.projectId && e.amount && !seenIds.has(e.id));
    let inserted = 0;
    const skipped = expenses.length - toInsert.length;
    for (let i = 0; i < toInsert.length; i += 499) {
      const chunk = toInsert.slice(i, i + 499);
      const batch = db.batch();
      for (const exp of chunk) {
        const ref = db.collection('project_expenses').doc();
        const doc = {
          projectId: String(exp.projectId),
          projectName: exp.projectName || '',
          description: exp.description || '',
          amount: Number(exp.amount),
          date: exp.date || now.slice(0, 10),
          category: exp.category || 'Others',
          createdAt: exp.createdAt || now,
          createdBy: user.id,
          sourceType: 'migrated',
          migratedId: exp.id,
        };
        if (exp.sourcePoId) doc.sourcePoId = exp.sourcePoId;
        if (exp.sourcePoItemId) doc.sourcePoItemId = exp.sourcePoItemId;
        if (exp.sourceLiquidationId) doc.sourceLiquidationId = exp.sourceLiquidationId;
        if (exp.sourceLiquidationRowId) doc.sourceLiquidationRowId = exp.sourceLiquidationRowId;
        batch.set(ref, doc);
      }
      await batch.commit();
      inserted += chunk.length;
    }
    res.json({ success: true, inserted, skipped, total: expenses.length });
  } catch (err) {
    console.error('Error migrating project_expenses:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

// ---------------------------------------------------------------------------
// Funding-source -> investments sync (best-effort, deterministic-id upsert).
// When an expense is paid directly out of an investor's pocket instead of the
// corporate bank account, mirror it into a LINKED investments row so it does
// not have to be re-keyed by hand and cannot be double-counted. Same idiom as
// the payroll_sync_* overhead sync: a deterministic doc id keyed on the source
// expense, upsert on out-of-pocket, delete otherwise. Never throws to caller.
// ---------------------------------------------------------------------------
// Rules live in server/fundingSource.js: `treatment` (company_funded |
// equity_contribution) beside the original `type`, and only capital syncs.
const { normalizeFundingSource, isEquityFunding, liquidationEquityError } = require('./server/fundingSource');

// project_expenses keys the project ref as `projectId`; cash_advances (a plain Firestore
// doc predating the camelCase convention) keys it as `project_id`. Everything else (overhead,
// payroll) has no project of its own.
function projectIdForFundingDoc(collection, doc) {
  if (collection === 'project_expenses') return doc.projectId || null;
  if (collection === 'cash_advances') return doc.project_id || null;
  if (collection === 'reimbursements') return doc.projectId || null;
  if (collection === 'reimbursement_payments') return null;
  return null;
}

function investmentCategoryForFundingDoc(collection) {
  if (collection === 'project_expenses') return 'Project Expense';
  if (collection === 'cash_advances') return 'Cash Advance';
  if (collection === 'reimbursements' || collection === 'reimbursement_payments') return 'Reimbursement';
  return 'Overhead';
}

function newOneOffInvestmentDoc(collection, id, doc, fs) {
  return {
    date: doc.date,
    investor: fs.investor.trim(),
    amount: Number(doc.amount) || 0,
    category: investmentCategoryForFundingDoc(collection),
    description: `Out-of-pocket: ${doc.description || doc.purpose || doc.category || ''}`,
    sourceType: 'expense_sync',
    sourceExpenseId: id,
    sourceCollection: collection,
    sourceExpenseProjectId: projectIdForFundingDoc(collection, doc),
    // Anchor to the expense's own createdAt (stable across edits, no extra read)
    // rather than re-stamping "now" on every upsert.
    created_at: doc.createdAt || new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
}

// Returns true on success (including a deliberate no-op), false if the sync itself threw —
// callers whose whole purpose is "make sure this is linked" (the funding-retrofit endpoint)
// should surface a warning rather than silently reporting success when this comes back false.
async function syncExpenseFundingInvestment(id, collection, doc) {
  const invRef = db.collection('investments').doc(`expense_sync_${id}`);
  try {
    const fs = doc && doc.fundingSource;
    const isOutOfPocket = isEquityFunding(fs);
    const linkedId = isOutOfPocket && typeof fs.linkedInvestmentId === 'string' && fs.linkedInvestmentId.trim()
      ? fs.linkedInvestmentId.trim() : null;

    // Clear the back-reference off any investment row this expense used to point at, if it no
    // longer does (funding source edited away/removed/re-linked elsewhere). Both fields are
    // plain equality filters, so this is served by automatic single-field indexes (no composite
    // index needed) — same idiom as the project_expenses equality-only queries elsewhere.
    const staleLinked = await db.collection('investments')
      .where('linkedExpenseId', '==', id)
      .where('linkedExpenseCollection', '==', collection)
      .get();
    await Promise.all(staleLinked.docs
      .filter(d => d.id !== linkedId)
      .map(d => d.ref.update({
        linkedExpenseId: FieldValue.delete(),
        linkedExpenseCollection: FieldValue.delete(),
        linkedExpenseProjectId: FieldValue.delete(),
      })));

    if (linkedId) {
      // Linked to an EXISTING investments row (e.g. a lump-sum capital contribution) instead
      // of a one-off auto-created one. Those rows are usually pencil-booked before the real
      // receipt exists — no firm date/description — so once an actual expense is linked back,
      // treat the expense as authoritative for date/description and store the back-reference
      // so the ledger can link to the source expense. Still clean up any stale auto-created
      // row from a prior state (e.g. the expense used to be a standalone out-of-pocket entry).
      const linkedRef = db.collection('investments').doc(linkedId);
      const linkedSnap = await linkedRef.get();
      // Guard against linking to a row that belongs to a DIFFERENT investor than the one on
      // this fundingSource — a mismatched linkedInvestmentId (stale UI state, hand-crafted API
      // call, copy-paste error) must not silently misattribute someone else's capital
      // contribution. Fall back to a fresh one-off row for the correct investor instead.
      if (linkedSnap.exists && linkedSnap.data().investor === fs.investor.trim()) {
        await invRef.delete();
        await linkedRef.update({
          date: doc.date,
          description: doc.description || doc.purpose || linkedSnap.data().description || '',
          linkedExpenseId: id,
          linkedExpenseCollection: collection,
          linkedExpenseProjectId: projectIdForFundingDoc(collection, doc),
          updated_at: new Date().toISOString(),
        });
      } else {
        if (linkedSnap.exists) {
          console.warn(`syncExpenseFundingInvestment: linkedInvestmentId ${linkedId} belongs to investor "${linkedSnap.data().investor}", not "${fs.investor.trim()}" — ignoring the link and creating a new entry for ${collection}/${id}`);
        }
        await invRef.set(newOneOffInvestmentDoc(collection, id, doc, fs));
      }
    } else if (isOutOfPocket) {
      await invRef.set(newOneOffInvestmentDoc(collection, id, doc, fs));
    } else {
      // Not out-of-pocket (or cleared) — remove any previously-linked row.
      // Deleting a non-existent doc is a safe no-op in Firestore.
      await invRef.delete();
    }
    return true;
  } catch (syncErr) {
    console.error('Expense funding investment sync failed for', collection, id, syncErr);
    return false;
  }
}

// Non-admin expense writes may only record their own spending. Synced rows
// (po_sync / migrated) are shown to every finance user and counted in the P&L,
// so only admins may create them; a liquidation_sync row must come from one of
// the caller's own liquidations and carry that row's amount. Also drops fields a
// non-admin must not set (createdAt back-dating, links into the admin-only
// investments ledger, and sync keys on manual rows that would block a real
// sync's dedup). Mutates the body; resolves to an error message or null.
const STAFF_EXPENSE_SOURCE_TYPES = new Set(['manual', 'receipt_scan', 'liquidation_sync']);
async function vetExpenseWriteForStaff(user, body) {
  const items = Array.isArray(body && body.expenses) ? body.expenses : [body];
  // Every role: an amount must be a real number. Non-admins: above zero (admins
  // may record a credit or correction).
  for (const e of items) {
    if (!e || typeof e !== 'object' || e.amount === undefined) continue;
    const n = Number(e.amount);
    if (!Number.isFinite(n) || Math.abs(n) > 1e12) return 'Amount must be a number';
    if (n <= 0 && !isAdminRole(user)) return 'Amount must be above zero';
  }
  if (user.role === 'superadmin' || user.role === 'admin') return null;
  const isBatch = Array.isArray(body && body.expenses);
  const liquidations = new Map();
  for (const e of items) {
    if (!e || typeof e !== 'object') continue;
    delete e.createdAt;
    // Marking a cost as an owner's capital creates an investment record: admins only.
    if (isEquityFunding(normalizeFundingSource(e.fundingSource))) return 'Only an admin can record an expense as an owner\'s capital';
    if (e.fundingSource && typeof e.fundingSource === 'object') delete e.fundingSource.linkedInvestmentId;
    const type = e.sourceType || 'manual';
    if (!STAFF_EXPENSE_SOURCE_TYPES.has(type)) return 'Only an admin can record synced expenses';
    if (type !== 'liquidation_sync') {
      delete e.sourcePoId; delete e.sourcePoItemId; delete e.sourceLiquidationId; delete e.sourceLiquidationRowId;
      continue;
    }
    const liqId = e.sourceLiquidationId ? String(e.sourceLiquidationId) : '';
    if (!liqId || !e.sourceLiquidationRowId) return 'A liquidation expense must name its liquidation and row';
    if (!liquidations.has(liqId)) {
      const snap = await db.collection('liquidations').doc(liqId).get();
      liquidations.set(liqId, snap.exists ? snap.data() : null);
    }
    const liq = liquidations.get(liqId);
    if (!liq || liq.user_id !== user.id) return 'That liquidation is not yours';
    if (liq.status !== 'submitted') return 'Only a submitted liquidation can be synced to expenses';
    const row = parseLiqRows(liq.rows_json).find((r) => r && String(r.id) === String(e.sourceLiquidationRowId));
    if (!row || Math.abs((Number(row.amount) || 0) - (Number(e.amount) || 0)) > 0.005) {
      return 'A liquidation expense must match a row of that liquidation';
    }
    // The row names its project; the expense can't be filed under another one.
    const rowProject = row.projectId != null && row.projectId !== '' ? String(row.projectId) : '';
    if (rowProject && e.projectId != null && e.projectId !== '' && String(e.projectId) !== rowProject) {
      return 'A liquidation expense must go to the project on its row';
    }
    // One expense row per liquidation row, in either ledger. A batch ("Sync
    // from Liquidation") skips rows already recorded instead of failing — the
    // route does that itself — so this refusal is for a single POST only.
    if (isBatch) continue;
    for (const collection of ['project_expenses', 'overhead_expenses']) {
      const already = await db.collection(collection).where('sourceLiquidationId', '==', liqId).get();
      if (already.docs.some((d) => String(d.data().sourceLiquidationRowId) === String(e.sourceLiquidationRowId))) {
        return 'That liquidation row is already recorded as an expense';
      }
    }
  }
  return null;
}

// Reports, certificates and attachments are changed or removed by whoever
// filed them, or an admin. Records made before the owner was stored have none:
// regular staff (not viewers) can still manage those, as they always could.
function canManageFiledRecord(user, ownerId) {
  if (isAdminRole(user)) return true;
  if (ownerId === undefined || ownerId === null || ownerId === '') return user.role === 'user';
  return String(ownerId) === String(user.id);
}
// When a record was filed: now, unless the browser is re-saving an older record
// (reports moved over from browser storage keep their real date). Never the future.
function filedAt(sent) {
  const now = new Date();
  if (typeof sent !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(sent)) return now.toISOString();
  const at = new Date(sent);
  return Number.isNaN(at.getTime()) || at > now ? now.toISOString() : at.toISOString();
}

// A row copied in from a liquidation or a PO, as opposed to one typed or scanned.
const isSyncedExpense = (e) => !!(e && e.sourceType && !['manual', 'receipt_scan'].includes(e.sourceType));

// Edits to an existing expense row. Returns { status, error } or null.
function expensePatchProblem(user, existing, body) {
  if (body.amount !== undefined) {
    const n = Number(body.amount);
    if (!Number.isFinite(n) || Math.abs(n) > 1e12) return { status: 400, error: 'Amount must be a number' };
    if (n <= 0 && !isAdminRole(user)) return { status: 400, error: 'Amount must be above zero' };
  }
  if (isAdminRole(user)) return null;
  if (user.role === 'tax_filer') {
    // The tax ledger sets only the deductible flag, on any row.
    const other = Object.keys(body).filter((k) => body[k] !== undefined && k !== 'deductible' && k !== 'deductibleReason');
    return other.length ? { status: 403, error: 'Tax filer accounts can only change the deductible flag' } : null;
  }
  if (existing.createdBy !== user.id) return { status: 403, error: 'Forbidden' };
  const synced = existing.sourceType && !['manual', 'receipt_scan'].includes(existing.sourceType);
  if (synced && body.amount !== undefined && Math.abs(Number(body.amount) - (Number(existing.amount) || 0)) > 0.005) {
    return { status: 403, error: 'This expense came from a liquidation or PO; change the amount there' };
  }
  if (body.fundingSource !== undefined && isEquityFunding(normalizeFundingSource(body.fundingSource)) && !isEquityFunding(existing.fundingSource)) {
    return { status: 403, error: 'Only an admin can record an expense as an owner\'s capital' };
  }
  // Once an admin has recorded the row as an owner's capital it feeds the
  // investments ledger, so its money fields are the admin's to change.
  if (isEquityFunding(existing.fundingSource)) {
    const moneyKeys = ['amount', 'date', 'fundingSource', 'projectId', 'description'];
    if (moneyKeys.some((k) => body[k] !== undefined && JSON.stringify(body[k]) !== JSON.stringify(existing[k]))) {
      return { status: 403, error: 'This expense is recorded as an owner\'s capital; ask an admin to change it' };
    }
  }
  return null;
}

app.post('/api/project-expenses', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  try {
    const staffError = await vetExpenseWriteForStaff(user, req.body || {});
    if (staffError) return res.status(403).json({ success: false, error: staffError });
    const body = req.body;
    const now = new Date().toISOString();
    // Batch insert: body.expenses is an array
    if (Array.isArray(body.expenses)) {
      let toInsert = body.expenses.filter(e => e.projectId && e.amount);
      if (toInsert.length === 0) return res.status(400).json({ success: false, error: 'No valid expenses in array' });
      // Server-side dedup: prevent duplicate rows when re-syncing POs or liquidations
      const syncKey = (e) => {
        if (e.sourcePoId && e.sourcePoItemId) return `po:${e.sourcePoId}:${e.sourcePoItemId}`;
        if (e.sourcePoId) return `po:${e.sourcePoId}`;
        if (e.sourceLiquidationId && e.sourceLiquidationRowId) return `liq:${e.sourceLiquidationId}:${e.sourceLiquidationRowId}`;
        return null;
      };
      const hasPoRows = toInsert.some(e => e.sourcePoId);
      const hasLiqRows = toInsert.some(e => e.sourceLiquidationId);
      // The same PO item or liquidation row listed twice in one request counts once.
      const seenKeys = new Set();
      toInsert = toInsert.filter((e) => {
        const k = syncKey(e);
        if (!k) return true;
        if (seenKeys.has(k)) return false;
        seenKeys.add(k);
        return true;
      });
      if (hasPoRows || hasLiqRows) {
        const existingKeys = new Set();
        const fetchPromises = [];
        // A liquidation row already recorded anywhere — another project, or the
        // overhead ledger — is skipped too.
        for (const liqId of [...new Set(toInsert.filter(e => e.sourceLiquidationId).map(e => String(e.sourceLiquidationId)))]) {
          for (const collection of ['project_expenses', 'overhead_expenses']) {
            fetchPromises.push(
              db.collection(collection).where('sourceLiquidationId', '==', liqId).get()
                .then(snap => snap.docs.forEach(d => { const k = syncKey(d.data()); if (k) existingKeys.add(k); }))
            );
          }
        }
        // Scope dedup scans to only the projectId(s) in this batch — a duplicate
        // of a PO item / liquidation row always carries the same projectId as the
        // original, so this is exact, and avoids an unbounded full-collection scan.
        const poProjectIds = [...new Set(toInsert.filter(e => e.sourcePoId).map(e => String(e.projectId)))];
        const liqProjectIds = [...new Set(toInsert.filter(e => e.sourceLiquidationId).map(e => String(e.projectId)))];
        for (const pid of poProjectIds) {
          fetchPromises.push(
            db.collection('project_expenses')
              .where('sourceType', '==', 'po_sync')
              .where('projectId', '==', pid).get()
              .then(snap => snap.docs.forEach(d => { const k = syncKey(d.data()); if (k) existingKeys.add(k); }))
          );
        }
        for (const pid of liqProjectIds) {
          fetchPromises.push(
            db.collection('project_expenses')
              .where('sourceType', '==', 'liquidation_sync')
              .where('projectId', '==', pid).get()
              .then(snap => snap.docs.forEach(d => { const k = syncKey(d.data()); if (k) existingKeys.add(k); }))
          );
        }
        await Promise.all(fetchPromises);
        toInsert = toInsert.filter(e => {
          const k = syncKey(e);
          return !k || !existingKeys.has(k);
        });
        if (toInsert.length === 0) {
          return res.status(200).json({ success: true, count: 0, expenses: [], message: 'All expenses already synced' });
        }
      }
      const inserted = [];
      for (let i = 0; i < toInsert.length; i += 499) {
        const chunk = toInsert.slice(i, i + 499);
        const batch = db.batch();
        for (const exp of chunk) {
          const ref = db.collection('project_expenses').doc();
          const doc = {
            projectId: String(exp.projectId),
            projectName: exp.projectName || '',
            description: exp.description || '',
            amount: Number(exp.amount),
            date: exp.date || now.slice(0, 10),
            category: exp.category || 'Others',
            createdAt: exp.createdAt || now,
            createdBy: user.id,
            sourceType: exp.sourceType || 'manual',
          };
          if (exp.sourcePoId) doc.sourcePoId = exp.sourcePoId;
          if (exp.sourcePoItemId) doc.sourcePoItemId = exp.sourcePoItemId;
          if (exp.sourceLiquidationId) doc.sourceLiquidationId = exp.sourceLiquidationId;
          if (exp.sourceLiquidationRowId) doc.sourceLiquidationRowId = exp.sourceLiquidationRowId;
          if (exp.liquidationFiledBy) doc.liquidationFiledBy = String(exp.liquidationFiledBy);
          if (exp.liquidationFiledAt) doc.liquidationFiledAt = String(exp.liquidationFiledAt);
          if (exp.sourceCaId) doc.sourceCaId = exp.sourceCaId;
          if (exp.remarks) doc.remarks = String(exp.remarks);
          if (exp.receiptRef) doc.receiptRef = exp.receiptRef;
          // BIR substantiation passthrough — mirrors the single-insert path so
          // liquidation/PO-synced rows carry supplier/invoice detail into the tax ledger.
          if (exp.supplier) doc.supplier = String(exp.supplier);
          if (exp.invoiceNo) doc.invoiceNo = String(exp.invoiceNo);
          if (exp.invoiceType) doc.invoiceType = String(exp.invoiceType);
          if (exp.tin) doc.tin = String(exp.tin);
          if (exp.imageHash) doc.imageHash = String(exp.imageHash);
          if (exp.vat != null && Number.isFinite(Number(exp.vat))) doc.vat = Number(exp.vat);
          if (typeof exp.deductible === 'boolean') doc.deductible = exp.deductible;
          if (exp.deductibleReason) doc.deductibleReason = String(exp.deductibleReason);
          const fundingSource = normalizeFundingSource(exp.fundingSource);
          // A liquidation row is recorded by its liquidation; it never doubles as capital.
          if (fundingSource && !(doc.sourceType === 'liquidation_sync' && isEquityFunding(fundingSource))) doc.fundingSource = fundingSource;
          batch.set(ref, doc);
          inserted.push({ id: ref.id, ...doc });
        }
        await batch.commit();
      }
      // Best-effort: keep linked out-of-pocket investment rows in sync. Only the
      // rows that actually carry an investor_outofpocket funding source need a
      // write — skip the rest so a large legacy-import batch doesn't issue a
      // no-op delete() per plain row.
      const outOfPocketInserted = inserted.filter(exp => isEquityFunding(exp.fundingSource));
      await Promise.all(outOfPocketInserted.map(exp => syncExpenseFundingInvestment(exp.id, 'project_expenses', exp)));
      return res.status(201).json({ success: true, count: inserted.length, expenses: inserted });
    }
    // Single insert
    const { projectId, projectName, description, remarks, amount, date, category, sourceType,
            sourcePoId, sourcePoItemId, sourceLiquidationId, sourceLiquidationRowId, liquidationFiledBy, liquidationFiledAt, sourceCaId, receiptRef,
            supplier, invoiceNo, invoiceType, vat, tin, imageHash, deductible, deductibleReason, fundingSource } = body;
    if (!projectId || !amount) {
      return res.status(400).json({ success: false, error: 'projectId and amount are required' });
    }
    const doc = {
      projectId: String(projectId),
      projectName: projectName || '',
      description: description || '',
      amount: Number(amount),
      date: date || now.slice(0, 10),
      category: category || 'Others',
      createdAt: now,
      createdBy: user.id,
      sourceType: sourceType || 'manual',
    };
    if (sourcePoId) doc.sourcePoId = sourcePoId;
    if (sourcePoItemId) doc.sourcePoItemId = sourcePoItemId;
    if (sourceLiquidationId) doc.sourceLiquidationId = sourceLiquidationId;
    if (sourceLiquidationRowId) doc.sourceLiquidationRowId = sourceLiquidationRowId;
    if (liquidationFiledBy) doc.liquidationFiledBy = String(liquidationFiledBy);
    if (liquidationFiledAt) doc.liquidationFiledAt = String(liquidationFiledAt);
    if (sourceCaId) doc.sourceCaId = sourceCaId;
    if (remarks) doc.remarks = String(remarks);
    if (receiptRef) doc.receiptRef = receiptRef;
    if (supplier) doc.supplier = String(supplier);
    if (invoiceNo) doc.invoiceNo = String(invoiceNo);
    if (invoiceType) doc.invoiceType = String(invoiceType);
    if (tin) doc.tin = String(tin);
    if (imageHash) doc.imageHash = String(imageHash);
    if (vat != null && Number.isFinite(Number(vat))) doc.vat = Number(vat);
    if (typeof deductible === 'boolean') doc.deductible = deductible;
    if (deductibleReason) doc.deductibleReason = String(deductibleReason);
    const normalizedFunding = normalizeFundingSource(fundingSource);
    if (normalizedFunding) doc.fundingSource = normalizedFunding;
    const ref = await db.collection('project_expenses').add(doc);
    if (doc.fundingSource) await syncExpenseFundingInvestment(ref.id, 'project_expenses', doc);
    res.status(201).json({ success: true, expense: { id: ref.id, ...doc } });
  } catch (err) {
    console.error('Error creating project_expense:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

app.delete('/api/project-expenses/:id', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  const isAdmin = user.role === 'superadmin' || user.role === 'admin';
  try {
    const ref = db.collection('project_expenses').doc(req.params.id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ success: false, error: 'Not found' });
    if (!isAdmin && doc.data().createdBy !== user.id) {
      return res.status(403).json({ success: false, error: 'Forbidden' });
    }
    if (!isAdmin && isSyncedExpense(doc.data())) {
      return res.status(403).json({ success: false, error: 'This expense came from a liquidation or PO; ask an admin to remove it' });
    }
    await ref.delete();
    await syncExpenseFundingInvestment(req.params.id, 'project_expenses', {});
    res.json({ success: true });
  } catch (err) {
    console.error('Error deleting project_expense:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

app.patch('/api/project-expenses/:id', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  const isAdmin = user.role === 'superadmin' || user.role === 'admin';
  try {
    const ref = db.collection('project_expenses').doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ success: false, error: 'Not found' });
    const patchProblem = expensePatchProblem(user, snap.data(), req.body || {});
    if (patchProblem) return res.status(patchProblem.status).json({ success: false, error: patchProblem.error });
    const allowed = {};
    const { description, remarks, amount, date, category, receiptRef, supplier, invoiceNo, invoiceType, vat, tin, imageHash, deductible, deductibleReason, fundingSource } = req.body;
    if (description !== undefined) allowed.description = String(description);
    if (remarks !== undefined) allowed.remarks = String(remarks);
    if (amount !== undefined) allowed.amount = Number(amount);
    if (date !== undefined) allowed.date = String(date);
    if (category !== undefined) allowed.category = String(category);
    if (receiptRef !== undefined) allowed.receiptRef = receiptRef;
    if (supplier !== undefined) allowed.supplier = String(supplier);
    if (invoiceNo !== undefined) allowed.invoiceNo = String(invoiceNo);
    if (invoiceType !== undefined) allowed.invoiceType = String(invoiceType);
    if (vat !== undefined && Number.isFinite(Number(vat))) allowed.vat = Number(vat);
    if (tin !== undefined) allowed.tin = String(tin);
    if (imageHash !== undefined) allowed.imageHash = imageHash == null ? null : String(imageHash);
    if (typeof deductible === 'boolean') allowed.deductible = deductible;
    else if (deductible === null) allowed.deductible = null;
    if (deductibleReason !== undefined) allowed.deductibleReason = deductibleReason == null ? null : String(deductibleReason);
    if (fundingSource !== undefined) {
      const nf = normalizeFundingSource(fundingSource);
      const fundingError = liquidationEquityError(snap.data(), nf);
      if (fundingError) return res.status(400).json({ success: false, error: fundingError });
      allowed.fundingSource = nf || FieldValue.delete();
    }
    if (Object.keys(allowed).length === 0) return res.status(400).json({ success: false, error: 'No valid fields to update' });
    allowed.updatedAt = new Date().toISOString();
    await ref.update(allowed);
    const updated = await ref.get();
    // Sync unconditionally: catches an amount/date change on an already out-of-pocket expense too.
    await syncExpenseFundingInvestment(updated.id, 'project_expenses', updated.data());
    res.json({ success: true, expense: { id: updated.id, ...updated.data() } });
  } catch (err) {
    console.error('Error updating project_expense:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

// Backfill receiptRef / liquidationFiledBy / liquidationFiledAt onto pre-existing
// liquidation_sync project_expenses that were synced before these fields were
// carried over (older filings created prior to those passthroughs). Idempotent —
// safe to call repeatedly; only touches docs currently missing one of the fields.
// Matches by sourceLiquidationId (+ sourceLiquidationRowId for the receipt)
// against the liquidation's persisted employee_name / date_of_submission / receipts_json.
app.post('/api/project-expenses/backfill-liquidation-receipts', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  if (!['superadmin', 'admin', 'user'].includes(user.role) || user.scannerScope) return res.status(403).json({ success: false, error: 'Forbidden' });
  try {
    const expSnap = await db.collection('project_expenses')
      .where('sourceType', '==', 'liquidation_sync')
      .get();
    const candidates = expSnap.docs.filter(d => {
      const data = d.data();
      if (!data.sourceLiquidationId) return false;
      return !data.receiptRef || !data.liquidationFiledBy || !data.liquidationFiledAt;
    });
    if (candidates.length === 0) return res.json({ success: true, count: 0 });
    const liqIds = [...new Set(candidates.map(d => String(d.data().sourceLiquidationId)))];
    const liqDocs = await Promise.all(liqIds.map(id => db.collection('liquidations').doc(id).get()));
    const receiptsByLiqId = new Map();
    const liqInfoById = new Map();
    liqDocs.forEach(snap => {
      if (!snap.exists) return;
      const data = snap.data();
      const receipts = parseLiqRows(data.receipts_json);
      const byRow = new Map();
      receipts.forEach(r => { if (r && r.rowId && r.oneDriveId && r.webUrl && !byRow.has(r.rowId)) byRow.set(r.rowId, { oneDriveId: r.oneDriveId, webUrl: r.webUrl, filename: r.filename || 'receipt' }); });
      receiptsByLiqId.set(snap.id, byRow);
      liqInfoById.set(snap.id, { employee_name: data.employee_name || null, date_of_submission: data.date_of_submission || null });
    });
    let count = 0;
    const batch = db.batch();
    for (const d of candidates) {
      const data = d.data();
      const liqId = String(data.sourceLiquidationId);
      const update = {};
      if (!data.receiptRef && data.sourceLiquidationRowId) {
        const byRow = receiptsByLiqId.get(liqId);
        const receiptRef = byRow?.get(data.sourceLiquidationRowId);
        if (receiptRef) update.receiptRef = receiptRef;
      }
      const info = liqInfoById.get(liqId);
      if (!data.liquidationFiledBy && info?.employee_name) update.liquidationFiledBy = info.employee_name;
      if (!data.liquidationFiledAt && info?.date_of_submission) update.liquidationFiledAt = info.date_of_submission;
      if (Object.keys(update).length === 0) continue;
      batch.update(d.ref, update);
      count += 1;
    }
    if (count > 0) await batch.commit();
    res.json({ success: true, count });
  } catch (err) {
    console.error('Error backfilling liquidation receipts:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

// Superadmin-only: reclassify a manually-entered / receipt-scanned project expense as an
// employee out-of-pocket claim instead of a company-paid one. By default creates a new
// submitted liquidation for the chosen employee (optionally against one of their approved
// CAs); passing targetLiquidationId instead appends the row to one of that employee's
// existing DRAFT liquidations (submitted ones go through the revision-approval flow, not
// this endpoint, since they've already affected CA balance/reimbursement tracking). Either
// way the original project_expense/overhead_expense is removed in the same batch, so the
// cost is never counted twice, and the expense's attached receipt (if any) carries over
// onto the new row instead of being silently dropped.
// Shared by project_expenses and overhead_expenses — an overhead receipt an
// employee paid out-of-pocket is just as promotable as a project one.
const promoteExpenseToLiquidation = (collectionName) => async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  if (user.role !== 'superadmin') return res.status(403).json({ success: false, error: 'Superadmin only' });
  const { userId, caId, targetLiquidationId } = req.body || {};
  if (!userId) return res.status(400).json({ success: false, error: 'userId is required' });
  try {
    const expenseRef = db.collection(collectionName).doc(req.params.id);
    const expenseSnap = await expenseRef.get();
    if (!expenseSnap.exists) return res.status(404).json({ success: false, error: 'Expense not found' });
    const expense = expenseSnap.data();
    if (!['manual', 'receipt_scan'].includes(expense.sourceType)) {
      return res.status(400).json({ success: false, error: 'Only manually-entered or scanned expenses can be promoted to a liquidation' });
    }
    const targetUserSnap = await db.collection('users').doc(String(userId)).get();
    if (!targetUserSnap.exists) return res.status(404).json({ success: false, error: 'Employee not found' });
    const targetUser = targetUserSnap.data();

    const now = Math.floor(Date.now() / 1000);
    const nowIso = new Date().toISOString();
    const rowId = `row-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const newRow = {
      id: rowId,
      date: expense.date || nowIso.slice(0, 10),
      category: expense.category || 'Others',
      projectId: '',
      projectName: '',
      projectNo: '',
      particulars: expense.description || '',
      amount: Number(expense.amount) || 0,
      remarks: expense.remarks || '',
      deductible: typeof expense.deductible === 'boolean' ? expense.deductible : true,
      deductibleReason: expense.deductibleReason || null,
      supplier: expense.supplier || '',
      invoiceNo: expense.invoiceNo || '',
      customerInfoIssues: [],
    };
    const newReceipts = (expense.receiptRef && (expense.receiptRef.oneDriveId || expense.receiptRef.webUrl))
      ? [{
          id: `rcpt-${Date.now()}-${Math.random().toString(36).slice(2)}`,
          rowId,
          filename: expense.receiptRef.filename || 'receipt',
          oneDriveId: expense.receiptRef.oneDriveId || null,
          webUrl: expense.receiptRef.webUrl || null,
        }]
      : [];

    const batch = db.batch();
    let liquidationId, formNo;
    // Set when the append went through applyLiquidationRevision (submitted target) —
    // that call already committed its own writes, so the expense/investment cleanup
    // below needs a second, separate commit instead of joining the batch above.
    let revisionAlreadyApplied = false;

    if (targetLiquidationId) {
      const targetRef = db.collection('liquidations').doc(String(targetLiquidationId));
      const targetSnap = await targetRef.get();
      if (!targetSnap.exists) return res.status(404).json({ success: false, error: 'Target liquidation not found' });
      const target = targetSnap.data();
      if (target.user_id !== String(userId)) return res.status(400).json({ success: false, error: 'Target liquidation does not belong to this employee' });
      if (target.status !== 'draft' && target.status !== 'submitted') {
        return res.status(400).json({ success: false, error: 'Target liquidation must be a draft or a submitted liquidation' });
      }
      const existingRows = parseLiqRows(target.rows_json);
      const existingReceipts = parseLiqRows(target.receipts_json);
      const updatedRows = [...existingRows, newRow];
      const updatedTotal = updatedRows.reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
      if (target.status === 'draft') {
        batch.update(targetRef, {
          rows_json: JSON.stringify(updatedRows),
          receipts_json: JSON.stringify([...existingReceipts, ...newReceipts]),
          total_amount: updatedTotal,
          updated_at: now,
        });
      } else {
        // Submitted liquidations go through the same revision machinery as
        // "Edit (applies immediately)" so CA balance / reimbursement / the
        // project_expenses-or-overhead_expenses sync all stay consistent.
        const revision = {
          rows_json: JSON.stringify(updatedRows),
          receipts_json: JSON.stringify([...existingReceipts, ...newReceipts]),
          total_amount: updatedTotal,
          employee_name: target.employee_name ?? null,
          date_of_submission: target.date_of_submission ?? null,
          note: `Promoted expense (${collectionName}/${req.params.id}) added as a new row`,
          proposed_by: user.id,
          proposed_by_name: user.full_name || user.username || null,
          proposed_at: now,
        };
        await applyLiquidationRevision(targetRef.id, target, revision, user);
        revisionAlreadyApplied = true;
      }
      liquidationId = targetRef.id;
      formNo = target.form_no;
    } else {
      let caRef = null;
      if (caId) {
        caRef = db.collection('cash_advances').doc(String(caId));
        const caSnap = await caRef.get();
        if (!caSnap.exists || caSnap.data().user_id !== String(userId) || caSnap.data().status !== 'approved') {
          return res.status(400).json({ success: false, error: 'Invalid or unauthorized cash advance for this employee' });
        }
        const bal = parseFloat(caSnap.data().balance_remaining) || 0;
        if ((Number(expense.amount) || 0) > bal) {
          return res.status(400).json({ success: false, error: `Expense (₱${Number(expense.amount).toFixed(2)}) exceeds CA balance remaining (₱${bal.toFixed(2)})` });
        }
      }
      // Same LQ<YY><###>-<INITIALS> numbering scheme as /api/liquidations/next-form-no.
      formNo = await allocateLiquidationFormNo(targetUser);
      const liquidationRef = db.collection('liquidations').doc();
      batch.set(liquidationRef, {
        user_id: String(userId),
        form_no: formNo,
        date_of_submission: nowIso.slice(0, 10),
        employee_name: targetUser.full_name || targetUser.username || null,
        employee_number: null,
        rows_json: JSON.stringify([newRow]),
        receipts_json: JSON.stringify(newReceipts),
        total_amount: Number(expense.amount) || 0,
        ca_id: caId || null,
        status: 'submitted',
        reimbursement_status: caId ? null : 'pending',
        reimbursed_at: null,
        reimbursed_by: null,
        promotedFromExpenseId: req.params.id,
        created_at: now,
        updated_at: now,
      });
      if (caRef) {
        batch.update(caRef, { balance_remaining: FieldValue.increment(-(Number(expense.amount) || 0)), updated_at: now });
      }
      liquidationId = liquidationRef.id;
    }

    const cleanupBatch = revisionAlreadyApplied ? db.batch() : batch;
    cleanupBatch.delete(expenseRef);
    // Clean up any linked out-of-pocket investment row — the expense is no longer company-paid.
    cleanupBatch.delete(db.collection('investments').doc(`expense_sync_${req.params.id}`));
    await cleanupBatch.commit();

    res.json({ success: true, liquidationId, formNo });
  } catch (err) {
    console.error(`Error promoting ${collectionName} row to liquidation:`, err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
};

app.post('/api/project-expenses/:id/promote-to-liquidation', promoteExpenseToLiquidation('project_expenses'));
app.post('/api/overhead-expenses/:id/promote-to-liquidation', promoteExpenseToLiquidation('overhead_expenses'));

// ========== CASH ADVANCES ==========

// Human-readable CA reference number CA<YY>-<###>-<INITIALS> (e.g. CA26-001-RJR): one running sequence
// per year, owner's initials, allocated transactionally by server/caNumber.js. Project traceability
// lives on the record (project_id/project_no/project_name), not in the number.
const caNumber = require('./server/caNumber');

app.get('/api/cash-advances', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  const isAdmin = user.role === 'superadmin' || user.role === 'admin';
  try {
    let snap;
    if (isAdmin) {
      snap = await db.collection('cash_advances').get();
    } else {
      snap = await db.collection('cash_advances').where('user_id', '==', user.id).get();
    }
    const rows = await Promise.all(snap.docs.map(async doc => {
      const ca = { id: doc.id, ...doc.data() };
      if (ca.user_id) {
        const uDoc = await db.collection('users').doc(ca.user_id).get();
        if (uDoc.exists) { ca.username = uDoc.data().username; ca.full_name = uDoc.data().full_name; }
      }
      if (ca.project_id) {
        const pDoc = await db.collection('projects').doc(ca.project_id).get();
        if (pDoc.exists) { ca.project_name = pDoc.data().project_name; ca.project_no = pDoc.data().project_no; }
      }
      return ca;
    }));
    rows.sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
    res.json({ success: true, cash_advances: rows });
  } catch (err) {
    console.error('Error fetching cash advances:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

app.post('/api/cash-advances', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  const projectId = req.body.project_id != null ? String(req.body.project_id) : null;
  let breakdown = null;
  let amount = parseFloat(req.body.amount);
  const rawBreakdown = req.body.breakdown;
  if (Array.isArray(rawBreakdown) && rawBreakdown.length > 0) {
    const items = rawBreakdown.map(r => ({ category: String(r.category ?? '').trim() || null, description: String(r.description ?? '').trim() || null, amount: parseFloat(r.amount) })).filter(r => Number.isFinite(r.amount) && r.amount > 0);
    const sum = items.reduce((s, r) => s + r.amount, 0);
    if (items.length > 0) { breakdown = items; if (sum > 0) amount = sum; }
  }
  if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ success: false, error: 'Add at least one breakdown line with an amount (total is auto-computed)' });
  // CAs may pre-date a project (e.g. prospect work before a quotation) — in
  // that case a purpose/prospect description is required instead.
  const purpose = String(req.body.purpose ?? '').trim() || null;
  if (!projectId && !purpose) return res.status(400).json({ success: false, error: 'Select a project or describe the purpose/prospect' });
  let requestedAt = Math.floor(Date.now() / 1000);
  const dateRequested = req.body.date_requested;
  if (dateRequested && /^\d{4}-\d{2}-\d{2}$/.test(String(dateRequested).trim())) {
    requestedAt = Math.floor(new Date(dateRequested + 'T12:00:00').getTime() / 1000);
  }
  // Which investor is fronting a cash advance is an approval-time call, not a request-time
  // one — the requester hasn't spent anything yet (unlike a project/overhead expense, where
  // self-attesting fundingSource is coherent because the person entering it is the one who
  // actually paid out of pocket). Only admins may set it, whether at creation or later via
  // PATCH /api/cash-advances/:id/funding.
  const isAdminRequester = user.role === 'superadmin' || user.role === 'admin';
  const fundingSource = isAdminRequester ? normalizeFundingSource(req.body.fundingSource) : null;
  // Only an admin/superadmin may attribute the CA to someone other than themselves.
  let ownerId = user.id;
  let ownerUser = user;
  const onBehalfOfUserId = req.body.on_behalf_of_user_id != null ? String(req.body.on_behalf_of_user_id).trim() : '';
  if (isAdminRequester && onBehalfOfUserId && onBehalfOfUserId !== user.id) {
    const targetDoc = await db.collection('users').doc(onBehalfOfUserId).get();
    if (!targetDoc.exists) return res.status(400).json({ success: false, error: 'Selected employee not found' });
    ownerId = onBehalfOfUserId;
    ownerUser = targetDoc.data();
  }
  try {
    // Year of the request date; initials are the CA owner's.
    const caNo = await caNumber.allocateCaNo(db, ownerUser, phYearMonth(new Date(requestedAt * 1000)).slice(0, 2));
    const ref = await db.collection('cash_advances').add({ user_id: ownerId, amount, balance_remaining: 0, status: 'pending', purpose, breakdown: breakdown || null, project_id: projectId || null, ca_no: caNo, requested_at: requestedAt, approved_at: null, approved_by: null, created_by: ownerId !== user.id ? user.id : null, created_at: requestedAt, updated_at: requestedAt, ...(fundingSource ? { fundingSource } : {}) });
    res.status(201).json({ success: true, id: ref.id, ca_no: caNo, message: `Cash advance ${caNo} requested` });
  } catch (err) {
    console.error('Error creating cash advance:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

// Edit request details separately from approval and funding controls.
app.patch('/api/cash-advances/:id/details', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  const { id } = req.params;
  try {
    const ref = db.collection('cash_advances').doc(id);
    const result = await db.runTransaction(async transaction => {
      const snap = await transaction.get(ref);
      if (!snap.exists) return { code: 404, error: 'Cash advance not found' };
      const ca = snap.data();
      if (user.role !== 'superadmin' && (ca.user_id !== user.id || ca.status !== 'pending')) {
        return { code: 403, error: 'You can only edit your own pending cash advance requests' };
      }
      const projectId = req.body.project_id != null ? String(req.body.project_id).trim() || null : null;
      const purpose = String(req.body.purpose ?? '').trim() || null;
      if (!projectId && !purpose) return { code: 400, error: 'Select a project or describe the purpose/prospect' };
      const breakdown = Array.isArray(req.body.breakdown) ? req.body.breakdown.map(r => ({
        category: String(r?.category ?? '').trim() || null,
        description: String(r?.description ?? '').trim() || null,
        amount: Number(r?.amount),
      })) : [];
      if (!breakdown.length || breakdown.some(r => !Number.isFinite(r.amount) || r.amount <= 0)) {
        return { code: 400, error: 'Each breakdown line must have a valid positive amount' };
      }
      const amount = breakdown.reduce((sum, r) => sum + r.amount, 0);
      if (!Number.isFinite(amount)) return { code: 400, error: 'Invalid total amount' };
      const date = String(req.body.date_requested ?? '').trim();
      const parsedDate = new Date(date + 'T12:00:00Z');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== date) {
        return { code: 400, error: 'Enter a valid request date' };
      }
      const updates = { project_id: projectId, purpose, breakdown, amount,
        requested_at: Math.floor(parsedDate.getTime() / 1000), updated_at: Math.floor(Date.now() / 1000) };
      // Preserve liquidations and settlements already deducted from the approved advance.
      if (ca.status === 'approved') updates.balance_remaining = Number(ca.balance_remaining || 0) + amount - Number(ca.amount);
      // Closed advances already have settlement records; their issued amount must stay fixed.
      if (ca.status === 'closed' && amount !== Number(ca.amount)) return { code: 400, error: 'The amount of a closed cash advance cannot be changed' };
      transaction.update(ref, updates);
      return { ca: { ...ca, ...updates } };
    });
    if (result.error) return res.status(result.code).json({ success: false, error: result.error });
    if (result.ca.status === 'approved') {
      await syncExpenseFundingInvestment(id, 'cash_advances', { ...result.ca,
        date: new Date(result.ca.approved_at * 1000).toISOString().slice(0, 10) });
    }
    res.json({ success: true, ca_no: result.ca.ca_no, message: 'Cash advance updated' });
  } catch (err) {
    console.error('Error editing cash advance:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

app.patch('/api/cash-advances/:id', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  if (user.role !== 'superadmin' && user.role !== 'admin') return res.status(403).json({ success: false, error: 'Admin only' });
  const { id } = req.params;
  const { status } = req.body;
  if (status !== 'approved' && status !== 'rejected') return res.status(400).json({ success: false, error: 'Status must be approved or rejected' });
  try {
    const ref = db.collection('cash_advances').doc(id);
    const now = Math.floor(Date.now() / 1000);
    const result = await db.runTransaction(async transaction => {
      const doc = await transaction.get(ref);
      if (!doc.exists) return { code: 404, error: 'Cash advance not found' };
      const ca = doc.data();
      if (ca.status !== 'pending') return { code: 400, error: 'Already processed' };
      // Nobody approves their own advance, except a superadmin.
      if (status === 'approved' && String(ca.user_id) === String(user.id) && user.role !== 'superadmin') {
        return { code: 403, error: 'Another admin must approve your own cash advance' };
      }
      // The requester can still edit a pending request, so the approval names
      // the amount the approver saw; a different amount has to be looked at again.
      if (status === 'approved') {
        const seen = Number(req.body.expected_amount);
        if (!Number.isFinite(seen) || Math.abs(seen - (Number(ca.amount) || 0)) > 0.005) {
          return { code: 409, error: 'This request changed after you opened it. Reload the page and review it again.' };
        }
      }
      transaction.update(ref, { status, balance_remaining: status === 'approved' ? ca.amount : 0,
        approved_at: status === 'approved' ? now : null, approved_by: status === 'approved' ? user.id : null, updated_at: now });
      return {};
    });
    if (result.error) return res.status(result.code).json({ success: false, error: result.error });
    // Money only actually leaves an investor's pocket once the request is approved — mirror
    // the run's funding source onto an Investment Tracker row at that point, same idiom as
    // syncPayrollOverheadExpenses. A rejected CA was never synced, so nothing to reverse.
    // Re-read after our own write (not the pre-write `ca`) so a fundingSource set by a
    // concurrent PATCH .../funding request lands correctly. Funding synchronization remains
    // best-effort outside the transaction, following the existing investment-sync convention.
    if (status === 'approved') {
      const freshCa = (await ref.get()).data();
      await syncExpenseFundingInvestment(id, 'cash_advances', { ...freshCa, date: new Date(now * 1000).toISOString().slice(0, 10) });
    }
    res.json({ success: true, message: status === 'approved' ? 'Cash advance approved' : 'Cash advance rejected' });
  } catch (err) {
    console.error('Error updating cash advance:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

// Backfills/edits the funding source on a CA independent of a status transition — needed
// because CAs created before the funding-source feature shipped (and any CA an admin wants
// to correct) have no way to pick up Investment Tracker linking otherwise, since the approve
// endpoint above only reads/syncs fundingSource at the moment status flips to 'approved'.
app.patch('/api/cash-advances/:id/funding', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  if (user.role !== 'superadmin' && user.role !== 'admin') return res.status(403).json({ success: false, error: 'Admin only' });
  const { id } = req.params;
  try {
    const ref = db.collection('cash_advances').doc(id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ success: false, error: 'Cash advance not found' });
    const fundingSource = normalizeFundingSource(req.body.fundingSource);
    const now = Math.floor(Date.now() / 1000);
    await ref.update({ fundingSource: fundingSource || FieldValue.delete(), updated_at: now });
    // Only an approved CA has actually drawn money — sync (or clear) its Investment Tracker
    // link immediately, dated to the original approval (not today) so historical CAs land in
    // the right period. A pending/rejected CA's funding choice just gets carried into the doc;
    // it takes effect the next time (if ever) the approve endpoint above runs — never, for a
    // rejected one, which is why the client hides this action for rejected CAs.
    // Re-read after our own write (not the pre-write `ca`/`doc`) to narrow the race with a
    // concurrent approve request landing between our read and write.
    let syncOk = true;
    const freshCa = (await ref.get()).data();
    if (freshCa.status === 'approved') {
      const syncDate = freshCa.approved_at ? new Date(freshCa.approved_at * 1000).toISOString().slice(0, 10) : new Date(now * 1000).toISOString().slice(0, 10);
      syncOk = await syncExpenseFundingInvestment(id, 'cash_advances', { ...freshCa, date: syncDate });
    }
    res.json({
      success: true,
      message: syncOk ? 'Funding source updated' : 'Funding source saved, but updating the Investment Tracker link failed — please retry.',
      syncWarning: !syncOk,
    });
  } catch (err) {
    console.error('Error updating cash advance funding source:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

// Admin-only: close out an approved cash advance's remaining balance — either
// the cash physically came back ('returned') or it's being written off as a
// realized loss ('written_off').
app.post('/api/cash-advances/:id/close', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  if (user.role !== 'superadmin' && user.role !== 'admin') return res.status(403).json({ success: false, error: 'Admin only' });
  const { id } = req.params;
  const { closureType } = req.body;
  if (closureType !== 'returned' && closureType !== 'written_off') return res.status(400).json({ success: false, error: "closureType must be 'returned' or 'written_off'" });
  try {
    const ref = db.collection('cash_advances').doc(id);
    const now = Math.floor(Date.now() / 1000);
    // Read and close in one transaction so two clicks (or a liquidation landing
    // at the same moment) can't close it twice or close against a stale balance.
    const closed = await db.runTransaction(async (tx) => {
      const doc = await tx.get(ref);
      if (!doc.exists) return { code: 404, error: 'Cash advance not found' };
      const data = doc.data();
      if (data.status !== 'approved') return { code: 400, error: 'Only approved cash advances can be closed' };
      // Closing settles (or writes off) money the holder still has: not their own call.
      if (String(data.user_id) === String(user.id) && user.role !== 'superadmin') {
        return { code: 403, error: 'Another admin must close your own cash advance' };
      }
      const bal = parseFloat(data.balance_remaining) || 0;
      // A negative balance means the employee over-liquidated against this CA — that's
      // a reimbursement payable, not an unused-cash closeout. Settle it from the
      // Reimbursements page (POST /api/reimbursements/:id/pay), which pays the employee
      // back and restores this CA's balance toward zero as a side effect.
      if (bal < 0) return { code: 400, error: 'This CA has a negative balance (company owes the employee) — settle it from the Reimbursements page instead.' };
      tx.update(ref, { status: 'closed', closureType, closedAt: now, closedBy: user.id, balance_remaining: 0, updated_at: now });
      return { ca: data, balance: bal };
    });
    if (closed.error) return res.status(closed.code).json({ success: false, error: closed.error });
    const { ca, balance } = closed;
    let syncOk = true;
    if (closureType === 'returned' && balance > 0) {
      // The investment row (if any) currently reflects the FULL original advance as deployed
      // capital. The returned portion never actually got spent — bring the row down to
      // actually-deployed capital (original amount minus what just came back).
      const invRef = db.collection('investments').doc(`expense_sync_${id}`);
      const invSnap = await invRef.get();
      if (invSnap.exists) {
        const currentAmount = Number(invSnap.data().amount) || 0;
        await invRef.update({ amount: Math.max(0, currentAmount - balance), updated_at: new Date().toISOString() });
      }
    } else if (closureType === 'written_off' && balance > 0) {
      // The capital genuinely left and wasn't recovered — leave the investment row as-is, but
      // book the shortfall as a real cost so it isn't a phantom gap in the P&L.
      await db.collection('overhead_expenses').add({
        description: `Cash advance write-off: ${ca.ca_no || id}`,
        amount: balance,
        date: new Date(now * 1000).toISOString().slice(0, 10),
        category: 'Cash Advance Write-off',
        createdAt: new Date(now * 1000).toISOString(),
        createdBy: user.id,
        sourceType: 'ca_writeoff',
        sourceCaId: id,
      });
    }
    res.json({ success: true, message: closureType === 'returned' ? 'Cash advance closed — cash returned' : 'Cash advance closed — written off', syncWarning: !syncOk });
  } catch (err) {
    console.error('Error closing cash advance:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

// Admin-only: record how an approved CA's cash was sent to the employee — release date,
// bank/e-wallet reference, optional note and a proof-of-payment file the client already
// uploaded to OneDrive (same proofRef shape as reimbursement payments). Re-posting edits
// the record; an omitted proofRef keeps the existing one, proofRef: null removes it.
app.post('/api/cash-advances/:id/release', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  if (user.role !== 'superadmin' && user.role !== 'admin') return res.status(403).json({ success: false, error: 'Admin only' });
  const { id } = req.params;
  const date = String(req.body.releasedDate ?? '').trim();
  const parsedDate = new Date(date + 'T12:00:00Z');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== date) {
    return res.status(400).json({ success: false, error: 'Enter a valid release date' });
  }
  const reference = String(req.body.reference ?? '').trim() || null;
  const note = String(req.body.note ?? '').trim() || null;
  const proofRef = normalizeProofRef(req.body.proofRef);
  if (req.body.proofRef && !proofRef) return res.status(400).json({ success: false, error: 'Invalid proof of payment reference' });
  try {
    const ref = db.collection('cash_advances').doc(id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ success: false, error: 'Cash advance not found' });
    const ca = doc.data();
    if (ca.status !== 'approved' && ca.status !== 'closed') return res.status(400).json({ success: false, error: 'Only approved cash advances can be marked released' });
    const now = Math.floor(Date.now() / 1000);
    const updates = { releasedAt: Math.floor(parsedDate.getTime() / 1000), releasedBy: user.id,
      releaseReference: reference, releaseNote: note, updated_at: now };
    if (req.body.proofRef !== undefined) updates.proofRef = proofRef;
    await ref.update(updates);
    res.json({ success: true, message: `${ca.ca_no || 'Cash advance'} marked released` });
  } catch (err) {
    console.error('Error recording cash advance release:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

app.delete('/api/cash-advances/:id', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  const { id } = req.params;
  const canDeleteAny = user.role === 'superadmin' || user.role === 'admin';
  try {
    const ref = db.collection('cash_advances').doc(id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ success: false, error: 'Cash advance not found' });
    const ca = doc.data();
    if (!canDeleteAny) {
      if (ca.status !== 'pending') return res.status(400).json({ success: false, error: 'Only pending requests can be deleted' });
      if (ca.user_id !== user.id) return res.status(403).json({ success: false, error: 'You can only delete your own request' });
    }
    // An admin's own advance, once it is no longer just a request, is deleted by someone else.
    if (ca.status !== 'pending' && String(ca.user_id) === String(user.id) && user.role !== 'superadmin') {
      return res.status(403).json({ success: false, error: 'Another admin must delete your own cash advance' });
    }
    const liqSnap = await db.collection('liquidations').where('ca_id', '==', id).get();
    // Submitted liquidations have already deducted from this CA's balance —
    // silently unlinking them would orphan that money trail. Block the delete
    // and let the user resolve the liquidations first. Drafts are just unlinked.
    const submittedLiqs = liqSnap.docs.filter(lDoc => lDoc.data().status === 'submitted');
    if (submittedLiqs.length > 0) {
      const formNos = submittedLiqs.map(lDoc => lDoc.data().form_no || lDoc.id).slice(0, 5).join(', ');
      return res.status(400).json({ success: false, error: `This CA has ${submittedLiqs.length} submitted liquidation(s) (${formNos}). Delete or unlink them first.` });
    }
    if (!liqSnap.empty) {
      const batch = db.batch();
      liqSnap.docs.forEach(lDoc => batch.update(lDoc.ref, { ca_id: null }));
      await batch.commit();
    }
    await ref.delete();
    // Remove/unlink any Investment Tracker row this CA's approval had synced.
    await syncExpenseFundingInvestment(id, 'cash_advances', {});
    res.json({ success: true, message: 'Cash advance deleted' });
  } catch (err) {
    console.error('Error deleting cash advance:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

// ========== LIQUIDATIONS ==========
app.use('/api/liquidations', require('./server/liquidationItemSearchRouter').createLiquidationItemSearchRouter({ db, requireActiveUser }));
app.use('/api/projects-monitor', require('./server/projectSpendMonitorRouter').createProjectSpendMonitorRouter({ db, requireActiveUser }));
app.use(agentAccess.createAgentRouter({ db, getCurrentUser, isActiveUser }));
app.use(require('./server/agentBilling').createAgentBillingRouter({ db, getCurrentUser, isActiveUser }));
app.use(require('./server/agentProjectLog').createAgentProjectLogRouter({ db, getCurrentUser, isActiveUser, deleteField: FieldValue.delete() }));
app.use(require('./server/projectActivity').createProjectActivityRouter({ db, getCurrentUser, isActiveUser }));
app.use(require('./server/agentCalcsheet').createAgentCalcsheetRouter({
  db, getCurrentUser, isActiveUser,
  nextProjectSeq: () => incrementProjectSeq(),
  grandTotal: (q) => quotationGrandTotal(q),
  isAwardLocked: (q) => isAwardLocked(q),
  validateTiming: (q) => validateQuotationPurchaseTiming(q),
}));
app.use(require('./server/projectUpdates').createProjectUpdatesRouter({ db, getCurrentUser, isActiveUser, syncOperationsStatusToCalcsheet }));
app.use('/api/liquidations', require('./server/liquidationItemNumbersRouter').createLiquidationItemNumbersRouter({ db, requireActiveUser }));
app.use('/api/liquidations', require('./server/liquidationReceiptReviewRouter').createLiquidationReceiptReviewRouter({ db, requireActiveUser }));
app.get('/api/liquidations', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  const isAdmin = user.role === 'superadmin' || user.role === 'admin';
  try {
    const snap = isAdmin
      ? await db.collection('liquidations').get()
      : await db.collection('liquidations').where('user_id', '==', user.id).get();
    const rows = await Promise.all(snap.docs.map(async doc => {
      const liq = { id: doc.id, ...doc.data() };
      if (liq.user_id) {
        const uDoc = await db.collection('users').doc(liq.user_id).get();
        if (uDoc.exists) { liq.username = uDoc.data().username; liq.full_name = uDoc.data().full_name; }
      }
      return liq;
    }));
    // Attach each submitted form's workflow stage (paper hand-in → RJ review → payment) for the status chip.
    const submitted = rows.filter(r => r.status === 'submitted');
    if (submitted.length) {
      const { workflowState } = require('./server/liquidationWorkflow');
      const refs = col => submitted.map(r => db.collection(col).doc(r.id));
      const [reviews, reimbs] = await Promise.all([db.getAll(...refs('liquidation_receipt_reviews')), db.getAll(...refs('reimbursements'))]);
      submitted.forEach((r, i) => {
        const { id, username, full_name, ...data } = r;
        const rv = reviews[i].exists ? reviews[i].data() : null;
        try { r.workflow_state = workflowState(data, rv, reimbs[i].exists ? reimbs[i].data() : null); }
        catch (_) { r.workflow_state = null; }
        r.workflow_dates = { handed_in: rv?.physicalSubmission?.active ? (rv.physicalSubmission.submittedDate || null) : null, reviewed: rv?.active ? (rv.reviewDate || null) : null, reviewed_by: rv?.active ? (rv.reviewedByName || null) : null, reimbursed: r.reimbursed_at || null, needs_action: rv?.needsAction?.active ? rv.needsAction.note : null };
      });
    }
    rows.sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
    res.json({ success: true, liquidations: rows });
  } catch (err) {
    console.error('Error fetching liquidations:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

app.get('/api/liquidations/next-form-no', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  try {
    // Preview only; the real number is assigned when the form is submitted.
    const form_no = await previewLiquidationFormNo(user);
    res.json({ success: true, form_no, provisional: true });
  } catch (err) {
    console.error('Error fetching next form number:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

app.get('/api/liquidations/:id', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  try {
    const doc = await db.collection('liquidations').doc(req.params.id).get();
    if (!doc.exists) return res.status(404).json({ success: false, error: 'Liquidation not found' });
    const liq = { id: doc.id, ...doc.data() };
    if (user.role !== 'superadmin' && user.role !== 'admin' && liq.user_id !== user.id) return res.status(403).json({ success: false, error: 'Forbidden' });
    try { liq.receipt_review_content_hash = require('./server/liquidationReceiptReview').receiptReviewHash(liq); }
    catch (_) { liq.receipt_review_content_hash = null; } // Legacy malformed content stays loadable; it cannot be attested.
    try {
      const numbers = require('./server/liquidationItemNumbers');
      liq.physical_item_numbering_persisted = !!liq.physical_item_numbering;
      liq.physical_item_numbering = numbers.physicalNumbering(liq);
      liq.rows_json = JSON.stringify(numbers.numberedRows(liq));
    } catch (error) { liq.physical_item_numbering_error = error.message; }
    // Once RJ/an admin marks the form reviewed, non-admins can no longer propose edits.
    try {
      const review = await db.collection('liquidation_receipt_reviews').doc(doc.id).get();
      liq.receipt_review_locked = review.exists && require('./server/liquidationReceiptReview').reviewStatus(doc.data(), review.data()) === 'reviewed';
    } catch (_) { liq.receipt_review_locked = false; }
    res.json({ success: true, liquidation: liq });
  } catch (err) {
    console.error('Error fetching liquidation:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

// How long a started submit holds a draft (a crashed submit frees it after this).
const LIQ_SUBMIT_LOCK_MS = 2 * 60 * 1000;

app.post('/api/liquidations', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  const { date_of_submission, employee_name, employee_number, rows_json, receipts_json, total_amount, status, ca_id } = req.body;
  let { form_no } = req.body;
  const rawRows = rows_json || [];
  let receipts = receipts_json ? (typeof receipts_json === 'string' ? JSON.parse(receipts_json) : receipts_json) : [];
  const totals = liquidationTotalFromRows(rawRows, total_amount, user);
  if (totals.error) return res.status(400).json({ success: false, error: totals.error });
  const total = totals.total;
  const now = Math.floor(Date.now() / 1000);
  const liqStatus = status === 'submitted' ? 'submitted' : 'draft';
  const caId = ca_id ? String(ca_id) : null;
  let submitClaim = null;
  try {
    const { rows, numbering } = require('./server/liquidationItemNumbers').draftNumberedRows(rawRows, user, status === 'submitted' ? 'date-order-at-submit' : 'draft-date-order');
    const invalidCa = () => Object.assign(new Error('Invalid or unauthorized cash advance'), { status: 400 });
    const caRef = caId ? db.collection('cash_advances').doc(caId) : null;
    if (liqStatus === 'submitted') {
      if (caRef) {
        // Fail early on an unusable cash advance; the transaction below re-reads it.
        const caDoc = await caRef.get();
        if (!caDoc.exists || caDoc.data().user_id !== user.id || caDoc.data().status !== 'approved') throw invalidCa();
      }
      // Submitting moves money, so the same form must never be submitted twice
      // by a double click or a retry: the first request claims its content.
      const key = crypto.createHash('sha256').update(JSON.stringify([rawRows, caId, total])).digest('hex').slice(0, 40);
      const claimRef = db.collection('liquidation_submit_claims').doc(`${user.id}_${key}`);
      const claimed = await db.runTransaction(async (tx) => {
        const snap = await tx.get(claimRef);
        if (snap.exists && Date.now() - (Number((snap.data() || {}).at) || 0) < LIQ_SUBMIT_LOCK_MS) return false;
        tx.set(claimRef, { at: Date.now(), user_id: user.id });
        return true;
      });
      if (!claimed) return res.status(409).json({ success: false, error: 'This liquidation was just submitted. Reload the page before submitting it again.' });
      submitClaim = claimRef;
      // The browser's number is only a preview; the server assigns the real one.
      const provisionalNo = form_no;
      form_no = await allocateLiquidationFormNo(user);
      if (await isOtherLiquidationFormNo(provisionalNo, null)) {
        console.warn('[liquidation] submit sent another form\'s number as its folder key; receipts left where they are');
      } else {
        receipts = await relabelLiquidationReceipts(receipts, provisionalNo, form_no);
      }
    }
    // The form, the cash-advance balance and the claim are written together,
    // with the balance read inside the same transaction.
    const ref = db.collection('liquidations').doc();
    let caCoveredAmount = 0;
    let reimbursableAmount = 0;
    await db.runTransaction(async (tx) => {
      caCoveredAmount = 0;
      reimbursableAmount = liqStatus === 'submitted' && !caRef ? total : 0;
      if (liqStatus === 'submitted' && caRef) {
        const caDoc = await tx.get(caRef);
        if (!caDoc.exists || caDoc.data().user_id !== user.id || caDoc.data().status !== 'approved') throw invalidCa();
        const bal = parseFloat(caDoc.data().balance_remaining) || 0;
        // An overspend doesn't block submission — the amount beyond the CA's
        // balance splits off into a reimbursement claim instead.
        caCoveredAmount = Math.min(total, bal);
        reimbursableAmount = Math.max(0, total - bal);
      }
      // Reimbursable amounts — out-of-pocket claims, or the slice of a liquidation
      // that exceeds the CA's balance — are tracked so the requester gets paid
      // back (see /api/reimbursements).
      const reimbursementStatus = liqStatus === 'submitted' && reimbursableAmount > 0 ? 'pending' : null;
      tx.set(ref, { user_id: user.id, form_no: liqStatus === 'submitted' ? (form_no || null) : null, ...(liqStatus === 'submitted' ? {} : { draft_key: form_no || null }), date_of_submission: date_of_submission || null, employee_name: employee_name || null, employee_number: employee_number || null, physical_item_numbering: numbering, rows_json: JSON.stringify(rows), receipts_json: JSON.stringify(receipts), total_amount: total, ca_covered_amount: caCoveredAmount, reimbursable_amount: reimbursableAmount, ca_id: caId, status: liqStatus, reimbursement_status: reimbursementStatus, reimbursed_at: null, reimbursed_by: null, created_at: now, updated_at: now });
      if (liqStatus === 'submitted' && caRef) {
        // Decrement by the FULL total, not just the covered portion — a CA's
        // balance_remaining going negative IS the "company owes this employee" signal
        // the existing employee-balances rollup (CAFormPage.tsx) already reads.
        // ca_covered_amount/reimbursable_amount above are kept as informational splits
        // for display; they don't change what actually gets written to the CA balance.
        tx.update(caRef, { balance_remaining: FieldValue.increment(-total), updated_at: now });
      }
      if (liqStatus === 'submitted' && reimbursableAmount > 0) {
        tx.set(db.collection('reimbursements').doc(ref.id), {
          liquidationId: ref.id,
          formNo: form_no || null,
          employeeId: user.id,
          employeeName: employee_name || user.full_name || user.username || null,
          origin: caId ? 'ca_excess' : 'no_ca',
          amount: reimbursableAmount,
          caId: caId || null,
          status: 'pending',
          fundingSource: null,
          paidAt: null,
          paidBy: null,
          syncedInvestmentId: null,
          createdAt: now,
          updatedAt: now,
        });
      }
    });
    res.status(201).json({ success: true, id: ref.id, form_no: form_no || null, receipts, message: liqStatus === 'submitted' ? 'Liquidation submitted' : 'Draft saved' });
  } catch (err) {
    // Nothing was saved: free the claim so the owner can submit again at once.
    if (submitClaim) await submitClaim.delete().catch(() => {});
    if (err.status === 400) return res.status(400).json({ success: false, error: err.message });
    console.error('Error creating liquidation:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

app.put('/api/liquidations/:id', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  const { id } = req.params;
  let claimedSubmit = false;
  try {
    const ref = db.collection('liquidations').doc(id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ success: false, error: 'Liquidation not found' });
    const existing = doc.data();
    if (existing.user_id !== user.id) return res.status(403).json({ success: false, error: 'Forbidden' });
    if (existing.status === 'submitted') return res.status(400).json({ success: false, error: 'Cannot edit submitted liquidation' });
    const { date_of_submission, employee_name, employee_number, rows_json, receipts_json, total_amount, status, ca_id } = req.body;
    let { form_no } = req.body;
    // Submitting moves money (the CA balance and/or a reimbursement claim), so
    // two submits of the same draft must never both run: claim the draft in a
    // transaction first. The final write re-checks it too (see below).
    if (status === 'submitted') {
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const d = snap.data() || {};
        if (d.status === 'submitted') throw Object.assign(new Error('Cannot edit submitted liquidation'), { status: 400 });
        if (d.submit_lock_at && Date.now() - d.submit_lock_at < LIQ_SUBMIT_LOCK_MS) {
          throw Object.assign(new Error('This liquidation is already being submitted'), { status: 409 });
        }
        tx.update(ref, { submit_lock_at: Date.now() });
      });
      claimedSubmit = true;
    }
    // Still a draft (submitted forms are rejected above): number by date; frozen if this save submits.
    const { rows, numbering } = require('./server/liquidationItemNumbers').draftNumberedRows(rows_json || [], user, status === 'submitted' ? 'date-order-at-submit' : 'draft-date-order');
    let receipts = receipts_json ? (typeof receipts_json === 'string' ? JSON.parse(receipts_json) : receipts_json) : [];
    // Never let a save quietly drop stored receipts (see server/liquidationReceiptGuard.js).
    const guarded = require('./server/liquidationReceiptGuard').keepStoredReceipts(existing.receipts_json, receipts, req.body.removed_receipt_ids);
    if (guarded.restored.length) console.warn(`[liquidation] PUT ${id} omitted ${guarded.restored.length} stored receipt(s) without deleting them; kept them`);
    receipts = guarded.receipts;
    // From here on a failure must THROW, not return: the catch below is what
    // releases the submit claim taken above.
    const totals = liquidationTotalFromRows(rows_json || [], total_amount, user);
    if (totals.error) throw Object.assign(new Error(totals.error), { status: 400 });
    const total = totals.total;
    const now = Math.floor(Date.now() / 1000);
    const liqStatus = status === 'submitted' ? 'submitted' : 'draft';
    const caId = ca_id ? String(ca_id) : null;
    const caRef = caId ? db.collection('cash_advances').doc(caId) : null;
    const invalidCa = () => Object.assign(new Error('Invalid or unauthorized cash advance'), { status: 400 });
    let caCoveredAmount = 0;
    let reimbursableAmount = 0;
    let reimbursementStatus = null;
    if (liqStatus === 'submitted' && caRef) {
      // Fail early on an unusable cash advance; the transaction below re-reads it.
      const caDoc = await caRef.get();
      if (!caDoc.exists || caDoc.data().user_id !== user.id || caDoc.data().status !== 'approved') throw invalidCa();
    }
    if (liqStatus === 'submitted') {
      // A draft's number is only a preview (it may be days old); assign the real one now.
      // The stored key wins over whatever the browser sends with the submit.
      const provisionalNo = existing.draft_key || existing.form_no || form_no;
      form_no = await allocateLiquidationFormNo(user);
      if (await isOtherLiquidationFormNo(provisionalNo, id)) {
        console.warn(`[liquidation] PUT ${id}: folder key is another form's number; receipts left where they are`);
      } else {
        receipts = await relabelLiquidationReceipts(receipts, provisionalNo, form_no);
      }
    }
    // A draft has NO form number: the browser's value is only a private receipt-folder key (draft_key).
    // The real LQ number exists once submitted (allocated above).
    const draftKey = liqStatus === 'submitted' ? null : (form_no || existing.draft_key || existing.form_no || null);
    // One transaction for the form, the CA balance and the claim, re-checking
    // that the form is still a draft: a slow draft save can't undo a submit, and
    // a submit can't land twice.
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const d = snap.data() || {};
      if (d.status === 'submitted') throw Object.assign(new Error('Cannot edit submitted liquidation'), { status: 400 });
      if (liqStatus !== 'submitted' && d.submit_lock_at && Date.now() - d.submit_lock_at < LIQ_SUBMIT_LOCK_MS) {
        throw Object.assign(new Error('This liquidation is being submitted; reload it'), { status: 409 });
      }
      caCoveredAmount = 0;
      reimbursableAmount = liqStatus === 'submitted' && !caRef ? total : 0;
      if (liqStatus === 'submitted' && caRef) {
        // The balance is read here, inside the transaction, so a liquidation
        // submitted at the same moment against the same advance is counted.
        const caDoc = await tx.get(caRef);
        if (!caDoc.exists || caDoc.data().user_id !== user.id || caDoc.data().status !== 'approved') throw invalidCa();
        const bal = parseFloat(caDoc.data().balance_remaining) || 0;
        caCoveredAmount = Math.min(total, bal);
        reimbursableAmount = Math.max(0, total - bal);
      }
      reimbursementStatus = liqStatus === 'submitted' && reimbursableAmount > 0 ? 'pending' : null;
      tx.update(ref, { physical_item_numbering: numbering, form_no: liqStatus === 'submitted' ? (form_no || null) : null, draft_key: draftKey, date_of_submission: date_of_submission || null, employee_name: employee_name || null, employee_number: employee_number || null, rows_json: JSON.stringify(rows), receipts_json: JSON.stringify(receipts), total_amount: total, ca_covered_amount: caCoveredAmount, reimbursable_amount: reimbursableAmount, ca_id: caId, status: liqStatus, reimbursement_status: reimbursementStatus, updated_at: now, submit_lock_at: FieldValue.delete() });
      if (liqStatus === 'submitted' && caId) {
        // Full total, matching POST above — the CA's balance_remaining can go
        // negative, which is the existing "company owes this employee" signal.
        tx.update(caRef, { balance_remaining: FieldValue.increment(-total), updated_at: now });
      }
      if (liqStatus === 'submitted' && reimbursableAmount > 0) {
        tx.set(db.collection('reimbursements').doc(id), {
        liquidationId: id,
        formNo: form_no || null,
        employeeId: existing.user_id,
        employeeName: employee_name || user.full_name || user.username || null,
        origin: caId ? 'ca_excess' : 'no_ca',
        amount: reimbursableAmount,
        caId: caId || null,
        status: 'pending',
        fundingSource: null,
        paidAt: null,
        paidBy: null,
        syncedInvestmentId: null,
        createdAt: now,
        updatedAt: now,
        });
      }
    });
    claimedSubmit = false;
    res.json({ success: true, id, form_no: form_no || null, receipts, message: liqStatus === 'submitted' ? 'Liquidation submitted' : 'Draft updated' });
  } catch (err) {
    if (claimedSubmit) {
      // The submit didn't finish: release the claim so the owner can retry.
      await db.collection('liquidations').doc(id).update({ submit_lock_at: FieldValue.delete() }).catch(() => {});
    }
    if (err.status === 400 || err.status === 409) return res.status(err.status).json({ success: false, error: err.message });
    console.error('Error updating liquidation:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

// Admin-only: mark an out-of-pocket (no-CA) submitted liquidation as
// reimbursed (or revert to pending). CA-linked liquidations settle through the
// CA balance instead, so reimbursement tracking does not apply to them.
app.patch('/api/liquidations/:id', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user || user.scannerScope || (user.role !== 'superadmin' && user.approved !== 1 && user.approved !== true)) return res.status(401).json({ success: false, error: 'Unauthorized' });
  if (user.role !== 'superadmin' && user.role !== 'admin') return res.status(403).json({ success: false, error: 'Admin only' });
  const { reimbursement_status } = req.body || {};
  if (!['pending', 'reimbursed'].includes(reimbursement_status)) return res.status(400).json({ success: false, error: 'Invalid reimbursement status' });
  try {
    await db.runTransaction(async tx => {
      const ref = db.collection('liquidations').doc(req.params.id); const snap = await tx.get(ref);
      if (!snap.exists) throw Object.assign(new Error('Liquidation not found'), { status: 404 });
      const liq = snap.data();
      if (liq.status !== 'submitted' || liq.ca_id) throw Object.assign(new Error('Reimbursement status only applies to submitted liquidations without a CA'), { status: 400 });
      const reimbursementRef = db.collection('reimbursements').doc(req.params.id); const reimbursement = await tx.get(reimbursementRef);
      const review = await tx.get(db.collection('liquidation_receipt_reviews').doc(req.params.id));
      if (liq.reimbursement_status === reimbursement_status) return;
      const paymentException = reimbursement_status === 'reimbursed' ? require('./server/liquidationWorkflow').paymentAuthorization(liq, review.exists ? review.data() : null, req.body.urgentPaymentReason) : null;
      const now = Math.floor(Date.now() / 1000);
      tx.update(ref, { reimbursement_status, paymentException, reimbursed_at: reimbursement_status === 'reimbursed' ? now : null, reimbursed_by: reimbursement_status === 'reimbursed' ? user.id : null, updated_at: now });
      if (reimbursement.exists) {
        if (reimbursement_status === 'reimbursed') tx.update(reimbursementRef, { status: 'paid', paidAt: now, paidBy: user.id, updatedAt: now });
        else if (reimbursement.data().status === 'paid') tx.update(reimbursementRef, { status: 'pending', paidAt: null, paidBy: null, fundingSource: null, updatedAt: now });
      }
      tx.set(ref.collection('payment_status_history').doc(), { actor: user.id, at: now, before: liq.reimbursement_status || null, after: reimbursement_status, paymentException });
    });
    res.json({ success: true, message: reimbursement_status === 'reimbursed' ? 'Marked as reimbursed; receipt workflow tracked separately' : 'Reverted to pending reimbursement' });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ success: false, error: err.message });
    console.error('Error updating liquidation reimbursement status:', err); res.status(500).json({ success: false, error: 'Database error' });
  }
});

// Admin-only: list pending reimbursement claims (out-of-pocket liquidation rows,
// and the slice of any liquidation that exceeded its CA's balance).
app.get('/api/reimbursements', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user || user.scannerScope || (user.role !== 'superadmin' && user.approved !== 1 && user.approved !== true)) return res.status(401).json({ success: false, error: 'Unauthorized' });
  if (user.role !== 'superadmin' && user.role !== 'admin') return res.status(403).json({ success: false, error: 'Admin only' });
  try {
    const scope = req.query.scope || 'pending';
    if (!['pending', 'open', 'closed', 'all'].includes(scope)) return res.status(400).json({ error: 'Invalid reimbursement scope' });
    const snap = scope === 'pending' ? await db.collection('reimbursements').where('status', '==', 'pending').get() : await db.collection('reimbursements').limit(501).get();
    if (snap.docs.length > 500) return res.status(409).json({ error: 'Reimbursement review limit reached; narrow the ledger before loading' });
    const rows = await Promise.all(snap.docs.map(async doc => {
      const r = { id: doc.id, ...doc.data() };
      if (r.employeeId) {
        const uDoc = await db.collection('users').doc(r.employeeId).get();
        if (uDoc.exists) { r.username = uDoc.data().username; r.full_name = uDoc.data().full_name; }
      }
      if (scope !== 'pending') r.workflowStatus = await require('./server/liquidationWorkflow').reimbursementWorkflow(db, r);
      return r;
    }));
    rows.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    res.json({ success: true, reimbursements: rows.filter(r => scope === 'open' ? r.workflowStatus !== 'closed' : scope === 'closed' ? r.workflowStatus === 'closed' : true) });
  } catch (err) {
    console.error('Error fetching reimbursements:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

// ── Per-line reimbursement payments (ledger: reimbursement_payments) ──────────
// A reimbursement doc stays 'pending' until fully paid. `paidAmount` / `paidRowIds`
// accumulate as admins pay receipted lines now and the rest after the employee
// complies; every payment (partial or whole) is one ledger doc.
function round2(n) { return Math.round((Number(n) || 0) * 100) / 100; }
function reimbursementRemaining(r) { return Math.max(0, round2((Number(r.amount) || 0) - (Number(r.paidAmount) || 0))); }
// Proof of payment (e.g. an InstaPay/GCash screenshot already uploaded to OneDrive by the client).
function normalizeProofRef(p) {
  if (!p || typeof p !== 'object') return null;
  const { oneDriveId, webUrl, filename } = p;
  if (typeof oneDriveId !== 'string' || !oneDriveId.trim() || typeof webUrl !== 'string' || typeof filename !== 'string') return null;
  return { oneDriveId: oneDriveId.trim(), webUrl, filename };
}
function parseJsonArray(raw) {
  try { const v = typeof raw === 'string' ? JSON.parse(raw) : raw; return Array.isArray(v) ? v : []; } catch (e) { return []; }
}
// Admin-only: the lines of a pending out-of-pocket claim with receipt + paid status,
// plus its payment ledger. Drives the "Pay lines" dialog.
app.get('/api/reimbursements/:id/lines', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user || user.scannerScope || (user.role !== 'superadmin' && user.approved !== 1 && user.approved !== true)) return res.status(401).json({ success: false, error: 'Unauthorized' });
  if (user.role !== 'superadmin' && user.role !== 'admin') return res.status(403).json({ success: false, error: 'Admin only' });
  try {
    const { id } = req.params;
    const rSnap = await db.collection('reimbursements').doc(id).get();
    if (!rSnap.exists) return res.status(404).json({ success: false, error: 'Reimbursement not found' });
    const r = rSnap.data();
    const liqSnap = await db.collection('liquidations').doc(r.liquidationId).get();
    if (!liqSnap.exists) return res.status(404).json({ success: false, error: 'Liquidation not found' });
    const liq = liqSnap.data();
    const receiptRowIds = new Set(parseJsonArray(liq.receipts_json).map(x => x && x.rowId).filter(Boolean));
    const paid = new Set(r.paidRowIds || []);
    const lines = require('./server/liquidationItemNumbers').numberedRows(liq)
      .filter(row => row && row.id && (parseFloat(row.amount) || 0) > 0)
      .map(row => ({
        rowId: row.id, physicalItemNo: row.physicalItemNo, date: row.date || '', category: row.category || '',
        particulars: row.particulars || '', amount: parseFloat(row.amount) || 0,
        hasReceipt: receiptRowIds.has(row.id), paid: r.status === 'paid' || paid.has(row.id),
      }));
    const paySnap = await db.collection('reimbursement_payments').where('reimbursementId', '==', id).get();
    const payments = paySnap.docs.map(d => ({ id: d.id, ...d.data() })).sort((a, b) => (b.paidAt || 0) - (a.paidAt || 0));
    res.json({
      success: true, lines, payments, holdNote: r.holdNote || '', flaggedRowIds: r.flaggedRowIds || [],
      amount: Number(r.amount) || 0, paidAmount: r.status === 'paid' ? Number(r.amount) || 0 : Number(r.paidAmount) || 0, origin: r.origin, status: r.status,
    });
  } catch (err) {
    console.error('Error fetching reimbursement lines:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

// Reads + validates one claim's line payment inside a transaction and returns the writes to apply.
// All reads happen here (Firestore requires reads before writes), so a multi-claim transfer can
// plan every claim first and then apply them together.
async function planClaimLinePayment(txn, id, rowIds, ctx) {
  const reimbRef = db.collection('reimbursements').doc(id);
  const rSnap = await txn.get(reimbRef);
  if (!rSnap.exists) throw Object.assign(new Error('Reimbursement not found'), { status: 404 });
  const r = rSnap.data();
  if (r.status !== 'pending') throw Object.assign(new Error(`${r.formNo || id} is not pending`), { status: 400 });
  if (r.origin !== 'no_ca') throw Object.assign(new Error(`${r.formNo || id}: line-by-line payment is only for out-of-pocket claims — pay CA-excess claims as a whole`), { status: 400 });
  const liqRef = db.collection('liquidations').doc(r.liquidationId);
  const liqSnap = await txn.get(liqRef);
  if (!liqSnap.exists) throw Object.assign(new Error('Liquidation not found'), { status: 404 });
  const liq = liqSnap.data();
  const reviewSnap = await txn.get(db.collection('liquidation_receipt_reviews').doc(r.liquidationId));
  const paymentException = require('./server/liquidationWorkflow').paymentAuthorization(liq, reviewSnap.exists ? reviewSnap.data() : null, ctx.urgentPaymentReason);
  const rows = parseJsonArray(liq.rows_json);
  const receiptRowIds = new Set(parseJsonArray(liq.receipts_json).map(x => x && x.rowId).filter(Boolean));
  const alreadyPaid = new Set(r.paidRowIds || []);
  const selected = [];
  for (const rowId of rowIds) {
    const row = rows.find(x => x && x.id === rowId);
    if (!row) throw Object.assign(new Error(`Line ${rowId} is not on ${r.formNo || id}`), { status: 400 });
    if (alreadyPaid.has(rowId)) throw Object.assign(new Error(`Line "${row.particulars || rowId}" on ${r.formNo || id} is already paid`), { status: 400 });
    selected.push(row);
  }
  const noReceipt = selected.filter(row => !receiptRowIds.has(row.id));
  if (noReceipt.length > 0 && !ctx.overrideReason) {
    throw Object.assign(new Error(`${noReceipt.length} selected line(s) on ${r.formNo || id} have no receipt — attach receipts or give an override reason`), { status: 400 });
  }
  const amount = round2(selected.reduce((sum, row) => sum + (parseFloat(row.amount) || 0), 0));
  if (amount <= 0) throw Object.assign(new Error(`Selected lines on ${r.formNo || id} total zero`), { status: 400 });
  const total = round2(r.amount);
  const newPaidAmount = round2((Number(r.paidAmount) || 0) + amount);
  if (newPaidAmount > total + 0.005) throw Object.assign(new Error(`Selected lines exceed the amount still owed on ${r.formNo || id}`), { status: 400 });
  const complete = newPaidAmount >= total - 0.005;
  const payRef = db.collection('reimbursement_payments').doc();
  const { now, user, fs } = ctx;
  return {
    payRef, amount, complete, rowIds, formNo: r.formNo, employeeName: r.employeeName, claimId: id,
    remaining: round2(total - newPaidAmount),
    apply(t) {
      t.set(payRef, {
        reimbursementId: id, liquidationId: r.liquidationId, formNo: r.formNo || null,
        employeeId: r.employeeId || null, employeeName: r.employeeName || null,
        kind: 'lines', rowIds, amount, fundingSource: fs,
        reference: ctx.reference,
        overrideReason: noReceipt.length > 0 ? ctx.overrideReason : null,
        noReceiptRowIds: noReceipt.map(row => row.id),
        proofRef: ctx.proofRef, paymentException,
        transferId: ctx.transferId || null,
        paidAt: now, paidBy: user.id, createdAt: now,
      });
      const update = { paidAmount: newPaidAmount, paidRowIds: [...alreadyPaid, ...rowIds], updatedAt: now };
      if (complete) Object.assign(update, { status: 'paid', paidAt: now, paidBy: user.id, fundingSource: fs });
      t.update(reimbRef, update);
      if (complete) t.update(liqRef, { reimbursement_status: 'reimbursed', reimbursed_at: now, reimbursed_by: user.id });
    },
  };
}

function validRowIdArray(rowIds) {
  return Array.isArray(rowIds) && rowIds.length > 0 && rowIds.length <= 500
    && rowIds.every(x => typeof x === 'string' && x.trim()) && new Set(rowIds).size === rowIds.length;
}

// Pays plans in one transaction, then mirrors each payment into the Investment Tracker.
async function runClaimLinePayments(claims, ctx) {
  const plans = await db.runTransaction(async (txn) => {
    const out = [];
    for (const c of claims) out.push(await planClaimLinePayment(txn, c.id, c.rowIds, ctx)); // all reads first
    for (const plan of out) plan.apply(txn);
    return out;
  });
  let syncOk = true;
  for (const plan of plans) {
    const ok = await syncExpenseFundingInvestment(plan.payRef.id, 'reimbursement_payments', {
      date: new Date(ctx.now * 1000).toISOString().slice(0, 10),
      amount: plan.amount,
      fundingSource: ctx.fs,
      description: `Reimbursement ${plan.formNo || plan.claimId} (${plan.rowIds.length} line${plan.rowIds.length === 1 ? '' : 's'}): ${plan.employeeName || ''}`.trim(),
      createdAt: new Date(ctx.now * 1000).toISOString(),
    });
    if (!ok) syncOk = false;
  }
  return { plans, syncOk };
}

// An admin recording a payment to themselves is the one payment nobody else
// has looked at: only a superadmin may. Throws a 403 for the routes' catch.
async function refuseOwnClaims(user, ids) {
  if (!user || user.role === 'superadmin') return;
  for (const id of ids) {
    const snap = await db.collection('reimbursements').doc(String(id)).get();
    if (snap.exists && String((snap.data() || {}).employeeId) === String(user.id)) {
      throw Object.assign(new Error('Another admin must record the payment of your own claim'), { status: 403 });
    }
  }
}

function claimPaymentContext(req, user) {
  const body = req.body || {};
  // (Each pay route calls refuseOwnClaims first: nobody but a superadmin
  // records a payment to themselves.)
  return {
    user,
    now: Math.floor(Date.now() / 1000),
    fs: normalizeFundingSource(body.fundingSource),
    reference: typeof body.reference === 'string' ? body.reference.trim() : '',
    overrideReason: typeof body.overrideReason === 'string' ? body.overrideReason.trim() : '',
    proofRef: normalizeProofRef(body.proofRef),
    urgentPaymentReason: body.urgentPaymentReason,
    partialAmount: body.amount,
    note: typeof body.note === 'string' ? body.note.trim().slice(0, 1000) : undefined,
    flaggedRowIds: Array.isArray(body.flaggedRowIds) && body.flaggedRowIds.length <= 500 && body.flaggedRowIds.every(x => typeof x === 'string') ? body.flaggedRowIds : undefined,
  };
}

// Admin-only: pay selected lines of a pending out-of-pocket claim (e.g. only the lines
// that have receipts). Lines without a receipt need an overrideReason. The claim flips
// to 'paid' only once every peso is paid.
app.post('/api/reimbursements/:id/pay-lines', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user || user.scannerScope || (user.role !== 'superadmin' && user.approved !== 1 && user.approved !== true)) return res.status(401).json({ success: false, error: 'Unauthorized' });
  if (user.role !== 'superadmin' && user.role !== 'admin') return res.status(403).json({ success: false, error: 'Admin only' });
  const { id } = req.params;
  const { rowIds } = req.body || {};
  if (!validRowIdArray(rowIds)) return res.status(400).json({ success: false, error: 'rowIds must be a non-empty array of unique line ids' });
  try {
    await refuseOwnClaims(user, [id]);
    const ctx = claimPaymentContext(req, user);
    const { plans, syncOk } = await runClaimLinePayments([{ id, rowIds }], ctx);
    const p = plans[0];
    res.json({
      success: true, paymentId: p.payRef.id, amount: p.amount, remaining: p.remaining, complete: p.complete,
      message: p.complete ? 'Claim fully paid' : `Paid ${p.amount.toFixed(2)} — ${p.remaining.toFixed(2)} still owed`,
      syncWarning: !syncOk,
    });
  } catch (err) {
    if (err && err.status) return res.status(err.status).json({ success: false, error: err.message });
    console.error('Error paying reimbursement lines:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

// Admin-only: one transfer covering lines from SEVERAL claims (liquidation forms). Body:
// { claims: [{ id, rowIds }], reference, fundingSource, proofRef, overrideReason }. All-or-nothing;
// each claim still gets its own ledger entry, linked by a shared transferId.
app.post('/api/reimbursements/pay-lines-batch', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user || user.scannerScope || (user.role !== 'superadmin' && user.approved !== 1 && user.approved !== true)) return res.status(401).json({ success: false, error: 'Unauthorized' });
  if (user.role !== 'superadmin' && user.role !== 'admin') return res.status(403).json({ success: false, error: 'Admin only' });
  const { claims } = req.body || {};
  if (!Array.isArray(claims) || claims.length === 0 || claims.length > 50
    || claims.some(c => !c || typeof c.id !== 'string' || !c.id.trim() || !validRowIdArray(c.rowIds))
    || new Set(claims.map(c => c.id)).size !== claims.length) {
    return res.status(400).json({ success: false, error: 'claims must be a list of unique claims, each with its selected line ids' });
  }
  try {
    await refuseOwnClaims(user, claims.map((c) => c.id));
    const ctx = claimPaymentContext(req, user);
    ctx.transferId = db.collection('reimbursement_payments').doc().id;
    const { plans, syncOk } = await runClaimLinePayments(claims, ctx);
    const total = round2(plans.reduce((sum, p) => sum + p.amount, 0));
    res.json({
      success: true, transferId: ctx.transferId, amount: total, claims: plans.length,
      completed: plans.filter(p => p.complete).length,
      message: `Paid ${total.toFixed(2)} across ${plans.length} claim${plans.length === 1 ? '' : 's'}`,
      syncWarning: !syncOk,
    });
  } catch (err) {
    if (err && err.status) return res.status(err.status).json({ success: false, error: err.message });
    console.error('Error paying reimbursement lines (batch):', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

// Admin-only: mark a single pending reimbursement as paid, optionally recording an
// out-of-pocket funding source so it syncs into the Investment Tracker.
app.post('/api/reimbursements/:id/pay', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user || user.scannerScope || (user.role !== 'superadmin' && user.approved !== 1 && user.approved !== true)) return res.status(401).json({ success: false, error: 'Unauthorized' });
  if (user.role !== 'superadmin' && user.role !== 'admin') return res.status(403).json({ success: false, error: 'Admin only' });
  try {
    await refuseOwnClaims(user, [req.params.id]);
    const ctx = claimPaymentContext(req, user);
    const { plans } = await require('./server/reimbursementSettlement').settleRemaining(db, [req.params.id], ctx, n => FieldValue.increment(n), true);
    const p = plans[0];
    // A partial payment gets its own investment row (keyed by the payment), so later payments never overwrite it.
    const syncOk = await syncExpenseFundingInvestment(p.isPartial ? p.payRef.id : p.id, p.isPartial ? 'reimbursement_payments' : 'reimbursements', { date: new Date(ctx.now * 1000).toISOString().slice(0, 10), amount: p.amount, fundingSource: ctx.fs, description: `Reimbursement ${p.r.formNo || p.id}${p.isPartial ? ' (partial)' : ''}: ${p.r.employeeName || ''}`.trim(), createdAt: new Date(ctx.now * 1000).toISOString() });
    const left = round2(p.remaining - p.amount);
    res.json({ success: true, partial: p.isPartial, remaining: left, message: p.isPartial ? `Paid ${p.amount.toFixed(2)} — ${left.toFixed(2)} still owed` : 'Reimbursement marked paid; receipt workflow tracked separately', syncWarning: !syncOk });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ success: false, error: err.message });
    console.error('Error paying reimbursement:', err); res.status(500).json({ success: false, error: 'Database error' });
  }
});

// Admin-only: batch-mark pending reimbursements as paid, optionally from a shared funding source.
app.post('/api/reimbursements/batch-mark', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user || user.scannerScope || (user.role !== 'superadmin' && user.approved !== 1 && user.approved !== true)) return res.status(401).json({ success: false, error: 'Unauthorized' });
  if (user.role !== 'superadmin' && user.role !== 'admin') return res.status(403).json({ success: false, error: 'Admin only' });
  const { ids } = req.body || {};
  if (!Array.isArray(ids) || !ids.length || ids.length > 50 || ids.some(id => typeof id !== 'string' || !id.trim() || id.includes('/')) || new Set(ids).size !== ids.length) return res.status(400).json({ success: false, error: 'Supply 1–50 unique reimbursement IDs' });
  try {
    await refuseOwnClaims(user, ids);
    const ctx = claimPaymentContext(req, user);
    const { plans, skipped } = await require('./server/reimbursementSettlement').settleRemaining(db, ids, ctx, n => FieldValue.increment(n));
    let syncWarning = false;
    for (const p of plans) {
      const ok = await syncExpenseFundingInvestment(p.id, 'reimbursements', { date: new Date(ctx.now * 1000).toISOString().slice(0, 10), amount: p.amount, fundingSource: ctx.fs, description: `Reimbursement ${p.r.formNo || p.id}: ${p.r.employeeName || ''}`.trim() });
      if (!ok) syncWarning = true;
    }
    res.json({ success: true, updated: plans.length, skipped, syncWarning, message: `Marked ${plans.length} as reimbursed; receipt workflow tracked separately` });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ success: false, error: err.message });
    console.error('Error batch-marking reimbursements:', err); res.status(500).json({ success: false, error: 'Database error' });
  }
});

// ── Payment transfers (payment_transfers) ─────────────────────────────────────
// One real transfer + its proof, broken down across the CAs/reimbursements it paid.
// A record of the money trail only: it never changes a CA balance or a claim's paid
// amount (those stay with the approve/pay endpoints). See server/paymentTransfers.js.
async function requireFinanceAdmin(req, res) {
  const user = await getCurrentUser(req);
  if (!user || user.scannerScope || (user.role !== 'superadmin' && user.approved !== 1 && user.approved !== true)) { res.status(401).json({ success: false, error: 'Unauthorized' }); return null; }
  if (user.role !== 'superadmin' && user.role !== 'admin') { res.status(403).json({ success: false, error: 'Admin only' }); return null; }
  return user;
}

// Validates the body and checks every allocation against its source doc and other transfers.
async function preparePaymentTransfer(body, excludeId) {
  const pt = require('./server/paymentTransfers');
  const { value, error } = pt.normalizeTransferInput(body);
  if (error) return { error };
  value.proofRef = normalizeProofRef(body.proofRef);
  if (body.proofRef && !value.proofRef) return { error: 'Invalid proof of payment reference' };
  const docs = {};
  await Promise.all(value.allocations.map(async a => {
    const snap = await db.collection(pt.SOURCE_COLLECTION[a.type]).doc(a.id).get();
    if (snap.exists) docs[pt.allocationKey(a)] = snap.data();
  }));
  const others = await db.collection('payment_transfers').where('allocationKeys', 'array-contains-any', value.allocationKeys).get();
  const limitError = pt.applyAllocationLimits(value.allocations, docs, pt.otherAllocationTotals(others.docs.map(d => ({ id: d.id, ...d.data() })), excludeId));
  if (limitError) return { error: limitError };
  return { value };
}

// ?key=cash_advance:<id> | reimbursement:<id> narrows to transfers touching that document.
app.get('/api/payment-transfers', async (req, res) => {
  if (!(await requireFinanceAdmin(req, res))) return;
  try {
    const key = typeof req.query.key === 'string' ? req.query.key.trim() : '';
    const snap = key
      ? await db.collection('payment_transfers').where('allocationKeys', 'array-contains', key).get()
      : await db.collection('payment_transfers').limit(1000).get();
    const transfers = snap.docs.map(d => ({ ...d.data(), id: d.id })).sort((a, b) => String(b.date).localeCompare(String(a.date)));
    res.json({ success: true, transfers });
  } catch (err) {
    console.error('Error fetching payment transfers:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

// Optional body.id lets a transfer reuse an existing reimbursement_payments.transferId.
app.post('/api/payment-transfers', async (req, res) => {
  const user = await requireFinanceAdmin(req, res);
  if (!user) return;
  const body = req.body || {};
  const customId = typeof body.id === 'string' ? body.id.trim() : '';
  if (customId && !/^[A-Za-z0-9_-]{3,100}$/.test(customId)) return res.status(400).json({ success: false, error: 'Transfer id may only use letters, digits, - and _' });
  try {
    const { value, error } = await preparePaymentTransfer(body, null);
    if (error) return res.status(400).json({ success: false, error });
    const ref = customId ? db.collection('payment_transfers').doc(customId) : db.collection('payment_transfers').doc();
    const now = Math.floor(Date.now() / 1000);
    await ref.create({ ...value, createdBy: user.id, createdAt: now, updatedBy: user.id, updatedAt: now });
    res.status(201).json({ success: true, id: ref.id, message: 'Transfer recorded' });
  } catch (err) {
    if (err && err.code === 6) return res.status(409).json({ success: false, error: 'A transfer with that id already exists' });
    console.error('Error creating payment transfer:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

// Full replace of the transfer's fields; omitting proofRef keeps the stored proof.
app.put('/api/payment-transfers/:id', async (req, res) => {
  const user = await requireFinanceAdmin(req, res);
  if (!user) return;
  try {
    const ref = db.collection('payment_transfers').doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ success: false, error: 'Transfer not found' });
    const body = req.body || {};
    const { value, error } = await preparePaymentTransfer(body, req.params.id);
    if (error) return res.status(400).json({ success: false, error });
    if (body.proofRef === undefined) value.proofRef = snap.data().proofRef || null;
    await ref.update({ ...value, updatedBy: user.id, updatedAt: Math.floor(Date.now() / 1000) });
    res.json({ success: true, id: ref.id, message: 'Transfer updated' });
  } catch (err) {
    console.error('Error updating payment transfer:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

app.delete('/api/payment-transfers/:id', async (req, res) => {
  if (!(await requireFinanceAdmin(req, res))) return;
  try {
    const ref = db.collection('payment_transfers').doc(req.params.id);
    if (!(await ref.get()).exists) return res.status(404).json({ success: false, error: 'Transfer not found' });
    await ref.delete();
    res.json({ success: true, message: 'Transfer deleted' });
  } catch (err) {
    console.error('Error deleting payment transfer:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

app.delete('/api/liquidations/:id', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  const { id } = req.params;
  const isAdmin = user.role === 'superadmin' || user.role === 'admin';
  try {
    const ref = db.collection('liquidations').doc(id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ success: false, error: 'Liquidation not found' });
    const liq = doc.data();
    if (!isAdmin && liq.user_id !== user.id) return res.status(403).json({ success: false, error: 'Forbidden' });
    // Once submitted, a liquidation has moved money (CA balance, a claim, synced
    // expenses) and may have been reviewed or paid: only an admin may delete it.
    // Owners fix a submitted form through propose-edit.
    if (!isAdmin && liq.status === 'submitted') {
      return res.status(403).json({ success: false, error: 'A submitted liquidation can only be deleted by an admin. Propose an edit instead.' });
    }
    if (liq.submit_lock_at && Date.now() - liq.submit_lock_at < LIQ_SUBMIT_LOCK_MS) {
      return res.status(409).json({ success: false, error: 'This liquidation is being submitted; try again in a moment' });
    }
    const total = parseFloat(liq.total_amount) || 0;
    const caId = liq.ca_id || null;
    const now = Math.floor(Date.now() / 1000);
    const reimbursementRef = db.collection('reimbursements').doc(id);
    const reimbursementSnap = await reimbursementRef.get();
    const reimbursement = reimbursementSnap.exists ? reimbursementSnap.data() : null;
    // Checked before anything changes (this used to run after the CA refund).
    if (reimbursement && reimbursement.status === 'pending' && (Number(reimbursement.paidAmount) || 0) > 0) {
      return res.status(400).json({ success: false, error: 'This liquidation is partly reimbursed — it cannot be deleted.' });
    }
    if (liq.status === 'submitted' && caId) {
      // The CA's balance_remaining was decremented by the FULL total at submission.
      // If the reimbursable portion was already paid out, that amount was already
      // restored to the CA balance at payment time (see POST /api/reimbursements/:id/pay)
      // — refund only the remaining CA-covered portion here to avoid double-crediting.
      const alreadyRestored = reimbursement && reimbursement.status === 'paid' ? (parseFloat(reimbursement.amount) || 0) : 0;
      const refundAmount = total - alreadyRestored;
      if (refundAmount > 0) {
        await db.collection('cash_advances').doc(caId).update({ balance_remaining: FieldValue.increment(refundAmount), updated_at: now });
      }
    }
    // Drop any still-pending reimbursement claim this liquidation spawned — an
    // already-paid one stays as the payment record even though its source liquidation
    // is gone, same reasoning as applyLiquidationRevision's paid-amount guard.
    if (reimbursement && reimbursement.status === 'pending') {
      await reimbursementRef.delete();
    }
    // Expense rows synced from this liquidation go with it, so the same receipts
    // can't be counted again if the form is filed anew.
    if (liq.status === 'submitted') {
      for (const collection of ['project_expenses', 'overhead_expenses']) {
        const synced = await db.collection(collection).where('sourceLiquidationId', '==', id).get();
        await Promise.all(synced.docs.map((d) => d.ref.delete()));
        // A row an admin had marked as an owner's capital has an investment entry: remove that too.
        await Promise.all(synced.docs.map((d) => syncExpenseFundingInvestment(d.id, collection, {})));
      }
    }
    await ref.delete();
    res.json({ success: true, message: 'Liquidation deleted' });
  } catch (err) {
    console.error('Error deleting liquidation:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

// ── Submitted-liquidation edit workflow ──────────────────────────────────────
// Submitted liquidations stay closed to direct PUTs, but the filing owner (or
// an admin) can propose an edit that a superadmin approves; a superadmin's own
// edit applies immediately. Applying a revision reconciles the side effects of
// the original submission — the linked CA balance delta and the
// project_expenses rows synced from this liquidation — and snapshots the
// before/after state to liquidation_revision_audit.

// A liquidation's total is the sum of its rows. The browser sends total_amount
// too, but it moves money (it is taken off the cash advance balance and any
// excess becomes a reimbursement claim), so the server recomputes it and
// refuses a total that is negative or doesn't match the rows.
function liquidationTotalFromRows(rowsJson, clientTotal, user) {
  // Same rule as the form (LiquidationFormPage: Number(r.amount) || 0), so a
  // half-typed amount on a draft counts as 0 instead of blocking the save.
  let sum = 0;
  const staff = user && user.role !== 'superadmin' && user.role !== 'admin';
  for (const row of parseLiqRows(rowsJson)) {
    const amount = Number(row && row.amount);
    // Out-of-range numbers (1e308 twice adds up to Infinity) are refused outright.
    if (Number.isNaN(amount) ? false : Math.abs(amount) > 1e9) return { error: 'A line amount is too large' };
    // A minus line can quietly offset an inflated one; only admins enter credits.
    if (staff && Number.isFinite(amount) && amount < 0) return { error: 'Line amounts cannot be negative' };
    sum += Number.isFinite(amount) ? amount : 0;
  }
  const total = Math.round(sum * 100) / 100;
  if (total < 0) return { error: 'A liquidation total cannot be negative' };
  if (clientTotal !== undefined && clientTotal !== null && clientTotal !== '') {
    const sent = Number(clientTotal);
    if (!Number.isFinite(sent) || Math.abs(sent - total) > 0.01) return { error: 'The total does not match the rows' };
  }
  return { total };
}

function parseLiqRows(rowsJson) {
  if (Array.isArray(rowsJson)) return rowsJson;
  if (typeof rowsJson !== 'string') return [];
  try { const p = JSON.parse(rowsJson || '[]'); return Array.isArray(p) ? p : []; } catch { return []; }
}

async function applyLiquidationRevision(liqId, liq, revision, approver) {
  const now = Math.floor(Date.now() / 1000);
  const oldRows = parseLiqRows(liq.rows_json);
  const { rows: newRows } = await require('./server/liquidationItemNumbers').reserveNumberedRows(db, db.collection('liquidations').doc(liqId), parseLiqRows(revision.rows_json), approver);
  const oldTotal = parseFloat(liq.total_amount) || 0;
  const newTotal = parseFloat(revision.total_amount) || 0;

  // CA reconciliation: only the delta moves on balance_remaining (raw, uncapped —
  // same as POST/PUT above, a negative balance is the "company owes this employee"
  // signal, not an error). ca_covered_amount/reimbursable_amount are recomputed as
  // an informational split against what the CA's balance was before THIS
  // liquidation's own prior effect (i.e. undoing oldTotal), so the split reflects
  // the revision as if it were a fresh submission against that same starting point.
  let newCaCoveredAmount = 0;
  let newReimbursableAmount = newTotal;
  let caRef = null;
  let caDelta = 0;
  if (liq.ca_id) {
    caRef = db.collection('cash_advances').doc(String(liq.ca_id));
    const caDoc = await caRef.get();
    if (caDoc.exists) {
      const bal = parseFloat(caDoc.data().balance_remaining) || 0;
      const balBeforeThisLiquidation = bal + oldTotal;
      newCaCoveredAmount = Math.min(newTotal, Math.max(0, balBeforeThisLiquidation));
      newReimbursableAmount = Math.max(0, newTotal - balBeforeThisLiquidation);
      caDelta = newTotal - oldTotal;
    } else {
      caRef = null; // nothing to write balance_remaining onto
    }
  }

  // A revision may not silently change an amount that's already been paid out —
  // reject it and let the payment discrepancy be resolved by hand first.
  const reimbursementRef = db.collection('reimbursements').doc(liqId);
  const reimbursementSnap = await reimbursementRef.get();
  const existingReimbursement = reimbursementSnap.exists ? reimbursementSnap.data() : null;
  if (existingReimbursement && existingReimbursement.status === 'paid' && (parseFloat(existingReimbursement.amount) || 0) !== newReimbursableAmount) {
    throw Object.assign(new Error('This revision would change an already-paid reimbursement amount — resolve the payment discrepancy manually before revising.'), { status: 400 });
  }

  if (existingReimbursement && existingReimbursement.status === 'pending' && (Number(existingReimbursement.paidAmount) || 0) > 0) {
    throw Object.assign(new Error('This liquidation is partly reimbursed — finish paying it before revising, or resolve the payment discrepancy manually.'), { status: 400 });
  }
  // Some paid claims have no reimbursements record (older forms, expenses
  // promoted to a liquidation): the form itself says it was reimbursed. Treat
  // that like a paid claim — the amount can't change, and no new claim opens.
  const reimbursedWithoutRecord = !existingReimbursement && liq.reimbursement_status === 'reimbursed';
  if (reimbursedWithoutRecord) {
    const paidBefore = liq.reimbursable_amount != null ? (parseFloat(liq.reimbursable_amount) || 0) : (liq.ca_id ? 0 : oldTotal);
    if (Math.abs(paidBefore - newReimbursableAmount) > 0.005) {
      throw Object.assign(new Error('This liquidation was already reimbursed — an edit that changes the reimbursed amount has to be settled by hand first.'), { status: 400 });
    }
  }

  if (caRef && caDelta !== 0) {
    await caRef.update({ balance_remaining: FieldValue.increment(-caDelta), updated_at: now });
  }

  // project_expenses / overhead_expenses re-sync: a row with a project goes to
  // project_expenses, a row with an amount but no project goes to overhead_expenses
  // (e.g. software subscriptions liquidated without a project). Existing synced
  // docs are updated/deleted/moved to match the revision. Brand-new (never
  // previously synced) PROJECT rows only sync if they're new in this revision —
  // older filings that predate the sync feature stay unsynced as project costs so
  // applying an unrelated fix doesn't retroactively inject historical project
  // costs into the P&L. That conservatism doesn't apply to OVERHEAD: an
  // unassigned row was always meant to be an overhead cost, so any row lacking a
  // project auto-syncs to overhead_expenses on revision, old or new — this is
  // exactly how a legacy liquidation missing its project assignment gets fixed.
  const liqDescription = (row) => liq.form_no
    ? `Liquidation ${liq.form_no}: ${(row.particulars || '').trim() || 'Liquidation'}`
    : ((row.particulars || '').trim() || 'Liquidation');
  const [expSnap, ohSnap] = await Promise.all([
    db.collection('project_expenses').where('sourceLiquidationId', '==', liqId).get(),
    db.collection('overhead_expenses').where('sourceLiquidationId', '==', liqId).get(),
  ]);
  const expByRowId = new Map();
  expSnap.docs.forEach(d => { const rid = d.data().sourceLiquidationRowId; if (rid) expByRowId.set(rid, d); });
  const ohByRowId = new Map();
  ohSnap.docs.forEach(d => { const rid = d.data().sourceLiquidationRowId; if (rid) ohByRowId.set(rid, d); });
  const oldRowIds = new Set(oldRows.map(r => r.id));
  const newById = new Map(newRows.map(r => [r.id, r]));
  const revisedFiledBy = (revision.employee_name ?? liq.employee_name) || null;
  const revisedFiledAt = (revision.date_of_submission ?? liq.date_of_submission) || null;
  // Receipt links keyed by rowId, from the revision's receipts (falling back to
  // the liquidation's current receipts if the revision didn't touch them) — only
  // entries that actually finished uploading (oneDriveId/webUrl present) count.
  const newReceiptsList = parseLiqRows(revision.receipts_json != null ? revision.receipts_json : liq.receipts_json);
  const receiptByRowId = new Map();
  newReceiptsList.forEach(r => { if (r && r.rowId && r.oneDriveId && r.webUrl && !receiptByRowId.has(r.rowId)) receiptByRowId.set(r.rowId, { oneDriveId: r.oneDriveId, webUrl: r.webUrl, filename: r.filename || 'receipt' }); });
  const batch = db.batch();
  for (const [rowId, expDoc] of expByRowId) {
    const row = newById.get(rowId);
    if (!row || !row.projectId || !(Number(row.amount) > 0)) { batch.delete(expDoc.ref); continue; }
    const receiptRef = receiptByRowId.get(rowId);
    batch.update(expDoc.ref, {
      projectId: String(row.projectId),
      projectName: (row.projectName || '').trim() || '—',
      description: liqDescription(row),
      amount: Number(row.amount) || 0,
      date: row.date || expDoc.data().date || null,
      category: (row.category || '').trim() || 'Others',
      receiptRef: receiptRef || FieldValue.delete(),
      liquidationFiledBy: revisedFiledBy || FieldValue.delete(),
      liquidationFiledAt: revisedFiledAt || FieldValue.delete(),
    });
  }
  for (const [rowId, ohDoc] of ohByRowId) {
    const row = newById.get(rowId);
    if (!row || row.projectId || !(Number(row.amount) > 0)) { batch.delete(ohDoc.ref); continue; }
    const receiptRef = receiptByRowId.get(rowId);
    batch.update(ohDoc.ref, {
      description: liqDescription(row),
      amount: Number(row.amount) || 0,
      date: row.date || ohDoc.data().date || null,
      category: (row.category || '').trim() || 'Others',
      receiptRef: receiptRef || FieldValue.delete(),
      liquidationFiledBy: revisedFiledBy || FieldValue.delete(),
      liquidationFiledAt: revisedFiledAt || FieldValue.delete(),
    });
  }
  for (const row of newRows) {
    const amt = Number(row.amount);
    if (!(amt > 0)) continue;
    const receiptRef = receiptByRowId.get(row.id);
    if (row.projectId) {
      if (expByRowId.has(row.id)) continue; // already updated above
      // Only a genuinely new-in-revision row, or one that just moved here from
      // overhead (already counted once), may newly sync as a project cost.
      if (oldRowIds.has(row.id) && !ohByRowId.has(row.id)) continue;
      const doc = {
        projectId: String(row.projectId),
        projectName: (row.projectName || '').trim() || '—',
        description: liqDescription(row),
        amount: amt,
        date: row.date || new Date().toISOString().slice(0, 10),
        category: (row.category || '').trim() || 'Others',
        createdAt: new Date().toISOString(),
        createdBy: revision.proposed_by || approver.id,
        sourceType: 'liquidation_sync',
        sourceLiquidationId: liqId,
        sourceLiquidationRowId: row.id,
      };
      if (revisedFiledBy) doc.liquidationFiledBy = revisedFiledBy;
      if (revisedFiledAt) doc.liquidationFiledAt = revisedFiledAt;
      if (liq.ca_id) doc.sourceCaId = String(liq.ca_id);
      if ((row.supplier || '').trim()) doc.supplier = row.supplier.trim();
      if ((row.invoiceNo || '').trim()) doc.invoiceNo = row.invoiceNo.trim();
      if (typeof row.deductible === 'boolean') doc.deductible = row.deductible;
      if (receiptRef) doc.receiptRef = receiptRef;
      batch.set(db.collection('project_expenses').doc(), doc);
    } else {
      if (ohByRowId.has(row.id)) continue; // already updated above
      // Unassigned rows always auto-sync to overhead, old or new — this is what
      // fixes a legacy liquidation that predates the sync feature entirely.
      const doc = {
        description: liqDescription(row),
        amount: amt,
        date: row.date || new Date().toISOString().slice(0, 10),
        category: (row.category || '').trim() || 'Others',
        createdAt: new Date().toISOString(),
        createdBy: revision.proposed_by || approver.id,
        sourceType: 'liquidation_sync',
        sourceLiquidationId: liqId,
        sourceLiquidationRowId: row.id,
      };
      if (revisedFiledBy) doc.liquidationFiledBy = revisedFiledBy;
      if (revisedFiledAt) doc.liquidationFiledAt = revisedFiledAt;
      if (liq.ca_id) doc.sourceCaId = String(liq.ca_id);
      if ((row.supplier || '').trim()) doc.supplier = row.supplier.trim();
      if ((row.invoiceNo || '').trim()) doc.invoiceNo = row.invoiceNo.trim();
      if (typeof row.deductible === 'boolean') doc.deductible = row.deductible;
      if (receiptRef) doc.receiptRef = receiptRef;
      batch.set(db.collection('overhead_expenses').doc(), doc);
    }
  }
  await batch.commit();

  // Reconcile the reimbursements doc to the re-split amount. Skip touching a
  // doc that's already 'paid' — the throw-guard above already proved its
  // amount is unchanged, so re-setting it back to 'pending' would silently
  // reverse a real payment.
  if (newReimbursableAmount > 0) {
    if (!reimbursedWithoutRecord && (!existingReimbursement || existingReimbursement.status !== 'paid')) {
      const reimbursementUpdate = {
        liquidationId: liqId,
        formNo: liq.form_no || null,
        employeeId: liq.user_id,
        employeeName: (revision.employee_name ?? liq.employee_name) || null,
        origin: liq.ca_id ? 'ca_excess' : 'no_ca',
        amount: newReimbursableAmount,
        caId: liq.ca_id || null,
        status: 'pending',
        fundingSource: null,
        paidAt: null,
        paidBy: null,
        syncedInvestmentId: null,
        updatedAt: now,
      };
      if (!existingReimbursement) reimbursementUpdate.createdAt = now;
      await reimbursementRef.set(reimbursementUpdate, { merge: true });
    }
  } else if (existingReimbursement && existingReimbursement.status === 'pending') {
    await reimbursementRef.delete();
  }

  await db.collection('liquidation_revision_audit').add({
    liquidation_id: liqId,
    form_no: liq.form_no || null,
    action: 'applied',
    before: { rows_json: liq.rows_json, total_amount: oldTotal, employee_name: liq.employee_name || null, date_of_submission: liq.date_of_submission || null },
    after: { rows_json: JSON.stringify(newRows), total_amount: newTotal, employee_name: revision.employee_name ?? liq.employee_name ?? null, date_of_submission: revision.date_of_submission ?? liq.date_of_submission ?? null },
    proposed_by: revision.proposed_by || approver.id,
    proposed_by_name: revision.proposed_by_name || null,
    approved_by: approver.id,
    note: revision.note || null,
    created_at: now,
  });

  const finalReimbursementStatus = newReimbursableAmount > 0
    ? (((existingReimbursement && existingReimbursement.status === 'paid') || reimbursedWithoutRecord) ? 'reimbursed' : 'pending')
    : null;
  const update = {
    rows_json: JSON.stringify(newRows),
    total_amount: newTotal,
    ca_covered_amount: newCaCoveredAmount,
    reimbursable_amount: newReimbursableAmount,
    reimbursement_status: finalReimbursementStatus,
    updated_at: now,
    pending_revision: FieldValue.delete(),
  };
  if (revision.employee_name != null) update.employee_name = revision.employee_name;
  if (revision.date_of_submission != null) update.date_of_submission = revision.date_of_submission;
  if (revision.receipts_json != null) update.receipts_json = revision.receipts_json;
  await db.collection('liquidations').doc(liqId).update(update);
}

// Owner or admin proposes an edit to a submitted liquidation; superadmin's own
// proposal applies immediately (no self-approval round-trip).
app.post('/api/liquidations/:id/propose-edit', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  if (user.role === 'viewer') return res.status(403).json({ success: false, error: 'Forbidden' });
  const { id } = req.params;
  try {
    const ref = db.collection('liquidations').doc(id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ success: false, error: 'Liquidation not found' });
    const liq = doc.data();
    const isAdmin = user.role === 'superadmin' || user.role === 'admin';
    if (!isAdmin && liq.user_id !== user.id) return res.status(403).json({ success: false, error: 'Forbidden' });
    if (liq.status !== 'submitted') return res.status(400).json({ success: false, error: 'Only submitted liquidations use the edit-approval flow — edit the draft directly' });
    if (liq.revision_applying_at && Date.now() - liq.revision_applying_at < LIQ_SUBMIT_LOCK_MS) {
      return res.status(409).json({ success: false, error: 'An edit to this liquidation is being applied right now; try again in a moment' });
    }
    if (!isAdmin) {
      const review = await db.collection('liquidation_receipt_reviews').doc(id).get();
      let reviewed = false;
      try { reviewed = review.exists && require('./server/liquidationReceiptReview').reviewStatus(liq, review.data()) === 'reviewed'; } catch (_) {}
      if (reviewed) return res.status(403).json({ success: false, error: 'This liquidation has been reviewed and is locked. Ask RJ/an admin to make changes.' });
    }
    const { rows_json, total_amount, employee_name, date_of_submission, note } = req.body;
    let { receipts_json } = req.body;
    if (receipts_json != null) {
      // Same guard as the draft PUT: an edit only removes receipts the user deleted.
      const guarded = require('./server/liquidationReceiptGuard').keepStoredReceipts(liq.receipts_json, receipts_json, req.body.removed_receipt_ids);
      if (guarded.restored.length) console.warn(`[liquidation] propose-edit ${id} omitted ${guarded.restored.length} stored receipt(s) without deleting them; kept them`);
      receipts_json = guarded.receipts;
    }
    if (parseLiqRows(rows_json).length === 0) return res.status(400).json({ success: false, error: 'Revision needs at least one row' });
    const revisionTotals = liquidationTotalFromRows(rows_json, total_amount, user);
    if (revisionTotals.error) return res.status(400).json({ success: false, error: revisionTotals.error });
    if (liq.pending_revision && liq.pending_revision.proposed_by !== user.id && user.role !== 'superadmin') return res.status(409).json({ success: false, error: 'Another edit is pending approval' });
    const prepared = await require('./server/liquidationItemNumbers').reserveNumberedRows(db, ref, parseLiqRows(rows_json), user);
    const rows = prepared.rows.map(row => ({ ...row, physicalItemNo: prepared.numbering.numbers[row.id] }));
    if (rows.length === 0) return res.status(400).json({ success: false, error: 'Revision needs at least one row' });
    const total = revisionTotals.total;
    // No CA-overspend guard here, matching POST /api/liquidations and
    // applyLiquidationRevision: overspend against a CA is never blocked, the
    // excess just becomes a tracked reimbursement. A prior version of this
    // endpoint rejected any edit — even a date-only fix — on a liquidation that
    // was already legitimately over its CA, since "available" only reconstructs
    // the CA's balance before this liquidation, not what a fresh submission
    // would actually allow.
    const now = Math.floor(Date.now() / 1000);
    const revision = {
      rows_json: JSON.stringify(rows),
      receipts_json: receipts_json != null ? (typeof receipts_json === 'string' ? receipts_json : JSON.stringify(receipts_json)) : null,
      total_amount: total,
      employee_name: employee_name ?? null,
      date_of_submission: date_of_submission ?? null,
      note: (note || '').trim() || null,
      proposed_by: user.id,
      proposed_by_name: user.full_name || user.username || null,
      proposed_at: now,
    };
    if (user.role === 'superadmin') {
      await applyLiquidationRevision(id, liq, revision, user);
      return res.json({ success: true, applied: true, message: 'Edit applied' });
    }
    if (liq.pending_revision && liq.pending_revision.proposed_by !== user.id) {
      return res.status(409).json({ success: false, error: `An edit by ${liq.pending_revision.proposed_by_name || 'another user'} is already pending approval` });
    }
    await ref.update({ pending_revision: revision, updated_at: now });
    res.json({ success: true, applied: false, message: 'Edit submitted for superadmin approval' });
  } catch (err) {
    if (err && err.status === 400) return res.status(400).json({ success: false, error: err.message });
    console.error('Error proposing liquidation edit:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

app.post('/api/liquidations/:id/revision/approve', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  if (user.role !== 'superadmin') return res.status(403).json({ success: false, error: 'Superadmin only' });
  const { id } = req.params;
  try {
    const ref = db.collection('liquidations').doc(id);
    // Claim the pending edit first, so a double click can't apply it (and its
    // CA balance change) twice.
    const liq = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw Object.assign(new Error('Liquidation not found'), { status: 404 });
      const data = snap.data();
      if (!data.pending_revision) throw Object.assign(new Error('No pending edit on this liquidation'), { status: 400 });
      if (data.revision_applying_at && Date.now() - data.revision_applying_at < LIQ_SUBMIT_LOCK_MS) {
        throw Object.assign(new Error('This edit is already being applied'), { status: 409 });
      }
      // The approval is for the edit the approver had on screen: the browser
      // sends that edit's timestamp, and a newer edit has to be reviewed again.
      const seen = Number((req.body || {}).proposed_at);
      if (!Number.isFinite(seen) || seen !== Number(data.pending_revision.proposed_at)) {
        throw Object.assign(new Error('This edit changed after you opened it. Reload the page and review it again.'), { status: 409 });
      }
      tx.update(ref, { revision_applying_at: Date.now() });
      return data;
    });
    try {
      await applyLiquidationRevision(id, liq, liq.pending_revision, user);
    } finally {
      await ref.update({ revision_applying_at: FieldValue.delete() }).catch(() => {});
    }
    res.json({ success: true, message: 'Edit approved and applied' });
  } catch (err) {
    if (err && [400, 404, 409].includes(err.status)) return res.status(err.status).json({ success: false, error: err.message });
    console.error('Error approving liquidation revision:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

app.post('/api/liquidations/:id/revision/reject', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  if (user.role !== 'superadmin') return res.status(403).json({ success: false, error: 'Superadmin only' });
  const { id } = req.params;
  const { reason } = req.body || {};
  try {
    const ref = db.collection('liquidations').doc(id);
    const now = Math.floor(Date.now() / 1000);
    // Take the pending edit off in a transaction, so a reject can't land on
    // top of an approval that is being applied.
    const liq = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw Object.assign(new Error('Liquidation not found'), { status: 404 });
      const data = snap.data();
      if (!data.pending_revision) throw Object.assign(new Error('No pending edit on this liquidation'), { status: 400 });
      if (data.revision_applying_at && Date.now() - data.revision_applying_at < LIQ_SUBMIT_LOCK_MS) {
        throw Object.assign(new Error('This edit is already being applied'), { status: 409 });
      }
      tx.update(ref, { pending_revision: FieldValue.delete(), updated_at: now });
      return data;
    });
    await db.collection('liquidation_revision_audit').add({
      liquidation_id: id,
      form_no: liq.form_no || null,
      action: 'rejected',
      proposed_revision: liq.pending_revision,
      proposed_by: liq.pending_revision.proposed_by || null,
      proposed_by_name: liq.pending_revision.proposed_by_name || null,
      rejected_by: user.id,
      reason: (typeof reason === 'string' ? reason : '').trim().slice(0, 2000) || null,
      created_at: now,
    });
    res.json({ success: true, message: 'Edit rejected' });
  } catch (err) {
    if (err && [400, 404, 409].includes(err.status)) return res.status(err.status).json({ success: false, error: err.message });
    console.error('Error rejecting liquidation revision:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

// ========== FORECASTING (static data) ==========
app.get('/api/forecasting/revenue', (req, res) => {
  res.json([
    { month: 'Jan 2025', historicalRevenue: 8500000, forecastedRevenue: 9200000, billingSchedule: 8800000, collections: 8100000 },
    { month: 'Feb 2025', historicalRevenue: 9200000, forecastedRevenue: 9800000, billingSchedule: 9500000, collections: 8900000 },
    { month: 'Mar 2025', historicalRevenue: 7800000, forecastedRevenue: 8500000, billingSchedule: 8200000, collections: 7600000 },
    { month: 'Apr 2025', historicalRevenue: 0, forecastedRevenue: 10200000, billingSchedule: 9800000, collections: 9400000 },
    { month: 'May 2025', historicalRevenue: 0, forecastedRevenue: 11500000, billingSchedule: 11000000, collections: 10200000 },
    { month: 'Jun 2025', historicalRevenue: 0, forecastedRevenue: 10800000, billingSchedule: 10400000, collections: 9800000 },
    { month: 'Jul 2025', historicalRevenue: 0, forecastedRevenue: 12200000, billingSchedule: 11800000, collections: 11000000 },
    { month: 'Aug 2025', historicalRevenue: 0, forecastedRevenue: 11900000, billingSchedule: 11500000, collections: 10800000 },
    { month: 'Sep 2025', historicalRevenue: 0, forecastedRevenue: 13100000, billingSchedule: 12600000, collections: 11900000 },
    { month: 'Oct 2025', historicalRevenue: 0, forecastedRevenue: 12800000, billingSchedule: 12300000, collections: 11600000 },
    { month: 'Nov 2025', historicalRevenue: 0, forecastedRevenue: 14200000, billingSchedule: 13700000, collections: 12900000 },
    { month: 'Dec 2025', historicalRevenue: 0, forecastedRevenue: 13500000, billingSchedule: 13000000, collections: 12200000 },
  ]);
});
app.get('/api/forecasting/cashflow', (req, res) => {
  res.json([
    { period: 'Q1 2025', actual: 25500000, predicted: 26200000, confidence: 85, upperBound: 28000000, lowerBound: 24400000 },
    { period: 'Q2 2025', predicted: 32100000, confidence: 78, upperBound: 35200000, lowerBound: 29000000 },
    { period: 'Q3 2025', predicted: 38900000, confidence: 72, upperBound: 43100000, lowerBound: 34700000 },
    { period: 'Q4 2025', predicted: 41200000, confidence: 68, upperBound: 46800000, lowerBound: 35600000 },
    { period: 'Q1 2026', predicted: 44500000, confidence: 62, upperBound: 51200000, lowerBound: 37800000 },
    { period: 'Q2 2026', predicted: 47800000, confidence: 58, upperBound: 55600000, lowerBound: 40000000 },
  ]);
});
app.get('/api/forecasting/projects', (req, res) => {
  res.json([
    { projectId: 1, projectName: 'PLDT CLARKTEL PAMPANGA', currentProgress: 65, predictedCompletion: new Date('2025-08-15').toISOString(), riskLevel: 'low', estimatedCost: 597582.68, actualCost: 389128.74, projectedFinalCost: 612000 },
    { projectId: 2, projectName: 'SMART CAMPUS MODERNIZATION', currentProgress: 45, predictedCompletion: new Date('2025-12-20').toISOString(), riskLevel: 'medium', estimatedCost: 5000000, actualCost: 2250000, projectedFinalCost: 5200000 },
    { projectId: 3, projectName: 'Network Infrastructure Upgrade', currentProgress: 25, predictedCompletion: new Date('2026-03-10').toISOString(), riskLevel: 'high', estimatedCost: 3200000, actualCost: 800000, projectedFinalCost: 3800000 },
  ]);
});
app.get('/api/forecasting/metrics', (req, res) => {
  res.json({ totalForecastedRevenue: 142700000, growthRate: 15.2, highRiskProjects: 1, avgConfidence: 70.5, nextQuarterRevenue: 32100000, projectedProfit: 8500000 });
});

// ========== PROJECT ATTACHMENTS ==========
app.get('/api/projects/:id/attachments', async (req, res) => {
  try {
    const snap = await db.collection('project_attachments').where('project_id', '==', req.params.id).get();
    const rows = snap.docs.map(doc => ({ id: doc.id, ...doc.data() })).sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
    res.json(rows);
  } catch (err) {
    console.error('Error fetching attachments:', err);
    res.status(500).json({ error: 'Failed to fetch attachments' });
  }
});

app.post('/api/projects/:id/attachments', async (req, res) => {
  const user = await requireActiveUser(req, res);
  if (!user) return;
  const projectId = req.params.id;
  const { filename, onedrive_item_id, onedrive_web_url, file_size } = req.body || {};
  if (!filename || !onedrive_item_id) return res.status(400).json({ error: 'filename and onedrive_item_id are required' });
  try {
    // The uploader is the signed-in user, not a name the client sends.
    const ref = await db.collection('project_attachments').add({
      project_id: projectId, filename: String(filename).slice(0, 255), onedrive_item_id: String(onedrive_item_id),
      onedrive_web_url: onedrive_web_url || null, file_size: Number(file_size) || null,
      uploaded_by: user.full_name || user.username || null, uploaded_by_id: String(user.id), created_at: new Date().toISOString(),
    });
    res.status(201).json({ id: ref.id, message: 'Attachment saved' });
  } catch (err) {
    console.error('Error creating attachment:', err);
    res.status(500).json({ error: 'Failed to save attachment' });
  }
});

app.delete('/api/projects/:projectId/attachments/:attachmentId', async (req, res) => {
  const user = await requireActiveUser(req, res);
  if (!user) return;
  const { projectId, attachmentId } = req.params;
  try {
    const ref = db.collection('project_attachments').doc(attachmentId);
    const doc = await ref.get();
    if (!doc.exists || doc.data().project_id !== projectId) return res.status(404).json({ error: 'Attachment not found' });
    if (!canManageFiledRecord(user, doc.data().uploaded_by_id)) {
      return res.status(403).json({ error: 'Only the person who attached this, or an admin, can remove it' });
    }
    await ref.delete();
    res.json({ message: 'Attachment deleted' });
  } catch (err) {
    console.error('Error deleting attachment:', err);
    res.status(500).json({ error: 'Failed to delete attachment' });
  }
});

// ========== SUPPLIERS ==========
app.get('/api/suppliers', async (req, res) => {
  try {
    const [suppliersSnap, productsSnap] = await Promise.all([
      db.collection('suppliers').orderBy('name').get(),
      db.collection('supplier_products').get(),
    ]);
    if (suppliersSnap.empty) return res.json([]);
    const bySupplier = {};
    productsSnap.docs.forEach(doc => {
      const p = doc.data();
      if (!bySupplier[p.supplier_id]) bySupplier[p.supplier_id] = [];
      bySupplier[p.supplier_id].push({ id: doc.id, name: p.name || '', partNo: p.part_no || '', description: p.description || '', brand: p.brand || undefined, unit: p.unit || 'pcs', unitPrice: p.unit_price != null ? p.unit_price : undefined, priceDate: p.price_date || undefined });
    });
    const list = suppliersSnap.docs.map(doc => { const s = doc.data(); return { id: doc.id, name: s.name, contactName: s.contact_name || '', email: s.email || '', phone: s.phone || '', address: s.address || '', paymentTerms: s.payment_terms || undefined, products: bySupplier[doc.id] || [], createdAt: s.created_at || new Date().toISOString() }; });
    res.json(list);
  } catch (err) {
    console.error('Error fetching suppliers:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

app.post('/api/suppliers', async (req, res) => {
  const user = await requireActiveUser(req, res);
  if (!user) return;
  const list = req.body;
  if (!Array.isArray(list)) return res.status(400).json({ error: 'Body must be an array of suppliers' });
  // Validate the whole list BEFORE deleting anything: a malformed entry used to
  // throw halfway through, after both collections had already been wiped.
  const validId = (v) => typeof v === 'string' && v.trim() !== '' && !v.includes('/') && v.length <= 200;
  const seenSupplierIds = new Set();
  const seenProductIds = new Set();
  for (const s of list) {
    if (!s || typeof s !== 'object' || !validId(s.id) || seenSupplierIds.has(s.id)) {
      return res.status(400).json({ error: 'Every supplier needs a unique id' });
    }
    seenSupplierIds.add(s.id);
    if (s.products !== undefined && !Array.isArray(s.products)) return res.status(400).json({ error: 'Supplier products must be an array' });
    for (const p of s.products || []) {
      if (!p || typeof p !== 'object' || !validId(p.id) || seenProductIds.has(p.id)) {
        return res.status(400).json({ error: 'Every supplier product needs a unique id' });
      }
      seenProductIds.add(p.id);
    }
  }
  try {
    const [suppSnap, prodSnap] = await Promise.all([db.collection('suppliers').get(), db.collection('supplier_products').get()]);
    // Saving the list replaces it, so a save that drops suppliers or products
    // removes them. Only admins may remove in bulk this way; staff remove one
    // supplier at a time (DELETE /api/suppliers/:id) and can't wipe the list.
    const isAdmin = user.role === 'superadmin' || user.role === 'admin';
    // Removing one supplier also removes its products; that's still "one".
    const removedSupplierIds = new Set(suppSnap.docs.filter((d) => !seenSupplierIds.has(d.id)).map((d) => d.id));
    const removedLooseProducts = prodSnap.docs
      .filter((d) => !seenProductIds.has(d.id) && !removedSupplierIds.has(d.data().supplier_id)).length;
    if (!isAdmin && removedSupplierIds.size + removedLooseProducts > 1) {
      return res.status(403).json({ error: `This save would remove ${removedSupplierIds.size} supplier(s) and ${removedLooseProducts} product(s). Only an admin can remove more than one at a time.` });
    }
    // Emptying the names is a wipe by another route: the same limit applies.
    const hadName = new Set(suppSnap.docs.filter((d) => String((d.data() || {}).name || '').trim() && (d.data() || {}).name !== 'Unknown').map((d) => d.id));
    const blanked = list.filter((s) => hadName.has(s.id) && !String(s.name ?? '').trim()).length;
    if (!isAdmin && blanked + removedSupplierIds.size > 1) {
      return res.status(403).json({ error: `This save would blank the name of ${blanked} supplier(s). Only an admin can change that many at once.` });
    }
    // Write the new list first, then remove what it no longer contains. A
    // failure part-way leaves the old entries in place instead of an empty
    // list (the old order deleted everything first).
    const BATCH_SIZE = 450;
    const str = (v) => (v === undefined || v === null ? '' : String(v)).trim();
    const commitInChunks = async (items, apply) => {
      for (let i = 0; i < items.length; i += BATCH_SIZE) {
        const batch = db.batch();
        items.slice(i, i + BATCH_SIZE).forEach((item) => apply(batch, item));
        await batch.commit();
      }
    };
    await commitInChunks(list, (batch, s) => {
      batch.set(db.collection('suppliers').doc(s.id), { name: str(s.name) || 'Unknown', contact_name: str(s.contactName) || null, email: str(s.email) || null, phone: str(s.phone) || null, address: str(s.address) || null, payment_terms: str(s.paymentTerms) || null, created_at: str(s.createdAt) || new Date().toISOString() });
    });
    const products = list.flatMap(s => (s.products || []).map(p => ({ id: p.id, supplier_id: s.id, name: str(p.name) || null, part_no: str(p.partNo) || null, description: str(p.description) || null, brand: str(p.brand) || null, unit: str(p.unit) || 'pcs', unit_price: p.unitPrice != null && Number.isFinite(Number(p.unitPrice)) ? Number(p.unitPrice) : null, price_date: str(p.priceDate) || null })));
    await commitInChunks(products, (batch, p) => batch.set(db.collection('supplier_products').doc(p.id), p));
    await commitInChunks(prodSnap.docs.filter((d) => !seenProductIds.has(d.id)), (batch, d) => batch.delete(d.ref));
    await commitInChunks(suppSnap.docs.filter((d) => !seenSupplierIds.has(d.id)), (batch, d) => batch.delete(d.ref));
    res.json({ saved: true, count: list.length });
  } catch (err) {
    console.error('Error saving suppliers:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

app.delete('/api/suppliers/:id', async (req, res) => {
  const { id } = req.params;
  if (!id) return res.status(400).json({ error: 'Supplier id required' });
  try {
    const productsSnap = await db.collection('supplier_products').where('supplier_id', '==', id).get();
    if (!productsSnap.empty) {
      const batch = db.batch();
      productsSnap.docs.forEach(doc => batch.delete(doc.ref));
      await batch.commit();
    }
    await db.collection('suppliers').doc(id).delete();
    res.json({ deleted: true });
  } catch (err) {
    console.error('Error deleting supplier:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

app.delete('/api/supplier-products/:id', async (req, res) => {
  const { id } = req.params;
  if (!id) return res.status(400).json({ error: 'Product id required' });
  try {
    await db.collection('supplier_products').doc(id).delete();
    res.json({ deleted: true });
  } catch (err) {
    console.error('Error deleting supplier product:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// ========== INVESTMENT TRACKER ==========
app.get('/api/investments', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  if (user.role !== 'superadmin' && user.role !== 'admin') return res.status(403).json({ success: false, error: 'Admin only' });
  try {
    const snap = await db.collection('investments').orderBy('date', 'asc').get();
    const rows = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    res.json({ success: true, investments: rows });
  } catch (err) {
    console.error('Error fetching investments:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

app.post('/api/investments', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  if (user.role !== 'superadmin' && user.role !== 'admin') return res.status(403).json({ success: false, error: 'Admin only' });
  const { date, investor, amount, category, description } = req.body || {};
  if (!date || !investor || !amount || !category) return res.status(400).json({ success: false, error: 'date, investor, amount, and category are required' });
  try {
    const now = new Date().toISOString();
    const ref = await db.collection('investments').add({ date, investor, amount: parseFloat(amount), category, description: description || '', created_at: now, updated_at: now });
    res.status(201).json({ success: true, id: ref.id });
  } catch (err) {
    console.error('Error creating investment:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

app.put('/api/investments/:id', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  if (user.role !== 'superadmin' && user.role !== 'admin') return res.status(403).json({ success: false, error: 'Admin only' });
  const { date, investor, amount, category, description } = req.body || {};
  if (!date || !investor || !amount || !category) return res.status(400).json({ success: false, error: 'date, investor, amount, and category are required' });
  try {
    const ref = db.collection('investments').doc(req.params.id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ success: false, error: 'Investment not found' });
    await ref.update({ date, investor, amount: parseFloat(amount), category, description: description || '', updated_at: new Date().toISOString() });
    res.json({ success: true });
  } catch (err) {
    console.error('Error updating investment:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

app.delete('/api/investments/:id', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  if (user.role !== 'superadmin' && user.role !== 'admin') return res.status(403).json({ success: false, error: 'Admin only' });
  try {
    const ref = db.collection('investments').doc(req.params.id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ success: false, error: 'Investment not found' });
    await ref.delete();
    res.json({ success: true });
  } catch (err) {
    console.error('Error deleting investment:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

app.get('/api/investments/target', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  if (user.role !== 'superadmin' && user.role !== 'admin') return res.status(403).json({ success: false, error: 'Admin only' });
  try {
    const doc = await db.collection('investment_config').doc('target').get();
    res.json({ success: true, target: doc.exists ? doc.data().target : 650000 });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

app.put('/api/investments/target', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  if (user.role !== 'superadmin') return res.status(403).json({ success: false, error: 'Superadmin only' });
  const { target } = req.body;
  if (!target || isNaN(parseFloat(target))) return res.status(400).json({ success: false, error: 'Valid target amount required' });
  try {
    await db.collection('investment_config').doc('target').set({ target: parseFloat(target) });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

// ========== PAYROLL ROUTES ==========
// Restricted to TJC and RJR usernames only.

const PAYROLL_ROLES = ['superadmin', 'admin'];

async function requirePayrollAccess(req, res) {
  const user = await getCurrentUser(req);
  if (!user) { res.status(401).json({ error: 'Unauthorized' }); return null; }
  if (!PAYROLL_ROLES.includes(user.role)) { res.status(403).json({ error: 'Payroll access restricted' }); return null; }
  return user;
}

// Editing/deleting an already-created run rewrites figures that have already flowed into the
// company P&L (overhead sync) — restricted to superadmin on top of the normal payroll whitelist.
async function requireSuperadminPayrollAccess(req, res) {
  const user = await requirePayrollAccess(req, res);
  if (!user) return null;
  if (user.role !== 'superadmin') { res.status(403).json({ error: 'Superadmin only' }); return null; }
  return user;
}

// Read-only: lets the tax_filer role (plus whoever already has full payroll access) see the
// OFFICE-employee breakdown behind a run's synced overhead totals, without granting any of the
// broader payroll admin routes gated by requirePayrollAccess above.
async function requireTaxLedgerPayrollAccess(req, res) {
  const user = await getCurrentUser(req);
  if (!user) { res.status(401).json({ error: 'Unauthorized' }); return null; }
  if (user.role !== 'tax_filer' && !PAYROLL_ROLES.includes(user.role)) { res.status(403).json({ error: 'Forbidden' }); return null; }
  return user;
}

// Posts/updates/removes the OFFICE-staff payroll cost rows in overhead_expenses for a run,
// keyed on deterministic ids so recompute always overwrites (never duplicates) them — same
// idempotent idiom used on approve. Also mirrors the funding source onto (or off of) an
// Investment Tracker entry. Best-effort by design; caller decides whether a failure here
// should block its own response.
async function syncPayrollOverheadExpenses(runId, runData, user) {
  const ref = db.collection('payroll_runs').doc(runId);
  const payslipsSnap = await ref.collection('payslips').get();
  let totalOfficeGross = 0;
  let totalOfficeERGovt = 0;
  payslipsSnap.forEach((pSnap) => {
    const p = pSnap.data();
    if (p.employeeSnapshot && p.employeeSnapshot.employeeType === 'OFFICE') {
      totalOfficeGross += Number(p.grossPay || 0);
      totalOfficeERGovt += Number(p.erSSS || 0) + Number(p.erPhilhealth || 0) + Number(p.erPagibig || 0);
    }
  });

  const expenseDate = runData.payDate || runData.periodEnd || new Date().toISOString().slice(0, 10);
  const fundingSource = normalizeFundingSource(runData.fundingSource);
  const baseDoc = {
    date: expenseDate,
    sourceType: 'payroll_sync',
    sourceRunId: runId,
    createdAt: new Date().toISOString(),
    createdBy: user.id || user.username,
    ...(fundingSource ? { fundingSource } : {}),
  };

  const batch = db.batch();
  const salariesRef = db.collection('overhead_expenses').doc(`payroll_sync_${runId}_salaries`);
  const govtRef = db.collection('overhead_expenses').doc(`payroll_sync_${runId}_govt`);
  let salariesDoc = null;
  let govtDoc = null;
  if (totalOfficeGross > 0) {
    salariesDoc = {
      ...baseDoc,
      description: `Payroll ${runData.periodStart} to ${runData.periodEnd} — Office salaries`,
      amount: totalOfficeGross,
      category: 'Salaries & Wages',
    };
    batch.set(salariesRef, salariesDoc);
  } else {
    batch.delete(salariesRef);
  }
  if (totalOfficeERGovt > 0) {
    govtDoc = {
      ...baseDoc,
      description: `Payroll ${runData.periodStart} to ${runData.periodEnd} — Employer gov't contributions`,
      amount: totalOfficeERGovt,
      category: 'Government Contributions',
    };
    batch.set(govtRef, govtDoc);
  } else {
    batch.delete(govtRef);
  }
  await batch.commit();

  await Promise.all([
    syncExpenseFundingInvestment(salariesRef.id, 'overhead_expenses', salariesDoc || {}),
    syncExpenseFundingInvestment(govtRef.id, 'overhead_expenses', govtDoc || {}),
  ]);
}

// Removes any overhead_expenses rows (and their linked Investment Tracker entries) previously
// posted for a run — used when deleting a run outright, or editing an APPROVED/PAID run back
// down to DRAFT, so a payroll run that's no longer "live" doesn't leave phantom OPEX behind.
async function reversePayrollOverheadExpenses(runId) {
  const salariesRef = db.collection('overhead_expenses').doc(`payroll_sync_${runId}_salaries`);
  const govtRef = db.collection('overhead_expenses').doc(`payroll_sync_${runId}_govt`);
  const batch = db.batch();
  batch.delete(salariesRef);
  batch.delete(govtRef);
  await batch.commit();
  await Promise.all([
    syncExpenseFundingInvestment(salariesRef.id, 'overhead_expenses', {}),
    syncExpenseFundingInvestment(govtRef.id, 'overhead_expenses', {}),
  ]);
}

function isSuperadmin(user) {
  return user && user.role === 'superadmin';
}

function stripRates(obj) {
  if (!obj) return obj;
  const { dailyRate, monthlyRate, mealAllowance, ...rest } = obj;
  // A payslip carries a copy of the employee record: hide the rates there too.
  if (rest.employeeSnapshot && typeof rest.employeeSnapshot === 'object') {
    const { dailyRate: d, monthlyRate: m, mealAllowance: a, ...snapshot } = rest.employeeSnapshot;
    rest.employeeSnapshot = snapshot;
  }
  return rest;
}

// Payslips are keyed by the payroll-employee record, which links to a login
// through `userId`. Older runs used the login id directly, so check both.
async function payslipIdsForUser(userId) {
  const id = String(userId || '');
  if (!id) return [];
  const ids = new Set([id]);
  const linked = await db.collection('payroll_employees').where('userId', '==', id).get();
  linked.docs.forEach((d) => ids.add(d.id));
  return [...ids];
}

// A payroll write from the client: no id, no dotted paths, and rates only from
// a superadmin (the only role that can see them).
function cleanPayrollBody(user, body) {
  const data = stripDottedKeys({ ...(body || {}) });
  delete data.id;
  if (!isSuperadmin(user)) { delete data.dailyRate; delete data.monthlyRate; delete data.mealAllowance; }
  return data;
}

// Payslips and DTR in a run that is already approved or paid have flowed into
// the books; only a superadmin may change them (as with PUT /runs/:id).
async function payrollRunLockedFor(user, runId) {
  if (isSuperadmin(user)) return false;
  const run = await db.collection('payroll_runs').doc(runId).get();
  return !run.exists || (run.data().status || 'DRAFT') !== 'DRAFT';
}

// ── Employees ──────────────────────────────────────────────────────────────
app.get('/api/payroll/employees', async (req, res) => {
  const user = await requirePayrollAccess(req, res); if (!user) return;
  try {
    const snap = await db.collection('payroll_employees').orderBy('name').get();
    const employees = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    res.json(isSuperadmin(user) ? employees : employees.map(e => stripRates(e)));
  } catch (err) { res.status(500).json({ error: 'Failed to fetch employees' }); }
});

app.post('/api/payroll/employees', async (req, res) => {
  const user = await requirePayrollAccess(req, res); if (!user) return;
  try {
    const data = { ...cleanPayrollBody(user, req.body), createdAt: new Date().toISOString() };
    const ref = await db.collection('payroll_employees').add(data);
    res.status(201).json({ id: ref.id, ...data });
  } catch (err) { res.status(500).json({ error: 'Failed to create employee' }); }
});

app.put('/api/payroll/employees/:id', async (req, res) => {
  const user = await requirePayrollAccess(req, res); if (!user) return;
  try {
    const ref = db.collection('payroll_employees').doc(req.params.id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Employee not found' });
    const data = cleanPayrollBody(user, req.body);
    delete data.createdAt;
    await ref.update({ ...data, updatedAt: new Date().toISOString() });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Failed to update employee' }); }
});

// ── Payroll Runs ───────────────────────────────────────────────────────────
app.get('/api/payroll/runs', async (req, res) => {
  const user = await requirePayrollAccess(req, res); if (!user) return;
  try {
    const snap = await db.collection('payroll_runs').orderBy('createdAt', 'desc').get();
    res.json(snap.docs.map(d => ({ id: d.id, ...d.data() })));
  } catch (err) { res.status(500).json({ error: 'Failed to fetch payroll runs' }); }
});

app.post('/api/payroll/runs', async (req, res) => {
  const user = await requirePayrollAccess(req, res); if (!user) return;
  try {
    const data = { ...stripDottedKeys({ ...(req.body || {}) }), status: 'DRAFT', createdBy: user.username, createdAt: new Date().toISOString() };
    // A new run is a draft: approval and payment are recorded by their own routes.
    ['id', 'approvedBy', 'approvedAt', 'paidAt'].forEach((k) => { delete data[k]; });
    const normalizedFunding = normalizeFundingSource(data.fundingSource);
    if (normalizedFunding) data.fundingSource = normalizedFunding; else delete data.fundingSource;
    const ref = await db.collection('payroll_runs').add(data);
    res.status(201).json({ id: ref.id, ...data });
  } catch (err) { res.status(500).json({ error: 'Failed to create payroll run' }); }
});

app.post('/api/payroll/runs/:id/approve', async (req, res) => {
  const user = await requirePayrollAccess(req, res); if (!user) return;
  try {
    const runId = req.params.id;
    const ref = db.collection('payroll_runs').doc(runId);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Run not found' });

    const runData = doc.data();
    // Don't downgrade an already-PAID run back to APPROVED on a re-approve call.
    const nextStatus = runData.status === 'PAID' ? 'PAID' : 'APPROVED';
    await ref.update({ status: nextStatus, approvedBy: user.username, approvedAt: new Date().toISOString() });

    // Overhead sync is best-effort and must never fail the approval itself.
    let overheadSynced = false;
    try {
      await syncPayrollOverheadExpenses(runId, runData, user);
      overheadSynced = true;
    } catch (syncErr) {
      console.error('Payroll overhead sync failed for run', runId, syncErr);
    }

    res.json({ success: true, overheadSynced });
  } catch (err) { res.status(500).json({ error: 'Failed to approve run' }); }
});

// Superadmin-only: rewrite an existing run's period/funding/payslips and, if its target status
// changes, reconcile the overhead_expenses sync accordingly (post it if now APPROVED/PAID, pull
// it back out if downgraded to DRAFT). Existing payslip docs not present in the new set are
// deleted so removing an employee from the run actually removes their entry, not just leaves it
// stale.
app.put('/api/payroll/runs/:id', async (req, res) => {
  const user = await requireSuperadminPayrollAccess(req, res); if (!user) return;
  try {
    const runId = req.params.id;
    const ref = db.collection('payroll_runs').doc(runId);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Run not found' });
    const existing = doc.data();

    const { payslips, status, id, createdAt, createdBy, ...runFields } = req.body;
    if (!Array.isArray(payslips)) return res.status(400).json({ error: 'payslips must be an array' });
    const nextStatus = ['DRAFT', 'APPROVED', 'PAID'].includes(status) ? status : existing.status;

    const normalizedFunding = normalizeFundingSource(runFields.fundingSource);
    const updates = { ...runFields, status: nextStatus, updatedBy: user.username, updatedAt: new Date().toISOString() };
    // Unlike the create endpoint's `.add()`, this is an `.update()` on an existing doc — simply
    // omitting the key would leave a stale fundingSource in place, so an explicit FieldValue.delete()
    // is required to actually clear it when funding is switched back to corporate_bank.
    updates.fundingSource = normalizedFunding || FieldValue.delete();
    if (nextStatus === 'APPROVED' && existing.status !== 'APPROVED') { updates.approvedBy = user.username; updates.approvedAt = new Date().toISOString(); }
    if (nextStatus === 'PAID' && existing.status !== 'PAID') { updates.paidAt = new Date().toISOString(); }
    await ref.update(updates);

    // Replace the payslip set: drop rows for employees no longer included, overwrite the rest.
    const payslipsCol = ref.collection('payslips');
    const existingSlipsSnap = await payslipsCol.get();
    const nextIds = new Set(payslips.map((p) => p.employeeId));
    const batch = db.batch();
    existingSlipsSnap.forEach((d) => { if (!nextIds.has(d.id)) batch.delete(d.ref); });
    payslips.forEach((slip) => {
      const slipRef = slip.employeeId ? payslipsCol.doc(slip.employeeId) : payslipsCol.doc();
      batch.set(slipRef, slip);
    });
    await batch.commit();

    let overheadSynced = false;
    try {
      if (nextStatus === 'APPROVED' || nextStatus === 'PAID') {
        // Re-fetch rather than reuse the local `updates` object — it may still hold an unresolved
        // FieldValue.delete() sentinel for fundingSource, which the sync helper can't interpret.
        const freshData = (await ref.get()).data();
        await syncPayrollOverheadExpenses(runId, freshData, user);
        overheadSynced = true;
      } else {
        await reversePayrollOverheadExpenses(runId);
      }
    } catch (syncErr) {
      console.error('Payroll overhead sync failed while editing run', runId, syncErr);
    }

    res.json({ success: true, overheadSynced });
  } catch (err) { res.status(500).json({ error: 'Failed to update payroll run' }); }
});

// Superadmin-only: delete a run outright, cascading to its payslips/DTR subcollections and
// reversing any overhead_expenses rows (and linked Investment Tracker entries) it had posted —
// so a deleted run doesn't leave phantom OPEX behind in the company P&L.
app.delete('/api/payroll/runs/:id', async (req, res) => {
  const user = await requireSuperadminPayrollAccess(req, res); if (!user) return;
  try {
    const runId = req.params.id;
    const ref = db.collection('payroll_runs').doc(runId);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Run not found' });

    try {
      await reversePayrollOverheadExpenses(runId);
    } catch (syncErr) {
      console.error('Overhead reversal failed for deleted run', runId, syncErr);
    }

    const [payslipsSnap, dtrSnap] = await Promise.all([
      ref.collection('payslips').get(),
      ref.collection('dtrEntries').get(),
    ]);
    const batch = db.batch();
    payslipsSnap.forEach((d) => batch.delete(d.ref));
    dtrSnap.forEach((d) => batch.delete(d.ref));
    batch.delete(ref);
    await batch.commit();

    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Failed to delete payroll run' }); }
});

app.post('/api/payroll/runs/:id/pay', async (req, res) => {
  const user = await requirePayrollAccess(req, res); if (!user) return;
  try {
    const ref = db.collection('payroll_runs').doc(req.params.id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Run not found' });
    // Only an approved run is paid (a draft has not been checked, and a paid
    // run keeps its first payment date).
    if (doc.data().status === 'PAID') return res.json({ success: true });
    if (doc.data().status !== 'APPROVED') return res.status(409).json({ error: 'Approve the run before marking it paid' });
    await ref.update({ status: 'PAID', paidAt: new Date().toISOString(), paidBy: user.username });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Failed to mark run as paid' }); }
});

// ── DTR Entries ────────────────────────────────────────────────────────────
app.get('/api/payroll/runs/:runId/dtr', async (req, res) => {
  const user = await requirePayrollAccess(req, res); if (!user) return;
  try {
    const snap = await db.collection('payroll_runs').doc(req.params.runId).collection('dtrEntries').get();
    res.json(snap.docs.map(d => ({ id: d.id, ...d.data() })));
  } catch (err) { res.status(500).json({ error: 'Failed to fetch DTR entries' }); }
});

app.post('/api/payroll/runs/:runId/dtr', async (req, res) => {
  const user = await requirePayrollAccess(req, res); if (!user) return;
  const { entries } = req.body;
  if (!Array.isArray(entries)) return res.status(400).json({ error: 'entries must be an array' });
  if (await payrollRunLockedFor(user, req.params.runId)) return res.status(409).json({ error: 'This run is approved or paid; only a superadmin can change it' });
  try {
    const col = db.collection('payroll_runs').doc(req.params.runId).collection('dtrEntries');
    const batch = db.batch();
    entries.forEach(entry => {
      const ref = entry.id ? col.doc(entry.id) : col.doc();
      batch.set(ref, entry, { merge: true });
    });
    await batch.commit();
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Failed to save DTR entries' }); }
});

// ── Payslips ───────────────────────────────────────────────────────────────
app.get('/api/payroll/runs/:runId/payslips', async (req, res) => {
  const user = await requirePayrollAccess(req, res); if (!user) return;
  try {
    const snap = await db.collection('payroll_runs').doc(req.params.runId).collection('payslips').get();
    const slips = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    res.json(isSuperadmin(user) ? slips : slips.map(stripRates));
  } catch (err) { res.status(500).json({ error: 'Failed to fetch payslips' }); }
});

app.post('/api/payroll/runs/:runId/payslips', async (req, res) => {
  const user = await requirePayrollAccess(req, res); if (!user) return;
  const { payslips } = req.body;
  if (!Array.isArray(payslips)) return res.status(400).json({ error: 'payslips must be an array' });
  if (await payrollRunLockedFor(user, req.params.runId)) return res.status(409).json({ error: 'This run is approved or paid; only a superadmin can change it' });
  try {
    const col = db.collection('payroll_runs').doc(req.params.runId).collection('payslips');
    const batch = db.batch();
    payslips.forEach(slip => {
      const ref = slip.employeeId ? col.doc(String(slip.employeeId)) : col.doc();
      batch.set(ref, stripDottedKeys({ ...(slip || {}) }), { merge: true });
    });
    await batch.commit();
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Failed to save payslips' }); }
});

// OFFICE-only, rate-stripped payslip breakdown for a run — the per-employee detail behind the
// two lump-sum "Overhead (Payroll)" rows the Tax Filer Ledger already shows. FIELD payslips are
// excluded (their cost isn't synced into overhead_expenses, so they're irrelevant to those rows).
app.get('/api/payroll/runs/:runId/office-breakdown', async (req, res) => {
  const user = await requireTaxLedgerPayrollAccess(req, res); if (!user) return;
  try {
    const snap = await db.collection('payroll_runs').doc(req.params.runId).collection('payslips').get();
    const office = snap.docs
      .map(d => ({ id: d.id, ...d.data() }))
      .filter(p => p.employeeSnapshot && p.employeeSnapshot.employeeType === 'OFFICE');
    res.json(isSuperadmin(user) ? office : office.map(p => ({ ...p, employeeSnapshot: stripRates(p.employeeSnapshot) })));
  } catch (err) { res.status(500).json({ error: 'Failed to fetch payroll breakdown' }); }
});

// ── Employee Payslip (self-service) ────────────────────────────────────────
app.get('/api/payroll/my-payslips', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user || !isActiveUser(user)) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const runsSnap = await db.collection('payroll_runs').orderBy('payDate', 'desc').get();
    const payslips = [];
    const slipIds = await payslipIdsForUser(user.id);
    for (const runDoc of runsSnap.docs) {
      for (const slipId of slipIds) {
        const slipDoc = await runDoc.ref.collection('payslips').doc(slipId).get();
        if (!slipDoc.exists) continue;
        payslips.push({
          ...stripRates(slipDoc.data()),
          id: slipDoc.id,
          payrollRunId: runDoc.id,
          payDate: runDoc.data().payDate,
          periodStart: runDoc.data().periodStart,
          periodEnd: runDoc.data().periodEnd,
          runStatus: runDoc.data().status,
        });
        break;
      }
    }
    res.json(payslips);
  } catch (err) {
    console.error('GET /api/payroll/my-payslips error:', err);
    res.status(500).json({ error: 'Failed to fetch payslips' });
  }
});

// ── Contribution Settings ──────────────────────────────────────────────────
app.get('/api/payroll/settings', async (req, res) => {
  const user = await requirePayrollAccess(req, res); if (!user) return;
  try {
    const doc = await db.collection('payroll_settings').doc('contribution_rates').get();
    res.json(doc.exists ? doc.data() : {});
  } catch (err) { res.status(500).json({ error: 'Failed to fetch settings' }); }
});

app.put('/api/payroll/settings', async (req, res) => {
  const user = await requirePayrollAccess(req, res); if (!user) return;
  try {
    await db.collection('payroll_settings').doc('contribution_rates').set({
      ...req.body,
      updatedBy: user.username,
      updatedAt: new Date().toISOString(),
    }, { merge: true });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Failed to save settings' }); }
});

// ── Holidays ───────────────────────────────────────────────────────────────
app.get('/api/payroll/holidays', async (req, res) => {
  const user = await requirePayrollAccess(req, res); if (!user) return;
  const { year } = req.query;
  try {
    let q = db.collection('payroll_holidays');
    if (year) q = q.where('year', '==', parseInt(year));
    const snap = await q.orderBy('date').get();
    res.json(snap.docs.map(d => ({ id: d.id, ...d.data() })));
  } catch (err) { res.status(500).json({ error: 'Failed to fetch holidays' }); }
});

app.post('/api/payroll/holidays', async (req, res) => {
  const user = await requirePayrollAccess(req, res); if (!user) return;
  const { date, name, type } = req.body;
  if (!date || !name || !type) return res.status(400).json({ error: 'date, name, type required' });
  try {
    const year = parseInt(date.split('-')[0]);
    const ref = await db.collection('payroll_holidays').add({ date, name, type, year, createdBy: user.username });
    res.status(201).json({ id: ref.id, date, name, type, year });
  } catch (err) { res.status(500).json({ error: 'Failed to add holiday' }); }
});

app.put('/api/payroll/holidays/:id', async (req, res) => {
  const user = await requirePayrollAccess(req, res); if (!user) return;
  try {
    const ref = db.collection('payroll_holidays').doc(req.params.id);
    if (!(await ref.get()).exists) return res.status(404).json({ error: 'Holiday not found' });
    const patch = { updatedBy: user.username };
    for (const key of ['date', 'name', 'type']) {
      if (req.body && typeof req.body[key] === 'string' && req.body[key]) patch[key] = req.body[key].slice(0, 200);
    }
    if (patch.date) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(patch.date)) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
      patch.year = parseInt(patch.date.slice(0, 4), 10);
    }
    await ref.update(patch);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Failed to update holiday' }); }
});

app.delete('/api/payroll/holidays/:id', async (req, res) => {
  const user = await requirePayrollAccess(req, res); if (!user) return;
  try {
    await db.collection('payroll_holidays').doc(req.params.id).delete();
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Failed to delete holiday' }); }
});

app.post('/api/payroll/holidays/bulk', async (req, res) => {
  const user = await requirePayrollAccess(req, res); if (!user) return;
  const { holidays, year } = req.body;
  if (!Array.isArray(holidays)) return res.status(400).json({ error: 'holidays must be an array' });
  try {
    // Delete existing for the year first to avoid duplicates
    const existing = await db.collection('payroll_holidays').where('year', '==', year).get();
    const batch = db.batch();
    existing.docs.forEach(d => batch.delete(d.ref));
    holidays.forEach(h => {
      const ref = db.collection('payroll_holidays').doc();
      const row = h && typeof h === 'object' ? h : {};
      batch.set(ref, { date: String(row.date || '').slice(0, 10), name: String(row.name || '').slice(0, 200), type: String(row.type || '').slice(0, 40), year, createdBy: user.username });
    });
    await batch.commit();
    res.json({ success: true, count: holidays.length });
  } catch (err) { res.status(500).json({ error: 'Failed to bulk save holidays' }); }
});

// ── 13th-month pay payouts (what was actually paid per employee per year) ──
app.use(require('./server/thirteenthMonthPayouts').createThirteenthMonthPayoutsRouter({ db, requirePayrollAccess }));

// ========== CALCSHEET ==========
// Collections: calcsheet_projects, calcsheet_quotations, calcsheet_clients, calcsheet_presets

function parseProjectDateToUnix(date) {
  if (!date) return null;
  const parsed = new Date(`${String(date).slice(0, 10)}T12:00:00`);
  const time = parsed.getTime();
  return Number.isFinite(time) ? Math.floor(time / 1000) : null;
}

function phYearMonth(dateLike) {
  const base = dateLike ? new Date(dateLike) : new Date();
  const time = Number.isFinite(base.getTime()) ? base.getTime() : Date.now();
  // Project numbers follow Philippine business dates. Add UTC+8 then read UTC
  // fields to avoid host-machine timezone drift.
  const ph = new Date(time + 8 * 60 * 60 * 1000);
  const yy = String(ph.getUTCFullYear()).slice(-2);
  const mm = String(ph.getUTCMonth() + 1).padStart(2, '0');
  return `${yy}${mm}`;
}

async function nextIoctProjectNo(dateLike) {
  const yymm = phYearMonth(dateLike);
  const prefix = `IOCT${yymm}`;
  const snap = await db.collection('projects').select('project_no').get();
  let max = 0;
  for (const doc of snap.docs) {
    const raw = String(doc.data().project_no || '').trim().toUpperCase();
    const m = raw.match(new RegExp(`^${prefix}(\\d{3})(?:[A-Z])?$`));
    if (!m) continue;
    const n = parseInt(m[1], 10);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return `${prefix}${String(max + 1).padStart(3, '0')}`;
}

function numericRevision(q) {
  const n = parseInt(q.revision || '0', 10);
  return Number.isFinite(n) ? n : 0;
}

const { pickContractSource, buildAwardSnapshot, budgetFollowsAward, isAwardLocked, AWARD_LOCK_FIELDS } = require('./server/calcsheetAward');
// Engine hooks for the award helpers (function declarations below are hoisted).
const AWARD_CALC = {
  salesAmount: (q) => quotationSalesAmount(q),
  grandTotal: (q) => quotationGrandTotal(q),
  costBasis: (q) => quotationCostBasis(q),
  newest: (a, b) => newestQuotation(a, b),
};

function newestQuotation(a, b) {
  const rev = numericRevision(b) - numericRevision(a);
  if (rev !== 0) return rev;
  return String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || ''));
}

// Grand total of a calcsheet quotation — seeds contract_amount on the synced
// Project List record. Faithful plain-JS port of the client calc engine
// (src/utils/calcsheet/calc.ts: computeTotals + computeTotalsLegacy). It lives
// inline because the functions deploy copies only server.js. The parity test
// src/utils/calcsheet/serverGrandTotal.parity.test.ts extracts this function
// from server.js and compares it against the engine — keep the two in sync,
// and keep string literals here brace-free so the test's extraction works.
function quotationGrandTotal(q) {
  if (!q) return 0;
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const generalReqts = Array.isArray(q.generalReqts) ? q.generalReqts : [];
  const components = Array.isArray(q.components) ? q.components : [];
  const manpower = Array.isArray(q.manpower) ? q.manpower : [];
  const services = Array.isArray(q.services) ? q.services : [];
  const lineGeneralTotal = (l) => num(l.unitPrice) * num(l.qty);
  const servicesLineSum = () => services.reduce((s, l) => s + num(l.amount), 0);
  const finish = (subtotal) => {
    const afterDiscount = subtotal * (1 - num(q.discountPct) / 100);
    // Delivery fee + minimum-order surcharge (opt-in). Mirror calc.ts: tested on
    // the goods+services subtotal, VAT-able (added before VAT), pass-through.
    const deliveryEnabled = q.deliveryTermsEnabled === true;
    const minOrderThreshold = Number.isFinite(Number(q.minOrderThreshold)) ? Number(q.minOrderThreshold) : 50000;
    const deliveryFee = deliveryEnabled ? num(q.deliveryFee) : 0;
    const smallOrderFee = Number.isFinite(Number(q.smallOrderFee)) ? Number(q.smallOrderFee) : 5000;
    const surcharge = deliveryEnabled && subtotal < minOrderThreshold ? smallOrderFee : 0;
    const deliveryTotal = deliveryFee + surcharge;
    return (afterDiscount + deliveryTotal) * (1 + (q.nonVat === true ? 0 : num(q.vatPct)) / 100);
  };

  if (q.formulaVersion === 'legacy') {
    if (q.legacyTotalsSnapshot && Number.isFinite(Number(q.legacyTotalsSnapshot.grandTotal))) {
      return Number(q.legacyTotalsSnapshot.grandTotal);
    }
    const cont = num(q.globalContingencyPct) / 100;
    const generalReqtsCost = generalReqts.reduce((s, l) => s + lineGeneralTotal(l), 0);
    const generalReqtsWithContingency = q.generalReqContingencyMode === 'baked'
      ? generalReqtsCost
      : generalReqtsCost * (1 + cont);
    const generalReqtsSubtotal = generalReqtsWithContingency * (1 + num(q.generalReqMarkupPct) / 100);
    const componentsSubtotal = components.reduce((s, l) => {
      const base = num(l.unitCost) * (num(l.forex) || 1);
      const adjusted = base * (1 + num(l.contingencyPct) / 100 - num(l.discountPct) / 100);
      return s + adjusted * (1 + num(q.productMarkupPct) / 100) * num(l.qty);
    }, 0);
    let servicesSub;
    if (q.servicesFromManpower) {
      const laborWithContingency = manpower.reduce((s, m) => {
        const unit = (num(m.dailyRate) + num(m.allowance)) * (1 + cont);
        return s + num(m.headcount) * num(m.mandays) * unit;
      }, 0);
      servicesSub = laborWithContingency * (1 + num(q.laborMarkupPct) / 100);
    } else {
      servicesSub = servicesLineSum();
    }
    return finish(generalReqtsSubtotal + componentsSubtotal + servicesSub);
  }

  // EWT buffer (IOCT only) rides on every section's sell price, exactly as in
  // calc.ts. Optional and header component lines never count toward the contract.
  const ewtPct = num(q.ewtPct);
  const ewtMul = 1 + ewtPct / 100;
  // Imported component lines carry duty, then import tax on cost plus duty,
  // as part of their cost (calc.ts importRatesOf: defaults 5 and 12 percent).
  const importMul = (1 + num(q.importDutyPct != null ? q.importDutyPct : 5) / 100)
    * (1 + num(q.importTaxPct != null ? q.importTaxPct : 12) / 100);
  const generalReqtsQty = q.exportGeneralReqtsAsLot ? Math.max(1, num(q.generalReqtsExportQty) || 1) : 1;
  const hasPerLineGenMarkup = generalReqts.some((l) => l.markupPct != null);
  const generalReqtsSubtotal = (hasPerLineGenMarkup
    ? generalReqts.reduce((s, l) => {
        const markup = l.markupPct != null ? num(l.markupPct) : num(q.generalReqMarkupPct);
        return s + lineGeneralTotal(l) * (1 + markup / 100);
      }, 0) * generalReqtsQty
    : generalReqts.reduce((s, l) => s + lineGeneralTotal(l), 0) * generalReqtsQty * (1 + num(q.generalReqMarkupPct) / 100)) * ewtMul;
  const contractComponents = components.filter((l) => !l.optional && !l.isHeader && !l.isChildHeader);
  const componentsSubtotal = contractComponents.reduce((s, l) => {
    const costUnit = num(l.unitCost) * (num(l.forex) || 1) * (1 - num(l.discountPct) / 100) * (l.imported ? importMul : 1);
    const adjusted = costUnit * (1 + num(l.contingencyPct) / 100);
    const markup = l.markupPct != null ? num(l.markupPct) : num(q.productMarkupPct);
    const ewt = l.ewtPct != null ? num(l.ewtPct) : ewtPct;
    return s + adjusted * (1 + markup / 100) * (1 + ewt / 100) * num(l.qty);
  }, 0);
  let servicesSub;
  if (q.servicesFromManpower) {
    if (q.servicesPerLinePricing) {
      // Per-line amounts already carry EWT (baked in by the editor).
      servicesSub = servicesLineSum();
    } else {
      const engineeringServicesQty = Math.max(1, num(q.engineeringServicesQty) || 1);
      const manpowerCost = manpower.reduce((s, m) => s + num(m.headcount) * num(m.mandays) * (num(m.dailyRate) + num(m.allowance)), 0);
      servicesSub = manpowerCost * engineeringServicesQty * (1 + num(q.laborMarkupPct) / 100) * ewtMul;
    }
  } else {
    servicesSub = servicesLineSum() * ewtMul;
  }
  return finish(generalReqtsSubtotal + componentsSubtotal + servicesSub);
}

// Sales can be explicitly scoped to services when a partner or client purchases
// the materials directly. The quotation stays intact; only Sales reporting and
// the Project List contract amount use this reduced figure.
function quotationSalesAmount(q) {
  if (!q || q.salesValueScope !== 'services_only') return quotationGrandTotal(q);
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const manpower = Array.isArray(q.manpower) ? q.manpower : [];
  const services = Array.isArray(q.services) ? q.services : [];
  const servicesLineSum = () => services.reduce((s, l) => s + num(l.amount), 0);
  let servicesSub = 0;

  if (q.formulaVersion === 'legacy' && q.legacyTotalsSnapshot && Number.isFinite(Number(q.legacyTotalsSnapshot.servicesSubtotal))) {
    servicesSub = Number(q.legacyTotalsSnapshot.servicesSubtotal);
  } else if (q.servicesFromManpower) {
    if (q.servicesPerLinePricing) {
      servicesSub = servicesLineSum();
    } else {
      const engineeringServicesQty = Math.max(1, num(q.engineeringServicesQty) || 1);
      const laborCost = manpower.reduce((s, m) => s + num(m.headcount) * num(m.mandays) * (num(m.dailyRate) + num(m.allowance)), 0);
      const contingency = q.formulaVersion === 'legacy' ? num(q.globalContingencyPct) / 100 : 0;
      const laborWithContingency = q.formulaVersion === 'legacy'
        ? manpower.reduce((s, m) => s + num(m.headcount) * num(m.mandays) * (num(m.dailyRate) + num(m.allowance)) * (1 + contingency), 0)
        : laborCost * engineeringServicesQty;
      servicesSub = laborWithContingency * (1 + num(q.laborMarkupPct) / 100);
      if (q.formulaVersion !== 'legacy') servicesSub *= 1 + num(q.ewtPct) / 100;
    }
  } else {
    servicesSub = servicesLineSum();
    if (q.formulaVersion !== 'legacy') servicesSub *= 1 + num(q.ewtPct) / 100;
  }

  return servicesSub * (1 - num(q.discountPct) / 100) * (1 + (q.nonVat === true ? 0 : num(q.vatPct)) / 100);
}

// Spendable Project Budget seeded onto the Project List row at proposal→project
// handoff. Matches src/utils/calcsheet/calc.ts ioctCostBasis: VAT-ex value minus
// gross margin (equals total cost when cost fields are real; otherwise VAT-ex
// net). Keep brace-free string literals so the parity test can extract this.
function quotationCostBasis(q) {
  if (!q) return 0;
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const generalReqts = Array.isArray(q.generalReqts) ? q.generalReqts : [];
  const components = Array.isArray(q.components) ? q.components : [];
  const manpower = Array.isArray(q.manpower) ? q.manpower : [];
  const services = Array.isArray(q.services) ? q.services : [];
  const lineGeneralTotal = (l) => num(l.unitPrice) * num(l.qty);
  const finishCost = (generalReqtsCost, componentsCost, laborCost, generalReqtsSubtotal, componentsSubtotal, servicesSub, discountAmt) => {
    const net = generalReqtsSubtotal + componentsSubtotal + servicesSub - discountAmt;
    if (net <= 0) return 0;
    const totalCost = generalReqtsCost + componentsCost + laborCost;
    const totalSubtotals = generalReqtsSubtotal + componentsSubtotal + servicesSub;
    if (Math.abs(totalCost - totalSubtotals) < 0.01) return net;
    return totalCost;
  };

  if (q.formulaVersion === 'legacy') {
    const snap = q.legacyTotalsSnapshot;
    if (snap) {
      const fromSnap = finishCost(
        num(snap.generalReqtsCost),
        num(snap.componentsCost),
        num(snap.laborCost),
        num(snap.generalReqtsSubtotal),
        num(snap.componentsSubtotal),
        num(snap.servicesSubtotal),
        num(snap.discount),
      );
      if (fromSnap > 0) return fromSnap;
      const net = num(snap.subtotal) - num(snap.discount);
      if (net > 0) return net;
      return num(snap.grandTotal);
    }
    const cont = num(q.globalContingencyPct) / 100;
    const generalReqtsCost = generalReqts.reduce((s, l) => s + lineGeneralTotal(l), 0);
    const generalReqtsWithContingency = q.generalReqContingencyMode === 'baked'
      ? generalReqtsCost
      : generalReqtsCost * (1 + cont);
    const generalReqtsSubtotal = generalReqtsWithContingency * (1 + num(q.generalReqMarkupPct) / 100);
    const componentsCost = components.reduce((s, l) => {
      const base = num(l.unitCost) * (num(l.forex) || 1);
      const adjusted = base * (1 + num(l.contingencyPct) / 100 - num(l.discountPct) / 100);
      return s + adjusted * num(l.qty);
    }, 0);
    const componentsSubtotal = components.reduce((s, l) => {
      const base = num(l.unitCost) * (num(l.forex) || 1);
      const adjusted = base * (1 + num(l.contingencyPct) / 100 - num(l.discountPct) / 100);
      return s + adjusted * (1 + num(q.productMarkupPct) / 100) * num(l.qty);
    }, 0);
    let laborCost;
    let servicesSub;
    if (q.servicesFromManpower) {
      laborCost = manpower.reduce((s, m) => s + num(m.headcount) * num(m.mandays) * (num(m.dailyRate) + num(m.allowance)), 0);
      const laborWithContingency = manpower.reduce((s, m) => {
        const unit = (num(m.dailyRate) + num(m.allowance)) * (1 + cont);
        return s + num(m.headcount) * num(m.mandays) * unit;
      }, 0);
      servicesSub = laborWithContingency * (1 + num(q.laborMarkupPct) / 100);
    } else {
      servicesSub = services.reduce((s, l) => s + num(l.amount), 0);
      laborCost = servicesSub;
    }
    const subtotal = generalReqtsSubtotal + componentsSubtotal + servicesSub;
    const discountAmt = subtotal * (num(q.discountPct) / 100);
    return finishCost(generalReqtsCost, componentsCost, laborCost, generalReqtsSubtotal, componentsSubtotal, servicesSub, discountAmt);
  }

  const ewtPct = num(q.ewtPct);
  const ewtMul = 1 + ewtPct / 100;
  // Imported component lines carry duty, then import tax on cost plus duty,
  // as part of their cost (calc.ts importRatesOf: defaults 5 and 12 percent).
  const importMul = (1 + num(q.importDutyPct != null ? q.importDutyPct : 5) / 100)
    * (1 + num(q.importTaxPct != null ? q.importTaxPct : 12) / 100);
  const generalReqtsQty = q.exportGeneralReqtsAsLot ? Math.max(1, num(q.generalReqtsExportQty) || 1) : 1;
  const engineeringServicesQty = q.servicesFromManpower ? Math.max(1, num(q.engineeringServicesQty) || 1) : 1;
  const generalReqtsCost = generalReqts.reduce((s, l) => s + lineGeneralTotal(l), 0) * generalReqtsQty;
  const hasPerLineGenMarkup = generalReqts.some((l) => l.markupPct != null);
  const generalReqtsSubtotal = (hasPerLineGenMarkup
    ? generalReqts.reduce((s, l) => {
        const markup = l.markupPct != null ? num(l.markupPct) : num(q.generalReqMarkupPct);
        return s + lineGeneralTotal(l) * (1 + markup / 100);
      }, 0) * generalReqtsQty
    : generalReqtsCost * (1 + num(q.generalReqMarkupPct) / 100)) * ewtMul;
  const contractComponents = components.filter((l) => !l.optional && !l.isHeader && !l.isChildHeader);
  const componentsCost = contractComponents.reduce((s, l) => {
    const costUnit = num(l.unitCost) * (num(l.forex) || 1) * (1 - num(l.discountPct) / 100) * (l.imported ? importMul : 1);
    return s + costUnit * num(l.qty);
  }, 0);
  const componentsSubtotal = contractComponents.reduce((s, l) => {
    const costUnit = num(l.unitCost) * (num(l.forex) || 1) * (1 - num(l.discountPct) / 100) * (l.imported ? importMul : 1);
    const adjusted = costUnit * (1 + num(l.contingencyPct) / 100);
    const markup = l.markupPct != null ? num(l.markupPct) : num(q.productMarkupPct);
    const ewt = l.ewtPct != null ? num(l.ewtPct) : ewtPct;
    return s + adjusted * (1 + markup / 100) * (1 + ewt / 100) * num(l.qty);
  }, 0);
  let laborCost;
  let servicesSub;
  if (q.servicesFromManpower) {
    if (q.servicesPerLinePricing) {
      const dailyRate = manpower.reduce((s, m) => s + num(m.headcount) * (num(m.dailyRate) + num(m.allowance)), 0);
      laborCost = services.reduce((s, l) => {
        const qty = l.qty != null ? num(l.qty) : num(l.days);
        const unit = l.unitPrice != null ? num(l.unitPrice) : dailyRate;
        return s + qty * unit;
      }, 0);
      servicesSub = services.reduce((s, l) => s + num(l.amount), 0);
    } else {
      laborCost = manpower.reduce((s, m) => s + num(m.headcount) * num(m.mandays) * (num(m.dailyRate) + num(m.allowance)), 0) * engineeringServicesQty;
      servicesSub = laborCost * (1 + num(q.laborMarkupPct) / 100) * ewtMul;
    }
  } else {
    laborCost = services.reduce((s, l) => s + num(l.amount), 0);
    servicesSub = laborCost * ewtMul;
  }
  const subtotal = generalReqtsSubtotal + componentsSubtotal + servicesSub;
  const discountAmt = subtotal * (num(q.discountPct) / 100);
  return finishCost(generalReqtsCost, componentsCost, laborCost, generalReqtsSubtotal, componentsSubtotal, servicesSub, discountAmt);
}

function clientApproverFromClient(client) {
  const contacts = Array.isArray(client?.contacts) ? client.contacts : [];
  const primary = contacts.find((c) => c.isPrimary) || contacts[0];
  return primary ? [primary.name, primary.position].filter(Boolean).join(' – ') : '';
}

/**
 * Safe Sales → Project List contract patch.
 * Source of truth: latest IOCT quotation grand total (ACTI only if no IOCT).
 * Updates amount/WIP/balance fields only — never wipes status, billing progress,
 * or site progress (those can already be in flight when price is settled late).
 */
function contractAmountPatchFromSales(mainData, amount, quotation, project, now) {
  const billed = Number(mainData.amount_contract_billed_net) || 0;
  const safeAmount = Number.isFinite(Number(amount)) ? Number(amount) : 0;
  const balance = Math.max(0, safeAmount - billed);
  const balPct = safeAmount > 0 ? balance / safeAmount : 0;
  return {
    contract_amount: safeAmount,
    updated_contract_amount: safeAmount,
    work_in_progress_ap: safeAmount,
    work_in_progress_ep: safeAmount,
    total_contract_balance: balance,
    updated_contract_balance_net: balance,
    updated_contract_balance_percent: balPct,
    updated_contract_balance_net_percent: balPct,
    calcsheet_project_id: project.id,
    calcsheet_code: project.code || '',
    calcsheet_quotation_id: quotation?.id || null,
    source_module: 'calcsheet',
    qtn_no: project.code || mainData.qtn_no || '',
    updated_at: now,
  };
}

function mapCalcsheetToMainProject(project, client, quotation, now, projectNo, partner, withActi, amounts) {
  const projectDate = parseProjectDateToUnix(project.date) || Math.floor(Date.now() / 1000);
  // `amounts` carries the awarded (locked) price/budget when the proposal was awarded.
  const amount = amounts && Number.isFinite(amounts.amount) ? amounts.amount : quotationSalesAmount(quotation);
  const budget = amounts && Number.isFinite(amounts.budget) ? amounts.budget : quotationCostBasis(quotation);
  const year = Number.isFinite(new Date(project.date || now).getFullYear())
    ? new Date(project.date || now).getFullYear()
    : new Date().getFullYear();
  const paymentTerms = quotation?.paymentTerms || client?.paymentTerms || '';
  return {
    project_no: projectNo || '',
    item_no: 0,
    year,
    am: client?.am || '',
    ovp_number: '',
    po_number: '',
    po_date: null,
    client_status: 'Won from Calcsheet',
    client_id: project.customerId || null,
    client_contact_id: quotation?.contactId || null,
    account_name: client?.name || '',
    project_name: project.name || '',
    project_category: 'Services',
    project_location: project.location || client?.address || '',
    scope_of_work: project.notes || '',
    qtn_no: project.code || '',
    ovp_category: '',
    contract_amount: amount,
    updated_contract_amount: amount,
    down_payment_percent: 0,
    retention_percent: 0,
    start_date: projectDate,
    duration_days: 90,
    completion_date: projectDate + (90 * 24 * 60 * 60),
    payment_schedule: '',
    payment_terms: paymentTerms,
    bonds_requirement: 'NO',
    project_director: '',
    client_approver: clientApproverFromClient(client),
    progress_billing_schedule: '',
    mobilization_date: null,
    updated_completion_date: null,
    project_status: 'Not Started',
    actual_site_progress_percent: 0,
    actual_progress: 0,
    evaluated_progress_percent: 0,
    evaluated_progress: 0,
    for_rfb_percent: 0,
    for_rfb_amount: 0,
    rfb_date: null,
    type_of_rfb: '',
    work_in_progress_ap: amount,
    work_in_progress_ep: amount,
    updated_contract_balance_percent: 1,
    total_contract_balance: amount,
    updated_contract_balance_net_percent: 1,
    updated_contract_balance_net: amount,
    remarks: `Created from Calcsheet ${project.code || ''}`.trim(),
    contract_billed_gross_percent: 0,
    contract_billed: 0,
    contract_billed_net_percent: 0,
    amount_contract_billed_net: 0,
    for_retention_billing_percent: 0,
    amount_for_retention_billing: 0,
    retention_status: '',
    unevaluated_progress: 0,
    calcsheet_project_id: project.id,
    calcsheet_code: project.code || '',
    calcsheet_quotation_id: quotation?.id || null,
    source_module: 'calcsheet',
    project_budget: budget || 0,
    executionFolderId: project.executionFolderId || '',
    executionFolderUrl: project.executionFolderUrl || '',
    with_acti: !!withActi,
    partner_id: (partner && partner.id) || project.partnerId || null,
    partner_name: (partner && partner.name) || '',
  };
}

async function findLinkedMainProject(project) {
  if (project.mainProjectId) {
    const linked = await db.collection('projects').doc(String(project.mainProjectId)).get();
    if (linked.exists) return linked;
  }
  const byCalcsheetId = await db.collection('projects')
    .where('calcsheet_project_id', '==', project.id)
    .limit(1)
    .get();
  if (!byCalcsheetId.empty) return byCalcsheetId.docs[0];
  if (project.code) {
    const byCode = await db.collection('projects')
      .where('calcsheet_code', '==', project.code)
      .limit(1)
      .get();
    if (!byCode.empty) return byCode.docs[0];
  }
  return null;
}

async function syncCalcsheetProjectToMainProject(projectId, options = {}) {
  const now = new Date().toISOString();
  const projectRef = db.collection('calcsheet_projects').doc(projectId);
  const projectDoc = await projectRef.get();
  if (!projectDoc.exists) {
    const err = new Error('Calcsheet project not found');
    err.status = 404;
    throw err;
  }
  const project = { id: projectDoc.id, ...projectDoc.data() };
  const [clientDoc, partnerDoc, qSnap] = await Promise.all([
    project.customerId ? db.collection('clients').doc(String(project.customerId)).get() : Promise.resolve(null),
    project.partnerId ? db.collection('clients').doc(String(project.partnerId)).get() : Promise.resolve(null),
    db.collection('calcsheet_quotations').where('projectId', '==', projectId).get(),
  ]);
  const client = clientDoc && clientDoc.exists ? { id: clientDoc.id, ...clientDoc.data() } : null;
  const partnerFromDoc = partnerDoc && partnerDoc.exists ? { id: partnerDoc.id, ...partnerDoc.data() } : null;
  const quotations = qSnap.docs.map((d) => {
    const { id: _stored, ...data } = d.data();
    return { ...data, id: d.id };
  });
  // Awarded (price-locked) quotation first; else latest IOCT, fallback latest ACTI.
  const contractSource = pickContractSource(project, quotations, AWARD_CALC);
  // Joint-with-ACTI: a partner link, an ACTI-kind quotation, or ACTI as the customer
  // (then the customer client doc stands in as the partner).
  const { withActi, partner } = resolveActiFronting({ project, client, partner: partnerFromDoc, quotations });
  if (!contractSource) {
    const err = new Error('No IOCT or ACTI quotation found to seed contract amount');
    err.status = 400;
    throw err;
  }
  const selectedQuotation = contractSource.quotation;

  const linkedDoc = await findLinkedMainProject(project);
  const salesAmount = contractSource.amount;
  // Default path when already linked: push Sales contract amount (IOCT/ACTI grand
  // total) without remapping the whole Project List row. Late price settlements
  // and quotation revisions used to leave Projects monitoring stuck on the first
  // seed amount — Resync / sync-main now corrects that. Use force:true only when
  // you intentionally want a full field remap (resets status/billing defaults).
  if (linkedDoc && !options.force) {
    const linkedData = linkedDoc.data() || {};
    const amountPatch = contractAmountPatchFromSales(
      linkedData,
      salesAmount,
      selectedQuotation,
      project,
      now,
    );
    // Fill Project Budget from IOCT cost (value − margin), or the awarded budget,
    // when the linked row still has none — never clobber a budget someone typed.
    const seededBudget = contractSource.budget;
    if (!(Number(linkedData.project_budget) > 0) && seededBudget > 0) {
      amountPatch.project_budget = seededBudget;
    }
    await linkedDoc.ref.update(amountPatch);
    await projectRef.update({
      mainProjectId: linkedDoc.id,
      mainProjectNo: linkedData.project_no || '',
      mainProjectLastSyncedAt: now,
      mainProjectSyncStatus: 'linked',
      mainProjectSyncError: '',
      mainProjectStatus: linkedData.project_status || '',
      mainProjectProgressPercent: Number(linkedData.actual_site_progress_percent || 0),
      mainProjectCompletionDate: linkedData.completion_date || null,
      mainProjectStatusSyncedAt: now,
    });
    return {
      action: 'amount-synced',
      mainProjectId: linkedDoc.id,
      projectNo: linkedData.project_no || '',
      quotationId: selectedQuotation.id,
      quotationKind: selectedQuotation.kind,
      amount: salesAmount,
      previousAmount: Number(linkedData.updated_contract_amount) || Number(linkedData.contract_amount) || 0,
    };
  }

  let mapped;
  let mainProjectId;
  let action;
  if (linkedDoc && options.force) {
    const linkedData = linkedDoc.data() || {};
    const projectNo = linkedData.project_no || await nextIoctProjectNo(now);
    mapped = mapCalcsheetToMainProject(project, client, selectedQuotation, now, projectNo, partner, withActi, contractSource);
    mainProjectId = linkedDoc.id;
    action = 'updated';
    await linkedDoc.ref.update({ ...mapped, updated_at: now });
  } else {
    const projectNo = await nextIoctProjectNo(now);
    mapped = mapCalcsheetToMainProject(project, client, selectedQuotation, now, projectNo, partner, withActi, contractSource);
    action = project.mainProjectId ? 'recreated' : 'created';
    const ref = await db.collection('projects').add({ ...mapped, created_at: now, updated_at: now });
    mainProjectId = ref.id;
  }

  await projectRef.update({
    mainProjectId,
    mainProjectNo: mapped.project_no || '',
    mainProjectLinkedAt: project.mainProjectLinkedAt || now,
    mainProjectLastSyncedAt: now,
    mainProjectSyncStatus: 'linked',
    mainProjectSyncError: '',
    mainProjectStatus: mapped.project_status || '',
    mainProjectProgressPercent: Number(mapped.actual_site_progress_percent || 0),
    mainProjectCompletionDate: mapped.completion_date || null,
    mainProjectStatusSyncedAt: now,
  });

  // Carry the proposal's Work Schedule over to the awarded project (copy, so the
  // proposal keeps its baseline). Only on first creation, and copyScheduleTasks…
  // itself no-ops if the target already has a schedule — a re-sync never clobbers
  // edits made during execution.
  if (action === 'created' || action === 'recreated') {
    try {
      const copied = await copyScheduleTasksToProject(projectId, mainProjectId);
      // Freeze the awarded plan as the project's first baseline version.
      if (copied > 0) await snapshotScheduleVersion(mainProjectId, 'Baseline (at award)', 'System');
    } catch (e) { console.error('Schedule carry-over failed:', e.message); }
    await copyScheduleBrandingToProject(projectId, mainProjectId)
      .catch((e) => console.error('Schedule branding carry-over failed:', e.message));
  }

  return {
    action,
    mainProjectId,
    projectNo: mapped.project_no || '',
    quotationId: selectedQuotation.id,
    quotationKind: selectedQuotation.kind,
    amount: contractSource.amount,
  };
}

// Copy schedule tasks from one projectId to another (proposal → awarded project).
// No-ops when the destination already has any tasks, so it never duplicates.
async function copyScheduleTasksToProject(fromProjectId, toProjectId) {
  const destSnap = await db.collection('calcsheet_schedule_tasks').where('projectId', '==', String(toProjectId)).limit(1).get();
  if (!destSnap.empty) return 0;
  const srcSnap = await db.collection('calcsheet_schedule_tasks').where('projectId', '==', String(fromProjectId)).get();
  if (srcSnap.empty) return 0;
  const now = new Date().toISOString();
  // Pre-allocate new refs so predecessor ids can be remapped source → copy.
  const items = srcSnap.docs.map((doc) => ({ data: doc.data(), ref: db.collection('calcsheet_schedule_tasks').doc(), srcId: doc.id }));
  const idMap = new Map(items.map((it) => [it.srcId, it.ref.id]));
  let batch = db.batch();
  let count = 0;
  for (const it of items) {
    const { id: _id, projectId: _pid, createdAt: _c, updatedAt: _u, predecessors, parentId, ...rest } = it.data;
    const remapped = Array.isArray(predecessors) ? predecessors.map((p) => idMap.get(p)).filter(Boolean) : undefined;
    const newParent = parentId ? (idMap.get(parentId) || null) : null;
    batch.set(it.ref, stripUndefinedFields({ ...rest, predecessors: remapped, parentId: newParent, projectId: String(toProjectId), createdAt: now, updatedAt: now }));
    count += 1;
    if (count % 400 === 0) { await batch.commit(); batch = db.batch(); }
  }
  await batch.commit();
  console.log(`Carried over ${count} schedule task(s) to project ${toProjectId}`);
  return count;
}

// When a MONITORING project's schedule changes, mirror the progress-weighted
// overall % into its actual_site_progress_percent (this drives progress billing).
// No-op for calcsheet projects (no doc in `projects`) or when there are no tasks.
async function syncScheduleProgressToMonitoringProject(projectId) {
  if (!projectId) return;
  const projDoc = await db.collection('projects').doc(String(projectId)).get();
  if (!projDoc.exists) return;
  const snap = await db.collection('calcsheet_schedule_tasks').where('projectId', '==', String(projectId)).get();
  if (snap.empty) return;
  const rows = snap.docs.map((d) => ({ ...d.data(), id: d.id }));
  const pct = scheduleTasksOverallProgress(rows);
  if (pct === null) return;
  const status = pct <= 0 ? 'Not Started' : pct >= 100 ? 'Completed' : 'In Progress';
  await projDoc.ref.update({ actual_site_progress_percent: pct, project_status: status, updated_at: new Date().toISOString() });
}

// Progress-weighted overall % across a task array (milestones weigh 1 day).
// Project % complete from schedule tasks. Only leaf tasks count (WBS summary
// tasks roll up and would double-count). Weighted by each task's manual
// `weight` once any leaf has one (leaves left unweighted then count 0);
// otherwise by duration in days (milestones = 1). Mirrors
// src/utils/calcsheet/scheduleWeights.ts. Returns null with nothing to weigh.
function scheduleTasksOverallProgress(tasks) {
  const parents = new Set(tasks.filter((t) => t.parentId).map((t) => String(t.parentId)));
  const leaves = tasks.filter((t) => !parents.has(String(t.id)));
  const manual = leaves.some((t) => Number(t.weight) > 0);
  let weighted = 0;
  let weight = 0;
  for (const t of leaves) {
    let w;
    if (manual) {
      w = Math.max(0, Number(t.weight) || 0);
    } else {
      const start = new Date(t.startDate).getTime();
      const end = new Date(t.endDate).getTime();
      const dd = Number(t.durationDays);
      w = t.isMilestone || !(end >= start) ? 1
        : dd > 0 && dd < 1 ? dd // half-day task
          : Math.max(1, Math.round((end - start) / 86400000) + 1);
    }
    weighted += (Number(t.progressPct) || 0) * w;
    weight += w;
  }
  return weight > 0 ? Math.max(0, Math.min(100, Math.round(weighted / weight))) : null;
}

// Freeze a project's whole Gantt (all tasks) into a named version snapshot.
async function snapshotScheduleVersion(projectId, label, savedBy) {
  const snap = await db.collection('calcsheet_schedule_tasks').where('projectId', '==', String(projectId)).get();
  // Keep each task's id so predecessor links can be remapped on restore.
  const tasks = snap.docs.map((dd) => { const { id: _i, ...rest } = dd.data(); return { ...rest, id: dd.id }; });
  const now = new Date().toISOString();
  const doc = {
    projectId: String(projectId),
    savedAt: now,
    savedBy: savedBy || null,
    label: (label && String(label).trim()) || null,
    taskCount: tasks.length,
    overallProgress: scheduleTasksOverallProgress(tasks) ?? 0,
    tasks,
  };
  const ref = await db.collection('calcsheet_schedule_versions').add(doc);
  const { tasks: _t, ...meta } = doc;
  return { ...meta, id: ref.id };
}

// Make one version the project's baseline (MS Project "Set Baseline") — at most
// one per project, so any other flagged version is cleared. versionId null
// clears the baseline.
async function setScheduleBaseline(projectId, versionId) {
  const snap = await db.collection('calcsheet_schedule_versions').where('projectId', '==', String(projectId)).get();
  const now = new Date().toISOString();
  const batch = db.batch();
  snap.docs.forEach((dd) => {
    const on = dd.id === versionId;
    if (on) batch.update(dd.ref, { isBaseline: true, baselineSetAt: now });
    else if (dd.data().isBaseline) batch.update(dd.ref, { isBaseline: false });
  });
  await batch.commit();
}

// ── Projects ─────────────────────────────────────────────────────────────────

app.get('/api/calcsheet/projects', async (req, res) => {
  try {
    const snap = await db.collection('calcsheet_projects').orderBy('createdAt', 'desc').get();
    // Drop any stale stored `id` field; the Firestore doc.id is authoritative.
    // Without the explicit strip, `{ id: d.id, ...d.data() }` would let the spread
    // overwrite d.id with whatever stored.id holds — and broken docs from before
    // the POST fix have a wrong stored id, which would make the client target the
    // wrong document on subsequent updates/deletes.
    const projects = snap.docs.map((d) => {
      const { id: _stored, ...data } = d.data();
      return { ...data, id: d.id };
    });
    res.json({ success: true, projects });
  } catch (err) {
    console.error('[calcsheet] get projects failed:', err);
    res.status(500).json({ error: 'Failed to get projects' });
  }
});

app.post('/api/calcsheet/projects', async (req, res) => {
  try {
    const user = await requireActiveUser(req, res);
    if (!user) return;
    // Strip any client-supplied `id` from the body — Firestore's auto-generated
    // ref.id is the canonical project ID. Without this strip, the `...data` spread
    // below would overwrite ref.id with the client's nanoid in the response,
    // leaving the client with an ID that doesn't address the stored document
    // (subsequent PUTs would 500 with "Failed to update project").
    const { id: _ignored, ...body } = stripDottedKeys(req.body || {});
    CALCSHEET_SERVER_FIELDS.forEach((k) => { delete body[k]; });
    Object.keys(body).filter(isMainProjectField).forEach((k) => { delete body[k]; });
    const data = {
      ...body,
      // Who created the opportunity — factual audit fields, always stamped from the
      // authenticated user (client-supplied values are stripped above).
      createdBy: user.id,
      createdByName: user.full_name || user.username || '',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const ref = await db.collection('calcsheet_projects').add(data);
    res.json({ success: true, project: { ...data, id: ref.id } });
  } catch (err) {
    console.error('[calcsheet] create project failed:', err);
    res.status(500).json({ error: 'Failed to create project' });
  }
});

app.put('/api/calcsheet/projects/:id', async (req, res) => {
  try {
    const user = await requireActiveUser(req, res);
    if (!user) return;
    // Defensively drop `id` from the update body — it's the doc identifier (from
    // the URL param) and storing it inside the document is just dead data that
    // can mask the real ID during debugging. `createdBy`/`createdByName` are
    // stamped at creation and stay factual — never updatable.
    // `awarded` (the price lock) is only written by /award and /unaward.
    // stripDottedKeys: `{"awarded.price": …}` would otherwise reach into the lock.
    const { id: _ignored, createdBy: _cb, createdByName: _cbn, awarded: _aw, ...body } = stripDottedKeys(req.body || {});
    // The client echoes the Project List link back on save; a non-admin may not
    // point it somewhere else (that's what sync-main / link-existing are for).
    const mainKeys = Object.keys(body).filter(isMainProjectField);
    if (mainKeys.length && !isAdminRole(user)) {
      const current = (await db.collection('calcsheet_projects').doc(req.params.id).get()).data() || {};
      mainKeys.forEach((k) => { if (String(body[k] ?? '') !== String(current[k] ?? '')) delete body[k]; });
    }
    const update = { ...body, updatedAt: new Date().toISOString() };
    await db.collection('calcsheet_projects').doc(req.params.id).update(update);
    res.json({ success: true });
  } catch (err) {
    console.error('[calcsheet] update project failed:', { id: req.params.id, err: err && err.message });
    res.status(500).json({ error: 'Failed to update project' });
  }
});

app.post('/api/calcsheet/projects/:id/link-existing', async (req, res) => {
  try {
    const user = await requireActiveUser(req, res);
    if (!user) return;
    const { mainProjectId } = req.body || {};
    if (!mainProjectId) return res.status(400).json({ error: 'mainProjectId is required' });
    const now = new Date().toISOString();
    const [calcsheetDoc, mainDoc] = await Promise.all([
      db.collection('calcsheet_projects').doc(req.params.id).get(),
      db.collection('projects').doc(String(mainProjectId)).get(),
    ]);
    if (!calcsheetDoc.exists) return res.status(404).json({ error: 'Calcsheet project not found' });
    if (!mainDoc.exists) return res.status(404).json({ error: 'Project List record not found' });
    const calcsheet = { id: calcsheetDoc.id, ...calcsheetDoc.data() };
    const mainData = mainDoc.data() || {};
    // Linking rewrites the Project List record's contract amount. Anyone may
    // make a first link between two unlinked records; moving an existing link
    // (either side already points somewhere else) is an admin's call.
    if (!isAdminRole(user)) {
      const calcsheetLinkedElsewhere = calcsheet.mainProjectId && String(calcsheet.mainProjectId) !== String(mainDoc.id);
      const mainLinkedElsewhere = mainData.calcsheet_project_id && String(mainData.calcsheet_project_id) !== String(req.params.id);
      if (calcsheetLinkedElsewhere || mainLinkedElsewhere) {
        return res.status(403).json({ error: 'One of these is already linked to another record. Ask an admin to change the link.' });
      }
    }
    const qSnap = await db.collection('calcsheet_quotations').where('projectId', '==', req.params.id).get();
    const quotations = qSnap.docs.map((d) => { const { id: _stored, ...data } = d.data(); return { ...data, id: d.id }; });
    const contractSource = pickContractSource(calcsheet, quotations, AWARD_CALC);
    const selectedQuotation = contractSource ? contractSource.quotation : null;
    await calcsheetDoc.ref.update({
      mainProjectId: mainDoc.id,
      mainProjectNo: mainData.project_no || '',
      mainProjectLinkedAt: calcsheet.mainProjectLinkedAt || now,
      mainProjectLastSyncedAt: now,
      mainProjectSyncStatus: 'linked',
      mainProjectSyncError: '',
      mainProjectStatus: mainData.project_status || '',
      mainProjectProgressPercent: Number(mainData.actual_site_progress_percent || 0),
      mainProjectCompletionDate: mainData.completion_date || null,
      mainProjectStatusSyncedAt: now,
    });
    // Sales is source of truth for contract value when linking.
    const mainPatch = selectedQuotation
      ? contractAmountPatchFromSales(
          mainData,
          contractSource.amount,
          selectedQuotation,
          calcsheet,
          now,
        )
      : {
          calcsheet_project_id: req.params.id,
          calcsheet_code: calcsheet.code || '',
          source_module: 'calcsheet',
          updated_at: now,
        };
    await mainDoc.ref.update(mainPatch);
    res.json({
      success: true,
      mainProjectId: mainDoc.id,
      projectNo: mainData.project_no || '',
      ...(selectedQuotation ? {
        quotationId: selectedQuotation.id,
        quotationKind: selectedQuotation.kind,
        amount: contractSource.amount,
      } : {}),
    });
  } catch (err) {
    console.error('[calcsheet] link-existing failed:', { id: req.params.id, err: err && err.message });
    res.status(500).json({ error: 'Failed to link to existing project' });
  }
});

// Lock the awarded quotation's price on the project and push it to the linked
// Project List record. Body: { quotationId, price, grandTotal, budget } — amounts
// come from the client calc engine (the source of truth for quotation math).
app.post('/api/calcsheet/projects/:id/award', async (req, res) => {
  try {
    const user = await requireActiveUser(req, res);
    if (!user) return;
    const { quotationId } = req.body || {};
    if (!quotationId) return res.status(400).json({ error: 'quotationId is required' });
    const projectRef = db.collection('calcsheet_projects').doc(req.params.id);
    const quotationRef = db.collection('calcsheet_quotations').doc(String(quotationId));
    const [projectDoc, quotationDoc] = await Promise.all([projectRef.get(), quotationRef.get()]);
    if (!projectDoc.exists) return res.status(404).json({ error: 'Calcsheet project not found' });
    if (!quotationDoc.exists) return res.status(404).json({ error: 'Quotation not found' });
    const project = { ...projectDoc.data(), id: projectDoc.id };
    const quotation = { ...quotationDoc.data(), id: quotationDoc.id };
    if (String(quotation.projectId) !== String(project.id)) {
      return res.status(400).json({ error: 'That quotation belongs to a different project' });
    }
    // Awarding sets the price lock. Changing an existing award (re-pricing it,
    // or moving it to another quotation, which unlocks the old one) is an
    // admin's call, like /unaward.
    if (project.awarded && !isAdminRole(user)) {
      return res.status(409).json({ error: 'This project is already awarded. Ask an admin to change the award.' });
    }
    const now = new Date().toISOString();
    const previous = project.awarded || null;
    // The locked price becomes the contract amount on the Project List, so
    // only an admin may lock a figure other than the saved quotation's own.
    const awarded = buildAwardSnapshot({ quotation, body: req.body, user, now, calc: AWARD_CALC, allowOverride: isAdminRole(user) });
    if (awarded.error) return res.status(409).json({ error: awarded.error });

    const batch = db.batch();
    batch.update(projectRef, { awarded, updatedAt: now });
    batch.update(quotationRef, { awardedAt: now, awardedBy: awarded.awardedBy, awardedById: awarded.awardedById });
    if (previous && previous.quotationId && previous.quotationId !== quotation.id) {
      const prevRef = db.collection('calcsheet_quotations').doc(String(previous.quotationId));
      const prevDoc = await prevRef.get();
      if (prevDoc.exists) batch.update(prevRef, { awardedAt: FieldValue.delete(), awardedBy: FieldValue.delete(), awardedById: FieldValue.delete() });
    }
    await batch.commit();

    // Linked execution project: contract = awarded price; budget follows unless hand-edited.
    let mainProject = null;
    if (project.mainProjectId) {
      const mainDoc = await db.collection('projects').doc(String(project.mainProjectId)).get();
      if (mainDoc.exists) {
        const mainData = mainDoc.data() || {};
        const patch = contractAmountPatchFromSales(mainData, awarded.price, quotation, project, now);
        if (awarded.budget > 0 && budgetFollowsAward(mainData.project_budget, previous)) patch.project_budget = awarded.budget;
        await mainDoc.ref.update(patch);
        mainProject = {
          id: mainDoc.id,
          previousAmount: Number(mainData.updated_contract_amount) || Number(mainData.contract_amount) || 0,
          amount: awarded.price,
          budget: patch.project_budget != null ? patch.project_budget : Number(mainData.project_budget) || 0,
        };
      }
    }
    res.json({ success: true, awarded, mainProject });
  } catch (err) {
    console.error('[calcsheet] award failed:', { id: req.params.id, err: err && err.message });
    res.status(500).json({ error: 'Failed to lock the awarded price' });
  }
});

// Admin-only: release the price lock (e.g. a change order needs the quotation revised).
// The Project List amount is left as is until the project is awarded again.
app.post('/api/calcsheet/projects/:id/unaward', async (req, res) => {
  try {
    const user = await requireActiveUser(req, res);
    if (!user) return;
    if (user.role !== 'superadmin' && user.role !== 'admin') {
      return res.status(403).json({ error: 'Only an admin can unlock an awarded price' });
    }
    const projectRef = db.collection('calcsheet_projects').doc(req.params.id);
    const projectDoc = await projectRef.get();
    if (!projectDoc.exists) return res.status(404).json({ error: 'Calcsheet project not found' });
    const awarded = projectDoc.data().awarded;
    const batch = db.batch();
    batch.update(projectRef, { awarded: FieldValue.delete(), updatedAt: new Date().toISOString() });
    if (awarded && awarded.quotationId) {
      const qRef = db.collection('calcsheet_quotations').doc(String(awarded.quotationId));
      const qDoc = await qRef.get();
      if (qDoc.exists) batch.update(qRef, { awardedAt: FieldValue.delete(), awardedBy: FieldValue.delete(), awardedById: FieldValue.delete() });
    }
    await batch.commit();
    res.json({ success: true });
  } catch (err) {
    console.error('[calcsheet] unaward failed:', { id: req.params.id, err: err && err.message });
    res.status(500).json({ error: 'Failed to unlock the awarded price' });
  }
});

app.post('/api/calcsheet/projects/:id/sync-main', async (req, res) => {
  try {
    const user = await requireActiveUser(req, res);
    if (!user) return;
    // force remaps the whole Project List row (status and billing defaults
    // included), so it is an admin's tool; everyone else gets the amount sync.
    if (req.body?.force && !isAdminRole(user)) return res.status(403).json({ error: 'Only an admin can force a full re-sync' });
    const result = await syncCalcsheetProjectToMainProject(req.params.id, { force: !!req.body?.force });
    res.json({ success: true, ...result });
  } catch (err) {
    const status = err.status || 500;
    // Only messages written for the user (those carry a status) are shown or stored.
    const message = (err.status && err.message) || 'Failed to sync Project List record';
    try {
      await db.collection('calcsheet_projects').doc(req.params.id).update({
        mainProjectSyncStatus: status === 404 ? 'missing' : 'error',
        mainProjectSyncError: message,
        mainProjectLastSyncedAt: new Date().toISOString(),
      });
    } catch (_) {
      // ignore secondary sync-status failure
    }
    console.error('[calcsheet] sync main project failed:', { id: req.params.id, err: err && err.message });
    res.status(status).json({ error: message });
  }
});

app.delete('/api/calcsheet/projects/:id', async (req, res) => {
  try {
    const user = await requireActiveUser(req, res);
    if (!user) return;
    // An awarded project (or one holding a price-locked quotation) can only be
    // removed by an admin, the same rule as deleting a locked quotation.
    const projectSnap = await db.collection('calcsheet_projects').doc(req.params.id).get();
    const qsnap = await db.collection('calcsheet_quotations').where('projectId', '==', req.params.id).get();
    const locked = (projectSnap.exists && projectSnap.data().awarded) || qsnap.docs.some((d) => isAwardLocked(d.data()));
    if (locked && !isAdminRole(user)) {
      return res.status(409).json({ error: 'This project was awarded, so only an admin can delete it.' });
    }
    await db.collection('calcsheet_projects').doc(req.params.id).delete();
    // Also delete all quotations for this project
    await Promise.all(qsnap.docs.map((d) => d.ref.delete()));
    // And their version snapshots
    const vsnap = await db.collection('calcsheet_quotation_versions').where('projectId', '==', req.params.id).get();
    await Promise.all(vsnap.docs.map((d) => d.ref.delete()));
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Failed to delete project' }); }
});

// ── Quotations ────────────────────────────────────────────────────────────────

app.use(
  '/api/calcsheet/product-history',
  createProductHistoryRouter({ db, requireActiveUser }),
);

app.use(
  '/api/finance-trace',
  createFinanceTraceRouter({ db, getCurrentUser, FieldValue }),
);

app.get('/api/calcsheet/quotations', async (req, res) => {
  try {
    const { projectId } = req.query;
    let query = db.collection('calcsheet_quotations');
    if (projectId) query = query.where('projectId', '==', projectId);
    const snap = await query.orderBy('createdAt', 'desc').get();
    // Strip any stale stored `id` so the spread can't overwrite d.id. See the
    // identical fix applied to calcsheet_projects above for the full explanation.
    const quotations = snap.docs.map((d) => {
      const { id: _stored, ...data } = d.data();
      return { ...data, id: d.id };
    });
    res.json({ success: true, quotations });
  } catch (err) {
    console.error('[calcsheet] get quotations failed:', err);
    res.status(500).json({ error: 'Failed to get quotations' });
  }
});

app.post('/api/calcsheet/quotations', async (req, res) => {
  try {
    const user = await requireActiveUser(req, res);
    if (!user) return;
    const { id: _ignored, ...body } = req.body || {};
    // A duplicate of an awarded quotation is a new, unlocked revision.
    AWARD_LOCK_FIELDS.forEach((k) => { delete body[k]; });
    const data = { ...body, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    // Non-VAT quotations never carry a VAT rate (keeps every reader of vatPct consistent).
    if (data.nonVat === true) data.vatPct = 0;
    const timingError = validateQuotationPurchaseTiming(data);
    if (timingError) {
      res.status(400).json({ error: timingError });
      return;
    }
    const ref = await db.collection('calcsheet_quotations').add(data);
    res.json({ success: true, quotation: { ...data, id: ref.id } });
  } catch (err) {
    console.error('[calcsheet] create quotation failed:', err);
    res.status(500).json({ error: 'Failed to create quotation' });
  }
});

app.put('/api/calcsheet/quotations/:id', async (req, res) => {
  try {
    const user = await requireActiveUser(req, res);
    if (!user) return;
    // `remarks` is a changelog note for this save, not a quotation field —
    // strip it here so it never lands in calcsheet_quotations; it's attached
    // to the version snapshot below instead.
    const { id: _ignored, remarks, ...body } = stripDottedKeys(req.body || {});
    const update = { ...body, updatedAt: new Date().toISOString() };
    const ref = db.collection('calcsheet_quotations').doc(req.params.id);
    // Snapshot the pre-save state into calcsheet_quotation_versions so edits
    // can be looked back at later. Best-effort — a failed snapshot must never
    // block the save itself.
    let prevData = null;
    try {
      const prev = await ref.get();
      if (prev.exists) {
        const { id: _stored, ...storedData } = prev.data();
        prevData = storedData;
      }
    } catch (verErr) {
      console.warn('[calcsheet] version snapshot failed (non-blocking):', verErr && verErr.message);
    }
    if (isAwardLocked(prevData)) {
      res.status(409).json({ error: 'This quotation was awarded, so its price is locked. Duplicate it to revise, or ask an admin to unlock it.' });
      return;
    }
    AWARD_LOCK_FIELDS.forEach((k) => { delete update[k]; });
    // Judge the merged document: a PUT of only vatPct against a stored nonVat quotation must not set a rate.
    if ({ ...prevData, ...body }.nonVat === true) update.vatPct = 0;
    const timingError = validateQuotationPurchaseTiming({ ...prevData, ...body });
    if (timingError) {
      res.status(400).json({ error: timingError });
      return;
    }
    if (prevData) {
      try {
        await db.collection('calcsheet_quotation_versions').add({
          quotationId: req.params.id,
          projectId: prevData.projectId || null,
          savedAt: new Date().toISOString(),
          savedBy: user.full_name || user.username || null,
          remarks: (typeof remarks === 'string' && remarks.trim()) ? remarks.trim() : null,
          data: prevData,
        });
      } catch (verErr) {
        console.warn('[calcsheet] version snapshot failed (non-blocking):', verErr && verErr.message);
      }
    }
    await ref.update(update);
    res.json({ success: true });
  } catch (err) {
    console.error('[calcsheet] update quotation failed:', { id: req.params.id, err: err && err.message });
    res.status(500).json({ error: 'Failed to update quotation' });
  }
});

app.get('/api/calcsheet/quotations/:id/versions', async (req, res) => {
  try {
    // Single-field where + in-memory sort avoids needing a composite index.
    const snap = await db.collection('calcsheet_quotation_versions')
      .where('quotationId', '==', req.params.id)
      .get();
    const versions = snap.docs
      .map((d) => {
        const { id: _stored, ...data } = d.data();
        return { ...data, id: d.id };
      })
      .sort((a, b) => String(b.savedAt || '').localeCompare(String(a.savedAt || '')));
    res.json({ success: true, versions });
  } catch (err) {
    console.error('[calcsheet] get quotation versions failed:', { id: req.params.id, err: err && err.message });
    res.status(500).json({ error: 'Failed to get quotation versions' });
  }
});

app.delete('/api/calcsheet/quotations/:id/versions/:versionId', async (req, res) => {
  try {
    // Save history is the audit trail for price changes: admins only.
    const user = await requireAdminUser(req, res);
    if (!user) return;
    const ref = db.collection('calcsheet_quotation_versions').doc(req.params.versionId);
    const doc = await ref.get();
    if (!doc.exists || doc.data().quotationId !== req.params.id) {
      return res.status(404).json({ error: 'Version not found' });
    }
    await ref.delete();
    res.json({ success: true });
  } catch (err) {
    console.error('[calcsheet] delete quotation version failed:', { id: req.params.id, versionId: req.params.versionId, err: err && err.message });
    res.status(500).json({ error: 'Failed to delete version' });
  }
});

app.delete('/api/calcsheet/quotations/:id', async (req, res) => {
  try {
    const user = await requireActiveUser(req, res);
    if (!user) return;
    const existing = await db.collection('calcsheet_quotations').doc(req.params.id).get();
    if (existing.exists && isAwardLocked(existing.data())) {
      return res.status(409).json({ error: 'This quotation was awarded, so it can\'t be deleted. Ask an admin to unlock it first.' });
    }
    await db.collection('calcsheet_quotations').doc(req.params.id).delete();
    // Remove version snapshots belonging to the deleted quotation.
    const vsnap = await db.collection('calcsheet_quotation_versions').where('quotationId', '==', req.params.id).get();
    await Promise.all(vsnap.docs.map((d) => d.ref.delete()));
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Failed to delete quotation' }); }
});

// ── Clients (calcsheet alias — now reads/writes the unified `clients` collection) ─

app.get('/api/calcsheet/clients', async (req, res) => {
  try {
    const snap = await db.collection('clients').orderBy('name').get();
    // Spread data first so a stray stored `id` field can't clobber the doc id.
    const clients = snap.docs.map((d) => { const { id: _id, ...data } = d.data(); return { ...data, id: d.id }; });
    res.json({ success: true, clients });
  } catch (err) { res.status(500).json({ error: 'Failed to get clients' }); }
});

// POST/PUT/DELETE under /api/calcsheet/clients are deprecated. The calcsheet UI now
// uses /api/clients directly (see `ClientsPage.tsx` and `CalcsheetClients.tsx` redirect).
// Kept as 410 Gone responses to surface any lingering callers in the logs.
app.post('/api/calcsheet/clients', (req, res) => res.status(410).json({ error: 'Use POST /api/clients' }));
app.put('/api/calcsheet/clients/:id', (req, res) => res.status(410).json({ error: 'Use PUT /api/clients/:id' }));
app.delete('/api/calcsheet/clients/:id', (req, res) => res.status(410).json({ error: 'Use DELETE /api/clients/:id' }));

// ── Labor Presets ─────────────────────────────────────────────────────────────

app.get('/api/calcsheet/presets', async (req, res) => {
  try {
    const snap = await db.collection('calcsheet_presets').orderBy('group').get();
    // Spread data first so a stray stored `id` field can't clobber the doc id.
    const presets = snap.docs.map((d) => { const { id: _id, ...data } = d.data(); return { ...data, id: d.id }; });
    res.json({ success: true, presets });
  } catch (err) { res.status(500).json({ error: 'Failed to get presets' }); }
});

app.post('/api/calcsheet/presets', async (req, res) => {
  try {
    const user = await requireActiveUser(req, res);
    if (!user) return;
    // Strip any client-supplied `id` before storing, and return the Firestore
    // ref.id as the canonical id — otherwise the client's nanoid would clobber
    // ref.id in the response (id BEFORE spread) and get persisted as a stray
    // field, so the created preset's id would NOT match what GET returns
    // (GET strips the field and uses d.id). That mismatch orphaned every
    // manpower `presetId` captured in the same session on the next reload,
    // and made same-session PUT/DELETE hit a non-existent doc id.
    const { id: _ignored, ...data } = req.body || {};
    const ref = await db.collection('calcsheet_presets').add(data);
    res.json({ success: true, preset: { ...data, id: ref.id } });
  } catch (err) { res.status(500).json({ error: 'Failed to create preset' }); }
});

app.put('/api/calcsheet/presets/:id', async (req, res) => {
  try {
    const user = await requireActiveUser(req, res);
    if (!user) return;
    const { id: _ignored, ...patch } = stripDottedKeys(req.body || {});
    await db.collection('calcsheet_presets').doc(req.params.id).update(patch);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Failed to update preset' }); }
});

app.delete('/api/calcsheet/presets/:id', async (req, res) => {
  try {
    const user = await requireActiveUser(req, res);
    if (!user) return;
    await db.collection('calcsheet_presets').doc(req.params.id).delete();
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Failed to delete preset' }); }
});

// ── Scope Library (reusable inclusion bundles) ───────────────────────────────
// Team-shared named sets of general requirements / components / services /
// manpower (+ optional scope/exclusions text) that can be inserted into any
// quotation. Mirrors the presets CRUD. Collection: calcsheet_scope_library.
app.get('/api/calcsheet/scope-library', async (req, res) => {
  try {
    const snap = await db.collection('calcsheet_scope_library').get();
    // Spread data first so a stray stored `id` can't clobber the doc id; sort
    // newest-first in memory (avoids requiring an `updatedAt` field/index on
    // every doc, matching the version-history read pattern).
    const bundles = snap.docs
      .map((d) => { const { id: _id, ...data } = d.data(); return { ...data, id: d.id }; })
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    res.json({ success: true, bundles });
  } catch (err) { res.status(500).json({ error: 'Failed to get scope library' }); }
});

app.post('/api/calcsheet/scope-library', async (req, res) => {
  try {
    const user = await requireActiveUser(req, res);
    if (!user) return;
    // Strip any client-supplied `id`, and stamp attribution + timestamps
    // server-side so the created bundle's id is the canonical Firestore ref.id.
    const { id: _ignored, ...data } = req.body || {};
    const now = new Date().toISOString();
    const doc = {
      ...data,
      createdBy: user.id || null,
      createdByName: user.full_name || user.username || null,
      createdAt: data.createdAt || now,
      updatedAt: now,
    };
    const ref = await db.collection('calcsheet_scope_library').add(doc);
    res.json({ success: true, bundle: { ...doc, id: ref.id } });
  } catch (err) { res.status(500).json({ error: 'Failed to save scope bundle' }); }
});

app.put('/api/calcsheet/scope-library/:id', async (req, res) => {
  try {
    const user = await requireActiveUser(req, res);
    if (!user) return;
    const { id: _ignored, createdBy: _cb, createdByName: _cbn, createdAt: _ca, ...patch } = stripDottedKeys(req.body || {});
    await db.collection('calcsheet_scope_library').doc(req.params.id)
      .update({ ...patch, updatedAt: new Date().toISOString() });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Failed to update scope bundle' }); }
});

app.delete('/api/calcsheet/scope-library/:id', async (req, res) => {
  try {
    const user = await requireActiveUser(req, res);
    if (!user) return;
    await db.collection('calcsheet_scope_library').doc(req.params.id).delete();
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Failed to delete scope bundle' }); }
});

// ── Installation Work calculator — material unit pricing ────────────────────
// Fixed set of material "slots" (pipe/junction-box/conduit-accessory) defined
// in code (src/utils/calcsheet/installationMaterials.ts MATERIAL_SLOTS) — this
// collection only stores the team's brand/unitCost override per slot, doc id
// = slot key (deterministic, no seeding step needed: a slot with no doc here
// just reads back as unpriced).
app.get('/api/calcsheet/install-materials', async (req, res) => {
  try {
    const snap = await db.collection('calcsheet_install_materials').get();
    const prices = {};
    snap.docs.forEach((d) => { prices[d.id] = d.data(); });
    res.json({ success: true, prices });
  } catch (err) { res.status(500).json({ error: 'Failed to get installation material prices' }); }
});

app.put('/api/calcsheet/install-materials/:key', async (req, res) => {
  try {
    const user = await requireActiveUser(req, res);
    if (!user) return;
    const { brand, unitCost } = req.body || {};
    await db.collection('calcsheet_install_materials').doc(req.params.key)
      .set({ brand: brand || null, unitCost: Number(unitCost) || 0 }, { merge: true });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Failed to save installation material price' }); }
});

// ── Project work schedule (Gantt) client branding ────────────────────────────
// When IOCT is the subcontractor, the Gantt (screen + PDF) carries the client's
// / main contractor's logo instead of staying unbranded. One doc per schedule
// projectId (calcsheet or monitoring id), logo stored inline as a small data
// URL (the client resizes it before upload) — direct doc get, no index.
const SCHEDULE_LOGO_MAX_CHARS = 700 * 1024;
const SCHEDULE_LOGO_RE = /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/;

app.get('/api/schedule-branding/:projectId', async (req, res) => {
  try {
    const doc = await db.collection('calcsheet_schedule_branding').doc(String(req.params.projectId)).get();
    res.json({ success: true, branding: doc.exists ? doc.data() : null });
  } catch (err) {
    console.error('Error fetching schedule branding:', err);
    res.status(500).json({ success: false, error: 'Failed to get schedule branding' });
  }
});

app.put('/api/schedule-branding/:projectId', async (req, res) => {
  try {
    const user = await requireActiveUser(req, res);
    if (!user) return;
    const { subcontracted, clientName, logoDataUrl, logoWidth, logoHeight } = req.body || {};
    if (logoDataUrl != null && logoDataUrl !== '') {
      if (typeof logoDataUrl !== 'string' || !SCHEDULE_LOGO_RE.test(logoDataUrl)) {
        return res.status(400).json({ success: false, error: 'Logo must be a PNG or JPEG image' });
      }
      if (logoDataUrl.length > SCHEDULE_LOGO_MAX_CHARS) {
        return res.status(400).json({ success: false, error: 'Logo is too large' });
      }
    }
    const branding = {
      subcontracted: !!subcontracted,
      clientName: typeof clientName === 'string' ? clientName.trim().slice(0, 120) : '',
      logoDataUrl: logoDataUrl || null,
      logoWidth: logoDataUrl ? Math.max(1, Number(logoWidth) || 0) || null : null,
      logoHeight: logoDataUrl ? Math.max(1, Number(logoHeight) || 0) || null : null,
      updatedAt: new Date().toISOString(),
      updatedBy: user.username || user.name || '',
    };
    await db.collection('calcsheet_schedule_branding').doc(String(req.params.projectId)).set(branding);
    res.json({ success: true, branding });
  } catch (err) {
    console.error('Error saving schedule branding:', err);
    res.status(500).json({ success: false, error: 'Failed to save schedule branding' });
  }
});

// Carry a proposal's Gantt branding over to the awarded project (only when the
// awarded project has none yet).
async function copyScheduleBrandingToProject(fromProjectId, toProjectId) {
  const col = db.collection('calcsheet_schedule_branding');
  const [src, dest] = await Promise.all([col.doc(String(fromProjectId)).get(), col.doc(String(toProjectId)).get()]);
  if (!src.exists || dest.exists) return;
  await col.doc(String(toProjectId)).set({ ...src.data(), updatedAt: new Date().toISOString() });
}

// ── Project work schedule (Gantt) tasks ───────────────────────────────────────
// Equality-only filter on projectId, sorted in memory — no composite index
// needed (see project_expenses above for why that matters on this repo's
// deploy pipeline: an index create 409 aborts firestore+functions+hosting).
app.get('/api/schedule-tasks', async (req, res) => {
  try {
    const { projectId } = req.query;
    if (!projectId) return res.status(400).json({ success: false, error: 'projectId is required' });
    const snap = await db.collection('calcsheet_schedule_tasks').where('projectId', '==', String(projectId)).get();
    const tasks = snap.docs.map((d) => { const { id: _id, ...data } = d.data(); return { ...data, id: d.id }; });
    tasks.sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || String(a.startDate || '').localeCompare(String(b.startDate || '')));
    res.json({ success: true, tasks });
  } catch (err) {
    console.error('Error fetching schedule tasks:', err);
    res.status(500).json({ success: false, error: 'Failed to get schedule tasks' });
  }
});

app.post('/api/schedule-tasks', async (req, res) => {
  try {
    const user = await requireActiveUser(req, res);
    if (!user) return;
    const { projectId, name, startDate, endDate } = req.body || {};
    if (!projectId || !name || !startDate || !endDate) {
      return res.status(400).json({ success: false, error: 'projectId, name, startDate, endDate are required' });
    }
    const { id: _ignored, ...body } = req.body;
    const data = stripUndefinedFields({
      ...body,
      progressPct: Number(body.progressPct) || 0,
      order: Number(body.order) || 0,
      isMilestone: !!body.isMilestone,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const ref = await db.collection('calcsheet_schedule_tasks').add(data);
    await syncScheduleProgressToMonitoringProject(data.projectId).catch((e) => console.error('Schedule progress sync failed:', e.message));
    res.json({ success: true, task: { ...data, id: ref.id } });
  } catch (err) {
    console.error('Error creating schedule task:', err);
    res.status(500).json({ success: false, error: 'Failed to create schedule task' });
  }
});

app.put('/api/schedule-tasks/:id', async (req, res) => {
  try {
    const user = await requireActiveUser(req, res);
    if (!user) return;
    const { id: _ignored, ...body } = stripDottedKeys({ ...(req.body || {}) });
    const data = stripUndefinedFields({ ...body, updatedAt: new Date().toISOString() });
    const ref = db.collection('calcsheet_schedule_tasks').doc(req.params.id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ success: false, error: 'Schedule task not found' });
    await ref.update(data);
    await syncScheduleProgressToMonitoringProject(doc.data().projectId).catch((e) => console.error('Schedule progress sync failed:', e.message));
    res.json({ success: true, task: { ...doc.data(), ...data, id: ref.id } });
  } catch (err) {
    console.error('Error updating schedule task:', err);
    res.status(500).json({ success: false, error: 'Failed to update schedule task' });
  }
});

// Write an exact set of task snapshots (keeping their ids) and delete others —
// used by the Gantt's Undo / Redo. Each upserted doc is replaced wholesale, so
// fields added since the snapshot are dropped too. Every task must belong to
// `projectId`.
app.post('/api/schedule-tasks/sync', async (req, res) => {
  try {
    const user = await requireActiveUser(req, res);
    if (!user) return;
    const { projectId, upsert = [], remove = [] } = req.body || {};
    if (!projectId || !Array.isArray(upsert) || !Array.isArray(remove)) {
      return res.status(400).json({ success: false, error: 'projectId, upsert[] and remove[] are required' });
    }
    const pid = String(projectId);
    const idOk = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);
    if (!upsert.every((t) => t && idOk(t.id) && String(t.projectId) === pid) || !remove.every(idOk)) {
      return res.status(400).json({ success: false, error: 'Invalid task ids or project' });
    }
    const col = db.collection('calcsheet_schedule_tasks');
    // Don't let a sync touch another project's tasks.
    const existing = await col.where('projectId', '==', pid).get();
    const mine = new Set(existing.docs.map((d) => d.id));
    const foreign = await Promise.all(upsert.filter((t) => !mine.has(t.id)).map((t) => col.doc(t.id).get()));
    if (foreign.some((d) => d.exists)) return res.status(409).json({ success: false, error: 'A task id belongs to another project' });
    const now = new Date().toISOString();
    const ops = [
      ...upsert.map((t) => (b) => { const { id, ...data } = t; b.set(col.doc(id), stripUndefinedFields({ ...data, projectId: pid, updatedAt: now })); }),
      ...remove.filter((id) => mine.has(id)).map((id) => (b) => b.delete(col.doc(id))),
    ];
    for (let i = 0; i < ops.length; i += 450) {
      const batch = db.batch();
      ops.slice(i, i + 450).forEach((op) => op(batch));
      await batch.commit();
    }
    await syncScheduleProgressToMonitoringProject(pid).catch((e) => console.error('Schedule progress sync failed:', e.message));
    res.json({ success: true });
  } catch (err) {
    console.error('Error syncing schedule tasks:', err);
    res.status(500).json({ success: false, error: 'Failed to sync schedule tasks' });
  }
});

app.delete('/api/schedule-tasks/:id', async (req, res) => {
  try {
    const user = await requireActiveUser(req, res);
    if (!user) return;
    const ref = db.collection('calcsheet_schedule_tasks').doc(req.params.id);
    const doc = await ref.get();
    const projectId = doc.exists ? doc.data().projectId : null;
    await ref.delete();
    if (projectId) await syncScheduleProgressToMonitoringProject(projectId).catch((e) => console.error('Schedule progress sync failed:', e.message));
    res.json({ success: true });
  } catch (err) {
    console.error('Error deleting schedule task:', err);
    res.status(500).json({ success: false, error: 'Failed to delete schedule task' });
  }
});

// ── Gantt schedule version history ───────────────────────────────────────────
// A "version" freezes the whole schedule (all tasks) for a project — a named
// snapshot / baseline. Same collection pattern as calcsheet_quotation_versions.
app.post('/api/schedule-versions', async (req, res) => {
  try {
    const user = await requireActiveUser(req, res);
    if (!user) return;
    const { projectId, label, baseline } = req.body || {};
    if (!projectId) return res.status(400).json({ success: false, error: 'projectId is required' });
    const version = await snapshotScheduleVersion(projectId, label, user.full_name || user.username || null);
    if (baseline === true) {
      await setScheduleBaseline(projectId, version.id);
      version.isBaseline = true;
    }
    res.json({ success: true, version });
  } catch (err) {
    console.error('Error saving schedule version:', err);
    res.status(500).json({ success: false, error: 'Failed to save schedule version' });
  }
});

app.get('/api/schedule-versions', async (req, res) => {
  try {
    const { projectId } = req.query;
    if (!projectId) return res.status(400).json({ success: false, error: 'projectId is required' });
    const snap = await db.collection('calcsheet_schedule_versions').where('projectId', '==', String(projectId)).get();
    // Omit the heavy `tasks` array from the list — restore reads the doc directly.
    const versions = snap.docs.map((dd) => {
      const { id: _i, tasks: _t, ...meta } = dd.data();
      return { ...meta, id: dd.id };
    }).sort((a, b) => String(b.savedAt || '').localeCompare(String(a.savedAt || '')));
    res.json({ success: true, versions });
  } catch (err) {
    console.error('Error fetching schedule versions:', err);
    res.status(500).json({ success: false, error: 'Failed to get schedule versions' });
  }
});

// Full version incl. its task array (the list endpoint strips tasks for weight).
app.get('/api/schedule-versions/:id', async (req, res) => {
  try {
    const doc = await db.collection('calcsheet_schedule_versions').doc(req.params.id).get();
    if (!doc.exists) return res.status(404).json({ success: false, error: 'Version not found' });
    const { id: _i, ...data } = doc.data();
    res.json({ success: true, version: { ...data, id: doc.id } });
  } catch (err) {
    console.error('Error fetching schedule version:', err);
    res.status(500).json({ success: false, error: 'Failed to get schedule version' });
  }
});

// Restore a version: replace the project's current tasks with the snapshot's.
// Non-destructive — snapshots the current state first, so a restore is undoable.
app.post('/api/schedule-versions/:id/restore', async (req, res) => {
  try {
    const user = await requireActiveUser(req, res);
    if (!user) return;
    const vref = db.collection('calcsheet_schedule_versions').doc(req.params.id);
    const vdoc = await vref.get();
    if (!vdoc.exists) return res.status(404).json({ success: false, error: 'Version not found' });
    const v = vdoc.data();
    const projectId = String(v.projectId);
    await snapshotScheduleVersion(projectId, 'Before restore', user.full_name || user.username || null);
    const cur = await db.collection('calcsheet_schedule_tasks').where('projectId', '==', projectId).get();
    const now = new Date().toISOString();
    const batch = db.batch();
    cur.docs.forEach((dd) => batch.delete(dd.ref));
    // Pre-allocate refs and remap predecessor ids (snapshot id → new id).
    const items = (v.tasks || []).map((t) => ({ t, ref: db.collection('calcsheet_schedule_tasks').doc() }));
    const idMap = new Map(items.filter((it) => it.t.id).map((it) => [it.t.id, it.ref.id]));
    items.forEach(({ t, ref }) => {
      const { id: _i, projectId: _p, createdAt: _c, updatedAt: _u, predecessors, parentId, linkTypes, ...rest } = t;
      const remapped = Array.isArray(predecessors) ? predecessors.map((p) => idMap.get(p)).filter(Boolean) : undefined;
      const newParent = parentId ? (idMap.get(parentId) || null) : null;
      // Link type/lag map is keyed by predecessor id — remap its keys too.
      const newLinkTypes = linkTypes && typeof linkTypes === 'object'
        ? Object.fromEntries(Object.entries(linkTypes).filter(([k]) => idMap.has(k)).map(([k, v]) => [idMap.get(k), v]))
        : undefined;
      batch.set(ref, stripUndefinedFields({ ...rest, predecessors: remapped, linkTypes: newLinkTypes, parentId: newParent, projectId, createdAt: now, updatedAt: now }));
    });
    await batch.commit();
    await syncScheduleProgressToMonitoringProject(projectId).catch((e) => console.error('Schedule progress sync failed:', e.message));
    res.json({ success: true });
  } catch (err) {
    console.error('Error restoring schedule version:', err);
    res.status(500).json({ success: false, error: 'Failed to restore schedule version' });
  }
});

// Set (on: true) or clear (on: false) an existing version as the baseline.
app.post('/api/schedule-versions/:id/baseline', async (req, res) => {
  try {
    const user = await requireActiveUser(req, res);
    if (!user) return;
    const vdoc = await db.collection('calcsheet_schedule_versions').doc(req.params.id).get();
    if (!vdoc.exists) return res.status(404).json({ success: false, error: 'Version not found' });
    const on = !(req.body && req.body.on === false);
    await setScheduleBaseline(vdoc.data().projectId, on ? vdoc.id : null);
    res.json({ success: true });
  } catch (err) {
    console.error('Error setting schedule baseline:', err);
    res.status(500).json({ success: false, error: 'Failed to set baseline' });
  }
});

app.delete('/api/schedule-versions/:id', async (req, res) => {
  try {
    const user = await requireActiveUser(req, res);
    if (!user) return;
    const ref = db.collection('calcsheet_schedule_versions').doc(req.params.id);
    const doc = await ref.get();
    if (!doc.exists) return res.json({ success: true });
    // The baseline is what progress is measured against, and a saved version
    // is someone's restore point: an admin removes those; staff remove their own.
    if (!isAdminRole(user)) {
      const version = doc.data() || {};
      const mine = version.savedBy && [user.full_name, user.username].filter(Boolean).includes(version.savedBy);
      if (version.isBaseline || !mine) {
        return res.status(403).json({ success: false, error: 'Only an admin can delete the baseline or a version someone else saved' });
      }
    }
    await ref.delete();
    res.json({ success: true });
  } catch (err) {
    console.error('Error deleting schedule version:', err);
    res.status(500).json({ success: false, error: 'Failed to delete schedule version' });
  }
});

// ── Calcsheet settings (default job titles, etc.) ────────────────────────────
app.get('/api/calcsheet/settings', async (req, res) => {
  try {
    const doc = await db.collection('calcsheet_meta').doc('settings').get();
    res.json({ success: true, settings: doc.exists ? doc.data() : {} });
  } catch (err) { res.status(500).json({ error: 'Failed to get settings' }); }
});

app.put('/api/calcsheet/settings', async (req, res) => {
  try {
    const user = await requireAdminUser(req, res);
    if (!user) return;
    await db.collection('calcsheet_meta').doc('settings').set(stripDottedKeys(req.body || {}), { merge: true });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Failed to save settings' }); }
});

// ── Sequence counter (for quotation code generation) ─────────────────────────
// The next sequence is always derived from the actual project codes — never
// trust the `calcsheet_meta/seq` doc as the source of truth. Historical reason:
// legacy bulk imports (and manual code re-assignments) wrote codes directly to
// `calcsheet_projects` without updating the meta counter, so the counter drifted
// far behind the real data (e.g. counter at 7, actual max at 036). Computing
// from data on every request keeps the next number correct regardless of how
// codes get into the system.

// Helper: parse the 3-digit SEQ portion of PCS{YYMM}{SEQ}-{CLI}-{REV} codes
// across all calcsheet projects and return the next global sequence number.
async function computeNextProjectSeq() {
  const snap = await db.collection('calcsheet_projects').get();
  let max = 0;
  for (const d of snap.docs) {
    const code = (d.data() || {}).code || '';
    const m = String(code).match(/^PCS\d{4}(\d{3})-/);
    if (m) {
      const n = parseInt(m[1], 10);
      if (n > max) max = n;
    }
  }
  return max + 1;
}

app.get('/api/calcsheet/seq', async (req, res) => {
  try {
    const next = await computeNextProjectSeq();
    res.json({ success: true, seq: next });
  } catch (err) {
    console.error('[calcsheet] get seq failed:', err);
    res.status(500).json({ error: 'Failed to get seq' });
  }
});

// Use a Firestore transaction to atomically read-and-increment the sequence
// counter, preventing race conditions when multiple users create projects
// simultaneously. The meta doc is the source of truth; the data-scan
// fallback bootstraps the counter if the doc doesn't exist yet.
async function incrementProjectSeq() {
  const metaRef = db.collection('calcsheet_meta').doc('seq');
  let next = 0;
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(metaRef);
    if (snap.exists) {
      const current = (snap.data() || {}).value;
      next = (typeof current === 'number' && current > 0) ? current + 1 : 1;
    } else {
      // Bootstrap: scan all existing project codes to catch up
      next = await computeNextProjectSeq();
    }
    tx.set(metaRef, { value: next, updatedAt: new Date().toISOString() });
  });
  return next;
}

app.post('/api/calcsheet/seq/increment', async (req, res) => {
  try {
    const user = await requireActiveUser(req, res);
    if (!user) return;
    // Each call uses up a project number for good, so a person gets a sensible hourly allowance.
    const budget = await loginThrottle.hit('counter', String(user.id));
    if (budget.locked) return res.status(429).json({ error: tooManyAttempts(budget.retryAfterMs) });
    const next = await incrementProjectSeq();
    res.json({ success: true, seq: next });
  } catch (err) {
    console.error('[calcsheet] increment seq failed:', err);
    res.status(500).json({ error: 'Failed to increment seq' });
  }
});

// ── Legacy import (bulk-import historical calcsheets as formulaVersion='legacy') ─

app.post('/api/calcsheet/import/legacy', async (req, res) => {
  try {
    // Imports create and (with mode=overwrite) replace whole projects: admins only.
    const user = await requireAdminUser(req, res);
    if (!user) return;
    const mode = (req.query.mode || 'skip').toString(); // 'skip' | 'overwrite'
    const { project: rawProject, quotations: rawQuotations, client } = req.body || {};
    // Never import the award lock or the Project List link: those are set only
    // by /award and sync-main, after the import.
    const project = rawProject && typeof rawProject === 'object' ? stripDottedKeys({ ...rawProject }) : rawProject;
    if (project && typeof project === 'object') {
      CALCSHEET_SERVER_FIELDS.forEach((k) => { delete project[k]; });
      Object.keys(project).filter(isMainProjectField).forEach((k) => { delete project[k]; });
      delete project.id;
    }
    const quotations = Array.isArray(rawQuotations)
      ? rawQuotations.map((q) => {
        const clean = stripDottedKeys({ ...(q || {}) });
        AWARD_LOCK_FIELDS.forEach((k) => { delete clean[k]; });
        delete clean.id;
        return clean;
      })
      : rawQuotations;
    if (!project || !project.code) {
      return res.status(400).json({ error: 'project.code is required' });
    }
    if (!Array.isArray(quotations)) {
      return res.status(400).json({ error: 'quotations[] is required' });
    }

    const now = new Date().toISOString();
    const warnings = [];

    // Optional: upsert a client matched by code into the unified `clients` collection.
    // The UI payload now sends the new schema: { code, name, address, paymentTerms, contacts: [...] }.
    let resolvedCustomerId = project.customerId || null;
    if (client && client.code) {
      const existing = await db.collection('clients').where('code', '==', client.code).limit(1).get();
      if (existing.empty) {
        // Normalize the contacts array (ensure ids, ensure one primary)
        const contacts = Array.isArray(client.contacts) ? client.contacts.map((c) => ({
          id: c.id || Math.random().toString(36).slice(2, 10),
          name: (c.name || '').trim(),
          position: c.position || '',
          email: c.email || '',
          phone: c.phone || '',
          gender: c.gender || '',
          isPrimary: !!c.isPrimary,
          notes: c.notes || '',
        })) : [];
        if (contacts.length > 0 && !contacts.some((c) => c.isPrimary)) contacts[0].isPrimary = true;
        const newClient = {
          code: (client.code || '').toUpperCase().slice(0, 4),
          name: (client.name || '').trim(),
          address: client.address || '',
          paymentTerms: client.paymentTerms || '',
          am: client.am || '',
          contacts,
          createdAt: now,
          updatedAt: now,
        };
        const ref = await db.collection('clients').add(newClient);
        resolvedCustomerId = ref.id;
        warnings.push(`Created new client ${client.code} (${client.name})`);
      } else {
        resolvedCustomerId = existing.docs[0].id;
      }
    }

    // Idempotency: look up existing project by code
    const projSnap = await db.collection('calcsheet_projects').where('code', '==', project.code).limit(1).get();
    let projectId = null;
    let action = '';

    if (!projSnap.empty) {
      if (mode === 'skip') {
        return res.status(409).json({
          error: `Project ${project.code} already exists. Re-run with mode=overwrite to replace.`,
          existingProjectId: projSnap.docs[0].id,
        });
      }
      // overwrite: delete existing project + its quotations, then recreate
      const oldId = projSnap.docs[0].id;
      const oldQs = await db.collection('calcsheet_quotations').where('projectId', '==', oldId).get();
      if (projSnap.docs[0].data().awarded || oldQs.docs.some((d) => isAwardLocked(d.data()))) {
        return res.status(409).json({ error: `Project ${project.code} was awarded; unaward it before re-importing.` });
      }
      const delBatch = db.batch();
      oldQs.docs.forEach((d) => delBatch.delete(d.ref));
      delBatch.delete(projSnap.docs[0].ref);
      await delBatch.commit();
      action = 'overwritten';
    } else {
      action = 'created';
    }

    // Create project
    const projectData = {
      ...project,
      customerId: resolvedCustomerId,
      createdAt: now,
      updatedAt: now,
    };
    const projRef = await db.collection('calcsheet_projects').add(projectData);
    projectId = projRef.id;

    // Create quotations
    const createdQuotations = [];
    for (const q of quotations) {
      const data = {
        ...q,
        projectId,
        formulaVersion: 'legacy',
        createdAt: now,
        updatedAt: now,
      };
      const ref = await db.collection('calcsheet_quotations').add(data);
      createdQuotations.push({ id: ref.id, kind: q.kind, revision: q.revision });
    }

    // Audit log
    await db.collection('calcsheet_import_audit').add({
      action,
      mode,
      projectCode: project.code,
      projectId,
      sourceFile: (quotations[0] && quotations[0].importedFrom && quotations[0].importedFrom.sourceFile) || null,
      originalCode: (quotations[0] && quotations[0].importedFrom && quotations[0].importedFrom.originalCode) || null,
      quotationCount: createdQuotations.length,
      warnings,
      importedAt: now,
      importedBy: user.email || user.uid || null,
    });

    res.json({
      success: true,
      action,
      projectId,
      project: { id: projectId, ...projectData },
      quotations: createdQuotations,
      warnings,
    });
  } catch (err) {
    console.error('Legacy import error:', err);
    res.status(500).json({ error: 'Failed to import legacy calcsheet' });
  }
});

app.get('/api/calcsheet/import/audit', async (req, res) => {
  try {
    const snap = await db.collection('calcsheet_import_audit').orderBy('importedAt', 'desc').limit(100).get();
    const audit = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    res.json({ success: true, audit });
  } catch (err) { res.status(500).json({ error: 'Failed to get audit log' }); }
});

// ========== HEALTH CHECK ==========
app.get('/api/health', (req, res) => {
  res.json({ status: 'OK', database: 'Firebase Firestore', timestamp: new Date().toISOString() });
});

// ========== STATIC FILES & SPA ROUTING ==========
// ========== INVOICE / COLLECTIONS ROUTES ==========
app.use('/api/finance-evidence', require('./server/financeEvidenceRouter').createFinanceEvidenceRouter({ db, requireActiveUser }));
// Recurring expenses: templates + a confirm-to-post tray (admins). See server/recurringExpenses.js.
app.use('/api/recurring-expenses', require('./server/recurringExpenses').createRecurringExpensesRouter({ db, requireActiveUser }));


app.get('/api/invoices', async (req, res) => {
  const { project_id } = req.query;
  try {
    let query = db.collection('invoices').orderBy('invoice_date', 'desc');
    if (project_id) query = db.collection('invoices').where('project_id', '==', String(project_id)).orderBy('invoice_date', 'desc');
    const snap = await query.get();
    res.json(snap.docs.map(d => ({ ...d.data(), id: d.id })));
  } catch (err) {
    console.error('Error fetching invoices:', err);
    res.status(500).json({ error: 'Failed to fetch invoices' });
  }
});

app.post('/api/invoices', async (req, res) => {
  const user = await requireActiveUser(req, res);
  if (!user) return;
  try {
    const data = stripUndefinedFields(stripDottedKeys({ ...req.body }));
    delete data.id;
    data.created_at = filedAt(req.body && req.body.created_at);
    data.updated_at = new Date().toISOString();
    const ref = await db.collection('invoices').add(data);
    res.json({ ...data, id: ref.id });
  } catch (err) {
    console.error('Error creating invoice:', err);
    res.status(500).json({ error: 'Failed to create invoice' });
  }
});

app.put('/api/invoices/:id', async (req, res) => {
  const user = await requireActiveUser(req, res);
  if (!user) return;
  const { id } = req.params;
  try {
    const data = stripUndefinedFields(stripDottedKeys({ ...req.body }));
    delete data.id;
    data.updated_at = new Date().toISOString();
    const ref = db.collection('invoices').doc(id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Invoice not found' });
    await ref.update(data);
    res.json({ message: 'Invoice updated' });
  } catch (err) {
    console.error('Error updating invoice:', err);
    res.status(500).json({ error: 'Failed to update invoice' });
  }
});

app.delete('/api/invoices/:id', async (req, res) => {
  const user = await requireActiveUser(req, res);
  if (!user) return;
  const { id } = req.params;
  try {
    const ref = db.collection('invoices').doc(id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Invoice not found' });
    await ref.delete();
    res.json({ success: true });
  } catch (err) {
    console.error('Error deleting invoice:', err);
    res.status(500).json({ error: 'Failed to delete invoice' });
  }
});

// ========== SERVICE REPORTS ==========
app.get('/api/service-reports', async (req, res) => {
  const { project_id } = req.query;
  try {
    let query = db.collection('service_reports').orderBy('created_at', 'desc').limit(100);
    if (project_id) {
      query = db.collection('service_reports')
        .where('project_id', '==', String(project_id))
        .orderBy('created_at', 'desc')
        .limit(100);
    }
    const snap = await query.get();
    res.json(snap.docs.map(d => ({ ...d.data(), id: d.id })));
  } catch (err) {
    console.error('Error fetching service reports:', err);
    res.status(500).json({ error: 'Failed to fetch service reports' });
  }
});

app.post('/api/service-reports', async (req, res) => {
  const user = await requireActiveUser(req, res);
  if (!user) return;
  try {
    const data = stripUndefinedFields(stripDottedKeys({ ...req.body }));
    delete data.id;
    // Who filed it and when are stamped here, never taken from the client.
    data.created_by = String(user.id);
    data.created_by_name = user.full_name || user.username || null;
    data.created_at = filedAt(req.body && req.body.created_at);
    data.updated_at = new Date().toISOString();
    const ref = await db.collection('service_reports').add(data);
    res.json({ ...data, id: ref.id });
  } catch (err) {
    console.error('Error creating service report:', err);
    res.status(500).json({ error: 'Failed to create service report' });
  }
});

app.put('/api/service-reports/:id', async (req, res) => {
  const user = await requireActiveUser(req, res);
  if (!user) return;
  const { id } = req.params;
  try {
    const data = stripUndefinedFields(stripDottedKeys({ ...req.body }));
    delete data.id;
    delete data.created_by; delete data.created_by_name; delete data.created_at;
    data.updated_at = new Date().toISOString();
    const ref = db.collection('service_reports').doc(id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Service report not found' });
    if (!canManageFiledRecord(user, doc.data().created_by)) {
      return res.status(403).json({ error: 'Only the person who filed this, or an admin, can change it' });
    }
    await ref.update(data);
    res.json({ ...doc.data(), ...data, id: ref.id });
  } catch (err) {
    console.error('Error updating service report:', err);
    res.status(500).json({ error: 'Failed to update service report' });
  }
});

app.delete('/api/service-reports/:id', async (req, res) => {
  const user = await requireActiveUser(req, res);
  if (!user) return;
  const { id } = req.params;
  try {
    const ref = db.collection('service_reports').doc(id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Service report not found' });
    // Only whoever filed it (or an admin) may delete it; older records that
    // predate created_by can be deleted by an admin.
    if (!canManageFiledRecord(user, doc.data().created_by)) {
      return res.status(403).json({ error: 'Only the person who filed this, or an admin, can delete it' });
    }
    await ref.delete();
    res.json({ success: true });
  } catch (err) {
    console.error('Error deleting service report:', err);
    res.status(500).json({ error: 'Failed to delete service report' });
  }
});

// ========== PROGRESS REPORTS (saved WBS snapshots) ==========
// Filter by project_id with an in-memory sort (no composite index required —
// same pattern as calcsheet_quotation_versions).
app.get('/api/progress-reports', async (req, res) => {
  const { project_id } = req.query;
  try {
    let snap;
    if (project_id) {
      snap = await db.collection('progress_reports')
        .where('project_id', '==', String(project_id))
        .limit(200)
        .get();
    } else {
      snap = await db.collection('progress_reports').orderBy('created_at', 'desc').limit(200).get();
    }
    const rows = snap.docs.map(d => ({ ...d.data(), id: d.id }));
    rows.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
    res.json(rows);
  } catch (err) {
    console.error('Error fetching progress reports:', err);
    res.status(500).json({ error: 'Failed to fetch progress reports' });
  }
});

app.post('/api/progress-reports', async (req, res) => {
  const user = await requireActiveUser(req, res);
  if (!user) return;
  try {
    const data = stripUndefinedFields(stripDottedKeys({ ...req.body }));
    delete data.id;
    // Who filed it and when are stamped here, never taken from the client.
    data.created_by = String(user.id);
    data.created_by_name = user.full_name || user.username || null;
    data.created_at = filedAt(req.body && req.body.created_at);
    data.updated_at = new Date().toISOString();
    const ref = await db.collection('progress_reports').add(data);
    res.json({ ...data, id: ref.id });
  } catch (err) {
    console.error('Error creating progress report:', err);
    res.status(500).json({ error: 'Failed to create progress report' });
  }
});

app.put('/api/progress-reports/:id', async (req, res) => {
  const user = await requireActiveUser(req, res);
  if (!user) return;
  const { id } = req.params;
  try {
    const data = stripUndefinedFields(stripDottedKeys({ ...req.body }));
    delete data.id;
    delete data.created_by; delete data.created_by_name; delete data.created_at;
    data.updated_at = new Date().toISOString();
    const ref = db.collection('progress_reports').doc(id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Progress report not found' });
    if (!canManageFiledRecord(user, doc.data().created_by)) {
      return res.status(403).json({ error: 'Only the person who filed this, or an admin, can change it' });
    }
    await ref.update(data);
    res.json({ ...doc.data(), ...data, id: ref.id });
  } catch (err) {
    console.error('Error updating progress report:', err);
    res.status(500).json({ error: 'Failed to update progress report' });
  }
});

app.delete('/api/progress-reports/:id', async (req, res) => {
  const user = await requireActiveUser(req, res);
  if (!user) return;
  const { id } = req.params;
  try {
    const ref = db.collection('progress_reports').doc(id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Progress report not found' });
    // Only whoever filed it (or an admin) may delete it; older records that
    // predate created_by can be deleted by an admin.
    if (!canManageFiledRecord(user, doc.data().created_by)) {
      return res.status(403).json({ error: 'Only the person who filed this, or an admin, can delete it' });
    }
    await ref.delete();
    res.json({ success: true });
  } catch (err) {
    console.error('Error deleting progress report:', err);
    res.status(500).json({ error: 'Failed to delete progress report' });
  }
});

// ========== COMPLETION CERTIFICATES ==========
// Filter by project_id with an in-memory sort (no composite index required).
app.get('/api/completion-certificates', async (req, res) => {
  const { project_id } = req.query;
  try {
    let snap;
    if (project_id) {
      snap = await db.collection('completion_certificates')
        .where('project_id', '==', String(project_id))
        .limit(200)
        .get();
    } else {
      snap = await db.collection('completion_certificates').orderBy('created_at', 'desc').limit(200).get();
    }
    const rows = snap.docs.map(d => ({ ...d.data(), id: d.id }));
    rows.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
    res.json(rows);
  } catch (err) {
    console.error('Error fetching completion certificates:', err);
    res.status(500).json({ error: 'Failed to fetch completion certificates' });
  }
});

app.post('/api/completion-certificates', async (req, res) => {
  const user = await requireActiveUser(req, res);
  if (!user) return;
  try {
    const data = stripUndefinedFields(stripDottedKeys({ ...req.body }));
    delete data.id;
    // Who filed it and when are stamped here, never taken from the client.
    data.created_by = String(user.id);
    data.created_by_name = user.full_name || user.username || null;
    data.created_at = filedAt(req.body && req.body.created_at);
    data.updated_at = new Date().toISOString();
    const ref = await db.collection('completion_certificates').add(data);
    res.json({ ...data, id: ref.id });
  } catch (err) {
    console.error('Error creating completion certificate:', err);
    res.status(500).json({ error: 'Failed to create completion certificate' });
  }
});

app.put('/api/completion-certificates/:id', async (req, res) => {
  const user = await requireActiveUser(req, res);
  if (!user) return;
  const { id } = req.params;
  try {
    const data = stripUndefinedFields(stripDottedKeys({ ...req.body }));
    delete data.id;
    delete data.created_by; delete data.created_by_name; delete data.created_at;
    data.updated_at = new Date().toISOString();
    const ref = db.collection('completion_certificates').doc(id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Completion certificate not found' });
    if (!canManageFiledRecord(user, doc.data().created_by)) {
      return res.status(403).json({ error: 'Only the person who filed this, or an admin, can change it' });
    }
    await ref.update(data);
    res.json({ ...doc.data(), ...data, id: ref.id });
  } catch (err) {
    console.error('Error updating completion certificate:', err);
    res.status(500).json({ error: 'Failed to update completion certificate' });
  }
});

app.delete('/api/completion-certificates/:id', async (req, res) => {
  const user = await requireActiveUser(req, res);
  if (!user) return;
  const { id } = req.params;
  try {
    const ref = db.collection('completion_certificates').doc(id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Completion certificate not found' });
    // Only whoever filed it (or an admin) may delete it; older records that
    // predate created_by can be deleted by an admin.
    if (!canManageFiledRecord(user, doc.data().created_by)) {
      return res.status(403).json({ error: 'Only the person who filed this, or an admin, can delete it' });
    }
    await ref.delete();
    res.json({ success: true });
  } catch (err) {
    console.error('Error deleting completion certificate:', err);
    res.status(500).json({ error: 'Failed to delete completion certificate' });
  }
});

// ─── DTR Aggregation (for payroll auto-populate) ────────────────────────────
app.get('/api/dtr/aggregate', async (req, res) => {
  const user = await requirePayrollAccess(req, res); if (!user) return;
  const { periodStart, periodEnd } = req.query;
  if (!periodStart || !periodEnd) return res.status(400).json({ error: 'periodStart and periodEnd required' });
  try {
    // Fetch all DTR entries within the date range
    const snap = await db.collection('dtr_entries')
      .where('entryDate', '>=', periodStart)
      .where('entryDate', '<=', periodEnd)
      .get();

    // Group by employeeId and aggregate
    const byEmployee = {};
    snap.docs.forEach(d => {
      const entry = d.data();
      const eid = entry.employeeId;
      if (!byEmployee[eid]) {
        byEmployee[eid] = {
          employeeId: eid,
          workingDays: 0,
          regularHours: 0,
          overtimeHours: 0,
          nightDiffHours: 0,
          tardinessMinutes: 0,
          regularHolidayDays: 0,
          specialHolidayDays: 0,
          restDayOTHours: 0,
          regularHolidayOTHours: 0,
          regularHolidayRestDayDays: 0,
          specialHolidayRestDayDays: 0,
          regularHolidayRestDayOTHours: 0,
          specialHolidayRestDayOTHours: 0,
        };
      }
      const agg = byEmployee[eid];
      if (!entry.isAbsent) {
        // No inputted hours = no pay. A REGULAR day only counts as a working day
        // when hours were actually recorded (computed from time-in/out on save, or
        // entered manually for paid leave). A blank day earns nothing.
        const hasHours = (Number(entry.regularHours) || 0) > 0;
        if (entry.dayType === 'REGULAR') { if (hasHours) agg.workingDays++; }
        else if (entry.dayType === 'REST_DAY') { /* rest day doesn't count as working day unless OT */ }
        else if (entry.dayType === 'REGULAR_HOLIDAY') agg.regularHolidayDays++;
        else if (entry.dayType === 'SPECIAL_HOLIDAY') agg.specialHolidayDays++;
        else if (entry.dayType === 'DOUBLE_HOLIDAY') { agg.regularHolidayDays++; agg.specialHolidayDays++; }
      }
      agg.regularHours += Number(entry.regularHours) || 0;
      agg.overtimeHours += Number(entry.overtimeHours) || 0;
      agg.nightDiffHours += Number(entry.nightDiffHours) || 0;
      agg.tardinessMinutes += Number(entry.tardinessMinutes) || 0;
    });

    // Look up submitter names for each DTR employeeId (user account). Batch the
    // reads in parallel instead of awaiting one doc at a time (was O(n) serial).
    const submitterIds = Object.keys(byEmployee);
    const submitters = {};
    try {
      const userDocs = await Promise.all(
        submitterIds.map((uid) => db.collection('users').doc(uid).get().catch(() => null)),
      );
      submitterIds.forEach((uid, i) => {
        const uDoc = userDocs[i];
        const u = uDoc && uDoc.exists ? uDoc.data() : null;
        submitters[uid] = (u && (u.full_name || u.username)) || uid;
      });
    } catch (e) {
      console.error('GET /api/dtr/aggregate submitter lookup error:', e);
      submitterIds.forEach((uid) => { submitters[uid] = submitters[uid] || uid; });
    }

    res.json({ success: true, aggregates: byEmployee, submitters });
  } catch (err) {
    console.error('GET /api/dtr/aggregate error:', err);
    res.status(500).json({ error: 'Failed to aggregate DTR entries' });
  }
});

// ─── DTR Entries ────────────────────────────────────────────────────────────
app.get('/api/dtr', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user || !isActiveUser(user)) return res.status(401).json({ error: 'Unauthorized' });
  const { employeeId } = req.query;
  if (!employeeId) return res.status(400).json({ error: 'employeeId query parameter required' });
  // Non-admin users can only query their own entries
  const isAdmin = user.role === 'superadmin' || user.role === 'admin';
  if (!isAdmin && String(employeeId) !== String(user.id)) return res.status(403).json({ error: 'Forbidden' });
  try {
    const snap = await db.collection('dtr_entries').where('employeeId', '==', employeeId).get();
    const entries = snap.docs.map(d => ({ ...d.data(), id: d.id }));
    res.json(entries);
  } catch (e) {
    console.error('GET /api/dtr error:', e);
    res.status(500).json({ error: 'Failed to fetch DTR entries' });
  }
});

// Normalize a clock-in/out GPS fix to { lat, lng, accuracy } numbers, or null.
function sanitizeLocation(loc) {
  if (!loc || typeof loc !== 'object') return null;
  const lat = Number(loc.lat);
  const lng = Number(loc.lng);
  const accuracy = Number(loc.accuracy);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return { lat, lng, accuracy: Number.isFinite(accuracy) ? accuracy : null };
}

// True when an employee's DTR date sits inside a PAID payroll period. Mirrors the
// employee-portal paid-date lock (isPaidDate) so the server enforces it too — an
// employee must not be able to edit/create a punch after that period is paid.
async function isDtrDateLocked(employeeId, entryDate) {
  const date = String(entryDate || '').slice(0, 10);
  if (!employeeId || !date) return false;
  const runs = await db.collection('payroll_runs').where('status', '==', 'PAID').get();
  let slipIds = null;
  for (const run of runs.docs) {
    const d = run.data();
    const start = String(d.periodStart || '').slice(0, 10);
    const end = String(d.periodEnd || '').slice(0, 10);
    if (!start || !end || date < start || date > end) continue;
    // Confirm this employee was actually included in the paid run.
    slipIds = slipIds || await payslipIdsForUser(employeeId);
    for (const slipId of slipIds) {
      const slip = await run.ref.collection('payslips').doc(slipId).get();
      if (slip.exists) return true;
    }
  }
  return false;
}

// DTR numbers feed payroll directly (overtime, holiday and night pay, the
// tardiness deduction), so the server checks them instead of trusting the
// form: whole known day types, finite non-negative hours that fit in a day,
// and — for non-admins — holiday day types only on dates in payroll_holidays.
const DTR_DAY_TYPES = new Set(['REGULAR', 'REST_DAY', 'SPECIAL_HOLIDAY', 'REGULAR_HOLIDAY', 'DOUBLE_HOLIDAY']);
const DTR_EDITABLE_FIELDS = ['entryDate', 'timeIn', 'timeOut', 'dayType', 'regularHours', 'overtimeHours', 'nightDiffHours',
  'isAbsent', 'tardinessMinutes', 'remarks', 'projectId', 'projectName', 'clockInLocation', 'clockOutLocation'];
async function vetDtrFields(fields, { isAdmin }) {
  const out = {};
  for (const key of DTR_EDITABLE_FIELDS) if (key in fields) out[key] = fields[key];
  if ('entryDate' in out && (typeof out.entryDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(out.entryDate))) return { error: 'entryDate must be YYYY-MM-DD' };
  if ('dayType' in out && !DTR_DAY_TYPES.has(out.dayType)) return { error: 'Unknown day type' };
  if ('projectId' in out) {
    if (out.projectId === null || out.projectId === undefined || out.projectId === '') out.projectId = null;
    else if (!/^[A-Za-z0-9_-]{1,120}$/.test(String(out.projectId))) return { error: 'Invalid projectId' };
    else out.projectId = String(out.projectId);
  }
  const limits = { regularHours: 24, overtimeHours: 24, nightDiffHours: 24, tardinessMinutes: 24 * 60 };
  for (const [key, max] of Object.entries(limits)) {
    if (!(key in out)) continue;
    const n = out[key] === '' || out[key] === null || out[key] === undefined ? 0 : Number(out[key]);
    if (!Number.isFinite(n) || n < 0 || n > max) return { error: `${key} must be between 0 and ${max}` };
    out[key] = n;
  }
  if ((Number(out.regularHours) || 0) + (Number(out.overtimeHours) || 0) > 24) return { error: 'Regular plus overtime hours cannot exceed 24' };
  for (const key of ['timeIn', 'timeOut', 'remarks', 'projectName']) {
    if (key in out) out[key] = String(out[key] ?? '').slice(0, key === 'remarks' ? 1000 : 200);
  }
  if ('isAbsent' in out) out.isAbsent = !!out.isAbsent;
  if ('clockInLocation' in out) out.clockInLocation = sanitizeLocation(out.clockInLocation);
  if ('clockOutLocation' in out) out.clockOutLocation = sanitizeLocation(out.clockOutLocation);
  return { fields: out, isAdmin };
}
// A holiday day type must match the calendar: a regular-holiday claim needs a
// regular holiday that day, a double holiday needs two entries, and a special
// holiday needs any entry. Returns an error message or null.
async function holidayDayTypeProblem(date, dayType) {
  if (!/HOLIDAY/.test(String(dayType))) return null;
  const snap = await db.collection('payroll_holidays').where('date', '==', String(date)).get();
  const types = snap.docs.map((d) => String((d.data() || {}).type || '').toUpperCase());
  const notInCalendar = `${date} is not in the holiday calendar; ask an admin to add it or use another day type.`;
  if (!types.length) return notInCalendar;
  const regular = types.filter((t) => t.startsWith('REGULAR')).length;
  if (dayType === 'REGULAR_HOLIDAY' && !regular) return `${date} is a special holiday in the calendar, not a regular one.`;
  if (dayType === 'DOUBLE_HOLIDAY' && types.length < 2 && !types.some((t) => t.includes('DOUBLE'))) {
    return `${date} is not a double holiday in the calendar.`;
  }
  return null;
}
// Ids become part of a document id and of equality queries, so they must be
// plain strings (an array or object would slip past both).
const isPlainId = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(v);

app.post('/api/dtr', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user || !isActiveUser(user)) return res.status(401).json({ error: 'Unauthorized' });
  const { employeeId, entryDate, timeIn, timeOut, dayType, regularHours, overtimeHours, nightDiffHours, isAbsent, tardinessMinutes, remarks, clockInLocation, clockOutLocation, projectId, projectName } = req.body;
  if (!employeeId || !entryDate || !dayType) return res.status(400).json({ error: 'employeeId, entryDate, and dayType are required' });
  if (!isPlainId(employeeId) || typeof entryDate !== 'string' || typeof dayType !== 'string') {
    return res.status(400).json({ error: 'employeeId, entryDate and dayType must be plain text' });
  }
  if (projectId !== undefined && projectId !== null && projectId !== '' && !isPlainId(String(projectId))) {
    return res.status(400).json({ error: 'Invalid projectId' });
  }
  // Non-admin users can only create entries for themselves
  const isAdmin = user.role === 'superadmin' || user.role === 'admin';
  if (!isAdmin && String(employeeId) !== String(user.id)) return res.status(403).json({ error: 'Forbidden' });
  // Employees can't create a punch inside an already-paid period (admins may correct).
  if (!isAdmin && await isDtrDateLocked(employeeId, entryDate)) {
    return res.status(409).json({ error: 'This date is in a paid payroll period and is locked.' });
  }
  // Duplicate check
  const existing = await db.collection('dtr_entries')
    .where('employeeId', '==', employeeId)
    .where('entryDate', '==', entryDate)
    .get();
  if (!existing.empty) return res.status(409).json({ error: `DTR entry already exists for ${entryDate}. Load and edit it instead.` });
  const vetted = await vetDtrFields({ entryDate, timeIn, timeOut, dayType, regularHours, overtimeHours, nightDiffHours, isAbsent, tardinessMinutes, remarks, projectName, clockInLocation, clockOutLocation }, { isAdmin });
  if (vetted.error) return res.status(400).json({ error: vetted.error });
  if (!isAdmin) {
    const holidayProblem = await holidayDayTypeProblem(entryDate, dayType);
    if (holidayProblem) return res.status(400).json({ error: holidayProblem });
  }
  try {
    const v = vetted.fields;
    const entry = {
      employeeId,
      entryDate,
      timeIn: v.timeIn || '',
      timeOut: v.timeOut || '',
      dayType,
      regularHours: v.regularHours || 0,
      overtimeHours: v.overtimeHours || 0,
      nightDiffHours: v.nightDiffHours || 0,
      isAbsent: !!isAbsent,
      tardinessMinutes: v.tardinessMinutes || 0,
      remarks: v.remarks || '',
      projectId: projectId ? String(projectId) : null,
      projectName: v.projectName || null,
      clockInLocation: v.clockInLocation,
      clockOutLocation: v.clockOutLocation,
      submittedAt: new Date().toISOString(),
    };
    // One document per person per day: the id is fixed, so two requests at the
    // same moment can't both create an entry (the query above covers entries
    // made before ids were fixed).
    const ref = db.collection('dtr_entries').doc(`${employeeId}_${entryDate}`);
    try {
      await ref.create(entry);
    } catch (e) {
      if (!e || (e.code !== 6 && e.code !== 'already-exists')) throw e;
      // The fixed id is taken. If that entry was since moved to another date
      // by an edit, this date is free: store under a generated id instead.
      const holder = await ref.get();
      if (!holder.exists || (holder.data() || {}).entryDate === entryDate) {
        return res.status(409).json({ error: `DTR entry already exists for ${entryDate}. Load and edit it instead.` });
      }
      const added = await db.collection('dtr_entries').add(entry);
      return res.status(201).json({ ...entry, id: added.id });
    }
    res.status(201).json({ ...entry, id: ref.id });
  } catch (e) {
    console.error('POST /api/dtr error:', e);
    res.status(500).json({ error: 'Failed to create DTR entry' });
  }
});

app.put('/api/dtr/:id', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user || !isActiveUser(user)) return res.status(401).json({ error: 'Unauthorized' });
  const { id } = req.params;
  try {
    const docRef = db.collection('dtr_entries').doc(id);
    const doc = await docRef.get();
    if (!doc.exists) return res.status(404).json({ error: 'DTR entry not found' });
    const data = doc.data();
    const isAdmin = user.role === 'superadmin' || user.role === 'admin';
    if (!isAdmin && String(data.employeeId) !== String(user.id)) return res.status(403).json({ error: 'Forbidden' });
    // Locked once the covering payroll period is paid (admins may still correct).
    if (!isAdmin && await isDtrDateLocked(data.employeeId, data.entryDate)) {
      return res.status(409).json({ error: 'This date is in a paid payroll period and is locked.' });
    }
    // Only known fields, checked like a new entry (locations are sanitised there too).
    const vetted = await vetDtrFields(req.body || {}, { isAdmin });
    if (vetted.error) return res.status(400).json({ error: vetted.error });
    const updates = vetted.fields;
    const merged = { ...data, ...updates };
    if ((Number(merged.regularHours) || 0) + (Number(merged.overtimeHours) || 0) > 24) {
      return res.status(400).json({ error: 'Regular plus overtime hours cannot exceed 24' });
    }
    if ('entryDate' in updates && updates.entryDate !== data.entryDate) {
      // Moving an entry is a new date: same lock and one-entry-per-day rules as creating one.
      if (!isAdmin && await isDtrDateLocked(data.employeeId, updates.entryDate)) {
        return res.status(409).json({ error: 'That date is in a paid payroll period and is locked.' });
      }
      const clash = await db.collection('dtr_entries').where('employeeId', '==', data.employeeId).where('entryDate', '==', updates.entryDate).get();
      if (clash.docs.some((d) => d.id !== id)) return res.status(409).json({ error: `A DTR entry already exists for ${updates.entryDate}.` });
    }
    if (!isAdmin && ('dayType' in updates || 'entryDate' in updates)) {
      const holidayProblem = await holidayDayTypeProblem(merged.entryDate, merged.dayType);
      if (holidayProblem) return res.status(400).json({ error: holidayProblem });
    }
    updates.submittedAt = new Date().toISOString();
    await docRef.update(updates);
    const updated = await docRef.get();
    res.json({ ...updated.data(), id: updated.id });
  } catch (e) {
    console.error('PUT /api/dtr/:id error:', e);
    res.status(500).json({ error: 'Failed to update DTR entry' });
  }
});

app.delete('/api/dtr/:id', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user || !isActiveUser(user)) return res.status(401).json({ error: 'Unauthorized' });
  const { id } = req.params;
  try {
    const docRef = db.collection('dtr_entries').doc(id);
    const doc = await docRef.get();
    if (!doc.exists) return res.status(404).json({ error: 'DTR entry not found' });
    const data = doc.data();
    const isAdmin = user.role === 'superadmin' || user.role === 'admin';
    if (!isAdmin && String(data.employeeId) !== String(user.id)) return res.status(403).json({ error: 'Forbidden' });
    // Locked once the covering payroll period is paid (admins may still correct).
    if (!isAdmin && await isDtrDateLocked(data.employeeId, data.entryDate)) {
      return res.status(409).json({ error: 'This date is in a paid payroll period and is locked.' });
    }
    await docRef.delete();
    res.json({ success: true });
  } catch (e) {
    console.error('DELETE /api/dtr/:id error:', e);
    res.status(500).json({ error: 'Failed to delete DTR entry' });
  }
});

// ─── Work Sites ───────────────────────────────────────────────────────────────
// Named locations (name + coordinates) used to attribute clocked hours to a site
// on the per-employee hours dashboard. Reads: any active user. Writes: payroll.
app.get('/api/work-sites', async (req, res) => {
  const user = await requireActiveUser(req, res); if (!user) return;
  try {
    const snap = await db.collection('work_sites').orderBy('name').get();
    const sites = snap.docs.map((d) => { const { id: _id, ...data } = d.data(); return { ...data, id: d.id }; });
    res.json({ success: true, sites });
  } catch (e) {
    console.error('GET /api/work-sites error:', e);
    res.status(500).json({ error: 'Failed to get work sites' });
  }
});

// Suggest site coordinates from where employees actually clocked in: greedily
// cluster recorded clock-in/out GPS points (~75m) and return the busiest spots.
function haversineMeters(aLat, aLng, bLat, bLng) {
  const R = 6371000, toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(bLat - aLat), dLng = toRad(bLng - aLng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

app.get('/api/work-sites/suggestions', async (req, res) => {
  const user = await requirePayrollAccess(req, res); if (!user) return;
  try {
    const snap = await db.collection('dtr_entries').orderBy('entryDate', 'desc').limit(2000).get();
    const pts = [];
    snap.docs.forEach((d) => {
      const e = d.data();
      for (const loc of [e.clockInLocation, e.clockOutLocation]) {
        if (loc && Number.isFinite(Number(loc.lat)) && Number.isFinite(Number(loc.lng))) {
          pts.push({ lat: Number(loc.lat), lng: Number(loc.lng), date: e.entryDate || '' });
        }
      }
    });
    const clusters = [];
    for (const p of pts) {
      const c = clusters.find((cl) => haversineMeters(cl.lat, cl.lng, p.lat, p.lng) <= 75);
      if (c) {
        c.lat = (c.lat * c.count + p.lat) / (c.count + 1);
        c.lng = (c.lng * c.count + p.lng) / (c.count + 1);
        c.count += 1;
        if (p.date > c.lastSeen) c.lastSeen = p.date;
      } else {
        clusters.push({ lat: p.lat, lng: p.lng, count: 1, lastSeen: p.date });
      }
    }
    clusters.sort((a, b) => b.count - a.count);
    res.json({ success: true, points: clusters.slice(0, 30) });
  } catch (e) {
    console.error('GET /api/work-sites/suggestions error:', e);
    res.status(500).json({ error: 'Failed to suggest clock-in points' });
  }
});

app.post('/api/work-sites', async (req, res) => {
  const user = await requirePayrollAccess(req, res); if (!user) return;
  const { name, lat, lng, radiusMeters } = req.body || {};
  if (!name || !Number.isFinite(Number(lat)) || !Number.isFinite(Number(lng))) {
    return res.status(400).json({ error: 'name, lat, lng are required' });
  }
  try {
    const now = new Date().toISOString();
    const site = {
      name: String(name).trim(),
      lat: Number(lat),
      lng: Number(lng),
      radiusMeters: Number(radiusMeters) > 0 ? Number(radiusMeters) : 150,
      createdAt: now,
      updatedAt: now,
    };
    const ref = await db.collection('work_sites').add(site);
    res.status(201).json({ ...site, id: ref.id });
  } catch (e) {
    console.error('POST /api/work-sites error:', e);
    res.status(500).json({ error: 'Failed to create work site' });
  }
});

app.put('/api/work-sites/:id', async (req, res) => {
  const user = await requirePayrollAccess(req, res); if (!user) return;
  try {
    const { id: _id, ...body } = req.body || {};
    const updates = { updatedAt: new Date().toISOString() };
    if (body.name != null) updates.name = String(body.name).trim();
    if (Number.isFinite(Number(body.lat))) updates.lat = Number(body.lat);
    if (Number.isFinite(Number(body.lng))) updates.lng = Number(body.lng);
    if (Number(body.radiusMeters) > 0) updates.radiusMeters = Number(body.radiusMeters);
    await db.collection('work_sites').doc(req.params.id).update(updates);
    res.json({ success: true });
  } catch (e) {
    console.error('PUT /api/work-sites/:id error:', e);
    res.status(500).json({ error: 'Failed to update work site' });
  }
});

app.delete('/api/work-sites/:id', async (req, res) => {
  const user = await requirePayrollAccess(req, res); if (!user) return;
  try {
    await db.collection('work_sites').doc(req.params.id).delete();
    res.json({ success: true });
  } catch (e) {
    console.error('DELETE /api/work-sites/:id error:', e);
    res.status(500).json({ error: 'Failed to delete work site' });
  }
});

// ─── Pricelists ───────────────────────────────────────────────────────────────
// Read-only catalog for the Sales pricelist browser (seeded by import scripts).
// Filters applied in memory (collection is small, equality/range only).
app.get('/api/pricelists', async (req, res) => {
  const user = await requireActiveUser(req, res); if (!user) return;
  try {
    const snap = await db.collection('pricelist_items').get();
    let items = snap.docs.map((d) => { const { id: _id, ...data } = d.data(); return { ...data, id: d.id }; });

    const { search, poles, minPrice, maxPrice } = req.query;
    const categories = [].concat(req.query.category || []).filter(Boolean);
    const brands = [].concat(req.query.brand || []).filter(Boolean);
    if (categories.length) items = items.filter((i) => categories.includes(i.category));
    if (brands.length) items = items.filter((i) => brands.includes(i.brand));
    if (poles != null && poles !== '') items = items.filter((i) => Number(i.poles) === Number(poles));
    if (minPrice != null && minPrice !== '') items = items.filter((i) => Number(i.sellingPrice) >= Number(minPrice));
    if (maxPrice != null && maxPrice !== '') items = items.filter((i) => Number(i.sellingPrice) <= Number(maxPrice));
    if (search) {
      const t = String(search).toLowerCase();
      items = items.filter((i) =>
        [i.catalogNo, i.description, i.brand, i.category, i.abbRefNo, i.sepEquivalent]
          .filter(Boolean).some((v) => String(v).toLowerCase().includes(t)));
    }
    res.json({ success: true, items });
  } catch (e) {
    console.error('GET /api/pricelists error:', e);
    res.status(500).json({ error: 'Failed to fetch pricelist' });
  }
});

app.get('/api/pricelists/filters', async (req, res) => {
  const user = await requireActiveUser(req, res); if (!user) return;
  try {
    const snap = await db.collection('pricelist_items').get();
    const suppliers = new Set(), brands = new Set(), categories = new Set(), poles = new Set();
    snap.docs.forEach((d) => {
      const i = d.data();
      if (i.supplier) suppliers.add(i.supplier);
      if (i.brand) brands.add(i.brand);
      if (i.category) categories.add(i.category);
      if (Number.isFinite(Number(i.poles)) && i.poles) poles.add(Number(i.poles));
    });
    res.json({
      suppliers: Array.from(suppliers).sort(),
      brands: Array.from(brands).sort(),
      categories: Array.from(categories).sort(),
      poles: Array.from(poles).sort((a, b) => a - b),
    });
  } catch (e) {
    console.error('GET /api/pricelists/filters error:', e);
    res.status(500).json({ error: 'Failed to fetch pricelist filters' });
  }
});

// Normalize a pricelist item payload from the manual add/edit form.
function pricelistItemFromBody(b) {
  const numOrNull = (v) => (v !== '' && v != null && Number.isFinite(Number(v)) ? Number(v) : null);
  return {
    // The supplier is the vendor — never IOCT itself; blank when unknown.
    supplier: String(b.supplier || '').trim(),
    brand: String(b.brand || '').trim(),
    pricelistName: String(b.pricelistName || 'Manual entries').trim(),
    pricelistDate: String(b.pricelistDate || new Date().toISOString().slice(0, 7)),
    category: String(b.category || 'Uncategorized').trim(),
    categoryLabel: String(b.categoryLabel || b.category || 'Uncategorized').trim(),
    catalogNo: String(b.catalogNo || '').trim(),
    abbRefNo: String(b.abbRefNo || '').trim(),
    description: String(b.description || '').trim(),
    uom: String(b.uom || 'pc').trim(),
    poles: numOrNull(b.poles),
    ampRating: numOrNull(b.ampRating),
    sellingPrice: Number(b.sellingPrice) || 0,
    sepEquivalent: String(b.sepEquivalent || '').trim() || null,
  };
}

const PRICELIST_AUDIT_FIELDS = ['description', 'sellingPrice', 'uom', 'category', 'brand', 'supplier', 'catalogNo', 'poles', 'ampRating', 'sepEquivalent'];
async function logPricelistAudit(entry) {
  try { await db.collection('pricelist_audit').add(entry); }
  catch (e) { console.warn('[pricelist] audit write failed (non-blocking):', e && e.message); }
}

app.post('/api/pricelists', async (req, res) => {
  const user = await requireActiveUser(req, res); if (!user) return;
  const b = req.body || {};
  if (!b.description || !(Number(b.sellingPrice) >= 0)) {
    return res.status(400).json({ error: 'description and a numeric sellingPrice are required' });
  }
  try {
    const now = new Date().toISOString();
    const who = user.full_name || user.username || String(user.id);
    const item = pricelistItemFromBody(b);
    if (!item.catalogNo) item.catalogNo = `MAN-${Date.now().toString(36).toUpperCase()}`;
    item.createdAt = now; item.updatedAt = now;
    item.createdBy = who; item.updatedBy = who;
    const ref = await db.collection('pricelist_items').add(item);
    await logPricelistAudit({ itemId: ref.id, catalogNo: item.catalogNo, action: 'create', snapshot: { description: item.description, sellingPrice: item.sellingPrice }, byId: String(user.id), byName: who, at: now });
    res.status(201).json({ ...item, id: ref.id });
  } catch (e) {
    console.error('POST /api/pricelists error:', e);
    res.status(500).json({ error: 'Failed to create pricelist item' });
  }
});

app.put('/api/pricelists/:id', async (req, res) => {
  const user = await requireActiveUser(req, res); if (!user) return;
  const b = req.body || {};
  if (!b.description || !(Number(b.sellingPrice) >= 0)) {
    return res.status(400).json({ error: 'description and a numeric sellingPrice are required' });
  }
  try {
    const now = new Date().toISOString();
    const who = user.full_name || user.username || String(user.id);
    const ref = db.collection('pricelist_items').doc(req.params.id);
    const prevSnap = await ref.get();
    const prev = prevSnap.exists ? prevSnap.data() : {};
    // The edit form doesn't send the source fields, and pricelistItemFromBody would fill
    // them with defaults ("Manual entries", this month): keep what the caller left out.
    const merged = { ...b };
    for (const k of ['pricelistName', 'pricelistDate', 'abbRefNo', 'categoryLabel']) {
      if (!(k in b) && prev[k] != null) merged[k] = prev[k];
    }
    // A new series without a new label: let the label follow the series.
    if (!('categoryLabel' in b) && 'category' in b && b.category !== prev.category) delete merged.categoryLabel;
    const updates = pricelistItemFromBody(merged);
    updates.updatedAt = now; updates.updatedBy = who;
    await ref.update(updates);
    const changes = {};
    for (const f of PRICELIST_AUDIT_FIELDS) {
      const from = prev[f] ?? null, to = updates[f] ?? null;
      if (String(from) !== String(to)) changes[f] = { from, to };
    }
    if (Object.keys(changes).length) {
      await logPricelistAudit({ itemId: req.params.id, catalogNo: updates.catalogNo, action: 'update', changes, byId: String(user.id), byName: who, at: now });
    }
    res.json({ success: true, ...updates, id: req.params.id });
  } catch (e) {
    console.error('PUT /api/pricelists/:id error:', e);
    res.status(500).json({ error: 'Failed to update pricelist item' });
  }
});

app.delete('/api/pricelists/:id', async (req, res) => {
  const user = await requireActiveUser(req, res); if (!user) return;
  try {
    const now = new Date().toISOString();
    const who = user.full_name || user.username || String(user.id);
    const ref = db.collection('pricelist_items').doc(req.params.id);
    const prevSnap = await ref.get();
    const prev = prevSnap.exists ? prevSnap.data() : {};
    await ref.delete();
    await logPricelistAudit({ itemId: req.params.id, catalogNo: prev.catalogNo || null, action: 'delete', snapshot: { description: prev.description, sellingPrice: prev.sellingPrice }, byId: String(user.id), byName: who, at: now });
    res.json({ success: true });
  } catch (e) {
    console.error('DELETE /api/pricelists/:id error:', e);
    res.status(500).json({ error: 'Failed to delete pricelist item' });
  }
});

app.get('/api/pricelists/:id/audit', async (req, res) => {
  const user = await requireActiveUser(req, res); if (!user) return;
  try {
    const snap = await db.collection('pricelist_audit').where('itemId', '==', req.params.id).get();
    const entries = snap.docs
      .map((d) => { const { id: _id, ...data } = d.data(); return { ...data, id: d.id }; })
      .sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
    res.json({ success: true, entries });
  } catch (e) {
    console.error('GET /api/pricelists/:id/audit error:', e);
    res.status(500).json({ error: 'Failed to fetch audit trail' });
  }
});

// ========== ONEDRIVE / MICROSOFT GRAPH HEALTH ==========
// Smoke test for server-side app-only Graph auth. Never exposes token/secret.
app.get('/api/onedrive/health', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  try {
    const token = await getGraphAppToken();
    const driveId = await resolveCorporateDriveId(token);
    // Which account and drive back the app is admin detail.
    res.json(isAdminRole(user) ? { ok: true, owner: process.env.ONEDRIVE_DRIVE_OWNER, driveId, tokenCached: true } : { ok: true });
  } catch (err) {
    console.error('[onedrive] health', err.message);
    res.status(500).json({ ok: false, error: 'OneDrive is not reachable' });
  }
});

// ========== APP-ONLY ONEDRIVE FILE OPERATIONS (Phase A) ==========
// Idempotently ensure a nested folder path exists under the drive root; returns the deepest folder's { id, webUrl, name }.
async function ensureFolderByPath(token, driveId, folderPath) {
  const segments = String(folderPath).split('/').map((s) => s.trim()).filter(Boolean);
  let parentPath = '';
  let current = null;
  for (const name of segments) {
    const fullPath = parentPath ? `${parentPath}/${name}` : name;
    // lookup-first
    const enc = fullPath.split('/').map(encodeURIComponent).join('/');
    const lookup = await fetch(`https://graph.microsoft.com/v1.0/drives/${driveId}/root:/${enc}`, { headers: { Authorization: 'Bearer ' + token } });
    if (lookup.ok) { current = await lookup.json(); parentPath = fullPath; continue; }
    // create
    const encParent = parentPath ? parentPath.split('/').map(encodeURIComponent).join('/') : '';
    const createUrl = parentPath
      ? `https://graph.microsoft.com/v1.0/drives/${driveId}/root:/${encParent}:/children`
      : `https://graph.microsoft.com/v1.0/drives/${driveId}/root/children`;
    const cr = await fetch(createUrl, { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ name, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' }) });
    if (cr.status === 409) {
      const again = await fetch(`https://graph.microsoft.com/v1.0/drives/${driveId}/root:/${enc}`, { headers: { Authorization: 'Bearer ' + token } });
      current = await again.json();
    } else if (cr.ok) {
      current = await cr.json();
    } else {
      const t = await cr.text().catch(() => '');
      throw new Error(`Folder create failed (${cr.status}) at "${fullPath}": ${t.slice(0, 300)}`);
    }
    parentPath = fullPath;
  }
  if (!current) throw new Error('Empty folder path');
  return { id: current.id, webUrl: current.webUrl || '', name: current.name };
}

// The proxy below acts on the corporate drive with an app-only token, for any
// signed-in user. It only reaches the top-level folders the app itself uses;
// everything else on the drive (and always '00 System', whose older backups hold
// credentials) is refused, by path and — for routes that take an item id — by
// looking up where the item lives. ONEDRIVE_ALLOWED_ROOTS (comma-separated
// folder names) replaces the default list, e.g. when a new feature adds a root;
// refusals are logged with the root's name so a missed one is easy to spot.
const ONEDRIVE_BLOCKED_ROOTS = ['00 system'];
const ONEDRIVE_DEFAULT_ALLOWED_ROOTS = [
  '00 Proposal', '01 Execution', '00 Overhead Receipts', '00 Finance', 'Project Receipts',
  'Liquidation Receipts', 'Cash Advance Receipts', 'Cash Advance Proofs', 'Reimbursement Proofs',
  '02 Overhead', // older overhead receipts and the receipt inbox (ONEDRIVE_OVERHEAD_ROOT / _INBOX_ROOT)
];
const ONEDRIVE_ALLOWED_ROOTS = (() => {
  const env = (typeof process !== 'undefined' && process.env) || {};
  const list = String(env.ONEDRIVE_ALLOWED_ROOTS || ONEDRIVE_DEFAULT_ALLOWED_ROOTS.join(',')).split(',');
  // Folders configured elsewhere are always reachable through their top folder.
  for (const key of ['ONEDRIVE_OVERHEAD_ROOT', 'ONEDRIVE_INBOX_ROOT', 'ONEDRIVE_PROPOSAL_ROOT', 'ONEDRIVE_EXECUTION_ROOT']) {
    if (env[key]) list.push(String(env[key]).replace(/\\/g, '/').split('/').map((s) => s.trim()).filter(Boolean)[0] || '');
  }
  return list.map((s) => s.trim().toLowerCase()).filter(Boolean);
})();

function isAllowedDriveRoot(name, user) {
  const root = String(name || '').trim().toLowerCase();
  return !ONEDRIVE_BLOCKED_ROOTS.includes(root) && ONEDRIVE_ALLOWED_ROOTS.includes(root) && !driveRootRefusedFor(user, root, false);
}

// Some top-level folders are for some roles only. '00 Finance' holds invoice
// evidence and BIR forms (admins and the tax filer). Viewers and phone-scanner
// sessions only file receipts, so they write only into the receipt folders.
// (The tax filer's only upload, BIR 2307 evidence, is limited in /upload.)
const ONEDRIVE_FINANCE_ROOTS = ['00 finance'];
const ONEDRIVE_RECEIPT_ROOTS = (() => {
  const env = (typeof process !== 'undefined' && process.env) || {};
  const list = ['00 Overhead Receipts', 'Project Receipts', 'Liquidation Receipts', 'Cash Advance Receipts'];
  if (env.ONEDRIVE_INBOX_ROOT) list.push(String(env.ONEDRIVE_INBOX_ROOT).replace(/\\/g, '/').split('/').map((s) => s.trim()).filter(Boolean)[0] || '');
  return list.map((s) => s.trim().toLowerCase()).filter(Boolean);
})();
// The proposal archive holds quotations with costs and markup: not for
// viewers (unless ticked for Project Monitoring), the tax filer or a phone
// scanner. Viewers also file service reports, whose photos go into the
// project's execution folder, so that is the one other place they add files.
const ONEDRIVE_PROPOSAL_ROOTS = ['00 proposal'];
const ONEDRIVE_EXECUTION_ROOTS = (() => {
  const env = (typeof process !== 'undefined' && process.env) || {};
  const list = ['01 Execution'];
  if (env.ONEDRIVE_EXECUTION_ROOT) list.push(String(env.ONEDRIVE_EXECUTION_ROOT).replace(/\\/g, '/').split('/').map((s) => s.trim()).filter(Boolean)[0] || '');
  return list.map((s) => s.trim().toLowerCase()).filter(Boolean);
})();
function driveRootRefusedFor(user, rootName, write) {
  if (!user) return false;
  const root = String(rootName || '').trim().toLowerCase();
  const role = user.role;
  if (ONEDRIVE_FINANCE_ROOTS.includes(root) && !['superadmin', 'admin', 'tax_filer'].includes(role)) return true;
  if (ONEDRIVE_PROPOSAL_ROOTS.includes(root)
    && (user.scannerScope || role === 'tax_filer' || (role === 'viewer' && !user.project_monitoring))) return true;
  if (!write) return false;
  if (user.scannerScope) return !ONEDRIVE_RECEIPT_ROOTS.includes(root);
  if (role === 'viewer') return !ONEDRIVE_RECEIPT_ROOTS.includes(root) && !ONEDRIVE_EXECUTION_ROOTS.includes(root);
  return false;
}

// An empty path is the drive root itself (listing it is filtered separately).
// With a user, also applies that role's folder limits (write: the path is
// being changed or written into).
function isBlockedDrivePath(drivePath, user = null, write = false) {
  const segments = String(drivePath || '').replace(/\\/g, '/').split('/').map((s) => s.trim()).filter(Boolean);
  if (segments.some((s) => s === '.' || s === '..')) return true; // URL parsing would resolve these
  if (segments.length === 0) return false;
  if (isAllowedDriveRoot(segments[0]) && !driveRootRefusedFor(user, segments[0], write)) return false;
  console.warn('[onedrive] refused a path outside the allowed folders, under:', segments[0]);
  return true;
}

// Paths written to (upload, ensure-folder, move destination) must name an
// allowed top-level folder: an empty path or '/' would write at the drive root.
function isWritableDrivePath(drivePath, user = null) {
  const segments = String(drivePath || '').replace(/\\/g, '/').split('/').map((s) => s.trim()).filter(Boolean);
  return segments.length > 0 && !isBlockedDrivePath(drivePath, user, true);
}

// Uses parentReference.path when Graph sends it; otherwise walks up parent ids
// until the drive root, remembering the top-level folder name on the way.
// mode: 'read' (look at an item), 'container' (create inside it: never the
// drive root itself) or 'modify' (delete/rename/move/overwrite: never the root
// nor one of the top-level folders, so nobody can remove "01 Execution").
// 'list' is 'read' except at the drive root, which is listed only by path
// (that listing hides the folders the app doesn't use).
async function isBlockedDriveItem(token, driveId, itemId, mode = 'read', user = null) {
  const write = mode === 'container' || mode === 'modify';
  let id = itemId;
  let topLevelName = null;
  for (let depth = 0; depth < 20; depth++) {
    const r = await fetch(
      `https://graph.microsoft.com/v1.0/drives/${driveId}/items/${encodeURIComponent(id)}?$select=name,parentReference,root`,
      { headers: { Authorization: 'Bearer ' + token } }
    );
    if (r.status === 404 && depth === 0) return false; // the real call 404s the same way
    if (!r.ok) throw new Error('item lookup failed ' + r.status);
    const item = await r.json();
    if (item.root) {
      if (depth === 0) return true; // the drive root itself is never handed out by id (it is listed by path only)
      if (depth === 1 && mode === 'modify') return true;
      return isBlockedDrivePath(topLevelName, user, write);
    }
    const parent = item.parentReference || {};
    const at = typeof parent.path === 'string' ? parent.path.indexOf('root:') : -1;
    if (at !== -1) {
      let relative = parent.path.slice(at + 'root:'.length);
      try { relative = decodeURIComponent(relative); } catch (_) { /* keep as-is */ }
      if (mode === 'modify' && relative.split('/').filter(Boolean).length === 0) return true; // a top-level folder
      return isBlockedDrivePath(`${relative}/${item.name || ''}`, user, write);
    }
    if (!parent.id) return true; // can't tell where it lives
    topLevelName = item.name || '';
    id = parent.id;
  }
  return true; // deeper than any folder the app uses
}

const ONEDRIVE_BLOCKED_RESPONSE = { error: 'This OneDrive folder is not available through the app' };

// Uploads go into the shared company drive and are later opened by other staff,
// in OneDrive and (as a blob) inside this app. Refuse types a browser or
// Windows would execute, and cap the size (base64 is ~4/3 of the bytes).
const ONEDRIVE_BLOCKED_UPLOAD_EXTENSIONS = new Set([
  'html', 'htm', 'xhtml', 'shtml', 'mht', 'mhtml', 'svg', 'svgz', 'xml', 'xsl', 'xslt', 'js', 'mjs', 'hta',
  'exe', 'msi', 'bat', 'cmd', 'com', 'ps1', 'psm1', 'vbs', 'vbe', 'wsf', 'scr', 'pif', 'jar', 'lnk', 'reg', 'dll', 'cpl',
  'xht', 'jse', 'wsh', 'msc', 'msp', 'scf', 'inf', 'chm', 'application', 'appref-ms', 'gadget', 'iso', 'img', 'vhd', 'vhdx',
  'library-ms', 'search-ms', 'searchconnector-ms', 'settingcontent-ms', 'xbap', 'swf', 'website', 'desktop', 'sh',
  'xll', 'rdp', 'msix', 'msixbundle', 'appx', 'appxbundle', 'appinstaller', 'sct', 'wsc', 'cab', 'jnlp', 'docm', 'dotm',
]);
const ONEDRIVE_MAX_UPLOAD_BYTES = 30 * 1024 * 1024;
// Checked on upload and on every rename or move that sets a name, so a
// stored receipt.jpg can't be renamed into receipt.html. (Project attachments
// take engineering files of many kinds, so this refuses known-dangerous types
// rather than allowing a short list.)
// Windows and OneDrive drop trailing dots and spaces ('a.html. ' is 'a.html'),
// so every check looks at the name as it will be stored.
const storedFileName = (filename) => String(filename || '').replace(/[\s.]+$/, '');
const isShortcutName = (filename) => /\.url$/i.test(storedFileName(filename));
// allowShortcut: only an upload may create a .url (its content is checked
// there); a rename or move can never turn a file into one.
function fileNameProblem(filename, { allowShortcut = false } = {}) {
  const name = storedFileName(filename);
  if (!name || /[\\/]/.test(String(filename)) || filename === '.' || filename === '..') return 'Invalid file name';
  const ext = name.includes('.') ? name.toLowerCase().split('.').pop().trim() : '';
  if (ONEDRIVE_BLOCKED_UPLOAD_EXTENSIONS.has(ext)) return `.${ext} files can't be stored here`;
  if (ext === 'url' && !allowShortcut) return 'A shortcut can only be created by the app';
  return null;
}
// A .url file is opened by Windows: only a plain shortcut to the company's
// SharePoint/OneDrive is accepted (an IconFile or a file:// link could leak
// the opener's Windows credentials or run something).
// driveHost (the company drive's own web host, once known) narrows the link to
// the company's tenant: 'acme-my.sharepoint.com' also allows 'acme.sharepoint.com'.
function shortcutProblem(contentBase64, driveHost = '') {
  const text = Buffer.from(String(contentBase64 || ''), 'base64').toString('utf8');
  // A lone CR is a line break to Windows too, so split on it and refuse any
  // other control character (a hidden second key such as IconFile=).
  const lines = text.split(/\r\n|\r|\n/).map((l) => l.trim()).filter(Boolean);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u0085\u2028\u2029]/.test(text)) return 'A shortcut may only hold a link';
  if (lines[0] !== '[InternetShortcut]' || lines.length !== 2 || !/^URL=/i.test(lines[1])) return 'A shortcut may only hold a link';
  let url;
  try { url = new URL(lines[1].slice(4)); } catch (_) { return 'A shortcut may only hold a link'; }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || url.username || url.password) return 'A shortcut may only link to the company OneDrive';
  const tenantHosts = (process.env.ONEDRIVE_SHORTCUT_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  if (driveHost) tenantHosts.push(driveHost, driveHost.replace(/-my\.sharepoint\.com$/, '.sharepoint.com'));
  const allowed = tenantHosts.length
    ? tenantHosts.includes(host)
    : (host.endsWith('.sharepoint.com') || host === 'onedrive.live.com' || host.endsWith('.onedrive.com'));
  if (!allowed) return 'A shortcut may only link to the company OneDrive';
  return null;
}
function uploadProblem(filename, contentBase64) {
  const nameProblem = fileNameProblem(filename, { allowShortcut: true });
  if (nameProblem) return nameProblem;
  if (typeof contentBase64 !== 'string') return 'contentBase64 must be a string';
  if (Math.floor(contentBase64.length * 3 / 4) > ONEDRIVE_MAX_UPLOAD_BYTES) return 'File is too large (30 MB max)';
  if (isShortcutName(filename)) return shortcutProblem(contentBase64, corporateDriveHost);
  return null;
}

// The drive only knows "the app" put a file there, so the app keeps its own
// note of who did. Best-effort: a failed note never fails the upload.
const driveUploadRef = (itemId) => db.collection('onedrive_uploads').doc(encodeURIComponent(String(itemId)));
async function recordDriveUpload(itemId, user) {
  if (!itemId || !user) return;
  try {
    await driveUploadRef(itemId).set({ by: String(user.id), at: new Date().toISOString() });
  } catch (err) {
    console.warn('[onedrive] could not note who uploaded an item:', err.message);
  }
}

// Graph's upload replaces a file of the same name. A person may replace a
// file they uploaded themselves (re-exporting a quotation); anyone else's file
// is left alone and the new one gets its own name ("receipt 1.jpg"). Admins
// replace, except from a phone-scanner session.
async function uploadConflictQuery(user, { token, driveId, folderId, filename } = {}) {
  if (isAdminRole(user) && !user.scannerScope) return '';
  const keep = '?@microsoft.graph.conflictBehavior=rename';
  if (!token || !driveId || !folderId || !filename) return keep;
  try {
    const r = await fetch(
      `https://graph.microsoft.com/v1.0/drives/${driveId}/items/${encodeURIComponent(folderId)}:/${encodeURIComponent(filename)}?$select=id,file`,
      { headers: { Authorization: 'Bearer ' + token } }
    );
    if (!r.ok) return keep;
    const existing = await r.json();
    if (!existing.id || !existing.file) return keep;
    const note = await driveUploadRef(existing.id).get();
    return note.exists && String((note.data() || {}).by) === String(user.id) ? '' : keep;
  } catch (_) {
    return keep;
  }
}

// Deleting, moving, renaming or overwriting something on the drive. Admins
// may; anyone else only under these rules (returns the refusal, or null):
//  - a folder near the top of the drive is structure, not theirs to change
//    (project folders, which staff move when a project is won, sit below);
//  - a folder is deleted only when empty;
//  - a file the app noted an uploader for belongs to that person;
//  - an older file (no note) can't be a payment proof, nor a receipt filed
//    under someone else's submitted liquidation.
const ONEDRIVE_PROOF_ROOTS = ['cash advance proofs', 'reimbursement proofs'];
const ONEDRIVE_STRUCTURE_DEPTH = (() => {
  const env = (typeof process !== 'undefined' && process.env) || {};
  const depth = {};
  for (const root of [env.ONEDRIVE_PROPOSAL_ROOT || '00 Proposal/IO Proposal', env.ONEDRIVE_EXECUTION_ROOT || '01 Execution']) {
    const segments = String(root).replace(/\\/g, '/').split('/').map((s) => s.trim()).filter(Boolean);
    if (segments.length) depth[segments[0].toLowerCase()] = segments.length;
  }
  return depth;
})();
async function driveModifyRefusal(token, driveId, itemId, user, op) {
  if (isAdminRole(user) && !user.scannerScope) return null;
  const r = await fetch(
    `https://graph.microsoft.com/v1.0/drives/${driveId}/items/${encodeURIComponent(itemId)}?$select=id,name,folder,file,parentReference`,
    { headers: { Authorization: 'Bearer ' + token } }
  );
  if (r.status === 404) return null; // the real call 404s the same way
  if (!r.ok) throw new Error('item lookup failed ' + r.status);
  const item = await r.json();
  const parentPath = String((item.parentReference || {}).path || '');
  const at = parentPath.indexOf('root:');
  let relative = at === -1 ? '' : parentPath.slice(at + 'root:'.length);
  try { relative = decodeURIComponent(relative); } catch (_) { /* keep as-is */ }
  const segments = relative.split('/').filter(Boolean);
  const top = String(segments[0] || item.name || '').trim().toLowerCase();
  if (item.folder) {
    const depth = at === -1 ? Infinity : segments.length + 1;
    const structureDepth = ONEDRIVE_STRUCTURE_DEPTH[top] ?? 2;
    if (depth <= structureDepth) return 'Only an admin can change this folder';
    if (op === 'delete' && Number(item.folder.childCount) > 0) return 'Only an admin can delete a folder that still has files in it';
    return null;
  }
  const note = await driveUploadRef(item.id || itemId).get();
  if (note.exists) {
    return String((note.data() || {}).by) === String(user.id) ? null : 'Only the person who uploaded this file, or an admin, can change it';
  }
  if (ONEDRIVE_PROOF_ROOTS.includes(top)) return 'Only an admin can change a payment proof';
  if (top === 'liquidation receipts' && segments.length) {
    const filed = await db.collection('liquidations').where('form_no', '==', segments[segments.length - 1]).limit(3).get();
    if (filed.docs.some((d) => (d.data() || {}).status === 'submitted' && String((d.data() || {}).user_id) !== String(user.id))) {
      return 'These receipts belong to another person\'s submitted liquidation';
    }
  }
  return null;
}
const refuseDriveModify = (res, reason) => res.status(403).json({ error: reason, blocked: true });
// An image, by its first bytes (JPEG, PNG or WebP): what a rotated receipt is.
function isImageBytes(buf) {
  if (!buf || buf.length < 12) return false;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
  return buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP';
}

function contentTypeForFilename(filename) {
  const ext = String(filename).toLowerCase().split('.').pop();
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'png') return 'image/png';
  if (ext === 'pdf') return 'application/pdf';
  return 'application/octet-stream';
}

// 1. Upload a base64 file into a folder path (folder ensured idempotently).
app.post('/api/onedrive/upload', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  const { folderPath, filename, contentBase64 } = req.body || {};
  if (!folderPath || !filename || !contentBase64) {
    return res.status(400).json({ error: 'folderPath, filename, and contentBase64 are required' });
  }
  const problem = uploadProblem(filename, contentBase64);
  if (problem) return res.status(400).json({ error: problem });
  if (!isWritableDrivePath(folderPath, user)) return res.status(403).json(ONEDRIVE_BLOCKED_RESPONSE);
  // The tax filer uploads only BIR 2307 evidence, and only against an invoice
  // (which decides the folder); checked again below.
  if (user.role === 'tax_filer' && (req.body.financeEvidenceType !== 'bir2307' || !req.body.financeInvoiceId)) return res.status(403).json({ error: 'Forbidden' });
  try {
    if (req.body.financeEvidenceType) {
      const { TYPES } = require('./server/financeEvidence');
      if (!isActiveUser(user) || (!['superadmin', 'admin'].includes(user.role) && !(user.role === 'tax_filer' && req.body.financeEvidenceType === 'bir2307'))) return res.status(403).json({ error: 'Forbidden' });
      if (!TYPES.includes(req.body.financeEvidenceType) || !/\.(pdf|png|jpe?g|tiff?|bmp)$/i.test(filename) || /[\\/]/.test(filename)) return res.status(400).json({ error: 'Unsupported evidence file' });
      const evidenceBytes = Buffer.from(contentBase64, 'base64');
      if (!evidenceBytes.length || evidenceBytes.length > 25 * 1024 * 1024) return res.status(400).json({ error: 'Maximum evidence file size is 25 MB' });
    }
    const token = await getGraphAppToken();
    const driveId = await resolveCorporateDriveId(token);
    const folder = req.body.financeEvidenceType && req.body.financeInvoiceId
      ? await require('./server/financeEvidenceFolder').resolveInvoiceEvidenceFolder({
        db, fetch, token, driveId, invoiceId: req.body.financeInvoiceId, root: folderPath,
      })
      : await ensureFolderByPath(token, driveId, folderPath);
    // An invoice's evidence folder comes from a stored project field: make
    // sure it is inside the folders the app may write to.
    if (req.body.financeEvidenceType && req.body.financeInvoiceId
      && await isBlockedDriveItem(token, driveId, folder.id, 'container', user)) return res.status(403).json(ONEDRIVE_BLOCKED_RESPONSE);
    // The drive's host is known by now: re-check a shortcut against it.
    if (isShortcutName(filename) && shortcutProblem(contentBase64, corporateDriveHost)) return res.status(400).json({ error: shortcutProblem(contentBase64, corporateDriveHost) });
    const buf = Buffer.from(contentBase64, 'base64');
    const conflict = await uploadConflictQuery(user, { token, driveId, folderId: folder.id, filename });
    const r = await fetch(
      `https://graph.microsoft.com/v1.0/drives/${driveId}/items/${encodeURIComponent(folder.id)}:/${encodeURIComponent(filename)}:/content${conflict}`,
      { method: 'PUT', headers: { Authorization: 'Bearer ' + token, 'Content-Type': contentTypeForFilename(filename) }, body: buf }
    );
    if (!r.ok) {
      const t = await r.text().catch(() => '');
      throw new Error(`Upload failed (${r.status}): ${t.slice(0, 300)}`);
    }
    const data = await r.json();
    await recordDriveUpload(data.id, user);
    // The drive id is only of use to the finance evidence pages.
    res.json({ ok: true, id: data.id, webUrl: data.webUrl, name: data.name || filename, ...(isAdminRole(user) || user.role === 'tax_filer' ? { driveId } : {}) });
  } catch (err) {
    console.error('[onedrive]', req.method, req.path, err.message); res.status(502).json({ error: 'OneDrive operation failed' });
  }
});

// 2. Delete an item by id (404 treated as success — already gone).
app.delete('/api/onedrive/item/:id', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const token = await getGraphAppToken();
    const driveId = await resolveCorporateDriveId(token);
    if (await isBlockedDriveItem(token, driveId, req.params.id, 'modify', user)) return res.status(403).json(ONEDRIVE_BLOCKED_RESPONSE);
    const refusal = await driveModifyRefusal(token, driveId, req.params.id, user, 'delete');
    if (refusal) return refuseDriveModify(res, refusal);
    const r = await fetch(
      `https://graph.microsoft.com/v1.0/drives/${driveId}/items/${encodeURIComponent(req.params.id)}`,
      { method: 'DELETE', headers: { Authorization: 'Bearer ' + token } }
    );
    if (!r.ok && r.status !== 404) {
      const t = await r.text().catch(() => '');
      throw new Error(`Delete failed (${r.status}): ${t.slice(0, 300)}`);
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('[onedrive]', req.method, req.path, err.message); res.status(502).json({ error: 'OneDrive operation failed' });
  }
});

// 3. Medium thumbnail URL for an item.
app.get('/api/onedrive/item/:id/thumbnail', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const token = await getGraphAppToken();
    const driveId = await resolveCorporateDriveId(token);
    if (await isBlockedDriveItem(token, driveId, req.params.id, 'read', user)) return res.status(403).json(ONEDRIVE_BLOCKED_RESPONSE);
    const r = await fetch(
      `https://graph.microsoft.com/v1.0/drives/${driveId}/items/${encodeURIComponent(req.params.id)}/thumbnails/0/medium`,
      { headers: { Authorization: 'Bearer ' + token } }
    );
    if (r.ok) {
      const json = await r.json();
      if (json && json.url) return res.json({ ok: true, url: json.url });
    }
    res.json({ ok: false });
  } catch (err) {
    console.error('[onedrive]', req.method, req.path, err.message); res.status(502).json({ error: 'OneDrive operation failed' });
  }
});

// 4. Stream an item's raw bytes (Graph redirects to content; fetch follows).
app.get('/api/onedrive/item/:id/content', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const token = await getGraphAppToken();
    const driveId = await resolveCorporateDriveId(token);
    if (await isBlockedDriveItem(token, driveId, req.params.id, 'read', user)) return res.status(403).json(ONEDRIVE_BLOCKED_RESPONSE);
    const r = await fetch(
      `https://graph.microsoft.com/v1.0/drives/${driveId}/items/${encodeURIComponent(req.params.id)}/content`,
      { headers: { Authorization: 'Bearer ' + token } }
    );
    if (!r.ok) {
      const t = await r.text().catch(() => '');
      throw new Error(`Content fetch failed (${r.status}): ${t.slice(0, 300)}`);
    }
    const ab = await r.arrayBuffer();
    // The app reads this as a blob; opened directly, it must download, never
    // render as a page on the API's origin.
    res.set('Content-Type', r.headers.get('content-type') || 'application/octet-stream');
    res.set('Content-Disposition', 'attachment');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Content-Security-Policy', "sandbox; default-src 'none'");
    res.send(Buffer.from(ab));
  } catch (err) {
    console.error('[onedrive]', req.method, req.path, err.message); res.status(502).json({ error: 'OneDrive operation failed' });
  }
});

// 4b. Overwrite an existing item's bytes in place — id and webUrl stay the same,
// so no Firestore/receipts_json reference ever needs to change. Used to bake a
// client-side receipt rotation into the stored file so a plain download (or
// OneDrive itself) shows it upright, not just this app's in-viewer CSS rotate.
app.put('/api/onedrive/item/:id/content', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  const { contentBase64 } = req.body || {};
  if (!contentBase64) return res.status(400).json({ error: 'contentBase64 is required' });
  const problem = uploadProblem('replacement.jpg', contentBase64);
  if (problem) return res.status(400).json({ error: problem });
  try {
    const token = await getGraphAppToken();
    const driveId = await resolveCorporateDriveId(token);
    if (await isBlockedDriveItem(token, driveId, req.params.id, 'modify', user)) return res.status(403).json(ONEDRIVE_BLOCKED_RESPONSE);
    const buf = Buffer.from(contentBase64, 'base64');
    // This route exists to save a rotated receipt picture: it only ever puts
    // an image onto an existing image, never onto a PDF, a shortcut or a folder.
    const meta = await fetch(`https://graph.microsoft.com/v1.0/drives/${driveId}/items/${encodeURIComponent(req.params.id)}?$select=name,file`, { headers: { Authorization: 'Bearer ' + token } });
    if (meta.status === 404) return res.status(404).json({ error: 'File not found' });
    if (!meta.ok) throw new Error('item lookup failed ' + meta.status);
    const target = await meta.json();
    if (!target.file || !/\.(jpe?g|png|webp)$/i.test(storedFileName(target.name)) || !isImageBytes(buf)) {
      return res.status(400).json({ error: 'Only a picture can be replaced, and only with a picture' });
    }
    const refusal = await driveModifyRefusal(token, driveId, req.params.id, user, 'overwrite');
    if (refusal) return refuseDriveModify(res, refusal);
    const r = await fetch(
      `https://graph.microsoft.com/v1.0/drives/${driveId}/items/${encodeURIComponent(req.params.id)}/content`,
      { method: 'PUT', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'image/jpeg' }, body: buf }
    );
    if (!r.ok) {
      const t = await r.text().catch(() => '');
      throw new Error(`Replace content failed (${r.status}): ${t.slice(0, 300)}`);
    }
    const data = await r.json();
    res.json({ ok: true, id: data.id, webUrl: data.webUrl });
  } catch (err) {
    console.error('[onedrive]', req.method, req.path, err.message); res.status(502).json({ error: 'OneDrive operation failed' });
  }
});

// 5. Ensure a folder path exists.
app.post('/api/onedrive/ensure-folder', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  const { path: folderPath } = req.body || {};
  if (!folderPath) return res.status(400).json({ error: 'path is required' });
  if (!isWritableDrivePath(folderPath, user)) return res.status(403).json(ONEDRIVE_BLOCKED_RESPONSE);
  try {
    const token = await getGraphAppToken();
    const driveId = await resolveCorporateDriveId(token);
    const f = await ensureFolderByPath(token, driveId, folderPath);
    res.json({ ok: true, id: f.id, webUrl: f.webUrl });
  } catch (err) {
    console.error('[onedrive]', req.method, req.path, err.message); res.status(502).json({ error: 'OneDrive operation failed' });
  }
});

// 6. Move (and optionally rename) an item into a destination folder path.
app.post('/api/onedrive/move', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  const { itemId, destPath, name } = req.body || {};
  if (!itemId || !destPath) return res.status(400).json({ error: 'itemId and destPath are required' });
  if (!isWritableDrivePath(destPath, user)) return res.status(403).json(ONEDRIVE_BLOCKED_RESPONSE);
  try {
    const token = await getGraphAppToken();
    const driveId = await resolveCorporateDriveId(token);
    if (await isBlockedDriveItem(token, driveId, itemId, 'modify', user)) return res.status(403).json(ONEDRIVE_BLOCKED_RESPONSE);
    const refusal = await driveModifyRefusal(token, driveId, itemId, user, 'move');
    if (refusal) return refuseDriveModify(res, refusal);
    if (name) {
      const kind = await fetch(`https://graph.microsoft.com/v1.0/drives/${driveId}/items/${encodeURIComponent(itemId)}?$select=folder`, { headers: { Authorization: 'Bearer ' + token } });
      const isFolder = kind.ok && !!(await kind.json()).folder;
      const moveNameProblem = isFolder ? null : fileNameProblem(name);
      if (moveNameProblem) return res.status(400).json({ error: moveNameProblem });
    }
    const dest = await ensureFolderByPath(token, driveId, destPath);
    const r = await fetch(
      `https://graph.microsoft.com/v1.0/drives/${driveId}/items/${encodeURIComponent(itemId)}`,
      {
        method: 'PATCH',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ parentReference: { id: dest.id }, ...(name ? { name } : {}) }),
      }
    );
    if (!r.ok) {
      const t = await r.text().catch(() => '');
      throw new Error(`Move failed (${r.status}): ${t.slice(0, 300)}`);
    }
    const data = await r.json();
    res.json({ ok: true, id: data.id, webUrl: data.webUrl });
  } catch (err) {
    console.error('[onedrive]', req.method, req.path, err.message); res.status(502).json({ error: 'OneDrive operation failed' });
  }
});

// 6b. Rename a drive item in place (same parent). Used to fix execution folders
// that were promoted under a PCS name before the IOCT project number was known.
app.post('/api/onedrive/rename', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  const { itemId, name } = req.body || {};
  if (!itemId || !name || typeof name !== 'string') {
    return res.status(400).json({ error: 'itemId and name are required' });
  }
  const safeName = String(name).replace(/[<>:"/\\|?*]/g, '').replace(/\s+/g, ' ').trim();
  if (!safeName) return res.status(400).json({ error: 'name is empty after sanitization' });
  try {
    const token = await getGraphAppToken();
    const driveId = await resolveCorporateDriveId(token);
    if (await isBlockedDriveItem(token, driveId, itemId, 'modify', user)) return res.status(403).json(ONEDRIVE_BLOCKED_RESPONSE);
    const refusal = await driveModifyRefusal(token, driveId, itemId, user, 'rename');
    if (refusal) return refuseDriveModify(res, refusal);
    // Renaming can't turn a stored file into a type uploads would refuse
    // (receipt.jpg -> receipt.html). Folders have no such limit.
    const kind = await fetch(`https://graph.microsoft.com/v1.0/drives/${driveId}/items/${encodeURIComponent(itemId)}?$select=folder`, { headers: { Authorization: 'Bearer ' + token } });
    const isFolder = kind.ok && !!(await kind.json()).folder;
    const renameProblem = isFolder ? null : fileNameProblem(safeName);
    if (renameProblem) return res.status(400).json({ error: renameProblem });
    const r = await fetch(
      `https://graph.microsoft.com/v1.0/drives/${driveId}/items/${encodeURIComponent(itemId)}`,
      {
        method: 'PATCH',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: safeName }),
      }
    );
    if (!r.ok) {
      const t = await r.text().catch(() => '');
      throw new Error(`Rename failed (${r.status}): ${t.slice(0, 300)}`);
    }
    const data = await r.json();
    res.json({ ok: true, id: data.id, webUrl: data.webUrl, name: data.name || safeName });
  } catch (err) {
    console.error('[onedrive]', req.method, req.path, err.message); res.status(502).json({ error: 'OneDrive operation failed' });
  }
});

// Upload a file directly into a folder identified by its drive item id.
app.post('/api/onedrive/upload-by-id', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  const { folderId, filename, contentBase64 } = req.body || {};
  if (!folderId || !filename || !contentBase64) {
    return res.status(400).json({ error: 'folderId, filename and contentBase64 are required' });
  }
  const problem = uploadProblem(filename, contentBase64);
  if (problem) return res.status(400).json({ error: problem });
  try {
    const token = await getGraphAppToken();
    const driveId = await resolveCorporateDriveId(token);
    if (await isBlockedDriveItem(token, driveId, folderId, 'container', user)) return res.status(403).json(ONEDRIVE_BLOCKED_RESPONSE);
    if (isShortcutName(filename) && shortcutProblem(contentBase64, corporateDriveHost)) return res.status(400).json({ error: shortcutProblem(contentBase64, corporateDriveHost) });
    const buf = Buffer.from(contentBase64, 'base64');
    const conflict = await uploadConflictQuery(user, { token, driveId, folderId, filename });
    const r = await fetch(
      `https://graph.microsoft.com/v1.0/drives/${driveId}/items/${encodeURIComponent(folderId)}:/${encodeURIComponent(filename)}:/content${conflict}`,
      { method: 'PUT', headers: { Authorization: 'Bearer ' + token, 'Content-Type': contentTypeForFilename(filename) }, body: buf }
    );
    if (!r.ok) throw new Error('upload-by-id failed ' + r.status + ' ' + (await r.text()).slice(0, 300));
    const data = await r.json();
    await recordDriveUpload(data.id, user);
    res.json({ ok: true, id: data.id, webUrl: data.webUrl, name: data.name || filename });
  } catch (err) {
    console.error('[onedrive]', req.method, req.path, err.message); res.status(502).json({ error: 'OneDrive operation failed' });
  }
});

// Metadata lookup by drive item id. Placed AFTER /item/:id/thumbnail and /item/:id/content.
app.get('/api/onedrive/item/:id', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const token = await getGraphAppToken();
    const driveId = await resolveCorporateDriveId(token);
    if (await isBlockedDriveItem(token, driveId, req.params.id, 'read', user)) return res.status(403).json(ONEDRIVE_BLOCKED_RESPONSE);
    const r = await fetch(
      `https://graph.microsoft.com/v1.0/drives/${driveId}/items/${encodeURIComponent(req.params.id)}?$select=id,webUrl,name`,
      { headers: { Authorization: 'Bearer ' + token } }
    );
    if (r.status === 404 || r.status === 410) return res.json({ ok: false });
    if (!r.ok) throw new Error('item meta failed ' + r.status);
    const d = await r.json();
    res.json({ ok: true, id: d.id, webUrl: d.webUrl, name: d.name });
  } catch (err) {
    console.error('[onedrive]', req.method, req.path, err.message); res.status(502).json({ error: 'OneDrive operation failed' });
  }
});

// Resolve a drive item by its path under the corporate drive root.
app.get('/api/onedrive/by-path', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  if (!req.query.path) return res.status(400).json({ error: 'path is required' });
  if (isBlockedDrivePath(req.query.path, user)) return res.status(403).json(ONEDRIVE_BLOCKED_RESPONSE);
  try {
    const token = await getGraphAppToken();
    const driveId = await resolveCorporateDriveId(token);
    const enc = String(req.query.path).split('/').map(encodeURIComponent).join('/');
    const r = await fetch(
      `https://graph.microsoft.com/v1.0/drives/${driveId}/root:/${enc}?$select=id,webUrl,name`,
      { headers: { Authorization: 'Bearer ' + token } }
    );
    if (r.status === 404) return res.json({ ok: false });
    if (!r.ok) throw new Error('by-path failed ' + r.status);
    const d = await r.json();
    res.json({ ok: true, id: d.id, webUrl: d.webUrl, name: d.name });
  } catch (err) {
    console.error('[onedrive]', req.method, req.path, err.message); res.status(502).json({ error: 'OneDrive operation failed' });
  }
});

// List children of a folder — by parent item id (preferred when known) or by
// path (empty path = root) — with optional name-prefix filter.
app.get('/api/onedrive/children', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const token = await getGraphAppToken();
    const driveId = await resolveCorporateDriveId(token);
    const id = req.query.id ? String(req.query.id) : '';
    // '/' or blanks mean the drive root, exactly like no path at all (so the
    // root listing below is always the filtered one).
    const path = String(req.query.path || '').replace(/\\/g, '/').split('/').map((s) => s.trim()).filter(Boolean).join('/');
    const prefix = req.query.prefix ? String(req.query.prefix).toLowerCase() : '';
    if (id === 'root' || (id ? await isBlockedDriveItem(token, driveId, id, 'list', user) : isBlockedDrivePath(path, user))) {
      return res.status(403).json(ONEDRIVE_BLOCKED_RESPONSE);
    }
    const enc = path ? path.split('/').map(encodeURIComponent).join('/') : '';
    const url = id
      ? `https://graph.microsoft.com/v1.0/drives/${driveId}/items/${encodeURIComponent(id)}/children?$top=500&$select=id,webUrl,name,folder`
      : path
      ? `https://graph.microsoft.com/v1.0/drives/${driveId}/root:/${enc}:/children?$top=500&$select=id,webUrl,name,folder`
      : `https://graph.microsoft.com/v1.0/drives/${driveId}/root/children?$top=500&$select=id,webUrl,name,folder`;
    const r = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
    if (r.status === 404) return res.json({ ok: true, items: [] });
    if (!r.ok) throw new Error('children failed ' + r.status);
    const d = await r.json();
    let items = (d.value || []).map(x => ({ id: x.id, webUrl: x.webUrl, name: x.name, isFolder: !!x.folder }));
    // At the drive root, show only the folders the app is allowed to use.
    if (!id && !path) items = items.filter(x => isAllowedDriveRoot(x.name, user));
    if (prefix) items = items.filter(x => (x.name || '').toLowerCase().startsWith(prefix));
    res.json({ ok: true, items });
  } catch (err) {
    console.error('[onedrive]', req.method, req.path, err.message); res.status(502).json({ error: 'OneDrive operation failed' });
  }
});

// Get-or-create a child folder under a parent identified by its drive item id.
app.post('/api/onedrive/child-folder', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  const { parentId, name } = req.body || {};
  if (!parentId || !name) return res.status(400).json({ error: 'parentId and name are required' });
  try {
    const token = await getGraphAppToken();
    const driveId = await resolveCorporateDriveId(token);
    if (await isBlockedDriveItem(token, driveId, parentId, 'container', user)) return res.status(403).json(ONEDRIVE_BLOCKED_RESPONSE);
    const cr = await fetch(
      `https://graph.microsoft.com/v1.0/drives/${driveId}/items/${encodeURIComponent(parentId)}/children`,
      { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ name, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' }) }
    );
    if (cr.status === 409) {
      // already exists — find it among children
      const lr = await fetch(
        `https://graph.microsoft.com/v1.0/drives/${driveId}/items/${encodeURIComponent(parentId)}/children?$top=500&$select=id,webUrl,name`,
        { headers: { Authorization: 'Bearer ' + token } }
      );
      const ld = await lr.json();
      const found = (ld.value || []).find(x => x.name === name);
      if (found) return res.json({ ok: true, id: found.id, webUrl: found.webUrl, name: found.name });
      throw new Error('child-folder 409 but not found');
    }
    if (!cr.ok) throw new Error('child-folder failed ' + cr.status + ' ' + (await cr.text()).slice(0, 200));
    const d = await cr.json();
    res.json({ ok: true, id: d.id, webUrl: d.webUrl, name: d.name });
  } catch (err) {
    console.error('[onedrive]', req.method, req.path, err.message); res.status(502).json({ error: 'OneDrive operation failed' });
  }
});

// Resolve a sharing URL to the underlying drive item.
app.post('/api/onedrive/share', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  const { url } = req.body || {};
  if (!url) return res.status(400).json({ error: 'url is required' });
  try {
    const token = await getGraphAppToken();
    const u = String(url);
    const b64 = Buffer.from(u).toString('base64').replace(/=+$/, '').replace(/\//g, '_').replace(/\+/g, '-');
    const r = await fetch(
      `https://graph.microsoft.com/v1.0/shares/u!${b64}/driveItem?$select=id,webUrl,name,folder,parentReference`,
      { headers: { Authorization: 'Bearer ' + token } }
    );
    if (!r.ok) throw new Error('share resolve failed ' + r.status);
    const d = await r.json();
    // The app token can resolve links to any drive in the tenant; only answer for
    // items on the corporate drive, inside the folders the app may use.
    const driveId = await resolveCorporateDriveId(token);
    if (!d.parentReference || d.parentReference.driveId !== driveId || await isBlockedDriveItem(token, driveId, d.id, 'read', user)) {
      return res.status(403).json(ONEDRIVE_BLOCKED_RESPONSE);
    }
    res.json({ ok: true, id: d.id, webUrl: d.webUrl, name: d.name, isFolder: !!d.folder });
  } catch (err) {
    console.error('[onedrive]', req.method, req.path, err.message); res.status(502).json({ error: 'OneDrive operation failed' });
  }
});

// ========== QR PHONE-PAIRING AUTH (Phase C) ==========
// Desktop user starts a pairing — short-lived token encoded into a QR code.
app.post('/api/auth/qr/start', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  const { context } = req.body || {};
  try {
    // Invalidate any prior unused pairings for this user (caps active codes; complements single-use).
    const prior = await db.collection('qr_pairings').where('userId', '==', user.id).where('used', '==', false).get();
    if (!prior.empty) { const b = db.batch(); prior.docs.forEach((d) => b.delete(d.ref)); await b.commit(); }
    const pairingToken = crypto.randomBytes(24).toString('hex');
    await db.collection('qr_pairings').doc(pairingToken).set({
      token: pairingToken,
      userId: user.id,
      username: user.username,
      createdAt: Date.now(),
      expiresAt: Date.now() + 120000,
      used: false,
      ...(context && typeof context === 'object' ? { context } : {}),
    });
    if (context && typeof context === 'object') {
      await db.collection('scan_jobs').doc(pairingToken).set({
        jobId: pairingToken,
        userId: user.id,
        context,
        results: [],
        createdAt: Date.now(),
        expiresAt: Date.now() + 30 * 60000,
      });
    }
    res.json({ ok: true, pairingToken, expiresInMs: 120000 });
  } catch (err) {
    console.error('[qr/scan]', req.path, err.message); res.status(500).json({ error: 'Failed to start pairing' });
  }
});

// Phone scans the QR and exchanges the pairing token for a scanner session token. PUBLIC.
app.post('/api/auth/qr/exchange', async (req, res) => {
  const { pairingToken } = req.body || {};
  if (!pairingToken) return res.status(400).json({ error: 'pairingToken is required' });
  try {
    const pairRef = db.collection('qr_pairings').doc(pairingToken);
    // Atomically validate + mark used so a pairing token can never be exchanged twice (TOCTOU-safe).
    let pairing;
    try {
      pairing = await db.runTransaction(async (tx) => {
        const snap = await tx.get(pairRef);
        if (!snap.exists) { const e = new Error('Invalid code'); e.httpStatus = 404; throw e; }
        const p = snap.data();
        if (p.used === true) { const e = new Error('Code already used'); e.httpStatus = 410; throw e; }
        if (Date.now() > p.expiresAt) { const e = new Error('Code expired'); e.httpStatus = 410; throw e; }
        tx.update(pairRef, { used: true });
        return p;
      });
    } catch (e) {
      if (e.httpStatus) return res.status(e.httpStatus).json({ error: e.message });
      throw e;
    }
    const userDoc = await db.collection('users').doc(pairing.userId).get();
    if (!userDoc.exists) return res.status(404).json({ error: 'User not found' });
    const scannerToken = 'scan_' + crypto.randomBytes(24).toString('hex');
    // Expire at the next midnight in PH time (UTC+8), independent of the server's timezone.
    // Shift now into PH wall-clock, snap to next midnight, then shift back to real UTC.
    const PH_OFFSET = 8 * 3600000;
    const phMidnight = new Date(Date.now() + PH_OFFSET);
    phMidnight.setUTCHours(24, 0, 0, 0);
    const expiresAt = phMidnight.getTime() - PH_OFFSET;
    await db.collection('scanner_sessions').doc(sessionDocId(scannerToken)).set({
      userId: pairing.userId,
      username: pairing.username,
      createdAt: Date.now(),
      expiresAt,
    });
    res.json({ ok: true, token: scannerToken, user: userResponse(userDoc.id, userDoc.data()), expiresAt, context: pairing.context || null });
  } catch (err) {
    console.error('[qr/scan]', req.path, err.message); res.status(500).json({ error: 'Failed to exchange code' });
  }
});

// Desktop polls whether the QR has been scanned/paired yet.
app.get('/api/auth/qr/status', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  const { pairingToken } = req.query || {};
  if (!pairingToken) return res.status(400).json({ error: 'pairingToken is required' });
  try {
    const pairSnap = await db.collection('qr_pairings').doc(String(pairingToken)).get();
    const pairing = pairSnap.exists ? pairSnap.data() : null;
    res.json({ ok: true, paired: !!(pairing && pairing.used) });
  } catch (err) {
    console.error('[qr/scan]', req.path, err.message); res.status(500).json({ error: 'Failed to read pairing status' });
  }
});

// Phone posts a captured-and-uploaded receipt back to the scan job channel.
// Auth: scanner session (or login token) of the SAME user who started the job.
app.post('/api/scan-jobs/:jobId/result', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  const { jobId } = req.params;
  const { receipt } = req.body || {};
  if (!receipt || typeof receipt !== 'object' || !receipt.oneDriveId) {
    return res.status(400).json({ error: 'receipt with oneDriveId is required' });
  }
  // Bound the stored thumbnail so a doc can never blow the 1MB Firestore limit.
  const clean = {
    oneDriveId: String(receipt.oneDriveId),
    webUrl: receipt.webUrl ? String(receipt.webUrl) : '',
    filename: receipt.filename ? String(receipt.filename) : 'receipt.jpg',
  };
  if (typeof receipt.thumbnailDataUrl === 'string' && receipt.thumbnailDataUrl.length <= 18000) {
    clean.thumbnailDataUrl = receipt.thumbnailDataUrl;
  }
  if (receipt.parsed && typeof receipt.parsed === 'object') {
    const p = receipt.parsed;
    clean.parsed = {
      amount: typeof p.amount === 'number' ? p.amount : null,
      date: p.date ? String(p.date) : null,
      category: p.category ? String(p.category) : null,
      particulars: p.particulars ? String(p.particulars) : null,
      vendor: p.vendor ? String(p.vendor) : null,
      invoiceNo: p.invoiceNo ? String(p.invoiceNo) : null,
      deductible: typeof p.deductible === 'boolean' ? p.deductible : null,
      deductibleReason: p.deductibleReason ? String(p.deductibleReason) : null,
      customerInfoIssues: Array.isArray(p.customerInfoIssues)
        ? p.customerInfoIssues.filter((x) => typeof x === 'string').slice(0, 10).map((x) => String(x).slice(0, 300))
        : [],
      confidence: typeof p.confidence === 'number' ? p.confidence : null,
    };
  }
  try {
    const ref = db.collection('scan_jobs').doc(jobId);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) { const e = new Error('Scan job not found'); e.httpStatus = 404; throw e; }
      const job = snap.data();
      if (job.userId !== user.id) { const e = new Error('Forbidden'); e.httpStatus = 403; throw e; }
      const results = Array.isArray(job.results) ? job.results : [];
      if (results.length >= 50) { const e = new Error('Too many results'); e.httpStatus = 409; throw e; }
      results.push(clean);
      tx.update(ref, { results, updatedAt: Date.now() });
    });
    res.json({ ok: true });
  } catch (err) {
    if (err.httpStatus) return res.status(err.httpStatus).json({ error: err.message });
    console.error('[qr/scan]', req.path, err.message); res.status(500).json({ error: 'Failed to record scan result' });
  }
});

// Desktop polls for new receipts on a scan job. Owner-only. `since` = count already seen.
app.get('/api/scan-jobs/:jobId', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  const { jobId } = req.params;
  try {
    const snap = await db.collection('scan_jobs').doc(jobId).get();
    if (!snap.exists) return res.status(404).json({ error: 'Scan job not found' });
    const job = snap.data();
    if (job.userId !== user.id) return res.status(403).json({ error: 'Forbidden' });
    const all = Array.isArray(job.results) ? job.results : [];
    const since = Math.max(0, Number(req.query.since) || 0);
    res.json({ ok: true, results: all.slice(since), total: all.length });
  } catch (err) {
    console.error('[qr/scan]', req.path, err.message); res.status(500).json({ error: 'Failed to read scan job' });
  }
});

// --- BEGIN RECEIPT PARSING BLOCK ---
function extractJson(text) {
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) return fence[1].trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error('NO_JSON_IN_RESPONSE');
  return text.slice(start, end + 1);
}

const IOCT_CUSTOMER = { name: 'IO Control Technologie OPC', tinDigits: '697029976' };

// Levenshtein edit distance — tolerates OCR/typo wobble (e.g. "Techonologie"
// for "Technologie", anglicized "Technology") when matching the customer name.
function levenshtein(a, b) {
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = cur;
  }
  return prev[n];
}

function validateCustomerInfo(name, tin, address) {
  const norm = (s) => (typeof s === 'string' ? s : '').toLowerCase().replace(/ñ/g, 'n').replace(/[^a-z0-9]/g, '');
  const issues = [];
  const nName = norm(name);
  // Require the COMPLETE, correctly-spelled registered name. Allow only a single
  // OCR/handwriting slip (e.g. "TECHONOLOGIE" = 1 edit → OK) but reject WRONG
  // spellings like "Technology" (2 edits) and any abbreviation/incomplete name
  // (e.g. just "IO Control", or missing "OPC" = 3+ edits).
  const canonicalName = norm(IOCT_CUSTOMER.name); // "iocontroltechnologieopc"
  const nameOk = nName.length > 0 && levenshtein(nName, canonicalName) <= 1;
  if (!name || norm(name).length === 0) issues.push('Customer name is missing on the receipt');
  else if (!nameOk) issues.push(`Customer name on receipt ("${String(name).trim()}") does not match "IO Control Technologie OPC"`);
  const tinDigits = (typeof tin === 'string' ? tin : '').replace(/\D/g, '');
  const tinOk = tinDigits.startsWith(IOCT_CUSTOMER.tinDigits);
  if (!tin || tinDigits.length === 0) issues.push('Customer TIN is missing on the receipt');
  else if (!tinOk) issues.push(`Customer TIN on receipt ("${String(tin).trim()}") does not match 697-029-976`);
  const nAddr = norm(address);
  const addressOk = nAddr.includes('binan');
  if (!address || nAddr.length === 0) issues.push('Customer address is missing on the receipt');
  else if (!addressOk) issues.push(`Customer address on receipt ("${String(address).trim()}") does not look like Biñan, Laguna`);
  return { nameOk, tinOk, addressOk, issues };
}

function normalizeReceipt(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('INVALID_JSON_OBJECT');
  const safeNum = (val) => {
    if (typeof val !== 'number' && typeof val !== 'string') return null;
    if (typeof val === 'string' && val.trim() === '') return null;
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  };

  const allowedCategories = ['Tools / Direct', 'Gas', 'Materials', 'Transportation', 'Accommodation', '3rd Party Labor', 'Others'];
  const dateMatch = (typeof raw.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.date)) ? raw.date : null;
  const suggestedCategory = allowedCategories.includes(raw.suggestedCategory) ? raw.suggestedCategory : 'Others';

  let confidence = Number(raw.confidence);
  if (!Number.isFinite(confidence)) confidence = 0;
  confidence = Math.max(0, Math.min(1, confidence));

  const lineItems = Array.isArray(raw.lineItems) ? raw.lineItems.filter(item => item && typeof item === 'object').map(item => ({
    description: typeof item.description === 'string' ? item.description : String(item.description || ''),
    qty: safeNum(item.qty),
    unitPrice: safeNum(item.unitPrice),
    amount: safeNum(item.amount)
  })) : [];

  const allowedInvoiceTypes = ['Service Invoice', 'Sales Invoice', 'Official Receipt', 'Other'];
  const invoiceType = allowedInvoiceTypes.includes(raw.invoiceType) ? raw.invoiceType : null;
  const vatable = typeof raw.vatable === 'boolean' ? raw.vatable : null;
  const deductible = typeof raw.deductible === 'boolean' ? raw.deductible : null;
  const deductibleReason = (typeof raw.deductibleReason === 'string' && raw.deductibleReason.trim().length > 0) ? raw.deductibleReason.trim() : null;

  const customerName = (typeof raw.customerName === 'string' && raw.customerName.trim().length > 0) ? raw.customerName.trim() : null;
  const customerTin = (typeof raw.customerTin === 'string' && raw.customerTin.trim().length > 0) ? raw.customerTin.trim() : null;
  const customerAddress = (typeof raw.customerAddress === 'string' && raw.customerAddress.trim().length > 0) ? raw.customerAddress.trim() : null;
  const customerValidation = validateCustomerInfo(customerName, customerTin, customerAddress);

  const hasCustomerIssues = customerValidation.issues.length > 0;
  const finalDeductible = hasCustomerIssues ? false : deductible;
  const issuesPrefix = hasCustomerIssues
    ? customerValidation.issues.join('; ')
    : null;
  const finalDeductibleReason = hasCustomerIssues
    ? (deductibleReason ? `${issuesPrefix}. ${deductibleReason}` : issuesPrefix)
    : deductibleReason;

  return {
    vendor: typeof raw.vendor === 'string' ? raw.vendor : null,
    description: (typeof raw.description === 'string' && raw.description.trim().length > 0) ? raw.description.trim() : null,
    invoiceNumber: (typeof raw.invoiceNumber === 'string' && raw.invoiceNumber.trim().length > 0) ? raw.invoiceNumber.trim() : null,
    invoiceType,
    date: dateMatch,
    currency: (typeof raw.currency === 'string' && raw.currency.trim().length > 0) ? raw.currency.trim() : 'PHP',
    subtotal: safeNum(raw.subtotal),
    tax: safeNum(raw.tax),
    vatable,
    total: safeNum(raw.total),
    paymentMethod: typeof raw.paymentMethod === 'string' ? raw.paymentMethod : null,
    suggestedCategory,
    deductible: finalDeductible,
    deductibleReason: finalDeductibleReason,
    customerName,
    customerTin,
    customerAddress,
    customerValidation,
    lineItems,
    confidence
  };
}

async function parseReceiptWithGemini(imageBase64, mimeType) {
  const { GoogleGenerativeAI } = require('@google/generative-ai'); // Lazy require
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY not configured');

  const genAI = new GoogleGenerativeAI(apiKey);
  const modelName = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  const model = genAI.getGenerativeModel({ model: modelName, generationConfig: { responseMimeType: 'application/json' } });

  const RECEIPT_PROMPT = `You are an expert AI data extraction assistant. Extract receipt data from the provided image/pdf into a strict JSON object.
Do NOT wrap the output in markdown code blocks. Output ONLY valid, parsable JSON.
If a value is not found or unreadable, use null.
Remove all currency symbols (e.g., ', '₱', 'PHP') and commas from numeric values before outputting.

CURRENCY RULES (the company books in Philippine pesos):
- The peso sign '₱' looks like a 'P' with one or two horizontal strokes. It is NOT a dollar sign '$'. Amounts written with '₱' are PHP.
- Read EVERY page of a multi-page document before answering.
- If the document states amounts in a foreign currency (e.g. USD) AND also gives the Philippine peso equivalent anywhere (e.g. a "Tax Information" block with "Total Charges (including VAT) PHP 582.30", or an exchange-rate line), use the PHP figures for subtotal, tax and total and set currency to "PHP". Use the peso total INCLUDING VAT as "total", the peso VAT as "tax", and the peso amount before VAT as "subtotal".
- Only report a foreign currency when no peso amount appears anywhere in the document.

The JSON MUST exactly match this structure:
{
  "vendor": "The SELLER's business / trade name — the main business name printed prominently at the TOP of the receipt (the letterhead/header), e.g. 'HOUSEOFCARDSPH DESKTOP PUBLISHING SERVICES'. Use this business/trade name. Do NOT use the proprietor's / owner's personal name even if present — ignore any name labeled 'Prop.', 'Proprietor', or 'Owner' (e.g. 'John Joebee W. Capino - Prop.' is the owner, NOT the vendor). Also prefer the registered business over a franchise/brand/logo (e.g. a Petron station's dealer 'Primera Una Gas Management Trading Inc.' rather than 'Petron'). String or null",
  "customerName": "The CUSTOMER / buyer name written on the receipt — the 'Customer Name' / 'Sold To' / 'Registered Name' of the PURCHASER (NOT the seller). String or null",
  "customerTin": "The CUSTOMER's TIN as written on the receipt (the buyer's TIN, NOT the seller's). String or null",
  "customerAddress": "The CUSTOMER's address as written on the receipt (the buyer's address). String or null",
  "description": "Short plain summary of the goods or services purchased (e.g. 'Business cards', 'Diesel fuel', 'Office supplies'). Read the 'description / nature of service / particulars' area and any line items. Do NOT just repeat the vendor name. String or null",
  "invoiceNumber": "The receipt/invoice serial number exactly as printed (e.g. the 'No.' value, OR/SI number). String or null",
  "invoiceType": "The document type from its title/header. One of: 'Service Invoice', 'Sales Invoice', 'Official Receipt', 'Other', or null",
  "date": "YYYY-MM-DD string or null",
  "currency": "String, use 'PHP' if not explicitly stated otherwise",
  "subtotal": Number or null,
  "tax": "The VAT / tax amount as a number, or null if none. Non-VAT receipts have null.",
  "vatable": "Boolean: true if this is a VAT receipt (VAT-registered, shows a VAT amount or '12% VAT'); false if it is explicitly NON-VAT; null if unclear",
  "total": Number or null,
  "paymentMethod": "String or null",
  "suggestedCategory": "Must be exactly one of: 'Tools / Direct', 'Gas', 'Materials', 'Transportation', 'Accommodation', '3rd Party Labor', 'Others'. Guess the best fit based on vendor and items.",
  "deductible": "Boolean: true if this is a legitimate, substantiated BUSINESS expense that can be written off / claimed as an income-tax-deductible expense — i.e. it is an ordinary business purchase AND the document is a valid BIR receipt/invoice (shows the seller's registered name + VAT REG TIN, and a serial number). Set false for clearly personal/non-business items, or when the document is an informal/incomplete receipt that would not substantiate a deduction. null if unclear.",
  "deductibleReason": "Short plain reason for the deductible value (e.g. 'Valid Sales Invoice with seller TIN — fuel for operations', or 'No seller TIN / informal receipt'). String or null",
  "confidence": Number between 0.0 and 1.0 indicating extraction quality,
  "lineItems": [
    {
      "description": "String",
      "qty": Number or null,
      "unitPrice": Number or null,
      "amount": Number or null
    }
  ]
}`;

  const result = await model.generateContent([
    { text: RECEIPT_PROMPT },
    { inlineData: { mimeType, data: imageBase64.replace(/^data:.*?;base64,/, '') } }
  ]);

  const text = result.response.text();
  const jsonStr = extractJson(text);
  const parsed = JSON.parse(jsonStr);
  return normalizeReceipt(parsed);
}

app.post('/api/receipts/parse', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ ok: false, error: 'Unauthorized' });
  try {
    const budget = await loginThrottle.hit('ai-receipt', String(user.id));
    if (budget.locked) return res.status(429).json({ ok: false, error: tooManyAttempts(budget.retryAfterMs) });
  } catch (e) {
    // Each call costs money: if the limit can't be checked, don't make the call.
    console.warn('[receipts] rate-limit check failed, refusing:', e.message);
    return res.status(503).json({ ok: false, error: 'Receipt reading is busy; try again in a moment' });
  }

  const { imageBase64, mimeType } = req.body || {};
  if (!imageBase64 || typeof imageBase64 !== 'string') {
    return res.status(400).json({ ok: false, error: 'Missing or invalid imageBase64' });
  }

  const allowedMimes = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'application/pdf'];
  if (!mimeType || !allowedMimes.includes(mimeType)) {
    return res.status(400).json({ ok: false, error: 'Unsupported mimeType. Allowed: jpeg, png, webp, heic, heif, pdf' });
  }

  try {
    const receipt = await parseReceiptWithGemini(imageBase64, mimeType);
    return res.json({ ok: true, receipt });
  } catch (err) {
    if (err.message === 'GEMINI_API_KEY not configured') {
      return res.status(500).json({ ok: false, error: err.message });
    }
    console.error('[ReceiptParse Error]', err.message);
    return res.status(502).json({ ok: false, error: 'Failed to read the receipt; enter the details by hand' });
  }
});
async function detectCropWithGemini(imageBase64, mimeType) {
  const { GoogleGenerativeAI } = require('@google/generative-ai');
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY not configured');

  const genAI = new GoogleGenerativeAI(apiKey);
  const modelName = process.env.GEMINI_CROP_MODEL || 'gemini-3.5-flash-lite';
  const model = genAI.getGenerativeModel({ model: modelName, generationConfig: { responseMimeType: 'application/json' } });

  const CROP_PROMPT = `Locate the document, receipt, or piece of paper in this photo and return the coordinates of its 4 corners.
Output ONLY valid JSON — no markdown, no explanation.
Coordinates are fractions from 0.0 to 1.0 relative to image size (0,0 = top-left corner, 1,1 = bottom-right corner).
Return corners in this exact order: topLeft, topRight, bottomRight, bottomLeft.
Example: {"topLeft":{"x":0.05,"y":0.1},"topRight":{"x":0.9,"y":0.08},"bottomRight":{"x":0.92,"y":0.95},"bottomLeft":{"x":0.04,"y":0.93}}
Include the entire paper and every printed line, including faint edges and totals; never select only the text block.
If several receipts are visible, corners are obscured, or the paper boundary is uncertain, return: null`;

  const result = await model.generateContent([
    { text: CROP_PROMPT },
    { inlineData: { mimeType, data: imageBase64.replace(/^data:.*?;base64,/, '') } },
  ]);

  const text = result.response.text();
  if (text.trim() === 'null') return null;
  const jsonStr = extractJson(text);
  const parsed = JSON.parse(jsonStr);
  return require('./server/receiptCrop').normalizeReceiptCrop(parsed);
}

app.post('/api/receipts/detect-crop', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ ok: false, error: 'Unauthorized' });
  try {
    const budget = await loginThrottle.hit('ai-receipt', String(user.id));
    if (budget.locked) return res.status(429).json({ ok: false, error: tooManyAttempts(budget.retryAfterMs) });
  } catch (e) {
    // Each call costs money: if the limit can't be checked, don't make the call.
    console.warn('[receipts] rate-limit check failed, refusing:', e.message);
    return res.status(503).json({ ok: false, error: 'Receipt reading is busy; try again in a moment' });
  }

  const { imageBase64, mimeType } = req.body || {};
  if (!imageBase64 || typeof imageBase64 !== 'string') {
    return res.status(400).json({ ok: false, error: 'Missing imageBase64' });
  }

  // Pictures only, and no bigger than an upload may be.
  const cropMime = typeof mimeType === 'string' && /^image\/(jpeg|png|webp|heic|heif)$/i.test(mimeType) ? mimeType.toLowerCase() : 'image/jpeg';
  if (Math.floor(imageBase64.length * 3 / 4) > ONEDRIVE_MAX_UPLOAD_BYTES) return res.status(400).json({ ok: false, error: 'Image is too large' });
  try {
    const quad = await detectCropWithGemini(imageBase64, cropMime);
    return res.json({ ok: true, quad });
  } catch (err) {
    console.error('[CropDetect Error]', err.message);
    return res.status(502).json({ ok: false, error: 'Could not detect the receipt edges' });
  }
});

// POST /api/receipts/check-duplicates — cross-checks a batch of candidate receipts
// (from client-side scans, before they're saved) against everything already stored:
// project_expenses, overhead_expenses, and liquidation rows (rows_json/receipts_json).
// In-memory scan over the three collections, same pattern as /api/finance/pnl — these
// collections are small (a few hundred docs), no composite index needed.
function normInvoice(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}
function normSupplier(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}
// Coerce to a finite number ONLY for actual numbers or non-empty numeric strings;
// null/undefined/''/NaN all return null (never coerce to 0, which would otherwise
// falsely match against unset/zero amounts). Mirrored client-side in
// receiptDuplicateService.ts — keep both in sync.
function toFiniteAmount(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function amountsEqual(a, b) {
  const na = toFiniteAmount(a);
  const nb = toFiniteAmount(b);
  return na !== null && nb !== null && Math.abs(na - nb) < 0.01;
}

app.post('/api/receipts/check-duplicates', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  const isAdmin = user.role === 'superadmin' || user.role === 'admin';
  const isTaxFiler = user.role === 'tax_filer';

  const { candidates } = req.body || {};
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return res.status(400).json({ success: false, error: 'candidates must be a non-empty array' });
  }
  if (candidates.length > 25) {
    return res.status(400).json({ success: false, error: 'candidates array exceeds max of 25' });
  }

  try {
    const [projectExpSnap, overheadExpSnap, liqSnap] = await Promise.all([
      db.collection('project_expenses').get(),
      db.collection('overhead_expenses').get(),
      db.collection('liquidations').get(),
    ]);

    // Build a flat list of "records" (image hash, invoice, supplier, amount, date) to
    // match candidates against, tagged with enough provenance to build a match entry.
    // `visible` mirrors the ownership/role rules of the sibling GET routes for the same
    // collection (GET /api/project-expenses, GET /api/overhead-expenses, GET /api/liquidations)
    // so a caller who couldn't normally see a record only gets a redacted match for it.
    const records = [];

    // Sibling rule (GET /api/project-expenses): non-admin, non-tax_filer callers see only
    // rows they created OR system-generated sync rows (po_sync/liquidation_sync/migrated).
    const SYNC_SOURCE_TYPES = new Set(['po_sync', 'liquidation_sync', 'migrated']);
    for (const doc of projectExpSnap.docs) {
      const d = doc.data();
      const visible = isAdmin || isTaxFiler || d.createdBy === user.id || SYNC_SOURCE_TYPES.has(d.sourceType);
      records.push({
        source: 'project_expense',
        id: doc.id,
        liquidationId: null,
        formNo: null,
        projectId: d.projectId || null,
        projectName: d.projectName || null,
        supplier: d.supplier || null,
        invoiceNo: d.invoiceNo || null,
        amount: d.amount,
        date: d.date || null,
        description: d.description || null,
        imageHash: d.imageHash || null,
        createdBy: d.createdBy || null,
        createdAt: d.createdAt || null,
        visible,
      });
    }

    // Sibling rule (GET /api/overhead-expenses): non-admin, non-tax_filer callers see only
    // rows they created.
    for (const doc of overheadExpSnap.docs) {
      const d = doc.data();
      const visible = isAdmin || isTaxFiler || d.createdBy === user.id;
      records.push({
        source: 'overhead_expense',
        id: doc.id,
        liquidationId: null,
        formNo: null,
        projectId: null,
        projectName: null,
        supplier: d.supplier || null,
        invoiceNo: d.invoiceNo || null,
        amount: d.amount,
        date: d.date || null,
        description: d.description || null,
        imageHash: d.imageHash || null,
        createdBy: d.createdBy || null,
        createdAt: d.createdAt || null,
        visible,
      });
    }

    // Sibling rule (GET /api/liquidations): non-admin callers see only liquidations whose
    // user_id matches them (no tax_filer carve-out on this route).
    for (const doc of liqSnap.docs) {
      const d = doc.data();
      const visible = isAdmin || d.user_id === user.id;
      let rows = [];
      let receipts = [];
      try { const parsed = JSON.parse(d.rows_json || '[]'); rows = Array.isArray(parsed) ? parsed : []; } catch (e) { rows = []; }
      try { const parsed = JSON.parse(d.receipts_json || '[]'); receipts = Array.isArray(parsed) ? parsed : []; } catch (e) { receipts = []; }
      for (const row of rows) {
        try {
          if (!row || !row.id) continue;
          // Any receipt attached to this row carries its image hash (if the client set one).
          const rowReceipt = receipts.find(r => r && r.rowId === row.id && r.imageHash);
          records.push({
            source: 'liquidation_row',
            id: row.id,
            liquidationId: doc.id,
            formNo: d.form_no || null,
            projectId: row.projectId || null,
            projectName: row.projectName || null,
            supplier: row.supplier || null,
            invoiceNo: row.invoiceNo || null,
            amount: row.amount,
            date: row.date || null,
            description: row.particulars || null,
            imageHash: rowReceipt ? rowReceipt.imageHash : null,
            createdBy: d.employee_name || null,
            createdAt: null,
            visible,
          });
        } catch (rowErr) {
          // Skip just this malformed row rather than failing the whole request.
          console.error('[check-duplicates] Skipping malformed liquidation row', doc.id, rowErr.message);
        }
      }
    }

    const toMatchEntry = (rec, matchType) => {
      if (!rec.visible) {
        // Redact: keep only what's needed to tell the user "something matched", not what it is.
        return {
          source: rec.source,
          matchType,
          redacted: true,
        };
      }
      return {
        source: rec.source,
        id: rec.id,
        liquidationId: rec.liquidationId,
        formNo: rec.formNo,
        projectId: rec.projectId,
        projectName: rec.projectName,
        supplier: rec.supplier,
        invoiceNo: rec.invoiceNo,
        amount: rec.amount,
        date: rec.date,
        description: rec.description,
        matchType,
        createdBy: rec.createdBy,
        createdAt: rec.createdAt,
      };
    };

    const results = candidates.map(candidate => {
      const key = candidate && candidate.key;
      const candImageHash = candidate && candidate.imageHash ? String(candidate.imageHash) : '';
      const candInvoice = normInvoice(candidate && candidate.invoiceNo);
      const candSupplier = normSupplier(candidate && candidate.supplier);
      const candAmount = candidate && candidate.amount;
      const candDate = candidate && candidate.date ? String(candidate.date) : '';

      const matches = [];
      for (const rec of records) {
        let matchType = null;

        if (candImageHash && rec.imageHash && candImageHash === String(rec.imageHash)) {
          matchType = 'image_hash';
        } else {
          const recInvoice = normInvoice(rec.invoiceNo);
          const recSupplier = normSupplier(rec.supplier);
          if (candInvoice && recInvoice && candInvoice === recInvoice &&
              (candSupplier && recSupplier && candSupplier === recSupplier || amountsEqual(candAmount, rec.amount))) {
            matchType = 'invoice';
          } else if (candSupplier && recSupplier && candSupplier === recSupplier &&
                     amountsEqual(candAmount, rec.amount) &&
                     candDate && rec.date && candDate === String(rec.date)) {
            matchType = 'content';
          }
        }

        if (matchType) {
          matches.push(toMatchEntry(rec, matchType));
        }
      }

      // Strongest match first (image_hash > invoice > content), cap at 5.
      const rank = { image_hash: 0, invoice: 1, content: 2 };
      matches.sort((a, b) => rank[a.matchType] - rank[b.matchType]);

      return { key, matches: matches.slice(0, 5) };
    });

    res.json({ success: true, results });
  } catch (err) {
    console.error('Error checking receipt duplicates:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});
// --- END RECEIPT PARSING BLOCK ---

// ========== OVERHEAD EXPENSES ==========
// Firestore collection: overhead_expenses
// Company expenses NOT tied to any project (rent, utilities, supplies, subs).
// Fields: description, amount, date (YYYY-MM-DD), category, createdAt (ISO),
//   createdBy (userId), sourceType (manual|receipt_scan), optional updatedAt,
//   optional receiptRef { oneDriveId, webUrl, filename }.
// Queries are equality-only (where createdBy ==) + in-memory sort, so Firestore
// automatic single-field indexes cover them — NO composite index needed.

app.get('/api/overhead-expenses/summary', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  const isAdmin = user.role === 'superadmin' || user.role === 'admin';
  try {
    const { year } = req.query;
    let query = db.collection('overhead_expenses');
    if (!isAdmin) query = query.where('createdBy', '==', user.id);
    const snap = await query.get();
    let rows = snap.docs.map(doc => doc.data());
    if (year) rows = rows.filter(r => r.date && String(r.date).startsWith(String(year)));
    const total = rows.reduce((s, r) => s + (Number(r.amount) || 0), 0);
    res.json({ success: true, total, count: rows.length, year: year || 'all' });
  } catch (err) {
    console.error('Error fetching overhead_expenses summary:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

// GET /api/finance/pnl?year=YYYY — company-wide income statement (Profit & Loss).
// Aggregates invoices (revenue, accrual), project_expenses (cost of services) and
// overhead_expenses (operating expenses) for the given year. In-memory date-prefix
// filtering mirrors the summary endpoints — NO composite index required.
// COMPANY-WIDE for all authenticated users (management report; no per-user scoping).
// What the company owes people for costs they paid themselves (server/dueToPeople.js).
app.get('/api/finance/due-to-people', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  if (user.role !== 'superadmin' && user.role !== 'admin') return res.status(403).json({ success: false, error: 'Forbidden' });
  try {
    const [reimbSnap, draftSnap] = await Promise.all([
      db.collection('reimbursements').where('status', '==', 'pending').get(),
      db.collection('liquidations').where('status', '==', 'draft').get(),
    ]);
    const summary = require('./server/dueToPeople').summarizeDueToPeople(
      reimbSnap.docs.map(d => ({ id: d.id, ...d.data() })),
      draftSnap.docs.map(d => { const x = d.data(); return { id: d.id, user_id: x.user_id, employee_name: x.employee_name, total_amount: x.total_amount, form_no: x.form_no, updated_at: x.updated_at }; }),
    );
    res.json({ success: true, ...summary });
  } catch (err) {
    console.error('Error computing due-to-people:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

app.get('/api/finance/pnl', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  // P&L is a management report — superadmin only (no per-user/role separation yet).
  if (user.role !== 'superadmin') return res.status(403).json({ success: false, error: 'Forbidden' });
  try {
    const year = req.query.year ? String(req.query.year) : String(new Date().getFullYear());
    const [invoicesSnap, projExpSnap, overExpSnap] = await Promise.all([
      db.collection('invoices').get(),
      db.collection('project_expenses').get(),
      db.collection('overhead_expenses').get(),
    ]);

    let revenue = 0, revenueCollected = 0, invoiceCount = 0;
    invoicesSnap.docs.forEach(doc => {
      const d = doc.data();
      if (d.invoice_date && String(d.invoice_date).startsWith(year)) {
        revenue += Number(d.amount) || 0;
        revenueCollected += Number(d.amount_collected) || 0;
        invoiceCount++;
      }
    });

    let costOfServices = 0;
    projExpSnap.docs.forEach(doc => {
      const d = doc.data();
      if (d.date && String(d.date).startsWith(year)) {
        costOfServices += Number(d.amount) || 0;
      }
    });

    let operatingExpenses = 0;
    // BIR 2551Q payments recorded under Taxes & Licenses are the percentage tax
    // itself; they go on the percentage-tax line below, not in OPEX as well.
    let percentageTaxPaid = 0;
    const catMap = {};
    overExpSnap.docs.forEach(doc => {
      const d = doc.data();
      if (d.date && String(d.date).startsWith(year)) {
        const amt = Number(d.amount) || 0;
        if (d.category === 'Taxes & Licenses' && /2551Q|percentage tax/i.test(`${d.description || ''} ${d.remarks || ''}`)) {
          percentageTaxPaid += amt;
          return;
        }
        operatingExpenses += amt;
        const cat = d.category || 'Uncategorized';
        catMap[cat] = (catMap[cat] || 0) + amt;
      }
    });
    const overheadByCategory = Object.entries(catMap)
      .map(([category, amount]) => ({ category, amount }))
      .sort((a, b) => b.amount - a.amount);

    const grossProfit = revenue - costOfServices;
    const grossMarginPct = revenue > 0 ? (grossProfit / revenue) * 100 : 0;
    const operatingIncome = grossProfit - operatingExpenses;
    const percentageTaxEstimate = revenueCollected * 0.03; // PH 2551Q: 3% on gross receipts (collected), not accrual
    // Until every quarter is filed, recorded payments trail the estimate; never count both.
    const percentageTax = Math.max(percentageTaxEstimate, percentageTaxPaid);
    const netIncomeBeforeIncomeTax = operatingIncome - percentageTax;

    res.json({
      success: true,
      year,
      generatedAt: new Date().toISOString(),
      revenue,
      revenueCollected,
      invoiceCount,
      costOfServices,
      grossProfit,
      grossMarginPct,
      operatingExpenses,
      overheadByCategory,
      operatingIncome,
      percentageTaxEstimate,
      percentageTaxPaid,
      percentageTax,
      netIncomeBeforeIncomeTax,
    });
  } catch (err) {
    console.error('Error computing finance P&L:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

app.get('/api/overhead-expenses', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  const isAdmin = user.role === 'superadmin' || user.role === 'admin';
  try {
    const { year, category } = req.query;
    let query = db.collection('overhead_expenses');
    // tax_filer needs full visibility for BIR substantiation (Tax Filer Ledger) — it's a
    // read-only role; write access stays admin/owner-gated separately in the PATCH handler below.
    if (!isAdmin && user.role !== 'tax_filer') query = query.where('createdBy', '==', user.id);
    if (category) query = query.where('category', '==', String(category));
    const snap = await query.get();
    let rows = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    if (year) rows = rows.filter(r => r.date && String(r.date).startsWith(String(year)));
    rows.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    res.json({ success: true, expenses: rows });
  } catch (err) {
    console.error('Error fetching overhead_expenses:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

app.post('/api/overhead-expenses', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  try {
    const staffError = await vetExpenseWriteForStaff(user, req.body || {});
    if (staffError) return res.status(403).json({ success: false, error: staffError });
    const body = req.body;
    const now = new Date().toISOString();
    if (Array.isArray(body.expenses)) {
      let toInsert = body.expenses.filter(e => Number(e.amount) > 0);
      if (toInsert.length === 0) return res.status(400).json({ success: false, error: 'No valid expenses in array' });
      // Server-side dedup for liquidation-sourced rows, mirroring project-expenses —
      // prevents duplicates when a liquidation is re-synced (e.g. re-proposing an edit).
      const hasLiqRows = toInsert.some(e => e.sourceLiquidationId);
      if (hasLiqRows) {
        const liqKey = (e) => e.sourceLiquidationId && e.sourceLiquidationRowId ? `liq:${e.sourceLiquidationId}:${e.sourceLiquidationRowId}` : null;
        const liqIds = [...new Set(toInsert.filter(e => e.sourceLiquidationId).map(e => String(e.sourceLiquidationId)))];
        const existingKeys = new Set();
        for (let i = 0; i < liqIds.length; i += 10) {
          const chunkIds = liqIds.slice(i, i + 10);
          const snap = await db.collection('overhead_expenses')
            .where('sourceType', '==', 'liquidation_sync')
            .where('sourceLiquidationId', 'in', chunkIds).get();
          snap.docs.forEach(d => { const k = liqKey(d.data()); if (k) existingKeys.add(k); });
        }
        // A row already filed under a project is recorded too; and the same row
        // listed twice in this request counts once.
        for (const liqId of liqIds) {
          const snap = await db.collection('project_expenses').where('sourceLiquidationId', '==', liqId).get();
          snap.docs.forEach(d => { const k = liqKey(d.data()); if (k) existingKeys.add(k); });
        }
        toInsert = toInsert.filter(e => {
          const k = liqKey(e);
          if (!k) return true;
          if (existingKeys.has(k)) return false;
          existingKeys.add(k);
          return true;
        });
        if (toInsert.length === 0) {
          return res.status(200).json({ success: true, count: 0, expenses: [], message: 'All expenses already synced' });
        }
      }
      const inserted = [];
      for (let i = 0; i < toInsert.length; i += 499) {
        const chunk = toInsert.slice(i, i + 499);
        const batch = db.batch();
        for (const exp of chunk) {
          const ref = db.collection('overhead_expenses').doc();
          const doc = {
            description: exp.description || '',
            amount: Number(exp.amount),
            date: exp.date || now.slice(0, 10),
            category: exp.category || 'Others',
            createdAt: exp.createdAt || now,
            createdBy: user.id,
            sourceType: exp.sourceType || 'manual',
          };
          if (exp.sourceLiquidationId) doc.sourceLiquidationId = exp.sourceLiquidationId;
          if (exp.sourceLiquidationRowId) doc.sourceLiquidationRowId = exp.sourceLiquidationRowId;
          if (exp.liquidationFiledBy) doc.liquidationFiledBy = String(exp.liquidationFiledBy);
          if (exp.liquidationFiledAt) doc.liquidationFiledAt = String(exp.liquidationFiledAt);
          if (exp.sourceCaId) doc.sourceCaId = exp.sourceCaId;
          if (exp.receiptRef) doc.receiptRef = exp.receiptRef;
          if (exp.remarks) doc.remarks = String(exp.remarks);
          if (exp.supplier) doc.supplier = String(exp.supplier);
          if (exp.invoiceNo) doc.invoiceNo = String(exp.invoiceNo);
          if (exp.invoiceType) doc.invoiceType = String(exp.invoiceType);
          if (exp.tin) doc.tin = String(exp.tin);
          if (exp.imageHash) doc.imageHash = String(exp.imageHash);
          if (exp.vat != null && Number.isFinite(Number(exp.vat))) doc.vat = Number(exp.vat);
          if (typeof exp.deductible === 'boolean') doc.deductible = exp.deductible;
          if (exp.deductibleReason) doc.deductibleReason = String(exp.deductibleReason);
          const fundingSource = normalizeFundingSource(exp.fundingSource);
          // A liquidation row is recorded by its liquidation; it never doubles as capital.
          if (fundingSource && !(doc.sourceType === 'liquidation_sync' && isEquityFunding(fundingSource))) doc.fundingSource = fundingSource;
          batch.set(ref, doc);
          inserted.push({ id: ref.id, ...doc });
        }
        await batch.commit();
      }
      const outOfPocketInserted = inserted.filter(exp => isEquityFunding(exp.fundingSource));
      await Promise.all(outOfPocketInserted.map(exp => syncExpenseFundingInvestment(exp.id, 'overhead_expenses', exp)));
      return res.status(201).json({ success: true, count: inserted.length, expenses: inserted });
    }
    const { description, remarks, amount, date, category, sourceType, receiptRef,
            sourceLiquidationId, sourceLiquidationRowId, liquidationFiledBy, liquidationFiledAt, sourceCaId,
            supplier, invoiceNo, invoiceType, vat, tin, imageHash, deductible, deductibleReason, fundingSource } = body;
    if (!amount) return res.status(400).json({ success: false, error: 'amount is required' });
    const doc = {
      description: description || '',
      amount: Number(amount),
      date: date || now.slice(0, 10),
      category: category || 'Others',
      createdAt: now,
      createdBy: user.id,
      sourceType: sourceType || 'manual',
    };
    if (sourceLiquidationId) doc.sourceLiquidationId = sourceLiquidationId;
    if (sourceLiquidationRowId) doc.sourceLiquidationRowId = sourceLiquidationRowId;
    if (liquidationFiledBy) doc.liquidationFiledBy = String(liquidationFiledBy);
    if (liquidationFiledAt) doc.liquidationFiledAt = String(liquidationFiledAt);
    if (sourceCaId) doc.sourceCaId = sourceCaId;
    if (receiptRef) doc.receiptRef = receiptRef;
    if (remarks) doc.remarks = String(remarks);
    if (supplier) doc.supplier = String(supplier);
    if (invoiceNo) doc.invoiceNo = String(invoiceNo);
    if (invoiceType) doc.invoiceType = String(invoiceType);
    if (tin) doc.tin = String(tin);
    if (imageHash) doc.imageHash = String(imageHash);
    if (vat != null && Number.isFinite(Number(vat))) doc.vat = Number(vat);
    if (typeof deductible === 'boolean') doc.deductible = deductible;
    if (deductibleReason) doc.deductibleReason = String(deductibleReason);
    const normalizedFunding = normalizeFundingSource(fundingSource);
    if (normalizedFunding) doc.fundingSource = normalizedFunding;
    const ref = await db.collection('overhead_expenses').add(doc);
    if (doc.fundingSource) await syncExpenseFundingInvestment(ref.id, 'overhead_expenses', doc);
    res.status(201).json({ success: true, expense: { id: ref.id, ...doc } });
  } catch (err) {
    console.error('Error creating overhead_expense:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

app.patch('/api/overhead-expenses/:id', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  const isAdmin = user.role === 'superadmin' || user.role === 'admin';
  try {
    const ref = db.collection('overhead_expenses').doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ success: false, error: 'Not found' });
    const patchProblem = expensePatchProblem(user, snap.data(), req.body || {});
    if (patchProblem) return res.status(patchProblem.status).json({ success: false, error: patchProblem.error });
    const allowed = {};
    const { description, remarks, amount, date, category, receiptRef, supplier, invoiceNo, invoiceType, vat, tin, imageHash, deductible, deductibleReason, fundingSource } = req.body;
    if (description !== undefined) allowed.description = String(description);
    if (remarks !== undefined) allowed.remarks = String(remarks);
    if (amount !== undefined) allowed.amount = Number(amount);
    if (date !== undefined) allowed.date = String(date);
    if (category !== undefined) allowed.category = String(category);
    if (receiptRef !== undefined) allowed.receiptRef = receiptRef;
    if (supplier !== undefined) allowed.supplier = String(supplier);
    if (invoiceNo !== undefined) allowed.invoiceNo = String(invoiceNo);
    if (invoiceType !== undefined) allowed.invoiceType = String(invoiceType);
    if (vat !== undefined && Number.isFinite(Number(vat))) allowed.vat = Number(vat);
    if (tin !== undefined) allowed.tin = String(tin);
    if (imageHash !== undefined) allowed.imageHash = imageHash == null ? null : String(imageHash);
    if (typeof deductible === 'boolean') allowed.deductible = deductible;
    else if (deductible === null) allowed.deductible = null;
    if (deductibleReason !== undefined) allowed.deductibleReason = deductibleReason == null ? null : String(deductibleReason);
    if (fundingSource !== undefined) {
      const nf = normalizeFundingSource(fundingSource);
      const fundingError = liquidationEquityError(snap.data(), nf);
      if (fundingError) return res.status(400).json({ success: false, error: fundingError });
      allowed.fundingSource = nf || FieldValue.delete();
    }
    allowed.updatedAt = new Date().toISOString();
    await ref.update(allowed);
    const updated = await ref.get();
    await syncExpenseFundingInvestment(updated.id, 'overhead_expenses', updated.data());
    res.json({ success: true, expense: { id: updated.id, ...updated.data() } });
  } catch (err) {
    console.error('Error updating overhead_expense:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

app.delete('/api/overhead-expenses/:id', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  const isAdmin = user.role === 'superadmin' || user.role === 'admin';
  try {
    const ref = db.collection('overhead_expenses').doc(req.params.id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ success: false, error: 'Not found' });
    if (!isAdmin && doc.data().createdBy !== user.id) {
      return res.status(403).json({ success: false, error: 'Forbidden' });
    }
    if (!isAdmin && isSyncedExpense(doc.data())) {
      return res.status(403).json({ success: false, error: 'This expense came from a liquidation or payroll; ask an admin to remove it' });
    }
    await ref.delete();
    await syncExpenseFundingInvestment(req.params.id, 'overhead_expenses', {});
    res.json({ success: true });
  } catch (err) {
    console.error('Error deleting overhead_expense:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

// ---------------------------------------------------------------------------
// Overhead <-> project expense transfer. Since the two collections stay separate
// (unification is UI-layer only), "move this expense" is a copy-into-target +
// delete-original, done in one Firestore batch so the cost can never exist in
// both (or neither) collection. Sync-sourced rows are refused: their origin job
// (PO/liquidation/payroll re-sync) would recreate the original and double-count.
// ---------------------------------------------------------------------------
const SYNC_SOURCE_TYPES_NO_CONVERT = new Set(['po_sync', 'liquidation_sync', 'payroll_sync']);

function convertibleExpenseOrError(docSnap, user, isAdmin) {
  if (!docSnap.exists) return { error: { status: 404, message: 'Not found' } };
  const data = docSnap.data();
  if (!isAdmin && data.createdBy !== user.id) return { error: { status: 403, message: 'Forbidden' } };
  if (SYNC_SOURCE_TYPES_NO_CONVERT.has(data.sourceType) || docSnap.id.startsWith('payroll_sync_')) {
    return { error: { status: 400, message: 'System-synced expenses cannot be moved — the source sync would recreate them.' } };
  }
  return { data };
}

// Fields shared by both collections that survive a move unchanged.
function portableExpenseFields(data) {
  const out = {
    description: data.description || '',
    amount: Number(data.amount) || 0,
    date: data.date,
    category: data.category || 'Others',
    createdAt: data.createdAt,
    createdBy: data.createdBy,
    sourceType: data.sourceType || 'manual',
  };
  for (const k of ['receiptRef', 'supplier', 'invoiceNo', 'invoiceType', 'vat', 'tin', 'deductible', 'deductibleReason', 'fundingSource', 'imageHash']) {
    if (data[k] !== undefined) out[k] = data[k];
  }
  return out;
}

app.post('/api/overhead-expenses/:id/convert-to-project', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  const isAdmin = user.role === 'superadmin' || user.role === 'admin';
  try {
    const { projectId, projectName, category } = req.body;
    if (!projectId) return res.status(400).json({ success: false, error: 'projectId is required' });
    const oldRef = db.collection('overhead_expenses').doc(req.params.id);
    const snap = await oldRef.get();
    const { data, error } = convertibleExpenseOrError(snap, user, isAdmin);
    if (error) return res.status(error.status).json({ success: false, error: error.message });
    const newDoc = {
      ...portableExpenseFields(data),
      projectId: String(projectId),
      projectName: projectName || '',
      updatedAt: new Date().toISOString(),
    };
    if (category) newDoc.category = String(category);
    const newRef = db.collection('project_expenses').doc();
    const batch = db.batch();
    batch.set(newRef, newDoc);
    batch.delete(oldRef);
    await batch.commit();
    // The old id no longer exists — clear any investments row linked to it, then
    // re-link under the new id/collection.
    await syncExpenseFundingInvestment(req.params.id, 'overhead_expenses', {});
    await syncExpenseFundingInvestment(newRef.id, 'project_expenses', newDoc);
    res.json({ success: true, expense: { ...newDoc, id: newRef.id } });
  } catch (err) {
    console.error('Error converting overhead_expense to project:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

app.post('/api/project-expenses/:id/convert-to-overhead', async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
  const isAdmin = user.role === 'superadmin' || user.role === 'admin';
  try {
    const { category } = req.body || {};
    const oldRef = db.collection('project_expenses').doc(req.params.id);
    const snap = await oldRef.get();
    const { data, error } = convertibleExpenseOrError(snap, user, isAdmin);
    if (error) return res.status(error.status).json({ success: false, error: error.message });
    // projectId/projectName and PO/liquidation/CA linkage fields are meaningless on
    // an overhead row — portableExpenseFields already excludes them.
    const newDoc = {
      ...portableExpenseFields(data),
      updatedAt: new Date().toISOString(),
    };
    if (category) newDoc.category = String(category);
    const newRef = db.collection('overhead_expenses').doc();
    const batch = db.batch();
    batch.set(newRef, newDoc);
    batch.delete(oldRef);
    await batch.commit();
    await syncExpenseFundingInvestment(req.params.id, 'project_expenses', {});
    await syncExpenseFundingInvestment(newRef.id, 'overhead_expenses', newDoc);
    res.json({ success: true, expense: { ...newDoc, id: newRef.id } });
  } catch (err) {
    console.error('Error converting project_expense to overhead:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});
// ========== END OVERHEAD EXPENSES ==========

// ========== AI ASSIST (read-only chat/voice, RJR/TJC only, off by default) ==========
const aiAssistConfig = loadAiAssistConfig(process.env);
app.use('/api/ai-assist', createAiAssistRouter({
  db,
  getCurrentUser,
  config: aiAssistConfig,
  createChatClient: (config) => {
    const registry = createAiAssistToolRegistry({ db });
    const toolDeclarations = [...registry.values()].map((tool) => tool.declaration);
    return createAssistChatClient({
      config,
      apiKey: process.env.GEMINI_API_KEY,
      systemInstruction: buildTextSystemInstruction(config),
      toolDeclarations,
    });
  },
  createLiveClient: (apiKey) => new AiAssistGoogleGenAI({ apiKey }),
  geminiApiKey: process.env.GEMINI_API_KEY,
}));
// ========== END AI ASSIST ==========

// ========== SYSTEM BACKUPS (Firestore recursive backup + OneDrive export, Admin only) ==========
app.use('/api/backups', createBackupsRouter({
  db,
  admin,
  getCurrentUser,
  getGraphAppToken,
  resolveCorporateDriveId,
  ensureFolderByPath,
}));
// ========== END SYSTEM BACKUPS ==========

// ========== STATEMENTS OF ACCOUNT (SOA Subcontractor & Client Billings) ==========
app.use('/api/soa', createSoaRouter({
  db,
  getCurrentUser,
  getGraphAppToken,
  resolveCorporateDriveId,
  ensureFolderByPath,
}));
// ========== END STATEMENTS OF ACCOUNT ==========

// ========== BILLING STATEMENTS (BLS) + imported BLS/SOA files ==========
app.use('/api/bls', createBlsRouter({ db, getCurrentUser }));
// ========== END BILLING STATEMENTS ==========

// ========== STATIC FILES & SPA FALLBACK ==========
if (!process.env.K_SERVICE) {
  app.use(express.static(path.join(__dirname, 'build')));

  app.get('/*splat', (req, res) => {
    res.sendFile(path.join(__dirname, 'build', 'index.html'));
  });
}

// ========== GLOBAL ERROR HANDLER ==========
// Must be defined after all routes. Returns JSON for all unhandled errors.
// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  console.error('Unhandled server error:', err);
  if (!res.headersSent) {
    // 4xx errors (e.g. a malformed JSON body) say what was wrong; anything else
    // stays generic so internals never reach the client (the log has the detail).
    const status = err.status || err.statusCode || 500;
    const message = status >= 400 && status < 500 && err.expose !== false ? (err.message || 'Bad request') : 'Internal server error';
    res.status(status).json({ success: false, error: message });
  }
});

function startServer() {
  const server = app.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
    console.log('Database: Firebase Firestore');
  });
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`Port ${PORT} is already in use. Kill the process using it, e.g.:`);
      console.error(`  lsof -ti:${PORT} | xargs kill`);
    } else {
      console.error('Server error:', err);
    }
    process.exit(1);
  });
  process.on('SIGINT', () => {
    console.log('Shutting down server...');
    server.close(() => process.exit(0));
  });
}

// Export app for Cloud Functions (no-op when run directly via node server.js)
module.exports = app;
