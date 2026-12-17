'use strict';
// Rules for what a signed-in person may change, run straight out of server.js:
// project edits, filed records, own claims, DTR day types, payroll rates and
// the known-device login budget.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { stripDottedKeys } = require('./requestSafety');

const source = fs.readFileSync('server.js', 'utf8').replace(/\r\n/g, '\n');

// The text of one top-level declaration: from its first line to the first line
// that closes it at column 0 (or the same line, for a one-line const).
function declaration(name) {
  const start = source.search(new RegExp(`^(?:async )?function ${name}\\(|^const ${name} = `, 'm'));
  assert.ok(start >= 0, `${name} not found in server.js`);
  const firstLineEnd = source.indexOf('\n', start);
  if (/;\s*$/.test(source.slice(start, firstLineEnd))) return source.slice(start, firstLineEnd);
  const end = source.indexOf('\n}', start);
  return source.slice(start, source.indexOf('\n', end + 1));
}

function load(names, context = {}) {
  const ctx = { console: { warn() {}, error() {}, log() {} }, Object, Number, String, Date, Set, Math, stripDottedKeys, crypto, ...context };
  vm.runInNewContext(`${names.map(declaration).join('\n')}\nthis.out = { ${names.join(', ')} };`, ctx);
  return ctx.out;
}

// A tiny Firestore: collection(name).doc(id).get() and .where(field, '==', value).get().
function fakeDb(seed) {
  const docs = (name) => Object.entries(seed[name] || {});
  const snap = (id, data) => ({ id, exists: data !== undefined, data: () => data });
  return {
    collection: (name) => ({
      doc: (id) => ({ get: async () => snap(id, (seed[name] || {})[id]) }),
      where: (field, _op, value) => {
        const run = async () => ({ docs: docs(name).filter(([, d]) => d[field] === value).map(([id, d]) => snap(id, d)) });
        return { get: run, limit: () => ({ get: run }) };
      },
    }),
  };
}

// Values built inside the vm belong to another realm: compare them as plain data.
const plain = (v) => JSON.parse(JSON.stringify(v));

const admin = { id: 'a1', role: 'admin' };
const boss = { id: 's1', role: 'superadmin' };
const staff = { id: 'u1', role: 'user' };
const monitor = { id: 'u2', role: 'user', project_monitoring: true };
const viewer = { id: 'v1', role: 'viewer' };

test('project edits: links are admin-only, and staff without Project Monitoring change three fields', () => {
  const { projectUpdateForUser } = load(['isAdminRole', 'PROJECT_LINK_FIELDS', 'PROJECT_FIELDS_FOR_ANY_STAFF', 'projectUpdateForUser']);
  const body = { id: 'x', project_name: 'New name', contract_amount: 1, calcsheet_project_id: 'cp9', calcsheet_code: 'PCS-1', source_module: 'calcsheet', 'a.b': 1 };

  assert.deepEqual(Object.keys(projectUpdateForUser(admin, body).data).sort(),
    ['calcsheet_code', 'calcsheet_project_id', 'contract_amount', 'project_name', 'source_module']);
  // Pointing a project at another proposal re-routes its contract amount and budget.
  assert.deepEqual(Object.keys(projectUpdateForUser(monitor, body).data).sort(), ['contract_amount', 'project_name']);
  // Portal staff reach this route only to save a folder link or site progress.
  assert.match(projectUpdateForUser(staff, body).error, /Project Monitoring/);
  assert.deepEqual(projectUpdateForUser(staff, { executionFolderId: '01ABC!x_-', executionFolderUrl: 'https://contoso.sharepoint.com/x', actual_site_progress_percent: 40, project_name: 'no' }).data,
    { executionFolderId: '01ABC!x_-', executionFolderUrl: 'https://contoso.sharepoint.com/x', actual_site_progress_percent: 40 });
  assert.match(projectUpdateForUser(staff, { executionFolderUrl: 'javascript:alert(1)' }).error, /folder link/);
  assert.match(projectUpdateForUser(staff, { executionFolderId: '../x' }).error, /folder id/);
  assert.match(projectUpdateForUser(staff, { actual_site_progress_percent: 140 }).error, /between 0 and 100/);
  assert.match(projectUpdateForUser(staff, { actual_site_progress_percent: 'abc' }).error, /between 0 and 100/);
});

test('a filed report or certificate is changed by its filer or an admin', () => {
  const { canManageFiledRecord, filedAt } = load(['isAdminRole', 'canManageFiledRecord', 'filedAt']);
  assert.equal(canManageFiledRecord(admin, 'u9'), true);
  assert.equal(canManageFiledRecord(staff, 'u1'), true);
  assert.equal(canManageFiledRecord(staff, 'u9'), false);
  assert.equal(canManageFiledRecord(viewer, 'u9'), false);
  // Records from before the filer was noted: staff may, viewers may not.
  assert.equal(canManageFiledRecord(staff, undefined), true);
  assert.equal(canManageFiledRecord(viewer, ''), false);

  // A report moved over from browser storage keeps its real date; never the future, never junk.
  assert.equal(filedAt('2026-03-01T08:00:00.000Z'), '2026-03-01T08:00:00.000Z');
  const now = Date.now();
  for (const sent of ['2999-01-01T00:00:00Z', 'yesterday', '', null, undefined, 12345, { $gt: '' }]) {
    assert.ok(Math.abs(Date.parse(filedAt(sent)) - now) < 5000, String(sent));
  }
});

test('an admin cannot record the payment of their own claim; a superadmin can', async () => {
  const db = fakeDb({ reimbursements: { r1: { employeeId: 'a1' }, r2: { employeeId: 'u1' } } });
  const { refuseOwnClaims } = load(['refuseOwnClaims'], { db });
  await assert.rejects(refuseOwnClaims(admin, ['r2', 'r1']), (err) => err.status === 403 && /Another admin/.test(err.message));
  await refuseOwnClaims(admin, ['r2', 'missing']);
  await refuseOwnClaims(boss, ['r1']);
  await refuseOwnClaims({ id: 's1', role: 'superadmin' }, ['r1']);
});

test('a holiday day type needs the matching calendar entry', async () => {
  const db = fakeDb({ payroll_holidays: {
    h1: { date: '2026-12-25', type: 'REGULAR' },
    h2: { date: '2026-12-24', type: 'SPECIAL_NON_WORKING' },
    h3: { date: '2026-04-09', type: 'REGULAR' }, h4: { date: '2026-04-09', type: 'REGULAR' },
  } });
  const { holidayDayTypeProblem, isPlainId } = load(['holidayDayTypeProblem', 'isPlainId'], { db });
  assert.equal(await holidayDayTypeProblem('2026-12-25', 'REGULAR_HOLIDAY'), null);
  assert.equal(await holidayDayTypeProblem('2026-12-24', 'SPECIAL_HOLIDAY'), null);
  // The better-paid type can't be claimed on a special day, nor a double on a single holiday.
  assert.match(await holidayDayTypeProblem('2026-12-24', 'REGULAR_HOLIDAY'), /special holiday/);
  assert.match(await holidayDayTypeProblem('2026-12-25', 'DOUBLE_HOLIDAY'), /not a double holiday/);
  assert.equal(await holidayDayTypeProblem('2026-04-09', 'DOUBLE_HOLIDAY'), null);
  assert.match(await holidayDayTypeProblem('2026-12-26', 'REGULAR_HOLIDAY'), /not in the holiday calendar/);
  assert.equal(await holidayDayTypeProblem('2026-12-26', 'REGULAR'), null);

  // Ids go into a document id and equality queries: plain strings only.
  for (const ok of ['emp_1', 'AbC-9', 'x']) assert.equal(isPlainId(ok), true, ok);
  for (const bad of ['', 'a/b', 'a b', ['emp_1'], { $ne: '' }, 12, null, undefined, 'x'.repeat(121)]) {
    assert.equal(isPlainId(bad), false, JSON.stringify(bad));
  }
});

test('rates are hidden on a payslip too, and payslips are found by login or employee record', async () => {
  const db = fakeDb({ payroll_employees: { emp7: { userId: 'u1' }, emp8: { userId: 'u9' } } });
  const { stripRates, payslipIdsForUser, isSyncedExpense } = load(['stripRates', 'payslipIdsForUser', 'isSyncedExpense'], { db });
  const slip = { netPay: 100, dailyRate: 900, employeeSnapshot: { name: 'A', dailyRate: 900, monthlyRate: 20000, mealAllowance: 50 } };
  assert.deepEqual(plain(stripRates(slip)), { netPay: 100, employeeSnapshot: { name: 'A' } });
  assert.equal(slip.employeeSnapshot.dailyRate, 900, 'the stored record is not altered');
  assert.equal(stripRates(null), null);
  assert.deepEqual(plain(await payslipIdsForUser('u1')), ['u1', 'emp7']);
  assert.deepEqual(plain(await payslipIdsForUser('')), []);

  // Rows copied in from a liquidation, PO or payroll are not staff's to delete.
  assert.equal(isSyncedExpense({ sourceType: 'liquidation_sync' }), true);
  assert.equal(isSyncedExpense({ sourceType: 'po_sync' }), true);
  for (const e of [{ sourceType: 'manual' }, { sourceType: 'receipt_scan' }, {}, null]) assert.equal(isSyncedExpense(e), false);
});

test('liquidation line amounts: no negatives from staff, nothing absurd from anyone', () => {
  const { liquidationTotalFromRows } = load(['liquidationTotalFromRows', 'parseLiqRows']);
  assert.deepEqual(plain(liquidationTotalFromRows([{ amount: 100.5 }, { amount: '20' }, { amount: '' }], 120.5, staff)), { total: 120.5 });
  assert.match(liquidationTotalFromRows([{ amount: 500 }, { amount: -400 }], undefined, staff).error, /negative/);
  assert.deepEqual(plain(liquidationTotalFromRows([{ amount: 500 }, { amount: -400 }], undefined, admin)), { total: 100 });
  assert.match(liquidationTotalFromRows([{ amount: 1e308 }, { amount: 1e308 }], undefined, admin).error, /too large/);
  assert.match(liquidationTotalFromRows([{ amount: 2e9 }], undefined, staff).error, /too large/);
  assert.match(liquidationTotalFromRows([{ amount: 100 }], 999, staff).error, /does not match/);
});

test('a browser that has signed in before keeps its own login budget', async () => {
  const token = 'ab'.repeat(24);
  const id = crypto.createHash('sha256').update(token).digest('hex');
  const db = fakeDb({ login_devices: { [id]: { username: 'tjc' } } });
  const { knownLoginDevice } = load(['loginDeviceId', 'knownLoginDevice'], { db });
  assert.equal(await knownLoginDevice(token, ' TJC '), id);
  // Another account's token, an unknown token and junk all fall back to the shared budget.
  assert.equal(await knownLoginDevice(token, 'rjr'), null);
  assert.equal(await knownLoginDevice('cd'.repeat(24), 'tjc'), null);
  for (const junk of ['', 'short', token.toUpperCase(), token + 'ff', ['x'], { a: 1 }, null, undefined]) {
    assert.equal(await knownLoginDevice(junk, 'tjc'), null);
  }
});

// POST /api/dtr run with stubs for everything but the create itself.
function dtrCreate({ existing = {}, legacyMatch = false } = {}) {
  const start = source.indexOf("app.post('/api/dtr',");
  const end = source.indexOf("app.put('/api/dtr/:id',", start);
  const store = new Map(Object.entries(existing));
  let handler; let autoId = 0;
  const docRef = (id) => ({
    id,
    get: async () => ({ exists: store.has(id), data: () => store.get(id) }),
    create: async (data) => {
      if (store.has(id)) throw Object.assign(new Error('exists'), { code: 6 });
      store.set(id, data);
    },
  });
  const query = { where: () => query, get: async () => ({ empty: !legacyMatch }) };
  const db = { collection: () => ({ doc: docRef, where: () => query, add: async (data) => { autoId += 1; store.set(`auto${autoId}`, data); return { id: `auto${autoId}` }; } }) };
  vm.runInNewContext(`${declaration('isPlainId')}\n${source.slice(start, end)}`, {
    app: { post: (_p, fn) => { handler = fn; } }, db, console: { error() {} }, String, Date,
    getCurrentUser: async (req) => req.user, isActiveUser: () => true,
    isDtrDateLocked: async () => false, holidayDayTypeProblem: async () => null,
    vetDtrFields: async (fields) => ({ fields }),
  });
  return async (user, body) => {
    let status = 200; let json;
    await handler({ user, body }, { status(c) { status = c; return this; }, json(d) { json = d; return this; } });
    return { status, json, store };
  };
}

test('one timesheet entry per person per day, even for two requests at once', async () => {
  const body = { employeeId: 'u1', entryDate: '2026-12-01', dayType: 'REGULAR', timeIn: '08:00' };
  const post = dtrCreate();
  const [a, b] = await Promise.all([post(staff, body), post(staff, body)]);
  assert.deepEqual([a.status, b.status].sort(), [201, 409]);
  assert.deepEqual([...a.store.keys()], ['u1_2026-12-01'], 'the id is fixed by person and date');

  // An entry made before ids were fixed still blocks a second one.
  assert.equal((await dtrCreate({ legacyMatch: true })(staff, body)).status, 409);
  // The fixed id is held by an entry since moved to another date: this date is free.
  const moved = await dtrCreate({ existing: { 'u1_2026-12-01': { entryDate: '2026-12-05' } } })(staff, body);
  assert.equal(moved.status, 201);
  assert.equal(moved.json.id, 'auto1');

  // Not plain text: an array or object would slip past the equality checks.
  for (const bad of [{ ...body, employeeId: ['u1'] }, { ...body, employeeId: { $ne: '' } }, { ...body, entryDate: ['2026-12-01'] },
    { ...body, dayType: { a: 1 } }, { ...body, employeeId: 'u1/../u2' }, { ...body, projectId: 'a/b' }]) {
    assert.equal((await dtrCreate()(admin, bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await dtrCreate()(staff, { ...body, employeeId: 'u9' })).status, 403, 'staff file only their own');
  assert.equal((await dtrCreate()(admin, { ...body, employeeId: 'u9' })).status, 201);
});
