/**
 * 13th-month pay (P.D. 851) — per-employee summary for one calendar year.
 *
 * Rule: 13th-month pay = total basic salary actually earned in the calendar year ÷ 12.
 * "Basic salary" leaves out overtime, holiday and rest-day premiums, night differential
 * and allowances, and is reduced by unpaid time (tardiness). So for each payslip we take
 * basicPay − tardinessDeduction.
 *
 * Only APPROVED / PAID runs count; a run belongs to the year its period ends in.
 * For the current year we also estimate the full-year amount by extending each active
 * employee's pay to Dec 31 (see projectRemaining).
 */
import type { Employee, Payslip, PayrollRun } from '../types/Payroll';
import { resolveRateType } from './payrollEngine';
import { NON_TAXABLE } from './taxTable';

export interface ThirteenthMonthRow {
  employeeId: string;
  name: string;
  employeeNumber: string;
  designation: string;
  employeeType: Employee['employeeType'] | '';
  isActive: boolean;
  /** Number of counted payslips for this employee in the year. */
  payslipCount: number;
  /** Σ (basicPay − tardinessDeduction) over counted payslips. */
  basicEarned: number;
  /** basicEarned ÷ 12. */
  earnedToDate: number;
  /** Latest period end counted for this employee (YYYY-MM-DD), or '' if none. */
  lastPeriodEnd: string;
  /** Estimated basic salary still to be earned up to Dec 31 (0 when not projected). */
  remainingBasic: number;
  /** (basicEarned + remainingBasic) ÷ 12. Equals earnedToDate when not projected. */
  projected: number;
  /** Part of the projected amount above the ₱90,000 tax-exempt ceiling. */
  taxableExcess: number;
}

export interface ThirteenthMonthSummary {
  year: number;
  rows: ThirteenthMonthRow[];
  /** Latest period end among all counted runs (YYYY-MM-DD), or '' if none. */
  coveredThrough: string;
  countedRuns: number;
  /** DRAFT runs in the year that were left out. */
  draftRuns: number;
  /** True when amounts for the rest of the year were estimated. */
  projected: boolean;
  totalEarnedToDate: number;
  totalProjected: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

const yearOf = (isoDate: string) => Number(String(isoDate || '').slice(0, 4));

function parseYmd(isoDate: string): { y: number; m: number; d: number } {
  const [y, m, d] = String(isoDate).slice(0, 10).split('-').map(Number);
  return { y, m, d };
}

const daysInMonth = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/** Months (fractional) left in the year after the given date. "2026-11-30" → 1, "2026-12-15" → 16/31. */
export function monthsRemainingAfter(isoDate: string): number {
  const { y, m, d } = parseYmd(isoDate);
  if (!y || !m || !d) return 0;
  const dim = daysInMonth(y, m);
  return Math.max(0, (12 - m) + (dim - d) / dim);
}

/** Months (fractional) from the start of `startIso`'s day through the end of `endIso`'s day. */
export function monthsBetween(startIso: string, endIso: string): number {
  const s = parseYmd(startIso);
  const e = parseYmd(endIso);
  if (!s.y || !e.y) return 0;
  const startFrac = (s.m - 1) + (s.d - 1) / daysInMonth(s.y, s.m);
  const endFrac = (e.m - 1) + e.d / daysInMonth(e.y, e.m);
  return Math.max(0, (e.y - s.y) * 12 + endFrac - startFrac);
}

const PERIODS_PER_MONTH: Record<Employee['payFrequency'], number> = {
  MONTHLY: 1,
  SEMI_MONTHLY: 2,
  WEEKLY: 4.33, // matches toPerPeriod() in governmentContrib.ts
};

interface SlipWithRun { slip: Payslip; run: PayrollRun }

/**
 * Estimate of basic salary still to be earned between `asOf` and Dec 31.
 * - Monthly-rated staff: the latest payslip's basic pay, scaled to a month.
 * - Daily-rated staff: their average monthly basic so far (days worked vary).
 */
export function projectRemaining(slips: SlipWithRun[], basicEarned: number, asOf: string): number {
  if (slips.length === 0 || !asOf) return 0;
  const remainingMonths = monthsRemainingAfter(asOf);
  if (remainingMonths <= 0) return 0;

  const latest = slips.reduce((a, b) => (b.run.periodEnd > a.run.periodEnd ? b : a));
  const snap = latest.slip.employeeSnapshot;
  if (snap && resolveRateType(snap) === 'MONTHLY') {
    const perMonth = latest.slip.basicPay * (PERIODS_PER_MONTH[snap.payFrequency] ?? 2);
    return perMonth * remainingMonths;
  }

  const firstStart = slips.reduce((min, s) => (s.run.periodStart < min ? s.run.periodStart : min), slips[0].run.periodStart);
  const yearStart = `${yearOf(asOf)}-01-01`;
  const span = monthsBetween(firstStart < yearStart ? yearStart : firstStart, asOf);
  if (span <= 0) return 0;
  return (basicEarned / span) * remainingMonths;
}

/**
 * Build the per-employee 13th-month summary for `year`.
 * @param payslipsByRun payslips keyed by run id (only runs you fetched need to be present)
 * @param employees current employee list, used for Active/Inactive status
 * @param today YYYY-MM-DD; projections are only made for the year `today` falls in
 */
export function computeThirteenthMonth(
  year: number,
  runs: PayrollRun[],
  payslipsByRun: Record<string, Payslip[]>,
  employees: Employee[],
  today: string,
): ThirteenthMonthSummary {
  const inYear = runs.filter((r) => yearOf(r.periodEnd) === year);
  const counted = inYear.filter((r) => r.status === 'APPROVED' || r.status === 'PAID');
  const draftRuns = inYear.length - counted.length;
  const coveredThrough = counted.reduce((max, r) => (r.periodEnd > max ? r.periodEnd : max), '');
  const shouldProject = yearOf(today) === year && !!coveredThrough;

  const activeById = new Map(employees.map((e) => [e.id, e.isActive !== false]));
  const byEmployee = new Map<string, SlipWithRun[]>();
  counted.forEach((run) => {
    (payslipsByRun[run.id] || []).forEach((slip) => {
      if (!slip.employeeId) return;
      const list = byEmployee.get(slip.employeeId) || [];
      list.push({ slip, run });
      byEmployee.set(slip.employeeId, list);
    });
  });

  const rows: ThirteenthMonthRow[] = [];
  byEmployee.forEach((slips, employeeId) => {
    const latest = slips.reduce((a, b) => (b.run.periodEnd > a.run.periodEnd ? b : a));
    const snap = latest.slip.employeeSnapshot;
    const basicEarned = slips.reduce(
      (sum, { slip }) => sum + Math.max(0, (slip.basicPay || 0) - (slip.tardinessDeduction || 0)),
      0,
    );
    // Unknown employee (deleted from the list) is treated as no longer active: no projection.
    const isActive = activeById.get(employeeId) ?? false;
    const remainingBasic = shouldProject && isActive ? projectRemaining(slips, basicEarned, coveredThrough) : 0;
    const projected = round2((basicEarned + remainingBasic) / 12);
    rows.push({
      employeeId,
      name: snap?.name || employeeId,
      employeeNumber: snap?.employeeNumber || '',
      designation: snap?.designation || '',
      employeeType: snap?.employeeType || '',
      isActive,
      payslipCount: slips.length,
      basicEarned: round2(basicEarned),
      earnedToDate: round2(basicEarned / 12),
      lastPeriodEnd: latest.run.periodEnd,
      remainingBasic: round2(remainingBasic),
      projected,
      taxableExcess: round2(Math.max(0, projected - NON_TAXABLE.thirteenthMonthAnnual)),
    });
  });

  rows.sort((a, b) => a.name.localeCompare(b.name));
  return {
    year,
    rows,
    coveredThrough,
    countedRuns: counted.length,
    draftRuns,
    projected: shouldProject && rows.some((r) => r.remainingBasic > 0),
    totalEarnedToDate: round2(rows.reduce((s, r) => s + r.earnedToDate, 0)),
    totalProjected: round2(rows.reduce((s, r) => s + r.projected, 0)),
  };
}
