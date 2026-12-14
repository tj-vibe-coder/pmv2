/**
 * Engineering Services priced per day: the manpower table is the team for one day, each scope item is
 * days × price per day. The PDF and Excel print each line as days / DAY / price per day / amount.
 */
import { render } from '@testing-library/react';
import ExcelJS from 'exceljs';
import { exportQuotationPdf } from './pdfExport';
import { exportQuotationXlsx } from './xlsxExport';
import type { Project, Quotation } from '../../types/Quotation';
import { computeTotals } from './calc';

const mockSaved: { blob?: Blob } = {};
jest.mock('file-saver', () => ({ saveAs: (blob: Blob) => { mockSaved.blob = blob; } }));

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


const project = { id: 'p1', code: 'PCS2612999-DEM-00', name: 'Demo line' } as unknown as Project;
// Team for one day: 2 engineers × (4,500 + 500) + 2 technicians × (1,500 + 500) = 14,000; +20% markup = 16,800/day.
const perDayQuotation = () => ({
  id: 'q1', projectId: 'p1', kind: 'IOCT', revision: '00', recipientId: null, formulaVersion: 'current',
  validityDays: 30, paymentTerms: '30 days', deliveryTerms: '', warrantyMonths: 12,
  productMarkupPct: 0, laborMarkupPct: 20, generalReqMarkupPct: 0, globalContingencyPct: 0, discountPct: 0, vatPct: 0, nonVat: true,
  generalReqts: [], components: [],
  manpower: [
    { id: 'm1', role: 'Automation Engineer', group: 'engineering', headcount: 2, mandays: 0, dailyRate: 4500, allowance: 500 },
    { id: 'm2', role: 'Technician', group: 'labor', headcount: 2, mandays: 0, dailyRate: 1500, allowance: 500 },
  ],
  servicesFromManpower: true, servicesPerLinePricing: true, servicesItemizedExport: true,
  // Amounts as the editor stores them: days × team cost/day × markup.
  services: [
    { id: 's1', code: 'C-0010', description: 'PLC programming and testing', qty: 5, uom: 'day', amount: 84000 },
    { id: 's2', code: 'C-0020', description: 'Site commissioning', qty: 3, uom: 'day', amount: 50400 },
  ],
}) as unknown as Quotation;

const xlsxCells = async () => {
  const buffer = await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(mockSaved.blob as Blob);
  });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  const cells: string[] = [];
  wb.eachSheet((ws) => ws.eachRow((row) => row.eachCell((c) => { cells.push(String(c.text ?? c.value ?? '')); })));
  return cells.join('\n');
};

it('totals per-day services from days × team cost per day', () => {
  const t = computeTotals(perDayQuotation());
  expect(t.laborCost).toBe(8 * 14000);
  expect(t.servicesSubtotal).toBe(134400);
});

it('prints days, DAY and the price per day on the PDF', async () => {
  await exportQuotationPdf(perDayQuotation(), project, null, null, [], { save: false });
  const text = render(<>{mockCaptured.element}</>).container.textContent ?? '';
  expect(text).toMatch(/PLC programming and testing5\.00DAY16,800\.0084,000\.00/);
  expect(text).toMatch(/Site commissioning3\.00DAY16,800\.0050,400\.00/);
});

it('prints days, day and the price per day in Excel', async () => {
  await exportQuotationXlsx(perDayQuotation(), project, null, null);
  const cells = await xlsxCells();
  expect(cells).toMatch(/PLC programming and testing\n5\n(day|DAY)\n16,?800/);
});
