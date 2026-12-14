import { buildDuplicateIndex, groupOf, priceAge, summarizeGroups } from './categoryGroups';
import type { PricelistItem } from '../../types/Pricelist';

const item = (over: Partial<PricelistItem>): PricelistItem => ({
  id: over.id ?? Math.random().toString(36).slice(2),
  supplier: '', brand: '', pricelistName: '', pricelistDate: '2026-03',
  category: '', categoryLabel: '', catalogNo: '', abbRefNo: '', description: '',
  sellingPrice: 100,
  ...over,
});

describe('groupOf', () => {
  it.each([
    ['TMAX XT', 'breakers'],
    ['SH200 C-Series', 'breakers'],
    ['EMAX 2', 'breakers'],
    ['AX Series', 'contactors'],
    ['TA Series', 'contactors'],
    ['S7-1200', 'plc'],
    ['S7-1x00', 'plc'],
    ['ET 200SP', 'plc'],
    ['HMI', 'hmi'],
    ['SITOP', 'power'],
    ['Network', 'network'],
    ['Cable Trays', 'trays'],
    ['Pipes & Others', 'trays'],
    ['Cables', 'cables'],
    ['Accessories', 'accessories'],
  ])('puts series %s in %s', (category, expected) => {
    expect(groupOf(item({ category }))).toBe(expected);
  });

  it('falls back to the description for uncategorized items', () => {
    expect(groupOf(item({ category: 'Uncategorized', description: 'THHN wire 3.5mm2' }))).toBe('cables');
    expect(groupOf(item({ category: 'Uncategorized', description: 'Something unusual' }))).toBe('other');
  });
});

describe('summarizeGroups', () => {
  it('counts groups and series, leaving out empty groups', () => {
    const out = summarizeGroups([
      item({ category: 'TMAX XT' }), item({ category: 'TMAX XT' }), item({ category: 'EMAX 2' }),
      item({ category: 'Cables' }),
    ]);
    expect(out.map((g) => [g.key, g.count])).toEqual([['breakers', 3], ['cables', 1]]);
    expect(out[0].series).toEqual([{ name: 'TMAX XT', count: 2 }, { name: 'EMAX 2', count: 1 }]);
  });
});

describe('buildDuplicateIndex', () => {
  it('marks the newest priced entry of a repeated part number as the one in use', () => {
    const index = buildDuplicateIndex([
      item({ id: 'old', catalogNo: 'ABC-1', pricelistDate: '2025-01', sellingPrice: 900 }),
      item({ id: 'new', catalogNo: 'abc-1', pricelistDate: '2026-06', sellingPrice: 1000 }),
      item({ id: 'zero', catalogNo: 'ABC-1', pricelistDate: '2026-09', sellingPrice: 0 }),
      item({ id: 'single', catalogNo: 'XYZ' }),
    ]);
    expect(index.get('new')).toEqual({ count: 3, isNewest: true, lowest: 900, highest: 1000 });
    expect(index.get('old')?.isNewest).toBe(false);
    expect(index.get('zero')?.isNewest).toBe(false);
    expect(index.has('single')).toBe(false);
  });
});

describe('priceAge', () => {
  const now = new Date(2026, 11, 14);
  it('grades by months since the price list date', () => {
    expect(priceAge('2026-09', now)).toMatchObject({ months: 3, tone: 'fresh' });
    expect(priceAge('2026-01', now)).toMatchObject({ months: 11, tone: 'aging' });
    expect(priceAge('2025-03', now)).toMatchObject({ months: 21, tone: 'old' });
    expect(priceAge('', now)).toMatchObject({ months: null, tone: 'unknown' });
  });
});
