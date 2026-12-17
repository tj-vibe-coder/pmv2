'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { isSafeStoredUrl, findUnsafeUrl, stripDottedKeys, createUnsafeUrlGuard } = require('./requestSafety');

test('stored links must be http(s), mailto/tel, relative, or an inline image', () => {
  for (const ok of ['https://iocontroltech-my.sharepoint.com/x', 'http://localhost:3000/a', '/sales/clients', 'folder/file.pdf',
    'mailto:a@example.com', 'tel:+630000', '', 'data:image/png;base64,iVBORw0KGgo=', 'data:image/jpeg;base64,/9j/']) {
    assert.equal(isSafeStoredUrl(ok), true, ok);
  }
  for (const bad of ['javascript:alert(1)', 'JavaScript:alert(1)', ' javascript:alert(1)', 'java\tscript:alert(1)',
    'java\nscript:alert(1)', '\u0001javascript:x', 'vbscript:msgbox', 'data:text/html;base64,PHNjcmlwdD4=',
    'data:image/svg+xml;base64,PHN2Zz4=', 'file:///C:/x', 'blob:https://x/y']) {
    assert.equal(isSafeStoredUrl(bad), false, JSON.stringify(bad));
  }
  assert.equal(isSafeStoredUrl(42), true, 'non-strings are left to the route');
});

test('findUnsafeUrl walks nested objects and arrays and names the field', () => {
  assert.equal(findUnsafeUrl({ name: 'javascript:not-a-link-field' }), null);
  assert.equal(findUnsafeUrl({ scan_file: { onedrive_web_url: 'javascript:alert(1)' } }), 'scan_file.onedrive_web_url');
  assert.equal(findUnsafeUrl({ attachments: [{ webUrl: 'https://ok' }, { webUrl: 'javascript:x' }] }), 'attachments.1.webUrl');
  assert.equal(findUnsafeUrl({ proposalFolderUrl: 'https://ok', imageSrc: 'data:image/png;base64,AA' }), null);
  assert.equal(findUnsafeUrl(null), null);
  assert.equal(findUnsafeUrl('javascript:x'), null);
});

test('stripDottedKeys drops field-path keys and keeps the rest', () => {
  assert.deepEqual(stripDottedKeys({ 'awarded.price': 1, name: 'x', nested: { 'a.b': 1 } }), { name: 'x', nested: { 'a.b': 1 } });
  assert.deepEqual(stripDottedKeys([1, 2]), [1, 2]);
  assert.equal(stripDottedKeys(null), null);
});

test('the guard rejects unsafe links on API writes only', () => {
  const guard = createUnsafeUrlGuard();
  const run = (method, path, body) => {
    let status = 200; let nextCalled = false; let payload;
    const res = { status(c) { status = c; return this; }, json(d) { payload = d; return this; } };
    guard({ method, path, body }, res, () => { nextCalled = true; });
    return { status, nextCalled, payload };
  };
  const bad = { link: 'javascript:alert(1)' };
  assert.equal(run('PUT', '/api/invoices/1', bad).status, 400);
  assert.match(run('POST', '/api/whiteboard', bad).payload.error, /"link"/);
  assert.equal(run('GET', '/api/invoices', bad).nextCalled, true);
  assert.equal(run('POST', '/not-api', bad).nextCalled, true);
  assert.equal(run('POST', '/api/whiteboard', { link: 'https://ok' }).nextCalled, true);
});

test('links inside arrays, JSON-string fields and over-deep bodies are checked too', () => {
  assert.equal(findUnsafeUrl({ links: ['https://a.example', 'javascript:alert(1)'] }), 'links.1');
  assert.equal(findUnsafeUrl({ receipts_json: JSON.stringify([{ webUrl: 'javascript:alert(1)' }]) }), 'receipts_json.0.webUrl');
  assert.equal(findUnsafeUrl({ rows_json: '[{"note":"javascript: is text here"}]' }), null);
  assert.equal(findUnsafeUrl({ tags: ['javascript:not-a-link-field'] }), null);
  let deep = {}; const root = deep;
  for (let i = 0; i < 40; i++) { deep.child = {}; deep = deep.child; }
  assert.notEqual(findUnsafeUrl(root), null);
});
