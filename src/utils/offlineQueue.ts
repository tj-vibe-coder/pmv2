/**
 * Offline queue for DTR punches. When a save can't reach the server (no signal
 * on a job site), the punch is stashed in localStorage and flushed when the
 * connection returns. Punches carry a device timestamp; the server records its
 * own submit time, so an offline delay stays auditable.
 *
 * Each punch is tagged with the account that queued it and is only ever sent
 * with that same account's token: on a shared phone, a punch queued by one
 * user is dropped (never sent) if someone else is signed in when it flushes.
 */

const KEY = 'dtr_offline_queue';

export interface QueuedPunch {
  key: string;          // `${employeeId}:${entryDate}` — one queued punch per day
  employeeId: string;
  entryDate: string;
  existingId: string | null;
  body: Record<string, unknown>;  // the /api/dtr payload
  queuedAt: string;     // device ISO time when queued
  queuedBy: string;     // id of the signed-in account that queued it
}

/** Id of the signed-in account (from the cached user), or null. */
export function currentUserId(): string | null {
  try {
    const raw = localStorage.getItem('netpacific_user');
    if (!raw) return null;
    const id = (JSON.parse(raw) as { id?: unknown })?.id;
    return id === undefined || id === null || id === '' ? null : String(id);
  } catch {
    return null;
  }
}

export function readQueue(): QueuedPunch[] {
  try { const raw = localStorage.getItem(KEY); return raw ? JSON.parse(raw) as QueuedPunch[] : []; } catch { return []; }
}

function writeQueue(q: QueuedPunch[]): void {
  try { localStorage.setItem(KEY, JSON.stringify(q)); } catch { /* storage unavailable/full */ }
}

/**
 * Queue a punch for the signed-in account. Returns false (nothing queued) when
 * no one is signed in, since an untagged punch could never be sent.
 */
export function enqueuePunch(item: Omit<QueuedPunch, 'queuedBy'>): boolean {
  const queuedBy = currentUserId();
  if (!queuedBy) return false;
  // Newest punch for a day wins.
  const q = readQueue().filter((x) => !(x.key === item.key && x.queuedBy === queuedBy));
  q.push({ ...item, queuedBy });
  writeQueue(q);
  return true;
}

/** Punches waiting to sync for the signed-in account. */
export function queueCount(): number {
  const me = currentUserId();
  if (!me) return 0;
  return readQueue().filter((x) => x.queuedBy === me).length;
}

function authHeaders(): Record<string, string> {
  const token = localStorage.getItem('netpacific_token');
  return { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) };
}

type Outcome = 'synced' | 'retry' | 'drop';

/**
 * A server answer we will never get past by retrying (validation, forbidden,
 * not found, paid-lock...) drops the punch. 408/429 are transient, and 401
 * means the session expired — the same user can sign in again and resend.
 */
function outcomeOf(res: Response): Outcome {
  if (res.ok) return 'synced';
  if (res.status >= 400 && res.status < 500 && ![401, 408, 429].includes(res.status)) return 'drop';
  return 'retry';
}

async function saveOne(apiBase: string, item: QueuedPunch): Promise<Outcome> {
  const headers = authHeaders();
  if (item.existingId) {
    const res = await fetch(`${apiBase}/api/dtr/${encodeURIComponent(item.existingId)}`, { method: 'PUT', headers, body: JSON.stringify(item.body) });
    return outcomeOf(res);
  }
  const res = await fetch(`${apiBase}/api/dtr`, { method: 'POST', headers, body: JSON.stringify(item.body) });
  if (res.status === 409) {
    // An entry for this date already exists (e.g. created online meanwhile) —
    // look it up and PUT so the offline punch still lands.
    try {
      const g = await fetch(`${apiBase}/api/dtr?employeeId=${encodeURIComponent(item.employeeId)}`, { headers });
      if (g.ok) {
        const entries = await g.json();
        const found = Array.isArray(entries)
          ? entries.find((e: { id?: string; entryDate?: string }) => e.entryDate === item.entryDate)
          : null;
        if (found?.id) {
          const put = await fetch(`${apiBase}/api/dtr/${encodeURIComponent(found.id)}`, { method: 'PUT', headers, body: JSON.stringify(item.body) });
          return outcomeOf(put);
        }
      }
    } catch { /* fall through */ }
    return 'synced'; // server already has an entry for the day; don't retry forever
  }
  return outcomeOf(res);
}

/**
 * Try to sync the signed-in account's queued punches. Keeps the ones that can
 * still succeed later; drops punches queued by another (or no) account without
 * sending them, and punches the server rejected for good.
 */
export async function flushQueue(apiBase: string): Promise<{ synced: number; failed: number; dropped: number }> {
  const q = readQueue();
  if (q.length === 0) return { synced: 0, failed: 0, dropped: 0 };
  const me = currentUserId();
  if (!me || !localStorage.getItem('netpacific_token')) {
    return { synced: 0, failed: q.length, dropped: 0 }; // signed out: send nothing
  }
  const remaining: QueuedPunch[] = [];
  let synced = 0;
  let dropped = 0;
  for (const item of q) {
    if (!item || item.queuedBy !== me) { dropped++; continue; } // other account or legacy untagged
    try {
      const outcome = await saveOne(apiBase, item);
      if (outcome === 'synced') synced++;
      else if (outcome === 'drop') dropped++;
      else remaining.push(item);
    } catch {
      remaining.push(item); // still offline
    }
  }
  writeQueue(remaining);
  return { synced, failed: remaining.length, dropped };
}
