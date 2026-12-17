// What a logout (or an expired session) wipes from this browser, so the next
// person on a shared device cannot read the previous user's data.
//
// Kept on purpose:
// - pure UI preferences (Gantt/S-curve view, column widths, list filters,
//   widget position) — not sensitive;
// - the DTR offline queue (`dtr_offline_queue`) and its "needs attention"
//   list of punches the server refused (`dtr_offline_rejected`) — each punch
//   belongs to the user who queued it, is only ever sent or shown for that
//   user, and simply waits in place while someone else is signed in. They are
//   the only copy of a day's punch until it reaches the server;
// - records that live ONLY in this browser (POs, MRFs, delivery receipts,
//   order tracker, safety certificates, direct labor, estimates, legacy
//   local expenses/WBS/reports, and the ID generator's saved cards
//   `savedIdCards`). Wiping those would destroy the only copy; they need a
//   move to the server, not a logout wipe;
// - the supplier list (`suppliersList`): company data, and the PO/MRF pages
//   read suppliers only from it;
// - ID-number sequence counters (`idGenerator_lastSeq_*`, EHS doc counters):
//   resetting them would re-issue numbers already printed.

/** Exact localStorage keys removed on logout and on session expiry. */
export const USER_DATA_KEYS: readonly string[] = [
  // Session
  'netpacific_token',
  'netpacific_user',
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
