import { csvCell, csvRow, csvUnguard } from './csv';

describe('csvCell', () => {
  it('neutralises text that a spreadsheet would run as a formula', () => {
    expect(csvCell('=HYPERLINK("http://evil","x")')).toBe('"\'=HYPERLINK(""http://evil"",""x"")"');
    expect(csvCell('+1+1')).toBe('"\'+1+1"');
    expect(csvCell('-2+3')).toBe('"\'-2+3"');
    expect(csvCell('@SUM(A1)')).toBe('"\'@SUM(A1)"');
    expect(csvCell('\t=1')).toBe('"\'\t=1"');
    expect(csvCell('\r=1')).toBe('"\'\r=1"');
  });

  it('quotes and escapes ordinary text', () => {
    expect(csvCell('Acme, Inc.')).toBe('"Acme, Inc."');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('line1\nline2')).toBe('"line1\nline2"');
    expect(csvCell('a=b')).toBe('"a=b"');
  });

  it('leaves real numbers numeric, including negatives', () => {
    expect(csvCell(1234.5)).toBe('1234.5');
    expect(csvCell(-50)).toBe('-50');
    expect(csvCell(0)).toBe('0');
    expect(csvCell(NaN)).toBe('');
  });

  it('leaves plain numeric strings unprefixed', () => {
    expect(csvCell('-1250.00')).toBe('-1250.00');
    expect(csvCell('+63')).toBe('+63');
    expect(csvCell('42')).toBe('42');
    expect(csvCell('-1+1')).toBe('"\'-1+1"');
    expect(csvCell('+63 917 000 0000')).toBe('"\'+63 917 000 0000"');
  });

  it('handles empty values', () => {
    expect(csvCell(null)).toBe('');
    expect(csvCell(undefined)).toBe('');
    expect(csvCell('')).toBe('');
  });

  it('builds a row', () => {
    expect(csvRow(['=cmd', 5, null, 'ok'])).toBe('"\'=cmd",5,,"ok"');
  });
});

describe('csvUnguard', () => {
  it('strips the guard apostrophe added by csvCell', () => {
    expect(csvUnguard("'=cmd")).toBe('=cmd');
    expect(csvUnguard("'+63 917")).toBe('+63 917');
    expect(csvUnguard("'-spare")).toBe('-spare');
  });

  it('leaves other values alone', () => {
    expect(csvUnguard("O'Brien")).toBe("O'Brien");
    expect(csvUnguard("'quoted'")).toBe("'quoted'");
    expect(csvUnguard('=x')).toBe('=x');
  });
});
