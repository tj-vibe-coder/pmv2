/**
 * "This browser has signed in to this account before."
 *
 * Five wrong passwords lock an account for 15 minutes, so anyone who knows a
 * username could keep its owner locked out. After a successful sign-in the
 * server hands this browser a token; sending it with later sign-ins gives the
 * browser its own attempt budget, so guesses made elsewhere don't lock it out.
 *
 * The token is not a credential (it never signs anyone in) and is kept on
 * logout on purpose. The storage key holds a short hash of the username, not
 * the username, so a shared device doesn't list who has used it.
 */
const PREFIX = 'pmv2:loginDevice:';
const TOKEN_RE = /^[a-f0-9]{48}$/;

function keyFor(username: string): string {
  // FNV-1a: only to keep the plain username out of the key name.
  let hash = 0x811c9dc5;
  const name = username.trim().toLowerCase();
  for (let i = 0; i < name.length; i += 1) {
    hash ^= name.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return PREFIX + (hash >>> 0).toString(16);
}

export function getLoginDeviceToken(username: string): string | undefined {
  try {
    const token = localStorage.getItem(keyFor(username));
    return token && TOKEN_RE.test(token) ? token : undefined;
  } catch {
    return undefined; // storage blocked: sign in with the shared budget
  }
}

export function saveLoginDeviceToken(username: string, token: unknown): void {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return;
  try {
    localStorage.setItem(keyFor(username), token);
  } catch {
    /* storage blocked */
  }
}
