'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { createApiAccessGate, PUBLIC_ROUTES, roleReadBlock, roleWriteBlock } = require('./apiAccess');

const USERS = {
  'Bearer staff': { id: 'u1', role: 'user', approved: 1 },
  'Bearer pending': { id: 'u2', role: 'user', approved: 0 },
  'Bearer boss': { id: 'u3', role: 'superadmin', approved: 0 },
  'Bearer phone': { id: 'u1', role: 'user', approved: 1, scannerScope: true },
  'Bearer viewer': { id: 'u4', role: 'viewer', approved: 1 },
  'Bearer bookkeeper': { id: 'u5', role: 'tax_filer', approved: 1 },
  'Bearer admin': { id: 'u6', role: 'admin', approved: 1 },
  'Bearer monitor': { id: 'u7', role: 'viewer', approved: 1, project_monitoring: true },
};

async function withServer(fn) {
  const app = express();
  app.use(express.json());
  app.use(createApiAccessGate({
    getCurrentUser: async (req) => USERS[req.headers.authorization] || null,
    isActiveUser: (u) => u.role === 'superadmin' || u.approved === 1,
  }));
  // Stand-ins for real routes; reaching one means the gate let the request through.
  for (const p of ['/api/auth/login', '/api/auth/register', '/api/auth/forgot-password', '/api/auth/qr/exchange',
    '/api/auth/logout', '/api/suppliers', '/api/onedrive/upload', '/api/project-expenses', '/api/scan-jobs/:id/result',
    '/api/liquidations', '/api/onedrive/move', '/api/calcsheet/projects']) {
    app.post(p, (_req, res) => res.json({ reached: true }));
  }
  for (const p of ['/api/health', '/api/projects', '/api/calcsheet/quotations', '/api/auth/me', '/api/onedrive/children']) {
    app.get(p, (_req, res) => res.json({ reached: true }));
  }
  app.delete('/api/projects', (_req, res) => res.json({ reached: true }));
  for (const p of ['/api/invoices', '/api/soa/s1/status', '/api/service-reports', '/api/whiteboard']) {
    app.post(p, (_req, res) => res.json({ reached: true }));
  }
  app.patch('/api/soa/:id/status', (_req, res) => res.json({ reached: true }));
  app.delete('/api/clients/:id', (_req, res) => res.json({ reached: true }));
  app.put('/api/clients/:id', (_req, res) => res.json({ reached: true }));
  app.patch('/api/project-expenses/:id', (_req, res) => res.json({ reached: true }));
  app.post('/api/finance-evidence/links', (_req, res) => res.json({ reached: true }));
  app.get('/api/invoices', (_req, res) => res.json({ reached: true }));
  app.put('/api/projects/:id', (_req, res) => res.json({ reached: true }));
  app.delete('/api/onedrive/item/:id', (_req, res) => res.json({ reached: true }));
  app.put('/api/onedrive/item/:id/content', (_req, res) => res.json({ reached: true }));
  app.get('/not-api', (_req, res) => res.json({ reached: true }));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn((method, url, token) => fetch(base + url, {
      method,
      headers: token ? { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } : { 'Content-Type': 'application/json' },
      body: method === 'GET' || method === 'HEAD' ? undefined : '{}',
    }).then((r) => r.status));
  } finally {
    server.close();
  }
}

test('anonymous requests reach only the public routes', async () => {
  await withServer(async (call) => {
    assert.equal(await call('POST', '/api/auth/login'), 200);
    assert.equal(await call('POST', '/api/auth/register'), 200);
    assert.equal(await call('POST', '/api/auth/forgot-password'), 200);
    assert.equal(await call('POST', '/api/auth/qr/exchange'), 200);
    assert.equal(await call('POST', '/api/auth/logout'), 200);
    assert.equal(await call('GET', '/api/health'), 200);
    assert.equal(await call('HEAD', '/api/health'), 200);
    for (const [method, url] of [
      ['GET', '/api/calcsheet/quotations'], ['GET', '/api/projects'], ['POST', '/api/suppliers'],
      ['DELETE', '/api/projects'], ['GET', '/api/auth/me'], ['GET', '/api/onedrive/children'],
      ['GET', '/api/does-not-exist'], ['GET', '/api'],
    ]) {
      assert.equal(await call(method, url), 401, `${method} ${url}`);
    }
  });
});

test('case and trailing-slash variants of a protected path are still protected', async () => {
  await withServer(async (call) => {
    for (const url of ['/API/calcsheet/quotations', '/Api/Projects/', '/api/projects/', '/api/projects//']) {
      assert.equal(await call('GET', url), 401, url);
    }
    // ...and a public route's method is part of the match.
    assert.equal(await call('GET', '/api/auth/login'), 401);
  });
});

test('approved users get through; unapproved ones do not (superadmin is always active)', async () => {
  await withServer(async (call) => {
    assert.equal(await call('GET', '/api/calcsheet/quotations', 'staff'), 200);
    assert.equal(await call('DELETE', '/api/projects', 'staff'), 200);
    assert.equal(await call('GET', '/api/calcsheet/quotations', 'pending'), 401);
    assert.equal(await call('GET', '/api/calcsheet/quotations', 'boss'), 200);
    assert.equal(await call('GET', '/api/calcsheet/quotations', 'nonsense'), 401);
  });
});

test('phone scanner sessions reach only the scanner routes, with 403 so the phone keeps its token', async () => {
  await withServer(async (call) => {
    for (const [method, url] of [
      ['GET', '/api/auth/me'], ['GET', '/api/projects'], ['POST', '/api/onedrive/upload'],
      ['POST', '/api/project-expenses'], ['POST', '/api/scan-jobs/abc123/result'],
    ]) {
      assert.equal(await call(method, url, 'phone'), 200, `${method} ${url}`);
    }
    for (const [method, url] of [
      ['GET', '/api/calcsheet/quotations'], ['GET', '/api/onedrive/children'], ['DELETE', '/api/projects'], ['POST', '/api/suppliers'],
    ]) {
      assert.equal(await call(method, url, 'phone'), 403, `${method} ${url}`);
    }
  });
});

test('viewer accounts can read and file their own forms, but cannot change company records', async () => {
  await withServer(async (call) => {
    for (const [method, url] of [
      ['GET', '/api/projects'], ['GET', '/api/onedrive/children'],
      ['POST', '/api/liquidations'], ['POST', '/api/project-expenses'], ['POST', '/api/onedrive/upload'],
      ['POST', '/api/service-reports'],
    ]) {
      assert.equal(await call(method, url, 'viewer'), 200, `${method} ${url}`);
    }
    for (const [method, url] of [
      ['DELETE', '/api/projects'], ['PUT', '/api/projects/p1'], ['POST', '/api/suppliers'],
      ['POST', '/api/calcsheet/projects'], ['POST', '/api/onedrive/move'], ['DELETE', '/api/onedrive/item/x1'],
      ['PUT', '/api/onedrive/item/x1/content'], ['PUT', '/API/Projects/p1/'],
    ]) {
      assert.equal(await call(method, url, 'viewer'), 403, `${method} ${url}`);
    }
    // A regular staff account is not affected by the viewer rule.
    assert.equal(await call('PUT', '/api/projects/p1', 'staff'), 200);
  });
});

test('costs and receivables are not readable by viewers or the tax filer', async () => {
  await withServer(async (call) => {
    // Viewers work in the Employee Portal: no quotations (costs, markup) or invoices.
    assert.equal(await call('GET', '/api/calcsheet/quotations', 'viewer'), 403);
    assert.equal(await call('GET', '/api/invoices', 'viewer'), 403);
    assert.equal(await call('GET', '/API/Calcsheet/Quotations/', 'viewer'), 403, 'case and trailing slash');
    // ...unless a superadmin ticked Project Monitoring for them (project pages show both).
    assert.equal(await call('GET', '/api/calcsheet/quotations', 'monitor'), 200);
    assert.equal(await call('GET', '/api/invoices', 'monitor'), 200);
    assert.equal(await call('POST', '/api/calcsheet/projects', 'monitor'), 403, 'the tick lifts reads only');
    // The tax filer reads the finance ledger, not the price book.
    assert.equal(await call('GET', '/api/calcsheet/quotations', 'bookkeeper'), 403);
    assert.equal(await call('GET', '/api/projects', 'bookkeeper'), 200);
    for (const who of ['staff', 'admin', 'boss']) {
      assert.equal(await call('GET', '/api/calcsheet/quotations', who), 200, who);
    }
    assert.equal(roleReadBlock({ role: 'viewer' }, 'GET', '/api/pricelists'), 'Viewer accounts cannot open this');
    assert.equal(roleReadBlock({ role: 'viewer' }, 'POST', '/api/pricelists'), null, 'writes are the write rules\' job');
    assert.equal(roleReadBlock({ role: 'user' }, 'GET', '/api/suppliers'), null);
  });
});

test('staff cannot post billing or payments through the agent routes', async () => {
  // An agent key is not a role: the agent routes check it themselves.
  assert.equal(roleWriteBlock({ role: 'user' }, 'POST', '/api/agent/projects/p1/billing'), 'Only an admin can change this');
  assert.equal(roleWriteBlock({ role: 'user' }, 'POST', '/api/agent/projects/p1/payments'), 'Only an admin can change this');
  assert.equal(roleWriteBlock({ role: 'admin' }, 'POST', '/api/agent/projects/p1/billing'), null);
  assert.equal(roleWriteBlock({ role: 'agent', agentScope: true }, 'POST', '/api/agent/projects/p1/billing'), null);
  assert.equal(roleWriteBlock({ role: 'user' }, 'POST', '/api/agent/projects/p1/updates'), null);
});

test('non-API paths are left alone', async () => {
  await withServer(async (call) => {
    assert.equal(await call('GET', '/not-api'), 200);
  });
});

test('the public list stays small; growing it should be a deliberate change', () => {
  assert.deepEqual(PUBLIC_ROUTES.map(([verb, re]) => `${verb} ${re.source}`), [
    'POST ^\\/api\\/auth\\/login$',
    'POST ^\\/api\\/auth\\/logout$',
    'POST ^\\/api\\/auth\\/register$',
    'POST ^\\/api\\/auth\\/forgot-password$',
    'POST ^\\/api\\/auth\\/qr\\/exchange$',
    'GET ^\\/api\\/health$',
  ]);
});

test('server.js mounts the gate before declaring any route or router', () => {
  const lines = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8').split('\n');
  const gateLine = lines.findIndex((l) => /^app\.use\(createApiAccessGate\(/.test(l));
  assert.ok(gateLine > 0, 'app.use(createApiAccessGate(...)) not found in server.js');
  // A route, or an app.use mounting something on /api (possibly with the path on the next line).
  const firstRoute = lines.findIndex((l, i) => /^\s*app\.(get|post|put|patch|delete|all)\(/.test(l)
    || (/^\s*app\.use\(/.test(l) && /['"`]\/api/.test(l + (lines[i + 1] || ''))));
  assert.ok(firstRoute > gateLine, `a route is declared on line ${firstRoute + 1}, before the gate on line ${gateLine + 1}`);
});

test('invoices, SOAs and client deletes are admin-only; tax filers only write their own tools', async () => {
  await withServer(async (call) => {
    for (const who of ['staff', 'viewer', 'bookkeeper']) {
      assert.equal(await call('POST', '/api/invoices', who), 403, `${who} invoice`);
      assert.equal(await call('PATCH', '/api/soa/s1/status', who), 403, `${who} soa`);
      assert.equal(await call('DELETE', '/api/clients/c1', who), 403, `${who} client delete`);
    }
    assert.equal(await call('GET', '/api/invoices', 'staff'), 200, 'staff can still read invoices');
    assert.equal(await call('GET', '/api/invoices', 'bookkeeper'), 200, 'the tax filer reads invoices for 2307 evidence');
    for (const who of ['admin', 'boss']) {
      assert.equal(await call('POST', '/api/invoices', who), 200, who);
      assert.equal(await call('DELETE', '/api/clients/c1', who), 200, who);
    }
    assert.equal(await call('PUT', '/api/clients/c1', 'staff'), 200, 'staff still edit clients');
    assert.equal(await call('POST', '/api/service-reports', 'staff'), 200);
    // tax filer: own tools only
    for (const [method, url] of [['PATCH', '/api/project-expenses/e1'], ['POST', '/api/finance-evidence/links'],
      ['POST', '/api/onedrive/upload'], ['POST', '/api/auth/logout']]) {
      assert.equal(await call(method, url, 'bookkeeper'), 200, `${method} ${url}`);
    }
    for (const [method, url] of [['PUT', '/api/projects/p1'], ['POST', '/api/calcsheet/projects'], ['POST', '/api/whiteboard'],
      ['POST', '/api/liquidations'], ['POST', '/api/project-expenses'], ['POST', '/api/suppliers']]) {
      assert.equal(await call(method, url, 'bookkeeper'), 403, `${method} ${url}`);
    }
  });
});
