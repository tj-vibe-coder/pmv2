/**
 * Offline queue for DTR punches. When a save can't reach the server (no signal
 * on a job site), the punch is stashed in localStorage and flushed when the
 * connection returns. Punches carry a device timestamp; the server records its
 * own submit time, so an offline delay stays auditable.
 *
 * Nothing in the queue is ever silently deleted:
 * - each punch is tagged with the account that queued it and is only ever sent
 *   with that same account's token. On a shared phone, a punch queued by one
 *   user stays in the queue, untouched and unsent, while someone else is
 *   signed in, and goes out the next time its owner signs in;
 * - a punch queued before tagging existed is treated as belonging to the
 *   employee named in the punch itself (`employeeId`); if it names no one it
 *   stays where it is;
 * - a punch the server refuses for good (a 4xx other than 401/408/429) moves
 *   to a separate "needs attention" list (`dtr_offline_rejected`) with the
 *   server's reason. The DTR page shows that list to its owner, who decides
 *   when to discard an entry.
 */

const KEY = 'dtr_offline_queue';
const REJECTED_KEY = 'dtr_offline_rejected';

export interface QueuedPunch {
  key: string;          // `${employeeId}:${entryDate}` — one queued punch per day
  employeeId: string;
  entryDate: string;
  existingId: string | null;
  body: Record<string, unknown>;  // the /api/dtr payload
  queuedAt: string;     // device ISO time when queued
  queuedBy: string;     // id of the signed-in account that queued it
}

/** A punch the server refused; kept until its owner discards it. */
export interface RejectedPunch extends QueuedPunch {
  id: string;           // unique within the list (used to discard one entry)
  rejectedAt: string;   // device ISO time when the server refused it
  status: number;       // HTTP status of the refusal
  reason: string;       // the server's error message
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

function asId(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() ? value : null;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

/**
 * The account a queued punch belongs to: its `queuedBy` tag, or — for a punch
 * queued before tagging existed — the employee the punch itself names. Null
 * when neither is there (such a punch is never sent and never removed).
 */
export function punchOwner(item: unknown): string | null {
  if (!item || typeof item !== 'object') return null;
  const p = item as Partial<QueuedPunch>;
  const tagged = asId(p.queuedBy);
  if (tagged) return tagged;
  const body = p.body && typeof p.body === 'object' ? (p.body as Record<string, unknown>) : null;
  return asId(p.employeeId) ?? asId(body?.employeeId);
}

function readList<T>(storageKey: string): T[] {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function writeList(storageKey: string, list: unknown[]): boolean {
  try {
    localStorage.setItem(storageKey, JSON.stringify(list));
    return true;
  } catch {
    return false; // storage unavailable/full
  }
}

export function readQueue(): QueuedPunch[] {
  return readList<QueuedPunch>(KEY);
}

/**
 * Queue a punch for the signed-in account. Returns false (nothing queued) when
 * no one is signed in, since an untagged punch could never be sent.
 */
export function enqueuePunch(item: Omit<QueuedPunch, 'queuedBy'>): boolean {
  const queuedBy = currentUserId();
  if (!queuedBy) return false;
  // Newest punch for a day wins — among this account's own punches only.
  const q = readQueue().filter((x) => !(x && x.key === item.key && punchOwner(x) === queuedBy));
  q.push({ ...item, queuedBy });
  return writeList(KEY, q);
}

/** Punches waiting to sync for the signed-in account. */
export function queueCount(): number {
  const me = currentUserId();
  if (!me) return 0;
  return readQueue().filter((x) => punchOwner(x) === me).length;
}

/** Every refused punch in this browser, whoever owns it. */
export function readRejected(): RejectedPunch[] {
  return readList<RejectedPunch>(REJECTED_KEY).filter((x) => !!x && typeof x === 'object');
}

/** Refused punches that belong to the signed-in account, oldest first. */
export function rejectedForCurrentUser(): RejectedPunch[] {
  const me = currentUserId();
  if (!me) return [];
  return readRejected().filter((x) => punchOwner(x) === me);
}

/** Discard one refused punch. Only its owner can; returns whether it was removed. */
export function discardRejected(id: string): boolean {
  const me = currentUserId();
  if (!me) return false;
  const all = readList<RejectedPunch>(REJECTED_KEY);
  const next = all.filter((x) => !(x && x.id === id && punchOwner(x) === me));
  if (next.length === all.length) return false;
  return writeList(REJECTED_KEY, next);
}

function authHeaders(): Record<string, string> {
  const token = localStorage.getItem('netpacific_token');
  return { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) };
}

type Outcome =
  | { kind: 'synced' }
  | { kind: 'retry' }
  | { kind: 'rejected'; status: number; reason: string };

const SYNCED: Outcome = { kind: 'synced' };
const RETRY: Outcome = { kind: 'retry' };

/** The server's own words for a refusal, or a plain fallback. */
async function reasonOf(res: Response): Promise<string> {
  try {
    const data: unknown = await res.json();
    if (data && typeof data === 'object') {
      const { error, message } = data as { error?: unknown; message?: unknown };
      const text = typeof error === 'string' && error.trim() ? error : typeof message === 'string' ? message : '';
      if (text.trim()) return text.trim().slice(0, 500);
    }
  } catch {
    /* no JSON body */
  }
  return `The server refused this punch (HTTP ${res.status}).`;
}

/**
 * A server answer we will never get past by retrying (validation, forbidden,
 * not found, paid-lock...) is a rejection. 408/429 are transient, and 401
 * means the session expired — the same user can sign in again and resend.
 */
async function outcomeOf(res: Response): Promise<Outcome> {
  if (res.ok) return SYNCED;
  if (res.status >= 400 && res.status < 500 && ![401, 408, 429].includes(res.status)) {
    return { kind: 'rejected', status: res.status, reason: await reasonOf(res) };
  }
  return RETRY;
}

async function saveOne(apiBase: string, item: QueuedPunch): Promise<Outcome> {
  const headers = authHeaders();
  if (item.existingId) {
    const res = await fetch(`${apiBase}/api/dtr/${encodeURIComponent(item.existingId)}`, { method: 'PUT', headers, body: JSON.stringify(item.body) });
    return outcomeOf(res);
  }
  const res = await fetch(`${apiBase}/api/dtr`, { method: 'POST', headers, body: JSON.stringify(item.body) });
  if (res.status !== 409) return outcomeOf(res);

  // An entry for this date already exists (e.g. created online meanwhile) —
  // look it up and PUT so the offline punch still lands.
  const conflict = await outcomeOf(res);
  const lookup = await fetch(`${apiBase}/api/dtr?employeeId=${encodeURIComponent(item.employeeId)}`, { headers });
  if (!lookup.ok) {
    // Could not look: keep the punch if a retry can help, else report the conflict.
    return (await outcomeOf(lookup)).kind === 'retry' ? RETRY : conflict;
  }
  let entries: unknown = null;
  try {
    entries = await lookup.json();
  } catch {
    return RETRY;
  }
  const found = Array.isArray(entries)
    ? (entries as Array<{ id?: string; entryDate?: string } | null>).find((e) => !!e && e.entryDate === item.entryDate)
    : null;
  if (!found?.id) return conflict; // the server says it exists but will not show it: needs a person
  const put = await fetch(`${apiBase}/api/dtr/${encodeURIComponent(found.id)}`, { method: 'PUT', headers, body: JSON.stringify(item.body) });
  return outcomeOf(put);
}

export interface FlushResult {
  /** Sent and accepted. */
  synced: number;
  /** Still waiting (offline, server error, or signed out) — will be retried. */
  failed: number;
  /** Refused by the server and moved to the "needs attention" list. */
  rejected: number;
}

let rejectedSeq = 0;
function newRejectedId(): string {
  rejectedSeq += 1;
  return `rej_${Date.now().toString(36)}_${rejectedSeq}_${Math.random().toString(36).slice(2, 8)}`;
}

let inFlight: Promise<FlushResult> | null = null;

/**
 * Try to sync the signed-in account's queued punches. A punch that belongs to
 * another account (or to no one we can tell) is left in the queue exactly as
 * it is. Own punches that can still succeed later stay queued; the ones the
 * server refused move to the "needs attention" list.
 */
export function flushQueue(apiBase: string): Promise<FlushResult> {
  // One flush at a time: a second caller (page load + "back online" event)
  // gets the same run instead of sending every punch twice.
  if (inFlight) return inFlight;
  inFlight = runFlush(apiBase).finally(() => { inFlight = null; });
  return inFlight;
}

async function runFlush(apiBase: string): Promise<FlushResult> {
  const q = readQueue();
  if (q.length === 0) return { synced: 0, failed: 0, rejected: 0 };
  const me = currentUserId();
  if (!me || !localStorage.getItem('netpacific_token')) {
    return { synced: 0, failed: q.length, rejected: 0 }; // signed out: send nothing
  }
  const done = new Set<QueuedPunch>(); // leave the queue: accepted, or safely filed as refused
  let synced = 0;
  let failed = 0;
  let rejected = 0;
  for (const item of q) {
    if (punchOwner(item) !== me) continue; // someone else's, or unattributable: untouched
    let outcome: Outcome;
    try {
      outcome = await saveOne(apiBase, item);
    } catch {
      outcome = RETRY; // still offline
    }
    if (outcome.kind === 'synced') {
      synced++;
      done.add(item);
    } else if (outcome.kind === 'rejected') {
      const record: RejectedPunch = {
        ...item,
        queuedBy: me,
        id: newRejectedId(),
        rejectedAt: new Date().toISOString(),
        status: outcome.status,
        reason: outcome.reason,
      };
      // Only take it out of the queue once it is safely on the other list.
      if (writeList(REJECTED_KEY, [...readList<RejectedPunch>(REJECTED_KEY), record])) {
        rejected++;
        done.add(item);
      } else {
        failed++;
      }
    } else {
      failed++;
    }
  }
  if (done.size > 0) {
    // Re-read before writing so a punch queued while this ran is not lost.
    const doneKeys = new Set(Array.from(done).map(signature));
    const latest = readQueue().filter((x) => !(x && doneKeys.has(signature(x))));
    writeList(KEY, latest);
  }
  return { synced, failed, rejected };
}

function signature(item: QueuedPunch): string {
  return JSON.stringify([item.key ?? null, item.queuedBy ?? null, item.queuedAt ?? null, item.entryDate ?? null]);
}
