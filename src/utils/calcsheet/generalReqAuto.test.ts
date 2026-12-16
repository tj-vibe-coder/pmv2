import type { Quotation } from '../../types/Quotation';
import { computeTotals } from './calc';
import { generalReqBase, syncAutoGeneralReqts } from './generalReqAuto';

const q = (over: Partial<Quotation> = {}) => ({
  id: 'q1', projectId: 'p1', kind: 'IOCT', revision: '00', recipientId: 'c1', formulaVersion: 'current',
  validityDays: 30, paymentTerms: '', deliveryTerms: '', warrantyMonths: 12,
  productMarkupPct: 0, laborMarkupPct: 0, generalReqMarkupPct: 0, globalContingencyPct: 0, discountPct: 10,
  vatPct: 0, nonVat: true, components: [], manpower: [],
  services: [{ id: 's1', code: 'C-0010', description: 'Engineering', amount: 1_000_000 }],
  generalReqts: [
    { id: 'g1', code: 'A-0010', description: 'Mobilization', unitPrice: 0, qty: 1, uom: 'lot', pctOfProject: 1 },
    { id: 'g2', code: 'A-0020', description: 'Airfare', unitPrice: 18_500, qty: 1, uom: 'lot' },
    { id: 'g3', code: 'A-0030', description: 'Project management', unitPrice: 0, qty: 2, uom: 'lot', pctOfProject: 3 },
  ],
  ...over,
}) as unknown as Quotation;

describe('General Requirements priced from the project amount', () => {
  it('prices % lines from supply + services (before discount), leaving manual lines alone', () => {
    const quo = q();
    expect(generalReqBase(quo)).toBe(1_000_000);
    const next = syncAutoGeneralReqts(quo)!;
    expect(next[0].unitPrice).toBe(10_000);
    expect(next[1]).toBe(quo.generalReqts[1]); // airfare untouched
    expect(next[2].unitPrice).toBe(15_000); // 3% = 30,000 over qty 2
    const totals = computeTotals({ ...quo, generalReqts: next });
    expect(totals.generalReqtsCost).toBe(10_000 + 18_500 + 30_000);
  });

  it('follows the project amount and settles once in step', () => {
    const first = { ...q(), generalReqts: syncAutoGeneralReqts(q())! };
    expect(syncAutoGeneralReqts(first)).toBeNull();
    const bigger = { ...first, services: [{ id: 's1', code: 'C-0010', description: 'Engineering', amount: 2_000_000 }] } as Quotation;
    expect(syncAutoGeneralReqts(bigger)![0].unitPrice).toBe(20_000);
  });

  it('leaves legacy quotations and all-manual lists alone', () => {
    expect(syncAutoGeneralReqts(q({ formulaVersion: 'legacy' } as Partial<Quotation>))).toBeNull();
    expect(syncAutoGeneralReqts(q({ generalReqts: [{ id: 'g2', code: 'A-0020', description: 'Airfare', unitPrice: 1, qty: 1, uom: 'lot' }] }))).toBeNull();
  });
});
