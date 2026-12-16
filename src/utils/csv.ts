/**
 * CSV cell for exports opened in Excel / Google Sheets. Text that starts with
 * = + - @ (or a tab / carriage return) would be run as a formula, so it gets a
 * leading apostrophe. Real numbers — and plain numeric strings such as
 * "-1250.00" from toFixed() — are written as-is so they stay numeric.
 * Every other non-empty text cell is quoted, with embedded quotes doubled.
 */
const FORMULA_START = /^[=+\-@\t\r]/;
const PLAIN_NUMBER = /^[+-]?\d+(\.\d+)?$/;

export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  let str = value instanceof Date ? value.toISOString() : String(value);
  if (str === '') return '';
  if (PLAIN_NUMBER.test(str)) return str;
  if (FORMULA_START.test(str)) str = `'${str}`;
  return `"${str.replace(/"/g, '""')}"`;
}

/** One CSV line from a row of cells. */
export function csvRow(values: readonly unknown[]): string {
  return values.map(csvCell).join(',');
}

/**
 * Undoes csvCell's formula guard when this app re-imports its own export:
 * a leading apostrophe in front of = + - @ tab or CR is dropped.
 */
export function csvUnguard(value: string): string {
  return /^'[=+\-@\t\r]/.test(value) ? value.slice(1) : value;
}
