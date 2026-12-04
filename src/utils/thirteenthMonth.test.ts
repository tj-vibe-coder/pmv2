import { computeThirteenthMonth, monthsBetween, monthsRemainingAfter } from './thirteenthMonth';
import type { Employee, Payslip, PayrollRun } from '../types/Payroll';

const office: Employee = {
  id: 'e1', employeeNumber: '001', name: 'CRUZ, Ana', designation: 'Admin',
  employeeType: 'OFFICE', payFrequency: 'SEMI_MONTHLY', rateType: 'MONTHLY',
  monthlyRate: 30000, dateHired: '2026-01-01', isActive: true,
};
const field: Employee = {
  id: 'e2', employeeNumber: '002', name: 'SANTOS, Ben', designation: 'Electrician',
  employeeType: 'FIELD', payFrequency: 'SEMI_MONTHLY', rateType: 'DAILY',
  dailyRate: 1000, dateHired: '2026-01-01', isActive: true,
};

const run = (id: string, periodStart: string, periodEnd: string, status: PayrollRun['status'] = 'PAID'): PayrollRun =>
  ({ id, periodStart, periodEnd, payDate: periodEnd, status, createdBy: 'x', createdAt: periodEnd });

const slip = (emp: Employee, runId: string, basicPay: number, tardinessDeduction = 0, extra: Partial<Payslip> = {}): Payslip =>
  ({ payrollRunId: runId, employeeId: emp.id, employeeSnapshot: emp, basicPay, tardinessDeduction, ...extra } as Payslip);

describe('month helpers', () => {
  test('months remaining after a date', () => {
    expect(monthsRemainingAfter('2026-11-30')).toBeCloseTo(1, 5);
    expect(monthsRemainingAfter('2026-12-31')).toBe(0);
    expect(monthsRemainingAfter('2026-12-15')).toBeCloseTo(16 / 31, 5);
  });
  test('months between two dates, inclusive', () => {
    expect(monthsBetween('2026-01-01', '2026-11-30')).toBeCloseTo(11, 5);
    expect(monthsBetween('2026-07-01', '2026-07-15')).toBeCloseTo(15 / 31, 5);
  });
});

describe('computeThirteenthMonth', () => {
  // 22 semi-monthly runs, Jan 1 – Nov 30.
  const runs: PayrollRun[] = [];
  const payslipsByRun: Record<string, Payslip[]> = {};
  for (let m = 1; m <= 11; m++) {
    const mm = String(m).padStart(2, '0');
    const last = new Date(Date.UTC(2026, m, 0)).getUTCDate();
    const a = `r${m}a`;
    const b = `r${m}b`;
    runs.push(run(a, `2026-${mm}-01`, `2026-${mm}-15`), run(b, `2026-${mm}-16`, `2026-${mm}-${last}`));
    payslipsByRun[a] = [slip(office, a, 15000), slip(field, a, 11000, 100)];
    payslipsByRun[b] = [slip(office, b, 15000), slip(field, b, 11000, 100)];
  }

  test('earned to date uses basic pay minus tardiness, ignoring OT and allowances', () => {
    const withExtras = { ...payslipsByRun, r1a: [slip(office, 'r1a', 15000, 0, { otPayRegular: 5000, mealAllowance: 2000 } as Partial<Payslip>), payslipsByRun.r1a[1]] };
    const s = computeThirteenthMonth(2026, runs, withExtras, [office, field], '2025-06-01');
    const ana = s.rows.find((r) => r.employeeId === 'e1')!;
    const ben = s.rows.find((r) => r.employeeId === 'e2')!;
    expect(ana.basicEarned).toBe(330000);
    expect(ana.earnedToDate).toBe(27500);
    expect(ben.basicEarned).toBe(22 * 10900);
    // Not the current year → no projection.
    expect(s.projected).toBe(false);
    expect(ana.projected).toBe(ana.earnedToDate);
  });

  test('projects to Dec 31 in the current year', () => {
    const s = computeThirteenthMonth(2026, runs, payslipsByRun, [office, field], '2026-12-04');
    expect(s.coveredThrough).toBe('2026-11-30');
    expect(s.projected).toBe(true);
    const ana = s.rows.find((r) => r.employeeId === 'e1')!;
    // Monthly-rated: one more month at ₱30,000 → full year ₱360,000 ÷ 12.
    expect(ana.remainingBasic).toBeCloseTo(30000, 2);
    expect(ana.projected).toBe(30000);
    const ben = s.rows.find((r) => r.employeeId === 'e2')!;
    // Daily-rated: average month so far (₱21,800) for the one month left.
    expect(ben.remainingBasic).toBeCloseTo(21800, 2);
    expect(ben.projected).toBeCloseTo((22 * 10900 + 21800) / 12, 2);
  });

  test('leaves out draft runs and runs from other years', () => {
    const extra = [run('d1', '2026-12-01', '2026-12-15', 'DRAFT'), run('old', '2025-12-16', '2025-12-31')];
    const s = computeThirteenthMonth(2026, [...runs, ...extra], {
      ...payslipsByRun,
      d1: [slip(office, 'd1', 99999)],
      old: [slip(office, 'old', 99999)],
    }, [office, field], '2026-12-04');
    expect(s.draftRuns).toBe(1);
    expect(s.countedRuns).toBe(22);
    expect(s.rows.find((r) => r.employeeId === 'e1')!.basicEarned).toBe(330000);
  });

  test('no projection for inactive employees', () => {
    const s = computeThirteenthMonth(2026, runs, payslipsByRun, [office, { ...field, isActive: false }], '2026-12-04');
    const ben = s.rows.find((r) => r.employeeId === 'e2')!;
    expect(ben.isActive).toBe(false);
    expect(ben.remainingBasic).toBe(0);
    expect(ben.projected).toBe(ben.earnedToDate);
  });

  test('flags the part above the ₱90,000 tax-exempt ceiling', () => {
    const rich = { ...office, id: 'e3', name: 'REYES, Carl' };
    const s = computeThirteenthMonth(2026, [run('x', '2026-01-01', '2026-12-31')], { x: [slip(rich, 'x', 1200000)] }, [rich], '2026-12-31');
    expect(s.rows[0].projected).toBe(100000);
    expect(s.rows[0].taxableExcess).toBe(10000);
  });
});
