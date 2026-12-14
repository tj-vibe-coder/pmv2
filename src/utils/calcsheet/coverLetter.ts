// Default wording for the optional quotation cover letter (page 1 of an IOCT
// PDF). Blank fields on Quotation.coverLetter fall back to these, worked out
// at export time so they always match the quotation's current values.
import { addDays } from 'date-fns';

export const DEFAULT_COVER_LETTER_BODY = [
  'Thank you for your interest and for giving us the opportunity to quote on your requirement. We are pleased to present our proposal for your review.',
  '',
  'The following documents are attached and form an integral part of this quotation:',
  '(i) Annex A: Price Schedule',
  '(ii) Annex B: Scope of Work, Terms and Conditions',
  '',
  'Should you have any questions, please do not hesitate to contact us.',
].join('\n');

export const BUDGETARY_PARAGRAPH =
  'This is a budgetary price quote based on preliminary information. It is indicative only and does not constitute a firm offer or commitment. Upon receipt of detailed specifications, we will be glad to submit a firm quotation.';

export function defaultCoverLetterSubject(projectName: string, budgetary: boolean): string {
  const name = (projectName || '').trim();
  if (budgetary) return name ? `Budgetary offer: ${name}` : 'Budgetary offer';
  return name ? `Proposal for ${name}` : 'Proposal';
}

/** Last day the offer is valid: the quotation date plus its validity days. */
export function coverLetterValidUntil(quotationDate: Date, validityDays: number): Date {
  return addDays(quotationDate, Math.max(0, Number(validityDays) || 0));
}

/** The letter text split into paragraphs: blank lines separate paragraphs,
 * single line breaks stay inside one (so the annex list stays together). */
export function coverLetterParagraphs(body: string): string[][] {
  return body
    .replace(/\r\n/g, '\n')
    .split(/\n\s*\n/)
    .map((p) => p.split('\n').map((l) => l.trimEnd()).filter((l) => l.trim() !== ''))
    .filter((p) => p.length > 0);
}

// ─── Annexes ────────────────────────────────────────────────────────────────
// Uploaded annexes are listed after the letter's last "(ii) Annex B: …" line
// and continue its numbering: (iii) Annex C, (iv) Annex D, …

/** Largest annex file accepted (the upload travels base64 through the API,
 * whose requests are capped at 32 MB). */
export const ANNEX_MAX_BYTES = 20 * 1024 * 1024;
export const ANNEX_ACCEPT = '.pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg';

const ROMAN: Array<[number, string]> = [[10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];
export function toRoman(n: number): string {
  let out = '';
  let rest = n;
  for (const [v, r] of ROMAN) while (rest >= v) { out += r; rest -= v; }
  return out;
}
function fromRoman(s: string): number {
  const map: Record<string, number> = { i: 1, v: 5, x: 10, l: 50, c: 100 };
  const chars = s.toLowerCase().split('');
  return chars.reduce((sum, ch, i) => {
    const v = map[ch] ?? 0;
    const next = map[chars[i + 1]] ?? 0;
    return sum + (v < next ? -v : v);
  }, 0);
}

const ANNEX_LIST_LINE = /^\s*\(([ivxlc]+)\)\s+(?:Annex\s+([A-Z])\b)?/i;

/** Labels for the uploaded annexes ("Annex C", "Annex D" …) and their list
 * lines, numbered on from the last "(n) Annex X" line in the letter text. */
export function annexListLines(body: string, titles: string[]): { label: string; line: string }[] {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  let roman = 0;
  let letter = 0; // 0 = A
  for (const l of lines) {
    const m = l.match(ANNEX_LIST_LINE);
    if (!m) continue;
    roman = fromRoman(m[1]);
    if (m[2]) letter = m[2].toUpperCase().charCodeAt(0) - 64; // next letter after this one
  }
  return titles.map((title, i) => {
    const label = `Annex ${String.fromCharCode(65 + letter + i)}`;
    return { label, line: `(${toRoman(roman + i + 1)}) ${label}: ${title.trim() || 'Attachment'}` };
  });
}

/** The letter text with the uploaded annexes added to its annex list — after
 * the last "(n) …" line, or as a new paragraph when the text has no list. */
export function coverLetterBodyWithAnnexes(body: string, titles: string[]): string {
  if (!titles.length) return body;
  const added = annexListLines(body, titles).map((a) => a.line);
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  let last = -1;
  lines.forEach((l, i) => { if (ANNEX_LIST_LINE.test(l)) last = i; });
  if (last < 0) {
    return `${body.trimEnd()}\n\nThe following documents are attached and form an integral part of this quotation:\n${added.join('\n')}`;
  }
  return [...lines.slice(0, last + 1), ...added, ...lines.slice(last + 1)].join('\n');
}

/** "System_architecture-v2.pdf" → "System architecture v2". */
export function defaultAnnexTitle(fileName: string): string {
  const base = fileName.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return base ? base.charAt(0).toUpperCase() + base.slice(1) : 'Attachment';
}

/** What an annex file holds, from its first bytes (not its name). */
export function annexFileKind(bytes: Uint8Array): 'pdf' | 'png' | 'jpg' | null {
  if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) return 'pdf'; // %PDF
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'jpg';
  return null;
}
