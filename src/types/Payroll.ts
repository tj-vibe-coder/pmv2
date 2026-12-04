import type { ContribRates } from '../utils/governmentContrib';
import type { FundingSource } from '../data/financeCategories';

export type EmployeeType = 'FIELD' | 'OFFICE';
export type PayFrequency = 'WEEKLY' | 'SEMI_MONTHLY' | 'MONTHLY';
/** How the employee's pay is quoted. Drives basic-pay computation and premium eligibility, independent of FIELD/OFFICE classification. */
export type RateType = 'DAILY' | 'MONTHLY';
/**
 * How meal allowance is applied.
 * - DAILY (default): mealAllowance × workingDays — for field/pro-rated hires (electricians, etc.)
 * - MONTHLY: mealAllowance is a monthly amount, split by payFrequency via toPerPeriod
 *   (e.g. ₱1,000/mo semi-monthly → ₱500/cutoff). Keeps OT/SSS on basic only while still
 *   paying a fixed non-taxable meal add-on toward take-home.
 */
export type MealAllowanceBasis = 'DAILY' | 'MONTHLY';

export interface Employee {
  id: string;
  userId?: string;        // linked user account ID (from `users` collection)
  employeeNumber: string;
  name: string; // "LASTNAME, Firstname"
  designation: string;
  employeeType: EmployeeType;
  payFrequency: PayFrequency;
  /** Rate basis. Absent = derived from employeeType (FIELD→DAILY, OFFICE→MONTHLY) for backward compatibility. */
  rateType?: RateType;
  dailyRate?: number;     // used when rateType is DAILY
  monthlyRate?: number;   // used when rateType is MONTHLY
  /** Meal allowance amount. Unit depends on mealAllowanceBasis (₱/day or ₱/month). */
  mealAllowance?: number;
  /** Absent = DAILY for backward compatibility with existing employees. */
  mealAllowanceBasis?: MealAllowanceBasis;
  projectId?: string;
  dateHired: string;      // ISO string
  isActive: boolean;
  sssNumber?: string;
  philhealthNumber?: string;
  pagibigNumber?: string;
  tinNumber?: string;
  /**
   * Per-agency remittance toggles. Undefined/true = compute & deduct as normal;
   * false = skip that agency's computation entirely (payslip shows 0 for it).
   * Lets a project-based hire, or any period where remittance isn't actually being
   * filed yet, be paid basic pay without falsely implying money was withheld/remitted.
   */
  sssEnabled?: boolean;
  philhealthEnabled?: boolean;
  pagibigEnabled?: boolean;
  withholdingTaxEnabled?: boolean;
  /** When false, government + tardiness deductions are skipped (net pay = gross). Absent/true = deductions apply. Employer share is unaffected. */
  applyDeductions?: boolean;
  /** When false, overtime pay is ₱0 (OT hours are still recorded). Absent/true = OT is paid. */
  applyOvertimePay?: boolean;
  createdAt?: string;
}

export type DayType =
  | 'REGULAR'
  | 'REST_DAY'
  | 'SPECIAL_HOLIDAY'
  | 'REGULAR_HOLIDAY'
  | 'DOUBLE_HOLIDAY';

export interface DTREntry {
  id?: string;
  employeeId: string;
  entryDate: string; // YYYY-MM-DD
  timeIn?: string;   // HH:MM (24h)
  timeOut?: string;   // HH:MM (24h)
  dayType: DayType;
  regularHours: number;
  overtimeHours: number;
  nightDiffHours: number;
  isAbsent: boolean;
  tardinessMinutes: number;
  remarks?: string;
  submittedAt?: string;
  projectId?: string;    // project this day's work is charged to (deployment)
  projectName?: string;  // snapshot of the project name for reporting
  clockInLocation?: { lat: number; lng: number; accuracy: number };
  clockOutLocation?: { lat: number; lng: number; accuracy: number };
}

/** A named location (with coordinates) used to attribute clocked hours to a site. */
export interface WorkSite {
  id: string;
  name: string;
  lat: number;
  lng: number;
  radiusMeters: number; // a clock-in within this distance is attributed to the site
  createdAt?: string;
  updatedAt?: string;
}

export interface PayrollRun {
  id: string;
  periodStart: string; // ISO string
  periodEnd: string;
  payDate: string;
  status: 'DRAFT' | 'APPROVED' | 'PAID';
  createdBy: string;
  createdAt: string;
  /**
   * Statutory contribution rates snapshotted at run creation. Payslips for this run are
   * computed with these rates, so refreshing the global CONTRIB_DEFAULTS never retro-changes
   * an existing run. Optional for backward-compat with runs created before snapshotting.
   */
  contribRates?: ContribRates;
  /**
   * How the office-staff share of this run was funded. Mirrors the expense-monitoring
   * fundingSource idiom — when 'investor_outofpocket', approving the run links the
   * overhead-expenses sync rows (salaries + employer gov't contributions) to an
   * Investment Tracker entry the same way a manually-entered expense would.
   */
  fundingSource?: FundingSource;
}

export interface Payslip {
  id?: string;
  payrollRunId: string;
  employeeId: string;
  employeeSnapshot: Employee;

  // Attendance
  workingDays: number;
  regularHours: number;
  overtimeHours: number;
  nightDiffHours: number;

  // Earnings
  basicPay: number;
  mealAllowance: number;
  otPayRegular: number;
  otPayRestDay: number;
  otPayRegularHoliday: number;
  regularHolidayPay: number;
  specialHolidayPay: number;
  nightDifferential: number;
  deMinimisBenefits: number;
  otherBenefitsNonTax: number;
  thirteenthMonthAccrual: number;
  adjustment: number;
  commission: number;

  // Deductions
  empSSS: number;
  empPhilhealth: number;
  empPagibig: number;
  withholdingTax: number;
  tardinessDeduction: number;
  otherDeduction: number;

  // Employer share
  erSSS: number;
  erPhilhealth: number;
  erPagibig: number;

  // Totals
  grossPay: number;
  totalDeductions: number;
  netPay: number;

  remarks?: string;
  computedAt?: string;
  /**
   * Raw DTR input this payslip was computed from. Not used in payslip math — kept so a
   * superadmin editing an existing run can reload the DTR Entry step with the original
   * per-employee inputs instead of just the derived pay figures (which alone can't be
   * reversed back into hours/days worked).
   */
  dtrInput?: DTRInput;
}

// For DTR wizard: aggregated per-employee input
export interface DTRInput {
  employeeId: string;
  employee: Employee;
  workingDays: number;
  regularHours: number;
  overtimeHours: number;
  nightDiffHours: number;
  tardinessMinutes: number;
  dayType: DayType;
  regularHolidayDays: number;
  specialHolidayDays: number;
  restDayOTHours: number;
  regularHolidayOTHours: number;
  regularHolidayRestDayDays?: number;
  specialHolidayRestDayDays?: number;
  regularHolidayRestDayOTHours?: number;
  specialHolidayRestDayOTHours?: number;
}

/** What was actually paid as 13th-month pay to one employee for one year (`thirteenth_month_payouts`). */
export interface ThirteenthMonthPayout {
  id?: string;            // `${year}_${employeeId}`
  year: number;
  employeeId: string;
  employeeName: string;
  employeeNumber?: string;
  designation?: string;
  employeeType?: string;
  amount: number;          // amount handed over
  computedAmount?: number | null; // what the 13th Month tab showed when it was recorded
  basicEarned?: number | null;    // basic salary for the year behind computedAmount (includes estimatedBasic)
  estimatedBasic?: number | null; // part of basicEarned that was still an estimate (rest of the year) when recorded
  payDate: string;         // YYYY-MM-DD
  note?: string;
  recordedBy?: string;
  recordedAt?: string;
  firstRecordedAt?: string;
}
