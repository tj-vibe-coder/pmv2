import { enqueuePunch, flushQueue, queueCount, readQueue } from './offlineQueue';

const API = 'http://api.test';

function signIn(id: string | number) {
  localStorage.setItem('netpacific_user', JSON.stringify({ id }));
  localStorage.setItem('netpacific_token', `tok-${id}`);
}

function punch(key: string) {
  return { key, employeeId: 'e1', entryDate: key, existingId: null, body: { a: 1 }, queuedAt: '2026-12-01T00:00:00Z' };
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

  it('never sends another account\'s punch and drops it', async () => {
    signIn('alice');
    enqueuePunch(punch('d1'));
    signIn('admin');
    expect(queueCount()).toBe(0);
    const r = await flushQueue(API);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(r).toEqual({ synced: 0, failed: 0, dropped: 1 });
    expect(readQueue()).toHaveLength(0);
  });

  it('drops legacy untagged punches without sending them', async () => {
    localStorage.setItem('dtr_offline_queue', JSON.stringify([punch('d1')]));
    signIn('alice');
    const r = await flushQueue(API);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(r.dropped).toBe(1);
    expect(readQueue()).toHaveLength(0);
  });

  it('sends own punches with own token', async () => {
    signIn('alice');
    enqueuePunch(punch('d1'));
    fetchMock.mockResolvedValue(res(201));
    const r = await flushQueue(API);
    expect(r).toEqual({ synced: 1, failed: 0, dropped: 0 });
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer tok-alice');
  });

  it('drops a punch the server rejects with a 4xx, keeps 408/429/401/5xx/network for retry', async () => {
    signIn('alice');
    ['d400', 'd403', 'd408', 'd429', 'd401', 'd500', 'dnet'].forEach((k) => enqueuePunch(punch(k)));
    fetchMock
      .mockResolvedValueOnce(res(400))
      .mockResolvedValueOnce(res(403))
      .mockResolvedValueOnce(res(408))
      .mockResolvedValueOnce(res(429))
      .mockResolvedValueOnce(res(401))
      .mockResolvedValueOnce(res(500))
      .mockRejectedValueOnce(new TypeError('offline'));
    const r = await flushQueue(API);
    expect(r).toEqual({ synced: 0, failed: 5, dropped: 2 });
    expect(readQueue().map((q) => q.key)).toEqual(['d408', 'd429', 'd401', 'd500', 'dnet']);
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
