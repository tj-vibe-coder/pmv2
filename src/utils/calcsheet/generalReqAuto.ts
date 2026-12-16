// General Requirements priced from the project amount (TJ, 2026-12-16):
// a line with `pctOfProject` costs that % of the supply + engineering
// services amount; lines without it (airfare, accommodation, site
// transportation) are typed by hand. The editor calls syncAutoGeneralReqts
// whenever the quotation changes, so the stored `unitPrice` — which the
// totals, PDF and Excel all read — always matches.
import type { GeneralReqLine, Quotation } from '../../types/Quotation';
import { computeTotals } from './calc';

const round2 = (n: number) => Math.round(n * 100) / 100;

/** The amount the %s are taken from: contract components + engineering
 * services, as priced to the client, before discount, delivery and VAT.
 * General Requirements themselves are left out, so there is no loop. */
export function generalReqBase(q: Quotation): number {
  const t = computeTotals(q);
  return round2((t.componentsSubtotal || 0) + (t.servicesSubtotal || 0));
}

/** What an automatic line costs (its whole line, qty × unit price). */
export function autoLineAmount(base: number, pct: number): number {
  return round2(base * (pct / 100));
}

/** The General Requirements with automatic lines repriced, or null when
 * nothing changed (or the quotation is legacy/frozen). */
export function syncAutoGeneralReqts(q: Quotation): GeneralReqLine[] | null {
  if (q.formulaVersion === 'legacy') return null;
  if (!q.generalReqts.some((l) => l.pctOfProject != null)) return null;
  const base = generalReqBase(q);
  let changed = false;
  const next = q.generalReqts.map((l) => {
    if (l.pctOfProject == null) return l;
    const qty = l.qty > 0 ? l.qty : 1;
    const unitPrice = round2(autoLineAmount(base, l.pctOfProject) / qty);
    if (unitPrice === l.unitPrice && qty === l.qty) return l;
    changed = true;
    return { ...l, qty, unitPrice };
  });
  return changed ? next : null;
}
