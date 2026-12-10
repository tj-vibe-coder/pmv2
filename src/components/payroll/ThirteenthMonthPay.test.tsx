import React from 'react';
import { render, screen, waitFor, within, fireEvent } from '@testing-library/react';
import ThirteenthMonthPay from './ThirteenthMonthPay';
import * as api from '../../utils/firebasePayroll';
import { downloadThirteenthMonthPayslips } from '../../utils/thirteenthMonthPayslipPdf';
import type { Employee, Payslip, PayrollRun } from '../../types/Payroll';

jest.mock('../../contexts/AuthContext', () => ({ useAuth: () => ({ user: { role: 'admin', username: 'admin' } }) }));
jest.mock('../../utils/firebasePayroll', () => ({
  getPayrollRuns: jest.fn(),
  getEmployees: jest.fn(),
  getPayslipsForRun: jest.fn(),
  getThirteenthMonthPayouts: jest.fn(),
  saveThirteenthMonthPayouts: jest.fn(),
  deleteThirteenthMonthPayout: jest.fn(),
}));
jest.mock('../../utils/thirteenthMonthPayslipPdf', () => ({ downloadThirteenthMonthPayslips: jest.fn(() => Promise.resolve()) }));

const mocked = api as jest.Mocked<typeof api>;

const ana: Employee = {
  id: 'e1', employeeNumber: '001', name: 'CRUZ, Ana', designation: 'Admin', employeeType: 'OFFICE',
  payFrequency: 'SEMI_MONTHLY', rateType: 'MONTHLY', dateHired: '2020-01-01', isActive: true,
};
const ben: Employee = { ...ana, id: 'e2', employeeNumber: '002', name: 'SANTOS, Ben', designation: 'Electrician', employeeType: 'FIELD', rateType: 'DAILY' };

// A past year, so the figures are final (no estimate) and the test doesn't depend on today's date.
const runs: PayrollRun[] = [
  { id: 'r1', periodStart: '2024-01-01', periodEnd: '2024-06-30', payDate: '2024-07-05', status: 'PAID', createdBy: 'x', createdAt: '2024-07-01' },
  { id: 'r2', periodStart: '2024-07-01', periodEnd: '2024-12-31', payDate: '2025-01-05', status: 'APPROVED', createdBy: 'x', createdAt: '2025-01-01' },
];
const slip = (emp: Employee, runId: string, basicPay: number) =>
  ({ payrollRunId: runId, employeeId: emp.id, employeeSnapshot: emp, basicPay, tardinessDeduction: 0 } as Payslip);

beforeEach(() => {
  jest.clearAllMocks();
  mocked.getPayrollRuns.mockResolvedValue(runs);
  mocked.getEmployees.mockResolvedValue([ana, ben]);
  mocked.getPayslipsForRun.mockImplementation(async (id: string) =>
    id === 'r1' ? [slip(ana, 'r1', 120000), slip(ben, 'r1', 60000)] : [slip(ana, 'r2', 120000), slip(ben, 'r2', 72000)]);
  mocked.getThirteenthMonthPayouts.mockResolvedValue([
    { year: 2024, employeeId: 'e2', employeeName: 'SANTOS, Ben', amount: 10000, payDate: '2024-12-20' },
  ]);
  mocked.saveThirteenthMonthPayouts.mockImplementation(async (year, list) =>
    list.map((p) => ({ ...p, year, id: `${year}_${p.employeeId}` })));
});

test('shows each employee, what was paid and what is still due, then records a payout', async () => {
  render(<ThirteenthMonthPay />);

  const anaRow = (await screen.findByText('CRUZ, Ana')).closest('tr')!;
  // Ana: ₱240,000 basic → ₱20,000; not paid yet.
  expect(within(anaRow).getAllByText('₱20,000.00').length).toBeGreaterThan(0);
  expect(within(anaRow).getByText('Not yet')).toBeInTheDocument();
  // Ben: ₱132,000 basic → ₱11,000; ₱10,000 recorded → ₱1,000 still due.
  const benRow = screen.getByText('SANTOS, Ben').closest('tr')!;
  expect(within(benRow).getByText('₱1,000.00 still due')).toBeInTheDocument();
  expect(mocked.getThirteenthMonthPayouts).toHaveBeenCalledWith(2024);

  fireEvent.click(screen.getByRole('button', { name: /record payout/i }));
  const dialog = await screen.findByRole('dialog');
  // Only unpaid Ana is ticked by default; change her amount, set a note.
  expect(within(dialog).getByRole('checkbox', { name: 'Include CRUZ, Ana' })).toBeChecked();
  expect(within(dialog).getByRole('checkbox', { name: 'Include SANTOS, Ben' })).not.toBeChecked();
  fireEvent.change(within(dialog).getByLabelText('Amount paid to CRUZ, Ana'), { target: { value: '20,500' } });
  fireEvent.change(within(dialog).getByLabelText('Pay date'), { target: { value: '2024-12-18' } });
  fireEvent.change(within(dialog).getByLabelText(/note/i), { target: { value: 'Cash' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save 1 Payout' }));

  await within(dialog).findByText(/Saved 1 payout/);
  expect(mocked.saveThirteenthMonthPayouts).toHaveBeenCalledWith(2024, [expect.objectContaining({
    employeeId: 'e1', employeeName: 'CRUZ, Ana', employeeNumber: '001', amount: 20500,
    computedAmount: 20000, basicEarned: 240000, estimatedBasic: 0, payDate: '2024-12-18', note: 'Cash',
  })]);

  fireEvent.click(within(dialog).getByRole('button', { name: /download payslip/i }));
  await waitFor(() => expect(downloadThirteenthMonthPayslips).toHaveBeenCalledWith(
    [expect.objectContaining({ employeeId: 'e1', amount: 20500 })], '13th_Month_Payslip_2024_CRUZ_Ana.pdf'));

  fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  // Paid ₱500 more than the final figure.
  expect(within(screen.getByText('CRUZ, Ana').closest('tr')!).getByText('₱500.00 over')).toBeInTheDocument();
});

test('refuses a blank amount without saving', async () => {
  render(<ThirteenthMonthPay />);
  await screen.findByText('CRUZ, Ana');
  fireEvent.click(screen.getByRole('button', { name: /record payout/i }));
  const dialog = await screen.findByRole('dialog');
  fireEvent.change(within(dialog).getByLabelText('Amount paid to CRUZ, Ana'), { target: { value: '' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save 1 Payout' }));
  expect(await within(dialog).findByText('Enter a valid amount for CRUZ, Ana.')).toBeInTheDocument();
  expect(mocked.saveThirteenthMonthPayouts).not.toHaveBeenCalled();
});
