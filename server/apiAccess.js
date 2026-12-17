'use strict';

// Deny-by-default gate for every /api route, mounted in server.js before any
// route is declared. A request needs an approved user unless its route is in
// PUBLIC_ROUTES; phone-scanner sessions (the 'scan_' tokens minted by the QR
// pairing) may only reach SCANNER_ROUTES. Handlers keep their own role checks —
// this only guarantees nobody reaches a handler anonymously, so a route that
// forgets its auth check is closed rather than open.

const PUBLIC_ROUTES = [
  ['POST', /^\/api\/auth\/login$/],
  ['POST', /^\/api\/auth\/logout$/],
  ['POST', /^\/api\/auth\/register$/],
  ['POST', /^\/api\/auth\/forgot-password$/],
  ['POST', /^\/api\/auth\/qr\/exchange$/],
  ['GET', /^\/api\/health$/],
];

// What ScanPage / ScanBatch call on the phone after pairing.
const SCANNER_ROUTES = [
  ['GET', /^\/api\/auth\/me$/],
  ['GET', /^\/api\/projects$/],
  ['POST', /^\/api\/onedrive\/upload$/],
  ['POST', /^\/api\/scan-jobs\/[^/]+\/result$/],
  ['POST', /^\/api\/(project|overhead)-expenses$/],
  ['POST', /^\/api\/receipts\/(parse|detect-crop|check-duplicates)$/],
];

// The only routes an agent API key (server/agentAccess.js) may call.
const AGENT_ROUTES = [
  ['GET', /^\/api\/agent\/projects$/],
  ['GET', /^\/api\/agent\/projects\/[^/]+$/],
  ['GET', /^\/api\/agent\/projects\/[^/]+\/schedule$/],
  ['GET', /^\/api\/agent\/projects\/[^/]+\/invoices$/],
  ['POST', /^\/api\/agent\/projects\/[^/]+\/billing$/],
  ['POST', /^\/api\/agent\/projects\/[^/]+\/payments$/],
  ['GET', /^\/api\/agent\/clients$/],
  ['GET', /^\/api\/agent\/calcsheet\/projects$/],
  ['POST', /^\/api\/agent\/calcsheet\/projects$/],
  ['GET', /^\/api\/agent\/calcsheet\/projects\/[^/]+$/],
  ['PUT', /^\/api\/agent\/calcsheet\/projects\/[^/]+$/],
  ['POST', /^\/api\/agent\/calcsheet\/projects\/[^/]+\/quotations$/],
  ['PUT', /^\/api\/agent\/calcsheet\/quotations\/[^/]+$/],
  ['GET', /^\/api\/agent\/projects\/[^/]+\/emails$/],
  ['POST', /^\/api\/agent\/projects\/[^/]+\/emails$/],
  ['GET', /^\/api\/agent\/projects\/[^/]+\/action-items$/],
  ['POST', /^\/api\/agent\/projects\/[^/]+\/action-items$/],
  ['PUT', /^\/api\/agent\/action-items\/[^/]+$/],
  ['GET', /^\/api\/project-activity$/],
  ['GET', /^\/api\/projects\/[^/]+\/updates$/],
  ['POST', /^\/api\/projects\/[^/]+\/updates$/],
];

// 'viewer' accounts are staff who file their own liquidations, cash advances,
// receipts and reports in the Employee Portal, but must not change company
// records. Any non-GET request matching one of these is refused for a viewer.
const VIEWER_READ_ONLY = [
  /^\/api\/projects(\/|$)/,
  /^\/api\/stats(\/|$)/,
  /^\/api\/clients(\/|$)/,
  /^\/api\/suppliers(\/|$)/,
  /^\/api\/supplier-products(\/|$)/,
  /^\/api\/calcsheet(\/|$)/,
  /^\/api\/invoices(\/|$)/,
  /^\/api\/soa(\/|$)/,
  /^\/api\/bls(\/|$)/,
  /^\/api\/pricelists(\/|$)/,
  /^\/api\/schedule-(tasks|versions)(\/|$)/,
  /^\/api\/finance-evidence(\/|$)/,
  /^\/api\/agent-keys(\/|$)/,
  /^\/api\/onedrive\/(move|rename|share)$/,
  /^\/api\/onedrive\/item\/[^/]+(\/content)?$/, // DELETE item, PUT content
  // Service reports stay open to viewers: the Employee Portal has them file their own.
  /^\/api\/progress-reports(\/|$)/,
  /^\/api\/completion-certificates(\/|$)/,
  /^\/api\/schedule-branding(\/|$)/,
];

// Writes only an admin or superadmin may make, whatever the route handler says.
// Invoices and SOAs are receivables (an SOA marked "settled" books the money as
// collected); the app only offers them on the admin finance pages. Deleting a
// client cascades into projects and quotations.
const ADMIN_ONLY_WRITES = [
  [null, /^\/api\/invoices(\/|$)/],
  [null, /^\/api\/soa(\/|$)/],
  ['DELETE', /^\/api\/clients\/[^/]+$/],
  // The same receivables, reached through the agent routes (an agent key is
  // not a role and is checked by those routes; this stops ordinary staff).
  ['POST', /^\/api\/agent\/projects\/[^/]+\/(billing|payments)$/],
];

// tax_filer accounts (the outside bookkeeper) read the finance ledger and only
// write these: their own login, the deductible flag on expense rows (the PATCH
// handlers restrict which fields), and BIR 2307 evidence (financeEvidence*.js
// checks the document type per role).
const TAX_FILER_WRITES = [
  ['POST', /^\/api\/auth\/(logout|change-password)$/],
  ['PATCH', /^\/api\/(project|overhead)-expenses\/[^/]+$/],
  ['POST', /^\/api\/onedrive\/upload$/],
  [null, /^\/api\/finance-evidence(\/|$)/],
];

// What some roles may not even read. The app already keeps these pages away
// from them (viewers work in the Employee Portal, the tax filer in the tax
// ledger); without a rule here the API would still hand the data to anyone who
// asked for it directly. Costs and markup live in the calcsheet, pricelists
// and supplier records; invoices, SOAs and billing statements are receivables.
// A viewer ticked for "Project Monitoring" opens project pages, which show
// the quotation and invoices of a project, so that tick lifts the rule.
const COST_READS = [
  /^\/api\/calcsheet(\/|$)/,
  /^\/api\/pricelists(\/|$)/,
  /^\/api\/suppliers(\/|$)/,
  /^\/api\/supplier-products(\/|$)/,
];
const VIEWER_NO_READ = [
  ...COST_READS,
  /^\/api\/invoices(\/|$)/,
  /^\/api\/soa(\/|$)/,
  /^\/api\/bls(\/|$)/,
  /^\/api\/agent-keys(\/|$)/,
];
const TAX_FILER_NO_READ = [
  ...COST_READS,
  /^\/api\/bls(\/|$)/,
  /^\/api\/agent-keys(\/|$)/,
];

// Resolves to an error message when this user's role may not read this path.
function roleReadBlock(user, method, path) {
  if (!user || !['GET', 'HEAD'].includes(method)) return null;
  if (user.role === 'viewer' && !user.project_monitoring && VIEWER_NO_READ.some((p) => p.test(path))) {
    return 'Viewer accounts cannot open this';
  }
  if (user.role === 'tax_filer' && TAX_FILER_NO_READ.some((p) => p.test(path))) {
    return 'Tax filer accounts cannot open this';
  }
  return null;
}

const isWrite = (method) => !['GET', 'HEAD', 'OPTIONS'].includes(method);
const matchesAny = (rules, method, path) => rules.some(([verb, pattern]) => (verb === null || verb === method) && pattern.test(path));

// Resolves to an error message when this user's role may not make this write.
function roleWriteBlock(user, method, path) {
  if (!user || !isWrite(method)) return null;
  const admin = user.role === 'superadmin' || user.role === 'admin';
  if (!admin && !user.agentScope && matchesAny(ADMIN_ONLY_WRITES, method, path)) return 'Only an admin can change this';
  if (user.role === 'tax_filer' && !matchesAny(TAX_FILER_WRITES, method, path)) return 'Tax filer accounts cannot change this';
  return null;
}

// Express routes case-insensitively and tolerates a trailing slash, so compare
// the same way: '/API/Projects/' must not slip past as a non-API path.
function normalizeApiPath(rawPath) {
  return String(rawPath || '').toLowerCase().replace(/\/+$/, '');
}

function isApiPath(path) {
  return /^\/api(\/|$)/.test(path);
}

function routeMatches(routes, method, path) {
  const verb = method === 'HEAD' ? 'GET' : method; // Express serves HEAD with the GET handler
  return routes.some(([routeVerb, pattern]) => routeVerb === verb && pattern.test(path));
}

function isViewerWriteBlocked(user, method, path) {
  if (!user || user.role !== 'viewer') return false;
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return false;
  return VIEWER_READ_ONLY.some((pattern) => pattern.test(path));
}

function createApiAccessGate({ getCurrentUser, isActiveUser }) {
  return async function apiAccessGate(req, res, next) {
    const path = normalizeApiPath(req.path);
    if (!isApiPath(path) || req.method === 'OPTIONS') return next();
    // API answers hold company and personal data: no browser or shared cache may keep them.
    res.set('Cache-Control', 'no-store');
    if (routeMatches(PUBLIC_ROUTES, req.method, path)) return next();
    let user = null;
    try {
      user = await getCurrentUser(req);
    } catch (_) {
      user = null;
    }
    if (!user || !isActiveUser(user)) {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }
    // 403, not 401: the client clears its saved token on a 401.
    if (user.scannerScope && !routeMatches(SCANNER_ROUTES, req.method, path)) {
      return res.status(403).json({ success: false, error: 'Not available from a phone scanner session' });
    }
    if (user.agentScope && !routeMatches(AGENT_ROUTES, req.method, path)) {
      return res.status(403).json({ success: false, error: 'Not available to an agent key' });
    }
    if (isViewerWriteBlocked(user, req.method, path)) {
      return res.status(403).json({ success: false, error: 'Viewer accounts cannot change this' });
    }
    const roleBlock = roleWriteBlock(user, req.method, path) || roleReadBlock(user, req.method, path);
    if (roleBlock) return res.status(403).json({ success: false, error: roleBlock });
    return next();
  };
}

module.exports = {
  PUBLIC_ROUTES,
  SCANNER_ROUTES,
  AGENT_ROUTES,
  VIEWER_READ_ONLY,
  isViewerWriteBlocked,
  roleWriteBlock,
  roleReadBlock,
  VIEWER_NO_READ,
  TAX_FILER_NO_READ,
  ADMIN_ONLY_WRITES,
  TAX_FILER_WRITES,
  normalizeApiPath,
  isApiPath,
  routeMatches,
  createApiAccessGate,
};
