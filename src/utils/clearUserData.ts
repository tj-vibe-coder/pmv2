// What a logout (or an expired session) wipes from this browser, so the next
// person on a shared device cannot read the previous user's data.
//
// Kept on purpose:
// - pure UI preferences (Gantt/S-curve view, column widths, list filters,
//   widget position) — not sensitive;
// - the DTR offline queue (`dtr_offline_queue`) — each punch is tagged with
//   the user who queued it and only ever replays for that user;
// - records that live ONLY in this browser (POs, MRFs, delivery receipts,
//   order tracker, safety certificates, direct labor, estimates, legacy
//   local expenses/WBS/reports). Wiping those would destroy the only copy;
//   they need a move to the server, not a logout wipe;
// - the supplier list (`suppliersList`): company data, and the PO/MRF pages
//   read suppliers only from it;
// - ID-number sequence counters (`idGenerator_lastSeq_*`, EHS doc counters):
//   resetting them would re-issue numbers already printed.

/** Exact localStorage keys removed on logout and on session expiry. */
export const USER_DATA_KEYS: readonly string[] = [
  // Session
  'netpacific_token',
  'netpacific_user',
  // ID generator: saved cards hold staff photos and signatures
  'savedIdCards',
  // Per-user report defaults and selections
  'reportPreparedBy',
  'reportCompany',
  'employeeServiceReportProjectId',
];

const LAST_PAGE_KEY = 'pmv2:lastPage';

export interface ClearUserDataOptions {
  /** Keep the "resume where you were" page (used when a session just expired). */
  keepLastPage?: boolean;
}

/**
 * Remove the signed-in user's data from localStorage, and all of
 * sessionStorage (tab-scoped drafts such as pending evidence uploads).
 * Never throws — storage may be blocked (private mode).
 */
export function clearUserData(options: ClearUserDataOptions = {}): void {
  try {
    USER_DATA_KEYS.forEach((key) => localStorage.removeItem(key));
    if (!options.keepLastPage) localStorage.removeItem(LAST_PAGE_KEY);
  } catch {
    /* storage unavailable */
  }
  try {
    sessionStorage.clear();
  } catch {
    /* storage unavailable */
  }
}
