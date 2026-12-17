import {
  discardRejected,
  enqueuePunch,
  flushQueue,
  punchOwner,
  queueCount,
  readQueue,
  readRejected,
  rejectedForCurrentUser,
} from './offlineQueue';

const API = 'http://api.test';
const QUEUE_KEY = 'dtr_offline_queue';
const REJECTED_KEY = 'dtr_offline_rejected';

function signIn(id: string | number) {
  localStorage.setItem('netpacific_user', JSON.stringify({ id }));
  localStorage.setItem('netpacific_token', `tok-${id}`);
}

function punch(key: string, employeeId = 'e1') {
  return {
    key,
    employeeId,
    entryDate: key,
    existingId: null,
    body: { employeeId, entryDate: key, timeIn: '08:00', timeOut: '17:00' },
    queuedAt: '2026-12-01T00:00:00Z',
  };
}

function res(status: number, body: unknown = {}) {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

describe('offlineQueue', () => {
  let fetchMock: jest.Mock;
  beforeEach(() => {
    localStorage.clear();
    fetchMock = jest.fn();
    (global as any).fetch = fetchMock;
  });

  it('tags punches with the signed-in account and refuses when signed out', () => {
    expect(enqueuePunch(punch('d1'))).toBe(false);
    expect(readQueue()).toHaveLength(0);
    signIn(7);
    expect(enqueuePunch(punch('d1'))).toBe(true);
    expect(readQueue()[0].queuedBy).toBe('7');
    expect(queueCount()).toBe(1);
  });

  it('leaves another account\'s punch in the queue, unsent, and sends it once its owner is back', async () => {
    signIn('alice');
    enqueuePunch(punch('d1'));
    const stored = localStorage.getItem(QUEUE_KEY);

    signIn('admin');
    expect(queueCount()).toBe(0);
    const r = await flushQueue(API);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(r).toEqual({ synced: 0, failed: 0, rejected: 0 });
    expect(localStorage.getItem(QUEUE_KEY)).toBe(stored); // untouched
    expect(readRejected()).toHaveLength(0);

    signIn('alice');
    expect(queueCount()).toBe(1);
    fetchMock.mockResolvedValue(res(201));
    const again = await flushQueue(API);
    expect(again).toEqual({ synced: 1, failed: 0, rejected: 0 });
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer tok-alice');
    expect(readQueue()).toHaveLength(0);
  });

  it('keeps another account\'s punches when sending its own', async () => {
    signIn('alice');
    enqueuePunch(punch('d1'));
    signIn('bob');
    enqueuePunch(punch('d2', 'bob'));
    fetchMock.mockResolvedValue(res(201));
    const r = await flushQueue(API);
    expect(r).toEqual({ synced: 1, failed: 0, rejected: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(readQueue().map((q) => [q.key, q.queuedBy])).toEqual([['d1', 'alice']]);
  });

  it('attributes an untagged punch from its own employeeId and sends it only for that user', async () => {
    localStorage.setItem(QUEUE_KEY, JSON.stringify([punch('d1', 'alice')]));
    expect(punchOwner(readQueue()[0])).toBe('alice');

    signIn('bob');
    expect(queueCount()).toBe(0);
    await flushQueue(API);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(readQueue()).toHaveLength(1);

    signIn('alice');
    expect(queueCount()).toBe(1);
    fetchMock.mockResolvedValue(res(201));
    const r = await flushQueue(API);
    expect(r).toEqual({ synced: 1, failed: 0, rejected: 0 });
    expect(readQueue()).toHaveLength(0);
  });

  it('falls back to the payload employeeId, and leaves a punch that names no one in place', async () => {
    const fromBody = { key: 'd1', entryDate: 'd1', existingId: null, body: { employeeId: 42 }, queuedAt: 'q1' };
    const nameless = { key: 'd2', entryDate: 'd2', existingId: null, body: { timeIn: '08:00' }, queuedAt: 'q2' };
    localStorage.setItem(QUEUE_KEY, JSON.stringify([fromBody, nameless]));
    expect(punchOwner(fromBody)).toBe('42');
    expect(punchOwner(nameless)).toBeNull();
    expect(punchOwner(null)).toBeNull();

    signIn(42);
    fetchMock.mockResolvedValue(res(201));
    const r = await flushQueue(API);
    expect(r).toEqual({ synced: 1, failed: 0, rejected: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(readQueue()).toEqual([nameless]);
    expect(readRejected()).toHaveLength(0);
  });

  it('sends own punches with own token', async () => {
    signIn('alice');
    enqueuePunch(punch('d1'));
    fetchMock.mockResolvedValue(res(201));
    const r = await flushQueue(API);
    expect(r).toEqual({ synced: 1, failed: 0, rejected: 0 });
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer tok-alice');
  });

  it('moves a punch the server refuses with a 4xx to the needs-attention list; keeps 408/429/401/5xx/network for retry', async () => {
    signIn('alice');
    ['d400', 'd403', 'd408', 'd429', 'd401', 'd500', 'dnet'].forEach((k) => enqueuePunch(punch(k)));
    fetchMock
      .mockResolvedValueOnce(res(400, { error: 'Time out is before time in' }))
      .mockResolvedValueOnce(res(403))
      .mockResolvedValueOnce(res(408))
      .mockResolvedValueOnce(res(429))
      .mockResolvedValueOnce(res(401))
      .mockResolvedValueOnce(res(500))
      .mockRejectedValueOnce(new TypeError('offline'));
    const r = await flushQueue(API);
    expect(r).toEqual({ synced: 0, failed: 5, rejected: 2 });
    expect(readQueue().map((q) => q.key)).toEqual(['d408', 'd429', 'd401', 'd500', 'dnet']);

    const rejected = rejectedForCurrentUser();
    expect(rejected.map((x) => [x.entryDate, x.status, x.reason])).toEqual([
      ['d400', 400, 'Time out is before time in'],
      ['d403', 403, 'The server refused this punch (HTTP 403).'],
    ]);
    // Keeps what was punched, and who it belongs to.
    expect(rejected[0].body).toEqual({ employeeId: 'e1', entryDate: 'd400', timeIn: '08:00', timeOut: '17:00' });
    expect(rejected[0].queuedBy).toBe('alice');
    expect(rejected[0].id).not.toBe(rejected[1].id);
    expect(typeof rejected[0].rejectedAt).toBe('string');
  });

  it('shows refused punches only to their owner, who alone can discard them', async () => {
    signIn('alice');
    enqueuePunch(punch('d1'));
    fetchMock.mockResolvedValueOnce(res(422, { message: 'Period already paid' }));
    await flushQueue(API);
    const [mine] = rejectedForCurrentUser();
    expect(mine.reason).toBe('Period already paid');

    signIn('bob');
    expect(rejectedForCurrentUser()).toHaveLength(0);
    expect(discardRejected(mine.id)).toBe(false);
    expect(readRejected()).toHaveLength(1);

    signIn('alice');
    expect(discardRejected('no-such-id')).toBe(false);
    expect(discardRejected(mine.id)).toBe(true);
    expect(readRejected()).toHaveLength(0);
    expect(localStorage.getItem(REJECTED_KEY)).toBe('[]');
  });

  it('on a 409 updates the entry that already exists', async () => {
    signIn('alice');
    enqueuePunch(punch('2026-12-01'));
    fetchMock
      .mockResolvedValueOnce(res(409, { error: 'Entry exists' }))
      .mockResolvedValueOnce(res(200, [{ id: 'dtr_9', entryDate: '2026-12-01' }]))
      .mockResolvedValueOnce(res(200));
    const r = await flushQueue(API);
    expect(r).toEqual({ synced: 1, failed: 0, rejected: 0 });
    expect(fetchMock.mock.calls[2][0]).toBe(`${API}/api/dtr/dtr_9`);
    expect(fetchMock.mock.calls[2][1].method).toBe('PUT');
  });

  it('on a 409 it cannot resolve, keeps the punch: retry if the lookup failed, needs-attention if nothing was found', async () => {
    signIn('alice');
    enqueuePunch(punch('2026-12-01'));
    fetchMock
      .mockResolvedValueOnce(res(409, { error: 'Entry exists' }))
      .mockRejectedValueOnce(new TypeError('offline'));
    expect(await flushQueue(API)).toEqual({ synced: 0, failed: 1, rejected: 0 });
    expect(readQueue()).toHaveLength(1);

    fetchMock
      .mockResolvedValueOnce(res(409, { error: 'Entry exists' }))
      .mockResolvedValueOnce(res(500));
    expect(await flushQueue(API)).toEqual({ synced: 0, failed: 1, rejected: 0 });
    expect(readQueue()).toHaveLength(1);

    fetchMock
      .mockResolvedValueOnce(res(409, { error: 'Entry exists' }))
      .mockResolvedValueOnce(res(200, []));
    expect(await flushQueue(API)).toEqual({ synced: 0, failed: 0, rejected: 1 });
    expect(readQueue()).toHaveLength(0);
    expect(rejectedForCurrentUser()[0]).toMatchObject({ status: 409, reason: 'Entry exists', entryDate: '2026-12-01' });
  });

  it('does not lose a punch queued while a flush is running', async () => {
    signIn('alice');
    enqueuePunch(punch('d1'));
    fetchMock.mockImplementationOnce(async () => {
      enqueuePunch(punch('d2'));
      return res(201);
    });
    const r = await flushQueue(API);
    expect(r).toEqual({ synced: 1, failed: 0, rejected: 0 });
    expect(readQueue().map((q) => q.key)).toEqual(['d2']);
  });

  it('runs one flush at a time so a punch is never sent twice', async () => {
    signIn('alice');
    enqueuePunch(punch('d1'));
    fetchMock.mockResolvedValue(res(201));
    const [a, b] = await Promise.all([flushQueue(API), flushQueue(API)]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(a).toEqual(b);
  });

  it('sends nothing while signed out and keeps the queue', async () => {
    signIn('alice');
    enqueuePunch(punch('d1'));
    localStorage.removeItem('netpacific_token');
    localStorage.removeItem('netpacific_user');
    const r = await flushQueue(API);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(r.failed).toBe(1);
    expect(readQueue()).toHaveLength(1);
  });
});
