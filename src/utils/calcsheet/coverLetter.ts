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
