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
function load(graph, status = 200, env = {}, driveHost = '', extra = {}) {
  const context = {
    process: { env }, console: { warn() {}, error() {}, log() {} }, Set, Math,
    corporateDriveHost: driveHost, // learnt from the drive itself in server.js
    fetch: async (url) => {
      const id = decodeURIComponent(url.split('/items/')[1].split('?')[0]);
      const item = graph && graph.byId ? graph.byId[id] : graph;
      return { ok: status >= 200 && status < 300 && !!item, status: item ? status : 404, json: async () => item };
    },
    encodeURIComponent, decodeURIComponent, String, Buffer, URL, Number, Infinity,
    isAdminRole: (u) => !!u && ['superadmin', 'admin'].includes(u.role),
    ...extra,
  };
  vm.runInNewContext(`${source.slice(start, end)}; this.guard = { isBlockedDrivePath, isBlockedDriveItem, isAllowedDriveRoot, uploadProblem, isWritableDrivePath, fileNameProblem, shortcutProblem, isImageBytes, driveModifyRefusal, uploadConflictQuery };`, context);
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
  // The root itself is never handed out by id: its listing goes through the filtered path route.
  assert.equal(await load({ name: 'root', root: {} }).isBlockedDriveItem('t', 'd', 'x'), true);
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
  assert.equal(await isBlockedDriveItem('t', 'd', 'root'), true);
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
  assert.equal(isWritableDrivePath('01 Execution/P1', viewer), true, 'viewers attach photos to the reports they file');
  assert.equal(isWritableDrivePath('00 Proposal/IO Proposal/P1', viewer), false);
  assert.equal(isWritableDrivePath('01 Execution/P1', phone), false);
  assert.equal(isWritableDrivePath('Liquidation Receipts/2026', phone), true);
  assert.equal(isWritableDrivePath('01 Execution/P1', staff), true);
  assert.equal(isBlockedDrivePath('01 Execution/P1', viewer), false, 'viewers can still read');
  // Proposals hold costs and markup: not for the phone scanner, the tax filer,
  // or a viewer without Project Monitoring.
  for (const who of [viewer, phone, bookkeeper]) assert.equal(isBlockedDrivePath('00 Proposal/IO Proposal/P1', who), true);
  assert.equal(isBlockedDrivePath('00 Proposal/IO Proposal/P1', { role: 'viewer', project_monitoring: true }), false);
  assert.equal(isBlockedDrivePath('00 Proposal/IO Proposal/P1', staff), false);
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
  // A lone CR is a line break to Windows: it can't hide a second key.
  assert.ok(uploadProblem('p.url', b64('[InternetShortcut]\rURL=https://contoso.sharepoint.com/x\rIconFile=\\\\evil\\i.ico\r')));
  assert.ok(uploadProblem('p.url', b64('[InternetShortcut]\nURL=https://contoso.sharepoint.com/x\u2028IconFile=x\n')));
  assert.ok(uploadProblem('p.url', b64('[InternetShortcut]\r\nURL=https://user@contoso.sharepoint.com/x\r\n')));
  // A rename or move can never turn a file into a shortcut; only an upload (which reads the content) can.
  assert.match(fileNameProblem('notes.url'), /only be created by the app/);
  assert.match(fileNameProblem('notes.URL. '), /only be created by the app/);
  assert.equal(fileNameProblem('notes.url', { allowShortcut: true }), null);
  for (const name of ['addin.xll', 'remote.rdp', 'setup.msix', 'macro.docm', 'x.appinstaller']) {
    assert.ok(fileNameProblem(name), name);
  }
});

test('once the company drive is known, a shortcut may only point at that tenant', () => {
  const b64 = (t) => Buffer.from(t).toString('base64');
  const link = (host) => b64(`[InternetShortcut]\r\nURL=https://${host}/personal/x\r\n`);
  const known = load(undefined, 200, {}, 'contoso-my.sharepoint.com');
  assert.equal(known.uploadProblem('p.url', link('contoso-my.sharepoint.com')), null);
  assert.equal(known.uploadProblem('p.url', link('contoso.sharepoint.com')), null);
  assert.ok(known.uploadProblem('p.url', link('attacker.sharepoint.com')), 'another tenant is refused');
  assert.ok(known.uploadProblem('p.url', link('onedrive.live.com')));
  const listed = load(undefined, 200, { ONEDRIVE_SHORTCUT_HOSTS: 'files.example.com' });
  assert.equal(listed.uploadProblem('p.url', link('files.example.com')), null);
  assert.ok(listed.uploadProblem('p.url', link('contoso.sharepoint.com')));
});

test('a receipt rotation may only write picture bytes', () => {
  const { isImageBytes } = load();
  assert.equal(isImageBytes(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), true, 'jpeg');
  assert.equal(isImageBytes(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])), true, 'png');
  assert.equal(isImageBytes(Buffer.from('<html><script>alert(1)</script></html>')), false);
  assert.equal(isImageBytes(Buffer.from('%PDF-1.7 ....')), false);
  assert.equal(isImageBytes(Buffer.alloc(0)), false);
});

// Who uploaded what (onedrive_uploads) and which liquidations are filed.
function driveDb({ uploads = {}, liquidations = [] } = {}) {
  return {
    collection: (name) => name === 'onedrive_uploads'
      ? { doc: (id) => ({ get: async () => ({ exists: decodeURIComponent(id) in uploads, data: () => ({ by: uploads[decodeURIComponent(id)] }) }) }) }
      : { where: (_f, _o, formNo) => ({ limit: () => ({ get: async () => ({ docs: liquidations.filter((l) => l.form_no === formNo).map((l) => ({ data: () => l })) }) }) }) },
  };
}

test('staff change only their own files; structure, payment proofs and filed receipts are an admin job', async () => {
  const staff = { id: 'u1', role: 'user' }; const admin = { id: 'a1', role: 'admin' };
  const byId = {
    exec: { id: 'exec', name: '01 Execution', folder: { childCount: 3 }, parentReference: { path: '/drive/root:' } },
    year: { id: 'year', name: 'IO Proposal', folder: { childCount: 3 }, parentReference: { path: '/drive/root:/00 Proposal' } },
    proj: { id: 'proj', name: 'PCS-1', folder: { childCount: 2 }, parentReference: { path: '/drive/root:/00 Proposal/IO Proposal' } },
    empty: { id: 'empty', name: 'Photos', folder: { childCount: 0 }, parentReference: { path: '/drive/root:/01 Execution/PCS-1' } },
    mine: { id: 'mine', name: 'a.jpg', file: {}, parentReference: { path: '/drive/root:/01 Execution/PCS-1' } },
    theirs: { id: 'theirs', name: 'b.jpg', file: {}, parentReference: { path: '/drive/root:/01 Execution/PCS-1' } },
    old: { id: 'old', name: 'c.jpg', file: {}, parentReference: { path: '/drive/root:/01 Execution/PCS-1' } },
    proof: { id: 'proof', name: 'p.jpg', file: {}, parentReference: { path: '/drive/root:/Cash%20Advance%20Proofs/2026' } },
    filed: { id: 'filed', name: 'r.jpg', file: {}, parentReference: { path: '/drive/root:/Liquidation Receipts/2026/LQ26-001' } },
    ownFiled: { id: 'ownFiled', name: 'r.jpg', file: {}, parentReference: { path: '/drive/root:/Liquidation Receipts/2026/LQ26-002' } },
  };
  const db = driveDb({ uploads: { mine: 'u1', theirs: 'u9' }, liquidations: [
    { form_no: 'LQ26-001', status: 'submitted', user_id: 'u9' }, { form_no: 'LQ26-002', status: 'submitted', user_id: 'u1' },
  ] });
  const { driveModifyRefusal } = load({ byId }, 200, {}, '', { db });
  const ask = (id, user = staff, op = 'delete') => driveModifyRefusal('t', 'd', id, user, op);

  for (const id of Object.keys(byId)) assert.equal(await ask(id, admin), null, `admin ${id}`);
  assert.match(await ask('exec', staff, 'rename'), /Only an admin can change this folder/);
  assert.match(await ask('year', staff, 'move'), /Only an admin can change this folder/);
  assert.equal(await ask('proj', staff, 'move'), null, 'a won proposal still moves to Execution');
  assert.match(await ask('proj'), /still has files/);
  assert.equal(await ask('empty'), null);
  assert.equal(await ask('mine'), null);
  assert.match(await ask('theirs'), /person who uploaded/);
  assert.equal(await ask('old'), null, 'files from before uploads were noted stay editable in project folders');
  assert.match(await ask('proof'), /payment proof/);
  assert.match(await ask('filed'), /another person's submitted liquidation/);
  assert.equal(await ask('ownFiled'), null);
  // A phone-scanner session never gets the admin pass, whoever paired it.
  assert.match(await ask('theirs', { id: 'a1', role: 'admin', scannerScope: true }), /person who uploaded/);
  assert.equal(await ask('gone'), null, 'a missing item is left to the real call');
});

test('an upload replaces a same-name file only for its uploader or an admin', async () => {
  const existing = { id: 'x1', name: 'receipt.jpg', file: {} };
  const graph = { ok: true, status: 200, json: async () => existing };
  const make = (uploads) => load(undefined, 200, {}, '', { db: driveDb({ uploads }), fetch: async () => graph }).uploadConflictQuery;
  const args = { token: 't', driveId: 'd', folderId: 'f', filename: 'receipt.jpg' };
  const replace = await make({})({ id: 'a1', role: 'admin' }, args);
  const keep = await make({ x1: 'u9' })({ id: 'u1', role: 'user' }, args);
  assert.notEqual(keep, replace);
  assert.match(keep, /rename/, 'someone else\'s file is kept; the new one gets another name');
  assert.equal(await make({ x1: 'u1' })({ id: 'u1', role: 'user' }, args), replace, 're-uploading your own file replaces it');
  assert.match(await make({})({ id: 'u1', role: 'user' }, args), /rename/, 'no note of who uploaded it: keep it');
  assert.match(await make({ x1: 'u1' })({ id: 'a1', role: 'admin', scannerScope: true }, args), /rename/, 'a phone session only replaces its own');
});
