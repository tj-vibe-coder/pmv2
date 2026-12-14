import { format } from 'date-fns';

// PCS = Proposal Costing Sheet (TJ, 2026-12-14). Every proposal/project code is
// PCS{YYMM}{SEQ}-{CLI}-{REV}, e.g. PCS2612150-EBC-00 = December 2026, running
// no. 150, client EBC, revision 00. Exports print the same code.
// LOCKED by TJ: don't change the prefix, its meaning, this format or what
// exports print (no QTN) without TJ's approval. See CLAUDE.md §7.
export function quotationCode(seq: number, clientCode: string, revision = '00', date = new Date()): string {
  const yymm = format(date, 'yyMM');
  const seqStr = String(seq).padStart(3, '0');
  const cli = (clientCode || 'XXX').toUpperCase().slice(0, 3).padEnd(3, 'X');
  return `PCS${yymm}${seqStr}-${cli}-${revision}`;
}

export function nextItemCode(prefix: 'A' | 'B' | 'C', existing: string[]): string {
  const nums = existing
    .map((c) => {
      const m = c.match(/^[ABC]-(\d{4})$/);
      return m ? parseInt(m[1], 10) : 0;
    })
    .filter((n) => n > 0);
  const next = (nums.length ? Math.max(...nums) : 0) + 10;
  return `${prefix}-${String(next).padStart(4, '0')}`;
}

// Returns the next available global sequence number, given a list of existing project codes.
// Looks for the {SEQ} portion in PCS{YYMM}{SEQ}-{CLI}-{REV} codes and returns max+1.
export function nextProjectSequence(existingCodes: string[]): number {
  const seqs = existingCodes
    .map((c) => {
      const m = c.match(/^PCS\d{4}(\d{3})-/);
      return m ? parseInt(m[1], 10) : 0;
    })
    .filter((n) => n > 0);
  return seqs.length ? Math.max(...seqs) + 1 : 1;
}

// Build a legacy project code preserving the historical year/month while using a
// freshly-assigned global sequence number. Used for ACTI-folder projects that
// never received a standard PCS code.
export function assignLegacyCode(yymm: string, seq: number, clientCode: string, revision = '00'): string {
  const cli = (clientCode || 'XXX').toUpperCase().slice(0, 3).padEnd(3, 'X');
  return `PCS${yymm}${String(seq).padStart(3, '0')}-${cli}-${revision}`;
}

// A Project's `code` always carries a baked-in "-{CLI}-00" suffix from
// quotationCode() at creation time (a placeholder, not any one quotation's
// actual revision). Every quotation's human-facing reference number strips
// that placeholder off and rebuilds it with the real recipient code and the
// quotation's own revision — otherwise both segments get concatenated and you
// get a duplicated "-00-00" (or "-00-00-OPT1", etc.).
export function quotationRefNo(projectCode: string, recipientCode: string | undefined, revision: string): string {
  // A project can exist without a code yet (client not defined — see addProject);
  // fall back to a readable placeholder rather than a leading "-XXX-00".
  const base = (projectCode || 'DRAFT').replace(/-[A-Z]{3}-\d{2}$/, '');
  return `${base}-${(recipientCode ?? 'XXX').slice(0, 3)}-${revision}`;
}

// What a client sees on an exported quotation (PDF/Excel reference and the
// file name): the same PCS… reference as inside the app. From 2026-10-30 to
// 2026-12-14 exports printed the leading PCS as QTN; TJ asked for PCS back.
// PDFs exported in that window still re-import (legacyPdfImport maps QTN → PCS).
export function quotationExportRefNo(projectCode: string, recipientCode: string | undefined, revision: string): string {
  return quotationRefNo(projectCode, recipientCode, revision);
}
