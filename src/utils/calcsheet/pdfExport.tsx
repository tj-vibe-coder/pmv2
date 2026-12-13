import { Document, Page, Text, View, Image, StyleSheet, Font, pdf } from '@react-pdf/renderer';
import { saveAs } from 'file-saver';
import { format } from 'date-fns';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import type { Client, ComponentLine, Project, QuotationKind, Quotation, SalesContact } from '../../types/Quotation';
import { resolveContact } from '../../types/Client';
import {
  computeTotals, lineGeneralTotal, componentLineTotal, componentSellingUnit, serviceLineAmount, PHP, NUM,
  formatDiscountPct,
} from './calc';
import { DEFAULT_SCOPE_OF_WORK, defaultBasisOfProposal, defaultDeliveryText, defaultTaxStatusTerm, DEFAULT_WARRANTY_EXCLUSION } from './defaultTerms';
import { quotationExportRefNo } from './codes';
import { quotationPdfScale, COMPACT_FIT_SCALES, type QuotationPdfLayout } from './quotationPdfLayout';
import { subheaderBefore } from './subheaders';
import { componentExportDetails } from './componentExportDetails';

// Keep words whole — react-pdf hyphenates by default ("trans-port"), which
// reads badly in item descriptions. Registered on first export rather than at
// import, so tests that mock @react-pdf/renderer without `Font` still load.
let hyphenationDisabled = false;
function disableHyphenation() {
  if (hyphenationDisabled) return;
  Font?.registerHyphenationCallback?.((word) => [word]);
  hyphenationDisabled = true;
}

// Section titles carry minPresenceAhead={70} and table header rows {40}, so a
// title + column header never sit alone at the bottom of a page — they move to
// the next page with at least the first item row.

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
    email: '',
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
    tin: 'VAT Reg TIN: 008-133-926-000',
    email: 'sales.actech.inc@gmail.com',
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

// Helvetica (regular) advance widths, 1/1000 em — enough to measure the ref
// no. / date / validity strings so the plain-format title can be sized to span
// exactly from the start of "Ref No." to the end of the longest value.
const HELV_UPPER = [667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611];
const HELV_LOWER = [556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500];
function helveticaWidth(text: string, size: number): number {
  let units = 0;
  for (const ch of text) {
    const c = ch.charCodeAt(0);
    if (c >= 65 && c <= 90) units += HELV_UPPER[c - 65];
    else if (c >= 97 && c <= 122) units += HELV_LOWER[c - 97];
    else if (c >= 48 && c <= 57) units += 556;
    else if (ch === '-') units += 333;
    else if (ch === ' ' || ch === '.' || ch === ',') units += 278;
    else if (ch === '/') units += 278;
    else units += 556;
  }
  return (units / 1000) * size;
}
// "QUOTATION" in Helvetica-Bold is exactly 6.000 em wide.
const QUOTATION_BOLD_EM = 6.0;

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
      fontSize: s(9), fontFamily: 'Helvetica', color: TEXT, lineHeight: 1.3,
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
      borderTop: `0.5px solid ${BORDER}`,
      borderBottom: `0.5px solid ${BORDER}`,
      padding: `${s(3)} ${s(8)}`,
    },
    cHeaderLabel: { fontSize: s(8.5), fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.3, color: PRIMARY },
    // Child (second-level) header — same tinted bar, indented and lighter so
    // it reads as nested under a preceding trHeader bar.
    trChildHeader: {
      flexDirection: 'row',
      backgroundColor: SECTION_BG,
      borderBottom: `0.5px solid ${BORDER}`,
      padding: `${s(2.5)} ${s(8)}`,
      paddingLeft: s(20),
    },
    cChildHeaderLabel: { fontSize: s(8), fontWeight: 600, fontStyle: 'italic', color: '#4f7bc8' },

    // Table — clean, no cell borders
    tableWrap: {},
    th: {
      flexDirection: 'row', backgroundColor: SECTION_BG,
      borderBottom: `0.5px solid ${BORDER}`,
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
      borderTop: `0.5px solid ${BORDER}`,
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
      borderBottom: `0.5px solid ${BORDER}`,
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
      borderTop: `0.5px solid ${BORDER}`,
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
      borderTop: `0.75px solid ${BORDER}`,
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
    // ACTI letter-format pieces (never rendered in the plain IOCT format).
    hdrRow: {}, hdrLogo: {}, hdrName: {}, hdrOffice: {}, hdrOfficeLine: {}, hdrRule: {},
    addrRow: {}, addrCol: {}, addrColRight: {}, addrLabel: {}, addrBold: {}, addrLine: {}, addrRef: {}, dblRule: {},
    kvRow: {}, kvLabel: {}, kvColon: {}, kvValue: {},
    totCellLabel: {}, totCellAmount: {}, totCellTag: {}, totFinalRow: {}, totFinalLabel: {}, totFinalAmount: {}, totFinalTag: {},
    sigLine: {},
  } as const;

  if (!plain) {
    // ─── ACTI letter format ──────────────────────────────────────────────────
    // Follows ACTI's issued quotation letter (QTN260630_LBI_020), cleaned up:
    // logo + company name left, office address right, heavy rule; Attention
    // block left, ref / date / ACTI contact right; double rule; full-grid item
    // tables; the summary grid ends in VAT-EX / VAT / big TOTAL (PHP) rows;
    // "Label : value" terms; Prepared by / Checked and Approved by; centred
    // "Page N of M" only. Black on white — the logo carries the colour.
    const GRID = '#3a3a3a';
    const grid = `0.75px solid ${GRID}`;
    const OVL = 0.6; // rows overlap so per-row column lines join without seams
    const cell = { paddingTop: s(3) + OVL, paddingBottom: s(3) };
    const plainTitle = {
      color: TEXT, fontWeight: 700, fontSize: s(10), letterSpacing: 0.2,
      marginTop: s(10), marginBottom: s(3), padding: 0, backgroundColor: undefined,
    };
    return StyleSheet.create({
      ...base,
      page: { ...base.page, paddingTop: s(30) },
      hdrRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-end' },
      hdrLogo: { width: s(78), height: s(44), objectFit: 'contain', objectPositionX: 0, marginBottom: s(2) },
      hdrName: { fontSize: s(10.5), fontWeight: 700, color: TEXT, letterSpacing: 0.3 },
      hdrOffice: { width: '38%' },
      hdrOfficeLine: { fontSize: s(8.5), color: TEXT, lineHeight: 1.35 },
      hdrRule: { borderBottom: `2.5px solid ${TEXT}`, marginTop: s(6), marginBottom: s(10) },

      addrRow: { flexDirection: 'row', justifyContent: 'space-between' },
      addrCol: { width: '58%' },
      addrColRight: { width: '38%' },
      addrLabel: { fontSize: s(9), color: TEXT, marginBottom: s(6) },
      addrBold: { fontSize: s(9.5), fontWeight: 700, color: TEXT },
      addrLine: { fontSize: s(9), color: TEXT, lineHeight: 1.35 },
      addrRef: { fontSize: s(9.5), fontWeight: 700, color: TEXT, marginBottom: s(6) },
      dblRule: { borderTop: `1.5px solid ${TEXT}`, borderBottom: `0.75px solid ${TEXT}`, height: 3.5, marginTop: s(10), marginBottom: s(8) },

      kvRow: { flexDirection: 'row', fontSize: s(9), marginBottom: s(1.5) },
      kvLabel: { width: s(92), color: TEXT },
      kvColon: { width: s(8), color: TEXT },
      // No lineHeight here: on a flex child in a row, react-pdf doubles the row height.
      kvValue: { flex: 1, color: TEXT },

      sectionBar: plainTitle,
      sectionBarGray: plainTitle,
      summaryBar: { ...plainTitle, marginTop: 0 },

      // Full grid: the wrapper draws top / left / right, every row its own
      // bottom rule, every cell but the last a column rule.
      tableWrap: { borderTop: grid, borderLeft: grid, borderRight: grid },
      sumWrap: { borderTop: grid, borderLeft: grid, borderRight: grid },
      th: { flexDirection: 'row', fontWeight: 700, fontSize: s(9), borderBottom: grid, backgroundColor: '#f2f2f2' },
      sumTh: { flexDirection: 'row', fontWeight: 700, fontSize: s(9), borderBottom: grid, backgroundColor: '#f2f2f2' },
      tr: { flexDirection: 'row', fontSize: s(9), borderBottom: grid, marginTop: -OVL },
      // Grouped LOT rows read as one item: no rule until the group ends.
      trGroupCont: { borderBottomWidth: 0 },
      trHeader: { flexDirection: 'row', borderBottom: grid, marginTop: -OVL, padding: `${s(3) + OVL} ${s(6)} ${s(3)}` },
      cHeaderLabel: { fontSize: s(9), fontWeight: 700, color: TEXT },
      trChildHeader: { flexDirection: 'row', borderBottom: grid, marginTop: -OVL, padding: `${s(2.5) + OVL} ${s(6)} ${s(2.5)}`, paddingLeft: s(18) },
      cChildHeaderLabel: { fontSize: s(9), fontStyle: 'italic', color: TEXT },
      inlineSubheader: { color: TEXT, fontWeight: 700, fontSize: s(8.5), padding: `${s(3)} ${s(6)} ${s(1)}` },
      cItem: { width: '10%', textAlign: 'center', borderRight: grid, ...cell },
      cDesc: { width: '48%', paddingLeft: s(6), paddingRight: s(4), borderRight: grid, ...cell },
      cQty: { width: '8%', textAlign: 'center', borderRight: grid, ...cell },
      cUom: { width: '8%', textAlign: 'center', borderRight: grid, ...cell },
      cUnit: { width: '13%', paddingRight: s(4), textAlign: 'right', borderRight: grid, ...cell },
      cTotal: { width: '13%', paddingRight: s(4), textAlign: 'right', ...cell },
      // Section sub-total: a closed grid row under the table.
      trSub: {
        flexDirection: 'row', justifyContent: 'flex-end', fontSize: s(9),
        borderLeft: grid, borderRight: grid, borderBottom: grid,
      },
      subInner: { flexDirection: 'row', padding: `${s(3)} ${s(4)}` },

      summaryBlock: { marginTop: s(10) },
      sumRow: { flexDirection: 'row', fontSize: s(9), borderBottom: grid, marginTop: -OVL },
      totCellLabel: { flex: 1, paddingLeft: s(6), borderRight: grid, ...cell },
      totCellAmount: { width: '28%', paddingRight: s(6), textAlign: 'right', borderRight: grid, ...cell },
      totCellTag: { width: '14%', textAlign: 'center', ...cell },
      // Cells stretch to the row height (full column lines); top padding centres the smaller text.
      totFinalRow: { flexDirection: 'row', borderBottom: `1.5px solid ${TEXT}`, borderTop: `1.5px solid ${TEXT}`, marginTop: -OVL },
      totFinalLabel: { flex: 1, paddingRight: s(8), textAlign: 'right', fontSize: s(9), fontWeight: 700, borderRight: grid, paddingTop: s(8) },
      totFinalAmount: { width: '28%', paddingRight: s(6), textAlign: 'right', fontSize: s(15), fontWeight: 700, borderRight: grid, paddingVertical: s(4) },
      totFinalTag: { width: '14%', textAlign: 'center', fontSize: s(13), fontWeight: 700, paddingTop: s(5.3) },

      terms: { marginTop: s(12) },
      termText: { fontSize: s(9), lineHeight: 1.35 },
      closing: { marginTop: s(10), fontSize: s(9) },
      signatures: { flexDirection: 'row', marginTop: s(14), gap: s(40) },
      sigHeader: { fontSize: s(9), marginBottom: s(30) },
      sigLine: { borderTop: `0.75px solid ${TEXT}`, marginBottom: s(3), width: '85%' },
      sigName: { fontSize: s(9), fontWeight: 700 },
      sigSub: { fontSize: s(9) },
      sigEmail: { fontSize: s(9), color: TEXT, marginTop: 0 },

      footerRule: { display: 'none' },
    });
  }

  // ─── IOCT plain style ──────────────────────────────────────────────────────
  // Monochrome document: bold black section titles (no colour bars), light
  // gray table header, thin rules between item rows, totals ruled only under
  // the amount columns, no footer rule. Matches the PCS2612150 Lear/Ebecor
  // proposal TJ uses as the reference format.
  const BOX = '#808080';
  // Column divider on each cell. Rows overlap by ROW_OVERLAP so the per-row
  // segments run into each other — butt-ended segments that merely touch show
  // hairline seams in PDF viewers.
  const colRule = `0.75px solid ${BOX}`;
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
      flexDirection: 'row', backgroundColor: '#f2f2f2', padding: `${s(3)} ${s(6)}`,
    },
    cHeaderLabel: { fontSize: s(8.5), fontWeight: 700, color: TEXT },
    trChildHeader: {
      flexDirection: 'row', padding: `${s(2.5)} ${s(6)}`, paddingLeft: s(18),
    },
    cChildHeaderLabel: { fontSize: s(8.5), fontStyle: 'italic', color: TEXT },
    // Heading rows are cell rows (column lines continue); a BOM header is shaded.
    trHeadingFill: { backgroundColor: '#f2f2f2' },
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
    nonVat ? (to0.taxStatus || defaultTaxStatusTerm(ISSUER_INFO[quotation.kind].name)) : undefined,
  ].reduce((sum, t) => sum + (t?.length || 0), 0);
  const scale = scaleOverride ?? quotationPdfScale({ totalRows, termsCharCount, layout });
  // IOCT proposals use the plain monochrome format; ACTI keeps its navy letterhead style.
  const plain = quotation.kind === 'IOCT';
  const styles = buildStyles(scale, plain);
  const amountColor = TEXT;
  // Row that carries a grouped LOT's code-less price: first row in the plain
  // format (reads top-down like the reference), middle row in the navy format.
  const lotRowIndex = (n: number) => (plain ? 0 : groupedLotDisplayIndex(n));
  const refNo = quotationExportRefNo(project.code, recipient?.code, quotation.revision);
  // ACTI summary: the rows under the section totals, ending in the big
  // "TOTAL (PHP) =" row (like ACTI's issued letter: VAT-EX, VAT 12%, VAT-IN).
  const actiTotalRows: { label: string; amount: string; tag?: string; final?: boolean }[] = (() => {
    const exTag = nonVat ? '' : 'VAT-EX';
    const rows: { label: string; amount: string; tag?: string; final?: boolean }[] = [
      { label: 'Sub total', amount: NUM(totals.subtotal), tag: exTag },
    ];
    if (quotation.discountPct > 0) {
      rows.push({ label: `Discount (${formatDiscountPct(quotation.discountPct)}%)`, amount: `(${NUM(totals.discount)})` });
      rows.push({ label: 'Net of discount', amount: NUM(totals.subtotal - totals.discount), tag: exTag });
    }
    if ((totals.deliveryFee ?? 0) > 0) rows.push({ label: 'Delivery fee', amount: NUM(totals.deliveryFee ?? 0) });
    if ((totals.smallOrderSurcharge ?? 0) > 0) rows.push({ label: 'Small-order surcharge', amount: NUM(totals.smallOrderSurcharge ?? 0) });
    if (nonVat) rows.push({ label: 'VAT', amount: 'N/A (Non-VAT)' });
    else if (quotation.vatPct > 0) rows.push({ label: `VAT ${quotation.vatPct}%`, amount: NUM(totals.vat) });
    rows.push({
      label: 'TOTAL (PHP) =', amount: NUM(totals.grandTotal), final: true,
      tag: nonVat ? '' : quotation.vatPct > 0 ? 'VAT-IN' : 'VAT-EX',
    });
    // Nothing between the sub total and the total: show the total only.
    return rows.length === 2 ? rows.slice(1) : rows;
  })();
  const logoUrl = typeof window !== 'undefined' ? `${window.location.origin}${issuer.logo}` : issuer.logo;
  const dateSent = quotationDate(quotation.dateSent);

  // Group heading rows inside an item table: a BOM header / child header
  // line, or a line's sub-heading. In the plain (IOCT) format they are full
  // rows of cells, so the column lines run straight through them, and they
  // keep at least the next item with them at a page break (no heading left
  // alone at the bottom of a page). Other formats keep their single bar.
  function headingRow(label: string, kind: 'header' | 'child' | 'sub', key?: string) {
    if (!plain) {
      if (kind === 'sub') return <Text style={styles.inlineSubheader} key={key}>{label}</Text>;
      return (
        <View style={kind === 'child' ? styles.trChildHeader : styles.trHeader} key={key}>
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

  return (
    <Document>
      <Page size="A4" style={styles.page}>
        <View style={styles.footerRule} fixed />
        {/* IOCT footer: company name (+ page number). ACTI: centred page number only. */}
        {plain && <Text style={styles.footerLeft} fixed>{issuer.name}</Text>}



        {plain ? (
          <>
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
                const valueW = Math.max(...[refNo, dateText, validityText].map((t) => helveticaWidth(t, 9 * scale))) + 1;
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

          {/* ─── GREETING ─── */}
          <Text style={styles.greeting}>
            Dear {honorific(recipContact?.gender)}{recipFirst ? ` ${recipFirst}` : ''},
          </Text>
          <Text style={styles.intro}>
            We greatly appreciate your inquiry and are delighted to present our formal quotation for your review.
          </Text>
          </>
        ) : (
          <>
            {/* ─── ACTI LETTERHEAD ─── */}
            <View style={styles.hdrRow}>
              <View>
                {/* eslint-disable-next-line jsx-a11y/alt-text */}
                <Image src={logoUrl} style={styles.hdrLogo} />
                <Text style={styles.hdrName}>{issuer.name.toUpperCase()}</Text>
              </View>
              <View style={styles.hdrOffice}>
                <Text style={styles.hdrOfficeLine}>Office Address:</Text>
                {issuer.addressLines.map((line, i) => (
                  <Text key={i} style={styles.hdrOfficeLine}>{line}</Text>
                ))}
                {issuer.email && <Text style={styles.hdrOfficeLine}>Email: {issuer.email}</Text>}
                {issuer.tin && <Text style={styles.hdrOfficeLine}>{issuer.tin}</Text>}
              </View>
            </View>
            <View style={styles.hdrRule} />

            {/* Attention (client) left — reference / date / ACTI contact right */}
            <View style={styles.addrRow}>
              <View style={styles.addrCol}>
                <Text style={styles.addrLabel}>Attention</Text>
                {recipContact?.name && <Text style={styles.addrBold}>{recipContact.name}</Text>}
                {recipContact?.position && <Text style={styles.addrLine}>{recipContact.position}</Text>}
                <Text style={[styles.addrBold, { marginTop: 6 * scale }]}>{recipient?.name ?? '—'}</Text>
                {recipient?.address && <Text style={styles.addrLine}>{recipient.address}</Text>}
                {recipContact?.email && <Text style={styles.addrLine}>Email: {recipContact.email}</Text>}
                {recipContact?.phone && <Text style={styles.addrLine}>Mobile: {recipContact.phone}</Text>}
              </View>
              <View style={styles.addrColRight}>
                <Text style={styles.addrRef}>{refNo}</Text>
                <View style={styles.kvRow}>
                  <Text style={[styles.kvLabel, { width: 44 * scale }]}>Date</Text>
                  <Text style={styles.kvColon}>:</Text>
                  <Text style={styles.kvValue}>{format(dateSent, 'd MMMM yyyy')}</Text>
                </View>
                <View style={styles.kvRow}>
                  <Text style={[styles.kvLabel, { width: 44 * scale }]}>Validity</Text>
                  <Text style={styles.kvColon}>:</Text>
                  <Text style={styles.kvValue}>{quotation.validityDays} days</Text>
                </View>
                {prepName && <Text style={[styles.addrLine, { marginTop: 8 * scale }]}>{prepName}</Text>}
                {staff?.email && <Text style={styles.addrLine}>Email: {staff.email}</Text>}
                {staff?.phone && <Text style={styles.addrLine}>Mobile: {staff.phone}</Text>}
              </View>
            </View>
            <View style={styles.dblRule} />

            {/* Project (no End User line in the ACTI letter format) */}
            <View style={styles.kvRow}>
              <Text style={[styles.kvLabel, { fontWeight: 700 }]}>Project</Text>
              <Text style={styles.kvColon}>:</Text>
              <Text style={[styles.kvValue, { fontWeight: 700 }]}>{project.name}</Text>
            </View>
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
                      ? members.reduce((s, m) => s + componentLineTotal(m, quotation.productMarkupPct, ewtPct), 0)
                      : 0;
                    // 'itemized' shows each member's own qty + UOM; the group is
                    // still priced as one combined amount on the middle row, so
                    // no per-unit price is disclosed for the members.
                    const itemized = quotation.componentGroupDisplay?.[l.group] === 'itemized';
                    return <View key={l.id}>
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
                  return <View key={l.id}>
                    {subheader && headingRow(subheader, 'sub')}
                    <View style={styles.tr} wrap={false}>
                      <Text style={styles.cItem}>{codesB.get(l.id)}</Text>
                      <ComponentDesc l={l} styles={styles} hidePartNumbers={!!quotation.hidePartNumbersInPdf} />
                      <Text style={styles.cQty}>{NUM(l.qty)}</Text>
                      <Text style={styles.cUom}>{(l.uom ?? '').toUpperCase()}</Text>
                      <Text style={styles.cUnit}>{NUM(componentSellingUnit(l, quotation.productMarkupPct, ewtPct))}</Text>
                      <Text style={styles.cTotal}>{NUM(componentLineTotal(l, quotation.productMarkupPct, ewtPct))}</Text>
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
                        <View key={l.id}>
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
                      <View key={l.id}>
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

        {plain ? (
          <>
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
          </>
        ) : (
          /* ─── ACTI SUMMARY: one grid, section totals then VAT-EX / VAT / TOTAL (PHP) ─── */
          <View style={styles.summaryBlock} wrap={false}>
            <Text style={styles.summaryBar}>Summary</Text>
            <View style={styles.sumWrap}>
              <View style={styles.sumTh}>
                <Text style={styles.totCellLabel}>Description</Text>
                <Text style={styles.totCellAmount}>Amount (PHP)</Text>
                <Text style={styles.totCellTag}>{' '}</Text>
              </View>
              {[
                hasA ? ['General Requirements', totals.generalReqtsSubtotal] as const : null,
                hasB ? ['Supply of Components', totals.componentsSubtotal] as const : null,
                hasC ? ['Engineering Services', totals.servicesSubtotal] as const : null,
              ].filter(Boolean).map((r) => (
                <View style={styles.sumRow} key={r![0]}>
                  <Text style={styles.totCellLabel}>{r![0]}</Text>
                  <Text style={styles.totCellAmount}>{NUM(r![1])}</Text>
                  <Text style={styles.totCellTag}>{' '}</Text>
                </View>
              ))}
              {actiTotalRows.map((r) => (r.final ? (
                <View style={styles.totFinalRow} key={r.label}>
                  <Text style={styles.totFinalLabel}>{r.label}</Text>
                  <Text style={styles.totFinalAmount}>{r.amount}</Text>
                  <Text style={styles.totFinalTag}>{r.tag || ' '}</Text>
                </View>
              ) : (
                <View style={styles.sumRow} key={r.label}>
                  <Text style={[styles.totCellLabel, { textAlign: 'right', paddingRight: 8 * scale }]}>{r.label}</Text>
                  <Text style={styles.totCellAmount}>{r.amount}</Text>
                  <Text style={styles.totCellTag}>{r.tag || ' '}</Text>
                </View>
              )))}
            </View>
          </View>
        )}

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
              <View key={l.id}>
                {subheaderBefore(optionalComponents, index) && headingRow(subheaderBefore(optionalComponents, index)!, 'sub')}
              <View style={styles.tr} wrap={false}>
                <Text style={styles.cItem}>{codesOpt.get(l.id)}</Text>
                <ComponentDesc l={l} styles={styles} hidePartNumbers={!!quotation.hidePartNumbersInPdf} />
                <Text style={styles.cQty}>{NUM(l.qty)}</Text>
                <Text style={styles.cUom}>{(l.uom ?? '').toUpperCase()}</Text>
                <Text style={styles.cUnit}>{NUM(componentSellingUnit(l, quotation.productMarkupPct, ewtPct))}</Text>
                <Text style={styles.cTotal}>{NUM(componentLineTotal(l, quotation.productMarkupPct, ewtPct))}</Text>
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

        {plain ? (
          <>
          {/* ─── TERMS AND CONDITIONS ─── */}
          <View style={styles.terms} break={!!quotation.pageBreakBeforeTerms}>
            <View wrap={false}>
              <Text style={styles.termsTitle}>Terms and Conditions</Text>
              {nonVat && (
                <Text style={[styles.termText, { fontWeight: 700, marginTop: 4, marginBottom: 2 }]}>
                  {to.taxStatus || defaultTaxStatusTerm(issuer.name)}
                </Text>
              )}
              <Text style={styles.termSubtitle}>Scope of Work</Text>
              {termBullets(to.scopeOfWork || DEFAULT_SCOPE_OF_WORK)}
            </View>

            {to.exclusions && (
              <>
                <Text style={styles.termSubtitle}>Exclusions</Text>
                {termBullets(to.exclusions)}
              </>
            )}

            <Text style={styles.termSubtitle}>Basis of Proposal</Text>
            {termBullets(to.basisOfProposal || defaultBasisOfProposal(issuer.name))}

            <Text style={styles.termSubtitle}>Validity of Offer</Text>
            {termBullets(`This quotation is valid for ${numToWords(quotation.validityDays)} (${quotation.validityDays}) calendar days from issuance.`)}

            <Text style={styles.termSubtitle}>Delivery</Text>
            {termBullets(to.deliveryLines || defaultDeliveryText(quotation.deliveryTerms))}

            <Text style={styles.termSubtitle}>Payment Terms</Text>
            {termBullets(`${(quotation.paymentTerms || '').replace(/\.+\s*$/, '')}.`)}

            <Text style={styles.termSubtitle}>Warranty</Text>
            {termBullets(
              `${numToWords(quotation.warrantyMonths).charAt(0).toUpperCase() + numToWords(quotation.warrantyMonths).slice(1)} (${quotation.warrantyMonths}) months from project completion and acceptance, covering defects in materials and workmanship under normal operating conditions.`,
              to.warrantyExclusion || DEFAULT_WARRANTY_EXCLUSION,
            )}
          </View>

          {/* ─── CLOSING ─── */}
          <Text style={styles.closing}>
            We hope this proposal meets your requirements. Please feel free to contact us for any clarification.
          </Text>
          </>
        ) : (
          <>
            {/* ─── ACTI TERMS: "Label : value" lines ─── */}
            <View style={styles.terms} break={!!quotation.pageBreakBeforeTerms}>
              {nonVat && (
                <Text style={[styles.termText, { fontWeight: 700, marginBottom: 4 * scale }]}>
                  {to.taxStatus || defaultTaxStatusTerm(issuer.name)}
                </Text>
              )}
              {([
                ['Payment Terms', [quotation.paymentTerms]],
                ['Validity', [`${quotation.validityDays} days`]],
                ['Delivery', (to.deliveryLines || defaultDeliveryText(quotation.deliveryTerms)).split('\n')],
                ['Warranty', [
                  `${quotation.warrantyMonths} months from project completion and acceptance, covering defects in materials and workmanship under normal operating conditions.`,
                  to.warrantyExclusion || DEFAULT_WARRANTY_EXCLUSION,
                ]],
                ['Scope of Work', [to.scopeOfWork || DEFAULT_SCOPE_OF_WORK]],
                ...(to.exclusions ? [['Exclusions', to.exclusions.split('\n')]] : []),
                ['Basis of Proposal', [to.basisOfProposal || defaultBasisOfProposal(issuer.name)]],
              ] as [string, string[]][]).map(([label, lines]) => (
                lines.map((l) => l.replace(/^\s*-\s*/, '').trim()).filter(Boolean).map((line, i) => (
                  <View style={[styles.kvRow, i === 0 ? { marginTop: 3 * scale } : {}]} key={`${label}-${i}`} wrap={false}>
                    <Text style={styles.kvLabel}>{i === 0 ? label : ''}</Text>
                    <Text style={styles.kvColon}>:</Text>
                    <Text style={styles.kvValue}>{line}</Text>
                  </View>
                ))
              ))}
            </View>
            <Text style={styles.closing}>
              We hope that you find everything in order and look forward to receiving your valued order soon.
            </Text>
          </>
        )}

        {plain ? (
          <>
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
          </>
        ) : (
          <View style={styles.signatures} wrap={false}>
            <View style={styles.sigBlock}>
              <Text style={styles.sigHeader}>Prepared by:</Text>
              <View style={styles.sigLine} />
              <Text style={styles.sigName}>{prepName || ' '}</Text>
              {prepTitle && <Text style={styles.sigSub}>{prepTitle}</Text>}
            </View>
            <View style={styles.sigBlock}>
              <Text style={styles.sigHeader}>Checked and Approved by:</Text>
              <View style={styles.sigLine} />
            </View>
          </View>
        )}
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
  options: { save?: boolean; layout?: QuotationPdfLayout } = {},
): Promise<{ blob: Blob; filename: string }> {
  disableHyphenation();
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
    for (const scale of COMPACT_FIT_SCALES) {
      const pageCount = (await PDFDocument.load(await blob.arrayBuffer())).getPageCount();
      if (pageCount <= 1) break;
      blob = await renderAt(scale);
    }
  }

  const arrayBuffer = await blob.arrayBuffer();
  const pdfDoc = await PDFDocument.load(arrayBuffer);
  const pages = pdfDoc.getPages();
  const totalPages = pages.length;
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);

  for (let i = 0; i < totalPages; i++) {
    const page = pages[i];
    const { width } = page.getSize();
    // IOCT plain format prints just "Page N" on the right (matches the
    // reference proposal); the ACTI letter format centres "Page N of M".
    const isIoct = quotation.kind === 'IOCT';
    const text = isIoct ? `Page ${i + 1}` : `Page ${i + 1} of ${totalPages}`;
    const size = 8.5;
    const textWidth = font.widthOfTextAtSize(text, size);
    page.drawText(text, {
      x: isIoct ? width - 36 - textWidth : (width - textWidth) / 2,
      // Baseline lifted to sit level with the react-pdf footer text (bottom: 27).
      y: 30,
      size,
      font,
      color: rgb(0.133, 0.133, 0.133),
    });
  }

  const modifiedBytes = await pdfDoc.save();
  const modifiedBlob = new Blob([modifiedBytes], { type: 'application/pdf' });
  const filename = `${quotationExportRefNo(project.code, recipient?.code, quotation.revision)}.pdf`;
  if (options.save !== false) {
    saveAs(modifiedBlob, filename);
  }
  return { blob: modifiedBlob, filename };
}
