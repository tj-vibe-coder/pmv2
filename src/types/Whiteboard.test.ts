import { defaultRecurrenceDay, sortWhiteboardPending, whiteboardDueState, whiteboardFirstDueDate, whiteboardLinkHref,
  whiteboardMonthDayLabel, whiteboardRecurrenceLabel, whiteboardToday, whiteboardTag,
  sanitizeWhiteboardItem, sanitizeWhiteboardItems, validRecurrenceDay, whiteboardDate, whiteboardValidDueDate } from './Whiteboard';

const TODAY = '2026-10-22';

it('classifies due dates as overdue, today, soon (within 3 days) or later', () => {
  expect(whiteboardDueState(undefined, TODAY)).toBeNull();
  expect(whiteboardDueState('2026-10-21', TODAY)).toBe('overdue');
  expect(whiteboardDueState('2026-10-22', TODAY)).toBe('today');
  expect(whiteboardDueState('2026-10-25', TODAY)).toBe('soon');
  expect(whiteboardDueState('2026-10-26', TODAY)).toBe('later');
  // month boundary
  expect(whiteboardDueState('2026-11-01', '2026-10-30')).toBe('soon');
});

it('whiteboardToday formats the local calendar day', () => {
  expect(whiteboardToday(new Date(2026, 0, 5, 23, 59))).toBe('2026-01-05');
});

it('sorts overdue first, then due today / soon by date, then the rest oldest-first', () => {
  const item = (id: string, dueDate: string | undefined, createdAt: string) => ({ id, dueDate, createdAt });
  const sorted = sortWhiteboardPending([
    item('plain-new', undefined, '2026-10-10'),
    item('later', '2026-12-01', '2026-10-01'),
    item('soon', '2026-10-24', '2026-10-02'),
    item('today', '2026-10-22', '2026-10-03'),
    item('overdue-b', '2026-10-20', '2026-10-04'),
    item('plain-old', undefined, '2026-09-01'),
    item('overdue-a', '2026-10-01', '2026-10-05'),
  ], TODAY).map((i) => i.id);
  expect(sorted).toEqual(['overdue-a', 'overdue-b', 'today', 'soon', 'plain-old', 'later', 'plain-new']);
});

it('does not reorder the original array', () => {
  const input = [{ dueDate: undefined, createdAt: '2026-10-02' }, { dueDate: '2026-10-01', createdAt: '2026-10-01' }];
  sortWhiteboardPending(input, TODAY);
  expect(input[0].createdAt).toBe('2026-10-02');
});

it('builds the page address for every link type', () => {
  expect(whiteboardLinkHref({ type: 'project', id: 'p 1', label: '' })).toBe('/projects/p%201');
  expect(whiteboardLinkHref({ type: 'calcsheet', id: 'c1', label: '' })).toBe('/sales/calcsheet/projects/c1');
  expect(whiteboardLinkHref({ type: 'invoice', id: 'i1', label: '' })).toBe('/finance/collections?tab=receivables&invoice=i1');
  const liq = whiteboardLinkHref({ type: 'liquidation', id: 'l1', label: '' }, '/dashboard');
  expect(liq).toContain('/finance/expense-monitoring/liquidation-form?');
  expect(liq).toContain('focus=');
  expect(liq).toContain('from=%2Fdashboard');
});

it('labels repeats with their chosen day', () => {
  expect(whiteboardRecurrenceLabel('daily')).toBe('Daily');
  expect(whiteboardRecurrenceLabel('weekly', 1)).toBe('Weekly · Mon');
  expect(whiteboardRecurrenceLabel('weekly', 0)).toBe('Weekly · Sun');
  expect(whiteboardRecurrenceLabel('monthly', 15)).toBe('Monthly · 15th');
  expect(whiteboardRecurrenceLabel('monthly', 0)).toBe('Monthly · last day');
  expect(whiteboardRecurrenceLabel('monthly', 1)).toBe('Monthly · 1st');
  expect(whiteboardRecurrenceLabel('monthly', 22)).toBe('Monthly · 22nd');
  expect(whiteboardRecurrenceLabel('monthly', 23)).toBe('Monthly · 23rd');
  expect(whiteboardRecurrenceLabel('monthly', 11)).toBe('Monthly · 11th');
  expect(whiteboardRecurrenceLabel('yearly')).toBe('Yearly');
  expect(whiteboardMonthDayLabel(0)).toBe('Last day of the month');
});

it('picking a frequency pre-selects the due date\'s weekday / day of the month', () => {
  expect(defaultRecurrenceDay('weekly', '2026-10-26')).toBe(1);   // a Monday
  expect(defaultRecurrenceDay('monthly', '2026-10-15')).toBe(15);
  expect(defaultRecurrenceDay('daily', '2026-10-15')).toBeNull();
  expect(defaultRecurrenceDay('yearly', '2026-10-15')).toBeNull();
  expect(defaultRecurrenceDay('', '2026-10-15')).toBeNull();
});

it('first due date of a repeat with no due date matches the server rules', () => {
  // 2026-10-22 is a Thursday
  expect(whiteboardFirstDueDate('weekly', 1, '2026-10-22')).toBe('2026-10-26');
  expect(whiteboardFirstDueDate('weekly', 4, '2026-10-22')).toBe('2026-10-22');
  expect(whiteboardFirstDueDate('monthly', 25, '2026-10-22')).toBe('2026-10-25');
  expect(whiteboardFirstDueDate('monthly', 15, '2026-10-22')).toBe('2026-11-15');
  expect(whiteboardFirstDueDate('monthly', 0, '2026-10-22')).toBe('2026-10-31');
  expect(whiteboardFirstDueDate('daily', null, '2026-10-22')).toBe('2026-10-22');
});

describe('whiteboardTag', () => {
  it('gives each roster person the team tag, whatever form of their name is stored', () => {
    expect(whiteboardTag('Tyrone James Caballero')).toBe('TJC');
    expect(whiteboardTag('Reuel Joshua Rivera')).toBe('RJR');
    expect(whiteboardTag('Reuel Rivera')).toBe('RJR');
    expect(whiteboardTag('Renzel Punongbayan')).toBe('RPP');
    expect(whiteboardTag('Nylle Harold Managa')).toBe('NDM');
    expect(whiteboardTag('Kim Solis')).toBe('KKS');
    // a username or short name stored instead of the full name
    expect(whiteboardTag('TJC')).toBe('TJC');
    expect(whiteboardTag('RJ')).toBe('RJR');
    expect(whiteboardTag('Nylle')).toBe('NDM');
  });

  it('falls back to initials (at most three) for anyone else, and keeps a one-word name', () => {
    expect(whiteboardTag('Alex Morgan Reyes')).toBe('AMR');
    expect(whiteboardTag('Alex Reyes')).toBe('AR');
    expect(whiteboardTag('Alex Morgan Reyes Jr')).toBe('AMR');
    expect(whiteboardTag('projects')).toBe('projects');
  });

  it('never returns an empty tag', () => {
    expect(whiteboardTag('')).toBe('?');
    expect(whiteboardTag('   ')).toBe('?');
    expect(whiteboardTag(undefined)).toBe('?');
    expect(whiteboardTag(null)).toBe('?');
  });
});

describe('reading stored items defensively', () => {
  const base = { id: 'a', kind: 'todo', visibility: 'general', text: 'Order trays', createdBy: 'u1', createdByName: 'RJ', createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z' };

  it('returns a clean item, and a clean list, untouched (same objects)', () => {
    const clean = { ...base, dueDate: '2026-12-24', recurrence: 'weekly', recurrenceDay: 3, link: { type: 'project', id: 'p1', label: 'P-1' }, subtasks: [{ id: 's', text: 't', done: false, createdAt: 'x' }], progress: 40 };
    expect(sanitizeWhiteboardItem(clean)).toBe(clean);
    const list = [clean, base];
    expect(sanitizeWhiteboardItems(list)).toBe(list);
  });

  it('turns text that is not text into an empty string', () => {
    expect(sanitizeWhiteboardItem({ ...base, text: { a: 1 } })!.text).toBe('');
    expect(sanitizeWhiteboardItem({ ...base, text: null })!.text).toBe('');
    expect(sanitizeWhiteboardItem({ ...base, text: ['x'] })!.text).toBe('');
    expect(sanitizeWhiteboardItem({ ...base, text: 7 })!.text).toBe('7');
  });

  it('treats a due date that is not a real date as no due date', () => {
    ['not-a-date', '2026-13-45', '12/24/2026', '', 20261224, { seconds: 1 }, null].forEach((dueDate) => {
      expect(sanitizeWhiteboardItem({ ...base, dueDate })!.dueDate).toBeUndefined();
    });
    expect(sanitizeWhiteboardItem({ ...base, dueDate: '2026-12-24' })!.dueDate).toBe('2026-12-24');
    expect(whiteboardValidDueDate('2026-12-24')).toBe('2026-12-24');
    expect(whiteboardValidDueDate('2026-12-24T10:00:00Z')).toBeUndefined();
  });

  it('drops what is not an item at all, and malformed parts of one', () => {
    expect(sanitizeWhiteboardItems([null, 'x', 3, { text: 'no id' }, { ...base, id: '' }, base])).toEqual([base]);
    expect(sanitizeWhiteboardItems(undefined)).toEqual([]);
    expect(sanitizeWhiteboardItems({ items: [] })).toEqual([]);
    const fixed = sanitizeWhiteboardItem({
      ...base, createdAt: 5, createdByName: { x: 1 }, doneByName: 9, progress: 'half', recurrence: 'hourly', recurrenceDay: 2,
      link: { type: 'nowhere', id: 'x', label: 'x' }, subtasks: 'none',
      updates: [null, { id: 'n1', text: { a: 1 }, by: 'u', byName: 4, at: 'x', progress: 250 }],
    })!;
    expect(fixed).toMatchObject({ createdAt: '5', createdByName: '' });
    expect(fixed.doneByName).toBeUndefined();
    expect(fixed.progress).toBeUndefined();
    expect(fixed.recurrence).toBeUndefined();
    expect(fixed.recurrenceDay).toBeUndefined();
    expect(fixed.link).toBeUndefined();
    expect(fixed.subtasks).toBeUndefined();
    expect(fixed.updates).toEqual([{ id: 'n1', text: '', by: 'u', byName: '4', at: 'x', progress: 100 }]);
  });

  it('whiteboardDate gives null instead of an invalid date', () => {
    expect(whiteboardDate('nope')).toBeNull();
    expect(whiteboardDate('')).toBeNull();
    expect(whiteboardDate(undefined)).toBeNull();
    expect(whiteboardDate({ seconds: 1 })).toBeNull();
    expect(whiteboardDate('2026-12-24')!.getDate()).toBe(24);
    expect(whiteboardDate('2026-10-20T03:00:00.000Z')!.toISOString()).toBe('2026-10-20T03:00:00.000Z');
  });

  it('a repeat day outside its range never hangs the first-due search', () => {
    expect(sanitizeWhiteboardItem({ ...base, recurrence: 'weekly', recurrenceDay: 9 })!.recurrenceDay).toBeUndefined();
    expect(sanitizeWhiteboardItem({ ...base, recurrence: 'monthly', recurrenceDay: 0 })!.recurrenceDay).toBe(0);
    expect(validRecurrenceDay('weekly', 6)).toBe(true);
    expect(validRecurrenceDay('weekly', 7)).toBe(false);
    expect(validRecurrenceDay('weekly', 1.5)).toBe(false);
    expect(validRecurrenceDay('monthly', 32)).toBe(false);
    expect(whiteboardFirstDueDate('weekly', 9, '2026-12-17')).toBe('2026-12-17');
    expect(whiteboardFirstDueDate('weekly', NaN, '2026-12-17')).toBe('2026-12-17');
    expect(whiteboardFirstDueDate('weekly', 4, 'garbage')).toBe('garbage');
    expect(whiteboardFirstDueDate('weekly', 5, '2026-12-17')).toBe('2026-12-18');
  });
});
