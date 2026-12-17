import { getLoginDeviceToken, saveLoginDeviceToken } from './loginDevice';
import { clearUserData } from './clearUserData';

const token = 'ab'.repeat(24);

beforeEach(() => localStorage.clear());

test('a token is kept per account, whatever the letter case typed', () => {
  saveLoginDeviceToken('TJC', token);
  expect(getLoginDeviceToken(' tjc ')).toBe(token);
  expect(getLoginDeviceToken('rjr')).toBeUndefined();
});

test('only a well-formed token is stored or sent', () => {
  for (const bad of ['', 'short', token + 'ff', token.toUpperCase(), null, undefined, 12, { a: 1 }]) {
    saveLoginDeviceToken('tjc', bad);
    expect(getLoginDeviceToken('tjc')).toBeUndefined();
  }
  localStorage.setItem(Object.keys(localStorage)[0] ?? 'pmv2:loginDevice:x', 'junk');
  expect(getLoginDeviceToken('tjc')).toBeUndefined();
});

test('the storage key does not spell out the username, and logout keeps the token', () => {
  saveLoginDeviceToken('some.person', token);
  const keys = Object.keys(localStorage);
  expect(keys).toHaveLength(1);
  expect(keys[0]).not.toContain('some.person');
  clearUserData();
  expect(getLoginDeviceToken('some.person')).toBe(token);
});
