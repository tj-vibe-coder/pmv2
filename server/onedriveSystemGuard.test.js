'use strict';
// The OneDrive proxy only reaches the top-level folders the app uses, and always
// refuses the '00 System' tree (old backups there hold credentials). Runs the
// guard helpers straight out of server.js.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('server.js', 'utf8');
const start = source.indexOf('const ONEDRIVE_BLOCKED_ROOTS');
const end = source.indexOf('function contentTypeForFilename', start);

// `graph` is either one item returned for every lookup, or a map of item id → item.
function load(graph, status = 200, env = {}) {
  const context = {
    process: { env }, console: { warn() {}, error() {}, log() {} }, Set, Math,
    fetch: async (url) => {
      const id = decodeURIComponent(url.split('/items/')[1].split('?')[0]);
      const item = graph && graph.byId ? graph.byId[id] : graph;
      return { ok: status >= 200 && status < 300 && !!item, status: item ? status : 404, json: async () => item };
    },
    encodeURIComponent, decodeURIComponent, String, Buffer, URL,
  };
  vm.runInNewContext(`${source.slice(start, end)}; this.guard = { isBlockedDrivePath, isBlockedDriveItem, isAllowedDriveRoot, uploadProblem, isWritableDrivePath, fileNameProblem };`, context);
  return context.guard;
}

test('paths into the 00 System tree are refused, however they are spelled', () => {
  const { isBlockedDrivePath } = load();
  for (const p of ['00 System', '00 System/Backups', '/00 system/backups/x.json', ' 00 SYSTEM /Backups', '00 System\\Backups',
    'Liquidation Receipts/../00 System/Backups', './00 System', '01 Execution/..']) {
    assert.equal(isBlockedDrivePath(p), true, p);
  }
  for (const p of ['00 Proposal/IO Proposal', '01 Execution/2026', 'Liquidation Receipts/2026/LQ26-001', '00 finance/SOA', '']) {
    assert.equal(isBlockedDrivePath(p), false, p);
  }
});

test('only the folders the app uses are reachable; ONEDRIVE_ALLOWED_ROOTS replaces the list', () => {
  const { isBlockedDrivePath, isAllowedDriveRoot } = load();
  for (const p of ['00 Systems', 'Projects/00 System', 'HR/Payslips', 'Personal', 'Desktop/notes.txt']) {
    assert.equal(isBlockedDrivePath(p), true, p);
  }
  assert.equal(isAllowedDriveRoot('Cash Advance Proofs'), true);
  assert.equal(isAllowedDriveRoot('HR'), false);
  const custom = load(undefined, 200, { ONEDRIVE_ALLOWED_ROOTS: 'HR, 00 System' });
  assert.equal(custom.isBlockedDrivePath('HR/x'), false);
  assert.equal(custom.isBlockedDrivePath('01 Execution/x'), true);
  assert.equal(custom.isBlockedDrivePath('00 System/Backups'), true, '00 System stays refused even if listed');
});

test('uploads refuse executable/active-content types, path-like names and oversize files', () => {
  const { uploadProblem } = load();
  const small = Buffer.from('x').toString('base64');
  for (const name of ['receipt.jpg', 'scan.PDF', 'Quotation.xlsx', 'photo.heic', 'noext']) { // .url: see the shortcut test
    assert.equal(uploadProblem(name, small), null, name);
  }
  for (const name of ['page.html', 'x.HTM', 'logo.svg', 'run.exe', 'a.ps1', 'b.js', 'c.hta', '../a.jpg', 'a/b.jpg', '']) {
    assert.notEqual(uploadProblem(name, small), null, name);
  }
  assert.notEqual(uploadProblem('big.pdf', 'A'.repeat(41 * 1024 * 1024)), null);
});

test('items are refused when they are, or sit inside, the 00 System folder', async () => {
  assert.equal(await load({ name: '00 System', parentReference: { path: '/drive/root:' } }).isBlockedDriveItem('t', 'd', 'x'), true);
  assert.equal(await load({ name: 'snap.json', parentReference: { path: '/drives/abc/root:/00%20System/Backups/2026-10-01' } }).isBlockedDriveItem('t', 'd', 'x'), true);
  assert.equal(await load({ name: 'payslip.pdf', parentReference: { path: '/drive/root:/HR/2026' } }).isBlockedDriveItem('t', 'd', 'x'), true);
  assert.equal(await load({ name: 'HR', parentReference: { path: '/drive/root:' } }).isBlockedDriveItem('t', 'd', 'x'), true);
  assert.equal(await load({ name: 'receipt.jpg', parentReference: { path: '/drive/root:/Liquidation Receipts/2026' } }).isBlockedDriveItem('t', 'd', 'x'), false);
  assert.equal(await load({ name: 'root', root: {} }).isBlockedDriveItem('t', 'd', 'x'), false);
  // Unknown location → refuse; missing item → let the real call return its 404.
  assert.equal(await load({ name: 'odd', parentReference: {} }).isBlockedDriveItem('t', 'd', 'x'), true);
  assert.equal(await load({}, 404).isBlockedDriveItem('t', 'd', 'x'), false);
  await assert.rejects(load({}, 500).isBlockedDriveItem('t', 'd', 'x'));
});

test('without parentReference.path, the guard walks up parent ids to the root', async () => {
  const byId = {
    root: { name: 'root', root: {} },
    sys: { name: '00 System', parentReference: { id: 'root' } },
    bak: { name: 'Backups', parentReference: { id: 'sys' } },
    snap: { name: 'snap.json', parentReference: { id: 'bak' } },
    liq: { name: 'Liquidation Receipts', parentReference: { id: 'root' } },
    rcpt: { name: 'r.jpg', parentReference: { id: 'liq' } },
  };
  const { isBlockedDriveItem } = load({ byId });
  assert.equal(await isBlockedDriveItem('t', 'd', 'snap'), true);
  assert.equal(await isBlockedDriveItem('t', 'd', 'sys'), true);
  assert.equal(await isBlockedDriveItem('t', 'd', 'rcpt'), false);
  assert.equal(await isBlockedDriveItem('t', 'd', 'liq'), false);
  assert.equal(await isBlockedDriveItem('t', 'd', 'root'), false);
});

test('writes need a real allowed folder; top-level folders and the root cannot be changed', async () => {
  const { isWritableDrivePath } = load();
  for (const p of ['', '/', ' / ', '\\']) assert.equal(isWritableDrivePath(p), false, JSON.stringify(p));
  assert.equal(isWritableDrivePath('00 Finance'), true);
  assert.equal(isWritableDrivePath('Liquidation Receipts/2026'), true);
  assert.equal(isWritableDrivePath('HR/2026'), false);

  const top = { name: '01 Execution', parentReference: { path: '/drive/root:' } };
  const inner = { name: 'PCS-1', parentReference: { path: '/drive/root:/01 Execution' } };
  const root = { name: 'root', root: {} };
  assert.equal(await load(top).isBlockedDriveItem('t', 'd', 'x', 'modify'), true, 'top-level folder is protected');
  assert.equal(await load(top).isBlockedDriveItem('t', 'd', 'x', 'container'), false, 'can create inside it');
  assert.equal(await load(top).isBlockedDriveItem('t', 'd', 'x'), false, 'can read it');
  assert.equal(await load(inner).isBlockedDriveItem('t', 'd', 'x', 'modify'), false, 'project folders can still move');
  assert.equal(await load(root).isBlockedDriveItem('t', 'd', 'x', 'container'), true, 'nothing created at the root');
  assert.equal(await load(root).isBlockedDriveItem('t', 'd', 'x', 'modify'), true);

  const byId = {
    root: { name: 'root', root: {} },
    exe: { name: '01 Execution', parentReference: { id: 'root' } },
    proj: { name: 'PCS-1', parentReference: { id: 'exe' } },
  };
  const walk = load({ byId });
  assert.equal(await walk.isBlockedDriveItem('t', 'd', 'exe', 'modify'), true);
  assert.equal(await walk.isBlockedDriveItem('t', 'd', 'proj', 'modify'), false);
  assert.equal(await walk.isBlockedDriveItem('t', 'd', 'root', 'container'), true);
});

test('folders are limited by role: finance for admins and the tax filer, receipts only for viewers', () => {
  const { isWritableDrivePath, isBlockedDrivePath } = load();
  const staff = { role: 'user' }; const viewer = { role: 'viewer' }; const phone = { role: 'user', scannerScope: true };
  const bookkeeper = { role: 'tax_filer' }; const admin = { role: 'admin' };
  assert.equal(isBlockedDrivePath('00 Finance/INV-1', staff), true);
  assert.equal(isBlockedDrivePath('00 Finance/INV-1', bookkeeper), false);
  assert.equal(isBlockedDrivePath('00 Finance/INV-1', admin), false);
  assert.equal(isWritableDrivePath('Liquidation Receipts/2026', viewer), true);
  assert.equal(isWritableDrivePath('01 Execution/P1', viewer), false);
  assert.equal(isWritableDrivePath('01 Execution/P1', phone), false);
  assert.equal(isWritableDrivePath('01 Execution/P1', staff), true);
  assert.equal(isBlockedDrivePath('01 Execution/P1', viewer), false, 'viewers can still read');
});

test('dangerous names are refused on upload and rename; .url files must be plain company links', () => {
  const { uploadProblem, fileNameProblem } = load();
  const b64 = (t) => Buffer.from(t).toString('base64');
  assert.match(fileNameProblem('receipt.html'), /can't be stored/);
  assert.match(fileNameProblem('receipt.HTML. '), /can't be stored/);
  assert.equal(fileNameProblem('panel.dwg'), null);
  assert.equal(uploadProblem('p.url', b64('[InternetShortcut]\r\nURL=https://contoso.sharepoint.com/sites/x\r\n')), null);
  assert.ok(uploadProblem('p.url', b64('[InternetShortcut]\r\nURL=file://server/share\r\n')));
  assert.ok(uploadProblem('p.url', b64('[InternetShortcut]\r\nURL=https://contoso.sharepoint.com/x\r\nIconFile=\\\\evil\\i.ico\r\n')));
  assert.ok(uploadProblem('p.url', b64('[InternetShortcut]\r\nURL=https://evil.example/x\r\n')));
});
