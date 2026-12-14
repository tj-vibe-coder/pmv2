import type { PricelistItem } from '../../types/Pricelist';

/**
 * General product categories for browsing the price list.
 *
 * An item's own `category` is really a product series ("TMAX XT", "S7-1200",
 * "Cable Trays"). The group is worked out from that series, then from the
 * description for hand-entered items, so no stored data has to change.
 * Order matters: the first group whose pattern matches wins.
 */
export interface CategoryGroup {
  key: string;
  label: string;
  pattern: RegExp | null;
}

export const CATEGORY_GROUPS: CategoryGroup[] = [
  { key: 'breakers', label: 'Circuit breakers', pattern: /sh200|s200|tmax|formula|emax|breaker|\bmcb\b|\bmccb\b|\bacb\b|\brccb\b|\brcbo\b|isolator/i },
  { key: 'contactors', label: 'Contactors and relays', pattern: /contactor|overload|relay|\bax series\b|\bta series\b|^ax\b|^ta\b/i },
  { key: 'plc', label: 'PLC and I/O', pattern: /s7-|et ?200|\bplc\b|\bcpu\b|\bi\/o\b|signal module|logo!/i },
  { key: 'hmi', label: 'HMI', pattern: /\bhmi\b|touch ?panel|comfort panel|basic panel/i },
  { key: 'power', label: 'Power supplies', pattern: /sitop|power supply|\bpsu\b|\bups\b/i },
  { key: 'network', label: 'Networking', pattern: /network|scalance|profinet|ethernet|\brj45\b|router|managed switch/i },
  { key: 'trays', label: 'Trays and conduit', pattern: /tray|pipe|conduit|raceway|wireway|\bduct\b|\bemt\b|\bimc\b|\bpvc\b/i },
  { key: 'cables', label: 'Cables and wires', pattern: /cable|\bwire\b|\bthhn\b|\bthw\b/i },
  { key: 'accessories', label: 'Accessories', pattern: /accessor|\blug\b|terminal|gland|fitting|bolt|screw|clamp|connector/i },
  { key: 'other', label: 'Other', pattern: null },
];

const LABELS: Record<string, string> = Object.fromEntries(CATEGORY_GROUPS.map((g) => [g.key, g.label]));
export const groupLabel = (key: string) => LABELS[key] ?? 'Other';

const cache = new Map<string, string>();

function match(text: string): string | null {
  if (!text) return null;
  for (const g of CATEGORY_GROUPS) {
    if (g.pattern && g.pattern.test(text)) return g.key;
  }
  return null;
}

/** The general category an item belongs to. */
export function groupOf(item: Pick<PricelistItem, 'category' | 'categoryLabel' | 'description'>): string {
  const series = (item.category || '').trim();
  const known = series && series.toLowerCase() !== 'uncategorized';
  if (known) {
    // Series names repeat across hundreds of items: remember each one.
    const hit = cache.get(series);
    if (hit) return hit;
    const g = match(series) ?? match(item.categoryLabel || '');
    if (g) { cache.set(series, g); return g; }
  }
  return match(item.description || '') ?? 'other';
}

export interface GroupSummary {
  key: string;
  label: string;
  count: number;
  /** series inside this group, most items first */
  series: { name: string; count: number }[];
}

/** Item counts per general category and per series, in display order. Empty groups are left out. */
export function summarizeGroups(items: PricelistItem[]): GroupSummary[] {
  const byGroup = new Map<string, Map<string, number>>();
  const totals = new Map<string, number>();
  items.forEach((item) => {
    const g = groupOf(item);
    totals.set(g, (totals.get(g) ?? 0) + 1);
    const series = byGroup.get(g) ?? new Map<string, number>();
    const name = item.category || 'Uncategorized';
    series.set(name, (series.get(name) ?? 0) + 1);
    byGroup.set(g, series);
  });
  return CATEGORY_GROUPS
    .filter((g) => totals.get(g.key))
    .map((g) => ({
      key: g.key,
      label: g.label,
      count: totals.get(g.key) ?? 0,
      series: Array.from(byGroup.get(g.key) ?? [])
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
    }));
}

/**
 * For part numbers listed more than once (several suppliers or price lists),
 * which entry the quotation configurators will use: the newest pricelistDate
 * with a price above zero, the same rule as siemensPlc.ts / installationMaterials.ts.
 */
export interface DuplicateInfo {
  count: number;
  isNewest: boolean;
  lowest: number;
  highest: number;
}

export function buildDuplicateIndex(items: PricelistItem[]): Map<string, DuplicateInfo> {
  const byPart = new Map<string, PricelistItem[]>();
  items.forEach((item) => {
    const key = (item.catalogNo || '').trim().toLowerCase();
    if (!key) return;
    const list = byPart.get(key);
    if (list) list.push(item); else byPart.set(key, [item]);
  });
  const out = new Map<string, DuplicateInfo>();
  byPart.forEach((list) => {
    if (list.length < 2) return;
    const priced = list.filter((i) => i.sellingPrice > 0);
    const newest = priced.reduce<PricelistItem | null>(
      (best, i) => (!best || (i.pricelistDate || '') > (best.pricelistDate || '') ? i : best),
      null,
    );
    const prices = priced.map((i) => i.sellingPrice);
    const lowest = prices.length ? Math.min(...prices) : 0;
    const highest = prices.length ? Math.max(...prices) : 0;
    list.forEach((i) => out.set(i.id, { count: list.length, isNewest: newest?.id === i.id, lowest, highest }));
  });
  return out;
}

/** How old a price list date ("YYYY-MM") is, for the age badge on each row. */
export function priceAge(pricelistDate: string | undefined, now = new Date()): { label: string; months: number | null; tone: 'fresh' | 'aging' | 'old' | 'unknown' } {
  const m = /^(\d{4})-(\d{2})/.exec(pricelistDate || '');
  if (!m) return { label: 'No date', months: null, tone: 'unknown' };
  const year = Number(m[1]);
  const month = Number(m[2]) - 1;
  const months = (now.getFullYear() - year) * 12 + (now.getMonth() - month);
  const label = new Date(year, month, 1).toLocaleDateString('en-PH', { month: 'short', year: 'numeric' });
  const tone = months <= 6 ? 'fresh' : months <= 12 ? 'aging' : 'old';
  return { label, months: Math.max(0, months), tone };
}
