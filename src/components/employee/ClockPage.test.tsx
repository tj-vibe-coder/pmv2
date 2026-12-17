import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import ClockPage from './ClockPage';

jest.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'emp1', username: 'tester', full_name: 'Test Person', role: 'user' }, isAuthenticated: true }),
}));

const todayStr = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

function jsonResponse(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

const Where: React.FC = () => {
  const loc = useLocation();
  return <span data-testid="where">{loc.pathname}{loc.search}</span>;
};

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Where />
      <Routes>
        <Route path="/employee/clock" element={<ClockPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('ClockPage', () => {
  const realFetch = global.fetch;
  let fetchMock: jest.Mock;
  let entries: Array<Record<string, unknown>>;
  const writes = () => fetchMock.mock.calls.filter(([, init]) => init && init.method && init.method !== 'GET');

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('netpacific_token', 'tok');
    entries = [];
    fetchMock = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (!init?.method || init.method === 'GET') return jsonResponse(200, entries);
      return jsonResponse(200, { id: 'dtr_1' });
    });
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => { global.fetch = realFetch; });

  it('a scanned link asks "Clock in now?" and records nothing until the button is tapped', async () => {
    renderAt('/employee/clock?scan=1');
    expect(await screen.findByText('Clock in now?')).toBeInTheDocument();
    expect(writes()).toHaveLength(0);
    // scan=1 is taken out of the address so a reload or a resumed page cannot replay it
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(/^\/employee\/clock$/));

    fireEvent.click(screen.getByRole('button', { name: 'Clock in' }));
    expect(await screen.findByText('Clocked In')).toBeInTheDocument();
    expect(writes()).toHaveLength(1);
    expect(writes()[0][1].method).toBe('POST');
    expect(JSON.parse(writes()[0][1].body)).toMatchObject({ employeeId: 'emp1', entryDate: todayStr(), timeOut: '' });
  });

  it('names the action: "Clock out now?" when already clocked in, and Cancel records nothing', async () => {
    entries = [{ id: 'dtr_7', entryDate: todayStr(), timeIn: '08:00', timeOut: '' }];
    renderAt('/employee/clock?scan=1');
    expect(await screen.findByText('Clock out now?')).toBeInTheDocument();
    expect(screen.queryByText('Clock in now?')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByText('Clock In / Out')).toBeInTheDocument();
    expect(writes()).toHaveLength(0);
  });

  it('tapping "Clock out" sends the punch', async () => {
    entries = [{ id: 'dtr_7', entryDate: todayStr(), timeIn: '08:00', timeOut: '' }];
    renderAt('/employee/clock?scan=1');
    fireEvent.click(await screen.findByRole('button', { name: 'Clock out' }));
    expect(await screen.findByText('Clocked Out')).toBeInTheDocument();
    expect(writes()).toHaveLength(1);
    expect(writes()[0][0]).toContain('/api/dtr/dtr_7');
    expect(writes()[0][1].method).toBe('PUT');
  });

  it('asks again instead of punching when the day changed since the question was shown', async () => {
    renderAt('/employee/clock?scan=1');
    const clockIn = await screen.findByRole('button', { name: 'Clock in' });
    // Meanwhile a clock-in was recorded elsewhere: tapping "Clock in" must not clock OUT.
    entries = [{ id: 'dtr_7', entryDate: todayStr(), timeIn: '08:00', timeOut: '' }];
    fireEvent.click(clockIn);
    expect(await screen.findByText('Clock out now?')).toBeInTheDocument();
    expect(writes()).toHaveLength(0);
  });

  it('a scan when the day is already complete records nothing', async () => {
    entries = [{ id: 'dtr_7', entryDate: todayStr(), timeIn: '08:00', timeOut: '17:00' }];
    renderAt('/employee/clock?scan=1');
    expect(await screen.findByText('Already Recorded')).toBeInTheDocument();
    expect(writes()).toHaveLength(0);
  });

  it('without scan=1 nothing is fetched or recorded, and the QR is drawn locally', () => {
    renderAt('/employee/clock');
    expect(screen.getByText('Clock In / Out')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
    // An <svg> drawn in the page, not an <img> fetched from an outside QR service.
    const qr = screen.getByTitle('Clock In/Out QR Code');
    expect(qr.tagName.toLowerCase()).not.toBe('img');
    expect(screen.queryByAltText('Clock In/Out QR Code')).toBeNull();
    expect(document.body.innerHTML).not.toContain('qrserver');
    expect(document.body.innerHTML).toContain('<svg');
  });
});
