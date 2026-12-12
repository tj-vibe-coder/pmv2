// Panel layout design — the editable version of a control panel's mounting
// plates, saved on the quotation (Quotation.panelDesigns).
//
// A design is one or more bays joined side by side (each its own enclosure).
// Each bay's plate has a vertical wireduct down both sides and rows of DIN
// rail, with a horizontal wireduct above every row and one below the last;
// every row's height (the clear space between its ducts) and every duct size
// can be changed. Devices sit on a row's rail at an x position and are drawn
// from their real outlines (panelSymbols.ts): a run of terminals or relays is
// one item made of units (end stop, n terminals, end plate, end stop).
// Pure logic — PanelLayoutEditor.tsx is the UI; the views feed the same PDF /
// DXF writers as the configurator's drawings.

import { ENCLOSURES, enclosureFrontView, enclosureSideView, plateOf, unitWidth, type EnclosureKey, type EnclosureSpec, type PanelLayout, type ScheduleRow, type Shape, type View } from './panelLayout';
import { END_PLATE, END_STOP, getSymbol } from './panelSymbols';

// ── Model ────────────────────────────────────────────────────────────────
/** Slotted wireduct, 'W x H' in mm — W is its width on the plate. */
export const DUCT_SIZES = ['25x40', '25x60', '40x40', '40x60', '60x60', '60x80', '80x80', '100x80'] as const;
export const ductW = (size: string) => Number(size.split('x')[0]) || 40;
export const ductLabel = (size: string) => size.replace('x', ' × ');

export interface DesignRow {
  id: string;
  /** Clear space for devices between the duct above and the one below (mm). */
  h: number;
  /** Duct above this row. */
  duct: string;
}
export interface DesignBay {
  id: string;
  enc: EnclosureSpec;
  /** Vertical ducts down both sides. */
  ductV: string;
  /** Duct below the last row. */
  ductBottom: string;
  rows: DesignRow[];
}
export interface DesignUnit { sym: string; n: number }
export interface DesignItem {
  id: string;
  bay: string;
  row: string;
  /** Left edge, mm from the plate's left edge. */
  x: number;
  /** Tag prefix: 'X2' (terminals numbered 1…), 'K' (relays K1…), 'Q0' (single device). */
  tag: string;
  label: string;
  units: DesignUnit[];
  /** Numbered units start here (terminals, relays, runs of breakers); absent = one untagged-number device. */
  startNo?: number;
}
export interface PanelDesign {
  id: string;
  name: string;
  bays: DesignBay[];
  items: DesignItem[];
  /** Terminal schedule from the configurator, printed with the drawings. */
  schedule?: ScheduleRow[];
  updatedAt: string;
}

export const CLEARANCE = 25; // mm between the tallest device and the ducts — room to bend wires into the duct
export const ITEM_GAP = 10;
export const RAIL_H = 35;
const PLATE_MARGIN_TOP = 75; // plateOf: plate = body − 150, centred

export const uid = () => Math.random().toString(36).slice(2, 10);
const ceil5 = (n: number) => Math.ceil(n / 5) * 5;

// ── Geometry ─────────────────────────────────────────────────────────────
export interface PlacedUnit { sym: string; x: number; y: number; w: number; h: number; no?: number; label?: string }

/** Units of an item laid left to right, centred on the rail (y relative to the rail centre line). */
export function itemUnits(it: DesignItem): PlacedUnit[] {
  const out: PlacedUnit[] = [];
  let x = 0;
  let no = it.startNo ?? 0;
  it.units.forEach((u) => {
    const s = getSymbol(u.sym);
    for (let i = 0; i < Math.max(0, u.n); i++) {
      const numbered = it.startNo !== undefined && s.kind !== 'accessory';
      const label = numbered ? (s.kind === 'terminal' ? `${no}` : `${it.tag}${no}`) : undefined;
      out.push({ sym: u.sym, x, y: -s.h / 2, w: s.w, h: s.h, ...(numbered ? { no, label } : {}) });
      if (numbered) no += 1;
      x += s.w;
    }
  });
  return out;
}

export function itemSize(it: DesignItem): { w: number; h: number } {
  const units = itemUnits(it);
  return { w: units.reduce((s, u) => s + u.w, 0), h: units.reduce((m, u) => Math.max(m, u.h), 0) };
}

/** "-X2 1…40", "-K1…K16", "-Q0". */
export function itemTag(it: DesignItem): string {
  const nos = itemUnits(it).filter((u) => u.no !== undefined);
  if (!nos.length) return `-${it.tag}`;
  const first = nos[0];
  const last = nos[nos.length - 1];
  if (getSymbol(first.sym).kind === 'terminal') return nos.length > 1 ? `-${it.tag} ${first.label}…${last.label}` : `-${it.tag}:${first.label}`;
  return nos.length > 1 ? `-${first.label}…${last.label}` : `-${first.label}`;
}

export interface RowGeom { id: string; ductY: number; ductH: number; ductSize: string; y: number; h: number; railY: number }
export interface BayGeom {
  bay: DesignBay;
  plate: { w: number; h: number };
  ductVW: number;
  railX0: number;
  railX1: number;
  rows: RowGeom[];
  bottomDuct: { y: number; h: number; size: string } | null;
  /** Plate height the ducts + rows take, and whether it fits. */
  usedH: number;
  fits: boolean;
  /** World position (mm) of the enclosure and its plate, bays side by side on a shared floor line. */
  encX: number;
  encY: number;
  plateX: number;
  plateY: number;
}

export function designGeom(d: PanelDesign): { bays: BayGeom[]; W: number; H: number } {
  const H = Math.max(0, ...d.bays.map((b) => b.enc.h));
  let encX = 0;
  const bays = d.bays.map((bay) => {
    const plate = plateOf(bay.enc);
    const ductVW = ductW(bay.ductV);
    let y = 0;
    const rows = bay.rows.map((r) => {
      const ductH = ductW(r.duct);
      const g: RowGeom = { id: r.id, ductY: y, ductH, ductSize: r.duct, y: y + ductH, h: r.h, railY: y + ductH + r.h / 2 };
      y += ductH + r.h;
      return g;
    });
    const bottomDuct = rows.length ? { y, h: ductW(bay.ductBottom), size: bay.ductBottom } : null;
    const usedH = y + (bottomDuct?.h ?? 0);
    const encY = H - bay.enc.h;
    const g: BayGeom = {
      bay, plate, ductVW, railX0: ductVW, railX1: plate.w - ductVW, rows, bottomDuct, usedH, fits: usedH <= plate.h,
      encX, encY, plateX: encX + (bay.enc.w - plate.w) / 2, plateY: encY + PLATE_MARGIN_TOP,
    };
    encX += bay.enc.w;
    return g;
  });
  return { bays, W: encX, H };
}

/** Item rectangle in plate coordinates (null when its bay / row is gone). */
export function itemRect(geom: { bays: BayGeom[] }, it: DesignItem): { bay: BayGeom; row: RowGeom; x: number; y: number; w: number; h: number } | null {
  const bay = geom.bays.find((b) => b.bay.id === it.bay);
  const row = bay?.rows.find((r) => r.id === it.row);
  if (!bay || !row) return null;
  const { w, h } = itemSize(it);
  return { bay, row, x: it.x, y: row.railY - h / 2, w, h };
}

/** Problems per item: off the rail, overlapping, taller than its row space. */
export function designIssues(d: PanelDesign): Map<string, string> {
  const geom = designGeom(d);
  const out = new Map<string, string>();
  const rects = d.items.map((it) => ({ it, r: itemRect(geom, it) }));
  rects.forEach(({ it, r }) => {
    if (!r) { out.set(it.id, 'Not on a rail row'); return; }
    if (r.x < r.bay.railX0 - 0.01 || r.x + r.w > r.bay.railX1 + 0.01) out.set(it.id, 'Off the rail — into the side duct');
    else if (r.h > r.row.h + 0.01) out.set(it.id, `Taller (${Math.round(r.h)} mm) than the row space (${r.row.h} mm)`);
    const hit = rects.find((o) => o.it !== it && o.r && o.it.row === it.row && o.r.x < r.x + r.w - 0.05 && r.x < o.r.x + o.r.w - 0.05);
    if (hit) out.set(it.id, `Overlaps ${itemTag(hit.it)}`);
  });
  return out;
}

/** Row space for its tallest device plus wire-bending room top and bottom (min. one rail + room). */
export function suggestRowH(d: PanelDesign, rowId: string): number {
  const tallest = d.items.filter((it) => it.row === rowId).reduce((m, it) => Math.max(m, itemSize(it).h), RAIL_H);
  return ceil5(tallest + 2 * CLEARANCE);
}

/** Close the gaps on a row: items left to right from the rail start, ITEM_GAP apart. */
export function packRow(d: PanelDesign, rowId: string): PanelDesign {
  const geom = designGeom(d);
  const bay = geom.bays.find((b) => b.rows.some((r) => r.id === rowId));
  if (!bay) return d;
  let x = bay.railX0 + ITEM_GAP;
  const order = d.items.filter((it) => it.row === rowId).sort((a, b) => a.x - b.x);
  const xs = new Map<string, number>();
  order.forEach((it) => { xs.set(it.id, x); x += itemSize(it).w + ITEM_GAP; });
  return { ...d, items: d.items.map((it) => (xs.has(it.id) ? { ...it, x: xs.get(it.id)! } : it)) };
}

/** Free x on a row for an item `w` wide: after the last item, or null when the rail is full. */
export function freeX(d: PanelDesign, rowId: string, w: number): number | null {
  const geom = designGeom(d);
  const bay = geom.bays.find((b) => b.rows.some((r) => r.id === rowId));
  if (!bay) return null;
  const end = d.items.filter((it) => it.row === rowId).reduce((m, it) => Math.max(m, it.x + itemSize(it).w), bay.railX0);
  const x = end + ITEM_GAP;
  return x + w <= bay.railX1 ? x : null;
}

// ── Building designs ─────────────────────────────────────────────────────
export function newBay(enc: EnclosureSpec, rows = 4): DesignBay {
  const plate = plateOf(enc);
  const ductH = ductW('40x60');
  const rowH = Math.max(100, Math.floor((plate.h - ductH * (rows + 1)) / rows / 5) * 5);
  return { id: uid(), enc, ductV: '60x80', ductBottom: '40x60', rows: Array.from({ length: rows }, () => ({ id: uid(), h: rowH, duct: '40x60' })) };
}

export function blankDesign(name: string, encKey: EnclosureKey = 'tekpan800'): PanelDesign {
  const enc = ENCLOSURES.find((e) => e.key === encKey) ?? ENCLOSURES[0];
  return { id: uid(), name, bays: [newBay(enc, enc.floor ? 6 : 3)], items: [], updatedAt: new Date().toISOString() };
}

/** Terminal / relay runs get an end stop at each end and their end plate; other runs are just the devices. */
function unitsFor(sym: string, n: number): DesignUnit[] {
  const kind = getSymbol(sym).kind;
  if (kind !== 'terminal' && kind !== 'relay') return [{ sym, n }];
  const plate = END_PLATE[sym];
  return [{ sym: END_STOP, n: 1 }, { sym, n }, ...(plate ? [{ sym: plate, n: 1 }] : []), { sym: END_STOP, n: 1 }];
}

/** Start a design from the configurator's automatic layout — same bays, rows and positions, ducts 40 × 60 / 60 × 80. */
export function designFromLayout(layout: PanelLayout, name: string, schedule?: ScheduleRow[]): PanelDesign {
  const bays: DesignBay[] = [];
  const items: DesignItem[] = [];
  const nextNo: Record<string, number> = {};
  layout.bays.forEach((b) => {
    const bay: DesignBay = { id: uid(), enc: layout.enclosure, ductV: '60x80', ductBottom: '40x60', rows: [] };
    b.rows.forEach((r) => {
      const row: DesignRow = { id: uid(), h: r.h, duct: '40x60' };
      bay.rows.push(row);
      r.items.forEach((p) => {
        const sym = p.sym ?? `gen:block:${unitWidth(p)}x${p.h}`;
        const kind = getSymbol(sym).kind;
        const numbered = kind === 'terminal' || kind === 'relay' || p.count > 1;
        // Runs of devices (K, Q1 → Q) are numbered from their own prefix; terminal strips keep their strip tag.
        const tag = numbered && kind !== 'terminal' ? p.tag.replace(/\d+$/, '') : p.tag;
        // Numbering carries on across a run split over rows / bays, and across strips sharing a tag (X3).
        const start = nextNo[tag] ?? 1;
        if (numbered) nextNo[tag] = start + p.count;
        items.push({
          id: uid(), bay: bay.id, row: row.id, x: p.x, tag, label: p.label,
          units: unitsFor(sym, p.count), ...(numbered ? { startNo: start } : {}),
        });
      });
    });
    if (!bay.rows.length) bay.rows.push({ id: uid(), h: 150, duct: '40x60' });
    bays.push(bay);
  });
  let d: PanelDesign = { id: uid(), name, bays, items, ...(schedule?.length ? { schedule } : {}), updatedAt: new Date().toISOString() };
  // End stops / plates make runs a little wider than the planning layout — close up every row.
  bays.forEach((b) => b.rows.forEach((r) => { d = packRow(d, r.id); }));
  return d;
}

// ── Material from the design ─────────────────────────────────────────────
export interface DesignSummary {
  /** Duct length per size (mm). */
  ductMm: Record<string, number>;
  railMm: number;
  rows: number;
  /** Part numbers on the plates and how many. */
  parts: { key: string; label: string; brand: string; partNo: string; qty: number }[];
}
export function designSummary(d: PanelDesign): DesignSummary {
  const geom = designGeom(d);
  const ductMm: Record<string, number> = {};
  const add = (size: string, mm: number) => { ductMm[size] = (ductMm[size] ?? 0) + mm; };
  let railMm = 0;
  geom.bays.forEach((b) => {
    add(b.bay.ductV, 2 * b.plate.h);
    const run = b.railX1 - b.railX0;
    b.rows.forEach((r) => { add(r.ductSize, run); railMm += run; });
    if (b.bottomDuct) add(b.bottomDuct.size, run);
  });
  const parts = new Map<string, DesignSummary['parts'][number]>();
  d.items.forEach((it) => it.units.forEach((u) => {
    const s = getSymbol(u.sym);
    const key = s.partNo || `${it.label}|${s.key}`;
    const e = parts.get(key) ?? { key, label: s.partNo ? s.label : it.label, brand: s.brand, partNo: s.partNo, qty: 0 };
    e.qty += u.n;
    parts.set(key, e);
  }));
  return { ductMm, railMm, rows: geom.bays.reduce((n, b) => n + b.rows.length, 0), parts: Array.from(parts.values()) };
}

/** Device list for the drawings: one line per item, plus the accessories added up. */
export function designDeviceList(d: PanelDesign): { tag: string; description: string; qty: number }[] {
  const rows: { tag: string; description: string; qty: number }[] = [];
  const acc = new Map<string, { tag: string; description: string; qty: number }>();
  d.items.forEach((it) => {
    let qty = 0;
    const parts = new Set<string>();
    it.units.forEach((u) => {
      const s = getSymbol(u.sym);
      if (s.kind === 'accessory') {
        const e = acc.get(s.key) ?? { tag: '', description: `${s.label} — ${s.brand} ${s.partNo}`, qty: 0 };
        e.qty += u.n;
        acc.set(s.key, e);
      } else {
        qty += u.n;
        if (s.partNo) parts.add(`${s.brand} ${s.partNo}`);
      }
    });
    rows.push({ tag: itemTag(it).replace(/^-/, ''), description: `${it.label}${parts.size ? ` — ${Array.from(parts).join(', ')}` : ''}`, qty });
  });
  return [...rows, ...Array.from(acc.values())];
}

// ── Drawing views ────────────────────────────────────────────────────────
const DUCT_FILL = '#eeeeee';
const RAIL_FILL = '#f6f6f6';

function itemShapes(it: DesignItem, x0: number, railY: number, detail: boolean): Shape[] {
  const shapes: Shape[] = [];
  const units = itemUnits(it);
  const { w, h } = itemSize(it);
  units.forEach((u) => shapes.push({ t: 'sym', layer: 'DEVICE', key: u.sym, x: x0 + u.x, y: railY + u.y }));
  const top = railY - h / 2;
  const tag = itemTag(it);
  if (detail) {
    // Tag + name above, a number under every numbered unit — sized to read at 1:2.
    shapes.push({ t: 'text', layer: 'TEXT', x: x0, y: top, dy: -4.2, text: tag, size: 2.5 });
    shapes.push({ t: 'text', layer: 'TEXT', x: x0, y: top, dy: -1.2, text: it.label, size: 1.8 });
    units.forEach((u) => {
      if (!u.label) return;
      const cx = x0 + u.x + u.w / 2;
      if (u.w >= 12) shapes.push({ t: 'text', layer: 'TEXT', x: cx, y: railY + u.y + u.h, dy: 3, text: u.label, size: 1.8, anchor: 'middle' });
      else shapes.push({ t: 'text', layer: 'TEXT', x: cx, y: railY + u.y + u.h, dy: 1.5, text: u.label, size: 1.6, anchor: 'end', rotate: -90 });
    });
  } else if (w >= 20) shapes.push({ t: 'text', layer: 'TEXT', x: x0 + w / 2, y: top, dy: -0.8, text: tag, size: 1.8, anchor: 'middle' });
  else shapes.push({ t: 'text', layer: 'TEXT', x: x0 + w / 2, y: top, dy: -0.8, text: tag, size: 1.5, anchor: 'start', rotate: -90 });
  return shapes;
}

const dimV = (y1: number, y2: number, x: number, offset: number, text?: string): Shape => ({ t: 'dim', layer: 'DIM', x1: x, y1, x2: x, y2, offset, text });
const dimH = (x1: number, x2: number, y: number, offset: number, text?: string): Shape => ({ t: 'dim', layer: 'DIM', x1, y1: y, x2, y2: y, offset, text });

/** One bay's mounting plate: ducts (with their size), rails, devices from their outlines, tags, row spacing. */
export function designPlateView(d: PanelDesign, bayIndex: number): View {
  const geom = designGeom(d);
  const b = geom.bays[bayIndex];
  const { w, h } = b.plate;
  const shapes: Shape[] = [{ t: 'rect', layer: 'PLATE', x: 0, y: 0, w, h }];
  shapes.push({ t: 'rect', layer: 'DUCT', x: 0, y: 0, w: b.ductVW, h, fill: DUCT_FILL });
  shapes.push({ t: 'rect', layer: 'DUCT', x: w - b.ductVW, y: 0, w: b.ductVW, h, fill: DUCT_FILL });
  shapes.push({ t: 'text', layer: 'TEXT', x: b.ductVW / 2, y: h / 2, text: `DUCT ${ductLabel(b.bay.ductV)}`, size: 1.5, anchor: 'middle', rotate: -90 });
  const hDuct = (y: number, dh: number, size: string) => {
    shapes.push({ t: 'rect', layer: 'DUCT', x: b.railX0, y, w: b.railX1 - b.railX0, h: dh, fill: DUCT_FILL });
    shapes.push({ t: 'text', layer: 'TEXT', x: (b.railX0 + b.railX1) / 2, y: y + dh / 2, dy: 0.5, text: `DUCT ${ductLabel(size)}`, size: 1.4, anchor: 'middle' });
  };
  b.rows.forEach((r) => {
    hDuct(r.ductY, r.ductH, r.ductSize);
    shapes.push({ t: 'rect', layer: 'RAIL', x: b.railX0, y: r.railY - RAIL_H / 2, w: b.railX1 - b.railX0, h: RAIL_H, fill: RAIL_FILL });
    shapes.push(dimV(r.y, r.y + r.h, 0, -40, `${r.h}`));
  });
  if (b.bottomDuct) hDuct(b.bottomDuct.y, b.bottomDuct.h, b.bottomDuct.size);
  d.items.filter((it) => it.bay === b.bay.id).forEach((it) => {
    const r = itemRect(geom, it);
    if (r) shapes.push(...itemShapes(it, r.x, r.row.railY, false));
  });
  shapes.push(dimH(0, w, h, 60, `${w}`));
  shapes.push(dimV(0, h, w, 60, `${h}`));
  return { title: `MOUNTING PLATE — BAY ${bayIndex + 1} (${w} × ${h})`, w, h, shapes };
}

/**
 * Rail-row details, split into stretches of at most `maxW` mm at item
 * boundaries, so they print at 1:2 with every tag and terminal number readable.
 */
export function designRowViews(d: PanelDesign, maxW = 680): View[] {
  const geom = designGeom(d);
  const views: View[] = [];
  geom.bays.forEach((b, bi) => b.rows.forEach((r, ri) => {
    const items = d.items.filter((it) => it.row === r.id).sort((a, c) => a.x - c.x);
    if (!items.length) return;
    // Stretches: break before an item that would push the stretch past maxW.
    const parts: DesignItem[][] = [];
    let cur: DesignItem[] = [];
    let start = 0;
    items.forEach((it) => {
      const end = it.x + itemSize(it).w;
      if (cur.length && end - start > maxW) { parts.push(cur); cur = []; }
      if (!cur.length) start = it.x;
      cur.push(it);
    });
    if (cur.length) parts.push(cur);
    parts.forEach((part, pi) => {
      const x0 = Math.max(b.railX0, part[0].x - 15);
      const x1 = Math.min(b.railX1, part.reduce((m, it) => Math.max(m, it.x + itemSize(it).w), 0) + 15);
      const vw = Math.max(40, x1 - x0);
      const below = b.rows[ri + 1]?.ductH ?? b.bottomDuct?.h ?? 40;
      const vh = r.ductH + r.h + below;
      const railY = r.ductH + r.h / 2;
      const shapes: Shape[] = [
        { t: 'rect', layer: 'DUCT', x: 0, y: 0, w: vw, h: r.ductH, fill: DUCT_FILL },
        { t: 'rect', layer: 'DUCT', x: 0, y: r.ductH + r.h, w: vw, h: below, fill: DUCT_FILL },
        { t: 'rect', layer: 'RAIL', x: 0, y: railY - RAIL_H / 2, w: vw, h: RAIL_H, fill: RAIL_FILL },
      ];
      part.forEach((it) => shapes.push(...itemShapes(it, it.x - x0, railY, true)));
      shapes.push(dimV(r.ductH, r.ductH + r.h, vw, 12, `${r.h}`));
      shapes.push(dimH(0, vw, vh, 10, `${Math.round(x0)} – ${Math.round(x1)} from plate edge`));
      views.push({ title: `BAY ${bi + 1} · ROW ${ri + 1}${parts.length > 1 ? ` (${pi + 1}/${parts.length})` : ''}`, w: vw, h: vh, shapes });
    });
  }));
  return views;
}

export function designViews(d: PanelDesign): { front: View; side: View; plates: View[]; rows: View[] } {
  const deepest = d.bays.reduce((m, b) => (b.enc.d > m.d ? b.enc : m), d.bays[0].enc);
  return {
    front: enclosureFrontView(d.bays.map((b) => b.enc)),
    side: enclosureSideView(deepest),
    plates: d.bays.map((_, i) => designPlateView(d, i)),
    rows: designRowViews(d),
  };
}
