import {
  componentCostUnit,
  componentLineTotal,
  computeTotals,
  DEFAULT_IMPORT_DUTY_PCT,
  DEFAULT_IMPORT_TAX_PCT,
  importRatesOf,
  ioctMargin,
} from './calc';
import type { ComponentLine, Quotation } from '../../types/Quotation';

const line = (over: Partial<ComponentLine> = {}): ComponentLine => ({
  id: 'c1', code: 'B-0010', description: 'PLC', qty: 1, uom: 'pc',
  unitCost: 100000, forex: 1, contingencyPct: 0, discountPct: 0, ...over,
});

const quotation = (over: Partial<Quotation> = {}): Quotation => ({
  id: 'q1', projectId: 'p1', kind: 'IOCT', revision: '0', recipientId: null,
  validityDays: 30, paymentTerms: '', deliveryTerms: '', warrantyMonths: 12,
  productMarkupPct: 20, laborMarkupPct: 0, generalReqMarkupPct: 0,
  globalContingencyPct: 0, discountPct: 0, vatPct: 12, nonVat: true,
  generalReqts: [], components: [], services: [], manpower: [],
  servicesFromManpower: false, formulaVersion: 'current',
  createdAt: '', updatedAt: '', ...over,
});

describe('import duty and tax', () => {
  it('defaults to 5% duty and 12% import tax', () => {
    expect(importRatesOf({})).toEqual({ dutyPct: DEFAULT_IMPORT_DUTY_PCT, taxPct: DEFAULT_IMPORT_TAX_PCT });
    expect(importRatesOf({ importDutyPct: 0, importTaxPct: 0 })).toEqual({ dutyPct: 0, taxPct: 0 });
  });

  it('charges tax on cost plus duty for an imported line', () => {
    const rates = importRatesOf({});
    // 100,000 + 5% duty = 105,000; + 12% tax on that = 117,600.
    expect(componentCostUnit(line({ imported: true }), rates)).toBeCloseTo(117600, 6);
  });

  it('leaves local lines and calls without rates unchanged', () => {
    const rates = importRatesOf({});
    expect(componentCostUnit(line(), rates)).toBe(100000);
    expect(componentCostUnit(line({ imported: true }))).toBe(100000);
  });

  it('applies duty and tax after forex and discount, before contingency, markup and EWT', () => {
    const l = line({ unitCost: 1000, forex: 58, discountPct: 10, contingencyPct: 5, imported: true, qty: 2 });
    const rates = { dutyPct: 3, taxPct: 12 };
    const landed = 1000 * 58 * 0.9 * 1.03 * 1.12;
    expect(componentLineTotal(l, 20, 5, rates)).toBeCloseTo(landed * 1.05 * 1.2 * 1.05 * 2, 6);
  });

  it('counts duty and tax as cost in the totals, so margin is not overstated', () => {
    const q = quotation({ components: [line({ imported: true }), line({ id: 'c2', unitCost: 50000 })] });
    const t = computeTotals(q);
    expect(t.componentsCost).toBeCloseTo(117600 + 50000, 6);
    expect(t.componentsSubtotal).toBeCloseTo((117600 + 50000) * 1.2, 6);
    expect(ioctMargin(t)!.value).toBeCloseTo((117600 + 50000) * 0.2, 6);
  });

  it('does not change a quotation with no imported lines', () => {
    const q = quotation({ components: [line()] });
    expect(computeTotals(q).componentsSubtotal).toBe(120000);
    expect(computeTotals({ ...q, importDutyPct: 50 }).componentsSubtotal).toBe(120000);
  });
});
