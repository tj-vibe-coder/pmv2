import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import DTRPage from './DTRPage';

jest.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'emp1', username: 'tester', full_name: 'Test Person', role: 'user' }, isAuthenticated: true }),
}));

const REJECTED_KEY = 'dtr_offline_rejected';
const QUEUE_KEY = 'dtr_offline_queue';

function jsonResponse(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

const rejected = (p: Record<string, unknown>) => ({
  id: 'rej_1', key: 'emp1:2026-12-01', employeeId: 'emp1', entryDate: '2026-12-01', existingId: null,
  body: { employeeId: 'emp1', entryDate: '2026-12-01', timeIn: '08:00', timeOut: '17:00', regularHours: 8 },
  queuedAt: '2026-12-01T09:00:00Z', queuedBy: 'emp1', rejectedAt: '2026-12-02T01:00:00Z', status: 403,
  reason: 'This date is in a paid payroll period', ...p,
});

// The whole DTR page renders here; on a busy machine that passes the 5 s default.
jest.setTimeout(30000);

describe('DTR page: offline punches the server refused', () => {
  const realFetch = global.fetch;
  let fetchMock: jest.Mock;

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('netpacific_user', JSON.stringify({ id: 'emp1' }));
    localStorage.setItem('netpacific_token', 'tok');
    fetchMock = jest.fn(async () => jsonResponse(200, []));
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => { global.fetch = realFetch; });

  it('lists the signed-in user\'s refused punches with date, what was punched and the reason; Discard removes one', async () => {
    localStorage.setItem(REJECTED_KEY, JSON.stringify([
      rejected({}),
      rejected({ id: 'rej_2', entryDate: '2026-12-03', body: { isAbsent: true }, reason: 'Entry is locked', status: 409 }),
      rejected({ id: 'rej_other', queuedBy: 'someone-else', employeeId: 'someone-else', reason: 'Not yours to see' }),
    ]));
    render(<DTRPage />);

    const rows = await screen.findAllByTestId('rejected-punch');
    expect(rows).toHaveLength(2);
    expect(screen.getByText(/Needs attention — 2 offline punches not saved/)).toBeInTheDocument();
    expect(rows[0]).toHaveTextContent('Dec 1, 2026');
    expect(rows[0]).toHaveTextContent('In 08:00 · Out 17:00 · 8 hrs');
    expect(rows[0]).toHaveTextContent('Reason: This date is in a paid payroll period');
    expect(rows[1]).toHaveTextContent('Dec 3, 2026');
    expect(rows[1]).toHaveTextContent('Marked absent');
    expect(rows[1]).toHaveTextContent('Reason: Entry is locked');
    expect(screen.queryByText(/Not yours to see/)).not.toBeInTheDocument();

    fireEvent.click(within(rows[0]).getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(screen.getAllByTestId('rejected-punch')).toHaveLength(1));
    const left = JSON.parse(localStorage.getItem(REJECTED_KEY) || '[]') as Array<{ id: string }>;
    // Only the discarded entry is gone; the other user's entry is untouched.
    expect(left.map((x) => x.id)).toEqual(['rej_2', 'rej_other']);
  });

  it('moves a queued punch the server refuses into the list instead of deleting it', async () => {
    localStorage.setItem(QUEUE_KEY, JSON.stringify([{
      key: 'emp1:2026-12-05', employeeId: 'emp1', entryDate: '2026-12-05', existingId: null,
      body: { employeeId: 'emp1', entryDate: '2026-12-05', timeIn: '07:30', timeOut: '' }, queuedAt: '2026-12-05T00:00:00Z', queuedBy: 'emp1',
    }]));
    fetchMock.mockImplementation(async (_url: RequestInfo | URL, init?: RequestInit) => (
      init?.method === 'POST' ? jsonResponse(400, { error: 'Time in is not allowed on a rest day' }) : jsonResponse(200, [])
    ));
    render(<DTRPage />);

    const row = await screen.findByTestId('rejected-punch');
    expect(row).toHaveTextContent('Dec 5, 2026');
    expect(row).toHaveTextContent('In 07:30');
    expect(row).toHaveTextContent('Reason: Time in is not allowed on a rest day');
    expect(JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]')).toHaveLength(0);
    expect(JSON.parse(localStorage.getItem(REJECTED_KEY) || '[]')).toHaveLength(1);
  });

  it('shows nothing when there is nothing refused', async () => {
    render(<DTRPage />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.queryByText(/Needs attention/)).not.toBeInTheDocument();
  });
});
