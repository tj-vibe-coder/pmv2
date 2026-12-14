/**
 * Optional cover letter (IOCT): page 1 of the PDF, filled in from the quotation — reference block, subject,
 * salutation, letter text, optional budgetary paragraph and signatures — with the quotation after it.
 */
import { render } from '@testing-library/react';
import { exportQuotationPdf } from './pdfExport';
import type { Client, Project, Quotation, SalesContact } from '../../types/Quotation';
import { coverLetterParagraphs, coverLetterValidUntil, defaultCoverLetterSubject, BUDGETARY_PARAGRAPH } from './coverLetter';

jest.mock('file-saver', () => ({ saveAs: () => {} }));

// @react-pdf/renderer draws to a PDF, not the DOM. Swap its primitives for plain elements and capture the document
// handed to pdf(), so the text it would print can be read back.
const mockCaptured: { element?: React.ReactElement } = {};
jest.mock('@react-pdf/renderer', () => {
  const React = require('react');
  const { PDFDocument } = jest.requireActual('pdf-lib');
  const box = (tag: string) => ({ children }: { children?: React.ReactNode }) => React.createElement(tag, null, children);
  return {
    Document: box('div'), Page: box('div'), View: box('div'), Text: box('span'), Image: () => null,
    StyleSheet: { create: (s: unknown) => s },
    pdf: (element: React.ReactElement) => {
      mockCaptured.element = element;
      return {
        // A real, empty PDF — exportQuotationPdf stamps page numbers onto it with pdf-lib.
        toBlob: async () => {
          const doc = await PDFDocument.create();
          doc.addPage();
          const bytes = await doc.save();
          return { arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
        },
      };
    },
  };
});


const project = { id: 'p1', code: 'PCS2612999-DEM-00', name: 'Demo line PLC upgrade' } as unknown as Project;
const recipient = {
  id: 'c1', code: 'DEM', name: 'Demo Foods Corp', address: '1 Sample Street, Demo City',
  contacts: [{ id: 'k1', name: 'Juan Santos', position: 'Plant Engineer', email: 'client@example.com', phone: '0917 000 0000', gender: 'M', isPrimary: true }],
} as unknown as Client;
const salesContacts = [
  { id: 's1', name: 'Maria Reyes', position: 'Sales Engineer', phone: '0917 111 1111', email: 'sales@example.com' },
  { id: 's2', name: 'Pedro Cruz', position: 'General Manager', phone: '', email: '' },
] as unknown as SalesContact[];
const quotation = (over: Partial<Quotation>) => ({
  id: 'q1', projectId: 'p1', kind: 'IOCT', revision: '00', recipientId: 'c1', formulaVersion: 'current',
  dateSent: '2026-12-14', validityDays: 30, paymentTerms: '30 days', deliveryTerms: '', warrantyMonths: 12,
  productMarkupPct: 0, laborMarkupPct: 0, generalReqMarkupPct: 0, globalContingencyPct: 0, discountPct: 0, vatPct: 0, nonVat: true,
  generalReqts: [], components: [], manpower: [],
  services: [{ id: 's1', code: 'C1', description: 'Programming and testing', amount: 25000 }],
  preparedBy: 'Maria Reyes', authorizedBy: 'Pedro Cruz',
  ...over,
}) as unknown as Quotation;
const pdfText = async (q: Quotation) => {
  await exportQuotationPdf(q, project, recipient, null, salesContacts, { save: false });
  return render(<>{mockCaptured.element}</>).container.textContent ?? '';
};

it('prints the cover letter in front of the quotation', async () => {
  const text = await pdfText(quotation({ coverLetter: { enabled: true } }));
  const letterEnd = text.indexOf('Yours sincerely,');
  expect(text.indexOf('Quotation: ')).toBeGreaterThanOrEqual(0);
  expect(text).toContain('DEMO FOODS CORP');
  expect(text).toContain('Attn. Juan Santos');
  expect(text).toContain('Valid until13 January 2027');
  expect(text).toContain('Proposal for Demo line PLC upgrade');
  expect(text).toContain('Dear Sir Juan,');
  expect(text).toContain('(i) Annex A: Price Schedule');
  expect(text).toContain('Mobile0917 111 1111');
  expect(text).not.toContain(BUDGETARY_PARAGRAPH);
  expect(text).not.toContain('Pedro Cruz');
  // The quotation (its table) comes after the letter.
  expect(text.indexOf('Programming and testing')).toBeGreaterThan(letterEnd);
});

it('adds the budgetary subject and paragraph, and the Authorized by signature', async () => {
  const text = await pdfText(quotation({ coverLetter: { enabled: true, budgetary: true, showAuthorizedBy: true } }));
  expect(text).toContain('Budgetary offer: Demo line PLC upgrade');
  expect(text).toContain(BUDGETARY_PARAGRAPH);
  expect(text).toContain('Pedro CruzGeneral Manager');
});

it('uses the typed subject and letter text', async () => {
  const text = await pdfText(quotation({ coverLetter: { enabled: true, subject: 'Offer for line 3', body: 'First paragraph.\n\nSecond paragraph.' } }));
  expect(text).toContain('Offer for line 3');
  expect(text).toContain('First paragraph.Second paragraph.');
  expect(text).not.toContain('Annex A');
});

it('prints no letter when it is off, or on an ACTI quotation', async () => {
  expect(await pdfText(quotation({}))).not.toContain('Yours sincerely,');
  expect(await pdfText(quotation({ kind: 'ACTI', coverLetter: { enabled: true } }))).not.toContain('Yours sincerely,');
});

it('works out the defaults', () => {
  expect(defaultCoverLetterSubject('Line 3', false)).toBe('Proposal for Line 3');
  expect(defaultCoverLetterSubject('', true)).toBe('Budgetary offer');
  expect(coverLetterValidUntil(new Date('2026-12-14T00:00:00'), 30).toDateString()).toBe(new Date('2027-01-13T00:00:00').toDateString());
  expect(coverLetterParagraphs('a\nb\n\n\nc  \n')).toEqual([['a', 'b'], ['c']]);
});
