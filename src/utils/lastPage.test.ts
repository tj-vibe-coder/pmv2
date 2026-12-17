/* eslint-disable no-script-url -- proves a script URL is never resumed */
import { clearLastPage, getLastPage, resumablePath, saveLastPage } from './lastPage';

const KEY = 'pmv2:lastPage';

describe('lastPage', () => {
  beforeEach(() => localStorage.clear());

  it('remembers an ordinary page with its query and hash', () => {
    saveLastPage('/finance/collections?project_id=7#top');
    expect(getLastPage()).toBe('/finance/collections?project_id=7#top');
    clearLastPage();
    expect(getLastPage()).toBeNull();
  });

  it('never saves a scan link: the clock page is remembered bare', () => {
    saveLastPage('/employee/clock?scan=1');
    expect(localStorage.getItem(KEY)).toBe('/employee/clock');
    expect(getLastPage()).toBe('/employee/clock');
  });

  it('drops every query on the clock page, whatever its spelling', () => {
    expect(resumablePath('/employee/clock?x=1&scan=1#a')).toBe('/employee/clock');
    expect(resumablePath('/Employee/Clock/?scan=1')).toBe('/employee/clock');
    expect(resumablePath('/employee/clock?%73can=1')).toBe('/employee/clock');
  });

  it('strips scan= from any other page but keeps the rest', () => {
    expect(resumablePath('/employee?scan=1')).toBe('/employee');
    expect(resumablePath('/employee/dtr?month=2026-12&scan=1#x')).toBe('/employee/dtr?month=2026-12#x');
    expect(resumablePath('/employee/dtr?%73can=1&a=b')).toBe('/employee/dtr?a=b');
  });

  it('cannot restore a scan link that an older build already saved', () => {
    localStorage.setItem(KEY, '/employee/clock?scan=1');
    expect(getLastPage()).toBe('/employee/clock');
    localStorage.setItem(KEY, '/employee/dtr?scan=1');
    expect(getLastPage()).toBe('/employee/dtr');
  });

  it('does not remember login, root or the phone scanner page', () => {
    ['/', '/login', '/login?next=x', '/scan', '/scan?t=abc', '/SCAN/'].forEach((p) => {
      saveLastPage(p);
      expect(localStorage.getItem(KEY)).toBeNull();
      expect(resumablePath(p)).toBeNull();
    });
  });

  it('only ever returns a same-app path', () => {
    ['//evil.example/x', 'https://evil.example', 'javascript:alert(1)', '/\\evil.example', '', 'dashboard'].forEach((p) => {
      localStorage.setItem(KEY, p);
      expect(getLastPage()).toBeNull();
    });
    expect(resumablePath(null)).toBeNull();
    expect(resumablePath(undefined)).toBeNull();
  });
});
