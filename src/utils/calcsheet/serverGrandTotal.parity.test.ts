/**
 * Parity guard: server.js's quotationGrandTotal (used by the calcsheet →
 * Project List sync to seed contract_amount) must match the real calc engine
 * (computeTotals) for every quotation shape. The server function is a plain-JS
 * port because functions deploy copies only server.js; this test extracts its
 * source from server.js and runs it against calc.ts on shared fixtures, so any
 * future drift between the two implementations fails CI instead of silently
 * writing wrong contract amounts (the ₱208,600-vs-₱350,000 bug of 2026-07-08).
 */
import * as fs from 'fs';
import * as path from 'path';
import { computeTotals, ioctCostBasis } from './calc';
import { salesAccountedTotal } from './salesAccounting';
import type { Quotation } from '../../types/Quotation';

// ── Extract a named function from server.js ───────────────────────────────────
// Brace-matching extraction; the function is written brace-safe (no braces in
// string literals) to keep this simple.
function extractServerFn(name: string): (q: unknown) => number {
  const serverSrc = fs.readFileSync(path.resolve(process.cwd(), 'server.js'), 'utf8');
  const start = serverSrc.indexOf(`function ${name}(`);
  if (start === -1) throw new Error(`${name} not found in server.js`);
  const open = serverSrc.indexOf('{', start);
  let depth = 0;
  let end = -1;
  for (let i = open; i < serverSrc.length; i++) {
    if (serverSrc[i] === '{') depth++;
    else if (serverSrc[i] === '}') {
      depth--;
      if (depth === 0) { end = i + 1; break; }
    }
  }
  if (end === -1) throw new Error(`Unbalanced braces extracting ${name}`);
  const fnSrc = serverSrc.slice(start, end);
  // eslint-disable-next-line no-new-func
  return new Function(`${fnSrc}; return ${name};`)() as (q: unknown) => number;
}

const serverGrandTotal = extractServerFn('quotationGrandTotal');
const serverCostBasis = extractServerFn('quotationCostBasis');
const serverSalesAmount = extractServerFn('quotationSalesAmount');

// ── Fixtures ──────────────────────────────────────────────────────────────────
const baseQuotation = {
  id: 'q1',
  projectId: 'p1',
  kind: 'IOCT',
  revision: '0',
  formulaVersion: 'current',
  generalReqts: [],
  components: [],
  manpower: [],
  services: [],
  laborRates: [],
  productMarkupPct: 0,
  generalReqMarkupPct: 0,
  laborMarkupPct: 0,
  discountPct: 0,
  vatPct: 12,
} as unknown as Quotation;

const q = (over: Record<string, unknown>): Quotation =>
  ({ ...(baseQuotation as unknown as Record<string, unknown>), ...over } as unknown as Quotation);

const manpower = [
  { id: 'm1', role: 'Engineer', headcount: 2, mandays: 10, dailyRate: 2500, allowance: 500 },
  { id: 'm2', role: 'Tech', headcount: 1, mandays: 8, dailyRate: 1500, allowance: 300 },
];

const FIXTURES: Array<[string, Quotation]> = [
  [
    'services from manpower with labor markup (the ₱208,600 bug)',
    q({ servicesFromManpower: true, manpower, laborMarkupPct: 40 }),
  ],
  [
    'services from manpower with engineeringServicesQty lot export',
    q({ servicesFromManpower: true, manpower, laborMarkupPct: 25, engineeringServicesQty: 3 }),
  ],
  [
    'per-line services pricing (amounts override manpower cost)',
    q({
      servicesFromManpower: true,
      servicesPerLinePricing: true,
      manpower,
      services: [
        { id: 's1', description: 'Commissioning', days: 5, amount: 150000 },
        { id: 's2', description: 'Programming', days: 10, amount: 200000 },
      ],
    }),
  ],
  [
    'manual services lines with servicesFromManpower undefined',
    q({ services: [{ id: 's1', description: 'Lump sum', amount: 120000 }] }),
  ],
  [
    'per-line general-req and component markups + discount',
    q({
      generalReqts: [
        { id: 'g1', code: 'A', description: 'Mob', unitPrice: 10000, qty: 2, markupPct: 15 },
        { id: 'g2', code: 'B', description: 'Docs', unitPrice: 5000, qty: 1 },
      ],
      generalReqMarkupPct: 10,
      components: [
        { id: 'c1', description: 'PLC', unitCost: 100000, forex: 1, qty: 1, contingencyPct: 5, discountPct: 3, markupPct: 20 },
        { id: 'c2', description: 'HMI', unitCost: 500, forex: 58.5, qty: 2, contingencyPct: 0, discountPct: 0 },
      ],
      productMarkupPct: 25,
      discountPct: 2,
    }),
  ],
  [
    'general requirements exported as lot',
    q({
      generalReqts: [{ id: 'g1', code: 'A', description: 'Mob', unitPrice: 10000, qty: 2 }],
      generalReqMarkupPct: 10,
      exportGeneralReqtsAsLot: true,
      generalReqtsExportQty: 2,
    }),
  ],
  [
    'delivery fee, order above minimum (base fee only, no surcharge)',
    q({
      deliveryTermsEnabled: true,
      deliveryFee: 3000,
      components: [{ id: 'c1', description: 'PLC', unitCost: 100000, forex: 1, qty: 1, contingencyPct: 0, discountPct: 0 }],
      productMarkupPct: 0,
    }),
  ],
  [
    'delivery fee, order below ₱50k minimum (base fee + ₱5k surcharge)',
    q({
      deliveryTermsEnabled: true,
      deliveryFee: 2000,
      components: [{ id: 'c1', description: 'Small part', unitCost: 10000, forex: 1, qty: 1, contingencyPct: 0, discountPct: 0 }],
      productMarkupPct: 0,
    }),
  ],
  [
    'delivery with custom threshold + surcharge, below threshold, with discount',
    q({
      deliveryTermsEnabled: true,
      deliveryFee: 1000,
      minOrderThreshold: 20000,
      smallOrderFee: 8000,
      discountPct: 5,
      components: [{ id: 'c1', description: 'part', unitCost: 15000, forex: 1, qty: 1, contingencyPct: 0, discountPct: 0 }],
      productMarkupPct: 0,
    }),
  ],
  // Awarded-vs-execution price drift (2026-10-16): the server ignored the EWT
  // buffer and counted optional / header component lines.
  [
    'EWT buffer on every section, per-line component EWT override, manual services',
    q({
      ewtPct: 2,
      generalReqts: [{ id: 'g1', code: 'A', description: 'Mob', unitPrice: 10000, qty: 2 }],
      generalReqMarkupPct: 10,
      components: [
        { id: 'c1', description: 'PLC', unitCost: 100000, forex: 1, qty: 1, contingencyPct: 5, discountPct: 0, markupPct: 20 },
        { id: 'c2', description: 'HMI', unitCost: 20000, forex: 1, qty: 2, contingencyPct: 0, discountPct: 0, ewtPct: 0 },
      ],
      productMarkupPct: 25,
      services: [{ id: 's1', description: 'Lump sum', amount: 120000 }],
      discountPct: 3,
    }),
  ],
  [
    'EWT buffer with services from manpower (lump)',
    q({ ewtPct: 2, servicesFromManpower: true, manpower, laborMarkupPct: 30, engineeringServicesQty: 2 }),
  ],
  [
    'optional and header component lines are excluded from the contract',
    q({
      components: [
        { id: 'h1', description: 'Panel A', isHeader: true, unitCost: 0, forex: 1, qty: 1 },
        { id: 'c1', description: 'PLC', unitCost: 100000, forex: 1, qty: 1, contingencyPct: 0, discountPct: 0 },
        { id: 'c2', description: 'Spare HMI (optional)', optional: true, unitCost: 30000, forex: 1, qty: 1, contingencyPct: 0, discountPct: 0 },
      ],
      productMarkupPct: 20,
    }),
  ],
  [
    'per-line services pricing with qty and unit price (cost basis)',
    q({
      servicesFromManpower: true,
      servicesPerLinePricing: true,
      manpower,
      services: [
        { id: 's1', description: 'Commissioning', qty: 5, unitPrice: 9000, amount: 60000 },
        { id: 's2', description: 'Programming', days: 10, amount: 200000 },
      ],
    }),
  ],
  [
    'legacy without snapshot (additive contingency-discount, per-role labor contingency)',
    q({
      formulaVersion: 'legacy',
      globalContingencyPct: 10,
      generalReqts: [{ id: 'g1', code: 'A', description: 'Mob', unitPrice: 10000, qty: 1 }],
      generalReqMarkupPct: 10,
      components: [
        { id: 'c1', description: 'PLC', unitCost: 100000, forex: 1, qty: 1, contingencyPct: 8, discountPct: 3 },
      ],
      productMarkupPct: 25,
      servicesFromManpower: true,
      manpower,
      laborMarkupPct: 30,
    }),
  ],
  [
    'legacy without snapshot, baked general-req contingency',
    q({
      formulaVersion: 'legacy',
      globalContingencyPct: 10,
      generalReqContingencyMode: 'baked',
      generalReqts: [{ id: 'g1', code: 'A', description: 'Mob', unitPrice: 10000, qty: 1 }],
      generalReqMarkupPct: 10,
      servicesFromManpower: true,
      manpower,
    }),
  ],
  [
    'imported and local components with default duty and tax',
    q({
      components: [
        { id: 'c1', description: 'PLC', unitCost: 1000, forex: 58, qty: 2, contingencyPct: 5, discountPct: 10, imported: true },
        { id: 'c2', description: 'Cable', unitCost: 20000, forex: 1, qty: 1, contingencyPct: 0, discountPct: 0 },
      ],
      productMarkupPct: 20,
      ewtPct: 5,
    }),
  ],
  [
    'imported components with custom duty and tax, and an imported optional line',
    q({
      importDutyPct: 3,
      importTaxPct: 0,
      components: [
        { id: 'c1', description: 'Drive', unitCost: 50000, forex: 1, qty: 1, contingencyPct: 0, discountPct: 0, imported: true, markupPct: 15 },
        { id: 'c2', description: 'Spare', unitCost: 9000, forex: 1, qty: 1, contingencyPct: 0, discountPct: 0, imported: true, optional: true },
      ],
      productMarkupPct: 25,
    }),
  ],
];

describe('server.js quotationGrandTotal parity with calc.ts computeTotals', () => {
  it.each(FIXTURES)('%s', (_name, quotation) => {
    expect(serverGrandTotal(quotation)).toBeCloseTo(computeTotals(quotation).grandTotal, 6);
  });

  it('legacy with snapshot returns the frozen grand total', () => {
    const legacy = q({
      formulaVersion: 'legacy',
      legacyTotalsSnapshot: { grandTotal: 350000 },
      manpower,
      servicesFromManpower: true,
      laborMarkupPct: 40,
    });
    expect(serverGrandTotal(legacy)).toBe(350000);
    expect(computeTotals(legacy).grandTotal).toBe(350000);
  });
});

describe('server.js quotationSalesAmount parity with Sales scope', () => {
  it('uses only discounted, VAT-adjusted services when materials are client-supplied', () => {
    const quotation = q({
      salesValueScope: 'services_only',
      components: [{ id: 'c1', qty: 2, unitCost: 10000, forex: 1, contingencyPct: 0, discountPct: 0 }],
      services: [{ id: 's1', amount: 50000 }],
      servicesFromManpower: false,
      discountPct: 10,
      vatPct: 12,
    });

    expect(serverSalesAmount(quotation)).toBeCloseTo(salesAccountedTotal(quotation, computeTotals(quotation)), 6);
  });

  it.each([
    ['manual services', q({ salesValueScope: 'services_only', ewtPct: 2, services: [{ id: 's1', amount: 50000 }], discountPct: 5 })],
    ['services from manpower', q({ salesValueScope: 'services_only', ewtPct: 2, servicesFromManpower: true, manpower, laborMarkupPct: 30 })],
  ])('services-only with EWT: %s', (_name, quotation) => {
    expect(serverSalesAmount(quotation)).toBeCloseTo(salesAccountedTotal(quotation, computeTotals(quotation)), 6);
  });
});

describe('server.js quotationCostBasis parity with calc.ts ioctCostBasis', () => {
  const expectedBudget = (quotation: Quotation): number => {
    const t = computeTotals(quotation);
    const cost = ioctCostBasis(t);
    if (cost != null && cost > 0) return cost;
    const net = t.subtotal - t.discount;
    if (net > 0) return net;
    return t.grandTotal || 0;
  };

  it.each(FIXTURES)('%s', (_name, quotation) => {
    expect(serverCostBasis(quotation)).toBeCloseTo(expectedBudget(quotation), 6);
  });

  it('legacy snapshot with real costs is value minus margin', () => {
    const legacy = q({
      formulaVersion: 'legacy',
      legacyTotalsSnapshot: {
        generalReqtsCost: 10000,
        generalReqtsWithContingency: 10000,
        generalReqtsSubtotal: 15000,
        componentsCost: 20000,
        componentsSubtotal: 30000,
        laborCost: 40000,
        laborWithContingency: 40000,
        servicesSubtotal: 55000,
        subtotal: 100000,
        discount: 0,
        vat: 12000,
        grandTotal: 112000,
      },
    });
    expect(serverCostBasis(legacy)).toBe(70000);
    expect(ioctCostBasis(computeTotals(legacy))).toBe(70000);
  });

  it('legacy snapshot with only grandTotal falls back to that total', () => {
    const legacy = q({
      formulaVersion: 'legacy',
      legacyTotalsSnapshot: { grandTotal: 350000 },
    });
    expect(serverCostBasis(legacy)).toBe(350000);
  });
});
