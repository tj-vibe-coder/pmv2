import { starterGeneralReqts } from './quotationPresets';

describe('starter General Requirements', () => {
  const rows = starterGeneralReqts();

  it('has no contingency row (it would print on the client PDF)', () => {
    expect(rows.some((r) => /contingency/i.test(r.description))).toBe(false);
    expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
  });

  it('leaves airfare, accommodation and site transportation manual, the rest priced from the project', () => {
    const manual = rows.filter((r) => r.pctOfProject == null).map((r) => r.description);
    expect(manual).toEqual(['Airfare', 'Accommodation and meals', 'Site transportation']);
    expect(rows.filter((r) => r.pctOfProject != null).length).toBe(7);
  });
});
