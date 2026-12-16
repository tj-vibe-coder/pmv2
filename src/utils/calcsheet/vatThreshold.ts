import type { Quotation } from '../../types/Quotation';
import { computeTotals } from './calc';

/** Quotations of this amount or more (VAT-exclusive, after discount) are
 * always priced VAT-in at 12% (TJ, 2026-12-16). */
export const VAT_IN_THRESHOLD = 4_000_000;
export const VAT_IN_RATE = 12;

/** The quotation's amount before VAT: what the client pays without VAT. */
export function amountBeforeVat(q: Quotation): number {
  const t = computeTotals(q);
  return t.grandTotal - t.vat;
}

/**
 * The change the ₱4M rule makes to a quotation, or null when none is needed.
 * - At ₱4M or more, a Non-VAT or no-VAT quotation becomes VAT-in at 12%; the
 *   settings it had are kept in `vatAuto` so they can come back.
 * - Back under ₱4M, a quotation the rule switched gets those settings back.
 * Legacy (imported) quotations keep their frozen totals and are never changed.
 */
export function vatThresholdPatch(q: Quotation): Partial<Quotation> | null {
  if (q.formulaVersion === 'legacy') return null;
  const over = amountBeforeVat(q) >= VAT_IN_THRESHOLD;
  if (over && (q.nonVat || !(Number(q.vatPct) > 0))) {
    return { nonVat: false, vatPct: VAT_IN_RATE, vatAuto: { nonVat: !!q.nonVat, vatPct: Number(q.vatPct) || 0 } };
  }
  if (!over && q.vatAuto) {
    return { nonVat: q.vatAuto.nonVat, vatPct: q.vatAuto.vatPct, vatAuto: null };
  }
  return null;
}
