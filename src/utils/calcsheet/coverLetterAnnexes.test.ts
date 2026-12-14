import { DEFAULT_COVER_LETTER_BODY, annexFileKind, annexListLines, coverLetterBodyWithAnnexes, defaultAnnexTitle, toRoman } from './coverLetter';

describe('cover letter annex list', () => {
  it('continues the default list: (iii) Annex C, (iv) Annex D', () => {
    expect(annexListLines(DEFAULT_COVER_LETTER_BODY, ['System architecture', 'Gantt chart'])).toEqual([
      { label: 'Annex C', line: '(iii) Annex C: System architecture' },
      { label: 'Annex D', line: '(iv) Annex D: Gantt chart' },
    ]);
  });

  it('inserts the new lines right after the last list line, keeping the closing paragraph after them', () => {
    const out = coverLetterBodyWithAnnexes(DEFAULT_COVER_LETTER_BODY, ['Methodology']);
    expect(out).toContain('(ii) Annex B: Scope of Work, Terms and Conditions\n(iii) Annex C: Methodology\n\nShould you have any questions');
  });

  it('follows a list the user has edited', () => {
    const body = 'Attached:\n(i) Annex A: Prices\n(ii) Annex B: Terms\n(iii) Annex C: Datasheets\n\nRegards.';
    expect(annexListLines(body, ['Gantt chart'])[0].line).toBe('(iv) Annex D: Gantt chart');
  });

  it('starts a list when the letter text has none', () => {
    expect(coverLetterBodyWithAnnexes('Thank you.', ['Gantt chart'])).toBe(
      'Thank you.\n\nThe following documents are attached and form an integral part of this quotation:\n(i) Annex A: Gantt chart',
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
