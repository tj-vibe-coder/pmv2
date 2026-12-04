/**
 * 13th-month pay slip PDF. One A4 page per employee, holding two identical halves:
 * the employee's copy and the company's copy (signed by the employee as proof of payment).
 * Amounts are written as "PHP" because jsPDF's built-in fonts have no peso sign.
 */
import jsPDF from 'jspdf';
import type { ThirteenthMonthPayout } from '../types/Payroll';

const COMPANY = {
  name: 'IO Control Technologie OPC',
  address: 'B63, L7 Dynamism Jubilation Enclave, Santo Niño, City of Biñan, Laguna, Region IV-A (Calabarzon), 4024',
  tin: '697-029-976-00000',
  logo: '/logo-ioct.png',
};

const BRAND_BLUE: [number, number, number] = [44, 90, 160];
const GREY: [number, number, number] = [110, 110, 110];
const PAGE_W = 210;
const HALF_H = 148.5;
const MARGIN = 16;
const CONTENT_W = PAGE_W - MARGIN * 2;

export const pdfMoney = (n: number) =>
  `PHP ${(Number(n) || 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export const pdfDate = (iso: string) => {
  const d = new Date(`${String(iso || '').slice(0, 10)}T00:00:00`);
  return isNaN(d.getTime()) ? (iso || '—') : d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
};

async function loadLogo(): Promise<{ dataUrl: string; w: number; h: number } | null> {
  try {
    const { loadLogoTransparentBackground, IOCT_LOGO_PDF_WIDTH, IOCT_LOGO_PDF_HEIGHT } = await import('./logoUtils');
    const dataUrl = await loadLogoTransparentBackground(`${process.env.PUBLIC_URL || ''}${COMPANY.logo}`);
    return { dataUrl, w: IOCT_LOGO_PDF_WIDTH, h: IOCT_LOGO_PDF_HEIGHT };
  } catch {
    return null;
  }
}

function drawSlip(
  doc: jsPDF,
  p: ThirteenthMonthPayout,
  top: number,
  copyLabel: string,
  logo: { dataUrl: string; w: number; h: number } | null,
) {
  let y = top + 10;

  // Header: logo + company details, copy label on the right
  let textX = MARGIN;
  if (logo) {
    doc.addImage(logo.dataUrl, 'PNG', MARGIN, y, logo.w, logo.h);
    textX = MARGIN + logo.w + 4;
  }
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  doc.setTextColor(0, 0, 0);
  doc.text(COMPANY.name, textX, y + 3.5);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.5);
  doc.setTextColor(...GREY);
  const addrLines = doc.splitTextToSize(COMPANY.address, PAGE_W - MARGIN - textX - 30) as string[];
  addrLines.forEach((line, i) => doc.text(line, textX, y + 7.5 + i * 3.3));
  doc.text(`TIN ${COMPANY.tin}`, textX, y + 7.5 + addrLines.length * 3.3);
  doc.setFontSize(8);
  doc.text(copyLabel.toUpperCase(), PAGE_W - MARGIN, y + 3.5, { align: 'right' });
  y += Math.max(logo ? logo.h : 0, 7.5 + addrLines.length * 3.3) + 6;

  // Title
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(14);
  doc.setTextColor(...BRAND_BLUE);
  doc.text('13TH MONTH PAY SLIP', PAGE_W / 2, y, { align: 'center' });
  y += 5;
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(...GREY);
  doc.text(`For calendar year ${p.year}`, PAGE_W / 2, y, { align: 'center' });
  y += 7;

  // Employee details (two columns)
  const colW = CONTENT_W / 2;
  const field = (label: string, value: string, x: number, yy: number) => {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.setTextColor(...GREY);
    doc.text(label, x, yy);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    doc.setTextColor(0, 0, 0);
    doc.text(value || '—', x, yy + 4.5, { maxWidth: colW - 4 });
  };
  field('EMPLOYEE', p.employeeName, MARGIN, y);
  field('EMPLOYEE NO.', p.employeeNumber || '', MARGIN + colW, y);
  y += 11;
  field('DESIGNATION', p.designation || '', MARGIN, y);
  field('PAY DATE', pdfDate(p.payDate), MARGIN + colW, y);
  y += 11;

  // Computation box
  const rows: { label: string; value: string; bold?: boolean }[] = [];
  const estimated = (p.estimatedBasic ?? 0) > 0;
  if (p.basicEarned != null) {
    rows.push({
      label: estimated ? `Basic salary for ${p.year} (incl. estimate to Dec 31)` : `Basic salary earned in ${p.year}`,
      value: pdfMoney(p.basicEarned),
    });
  }
  if (p.computedAmount != null) {
    rows.push({ label: `13th month pay (basic salary ${estimated ? '' : 'earned '}÷ 12)`, value: pdfMoney(p.computedAmount) });
  }
  rows.push({ label: 'Amount paid', value: pdfMoney(p.amount), bold: true });

  const rowH = 6.5;
  const boxH = rows.length * rowH + 3;
  doc.setDrawColor(210, 210, 210);
  doc.setFillColor(245, 247, 250);
  doc.roundedRect(MARGIN, y, CONTENT_W, boxH, 1.5, 1.5, 'FD');
  let ry = y + 6;
  rows.forEach((r, i) => {
    if (r.bold && i > 0) {
      doc.setDrawColor(200, 200, 200);
      doc.line(MARGIN + 3, ry - 4.3, PAGE_W - MARGIN - 3, ry - 4.3);
    }
    doc.setFont('helvetica', r.bold ? 'bold' : 'normal');
    doc.setFontSize(r.bold ? 11 : 9.5);
    doc.setTextColor(...(r.bold ? BRAND_BLUE : [0, 0, 0] as [number, number, number]));
    doc.text(r.label, MARGIN + 4, ry);
    doc.text(r.value, PAGE_W - MARGIN - 4, ry, { align: 'right' });
    ry += rowH;
  });
  y += boxH + 5;

  doc.setTextColor(0, 0, 0);
  if (p.note) {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8.5);
    const noteLines = doc.splitTextToSize(`Note: ${p.note}`, CONTENT_W) as string[];
    doc.text(noteLines.slice(0, 2), MARGIN, y);
    y += Math.min(noteLines.length, 2) * 3.8 + 1.5;
  }
  doc.setFont('helvetica', 'italic');
  doc.setFontSize(8);
  doc.setTextColor(...GREY);
  doc.text('Paid under Presidential Decree No. 851 (13th Month Pay Law).', MARGIN, y);
  y += 6;

  // Acknowledgement + signature lines
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(0, 0, 0);
  doc.text(`I received the amount above in full as my 13th month pay for ${p.year}.`, MARGIN, y);
  const lineY = Math.min(y + 15, top + HALF_H - 12);
  const sigW = 85;
  const dateX = PAGE_W - MARGIN - 50;
  doc.setDrawColor(0, 0, 0);
  doc.line(MARGIN, lineY, MARGIN + sigW, lineY);
  doc.line(dateX, lineY, PAGE_W - MARGIN, lineY);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9);
  doc.text(p.employeeName || '', MARGIN + sigW / 2, lineY - 1.5, { align: 'center', maxWidth: sigW });
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.5);
  doc.setTextColor(...GREY);
  doc.text('Signature over printed name', MARGIN + sigW / 2, lineY + 3.5, { align: 'center' });
  doc.text('Date received', dateX + 25, lineY + 3.5, { align: 'center' });
}

/** One page per payout: employee's copy on top, company's copy below a cut line. */
export async function buildThirteenthMonthPayslipsPdf(payouts: ThirteenthMonthPayout[]): Promise<jsPDF> {
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const logo = await loadLogo();
  payouts.forEach((p, i) => {
    if (i > 0) doc.addPage();
    drawSlip(doc, p, 0, "Employee's copy", logo);
    doc.setDrawColor(170, 170, 170);
    doc.setLineDashPattern([2, 2], 0);
    doc.line(6, HALF_H, PAGE_W - 6, HALF_H);
    doc.setLineDashPattern([], 0);
    drawSlip(doc, p, HALF_H, "Company's copy", logo);
  });
  return doc;
}

export async function downloadThirteenthMonthPayslips(payouts: ThirteenthMonthPayout[], fileName: string): Promise<void> {
  const doc = await buildThirteenthMonthPayslipsPdf(payouts);
  doc.save(fileName);
}
