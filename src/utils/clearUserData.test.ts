import { clearUserData, USER_DATA_KEYS } from './clearUserData';

describe('clearUserData', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    USER_DATA_KEYS.forEach((k) => localStorage.setItem(k, 'x'));
    localStorage.setItem('pmv2:lastPage', '/projects');
    localStorage.setItem('gantt-view', 'week');                 // UI preference
    localStorage.setItem('purchaseOrders', '[]');              // local-only records
    localStorage.setItem('idGenerator_lastSeq_IOCT', '12');    // ID counter
    localStorage.setItem('dtr_offline_queue', '[]');           // owner-tagged queue
    localStorage.setItem('dtr_offline_rejected', '[]');        // refused punches awaiting their owner
    localStorage.setItem('savedIdCards', '[{"id":"card-1"}]'); // ID cards exist only in this browser
    sessionStorage.setItem('finance-evidence-upload:inv1', '{}');
  });

  it('removes every per-user key, the last page and all sessionStorage', () => {
    clearUserData();
    USER_DATA_KEYS.forEach((k) => expect(localStorage.getItem(k)).toBeNull());
    expect(localStorage.getItem('netpacific_token')).toBeNull();
    expect(localStorage.getItem('netpacific_user')).toBeNull();
    expect(localStorage.getItem('pmv2:lastPage')).toBeNull();
    expect(sessionStorage.length).toBe(0);
  });

  it('does not list browser-only records for wiping', () => {
    expect(USER_DATA_KEYS).not.toContain('savedIdCards');
    expect(USER_DATA_KEYS).not.toContain('dtr_offline_queue');
    expect(USER_DATA_KEYS).not.toContain('dtr_offline_rejected');
  });

  it('keeps UI preferences, local-only records, saved ID cards, counters and the DTR queue', () => {
    clearUserData();
    expect(localStorage.getItem('savedIdCards')).toBe('[{"id":"card-1"}]');
    expect(localStorage.getItem('dtr_offline_rejected')).toBe('[]');
    expect(localStorage.getItem('gantt-view')).toBe('week');
    expect(localStorage.getItem('purchaseOrders')).toBe('[]');
    expect(localStorage.getItem('idGenerator_lastSeq_IOCT')).toBe('12');
    expect(localStorage.getItem('dtr_offline_queue')).toBe('[]');
  });

  it('can keep the last page when a session merely expired', () => {
    clearUserData({ keepLastPage: true });
    expect(localStorage.getItem('pmv2:lastPage')).toBe('/projects');
    expect(localStorage.getItem('netpacific_token')).toBeNull();
    expect(localStorage.getItem('savedIdCards')).toBe('[{"id":"card-1"}]');
  });
});
