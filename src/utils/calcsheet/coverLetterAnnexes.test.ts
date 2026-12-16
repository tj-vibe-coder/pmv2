import { coverLetterScopeSentence, shortDeliveryText, DEFAULT_COVER_LETTER_BODY, annexFileKind, annexListLines, coverLetterBodyWithAnnexes, defaultAnnexTitle, toRoman } from './coverLetter';

describe('cover letter annex list', () => {
  it('continues the default list: (iii), (iv) — titles only, no "Annex"', () => {
    expect(annexListLines(DEFAULT_COVER_LETTER_BODY, ['System architecture', 'Gantt chart'])).toEqual([
      { label: '(iii)', line: '(iii) System architecture' },
      { label: '(iv)', line: '(iv) Gantt chart' },
    ]);
  });

  it('inserts the new lines right after the last list line, keeping the closing paragraph after them', () => {
    const out = coverLetterBodyWithAnnexes(DEFAULT_COVER_LETTER_BODY, ['Methodology']);
    expect(out).toContain('(ii) Scope of Work, Terms and Conditions\n(iii) Methodology\n\nShould you have any questions');
  });

  it('follows a list the user has edited', () => {
    const body = 'Attached:\n(i) Annex A: Prices\n(ii) Annex B: Terms\n(iii) Annex C: Datasheets\n\nRegards.';
    expect(annexListLines(body, ['Gantt chart'])[0].line).toBe('(iv) Gantt chart');
  });

  it('starts a list when the letter text has none', () => {
    expect(coverLetterBodyWithAnnexes('Thank you.', ['Gantt chart'])).toBe(
      'Thank you.\n\nThe following documents are attached and form an integral part of this quotation:\n(i) Gantt chart',
    );
  });

  it('leaves the text alone with no annexes', () => {
    expect(coverLetterBodyWithAnnexes(DEFAULT_COVER_LETTER_BODY, [])).toBe(DEFAULT_COVER_LETTER_BODY);
  });

  it('makes readable defaults and numerals', () => {
    expect(defaultAnnexTitle('System_architecture-v2.pdf')).toBe('System architecture v2');
    expect(defaultAnnexTitle('.pdf')).toBe('Attachment');
    expect([1, 4, 9, 12].map(toRoman)).toEqual(['i', 'iv', 'ix', 'xii']);
  });

  it('recognises files by their content', () => {
    expect(annexFileKind(new TextEncoder().encode('%PDF-1.7'))).toBe('pdf');
    expect(annexFileKind(Uint8Array.from([0x89, 0x50, 0x4e, 0x47]))).toBe('png');
    expect(annexFileKind(Uint8Array.from([0xff, 0xd8, 0xff]))).toBe('jpg');
    expect(annexFileKind(new TextEncoder().encode('hello'))).toBeNull();
  });
});


describe('cover letter offer summary helpers', () => {
  it('names the sections the quotation has', () => {
    expect(coverLetterScopeSentence('Line 3', { supply: true, services: true, general: true }))
      .toBe('Our proposal for Line 3 covers the supply of components, engineering services and general requirements. The main points of our offer are:');
    expect(coverLetterScopeSentence('', { supply: false, services: true, general: false }))
      .toBe('Our proposal covers engineering services. The main points of our offer are:');
    expect(coverLetterScopeSentence('X', { supply: false, services: false, general: false })).toBeNull();
  });

  it('shortens the delivery sentence and keeps anything else as typed', () => {
    expect(shortDeliveryText('- Delivery is 4-6 weeks, upon receipt of a clarified purchase order.')).toBe('4-6 weeks upon receipt of a clarified purchase order');
    expect(shortDeliveryText('Ex-stock, subject to prior sale.')).toBe('Ex-stock, subject to prior sale');
  });
});
