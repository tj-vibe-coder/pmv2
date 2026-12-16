// Detect whether a quotation PDF was issued by IOCT or ACTI, based on the
// letterhead text on page 1. Used by the legacy import flow to auto-pick
// which kind(s) to import without forcing the user to inspect each PDF.

import { loadPdfjs } from './pdfjsLoader';

export type PdfIssuer = 'IOCT' | 'ACTI' | 'unknown';

export async function detectIssuerFromPdf(file: File): Promise<PdfIssuer> {
  try {
    const pdfjs = await loadPdfjs();
    const buf = await file.arrayBuffer();
    const doc = await pdfjs.getDocument({ data: buf, disableFontFace: true }).promise;
    const page = await doc.getPage(1);
    const content = await page.getTextContent();
    // Concatenate the first ~30 text items — the letterhead is always at the very top.
    const items: Array<{ str: string }> = content.items.slice(0, 30) as any;
    const blob = items.map((i) => i.str).join(' ').toLowerCase();
    try { await doc.destroy(); } catch { /* ignore cleanup */ }
    if (blob.includes('io control technologie') || blob.includes('iocontroltech')) return 'IOCT';
    if (blob.includes('advance controle technologie') || blob.includes('acti')) return 'ACTI';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}
