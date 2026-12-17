/* eslint-disable no-script-url -- these tests exist to prove script URLs are refused */
import { isSafeExternalUrl, safeHref, safeOpen } from './safeUrl';

describe('isSafeExternalUrl', () => {
  it('allows absolute http(s) URLs', () => {
    expect(isSafeExternalUrl('https://iocontroltech-my.sharepoint.com/personal/x/Documents/a.pdf')).toBe(true);
    expect(isSafeExternalUrl('http://example.com/path?q=1')).toBe(true);
    expect(isSafeExternalUrl('  HTTPS://example.com  ')).toBe(true);
  });

  it('rejects script and data schemes', () => {
    expect(isSafeExternalUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeExternalUrl('JavaScript:alert(1)')).toBe(false);
    expect(isSafeExternalUrl(' javascript:alert(1)')).toBe(false);
    expect(isSafeExternalUrl('java\tscript:alert(1)')).toBe(false);
    expect(isSafeExternalUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
    expect(isSafeExternalUrl('vbscript:msgbox(1)')).toBe(false);
    expect(isSafeExternalUrl('blob:https://pmv2-851ae.web.app/abc')).toBe(false);
    expect(isSafeExternalUrl('file:///etc/passwd')).toBe(false);
  });

  it('rejects relative and protocol-relative URLs', () => {
    expect(isSafeExternalUrl('//evil.example/x')).toBe(false);
    expect(isSafeExternalUrl('/api/projects')).toBe(false);
    expect(isSafeExternalUrl('folder/file.pdf')).toBe(false);
    expect(isSafeExternalUrl('https:\\\\evil.example')).toBe(false);
    expect(isSafeExternalUrl('https:/evil.example')).toBe(false);
  });

  it('rejects empty and non-string values', () => {
    expect(isSafeExternalUrl('')).toBe(false);
    expect(isSafeExternalUrl('   ')).toBe(false);
    expect(isSafeExternalUrl(undefined)).toBe(false);
    expect(isSafeExternalUrl(null)).toBe(false);
    expect(isSafeExternalUrl(42)).toBe(false);
  });
});

describe('safeHref', () => {
  it('returns an absolute http(s) URL, trimmed', () => {
    expect(safeHref('https://iocontroltech-my.sharepoint.com/personal/x/Documents/a.pdf'))
      .toBe('https://iocontroltech-my.sharepoint.com/personal/x/Documents/a.pdf');
    expect(safeHref('http://example.com/path?q=1#frag')).toBe('http://example.com/path?q=1#frag');
    expect(safeHref('  https://example.com/a  ')).toBe('https://example.com/a');
  });

  it('returns undefined for anything that could run script or leave http(s)', () => {
    [
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      ' javascript:alert(1)',
      'java\tscript:alert(1)',
      'java\nscript:alert(1)',
      '\u0001javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'blob:https://pmv2-851ae.web.app/abc',
      'file:///C:/Windows/system32',
      'odopen://sync?weUrl=x',
      'mailto:someone@example.com',
    ].forEach((url) => expect(safeHref(url)).toBeUndefined());
  });

  it('returns undefined for relative, protocol-relative and malformed links', () => {
    ['//evil.example/x', '/api/projects', 'folder/file.pdf', 'https:\\\\evil.example', 'https:/evil.example', 'https://', 'example.com']
      .forEach((url) => expect(safeHref(url)).toBeUndefined());
  });

  it('returns undefined for empty and non-string values', () => {
    [undefined, null, '', '   ', 42, {}, ['https://example.com'], true]
      .forEach((url) => expect(safeHref(url)).toBeUndefined());
  });

  it('gives an anchor no href at all when the stored link is unsafe', () => {
    const a = document.createElement('a');
    const unsafe = safeHref('javascript:alert(1)');
    if (unsafe) a.href = unsafe;
    expect(a.hasAttribute('href')).toBe(false);
    const safe = safeHref('https://example.com/a');
    if (safe) a.href = safe;
    expect(a.getAttribute('href')).toBe('https://example.com/a');
  });
});

describe('safeOpen', () => {
  const realOpen = window.open;
  let openSpy: jest.Mock;
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    openSpy = jest.fn();
    window.open = openSpy as unknown as typeof window.open;
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    window.open = realOpen;
    warnSpy.mockRestore();
  });

  it('opens safe URLs in a new tab without opener', () => {
    safeOpen('https://example.com/a');
    expect(openSpy).toHaveBeenCalledWith('https://example.com/a', '_blank', 'noopener,noreferrer');
  });

  it('does nothing for unsafe URLs', () => {
    safeOpen('javascript:alert(1)');
    safeOpen('data:text/html,hi');
    safeOpen(undefined);
    expect(openSpy).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(3);
  });
});
