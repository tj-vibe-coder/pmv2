import { Fragment } from 'react';
import { Document, Page, Text, View, Image, StyleSheet, Font, pdf } from '@react-pdf/renderer';
import { saveAs } from 'file-saver';
import { format } from 'date-fns';
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import type { Client, ComponentLine, Project, QuotationAnnex, QuotationKind, Quotation, SalesContact } from '../../types/Quotation';
import { resolveContact } from '../../types/Client';
import {
  computeTotals, lineGeneralTotal, componentLineTotal, componentSellingUnit, importRatesOf, serviceLineAmount, PHP, NUM,
  formatDiscountPct,
} from './calc';
import { DEFAULT_EXCLUSIONS, DEFAULT_SCOPE_OF_WORK, defaultAfterSalesText, defaultHandoverText, handoverPrinted, defaultBasisOfProposal, defaultTaxStatusTerm, DEFAULT_WARRANTY_EXCLUSION, deliveryTextWithInstallation, hasEngineeringServices } from './defaultTerms';
import { quotationExportRefNo } from './codes';
import { quotationPdfScale, COMPACT_FIT_SCALES, type QuotationPdfLayout } from './quotationPdfLayout';
import { subheaderBefore } from './subheaders';
import { componentExportDetails } from './componentExportDetails';
import {
  BUDGETARY_PARAGRAPH, DEFAULT_COVER_LETTER_BODY, annexFileKind, annexListLines, coverLetterBodyWithAnnexes,
  coverLetterParagraphs, coverLetterPriceText, coverLetterScopeSentence, coverLetterValidUntil, defaultCoverLetterSubject, shortDeliveryText,
} from './coverLetter';

// Keep words whole — react-pdf hyphenates by default ("trans-port"), which
// reads badly in item descriptions. Registered on first export rather than at
// import, so tests that mock @react-pdf/renderer without `Font` still load.
let hyphenationDisabled = false;
function disableHyphenation() {
  if (hyphenationDisabled) return;
  Font?.registerHyphenationCallback?.((word) => [word]);
  hyphenationDisabled = true;
}

// ─── Font ────────────────────────────────────────────────────────────────────
// Quotations print in Source Sans 3 (Adobe, SIL Open Font License — licence in
// public/fonts/source-sans-3/LICENSE.md). The TTFs are served from /fonts and
// react-pdf embeds only the letters used. 600 resolves to Bold.
export const PDF_FONT = 'Source Sans 3';
const FONT_DIR = '/fonts/source-sans-3/';
function fontUrl(file: string): string {
  return typeof window !== 'undefined' ? `${window.location.origin}${FONT_DIR}${file}` : `${FONT_DIR}${file}`;
}
let fontsRegistered = false;
function registerPdfFonts() {
  if (fontsRegistered) return;
  Font?.register?.({
    family: PDF_FONT,
    fonts: [
      { src: fontUrl('SourceSans3-Regular.ttf'), fontWeight: 400 },
      { src: fontUrl('SourceSans3-Bold.ttf'), fontWeight: 700 },
      { src: fontUrl('SourceSans3-It.ttf'), fontWeight: 400, fontStyle: 'italic' },
      { src: fontUrl('SourceSans3-BoldIt.ttf'), fontWeight: 700, fontStyle: 'italic' },
    ],
  });
  fontsRegistered = true;
}

// "Page N" is stamped after rendering (pdf-lib); use the same font there.
// Falls back to Helvetica if the font file can't be fetched (e.g. in tests).
async function embedStampFont(pdfDoc: PDFDocument): Promise<PDFFont> {
  try {
    const res = await fetch(fontUrl('SourceSans3-Regular.ttf'));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    pdfDoc.registerFontkit(fontkit);
    return await pdfDoc.embedFont(await res.arrayBuffer(), { subset: true });
  } catch {
    return pdfDoc.embedFont(StandardFonts.Helvetica);
  }
}

// Section titles carry minPresenceAhead={70} and table header rows {40}, so a
// title + column header never sit alone at the bottom of a page — they move to
// the next page with at least the first item row. Terms sub-headings carry
// {28}, so "Delivery" etc. never end a page without their first lines.

// ─── Branding ────────────────────────────────────────────────────────────────
const PRIMARY = '#2c5aa0';
const TEXT = '#222';
// Email addresses in the plain (IOCT) format — standard hyperlink blue.
const EMAIL_BLUE = '#0563c1';
const TEXT_LIGHT = '#666';
const SECTION_BG = '#EAF0F8';
const BORDER = '#999';

const ISSUER_INFO = {
  IOCT: {
    name: 'IO Control Technologie OPC',
    addressLines: [
      'B63, L7 Dynamism Jubilation Enclave,',
      'Santo Niño, City of Biñan, Laguna,',
      'Region IV-A (Calabarzon), 4024',
    ],
    tin: 'TIN: 697-029-976-00000',
    // Icon-only mark (no "IO Control Technologie" wordmark). Wordmark version is at /logo-ioct.png.
    logo: '/logo-ioct-only-tight.png', // icon cropped to the mark (no white padding)
    footer: 'IO Control Technologie, OPC',
  },
  ACTI: {
    name: 'Advance Controle Technologie Inc.',
    addressLines: [
      'Blk. 13 Lot 5, Mindanao Ave.,',
      'Gavino Maderan, General Mariano Alvarez,',
      'Cavite 4117, Philippines',
    ],
    tin: '',
    logo: '/logo-acti.png',
    footer: 'Advance Controle Technologie, Inc.',
  },
};

// Resolve PDF signature-block details for the named signatory from the
// salesContacts list (single source of truth — `src/data/quotationClients.ts`).
// Returns the formal title, phone, and email when the name matches. Custom
// (free-text) names that aren't in salesContacts return null and the PDF just
// renders the name on its own.
// When the quotation is issued under ACTI, prefer each contact's
// actiPosition/actiEmail (their designation under the ACTI partnership),
// falling back to the IOCT position/email when no ACTI override is set.
// Exact (case-insensitive) name match first, then first+last name, so a
// typed "Reuel Rivera" still resolves to the "Reuel Joshua Rivera" contact.
export function findSalesContact(
  name: string | undefined,
  salesContacts: SalesContact[],
): SalesContact | undefined {
  const norm = (v: string | undefined) => (v || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const firstLast = (v: string | undefined) => {
    const parts = norm(v).split(' ').filter(Boolean);
    return parts.length ? `${parts[0]} ${parts[parts.length - 1]}` : '';
  };
  const key = norm(name);
  if (!key) return undefined;
  const exact = salesContacts.find((c) => norm(c.name) === key);
  if (exact) return exact;
  const fl = firstLast(name);
  return salesContacts.find((c) => firstLast(c.name) === fl);
}

function lookupStaff(
  name: string | undefined,
  salesContacts: SalesContact[],
  kind: QuotationKind,
): { title: string; phone: string; email: string } | null {
  if (!name) return null;
  const match = findSalesContact(name, salesContacts);
  if (!match) return null;
  const isActi = kind === 'ACTI';
  return {
    title: (isActi ? match.actiPosition : undefined) || match.position || '',
    phone: match.phone || '',
    email: (isActi ? match.actiEmail : undefined) || match.email || '',
  };
}

// ─── Helpers ─────────────────────────────────────────────────────────────────
const ONES = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

function numToWords(n: number): string {
  if (n < 20) return ONES[n];
  if (n < 100) return TENS[Math.floor(n / 10)] + (n % 10 ? '-' + ONES[n % 10] : '');
  return String(n);
}

function firstName(fullName: string | undefined): string {
  if (!fullName) return '';
  return fullName.trim().split(/\s+/)[0];
}

function honorific(gender: string | undefined): string {
  return gender === 'M' ? 'Sir' : gender === 'F' ? "Ma'am" : 'Sir/Ma\'am';
}

function groupedLotDisplayIndex(rowCount: number): number {
  return Math.max(0, Math.floor((rowCount - 1) / 2));
}

// Source Sans 3 Regular advance widths, 1/1000 em (read from the TTF) — enough
// to measure the ref no. / date / validity strings so the plain-format title
// can be sized to span exactly from the start of "Ref No." to the end of the
// longest value.
const FONT_UPPER = [544, 588, 571, 615, 527, 494, 617, 652, 263, 480, 579, 486, 727, 647, 664, 566, 664, 569, 534, 536, 645, 515, 786, 513, 476, 539];
const FONT_LOWER = [504, 553, 456, 555, 496, 292, 504, 544, 246, 247, 495, 255, 829, 547, 542, 555, 555, 347, 419, 338, 544, 467, 719, 446, 467, 425];
function pdfTextWidth(text: string, size: number): number {
  let units = 0;
  for (const ch of text) {
    const c = ch.charCodeAt(0);
    if (c >= 65 && c <= 90) units += FONT_UPPER[c - 65];
    else if (c >= 97 && c <= 122) units += FONT_LOWER[c - 97];
    else if (c >= 48 && c <= 57) units += 497;
    else if (ch === '-') units += 311;
    else if (ch === ' ') units += 200;
    else if (ch === '.' || ch === ',' || ch === ':') units += 249;
    else if (ch === '/') units += 350;
    else units += 500;
  }
  return (units / 1000) * size;
}
// "QUOTATION" in Source Sans 3 Bold is 5.368 em wide.
const QUOTATION_BOLD_EM = 5.368;

function quotationDate(value: string | undefined): Date {
  const dateOnly = (value || format(new Date(), 'yyyy-MM-dd')).slice(0, 10);
  return new Date(`${dateOnly}T00:00:00`);
}

// ─── Styles ──────────────────────────────────────────────────────────────────
// Autocompact: short quotations (few item rows) render with a lot of empty
// vertical space, which can still push the Terms/Signatures block onto a
// second page depending on how long the terms text is. `buildStyles(scale)`
// scales font sizes, paddings, and margins down uniformly so the whole
// document is more likely to fit on a single A4 page. `compactionScale()`
// below picks the scale tier from the item-row count; 1 = no compaction.
function buildStyles(scale: number, plain = false) {
  // Round to 2dp so react-pdf gets clean numbers, not float noise.
  const s = (n: number) => Math.round(n * scale * 100) / 100;

  const base = {
    page: {
      paddingTop: s(36), paddingBottom: s(50), paddingHorizontal: s(36),
      fontSize: s(9), fontFamily: PDF_FONT, color: TEXT, lineHeight: 1.3,
    },

    // Header
    header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: s(12) },
    headerLeft: { width: '55%' },
    logo: { width: s(64), height: s(64), objectFit: 'contain', marginBottom: 0 },
    brandName: { color: PRIMARY, fontSize: s(11), fontWeight: 700, marginBottom: 1 },
    brandLine: { fontSize: s(8.5), color: TEXT, lineHeight: 1.3 },
    headerRight: { width: '45%', alignItems: 'flex-end' },
    qTitle: { fontSize: s(24), fontWeight: 700, color: TEXT, marginBottom: s(14), letterSpacing: 1, lineHeight: 1 },
    metaRow: { flexDirection: 'row', fontSize: s(9), marginBottom: 2 },
    metaLabel: { width: s(56), fontWeight: 700, textAlign: 'right', marginRight: 6, color: TEXT_LIGHT },
    metaValue: { minWidth: s(110), textAlign: 'left' },

    // Recipient + project
    recipient: { marginBottom: s(12), marginTop: s(4) },
    recipientName: { fontSize: s(10), fontWeight: 700, marginBottom: 1 },
    recipientLine: { fontSize: s(9) },

    projectRow: { flexDirection: 'row', marginBottom: 2 },
    projectLabel: { fontSize: s(9.5), fontWeight: 700, color: PRIMARY, width: s(56) },
    projectName: { fontSize: s(9.5), color: PRIMARY, fontWeight: 700, flex: 1 },
    projectBlock: { marginBottom: s(10) },

    greeting: { fontSize: s(9), marginBottom: s(4) },
    intro: { fontSize: s(9), marginBottom: s(8) },

    // Section bars — solid PRIMARY fill, white text
    sectionBar: {
      backgroundColor: PRIMARY, color: 'white', fontWeight: 700,
      fontSize: s(9), padding: `${s(2)} ${s(8)}`, marginTop: s(8),
    },
    // Dark-gray variant used for the "Optional Items" header, to visually set it
    // apart from the contract (navy) sections.
    sectionBarGray: {
      backgroundColor: '#4a4f57', color: 'white', fontWeight: 700,
      fontSize: s(9), padding: `${s(2)} ${s(8)}`, marginTop: s(8),
    },
    // Summary label — same solid PRIMARY treatment
    summaryBar: {
      backgroundColor: PRIMARY, color: 'white', fontWeight: 700,
      fontSize: s(9.5), padding: `${s(2)} ${s(8)}`,
    },
    // Section-header row inside a table (BOM sub-heading) — a plain tinted bar
    // spanning the full row, no item number / qty / price columns.
    trHeader: {
      flexDirection: 'row',
      backgroundColor: SECTION_BG,
      borderTop: `0.5pt solid ${BORDER}`,
      borderBottom: `0.5pt solid ${BORDER}`,
      padding: `${s(3)} ${s(8)}`,
    },
    cHeaderLabel: { fontSize: s(8.5), fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.3, color: PRIMARY },
    // Child (second-level) header — same tinted bar, indented and lighter so
    // it reads as nested under a preceding trHeader bar.
    trChildHeader: {
      flexDirection: 'row',
      backgroundColor: SECTION_BG,
      borderBottom: `0.5pt solid ${BORDER}`,
      padding: `${s(2.5)} ${s(8)}`,
      paddingLeft: s(20),
    },
    cChildHeaderLabel: { fontSize: s(8), fontWeight: 600, fontStyle: 'italic', color: '#4f7bc8' },

    // Table — clean, no cell borders
    tableWrap: {},
    th: {
      flexDirection: 'row', backgroundColor: SECTION_BG,
      borderBottom: `0.5pt solid ${BORDER}`,
      fontWeight: 700, fontSize: s(8.5),
    },
    tr: {
      flexDirection: 'row',
      fontSize: s(8.5),
    },
    inlineSubheader: {
      backgroundColor: SECTION_BG, color: PRIMARY, fontWeight: 700,
      fontSize: s(8), padding: `${s(2)} ${s(8)}`,
    },
    // Sub-total band — tinted like the table header so the money row stands
    // out from plain item rows without competing with the navy section bars.
    trSub: {
      flexDirection: 'row',
      justifyContent: 'flex-end',
      padding: `${s(3)} ${s(6)}`, fontSize: s(8.5),
      backgroundColor: SECTION_BG,
      borderTop: `0.5pt solid ${BORDER}`,
    },

    cItem: { width: '10%', paddingLeft: s(4), paddingVertical: s(2) },
    cDesc: { width: '48%', paddingLeft: s(8), paddingRight: s(2), paddingVertical: s(2) },
    // Muted brand/part-number sub-line under the item name.
    cDescSub: { fontSize: s(7.5), color: TEXT_LIGHT, marginTop: 1 },
    cQty: { width: '8%', paddingVertical: s(2), textAlign: 'center' },
    cUom: { width: '8%', paddingVertical: s(2), textAlign: 'center' },
    cUnit: { width: '13%', paddingRight: s(4), paddingVertical: s(2), textAlign: 'right' },
    cTotal: { width: '13%', paddingRight: s(4), paddingVertical: s(2), textAlign: 'right' },

    // Summary
    summaryBlock: { marginTop: s(4) },
    sumWrap: {},
    sumTh: {
      flexDirection: 'row', backgroundColor: SECTION_BG, color: TEXT,
      borderBottom: `0.5pt solid ${BORDER}`,
      fontWeight: 700, fontSize: s(9),
    },
    sumRow: {
      flexDirection: 'row',
      fontSize: s(9),
    },
    sumItem: { flex: 1, paddingLeft: s(6), paddingVertical: s(2) },
    sumQty: { width: '10%', paddingVertical: s(2), textAlign: 'center' },
    sumUom: { width: '10%', paddingVertical: s(2), textAlign: 'center' },
    sumPrice: { width: '20%', paddingRight: s(6), paddingVertical: s(2), textAlign: 'right' },
    sumFooterRow: {
      flexDirection: 'row', justifyContent: 'flex-end', padding: `${s(3)} ${s(6)}`, fontSize: s(9.5),
    },
    sumTotalRow: {
      borderTop: `0.5pt solid ${BORDER}`,
    },
    sumFooterLabel: { fontWeight: 700, marginRight: s(16) },
    sumFooterValue: { fontWeight: 700, width: '20%', textAlign: 'right' },

    // Terms
    terms: { marginTop: s(14) },
    termsTitle: { fontWeight: 700, fontSize: s(10), marginBottom: s(4) },
    termSubtitle: { fontWeight: 700, marginTop: s(8), marginBottom: s(2), fontSize: s(9) },
    termText: { fontSize: s(8.5), lineHeight: 1.4, marginTop: 1 },

    // Closing
    closing: { marginTop: s(14), fontSize: s(9) },

    // Signatures
    signatures: { flexDirection: 'row', marginTop: s(18), gap: s(32) },
    sigBlock: { flex: 1 },
    sigHeader: { fontWeight: 700, fontSize: s(9.5), marginBottom: s(30) },
    sigName: { fontSize: s(9), fontWeight: 700 },
    sigSub: { fontSize: s(8.5) },
    sigEmail: { fontSize: s(8.5), color: PRIMARY, textDecoration: 'underline', marginTop: 1 },

    // Footer
    footerRule: {
      position: 'absolute', bottom: 40, left: 36, right: 36,
      borderTop: `0.5pt solid ${BORDER}`,
    },
    footerLeft: {
      position: 'absolute', bottom: 27, left: 36, width: 210,
      fontSize: 8.5, color: TEXT, textAlign: 'left',
    },
    footerCenter: {
      position: 'absolute', bottom: 27, left: 36, right: 36,
      fontSize: 8.5, color: TEXT, textAlign: 'center',
    },
    // Wrappers for the sub-total / grand-total amounts. In the navy (ACTI)
    // style the whole band is tinted; in the plain (IOCT) style only the
    // label + amount carry a top rule, like a hand-ruled total line.
    subInner: { flexDirection: 'row' },
    // Non-last member of a grouped LOT — no rule until the group ends.
    trGroupCont: {},
    sumTotalInner: { flexDirection: 'row' },
    // Plain-format heading rows (see headingRow in QuotationDoc).
    trHeadingFill: {},
    cSubLabel: {},
    emailText: {},
    bulletRow: {}, bulletMark: {}, bulletText: {},
  } as const;

  if (!plain) return StyleSheet.create(base);

  // ─── IOCT plain style ──────────────────────────────────────────────────────
  // Monochrome document: bold black section titles (no colour bars), light
  // gray table header, thin rules between item rows, totals ruled only under
  // the amount columns, no footer rule. Matches the PCS2612150 Lear/Ebecor
  // proposal TJ uses as the reference format.
  const BOX = '#808080';
  // Column divider on each cell. Rows overlap by ROW_OVERLAP so the per-row
  // segments run into each other — butt-ended segments that merely touch show
  // hairline seams in PDF viewers. Widths must be in pt: react-pdf rounds a
  // px border to a whole number (the old "0.75px" printed at 1 pt, and
  // anything under 0.5px vanishes). 0.5 pt = half the old line (TJ, 2026-12-14).
  const LINE_W = 0.5;
  const colRule = `${LINE_W}pt solid ${BOX}`;
  const ROW_OVERLAP = 0.6;
  const HEAD_BG = '#d9d9d9';
  const sectionTitle = {
    color: TEXT, fontWeight: 700, fontSize: s(10),
    marginTop: s(10), marginBottom: s(3), padding: 0, backgroundColor: undefined,
  };
  return StyleSheet.create({
    ...base,
    logo: { width: s(46), height: s(28.3), objectFit: 'contain', marginBottom: s(3) },
    brandName: { fontSize: s(9), fontWeight: 700, color: TEXT, marginBottom: 0 },
    brandLine: { fontSize: s(9), color: TEXT, lineHeight: 1.3 },
    headerRight: { width: '45%', alignItems: 'flex-end' },
    qTitle: { fontSize: s(16), fontWeight: 700, color: TEXT, marginBottom: s(6), lineHeight: 1 },
    metaRow: { flexDirection: 'row', fontSize: s(9), marginBottom: 1 },
    metaLabel: { width: s(56), textAlign: 'left', color: TEXT },
    metaValue: { width: s(110), textAlign: 'left' },

    recipient: { marginBottom: s(8), marginTop: s(2) },
    recipientName: { fontSize: s(9), fontWeight: 700 },
    recipientLine: { fontSize: s(9) },

    projectRow: { flexDirection: 'row', marginBottom: 1 },
    projectLabel: { fontSize: s(9), fontWeight: 700, color: TEXT, width: s(70) },
    projectName: { fontSize: s(9), fontWeight: 700, color: TEXT, flex: 1 },
    projectBlock: { marginBottom: s(10) },

    sectionBar: sectionTitle,
    sectionBarGray: sectionTitle,
    summaryBar: { ...sectionTitle, marginTop: 0 },

    trHeader: {
      flexDirection: 'row', padding: `${s(3)} ${s(6)}`,
    },
    cHeaderLabel: { fontSize: s(8.5), fontWeight: 700, color: TEXT },
    trChildHeader: {
      flexDirection: 'row', padding: `${s(2.5)} ${s(6)}`, paddingLeft: s(18),
    },
    cChildHeaderLabel: { fontSize: s(8.5), fontStyle: 'italic', color: TEXT },
    // Heading rows are cell rows (column lines continue). A header is bold
    // text only — no shading (TJ, 2026-12-15).
    trHeadingFill: {},
    cSubLabel: { fontSize: s(8.5), fontWeight: 700, color: TEXT },

    th: { flexDirection: 'row', backgroundColor: HEAD_BG, fontSize: s(9), fontWeight: 700, borderTop: colRule },
    // One box around each item table (header + all deliverables) — no rules
    // between individual items. The box sides are drawn by the first / last
    // cell of every row (not the wrapper), so at a page break they stop at the
    // last row on the page instead of running down into the empty space; the
    // wrapper only closes the bottom after the last row.
    tableWrap: { borderBottom: colRule },
    sumWrap: { borderBottom: colRule },
    tr: { flexDirection: 'row', fontSize: s(9), marginTop: -ROW_OVERLAP },
    trGroupCont: {},
    inlineSubheader: {
      color: TEXT, fontWeight: 700, fontSize: s(8.5), padding: `${s(3)} ${s(4)} ${s(1)}`,
    },
    trSub: { flexDirection: 'row', justifyContent: 'flex-end', fontSize: s(9), marginTop: s(2) },
    subInner: {
      flexDirection: 'row', width: '35%', justifyContent: 'space-between',
      padding: `${s(3)} ${s(4)}`,
    },

    cItem: { width: '10%', paddingLeft: s(4), paddingTop: s(3) + ROW_OVERLAP, paddingBottom: s(3), borderLeft: colRule, borderRight: colRule },
    cDesc: { width: '48%', paddingLeft: s(6), paddingRight: s(4), paddingTop: s(3) + ROW_OVERLAP, paddingBottom: s(3), borderRight: colRule },
    cQty: { width: '8%', paddingTop: s(3) + ROW_OVERLAP, paddingBottom: s(3), textAlign: 'center', borderRight: colRule },
    cUom: { width: '8%', paddingTop: s(3) + ROW_OVERLAP, paddingBottom: s(3), textAlign: 'center', borderRight: colRule },
    cUnit: { width: '13%', paddingRight: s(4), paddingTop: s(3) + ROW_OVERLAP, paddingBottom: s(3), textAlign: 'right', borderRight: colRule },
    cTotal: { width: '13%', paddingRight: s(4), paddingTop: s(3) + ROW_OVERLAP, paddingBottom: s(3), textAlign: 'right', borderRight: colRule },

    summaryBlock: { marginTop: s(10) },
    sumTh: { flexDirection: 'row', backgroundColor: HEAD_BG, color: TEXT, fontSize: s(9), fontWeight: 700, borderTop: colRule },
    sumRow: { flexDirection: 'row', fontSize: s(9), marginTop: -ROW_OVERLAP },
    sumItem: { flex: 1, paddingLeft: s(4), paddingTop: s(3) + ROW_OVERLAP, paddingBottom: s(3), borderLeft: colRule, borderRight: colRule },
    sumQty: { width: '10%', paddingTop: s(3) + ROW_OVERLAP, paddingBottom: s(3), textAlign: 'center', borderRight: colRule },
    sumUom: { width: '10%', paddingTop: s(3) + ROW_OVERLAP, paddingBottom: s(3), textAlign: 'center', borderRight: colRule },
    sumPrice: { width: '20%', paddingRight: s(4), paddingTop: s(3) + ROW_OVERLAP, paddingBottom: s(3), textAlign: 'right', borderRight: colRule },
    sumFooterRow: { flexDirection: 'row', justifyContent: 'flex-end', padding: `${s(3)} ${s(4)}`, fontSize: s(9) },
    sumTotalRow: { padding: 0, marginTop: s(2) },
    sumTotalInner: {
      flexDirection: 'row', justifyContent: 'flex-end',
      padding: `${s(3)} ${s(4)}`,
    },
    sumFooterLabel: { marginRight: s(16) },
    sumFooterValue: { width: s(110), textAlign: 'right' },

    terms: { marginTop: s(12) },
    termsTitle: { fontWeight: 700, fontSize: s(12), marginBottom: s(2) },
    termSubtitle: { fontWeight: 700, marginTop: s(6), marginBottom: s(1), fontSize: s(10) },
    termText: { fontSize: s(8.5), lineHeight: 1.35 },
    bulletRow: { flexDirection: 'row', fontSize: s(8.5), marginBottom: s(1) },
    bulletMark: { width: s(10), paddingLeft: s(2) },
    bulletText: { flex: 1 },

    closing: { marginTop: s(10), fontSize: s(9) },
    signatures: { flexDirection: 'row', marginTop: s(12), gap: s(32) },
    sigHeader: { fontSize: s(9), marginBottom: s(32) },
    sigName: { fontSize: s(9) },
    sigSub: { fontSize: s(9) },
    sigEmail: { fontSize: s(9), color: EMAIL_BLUE, marginTop: 0 },
    emailText: { color: EMAIL_BLUE },

    footerRule: { display: 'none' },
  });
}

// Component description cell: item name as the main line, brand + part number
// as a muted sub-line underneath (reads like a hand-written spec sheet, not a
// dash-joined string).
function ComponentDesc({ l, styles, hidePartNumbers }: { l: ComponentLine; styles: ReturnType<typeof buildStyles>; hidePartNumbers: boolean }) {
  const sub = componentExportDetails(l, hidePartNumbers);
  return (
    <View style={styles.cDesc}>
      <Text>{l.description || ''}</Text>
      {sub ? <Text style={styles.cDescSub}>{sub}</Text> : null}
    </View>
  );
}


// ─── Cover letter (optional page 1, IOCT and ACTI) ─────────────────────────
// A letter in front of the quotation: letterhead, the quote's reference block
// (client on the left, our contact + quote no. / date / valid until on the
// right), subject, salutation, the letter text, and signatures. Fixed sizes —
// it never shrinks with the compact layout. See Quotation.coverLetter.
// Cover letter rules: same fine 0.5 pt line as the quotation tables (pt, not
// px — react-pdf rounds px borders to whole numbers).
const COVER_RULE = '0.5pt solid #808080';
const coverStyles = StyleSheet.create({
  page: { paddingTop: 30, paddingBottom: 92, paddingHorizontal: 42, fontSize: 9.5, fontFamily: PDF_FONT, color: TEXT, lineHeight: 1.35 },
  // Full logo (mark + "IO Control Technologie OPC"), 1024×699.
  logo: { width: 96, height: 65.5, objectFit: 'contain' },
  // ACTI's mark (729×450) has no company name, so the name prints under it.
  logoActi: { width: 76, height: 47, objectFit: 'contain' },
  logoName: { fontSize: 10.5, fontWeight: 700, marginTop: 5 },
  title: { fontSize: 11.5, fontWeight: 700, marginTop: 22, paddingBottom: 3, borderBottom: COVER_RULE, marginBottom: 2 },
  refRow: { flexDirection: 'row', justifyContent: 'space-between', paddingBottom: 6, borderBottom: COVER_RULE },
  left: { width: '52%', paddingTop: 2 },
  right: { width: '44%', paddingTop: 2 },
  bold: { fontWeight: 700 },
  gap: { marginTop: 10 },
  kv: { flexDirection: 'row' },
  k: { width: 66 },
  v: { flex: 1 },
  email: { color: EMAIL_BLUE },
  subject: { fontWeight: 700, marginBottom: 12 },
  salutation: { marginBottom: 10 },
  para: { marginBottom: 9 },
  firstLine: { textIndent: 36 },
  annexRow: { flexDirection: 'row', paddingLeft: 30 },
  // The offer's main points: label column + value, indented like the list.
  offerRow: { flexDirection: 'row', paddingLeft: 30, marginBottom: 1.5 },
  offerKey: { width: 96, fontWeight: 700 },
  offerValue: { flex: 1 },
  annexMark: { width: 44 },
  annexText: { flex: 1 },
  closing: { marginTop: 6 },
  sigRow: { flexDirection: 'row', marginTop: 42 },
  sigBlock: { width: '50%' },
  footer: { position: 'absolute', bottom: 28, left: 42, width: 440, fontSize: 7.5, color: TEXT, lineHeight: 1.3 },
  footerName: { fontWeight: 700 },
});

// "Mr. Santos" / "Ms. Reyes" from the contact's gender and last name; the
// full name when gender isn't set.
function coverSalutationName(name: string | undefined, gender: string | undefined): string {
  const parts = (name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'Sir/Madam';
  const last = parts[parts.length - 1];
  if (gender === 'M') return `Mr. ${last}`;
  if (gender === 'F') return `Ms. ${last}`;
  return parts.join(' ');
}

// Letter lines like "(i) Price Schedule" print as an indented list.
const ANNEX_LINE = /^\(([ivxlc]+|[a-z]|\d+)\)\s+(.*)$/i;


function CoverLetterPage({ quotation, project, recipient, salesContacts, refNo, dateSent }: {
  quotation: Quotation; project: Project; recipient: Client | null; salesContacts: SalesContact[];
  refNo: string; dateSent: Date;
}) {
  const issuer = ISSUER_INFO[quotation.kind];
  // IOCT: full logo with the company name. ACTI: its mark + the name as text.
  const isIoct = quotation.kind === 'IOCT';
  const logoPath = isIoct ? '/logo-ioct.png' : issuer.logo;
  const logoUrl = typeof window !== 'undefined' ? `${window.location.origin}${logoPath}` : logoPath;
  const cl = quotation.coverLetter ?? {};
  const contact = resolveContact(recipient, quotation.contactId);
  const prepName = quotation.preparedBy || '';
  const staff = lookupStaff(prepName, salesContacts, quotation.kind);
  const prepTitle = quotation.preparedByTitle?.trim() || staff?.title || '';
  const authName = (quotation.authorizedBy || '').trim();
  const showAuth = !!cl.showAuthorizedBy && !!authName && authName.toLowerCase() !== prepName.trim().toLowerCase();
  const authTitle = lookupStaff(authName, salesContacts, quotation.kind)?.title || '';
  const subject = cl.subject?.trim() || defaultCoverLetterSubject(project.name, !!cl.budgetary);
  const body = coverLetterBody(quotation);
  const paragraphs = coverLetterParagraphs(body);
  const validUntil = coverLetterValidUntil(dateSent, quotation.validityDays);
  // After the opening paragraph: what the proposal covers, then its main
  // points (price, delivery, installation, payment, warranty) in a short
  // two-column list, so the reader has the offer without opening the tables.
  const hasSupply = quotation.components.some((l) => !l.optional && !l.isHeader && !l.isChildHeader);
  const hasServices = hasEngineeringServices(quotation);
  const scopeSentence = coverLetterScopeSentence(project.name, {
    supply: hasSupply, services: hasServices, general: quotation.generalReqts.length > 0,
  }) ?? 'The main points of our offer are:';
  const installLead = (quotation.installationLeadTime ?? '').trim();
  const offerRows: [string, string][] = [];
  if (!cl.hidePrice) {
    offerRows.push([
      cl.budgetary ? 'Budgetary price' : 'Total price',
      coverLetterPriceText(PHP(computeTotals(quotation).grandTotal), !!quotation.nonVat, quotation.vatPct),
    ]);
  }
  if (hasSupply) offerRows.push(['Delivery', shortDeliveryText(deliveryTextWithInstallation(quotation).split('\n')[0])]);
  if (hasServices && installLead) {
    offerRows.push(['Installation', /^installation\b/i.test(installLead)
      ? installLead.replace(/\.\s*$/, '')
      : `${installLead}, from delivery of materials to site and site readiness`]);
  }
  if (quotation.paymentTerms?.trim()) offerRows.push(['Payment terms', quotation.paymentTerms.trim().replace(/\.\s*$/, '')]);
  if (quotation.warrantyMonths > 0) offerRows.push(['Warranty', `${quotation.warrantyMonths} months from project completion and acceptance`]);
  const offerBlock = offerRows.length ? (
    <View style={coverStyles.para} wrap={false}>
      <Text style={{ marginBottom: 4 }}>{scopeSentence}</Text>
      {offerRows.map(([k, v]) => (
        <View key={k} style={coverStyles.offerRow}>
          <Text style={coverStyles.offerKey}>{k}</Text>
          <Text style={coverStyles.offerValue}>{v}</Text>
        </View>
      ))}
    </View>
  ) : null;
  const kv = (k: string, v: string | undefined, email = false) => v ? (
    <View style={coverStyles.kv}>
      <Text style={coverStyles.k}>{k}</Text>
      <Text style={email ? [coverStyles.v, coverStyles.email] : coverStyles.v}>{v}</Text>
    </View>
  ) : null;
  const line = (text: string, key: number, first: boolean) => {
    const annex = text.match(ANNEX_LINE);
    if (annex) {
      return (
        <View key={key} style={coverStyles.annexRow}>
          <Text style={coverStyles.annexMark}>({annex[1]})</Text>
          <Text style={coverStyles.annexText}>{annex[2]}</Text>
        </View>
      );
    }
    return <Text key={key} style={first ? coverStyles.firstLine : undefined}>{text}</Text>;
  };
  return (
    <Page size="A4" style={coverStyles.page}>
      {/* Company details sit in the footer, as on a corporate letter. */}
      <View style={coverStyles.footer} fixed>
        <Text style={coverStyles.footerName}>{issuer.name}</Text>
        <Text>{issuer.addressLines.join(' ')}</Text>
        {issuer.tin && <Text>{issuer.tin}</Text>}
      </View>
      {/* No tagline on the letter (TJ, 2026-12-16). */}
      {/* eslint-disable-next-line jsx-a11y/alt-text */}
      <Image src={logoUrl} style={isIoct ? coverStyles.logo : coverStyles.logoActi} />
      {!isIoct && <Text style={coverStyles.logoName}>{issuer.name}</Text>}

      <Text style={coverStyles.title}>Quotation: {refNo}</Text>
      <View style={coverStyles.refRow}>
        <View style={coverStyles.left}>
          <Text style={coverStyles.bold}>{(recipient?.name ?? '—').toUpperCase()}</Text>
          {recipient?.address && <Text style={coverStyles.gap}>{recipient.address}</Text>}
          {contact?.name && (
            <View style={coverStyles.gap}>
              <Text>Attn. {contact.name}</Text>
              {contact.position && <Text>{contact.position}</Text>}
              {contact.phone && <Text>Phone {contact.phone}</Text>}
              {contact.email && <Text>E-mail <Text style={coverStyles.email}>{contact.email}</Text></Text>}
            </View>
          )}
        </View>
        <View style={coverStyles.right}>
          {kv('Name', prepName)}
          {kv('Position', prepTitle)}
          {kv('Mobile', staff?.phone)}
          {kv('E-mail', staff?.email, true)}
          {kv('Quote No.', refNo)}
          {kv('Date', format(dateSent, 'd MMMM yyyy'))}
          {kv('Valid until', format(validUntil, 'd MMMM yyyy'))}
        </View>
      </View>

      <View style={{ height: 18 }} />

      <Text style={coverStyles.subject}>{subject}</Text>
      <Text style={coverStyles.salutation}>Dear {coverSalutationName(contact?.name, contact?.gender)},</Text>
      {paragraphs.map((lines, i) => (
        <Fragment key={i}>
          <View style={coverStyles.para}>
            {lines.map((text, j) => line(text, j, i === 0 && j === 0))}
          </View>
          {i === 0 && offerBlock}
        </Fragment>
      ))}
      {cl.budgetary && <Text style={coverStyles.para}>{BUDGETARY_PARAGRAPH}</Text>}

      <View wrap={false}>
        <Text style={coverStyles.closing}>Yours sincerely,</Text>
        <Text>For {issuer.name}</Text>
        {/* Room to sign above each name; no printed signature line. */}
        <View style={coverStyles.sigRow}>
          <View style={coverStyles.sigBlock}>
            <Text>{prepName || issuer.name}</Text>
            {prepTitle && <Text>{prepTitle}</Text>}
          </View>
          {showAuth && (
            <View style={coverStyles.sigBlock}>
              <Text>{authName}</Text>
              {authTitle && <Text>{authTitle}</Text>}
            </View>
          )}
        </View>
      </View>
    </Page>
  );
}

// A4 in points.
const A4_W = 595.28;
const A4_H = 841.89;

async function appendAnnexes(
  pdfDoc: PDFDocument, quotation: Quotation, captionFont: PDFFont,
  loadAnnex: ((annex: QuotationAnnex) => Promise<Blob>) | undefined,
): Promise<void> {
  const annexes = quotation.coverLetter?.annexes ?? [];
  if (!annexes.length) return;
  const cl = quotation.coverLetter ?? {};
  const body = cl.body?.trim() ? cl.body : DEFAULT_COVER_LETTER_BODY;
  const labels = annexListLines(body, annexes.map((a) => a.title));
  for (let i = 0; i < annexes.length; i++) {
    const annex = annexes[i];
    const name = `Attachment ${labels[i].label} (${annex.fileName})`;
    if (!loadAnnex) throw new Error(`${name} could not be loaded`);
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await (await loadAnnex(annex)).arrayBuffer());
    } catch (err) {
      throw new Error(`${name} could not be downloaded from OneDrive: ${err instanceof Error ? err.message : String(err)}`);
    }
    const kind = annexFileKind(bytes);
    if (kind === 'pdf') {
      let src: PDFDocument;
      try {
        src = await PDFDocument.load(bytes, { ignoreEncryption: true });
      } catch {
        throw new Error(`${name} is not a readable PDF (it may be damaged or password-protected)`);
      }
      const pages = await pdfDoc.copyPages(src, src.getPageIndices());
      pages.forEach((p) => pdfDoc.addPage(p));
      labelAnnexPage(pdfDoc, pages[0], annex.title.trim() || annex.fileName, captionFont);
    } else if (kind === 'png' || kind === 'jpg') {
      const img = kind === 'png' ? await pdfDoc.embedPng(bytes) : await pdfDoc.embedJpg(bytes);
      // Landscape page for a wide picture (Gantt charts, architecture drawings).
      const landscape = img.width > img.height;
      const [pw, ph] = landscape ? [A4_H, A4_W] : [A4_W, A4_H];
      const page = pdfDoc.addPage([pw, ph]);
      const margin = 36;
      const captionSize = 11;
      const caption = annex.title.trim() || annex.fileName;
      page.drawText(caption, { x: margin, y: ph - margin - captionSize, size: captionSize, font: captionFont, color: rgb(0.133, 0.133, 0.133) });
      const boxW = pw - margin * 2;
      const boxH = ph - margin * 2 - captionSize - 12;
      const scale = Math.min(boxW / img.width, boxH / img.height, 1.5);
      const w = img.width * scale;
      const h = img.height * scale;
      page.drawImage(img, { x: (pw - w) / 2, y: margin + (boxH - h) / 2, width: w, height: h });
    } else {
      throw new Error(`${name} is not a PDF, PNG or JPG file`);
    }
  }
}

/** The letter text as printed: the user's body (or the default) with the
 * uploaded annexes added to its list. */
function coverLetterBody(quotation: Quotation): string {
  const cl = quotation.coverLetter ?? {};
  return coverLetterBodyWithAnnexes(
    cl.body?.trim() ? cl.body : DEFAULT_COVER_LETTER_BODY,
    (cl.annexes ?? []).map((a) => a.title),
  );
}

/** Puts the annex's title ("System architecture") in the top margin of an uploaded
 * annex's first page (on a white patch, top right), so the reader can match
 * it to the letter. A rotated page can't take that stamp safely, so it gets
 * a plain title page in front instead. */
function labelAnnexPage(pdfDoc: PDFDocument, page: PDFPage, label: string, font: PDFFont): void {
  const size = 8.5;
  if (page.getRotation().angle % 360 !== 0) {
    const index = pdfDoc.getPages().indexOf(page);
    const title = pdfDoc.insertPage(index, [A4_W, A4_H]);
    title.drawText(label, { x: 56, y: A4_H / 2, size: 16, font, color: rgb(0.133, 0.133, 0.133) });
    return;
  }
  const { x: bx, y: by, width, height } = page.getCropBox();
  const textW = font.widthOfTextAtSize(label, size);
  const x = bx + width - 24 - textW;
  const y = by + height - 20;
  page.drawRectangle({ x: x - 4, y: y - 3, width: textW + 8, height: size + 6, color: rgb(1, 1, 1) });
  page.drawText(label, { x, y, size, font, color: rgb(0.133, 0.133, 0.133) });
}

/** Whether this quotation prints a cover letter (switched on; IOCT or ACTI). */
export function hasCoverLetter(quotation: Quotation): boolean {
  return !!quotation.coverLetter?.enabled;
}

interface Props {
  quotation: Quotation;
  project: Project;
  recipient: Client | null;
  customer: Client | null;
  salesContacts: SalesContact[];
  layout: QuotationPdfLayout;
  /** Forces a specific scale (used by the compact auto-fit loop). */
  scaleOverride?: number;
}

// `customer` (the end user) is still passed in but no longer printed.
function QuotationDoc({ quotation, project, recipient, salesContacts, layout, scaleOverride }: Props) {
  const totals = computeTotals(quotation);
  // IOCT-only pricing buffer folded into markup — never printed as its own
  // line/label. See Quotation.ewtPct.
  const ewtPct = quotation.ewtPct || 0;
  const issuer = ISSUER_INFO[quotation.kind];
  // Non-VAT mode: no "VAT-EX" / 0% VAT wording anywhere on the printout.
  const nonVat = !!quotation.nonVat;

  const totalRows = quotation.generalReqts.length + quotation.components.length + quotation.services.length;
  const to0 = quotation.termsOverrides ?? {};
  const termsCharCount = [
    to0.scopeOfWork, to0.exclusions, to0.basisOfProposal, to0.deliveryLines, to0.warrantyExclusion,
    handoverPrinted(to0) ? (to0.handover ?? defaultHandoverText(quotation)) : '', to0.afterSales ?? defaultAfterSalesText(quotation),
    nonVat ? (to0.taxStatus || defaultTaxStatusTerm(ISSUER_INFO[quotation.kind].name)) : undefined,
  ].reduce((sum, t) => sum + (t?.length || 0), 0);
  const scale = scaleOverride ?? quotationPdfScale({ totalRows, termsCharCount, layout });
  // Both IOCT and ACTI print the plain monochrome format — same structure,
  // only the letterhead (logo, name, address) and signatory details differ
  // (TJ, 2026-12-15; ACTI used the navy style before). buildStyles' non-plain
  // branch is no longer used by quotations.
  const plain = true;
  const styles = buildStyles(scale, plain);
  const amountColor = plain ? TEXT : PRIMARY;
  // Row that carries a grouped LOT's code-less price: first row in the plain
  // format (reads top-down like the reference), middle row in the navy format.
  const lotRowIndex = (n: number) => (plain ? 0 : groupedLotDisplayIndex(n));
  const refNo = quotationExportRefNo(project.code, recipient?.code, quotation.revision);
  const logoUrl = typeof window !== 'undefined' ? `${window.location.origin}${issuer.logo}` : issuer.logo;
  const dateSent = quotationDate(quotation.dateSent);

  // Group heading rows inside an item table: a BOM header / child header
  // line, or a line's sub-heading. In the plain (IOCT) format they are full
  // rows of cells, so the column lines run straight through them, and they
  // keep at least the next item with them at a page break (no heading left
  // alone at the bottom of a page). Other formats (ACTI) keep their single
  // bar, with the same keep-with-next rule.
  function headingRow(label: string, kind: 'header' | 'child' | 'sub', key?: string) {
    if (!plain) {
      if (kind === 'sub') {
        // Wrapped in a View: react-pdf applies minPresenceAhead to the box,
        // not to a bare Text, so a lone Text heading could still end a page.
        return (
          <View key={key} wrap={false} minPresenceAhead={40}>
            <Text style={styles.inlineSubheader}>{label}</Text>
          </View>
        );
      }
      return (
        <View style={kind === 'child' ? styles.trChildHeader : styles.trHeader} key={key} wrap={false} minPresenceAhead={40}>
          <Text style={kind === 'child' ? styles.cChildHeaderLabel : styles.cHeaderLabel}>{label}</Text>
        </View>
      );
    }
    const labelStyle = kind === 'header' ? styles.cHeaderLabel : kind === 'child' ? styles.cChildHeaderLabel : styles.cSubLabel;
    return (
      <View style={kind === 'header' ? [styles.tr, styles.trHeadingFill] : styles.tr} key={key} wrap={false} minPresenceAhead={40}>
        <Text style={styles.cItem}>{' '}</Text>
        <View style={styles.cDesc}><Text style={labelStyle}>{label}</Text></View>
        <Text style={styles.cQty}>{' '}</Text>
        <Text style={styles.cUom}>{' '}</Text>
        <Text style={styles.cUnit}>{' '}</Text>
        <Text style={styles.cTotal}>{' '}</Text>
      </View>
    );
  }

  // Terms body as automatic bullets (IOCT format): one bullet per line of
  // text, with a hanging indent. A "-", "•" or "*" typed at the start of a
  // line (the defaults and older saved terms have "- ") is dropped so it
  // isn't doubled. No lineHeight on the text: on a flex child in a row,
  // react-pdf doubles the row height.
  function termBullets(...texts: (string | undefined)[]) {
    return texts
      .flatMap((t) => (t || '').split('\n'))
      .map((l) => l.replace(/^\s*[-•*]\s*/, '').trim())
      .filter(Boolean)
      .map((line, i) => (
        <View key={i} style={styles.bulletRow} wrap={false}>
          <Text style={styles.bulletMark}>•</Text>
          <Text style={styles.bulletText}>{line}</Text>
        </View>
      ));
  }

  // Auto-numbering helper: assigns sequential codes (A-0010, A-0020...).
  // Grouped items share one code — only the first item in each group gets a new number.
  function autoNumber(prefix: string, items: { id: string; group?: string }[]): Map<string, string> {
    const codes = new Map<string, string>();
    let seq = 0;
    const groupCodes = new Map<string, string>();
    items.forEach((item) => {
      if (item.group) {
        if (!groupCodes.has(item.group)) {
          seq += 10;
          groupCodes.set(item.group, `${prefix}-${String(seq).padStart(4, '0')}`);
        }
        codes.set(item.id, groupCodes.get(item.group)!);
      } else {
        seq += 10;
        codes.set(item.id, `${prefix}-${String(seq).padStart(4, '0')}`);
      }
    });
    return codes;
  }

  const codesA = autoNumber('A', quotation.generalReqts);
  const codesC = autoNumber('C', quotation.services.filter((l) => !l.isHeader && !l.isChildHeader));

  // Optional components are priced for reference only — pulled out of Section B
  // and listed in their own "Optional Items" section (not in the contract total).
  const contractComponents = quotation.components.filter((l) => !l.optional);
  const optionalComponents = quotation.components.filter((l) => l.optional);
  // Header rows are label-only dividers — never numbered, never priced.
  const codesB = autoNumber('B', contractComponents.filter((l) => !l.isHeader && !l.isChildHeader));
  const codesOpt = autoNumber('OP', optionalComponents);

  // Section presence
  const hasA = quotation.generalReqts.length > 0;
  const hasB = contractComponents.length > 0;
  const hasOptional = optionalComponents.length > 0;
  const hasC = quotation.services.length > 0 || totals.servicesSubtotal > 0;
  const exportGeneralReqtsAsLot = !!quotation.exportGeneralReqtsAsLot;
  const generalReqtsExportQty = Math.max(1, quotation.generalReqtsExportQty || 1);
  const generalReqtsExportUnitPrice = totals.generalReqtsSubtotal / generalReqtsExportQty;
  const engineeringServicesQty = Math.max(1, quotation.engineeringServicesQty || 1);
  const engineeringServicesUnitPrice = totals.servicesSubtotal / engineeringServicesQty;

  // Authorized by (with optional staff contact info from the salesContacts seed)
  // Signatory shown on the PDF is the "Prepared by" name from the quotation editor.
  // (The legacy "Authorized by" slot was repurposed as "Prepared by" — only one
  // signatory is shown on the issuer side.)
  const prepName = quotation.preparedBy || '';
  const staff = lookupStaff(prepName, salesContacts, quotation.kind);
  // Job title: explicit override wins, then resolved from salesContacts, then nothing.
  const prepTitle = quotation.preparedByTitle?.trim() || staff?.title || '';
  const to = quotation.termsOverrides ?? {};

  // Resolve which contact the quotation addresses (explicit contactId or primary)
  const recipContact = resolveContact(recipient, quotation.contactId);
  const recipFirst = firstName(recipContact?.name);
  const letterOn = hasCoverLetter(quotation);
  const exclusions = to.exclusions ?? DEFAULT_EXCLUSIONS;
  const handover = handoverPrinted(to) ? (to.handover ?? defaultHandoverText(quotation)) : '';
  const afterSales = to.afterSales ?? defaultAfterSalesText(quotation);

  return (
    <Document>
      {hasCoverLetter(quotation) && (
        <CoverLetterPage
          quotation={quotation} project={project} recipient={recipient} salesContacts={salesContacts}
          refNo={refNo} dateSent={dateSent}
        />
      )}
      <Page size="A4" style={styles.page}>
        <View style={styles.footerRule} fixed />
        <Text style={styles.footerLeft} fixed>{issuer.name}</Text>
        {/* Ref no. is already in the header; the plain footer leaves it out. */}
        {!plain && <Text style={styles.footerCenter} fixed>Ref No.: {refNo}</Text>}



        {/* ─── HEADER ─── */}
        <View style={styles.header}>
          <View style={styles.headerLeft}>
            {/* eslint-disable-next-line jsx-a11y/alt-text */}
            <Image src={logoUrl} style={styles.logo} />
            <Text style={styles.brandName}>{issuer.name}</Text>
            {issuer.addressLines.map((line, i) => (
              <Text key={i} style={styles.brandLine}>{line}</Text>
            ))}
            {issuer.tin && <Text style={styles.brandLine}>{issuer.tin}</Text>}
          </View>
          <View style={styles.headerRight}>
            {(() => {
              const dateText = format(dateSent, 'd MMMM yyyy');
              const validityText = `${quotation.validityDays} days`;
              // Plain format: "QUOTATION" is sized to span exactly the meta
              // block — from the start of "Ref No." to the end of the longest
              // value — and the block sits flush right.
              const labelW = Math.round(56 * scale * 100) / 100;
              const valueW = Math.max(...[refNo, dateText, validityText].map((t) => pdfTextWidth(t, 9 * scale))) + 1;
              const blockW = labelW + valueW;
              const metaValue = plain ? [styles.metaValue, { width: valueW }] : styles.metaValue;
              return (
                <View style={plain ? { width: blockW } : undefined}>
                  <Text style={plain ? [styles.qTitle, { fontSize: blockW / QUOTATION_BOLD_EM }] : styles.qTitle}>QUOTATION</Text>
                  <View style={styles.metaRow}>
                    <Text style={styles.metaLabel}>Ref No.</Text>
                    <Text style={metaValue}>{refNo}</Text>
                  </View>
                  <View style={styles.metaRow}>
                    <Text style={styles.metaLabel}>Date</Text>
                    <Text style={metaValue}>{dateText}</Text>
                  </View>
                  <View style={styles.metaRow}>
                    <Text style={styles.metaLabel}>Validity</Text>
                    <Text style={metaValue}>{validityText}</Text>
                  </View>
                </View>
              );
            })()}
          </View>
        </View>

        {/* ─── RECIPIENT BLOCK ─── */}
        <View style={styles.recipient}>
          <Text style={styles.recipientName}>{recipient?.name ?? '—'}</Text>
          {recipContact?.name && <Text style={styles.recipientLine}>{recipContact.name}</Text>}
          {recipContact?.position && <Text style={styles.recipientLine}>{recipContact.position}</Text>}
          {recipContact?.email && <Text style={[styles.recipientLine, styles.emailText]}>{recipContact.email}</Text>}
          {recipContact?.phone && <Text style={styles.recipientLine}>{recipContact.phone}</Text>}
          {recipient?.address && <Text style={styles.recipientLine}>{recipient.address}</Text>}
        </View>

        {/* ─── PROJECT LINE ─── */}
        <View style={styles.projectBlock}>
          <View style={styles.projectRow}>
            <Text style={styles.projectLabel}>Project</Text>
            <Text style={styles.projectName}>{project.name}</Text>
          </View>
        </View>

        {/* ─── GREETING ─── left out with a cover letter: the letter already
            greets the reader. */}
        {!letterOn && (
          <>
            <Text style={styles.greeting}>
              Dear {honorific(recipContact?.gender)}{recipFirst ? ` ${recipFirst}` : ''},
            </Text>
            <Text style={styles.intro}>
              We greatly appreciate your inquiry and are delighted to present our formal quotation for your review.
            </Text>
          </>
        )}

        {/* ─── SECTION A — GENERAL REQUIREMENTS ─── */}
        {hasA && (
          <>
            <Text style={styles.sectionBar} minPresenceAhead={70}>General Requirements</Text>
            <View style={styles.tableWrap}>
            <View style={styles.th} minPresenceAhead={40}>
              <Text style={styles.cItem}>Item No.</Text>
              <Text style={styles.cDesc}>Description</Text>
              <Text style={styles.cQty}>QTY</Text>
              <Text style={styles.cUom}>UOM</Text>
              <Text style={styles.cUnit}>Unit Price</Text>
              <Text style={styles.cTotal}>Total, PhP</Text>
            </View>
            {exportGeneralReqtsAsLot && plain ? (
              // Plain format: the whole section is one item (A-0010) with every
              // line stacked in its description cell and the lot price on top.
              <View style={styles.tr} wrap={false}>
                <Text style={styles.cItem}>{codesA.get(quotation.generalReqts[0].id)}</Text>
                <View style={styles.cDesc}>
                  {quotation.generalReqts.map((l) => <Text key={l.id}>{l.description}</Text>)}
                </View>
                <Text style={styles.cQty}>{NUM(generalReqtsExportQty)}</Text>
                <Text style={styles.cUom}>LOT</Text>
                <Text style={styles.cUnit}>{NUM(generalReqtsExportUnitPrice)}</Text>
                <Text style={styles.cTotal}>{NUM(totals.generalReqtsSubtotal)}</Text>
              </View>
            ) : exportGeneralReqtsAsLot ? (
              quotation.generalReqts.map((l, i) => {
                const showLotTotal = i === groupedLotDisplayIndex(quotation.generalReqts.length);
                return (
                  <View style={styles.tr} wrap={false} key={l.id}>
                    <Text style={styles.cItem}>{codesA.get(l.id)}</Text>
                    <Text style={styles.cDesc}>{l.description}</Text>
                    <Text style={styles.cQty}>{showLotTotal ? NUM(generalReqtsExportQty) : ''}</Text>
                    <Text style={styles.cUom}>{showLotTotal ? 'LOT' : ''}</Text>
                    <Text style={styles.cUnit}>{showLotTotal ? NUM(generalReqtsExportUnitPrice) : ''}</Text>
                    <Text style={styles.cTotal}>{showLotTotal ? NUM(totals.generalReqtsSubtotal) : ''}</Text>
                  </View>
                );
              })
            ) : (
              quotation.generalReqts.map((l) => (
                <View style={styles.tr} wrap={false} key={l.id}>
                  <Text style={styles.cItem}>{codesA.get(l.id)}</Text>
                  <Text style={styles.cDesc}>{l.description}</Text>
                  <Text style={styles.cQty}>{NUM(l.qty)}</Text>
                  <Text style={styles.cUom}>{(l.uom ?? '').toUpperCase()}</Text>
                  <Text style={styles.cUnit}>{NUM(l.unitPrice)}</Text>
                  <Text style={styles.cTotal}>{NUM(lineGeneralTotal(l))}</Text>
                </View>
              ))
            )}
            </View>
            <View style={styles.trSub}>
              <View style={styles.subInner}>
                <Text style={{ fontWeight: plain ? 400 : 500 }}>{nonVat ? 'sub total' : 'sub total (vat-ex)'}</Text>
                <Text style={{ fontWeight: plain ? 400 : 700, marginLeft: 12, color: amountColor }}>{PHP(totals.generalReqtsSubtotal)}</Text>
              </View>
            </View>
          </>
        )}

        {/* ─── SECTION B — SUPPLY OF COMPONENTS ─── */}
        {hasB && (
          (() => {
            const compGroups = new Map<string, typeof quotation.components>();
            contractComponents.forEach((l) => {
              if (l.group) {
                const arr = compGroups.get(l.group) || [];
                arr.push(l);
                compGroups.set(l.group, arr);
              }
            });
            return (
              <>
                <Text style={styles.sectionBar} minPresenceAhead={70}>Supply of Components</Text>
                <View style={styles.tableWrap}>
                <View style={styles.th} minPresenceAhead={40}>
                  <Text style={styles.cItem}>Item No.</Text>
                  <Text style={styles.cDesc}>Description</Text>
                  <Text style={styles.cQty}>QTY</Text>
                  <Text style={styles.cUom}>UOM</Text>
                  <Text style={styles.cUnit}>Unit Price</Text>
                  <Text style={styles.cTotal}>Total, PhP</Text>
                </View>
                {contractComponents.map((l, index) => {
                  if (l.isHeader || l.isChildHeader) {
                    return headingRow(l.description, l.isChildHeader ? 'child' : 'header', l.id);
                  }
                  const subheader = subheaderBefore(contractComponents, index);
                  if (l.group) {
                    const members = compGroups.get(l.group)!;
                    const midIdx = lotRowIndex(members.length);
                    const isMid = members[midIdx].id === l.id;
                    const isFirst = members[0].id === l.id;
                    const isLast = members[members.length - 1].id === l.id;
                    const groupTotal = isMid
                      ? members.reduce((s, m) => s + componentLineTotal(m, quotation.productMarkupPct, ewtPct, importRatesOf(quotation)), 0)
                      : 0;
                    // 'itemized' shows each member's own qty + UOM; the group is
                    // still priced as one combined amount on the middle row, so
                    // no per-unit price is disclosed for the members.
                    const itemized = quotation.componentGroupDisplay?.[l.group] === 'itemized';
                    // wrap={false} when there's a heading: it and this first
                    // row move to the next page together.
                    return <View key={l.id} wrap={subheader ? false : undefined}>
                      {subheader && headingRow(subheader, 'sub')}
                      <View style={isLast ? styles.tr : [styles.tr, styles.trGroupCont]} wrap={false}>
                        <Text style={styles.cItem}>{isFirst ? codesB.get(l.id) : ''}</Text>
                        <ComponentDesc l={l} styles={styles} hidePartNumbers={!!quotation.hidePartNumbersInPdf} />
                        <Text style={styles.cQty}>{itemized ? NUM(l.qty) : (isMid ? NUM(1) : '')}</Text>
                        <Text style={styles.cUom}>{itemized ? (l.uom ?? '').toUpperCase() : (isMid ? 'LOT' : '')}</Text>
                        <Text style={styles.cUnit}>{isMid ? NUM(groupTotal) : ''}</Text>
                        <Text style={styles.cTotal}>{isMid ? NUM(groupTotal) : ''}</Text>
                      </View>
                    </View>;
                  }
                  return <View key={l.id} wrap={subheader ? false : undefined}>
                    {subheader && headingRow(subheader, 'sub')}
                    <View style={styles.tr} wrap={false}>
                      <Text style={styles.cItem}>{codesB.get(l.id)}</Text>
                      <ComponentDesc l={l} styles={styles} hidePartNumbers={!!quotation.hidePartNumbersInPdf} />
                      <Text style={styles.cQty}>{NUM(l.qty)}</Text>
                      <Text style={styles.cUom}>{(l.uom ?? '').toUpperCase()}</Text>
                      <Text style={styles.cUnit}>{NUM(componentSellingUnit(l, quotation.productMarkupPct, ewtPct, importRatesOf(quotation)))}</Text>
                      <Text style={styles.cTotal}>{NUM(componentLineTotal(l, quotation.productMarkupPct, ewtPct, importRatesOf(quotation)))}</Text>
                    </View>
                  </View>;
                })}
                </View>
                <View style={styles.trSub}>
                  <View style={styles.subInner}>
                    <Text style={{ fontWeight: plain ? 400 : 500 }}>{nonVat ? 'sub total' : 'sub total (vat-ex)'}</Text>
                    <Text style={{ fontWeight: plain ? 400 : 700, marginLeft: 12, color: amountColor }}>{PHP(totals.componentsSubtotal)}</Text>
                  </View>
                </View>
              </>
            );
          })()
        )}

        {/* ─── SECTION C — ENGINEERING SERVICES ─── */}
        {hasC && (
          <>
            <Text style={styles.sectionBar} minPresenceAhead={70}>Engineering Services</Text>
            <View style={styles.tableWrap}>
            {quotation.servicesPerLinePricing ? (
              (() => {
                // Collect unique groups and track which items are grouped
                const groups = new Map<string, typeof quotation.services>();
                const ungrouped: typeof quotation.services = [];
                quotation.services.forEach((l) => {
                  if (l.group) {
                    const arr = groups.get(l.group) || [];
                    arr.push(l);
                    groups.set(l.group, arr);
                  } else {
                    ungrouped.push(l);
                  }
                });
                return (
                  <>
                    <View style={styles.th} minPresenceAhead={40}>
                      <Text style={styles.cItem}>Item No.</Text>
                      <Text style={styles.cDesc}>Description</Text>
                      <Text style={styles.cQty}>QTY</Text>
                      <Text style={styles.cUom}>UOM</Text>
                      <Text style={styles.cUnit}>Unit Price</Text>
                      <Text style={styles.cTotal}>Total, PhP</Text>
                    </View>
                    {/* Render items; grouped items show pricing on the middle row */}
                    {(() => {
                      const rendered: React.ReactNode[] = [];
                      quotation.services.forEach((l, index) => {
                        if (l.isHeader || l.isChildHeader) {
                          rendered.push(
                            headingRow(l.description, l.isChildHeader ? 'child' : 'header', l.id),
                          );
                          return;
                        }
                        const subheader = subheaderBefore(quotation.services, index);
                        if (subheader) rendered.push(headingRow(subheader, 'sub', `subheader-${l.id}`));
                        const itemized = !!quotation.servicesItemizedExport;
                        const rawQty = l.qty ?? l.days ?? 0;
                        const lineQty = rawQty > 0 ? rawQty : 1;
                        const lineUom = (l.uom || 'lot').toUpperCase();
                        if (l.group) {
                          const members = groups.get(l.group)!;
                          const midIdx = lotRowIndex(members.length);
                          const isMid = members[midIdx].id === l.id;
                          const isFirst = members[0].id === l.id;
                          const isLast = members[members.length - 1].id === l.id;
                          const groupTotal = isMid ? members.reduce((s, m) => s + (m.amount || 0), 0) : 0;
                          rendered.push(
                            <View style={isLast ? styles.tr : [styles.tr, styles.trGroupCont]} wrap={false} key={l.id}>
                              <Text style={styles.cItem}>{isFirst ? codesC.get(l.id) : ''}</Text>
                              <Text style={styles.cDesc}>{l.description}</Text>
                              <Text style={styles.cQty}>{itemized ? NUM(lineQty) : (isMid ? NUM(1) : '')}</Text>
                              <Text style={styles.cUom}>{itemized ? lineUom : (isMid ? 'LOT' : '')}</Text>
                              <Text style={styles.cUnit}>{isMid ? NUM(groupTotal) : ''}</Text>
                              <Text style={styles.cTotal}>{isMid ? NUM(groupTotal) : ''}</Text>
                            </View>,
                          );
                        } else if (itemized) {
                          // Real QTY/UOM, with unit price derived from amount ÷ qty
                          // so unit × qty still reconciles to the printed total.
                          rendered.push(
                            <View style={styles.tr} wrap={false} key={l.id}>
                              <Text style={styles.cItem}>{codesC.get(l.id)}</Text>
                              <Text style={styles.cDesc}>{l.description}</Text>
                              <Text style={styles.cQty}>{NUM(lineQty)}</Text>
                              <Text style={styles.cUom}>{lineUom}</Text>
                              <Text style={styles.cUnit}>{NUM((l.amount || 0) / lineQty)}</Text>
                              <Text style={styles.cTotal}>{NUM(l.amount)}</Text>
                            </View>,
                          );
                        } else {
                          // Ungrouped: show as individual 1 LOT line
                          rendered.push(
                            <View style={styles.tr} wrap={false} key={l.id}>
                              <Text style={styles.cItem}>{codesC.get(l.id)}</Text>
                              <Text style={styles.cDesc}>{l.description}</Text>
                              <Text style={styles.cQty}>{NUM(1)}</Text>
                              <Text style={styles.cUom}>LOT</Text>
                              <Text style={styles.cUnit}>{NUM(l.amount)}</Text>
                              <Text style={styles.cTotal}>{NUM(l.amount)}</Text>
                            </View>,
                          );
                        }
                      });
                      return rendered;
                    })()}
                  </>
                );
              })()
            ) : (
              <>
                <View style={styles.th} minPresenceAhead={40}>
                  <Text style={styles.cItem}>Item No.</Text>
                  <Text style={styles.cDesc}>Description</Text>
                  <Text style={styles.cQty}>QTY</Text>
                  <Text style={styles.cUom}>UOM</Text>
                  <Text style={styles.cUnit}>Unit Price</Text>
                  <Text style={styles.cTotal}>Total, PhP</Text>
                </View>
                {quotation.servicesFromManpower ? (
                  (() => {
                    // Header rows are display-only dividers here — the LOT total's
                    // display position is picked among priced (non-header) rows only,
                    // so an interspersed header can't hijack the one row that prints it.
                    const priced = quotation.services.filter((l) => !l.isHeader && !l.isChildHeader);
                    const midId = priced[groupedLotDisplayIndex(priced.length)]?.id;
                    return quotation.services.map((l, i) => {
                      if (l.isHeader || l.isChildHeader) {
                        return headingRow(l.description, l.isChildHeader ? 'child' : 'header', l.id);
                      }
                      const showLotTotal = l.id === midId;
                      return (
                        <View key={l.id} wrap={subheaderBefore(quotation.services, i) ? false : undefined}>
                          {subheaderBefore(quotation.services, i) && headingRow(subheaderBefore(quotation.services, i)!, 'sub')}
                          <View style={styles.tr} wrap={false}>
                            <Text style={styles.cItem}>{codesC.get(l.id)}</Text>
                            <Text style={styles.cDesc}>{l.description}</Text>
                            <Text style={styles.cQty}>{showLotTotal ? NUM(engineeringServicesQty) : ''}</Text>
                            <Text style={styles.cUom}>{showLotTotal ? 'LOT' : ''}</Text>
                            <Text style={styles.cUnit}>{showLotTotal ? NUM(engineeringServicesUnitPrice) : ''}</Text>
                            <Text style={styles.cTotal}>{showLotTotal ? NUM(totals.servicesSubtotal) : ''}</Text>
                          </View>
                        </View>
                      );
                    });
                  })()
                ) : (
                  quotation.services.map((l, index) => {
                    if (l.isHeader || l.isChildHeader) {
                      return headingRow(l.description, l.isChildHeader ? 'child' : 'header', l.id);
                    }
                    return (
                      <View key={l.id} wrap={subheaderBefore(quotation.services, index) ? false : undefined}>
                        {subheaderBefore(quotation.services, index) && headingRow(subheaderBefore(quotation.services, index)!, 'sub')}
                      <View style={styles.tr} wrap={false}>
                        <Text style={styles.cItem}>{codesC.get(l.id)}</Text>
                        <Text style={styles.cDesc}>{l.description}</Text>
                        <Text style={styles.cQty}>{NUM(1)}</Text>
                        <Text style={styles.cUom}>LOT</Text>
                        <Text style={styles.cUnit}>{NUM(serviceLineAmount(l, ewtPct))}</Text>
                        <Text style={styles.cTotal}>{NUM(serviceLineAmount(l, ewtPct))}</Text>
                      </View>
                      </View>
                    );
                  })
                )}
              </>
            )}
            </View>
            <View style={styles.trSub}>
              <View style={styles.subInner}>
                <Text style={{ fontWeight: plain ? 400 : 500 }}>{nonVat ? 'sub total' : 'sub total (vat-ex)'}</Text>
                <Text style={{ fontWeight: plain ? 400 : 700, marginLeft: 12, color: amountColor }}>{PHP(totals.servicesSubtotal)}</Text>
              </View>
            </View>
          </>
        )}

        {/* ─── SUMMARY TABLE ─── */}
        <View style={styles.summaryBlock} wrap={false}>
          <Text style={styles.summaryBar}>Summary</Text>
          <View style={styles.sumWrap}>
          <View style={styles.sumTh}>
            <Text style={styles.sumItem}>Item</Text>
            <Text style={styles.sumQty}>QTY</Text>
            <Text style={styles.sumUom}>UOM</Text>
            <Text style={styles.sumPrice}>Price, PhP</Text>
          </View>
          {hasA && (
            <View style={styles.sumRow}>
              <Text style={styles.sumItem}>General Requirements</Text>
              <Text style={styles.sumQty}>{NUM(1)}</Text>
              <Text style={styles.sumUom}>LOT</Text>
              <Text style={styles.sumPrice}>{PHP(totals.generalReqtsSubtotal)}</Text>
            </View>
          )}
          {hasB && (
            <View style={styles.sumRow}>
              <Text style={styles.sumItem}>Supply of Components</Text>
              <Text style={styles.sumQty}>{NUM(1)}</Text>
              <Text style={styles.sumUom}>LOT</Text>
              <Text style={styles.sumPrice}>{PHP(totals.componentsSubtotal)}</Text>
            </View>
          )}
          {hasC && (
            <View style={styles.sumRow}>
              <Text style={styles.sumItem}>Engineering Services</Text>
              <Text style={styles.sumQty}>{NUM(1)}</Text>
              <Text style={styles.sumUom}>LOT</Text>
              <Text style={styles.sumPrice}>{PHP(totals.servicesSubtotal)}</Text>
            </View>
          )}
          </View>
          <View style={[styles.sumFooterRow, styles.sumTotalRow]}>
            <View style={styles.sumTotalInner}>
              {/* Non-VAT: this is only the subtotal — the bold total is TOTAL AMOUNT PAYABLE below. */}
              <Text style={[styles.sumFooterLabel, { fontWeight: nonVat ? 400 : 700 }]}>{nonVat ? 'SUBTOTAL, PhP' : 'TOTAL PRICE, PhP (VAT-EX)'}</Text>
              <Text style={[styles.sumFooterValue, { fontWeight: nonVat ? 400 : 700 }]}>{PHP(totals.subtotal)}</Text>
            </View>
          </View>
          {quotation.discountPct > 0 && (
            <>
              <View style={styles.sumFooterRow}>
                {/* Round % for clients — exact discount is the peso amount */}
                <Text style={styles.sumFooterLabel}>DISCOUNT ({formatDiscountPct(quotation.discountPct)}%)</Text>
                <Text style={styles.sumFooterValue}>{PHP(totals.discount)}</Text>
              </View>
              {!nonVat && (
                <View style={styles.sumFooterRow}>
                  <Text style={styles.sumFooterLabel}>DISCOUNTED PRICE (VAT-EX)</Text>
                  <Text style={styles.sumFooterValue}>{PHP(totals.subtotal - totals.discount)}</Text>
                </View>
              )}
            </>
          )}
          {(totals.deliveryFee ?? 0) > 0 && (
            <View style={styles.sumFooterRow}>
              <Text style={styles.sumFooterLabel}>DELIVERY FEE</Text>
              <Text style={styles.sumFooterValue}>{PHP(totals.deliveryFee ?? 0)}</Text>
            </View>
          )}
          {(totals.smallOrderSurcharge ?? 0) > 0 && (
            <View style={styles.sumFooterRow}>
              <Text style={styles.sumFooterLabel}>SMALL-ORDER SURCHARGE</Text>
              <Text style={styles.sumFooterValue}>{PHP(totals.smallOrderSurcharge ?? 0)}</Text>
            </View>
          )}
          {nonVat ? (
            <>
              <View style={styles.sumFooterRow}>
                <Text style={styles.sumFooterLabel}>VAT</Text>
                <Text style={styles.sumFooterValue}>N/A (Non-VAT)</Text>
              </View>
              <View style={[styles.sumFooterRow, styles.sumTotalRow]}>
                <View style={styles.sumTotalInner}>
                  <Text style={[styles.sumFooterLabel, { fontWeight: 700 }]}>TOTAL AMOUNT PAYABLE, PhP</Text>
                  <Text style={[styles.sumFooterValue, { fontWeight: 700 }]}>{PHP(totals.grandTotal)}</Text>
                </View>
              </View>
            </>
          ) : (
            <>
              {quotation.vatPct > 0 && (
                <View style={styles.sumFooterRow}>
                  <Text style={styles.sumFooterLabel}>{quotation.vatPct}% VAT</Text>
                  <Text style={styles.sumFooterValue}>{PHP(totals.vat)}</Text>
                </View>
              )}
              {(quotation.vatPct > 0 || (totals.deliveryTotal ?? 0) > 0) && (
                <View style={styles.sumFooterRow}>
                  <Text style={[styles.sumFooterLabel, { fontWeight: 700 }]}>TOTAL PRICE, PhP{quotation.vatPct > 0 ? ' (VAT-IN)' : ''}</Text>
                  <Text style={[styles.sumFooterValue, { fontWeight: 700 }]}>{PHP(totals.grandTotal)}</Text>
                </View>
              )}
            </>
          )}
        </View>

        {/* ─── OPTIONAL ITEMS (priced for reference, not in contract total) ─── */}
        {hasOptional && (
          <View wrap={false}>
            <Text style={styles.sectionBarGray}>Optional Items</Text>
            <Text style={[styles.termText, { marginBottom: 4, fontStyle: 'italic' }]}>
              The items below are optional and are NOT included in the total contract price above. They may be availed separately at the prices indicated.
            </Text>
            <View style={styles.tableWrap}>
            <View style={styles.th} minPresenceAhead={40}>
              <Text style={styles.cItem}>Item No.</Text>
              <Text style={styles.cDesc}>Description</Text>
              <Text style={styles.cQty}>QTY</Text>
              <Text style={styles.cUom}>UOM</Text>
              <Text style={styles.cUnit}>Unit Price</Text>
              <Text style={styles.cTotal}>Total, PhP</Text>
            </View>
            {optionalComponents.map((l, index) => (
              <View key={l.id} wrap={subheaderBefore(optionalComponents, index) ? false : undefined}>
                {subheaderBefore(optionalComponents, index) && headingRow(subheaderBefore(optionalComponents, index)!, 'sub')}
              <View style={styles.tr} wrap={false}>
                <Text style={styles.cItem}>{codesOpt.get(l.id)}</Text>
                <ComponentDesc l={l} styles={styles} hidePartNumbers={!!quotation.hidePartNumbersInPdf} />
                <Text style={styles.cQty}>{NUM(l.qty)}</Text>
                <Text style={styles.cUom}>{(l.uom ?? '').toUpperCase()}</Text>
                <Text style={styles.cUnit}>{NUM(componentSellingUnit(l, quotation.productMarkupPct, ewtPct, importRatesOf(quotation)))}</Text>
                <Text style={styles.cTotal}>{NUM(componentLineTotal(l, quotation.productMarkupPct, ewtPct, importRatesOf(quotation)))}</Text>
              </View>
              </View>
            ))}
            </View>
            <View style={styles.trSub}>
              <View style={styles.subInner}>
                <Text style={{ fontWeight: plain ? 400 : 500 }}>{nonVat ? 'optional total' : 'optional total (vat-ex)'}</Text>
                <Text style={{ fontWeight: plain ? 400 : 700, marginLeft: 12, color: amountColor }}>{PHP(totals.componentsOptionalSubtotal ?? 0)}</Text>
              </View>
            </View>
          </View>
        )}

        {/* ─── TERMS AND CONDITIONS ─── */}
        <View style={styles.terms} break={!!quotation.pageBreakBeforeTerms}>
          <View wrap={false}>
            <Text style={styles.termsTitle}>Terms and Conditions</Text>
            {/* Non-VAT: its own "Tax Status" section, formatted like Scope of
                Work (TJ, 2026-12-16; was a bold "TAX STATUS:" paragraph). A
                typed or older text's "TAX STATUS:" prefix is dropped. */}
            {nonVat && (
              <>
                <Text style={styles.termSubtitle} minPresenceAhead={28}>Tax Status</Text>
                {termBullets((to.taxStatus || defaultTaxStatusTerm(issuer.name)).replace(/^\s*-?\s*TAX STATUS:\s*/i, ''))}
              </>
            )}
            <Text style={styles.termSubtitle} minPresenceAhead={28}>Scope of Work</Text>
            {termBullets(to.scopeOfWork || DEFAULT_SCOPE_OF_WORK)}
          </View>

          {/* Default list unless the quotation has its own; '' (field
              cleared in the editor) leaves the section out. */}
          {exclusions.trim() && (
            <>
              <Text style={styles.termSubtitle} minPresenceAhead={28}>Exclusions</Text>
              {termBullets(exclusions)}
            </>
          )}

          {handover.trim() && (
            <>
              <Text style={styles.termSubtitle} minPresenceAhead={28}>Deliverables at Handover</Text>
              {termBullets(handover)}
            </>
          )}

          <Text style={styles.termSubtitle} minPresenceAhead={28}>Basis of Proposal</Text>
          {termBullets(to.basisOfProposal || defaultBasisOfProposal(issuer.name))}

          <Text style={styles.termSubtitle} minPresenceAhead={28}>Validity of Offer</Text>
          {termBullets(`This quotation is valid for ${numToWords(quotation.validityDays)} (${quotation.validityDays}) calendar days from issuance.`)}

          <Text style={styles.termSubtitle} minPresenceAhead={28}>Delivery</Text>
          {termBullets(deliveryTextWithInstallation(quotation))}

          <Text style={styles.termSubtitle} minPresenceAhead={28}>Payment Terms</Text>
          {termBullets(`${(quotation.paymentTerms || '').replace(/\.+\s*$/, '')}.`)}

          <Text style={styles.termSubtitle} minPresenceAhead={28}>Warranty</Text>
          {termBullets(
            `${numToWords(quotation.warrantyMonths).charAt(0).toUpperCase() + numToWords(quotation.warrantyMonths).slice(1)} (${quotation.warrantyMonths}) months from project completion and acceptance, covering defects in materials and workmanship under normal operating conditions.`,
            to.warrantyExclusion || DEFAULT_WARRANTY_EXCLUSION,
          )}

          {afterSales.trim() && (
            <>
              <Text style={styles.termSubtitle} minPresenceAhead={28}>After-Sales Support</Text>
              {termBullets(afterSales)}
            </>
          )}
        </View>

        {/* ─── CLOSING ─── */}
        <Text style={styles.closing}>
          We hope this proposal meets your requirements. Please feel free to contact us for any clarification.
        </Text>

        {/* ─── SIGNATURES ─── */}
        <View style={styles.signatures} wrap={false}>
          <View style={styles.sigBlock}>
            <Text style={styles.sigHeader}>Prepared by:</Text>
            {prepName ? (
              <>
                <Text style={styles.sigName}>{prepName}</Text>
                {prepTitle && <Text style={styles.sigSub}>{prepTitle}</Text>}
                {staff?.phone && <Text style={styles.sigSub}>Mobile No.: {staff.phone}</Text>}
                {staff?.email && <Text style={styles.sigEmail}>{staff.email}</Text>}
              </>
            ) : (
              <Text style={styles.sigSub}>{issuer.name}</Text>
            )}
          </View>
          <View style={styles.sigBlock}>
            <Text style={styles.sigHeader}>Accepted by:</Text>
            <Text style={styles.sigSub}>For and on behalf of {recipient?.name ?? '—'}</Text>
          </View>
        </View>
      </Page>
    </Document>
  );
}

/**
 * Render a quotation to a PDF blob. By default also triggers a local download
 * via file-saver, preserving the previous behavior of this function.
 *
 * Pass `{ save: false }` to skip the local download (useful when the caller
 * wants to handle saving themselves — e.g. uploading the blob to OneDrive and
 * showing a custom toast).
 *
 * Returns `{ blob, filename }` so callers can re-use the rendered PDF for both
 * local download and remote upload without rendering twice.
 */
export async function exportQuotationPdf(
  quotation: Quotation,
  project: Project,
  recipient: Client | null,
  customer: Client | null,
  salesContacts: SalesContact[],
  options: {
    save?: boolean;
    layout?: QuotationPdfLayout;
    /** Fetches an uploaded cover-letter annex (from OneDrive). Required when
     * the quotation prints a cover letter with annexes. */
    loadAnnex?: (annex: QuotationAnnex) => Promise<Blob>;
  } = {},
): Promise<{ blob: Blob; filename: string }> {
  disableHyphenation();
  registerPdfFonts();
  const renderAt = (scaleOverride?: number) => pdf(
    <QuotationDoc
      quotation={quotation}
      project={project}
      recipient={recipient}
      customer={customer}
      salesContacts={salesContacts}
      layout={options.layout ?? 'standard'}
      scaleOverride={scaleOverride}
    />,
  ).toBlob();

  let blob = await renderAt();
  if (options.layout === 'compact') {
    // "Compact PDF (1 page)" must actually be one page: keep shrinking until
    // the render fits (a fixed scale can't know how long the terms text is).
    // The cover letter is its own page in front, so "one page" means one
    // page of quotation after it.
    const targetPages = hasCoverLetter(quotation) ? 2 : 1;
    for (const scale of COMPACT_FIT_SCALES) {
      const pageCount = (await PDFDocument.load(await blob.arrayBuffer())).getPageCount();
      if (pageCount <= targetPages) break;
      blob = await renderAt(scale);
    }
  }

  const refNo = quotationExportRefNo(project.code, recipient?.code, quotation.revision);
  const arrayBuffer = await blob.arrayBuffer();
  const pdfDoc = await PDFDocument.load(arrayBuffer);
  const pages = pdfDoc.getPages();
  const totalPages = pages.length;
  const font = await embedStampFont(pdfDoc);

  for (let i = 0; i < totalPages; i++) {
    const page = pages[i];
    const { width } = page.getSize();
    // Every page carries the reference and "Page N of M", so a loose printed
    // page can be traced and a missing one noticed. M counts the letter and
    // quotation; appended annexes keep their own pages and carry their label.
    const text = `${refNo}  ·  Page ${i + 1} of ${totalPages}`;
    const size = 8.5;
    const textWidth = font.widthOfTextAtSize(text, size);
    page.drawText(text, {
      x: width - 36 - textWidth,
      // Baseline lifted to sit level with the react-pdf footer text (bottom: 27).
      y: 30,
      size,
      font,
      color: rgb(0.133, 0.133, 0.133),
    });
  }

  // Cover-letter annexes go after the quotation, unnumbered (they keep their
  // own page layout). Any annex that can't be attached stops the export: a
  // letter listing an annex that isn't in the PDF must never go out.
  if (hasCoverLetter(quotation)) {
    await appendAnnexes(pdfDoc, quotation, font, options.loadAnnex);
  }

  const modifiedBytes = await pdfDoc.save();
  const modifiedBlob = new Blob([modifiedBytes], { type: 'application/pdf' });
  const filename = `${refNo}.pdf`;
  if (options.save !== false) {
    saveAs(modifiedBlob, filename);
  }
  return { blob: modifiedBlob, filename };
}
