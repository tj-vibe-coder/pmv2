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
  expect(text).toContain('Dear Mr. Santos,');
  expect(text).toContain('“Empowering industries with intelligent control solutions.”');
  expect(text).toContain('(i)Annex A: Price Schedule');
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
  expect(text).toContain('Maria ReyesSales Engineer');
});

it('uses the typed subject and letter text', async () => {
  const text = await pdfText(quotation({ coverLetter: { enabled: true, subject: 'Offer for line 3', body: 'First paragraph.\n\nSecond paragraph.' } }));
  expect(text).toContain('Offer for line 3');
  expect(text).toContain('First paragraph.Second paragraph.');
  expect(text).not.toContain('Annex A');
});

it('prints no letter when it is off', async () => {
  expect(await pdfText(quotation({}))).not.toContain('Yours sincerely,');
});

it('prints an ACTI letter on the ACTI letterhead, without the IOCT tagline', async () => {
  const text = await pdfText(quotation({ kind: 'ACTI', coverLetter: { enabled: true } }));
  const letter = text.slice(0, text.indexOf('Yours sincerely,'));
  expect(letter).toContain('Advance Controle Technologie Inc.');
  expect(letter).toContain('Dear Mr. Santos,');
  expect(letter).toContain('(ii)Annex B: Scope of Work, Terms and Conditions');
  expect(text).toContain('For Advance Controle Technologie Inc.');
  expect(text).not.toContain('Empowering industries');
  expect(text).not.toContain('IO Control Technologie');
  expect(text.indexOf('Programming and testing')).toBeGreaterThan(text.indexOf('Yours sincerely,'));
});

it('works out the defaults', () => {
  expect(defaultCoverLetterSubject('Line 3', false)).toBe('Proposal for Line 3');
  expect(defaultCoverLetterSubject('', true)).toBe('Budgetary offer');
  expect(coverLetterValidUntil(new Date('2026-12-14T00:00:00'), 30).toDateString()).toBe(new Date('2027-01-13T00:00:00').toDateString());
  expect(coverLetterParagraphs('a\nb\n\n\nc  \n')).toEqual([['a', 'b'], ['c']]);
});

describe('uploaded annexes', () => {
  const { PDFDocument } = jest.requireActual('pdf-lib');
  // 1x1 PNG.
  const PNG = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
  const asBlob = (bytes: Uint8Array) => ({ arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) }) as unknown as Blob;
  const twoPagePdf = async () => {
    const d = await PDFDocument.create();
    d.addPage(); d.addPage();
    return new Uint8Array(await d.save());
  };
  // jsdom's Blob has no arrayBuffer(); read it with FileReader.
  const pageCount = async (blob: Blob) => {
    const buf = await new Promise<ArrayBuffer>((resolve) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result as ArrayBuffer);
      r.readAsArrayBuffer(blob);
    });
    return (await PDFDocument.load(buf)).getPageCount();
  };
  const annexes = [
    { id: 'a1', title: 'System architecture', fileName: 'architecture.pdf', driveItemId: 'd1' },
    { id: 'a2', title: 'Gantt chart', fileName: 'gantt.png', driveItemId: 'd2' },
  ];

  it('lists them after Annex B and adds their pages after the quotation, in order', async () => {
    const pdfBytes = await twoPagePdf();
    const files: Record<string, Uint8Array> = { d1: pdfBytes, d2: PNG };
    const loaded: string[] = [];
    const q = quotation({ coverLetter: { enabled: true, annexes } });
    const { blob } = await exportQuotationPdf(q, project, recipient, null, salesContacts, {
      save: false, loadAnnex: async (a) => { loaded.push(a.driveItemId); return asBlob(files[a.driveItemId]); },
    });
    const text = render(<>{mockCaptured.element}</>).container.textContent ?? '';
    expect(text).toContain('(ii)Annex B: Scope of Work, Terms and Conditions(iii)Annex C: System architecture(iv)Annex D: Gantt chart');
    expect(loaded).toEqual(['d1', 'd2']);
    // 1 rendered page (the test double) + 2 PDF pages + 1 page for the picture.
    expect(await pageCount(blob)).toBe(4);
  });

  it('stops the export when an annex cannot be fetched', async () => {
    const q = quotation({ coverLetter: { enabled: true, annexes } });
    await expect(exportQuotationPdf(q, project, recipient, null, salesContacts, {
      save: false, loadAnnex: async () => { throw new Error('404'); },
    })).rejects.toThrow('Annex C (architecture.pdf) could not be downloaded from OneDrive: 404');
  });

  it('rejects a file that is not a PDF or picture', async () => {
    const q = quotation({ coverLetter: { enabled: true, annexes: [annexes[0]] } });
    await expect(exportQuotationPdf(q, project, recipient, null, salesContacts, {
      save: false, loadAnnex: async () => asBlob(new TextEncoder().encode('hello')),
    })).rejects.toThrow('Annex C (architecture.pdf) is not a PDF, PNG or JPG file');
  });

  it('leaves annexes out when the cover letter is off', async () => {
    const loadAnnex = jest.fn();
    const q = quotation({ coverLetter: { enabled: false, annexes } });
    const { blob } = await exportQuotationPdf(q, project, recipient, null, salesContacts, { save: false, loadAnnex });
    expect(loadAnnex).not.toHaveBeenCalled();
    expect(await pageCount(blob)).toBe(1);
  });
});

it('prints ACTI quotations in the same format as IOCT, apart from the letterhead', async () => {
  const strip = (t: string) => t
    .replace(/IO Control Technologie OPC|Advance Controle Technologie Inc\./g, '{issuer}')
    .replace(/B63, L7 Dynamism Jubilation Enclave,Santo Niño, City of Biñan, Laguna,Region IV-A \(Calabarzon\), 4024TIN: 697-029-976-00000/, '{address}')
    .replace(/Blk\. 13 Lot 5, Mindanao Ave\.,Gavino Maderan, General Mariano Alvarez,Cavite 4117, Philippines/, '{address}');
  const lines = { components: [
    { id: 'c1', code: 'B1', description: 'PLC CPU', qty: 1, uom: 'pc', unitCost: 1000, forex: 1, contingencyPct: 0, discountPct: 0, subheader: 'Main panel' },
    { id: 'c2', code: 'B2', description: 'I/O module', qty: 4, uom: 'pc', unitCost: 200, forex: 1, contingencyPct: 0, discountPct: 0, group: 'Rack' },
    { id: 'c3', code: 'B3', description: 'Rail', qty: 1, uom: 'pc', unitCost: 50, forex: 1, contingencyPct: 0, discountPct: 0, group: 'Rack' },
    // 3-item group: the old ACTI style priced the LOT on the middle row, IOCT on the first.
    { id: 'c4', code: 'B4', description: 'End clamp', qty: 2, uom: 'pc', unitCost: 10, forex: 1, contingencyPct: 0, discountPct: 0, group: 'Rack' },
  ] } as Partial<Quotation>;
  const ioct = strip(await pdfText(quotation({ ...lines, kind: 'IOCT' })));
  const acti = strip(await pdfText(quotation({ ...lines, kind: 'ACTI' })));
  expect(acti).toBe(ioct);
  expect(acti).not.toContain('Ref No.: '); // ACTI's old footer reference is gone
});
