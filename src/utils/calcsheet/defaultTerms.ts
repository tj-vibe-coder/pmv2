import type { QuotationKind } from '../../types/Quotation';

// Single source of truth for the default Terms & Conditions paragraphs used in
// both the exported PDF (pdfExport.tsx) and the quotation editor's override
// preview (CalcsheetQuotationEditor.tsx). Keeping these in one place means the
// "default text" the editor previews is always exactly what the PDF renders
// when a termsOverrides field is left blank.

export const ISSUER_NAMES: Record<QuotationKind, string> = {
  IOCT: 'IO Control Technologie OPC',
  ACTI: 'Advance Controle Technologie Inc.',
};

export const DEFAULT_SCOPE_OF_WORK =
  '- The scope of work shall be limited strictly to the items, specifications, and services explicitly stated in this proposal. Any additional works, modifications, or deviations not covered herein shall be treated as a Variation Order and shall be subject to separate quotation, approval, and corresponding adjustment in price and delivery schedule.';

export function defaultBasisOfProposal(issuerName: string): string {
  return `- This offer is based on the technical documents, drawings, specifications, and other references provided by the Client at the time of quotation. ${issuerName} reserves the right to revise pricing, scope, and schedule should there be significant changes, inconsistencies, or incomplete information discovered after award.`;
}

export function defaultDeliveryText(deliveryTerms?: string): string {
  return `- ${deliveryTerms || 'Delivery is 1-2 weeks, upon receipt of a technically and commercially clarified purchase order.'}\n- Delivery terms shall be DDP – Client's Plant Site, unless otherwise specified.`;
}

// True when a quotation has no delivery lead time of its own yet — neither
// the first Delivery line (`deliveryTerms`) nor a hand-written Delivery block
// (`termsOverrides.deliveryLines`) — so the PDF would fall back to the
// generic "1-2 weeks" wording. The editor asks for a lead time on save then.
export function deliveryLeadTimeMissing(q: { deliveryTerms?: string; termsOverrides?: { deliveryLines?: string } }): boolean {
  return !(q.deliveryTerms || '').trim() && !(q.termsOverrides?.deliveryLines || '').trim();
}

// The first Delivery line from a lead time typed at save ("4-6 weeks").
// A full sentence starting with "Delivery" is kept as typed.
export function deliveryLeadSentence(leadTime: string): string {
  const t = leadTime.trim().replace(/^-\s*/, '');
  if (/^delivery\b/i.test(t)) return t;
  return `Delivery is ${t.replace(/[.\s]+$/, '')}, upon receipt of a technically and commercially clarified purchase order.`;
}

// Printed when a quotation has no Exclusions of its own
// (`termsOverrides.exclusions` undefined). Clearing the field in the editor
// stores '' and leaves the section out.
export const DEFAULT_EXCLUSIONS = [
  '- Civil, structural, architectural and mechanical works',
  '- Power supply and feeder cables up to the control panel, unless listed in this proposal',
  '- Permits, licenses and government fees',
  '- Plant network, IT infrastructure and internet connection outside the listed items',
  "- Information, access and utilities to be provided by the Client (I/O lists, existing programs and passwords, site access, power and water)",
  '- Work outside regular working hours, standby time and delays caused by others',
  '- Items and services not explicitly listed in this proposal',
].join('\n');

// ─── Installation lead time ─────────────────────────────────────────────────
// A quotation with engineering services prints how long installation takes,
// as a line under Delivery; a supply-only quotation prints none (TJ,
// 2026-12-16). `installationLeadTime` holds just the period ("3-4 weeks").

type DeliveryInputs = {
  services?: { isHeader?: boolean; isChildHeader?: boolean }[];
  deliveryTerms?: string;
  installationLeadTime?: string;
  termsOverrides?: { deliveryLines?: string };
};

/** True when the quotation prices any engineering service line. */
export function hasEngineeringServices(q: DeliveryInputs): boolean {
  return (q.services ?? []).some((l) => !l.isHeader && !l.isChildHeader);
}

/** "3-4 weeks" → the Delivery line. A full sentence starting with
 * "Installation" is kept as typed. */
export function installationLeadSentence(leadTime: string): string {
  const t = leadTime.trim().replace(/^-\s*/, '').replace(/[.\s]+$/, '');
  if (/^installation\b/i.test(t)) return `${t}.`;
  return `Installation, testing and commissioning is ${t}, from delivery of materials to site and site readiness.`;
}

/** Delivery lines already mention installation (hand-written Delivery block). */
function deliveryMentionsInstallation(q: DeliveryInputs): boolean {
  return /\binstallation\b/i.test(q.termsOverrides?.deliveryLines ?? '');
}

/** The Delivery bullets as printed: the delivery lines, plus the installation
 * line when the quotation has engineering services and a lead time is set. */
export function deliveryTextWithInstallation(q: DeliveryInputs): string {
  const base = q.termsOverrides?.deliveryLines || defaultDeliveryText(q.deliveryTerms);
  const lead = (q.installationLeadTime ?? '').trim();
  if (!lead || !hasEngineeringServices(q) || deliveryMentionsInstallation(q)) return base;
  return `${base}\n- ${installationLeadSentence(lead)}`;
}

/** The save dialog asks for an installation lead time: engineering services
 * are quoted but none is set (and the Delivery block doesn't cover it). */
export function installationLeadTimeMissing(q: DeliveryInputs): boolean {
  return hasEngineeringServices(q) && !(q.installationLeadTime ?? '').trim() && !deliveryMentionsInstallation(q);
}

// ─── Deliverables at handover & after-sales support ────────────────────────
// What the Client receives when the project is handed over, and how we
// support them afterwards (TJ, 2026-12-16 — "what makes it stand out").
// Both print in the terms; each quotation can edit them
// (`termsOverrides.handover` / `.afterSales`), and '' leaves the section out.

type HandoverInputs = DeliveryInputs & { components?: { optional?: boolean; isHeader?: boolean; isChildHeader?: boolean }[] };

function hasSuppliedComponents(q: HandoverInputs): boolean {
  return (q.components ?? []).some((l) => !l.optional && !l.isHeader && !l.isChildHeader);
}

/** Engineering projects list the documents and programs the Client gets;
 * supply-only quotations list the product documents. */
export function defaultHandoverText(q: HandoverInputs): string {
  const datasheets = '- Manufacturer datasheets, manuals and warranty certificates of the supplied components';
  if (!hasEngineeringServices(q)) return datasheets;
  return [
    '- Functional design specification and I/O list',
    '- Control panel, wiring and network drawings, updated to as-built',
    '- Backup copies of the final PLC, HMI and SCADA programs',
    '- Factory and site acceptance test (FAT/SAT) and commissioning reports',
    '- Operator and maintenance training, with a short operating guide',
    ...(hasSuppliedComponents(q) ? [datasheets] : []),
  ].join('\n');
}

/** Whether "Deliverables at Handover" prints. It is off unless switched on
 * (TJ, 2026-12-18: "should be normally off"). `hideHandover: false` is the
 * switch turned on, `true` turned off. A quotation that never touched the
 * switch but has its own handover text (written while the section printed by
 * default, 2026-12-16 to 12-18) keeps printing it. */
export function handoverPrinted(to: { handover?: string; hideHandover?: boolean } | undefined): boolean {
  if (to?.hideHandover === true) return false;
  if (to?.hideHandover === false) return true;
  return !!to?.handover;
}

/** Response times during warranty, and how support continues after it. */
export function defaultAfterSalesText(q: HandoverInputs): string {
  if (!hasEngineeringServices(q)) {
    return [
      '- Technical support by phone and e-mail within 24 hours of the Client\'s report during the warranty period',
      '- Defective items under warranty are repaired or replaced, subject to the manufacturer\'s warranty terms',
    ].join('\n');
  }
  return [
    '- During the warranty period: remote support (phone or remote connection) within 24 hours of the Client\'s report, and an engineer on site within 72 hours (Luzon) when the issue cannot be resolved remotely',
    '- Warranty work is free of charge; issues outside the warranty coverage are charged at our prevailing engineering rates',
    '- After the warranty, continued support is available under a service agreement',
  ].join('\n');
}

export const DEFAULT_WARRANTY_EXCLUSION =
  '- Warranty excludes improper installation, unauthorized modifications, misuse, abnormal conditions, power surges, environmental damage, or force majeure events.';

// Printed as the first Terms and Conditions section ("Tax Status", a bullet
// like Scope of Work) on non-VAT quotations (`Quotation.nonVat`), so clients
// stop asking for VAT. The "TAX STATUS:" prefix is dropped when printed.
export function defaultTaxStatusTerm(issuerName: string): string {
  return `TAX STATUS: ${issuerName} is a NON-VAT registered taxpayer (subject to percentage tax). All prices quoted are final and inclusive of all applicable taxes. No VAT is added to this quotation or to the invoice.`;
}
