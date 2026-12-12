import type { Project, Quotation, QuotationKind } from '../../types/Quotation';

// Which company's book a Calcsheet project belongs to. IOCT is the main
// issuer whenever the project has an IOCT quotation (ACTI-fronted deals
// included); a project with only ACTI quotations — or a legacy ACTI… code and
// no IOCT quotation — is ACTI's own. A project with no quotations yet stays
// in IOCT's book. The Projects list and Sales home show one book at a time so
// IOCT and ACTI figures never add up together.
export function projectBook(project: Pick<Project, 'code'>, projectQuotations: Pick<Quotation, 'kind'>[]): QuotationKind {
  if (projectQuotations.some((q) => q.kind === 'IOCT')) return 'IOCT';
  if (projectQuotations.some((q) => q.kind === 'ACTI')) return 'ACTI';
  return /^ACTI/i.test(project.code || '') ? 'ACTI' : 'IOCT';
}

// `?book=acti` in the URL selects ACTI's book; anything else is IOCT.
export function bookFromParam(value: string | null): QuotationKind {
  return (value || '').toUpperCase() === 'ACTI' ? 'ACTI' : 'IOCT';
}
