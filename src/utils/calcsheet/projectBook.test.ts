import { bookFromParam, projectBook } from './projectBook';

describe('projectBook', () => {
  it('is IOCT when the project has an IOCT quotation, even alongside ACTI', () => {
    expect(projectBook({ code: 'PCS2601001' }, [{ kind: 'ACTI' }, { kind: 'IOCT' }])).toBe('IOCT');
  });
  it('is ACTI when every quotation is ACTI', () => {
    expect(projectBook({ code: 'PCS2601002' }, [{ kind: 'ACTI' }, { kind: 'ACTI' }])).toBe('ACTI');
  });
  it('falls back to the code when there are no quotations', () => {
    expect(projectBook({ code: 'PCS2601003' }, [])).toBe('IOCT');
    expect(projectBook({ code: 'ACTI2512-001' }, [])).toBe('ACTI');
  });
});

describe('bookFromParam', () => {
  it('reads ?book=acti, defaulting to IOCT', () => {
    expect(bookFromParam('acti')).toBe('ACTI');
    expect(bookFromParam('ACTI')).toBe('ACTI');
    expect(bookFromParam(null)).toBe('IOCT');
    expect(bookFromParam('other')).toBe('IOCT');
  });
});
