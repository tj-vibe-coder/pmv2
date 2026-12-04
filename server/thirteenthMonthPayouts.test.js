'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { createThirteenthMonthPayoutsRouter } = require('./thirteenthMonthPayouts');

function fakeDb(seed = {}) {
  const store = new Map(Object.entries(seed).map(([k, v]) => [k, { ...v }]));
  const docRef = (path) => ({
    id: path.split('/').pop(),
    path,
    async get() { const d = store.get(path); return { id: path.split('/').pop(), exists: !!d, data: () => (d ? { ...d } : undefined) }; },
    async delete() { store.delete(path); },
  });
  const coll = (name) => ({
    doc: (id) => docRef(`${name}/${id}`),
    where(field, _op, value) {
      return {
        get: async () => ({
          docs: [...store.keys()]
            .filter((p) => p.startsWith(name + '/') && store.get(p)[field] === value)
            .map((p) => ({ id: p.split('/').pop(), data: () => ({ ...store.get(p) }) })),
        }),
      };
    },
  });
  const batch = () => {
    const ops = [];
    return { set(ref, data) { ops.push([ref.path, data]); }, async commit() { ops.forEach(([p, d]) => store.set(p, { ...d })); } };
  };
  return { collection: coll, batch, store };
}

const USERS = {
  admin: { username: 'admin', role: 'admin' },
  boss: { username: 'boss', role: 'superadmin' },
  staff: { username: 'staff', role: 'user' },
};

async function run(fn, seed) {
  const db = fakeDb(seed);
  const requirePayrollAccess = async (req, res) => {
    const user = USERS[req.headers['x-user']];
    if (!user) { res.status(401).json({ error: 'Unauthorized' }); return null; }
    if (!['admin', 'superadmin'].includes(user.role)) { res.status(403).json({ error: 'Payroll access restricted' }); return null; }
    return user;
  };
  const app = express();
  app.use(express.json());
  app.use(createThirteenthMonthPayoutsRouter({ db, requirePayrollAccess }));
  const server = app.listen(0);
  const call = async (method, url, body, who = 'admin') => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'x-user': who },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  };
  try { await fn(call, db); } finally { server.close(); }
}

const ana = { employeeId: 'e1', employeeName: 'CRUZ, Ana', designation: 'Admin', amount: 30000, computedAmount: 30000, basicEarned: 360000, estimatedBasic: 15000, payDate: '2026-12-20' };
const ben = { employeeId: 'e2', employeeName: 'SANTOS, Ben', amount: 21800.555, payDate: '2026-12-20' };

test('records payouts and lists them by year', async () => {
  await run(async (call, db) => {
    const r = await call('PUT', '/api/payroll/thirteenth-month/payouts/2026', { payouts: [ana, ben] });
    assert.equal(r.status, 200);
    assert.equal(r.body.payouts.length, 2);
    const saved = db.store.get('thirteenth_month_payouts/2026_e2');
    assert.equal(saved.amount, 21800.56);
    assert.equal(saved.year, 2026);
    assert.equal(saved.recordedBy, 'admin');
    assert.equal(saved.computedAmount, null);
    assert.equal(saved.estimatedBasic, null);
    assert.equal(db.store.get('thirteenth_month_payouts/2026_e1').estimatedBasic, 15000);

    const list = await call('GET', '/api/payroll/thirteenth-month/payouts?year=2026');
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.map((p) => p.employeeId).sort(), ['e1', 'e2']);
    assert.equal((await call('GET', '/api/payroll/thirteenth-month/payouts?year=2025')).body.length, 0);
  });
});

test('recording again overwrites but keeps the first recorded time', async () => {
  await run(async (call, db) => {
    await call('PUT', '/api/payroll/thirteenth-month/payouts/2026', { payouts: [ana] });
    const first = db.store.get('thirteenth_month_payouts/2026_e1').firstRecordedAt;
    await new Promise((r) => setTimeout(r, 5));
    await call('PUT', '/api/payroll/thirteenth-month/payouts/2026', { payouts: [{ ...ana, amount: 31000 }] }, 'boss');
    const saved = db.store.get('thirteenth_month_payouts/2026_e1');
    assert.equal(saved.amount, 31000);
    assert.equal(saved.recordedBy, 'boss');
    assert.equal(saved.firstRecordedAt, first);
    assert.notEqual(saved.recordedAt, first);
  });
});

test('rejects bad input without saving anything', async () => {
  await run(async (call, db) => {
    const bad = [
      [{ payouts: [] }, 'non-empty'],
      [{ payouts: [{ ...ana, amount: -1 }] }, 'zero or more'],
      [{ payouts: [{ ...ana, amount: '' }] }, 'zero or more'],
      [{ payouts: [{ ...ana, payDate: '20/12/2026' }] }, 'YYYY-MM-DD'],
      [{ payouts: [{ ...ana, employeeId: 'a/b' }] }, 'employeeId'],
      [{ payouts: [ana, ana] }, 'twice'],
      [{ payouts: [ana, { ...ben, amount: 'abc' }] }, 'zero or more'],
    ];
    for (const [body, msg] of bad) {
      const r = await call('PUT', '/api/payroll/thirteenth-month/payouts/2026', body);
      assert.equal(r.status, 400, msg);
      assert.match(r.body.error, new RegExp(msg));
    }
    assert.equal((await call('PUT', '/api/payroll/thirteenth-month/payouts/abc', { payouts: [ana] })).status, 400);
    assert.equal((await call('GET', '/api/payroll/thirteenth-month/payouts')).status, 400);
    assert.equal(db.store.size, 0);
  });
});

test('only payroll roles can read or record; only superadmin can delete', async () => {
  await run(async (call, db) => {
    assert.equal((await call('GET', '/api/payroll/thirteenth-month/payouts?year=2026', undefined, 'staff')).status, 403);
    assert.equal((await call('PUT', '/api/payroll/thirteenth-month/payouts/2026', { payouts: [ana] }, 'staff')).status, 403);
    assert.equal((await call('GET', '/api/payroll/thirteenth-month/payouts?year=2026', undefined, 'nobody')).status, 401);

    await call('PUT', '/api/payroll/thirteenth-month/payouts/2026', { payouts: [ana] });
    assert.equal((await call('DELETE', '/api/payroll/thirteenth-month/payouts/2026/e1', undefined, 'admin')).status, 403);
    assert.ok(db.store.has('thirteenth_month_payouts/2026_e1'));
    assert.equal((await call('DELETE', '/api/payroll/thirteenth-month/payouts/2026/e1', undefined, 'boss')).status, 200);
    assert.ok(!db.store.has('thirteenth_month_payouts/2026_e1'));
    assert.equal((await call('DELETE', '/api/payroll/thirteenth-month/payouts/2026/e1', undefined, 'boss')).status, 404);
  });
});
