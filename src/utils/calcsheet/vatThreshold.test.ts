import type { Quotation } from '../../types/Quotation';
import { computeTotals } from './calc';
import { vatThresholdPatch, VAT_IN_THRESHOLD } from './vatThreshold';

const quotation = (amount: number, over: Partial<Quotation> = {}) => ({
  id: 'q1', projectId: 'p1', kind: 'IOCT', revision: '00', recipientId: 'c1', formulaVersion: 'current',
  validityDays: 30, paymentTerms: '', deliveryTerms: '', warrantyMonths: 12,
  productMarkupPct: 0, laborMarkupPct: 0, generalReqMarkupPct: 0, globalContingencyPct: 0, discountPct: 0,
  vatPct: 0, nonVat: true, generalReqts: [], components: [], manpower: [],
  services: [{ id: 's1', code: 'C1', description: 'Engineering', amount }],
  ...over,
}) as unknown as Quotation;
const apply = (q: Quotation) => ({ ...q, ...(vatThresholdPatch(q) ?? {}) }) as Quotation;

describe('₱4M VAT-in rule', () => {
  it('leaves a quotation under ₱4M alone', () => {
    expect(vatThresholdPatch(quotation(3_999_999.99))).toBeNull();
  });

  it('switches a Non-VAT quotation of ₱4M or more to VAT-in at 12%', () => {
    const q = apply(quotation(VAT_IN_THRESHOLD));
    expect(q).toMatchObject({ nonVat: false, vatPct: 12, vatAuto: { nonVat: true, vatPct: 0 } });
    const t = computeTotals(q);
    expect(t.vat).toBeCloseTo(480_000, 2);
    expect(t.grandTotal).toBeCloseTo(4_480_000, 2);
  });

  it('switches a no-VAT ACTI quotation too, and keeps one that already has VAT', () => {
    expect(apply(quotation(5_000_000, { kind: 'ACTI', nonVat: false, vatPct: 0 }))).toMatchObject({ nonVat: false, vatPct: 12 });
    expect(vatThresholdPatch(quotation(5_000_000, { nonVat: false, vatPct: 12 }))).toBeNull();
  });

  it('measures the amount after discount, before VAT', () => {
    expect(vatThresholdPatch(quotation(4_100_000, { discountPct: 5 }))).toBeNull(); // 3,895,000
  });

  it('gives back the old settings when the amount drops under ₱4M', () => {
    const switched = apply(quotation(4_500_000));
    const lowered = apply({ ...switched, services: [{ id: 's1', code: 'C1', description: 'Engineering', amount: 3_000_000 }] } as Quotation);
    expect(lowered).toMatchObject({ nonVat: true, vatPct: 0, vatAuto: null });
    expect(vatThresholdPatch(lowered)).toBeNull(); // settles
  });

  it('never changes a legacy (imported) quotation', () => {
    expect(vatThresholdPatch(quotation(9_000_000, { formulaVersion: 'legacy' } as Partial<Quotation>))).toBeNull();
  });
});
